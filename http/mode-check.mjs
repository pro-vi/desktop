import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CHATGPT_MODE_INTENTS } from '../chatgpt-mode-intent.mjs';
import { atomicWriteJson } from '../fs-utils.mjs';
import { assertNoForbiddenSecrets } from '../privacy-projection.mjs';
import { chatGptProjectIdFromUrl } from '../providers/chatgpt/location.mjs';
import { envShowTabsDefault, resolveVendor, runExclusive } from './tab-targets.mjs';

// Selects every mode a ChatGPT query can ask for, with the query's own selection
// code and no prompt, and puts the account's model and level back.
//
// The setting belongs to the account and outlives the tab, so it is written to a
// file before the first selection. The file is removed when a freshly loaded
// page shows the setting again, or when the check cannot select it in the menu
// as it is now and the report says so. A check cut off in between leaves the
// file, and the next one puts back what it names.

// The longest one step may take, such as one selection or one page load.
const STEP_MS = 120_000;
// How long a page gets to save a selection to the account before it is loaded
// again or closed. A guess, not measured on the live page (2026-12-24): what
// decides is the reading after the reload, and a second try waits longer.
const SAVE_MS = 2_000;

const MODE_REQUESTS = CHATGPT_MODE_INTENTS.map((modeIntent) => ({ asked: modeIntent, request: { modeIntent } }));

// Its data goes into the report. Another error's data can hold an address.
class CheckError extends Error {
  constructor(code, data = null) {
    super(code);
    Object.assign(this, { code, data });
  }
}

// Every text in a report is a menu label or a code. An error's free text can
// hold an address or a page title, so it is never passed on.
const codeOf = (error) => [error?.code, error?.message]
  .find((value) => typeof value === 'string' && /^[\w:.=-]{1,120}$/.test(value)) || 'unexpected_error';

// The picker refused: its errors carry a code and data. Those of a page or a
// connection that failed lack one of them and say nothing about the mode.
const isRefusal = (error) => error.failureStep === 'mode' && typeof error.code === 'string' && Boolean(error.data) && error.code !== 'query_aborted';
const CANNOT_SELECT = ['model_intent_unsupported', 'effort_intent_unsupported', 'account_limited', 'fast_toggle_unsupported', 'fast_not_shown', 'level_renamed_or_moved'];

function refusal(error) {
  const { reason = null, supported, expected, observed } = error.data || {};
  const code = codeOf(error);
  return {
    status: code === 'account_limited' ? 'limited' : reason === 'option_disabled' ? 'turned-off' : 'broken',
    code,
    reason,
    ...(expected === undefined ? {} : { expected, observed }),
    ...(Array.isArray(supported) ? { foundOpen: supported } : {})
  };
}

const settingOf = ({ models, current }) => ({
  model: models.find((item) => item.selected)?.label ?? null,
  level: current.effort,
  position: current.sliderIndex,
  fast: current.fast
});
const settingRequest = ({ model, position, fast }) => ({
  modelIntent: model, ...(position === null ? {} : { effort: position }), ...(fast === null ? {} : { fast })
});
const SETTING_FIELDS = ['model', 'level', 'position'];
// A wanted Fast of null says only that its switch was not shown.
const shows = (now, wanted) => SETTING_FIELDS.every((field) => now[field] === wanted[field]) &&
  (wanted.fast === null || now.fast === wanted.fast);

// Why a menu standing on the wanted position does not show the wanted setting.
function menuChange(now, wanted) {
  if (now.model !== wanted.model || now.position !== wanted.position) return null;
  if (now.level !== wanted.level) return now.level === null ? 'level_name_unreadable' : 'level_renamed_or_moved';
  return wanted.fast !== null && now.fast === null ? 'fast_not_shown' : null;
}

// The picker names the model row it asked for, whether or not the menu took it,
// so a reading of its own decides whether a selection worked.
function verdict(confirmed, options) {
  const shown = settingOf(options);
  const agrees = [
    [confirmed.modelRow, shown.model], [confirmed.sliderIndex, shown.position], [confirmed.effort, shown.level], [confirmed.fast, shown.fast]
  ].every(([wanted, now]) => wanted === null || wanted === now);
  if (agrees) return { status: 'works', ...shown };
  return {
    status: 'broken',
    code: 'selection_not_shown',
    confirmed: [confirmed.modelRow, confirmed.effort].filter(Boolean).join(', '),
    readAgain: [shown.model, shown.level].filter(Boolean).join(', ')
  };
}

