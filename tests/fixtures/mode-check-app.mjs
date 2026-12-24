// The app's HTTP server, tab manager and ChatGPT controller over fake pages that
// share one account. Each page keeps its own selection, saves it to the account a
// moment later, and loses a save that is still waiting when it is loaded again or
// closed. That is the harder case for the check; how the live page saves was not
// looked at (2026-12-24). The account is a file, so it outlives an app that a test
// runs as a program and kills. A check runs on a clock of the app's own.
import fs from 'node:fs';
import path from 'node:path';
import { startHttpApi } from '../../http-api.mjs';
import { createProviderControllerFactory } from '../../provider-controller-factory.mjs';
import { createProviderTabOperationLeases } from '../../provider-tab-operation-leases.mjs';
import { writeState, writeToken } from '../../state.mjs';
import { TabManager } from '../../tab-manager.mjs';
import { AppClock } from './app-clock.mjs';
import { CHAT_ONLY_LEVELS, LIMITED_LEVELS, createChatOnlyMenuPage, createLimitedAccountMenuPage } from './chat-only-model-menu.mjs';

const READY = {
  readyState: 'complete', blocked: false, promptVisible: true, kind: null, projectAccess: null, indicators: {},
  chatSurface: { active: true, action: 'none', reason: 'chat_surface_confirmed' }
};

export async function startModeCheckApp({ stateDir, limited = false, menu = {}, saveDelayMs = 150, onPage = () => {} }) {
  const accountFile = path.join(stateDir, 'account.json');
  const account = {
    read: () => JSON.parse(fs.readFileSync(accountFile, 'utf8')),
    write: (setting) => fs.writeFileSync(accountFile, JSON.stringify(setting))
  };
  if (!fs.existsSync(accountFile)) account.write(limited ? { model: 'GPT-6.2 Sol', level: 'Instant' } : { model: 'Latest', level: 'Medium' });

  // From hold(), no page answers once the account stands on `setting`, until the
  // returned function is called. A test can then act between two selections.
  let holding = null;
  const hold = (setting) => {
    const gate = { setting, ...Promise.withResolvers() };
    holding = gate;
    return () => {
      holding = null;
      gate.resolve();
    };
  };
  const held = async () => {
    if (!holding) return;
    const now = account.read();
    if (Object.entries(holding.setting).every(([field, value]) => now[field] === value)) await holding.promise;
  };

  const pages = [];
  const levelsOf = menu.levels || (limited ? LIMITED_LEVELS : CHAT_ONLY_LEVELS);
  const createSession = async ({ url, onClosed }) => {
    const page = (limited ? createLimitedAccountMenuPage : createChatOnlyMenuPage)({ ...menu, ...account.read(), url });
    const { state } = page;
    const local = { model: state.model, step: state.step, fast: state.fast };
    let saving = null;
    const save = () => {
      clearTimeout(saving);
      saving = setTimeout(() => account.write({ model: local.model, level: levelsOf[local.model][local.step], ...(local.fast === null ? {} : { fast: local.fast }) }), saveDelayMs);
    };
    for (const field of Object.keys(local)) {
      Object.defineProperty(state, field, { get: () => local[field], set: (value) => { local[field] = value; save(); } });
    }
    const { evaluate, navigate } = page;
    // Drawing the page is most of the work, and a wait reads it again and again. What
    // it shows follows from its state alone, so while that stays the same the last
    // answer does too. `slid` counts readings, and moves something only with `slideIn`.
    let last = {};
    const read = async (js) => {
      const shown = JSON.stringify([page.url, menu.slideIn ? state : { ...state, slid: 0 }]);
      if (js !== last.js || shown !== last.shown) last = { js, shown, value: await evaluate(js) };
      return structuredClone(last.value);
    };
    page.evaluate = async (js) => {
      await held();
      return js.includes('const hasTurnstile') ? { url: page.url, title: 'A private chat title', ...READY } : await read(js);
    };
    page.navigate = async (next) => {
      clearTimeout(saving);
      await navigate(next);
      const kept = account.read();
      Object.assign(local, { model: kept.model, step: levelsOf[kept.model].indexOf(kept.level), fast: kept.fast ?? local.fast });
      Object.assign(state, { open: false, view: 'simple', dialog: false });
    };
    pages.push(page);
    await onPage(page, pages.length);
    let closed = false;
    return {
      page,
      presenter: { isVisible: () => false, isMinimized: () => false },
      isClosed: () => closed,
      close: async () => {
        await page.beforeClose?.();
        closed = true;
        page.closed = true;
        clearTimeout(saving);
        onClosed?.();
      }
    };
  };

  const tabs = new TabManager({ browserBackend: { createSession }, createController: createProviderControllerFactory({ stateDir }) });
  const vendors = [{ id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/', status: 'supported' }];
  const defaultTabId = await tabs.createTab({ key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', url: vendors[0].url, protectedTab: true });
  const server = await startHttpApi({
    port: 0, token: 'secret', tabs, defaultTabId, vendors, serverId: 'mode-check-app', stateDir,
    getStatus: async () => ({ ok: true }), getSettings: async () => ({ maxInflightQueries: 2 }),
    providerTabOperations: createProviderTabOperationLeases()
  });
  const clock = new AppClock();
  const [answer] = server.listeners('request');
  server.removeAllListeners('request');
  const app = { server, port: server.address().port, tabs, pages, account, clock, hold, checkResponse: null };
  server.on('request', (req, res) => {
    if (req.url !== '/modes/check') return answer(req, res);
    app.checkResponse = res;
    return clock.run(() => answer(req, res));
  });
  await writeToken('secret', stateDir);
  await writeState({ port: app.port, serverId: 'mode-check-app' }, stateDir);
  return app;
}

if (import.meta.main) {
  // Ends with the test run that started it, however that ends.
  process.once('disconnect', () => process.exit());
  const { hold, ...options } = JSON.parse(process.argv[2]);
  const app = await startModeCheckApp(options);
  if (hold) app.hold(hold);
}