// What the menu offers beyond the modes. Fast is flipped only when the setting
// to put back shows it, because elsewhere its state could not be put back, and
// only once that setting's model is selected again.
function offeredRequests({ models, efforts, surfaces }, { reached, setting }) {
  const ownLast = [...models].sort((a, b) => (a.label === setting.model) - (b.label === setting.model));
  return [
    ...efforts.filter((level) => !reached.has(level.sliderIndex))
      .map(({ sliderIndex }) => ({ asked: `level ${sliderIndex + 1}`, request: { effort: sliderIndex } })),
    ...surfaces.filter((surface) => surface.supported)
      .map(({ id }) => ({ asked: `surface ${id}`, request: { surface: id } })),
    ...ownLast.map(({ label }) => ({ asked: `model ${label}`, request: { modelIntent: label } })),
    ...(setting.fast === null ? [] : [{
      asked: `Fast ${setting.fast ? 'off' : 'on'}`,
      request: settingRequest({ ...setting, fast: !setting.fast })
    }])
  ];
}

export function createModeCheck({
  stateDir, tabs, vendors, runStore, runsReady, providerSlots, getGovernor, activeQueries, setActiveQuery,
  patchActiveQuery, clearActiveQuery, scopesForListedTab, reserveOperationScopes, releaseOperationScopes
}) {
  const notePath = () => path.join(stateDir, 'mode-check.json');
  const readNote = async () => {
    try {
      const note = JSON.parse(await fs.readFile(notePath(), 'utf8'));
      if (Number.isFinite(note?.startedAt) && typeof note.setting?.model === 'string' && Number.isSafeInteger(note.setting.position)) return note;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
    }
    throw new CheckError('mode_check_note_unreadable');
  };
  const removeNote = () => fs.rm(notePath(), { force: true }).catch(() => {});

  // With the one exclusive slot taken, a run that arrives during the check waits
  // or is refused as on a full app. It would otherwise start on whatever level
  // the check has selected. Nothing is awaited between the look at the runs and
  // the slot, so no run starts in between.
  const holdProviderSlots = async (op) => {
    const live = [
      ...providerSlots.snapshot().activeLeases.map((lease) => ({ ...lease, id: lease.runId })),
      ...activeQueries.values(),
      ...runStore.listPage({ status: 'active', includeArchived: true, limit: 500 }).runs
    ];
    if (live.length) {
      const runs = new Map(live.map(({ id, kind, vendorId, status = 'running' }) => [id, { id, kind, vendorId, status }]));
      // A check at work has a note too, and puts its setting back itself.
      const checking = live.some(({ kind }) => kind === op.kind);
      throw new CheckError('runs_active', { runs: [...runs.values()], earlier: checking ? null : await readNote().catch(() => null) });
    }
    await providerSlots.acquire({ runId: op.id, vendorId: 'chatgpt', kind: op.kind, source: op.source, exclusive: true });
  };

  // A read of a page that hangs stays pending until its window closes (Electron
  // 45.8.2), and the provider slot would be held with it.
  const withinLimit = async (step) => {
    let timer;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new CheckError('page_not_answering')), STEP_MS);
    });
    try {
      return await Promise.race([step, limit]);
    } finally {
      clearTimeout(timer);
    }
  };

  const stopRequested = (op, tabId) => op.signal.aborted || op.stopRequested || Boolean(activeQueries.get(tabId)?.stopRequested);

  // Runs `work` on a new tab at the home page or a project page, and closes it.
  const withOwnTab = async (op, projectUrl, work) => {
    const { showTabsByDefault } = await getGovernor();
    const vendor = resolveVendor({ body: { vendorId: 'chatgpt' }, vendors });
    const opening = tabs.createTab({
      name: 'Mode check',
      url: vendor.url,
      vendorId: vendor.id,
      vendorName: vendor.name,
      show: envShowTabsDefault() || showTabsByDefault
    });
    const tabId = await withinLimit(opening).catch((error) => {
      opening.then((late) => tabs.closeTab(late)).catch(() => {});
      throw error;
    });
    const { signal, ...listed } = op;
    const heldScopes = new Set();
    try {
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: listed, tabId });
      // Listed with the runs, so a person or an agent about to restart the app
      // sees it, and a stop on this tab reaches it.
      setActiveQuery(tabId, { ...listed, tabId, vendorId: vendor.id, vendorName: vendor.name, providerSlot: { status: 'leased' } });
      const controller = tabs.getControllerById(tabId);
      const address = projectUrl || vendor.url;
      const projectId = chatGptProjectIdFromUrl(address);
      const isOpen = async () => {
        const url = await controller.getUrl();
        return chatGptProjectIdFromUrl(url) === projectId && !/^[^?#]*\/c\//.test(url);
      };
      const tab = {
        assertNotStopped: () => {
          if (stopRequested(op, tabId)) throw new CheckError('query_aborted');
        },
        // Loads the page if the tab shows another one, or in any case to `reload`.
        open: ({ reload = false } = {}) => withinLimit((async () => {
          if (reload || !await isOpen()) await controller.navigate(address);
          if (!await isOpen()) throw new CheckError('page_not_served');
        })()),
        select: (request) => withinLimit(controller.selectMode({
          ...request,
          onProgress: (patch) => patchActiveQuery(tabId, patch)
        })),
        readOptions: () => withinLimit(controller.listProviderOptions()),
        describeMenu: async (options) => {
          const menu = await withinLimit(controller.describeModelMenu(options));
          assertNoForbiddenSecrets(menu, { field: 'modelMenu' });
          return menu;
        }
      };
      return await runExclusive(controller, () => work(tab));
    } finally {
      // The tab's entry goes with the tab, and the stop is for the whole check.
      op.stopRequested ||= stopRequested(op, tabId);
      clearActiveQuery(tabId, op.id);
      releaseOperationScopes(heldScopes, op.id);
      await withinLimit(tabs.closeTab(tabId)).catch(() => {});
    }
  };

  const checkPage = async ({ op, projectUrl = null, setting, limitKnown }) => {
    const report = { page: projectUrl ? 'project' : 'home', limited: false, limitedUntil: [], results: [], changed: false, endedBy: null };
    // Without a page load, so the setting is back sooner.
    if (op.stopRequested) return { ...report, endedBy: 'query_aborted' };
    const work = async (tab) => {
      const select = async ({ asked, request }) => {
        tab.assertNotStopped();
        await tab.open();
        let confirmed;
        try {
          confirmed = await tab.select(request);
        } catch (error) {
          if (!isRefusal(error)) throw error;
          const refused = refusal(error);
          report.results.push({ asked, ...refused });
          // The setting was noted from a menu without a limit. A limited one may not
          // offer that setting, so what is selected from here on could stay.
          if (refused.status === 'limited' && !limitKnown) {
            Object.assign(report, { limited: true, limitedUntil: error.data.availableOptions.accountLimitedUntil ?? [] });
            throw new CheckError('account_limited');
          }
          // A refusal can leave a dialog open, which would fail the next mode too.
          await tab.open({ reload: true });
          return;
        }
        const options = await tab.readOptions();
        report.results.push({ asked, ...verdict(confirmed, options) });
        report.changed ||= !shows(settingOf(options), settingOf(confirmed.availableOptions));
      };

      await tab.open();
      for (const mode of MODE_REQUESTS) await select(mode);
      const options = await tab.readOptions();
      report.limited = options.accountLimited === true;
      report.limitedUntil = options.accountLimitedUntil ?? [];
      const reached = new Set(report.results.map((result) => result.position));
      for (const offered of offeredRequests(options, { reached, setting })) await select(offered);
      tab.assertNotStopped();
      if (!projectUrl) {
        report.menu = await tab.describeMenu({ limited: report.limited }).catch((error) => ({ error: codeOf(error) }));
        tab.assertNotStopped();
      }
    };
    try {
      await withOwnTab(op, projectUrl, (tab) => work(tab).finally(() => sleep(SAVE_MS)));
    } catch (error) {
      report.endedBy = codeOf(error);
    }
    return report;
  };

  // A new tab for each try, because a page can hang or be closed. Only a page
  // loaded after the selection, and after any save still on its way, shows what
  // the account kept. The model a check stopped on can have no slider, or no level
  // the picker can name, so nothing is asked of the first reading.
  const putSettingBack = async (op, setting) => {
    let result;
    for (const waitMs of [SAVE_MS, 3 * SAVE_MS]) {
      result = { confirmed: false, found: null, code: null };
      try {
        await withOwnTab(op, null, async (tab) => {
          const now = settingOf(await tab.readOptions());
          if (!shows(now, setting)) {
            try {
              // The picker judges a position by the slider of the model it leaves,
              // so the model goes first.
              if (now.model !== setting.model) await tab.select({ modelIntent: setting.model });
              const { effort } = await tab.select(settingRequest({ ...setting, fast: null }));
              // Not on another level, where Fast can be out of sight afterwards.
              if (setting.fast !== null && effort === setting.level) await tab.select(settingRequest(setting));
            } catch (error) {
              // The page still answers, so the reading below says where that left it.
              if (!isRefusal(error)) throw error;
              result.code = codeOf(error);
            }
          }
          await sleep(waitMs);
          await tab.open({ reload: true });
          result.found = settingOf(await tab.readOptions());
          result.confirmed = shows(result.found, setting);
          if (!result.confirmed) result.code ??= menuChange(result.found, setting);
        });
      } catch (error) {
        result.code = codeOf(error);
      }
      if (result.confirmed) break;
      await sleep(waitMs);
    }
    return result;
  };

  // Puts back what an earlier check noted. Its note is removed once the setting
  // is back, or once the report can say that the check cannot select it: the
  // setting this check found is selected again then, and no mode is checked, so
  // the report comes at once. A caller that is gone leaves the note.
  const settleEarlierNote = async (op) => {
    const note = await readNote();
    if (!note) return null;
    const earlier = { ...note, found: null, putBack: { confirmed: false, found: null, code: null }, givenUp: false };
    try {
      earlier.found = await withOwnTab(op, null, async (tab) => settingOf(await tab.readOptions()));
    } catch (error) {
      earlier.putBack.code = codeOf(error);
      return earlier;
    }
    earlier.putBack = await putSettingBack(op, note.setting);
    if (!earlier.putBack.confirmed && CANNOT_SELECT.includes(earlier.putBack.code)) {
      const kept = await putSettingBack(op, earlier.found);
      earlier.putBack.found = kept.found;
      // A reading that names no model cannot show that it is selected again.
      earlier.givenUp = kept.confirmed && earlier.found.model !== null && !op.signal.aborted;
    }
    if (earlier.putBack.confirmed || earlier.givenUp) await removeNote();
    return earlier;
  };

  // Has the picker select the setting the menu shows, which changes nothing, and
  // notes it. What the picker refuses here it would refuse at the end, so the
  // check must not leave it.
  const noteSetting = async (op, tab) => {
    const options = await tab.readOptions();
    const setting = settingOf(options);
    const missing = SETTING_FIELDS.filter((field) => setting[field] === null);
    if (missing.length) throw new CheckError('model_setting_unreadable', { missing });
    // Nothing on the menu shows whether the level it stands on is closed. The
    // lowest one was open in the one limited menu read (2026-12-24).
    if (options.accountLimited && setting.position !== options.efforts[0].sliderIndex) {
      throw new CheckError('model_setting_not_selectable', { setting, code: 'account_limited', reason: 'current_level_may_be_closed' });
    }
    try {
      await tab.select(settingRequest(setting));
    } catch (error) {
      if (!isRefusal(error)) throw error;
      const { code, reason } = refusal(error);
      throw new CheckError('model_setting_not_selectable', { setting, code, reason });
    }
    await atomicWriteJson(notePath(), { startedAt: op.startedAt, setting }, { mode: 0o600 });
    return { setting, limitKnown: options.accountLimited === true };
  };

  // Once the slot is taken every end is a report, because it must say what
  // became of a setting that this check or an earlier one noted.
  const checkModes = async ({ projectUrl = null, signal }) => {
    await runsReady;
    const op = { id: crypto.randomUUID(), kind: 'mode-check', source: 'http', startedAt: Date.now(), phase: 'applying_mode', stopRequested: false, signal };
    await holdProviderSlots(op);
    const report = { ok: true, earlier: null, notStarted: null, setting: null, pages: [], putBack: null };
    try {
      report.earlier = await settleEarlierNote(op);
      if (!report.earlier || report.earlier.putBack.confirmed) {
        const { setting, limitKnown } = await withOwnTab(op, null, (tab) => noteSetting(op, tab));
        report.setting = setting;
        const home = await checkPage({ op, setting, limitKnown });
        report.pages.push(home);
        if (projectUrl && home.endedBy !== 'account_limited') report.pages.push(await checkPage({ op, projectUrl, setting, limitKnown }));
        report.putBack = await putSettingBack(op, setting);
        if (report.putBack.confirmed) await removeNote();
      }
    } catch (error) {
      report.notStarted = { code: codeOf(error), data: error instanceof CheckError ? error.data : null };
    } finally {
      providerSlots.release(op.id);
    }
    report.noteLeft = await fs.access(notePath()).then(() => true, () => false);
    return report;
  };

  return { checkModes };
}
