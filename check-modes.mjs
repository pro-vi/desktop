#!/usr/bin/env node
import { defaultStateDir } from './state.mjs';
import { ensureDesktopRunning, isNoReply, requestJson } from './mcp-lib.mjs';

const USAGE = 'npm run check-modes -- [--project <ChatGPT project URL>]';
const HELP = `Select every ChatGPT mode, every level of the slider they share, every surface and every model in the running
app, the way a query does, and send nothing.

Usage:
  ${USAGE}

It refuses to start while a run is active, and no run starts until it ends. The account's model and level
change while it works and are put back at the end.

Exit codes:
  0 every mode the account offers works and the setting is back
  1 a mode is broken
  2 the check could not run, or ended early with the setting back
  3 the setting that this check or an earlier one noted is not back, or may not be
  4 nothing is broken, but no selection changed what the menu shows, so selecting was not tested
  64 usage, 75 a run is active, 130 stopped by a signal

On an account that ChatGPT is limiting, a level that is closed and one that was renamed look the same. Both are
LIMITED, and neither fails the check. If the menu shows the limit only after the check has begun, the check ends there.
`;

const NOTE = 'mode-check.json in the state folder';
const LABELS = { works: 'works', limited: 'LIMITED', 'turned-off': 'turned off', broken: 'BROKEN' };

// The picker gives a model or a level by its name, or a level by its slider position from 0.
const levelText = (value) => (typeof value === 'number' ? `level ${value + 1}` : value ?? 'nothing readable');
const withReason = (code, reason) => (reason ? `${code}: ${reason}` : code);

function settingText({ model, level, position, fast }) {
  return `${model ?? 'no model shown'}, ${level ?? 'no level named'}${position === null ? '' : ` (level ${position + 1})`}${fast === null || fast === undefined ? '' : `, Fast ${fast ? 'on' : 'off'}`}`;
}

function resultText({ asked, status, code, reason, expected, observed, confirmed, readAgain, foundOpen, ...shown }) {
  const detail = status === 'works' ? settingText(shown) : [
    withReason(code, reason),
    expected === undefined ? null : `expected ${levelText(expected)}${observed === undefined ? '' : `, the page shows ${levelText(observed)}`}`,
    confirmed === undefined ? null : `the picker confirmed ${confirmed}, but the menu read again shows ${readAgain}`,
    foundOpen ? `found open: ${foundOpen.join(', ') || 'none'}` : null
  ].filter(Boolean).join('; ');
  return `  ${LABELS[status].padEnd(11)} ${asked.padEnd(22)} ${detail}`;
}

function menuLines(menu) {
  if (menu.error) return [`  could not be read: ${menu.error}`];
  const rows = ({ rows }) => rows.map(({ text, tag, attributes, otherAttributes }) => `    <${[
    tag, ...Object.entries(attributes).map(([name, value]) => `${name}="${value}"`), ...otherAttributes
  ].join(' ')}> ${text}`);
  const words = (found) => found.map((item) => `${item.words.join(' + ')} (in ${item.place})`).join('; ') || 'none seen';
  const { pointedAt, lateRows, limitEnds, pressedPosition: pressed } = menu;
  return [
    `  data-merged-picker: ${menu.mergedPicker ?? 'absent'}`,
    '  Rows beside the slider:', ...rows(menu.sliderView),
    '  Rows of the model list:', ...rows(menu.modelList),
    `  Rows that came after the list: ${lateRows.map(({ text, afterMs }) => `${text} (${afterMs} ms)`).join(', ') || 'none seen'}`,
    ...pointedAt.map(({ text, now }) => `  Pointing at "${text}": ${now === text ? 'its text stayed' : `its text became "${now}"`}`),
    `  Words about a limit, beside the slider: ${words(menu.sliderView.limitWords)}`,
    `  Words about a limit, at the model list: ${words(menu.modelList.limitWords)}`,
    // An app from before this reading gives none.
    ...(limitEnds ? [`  What follows "until" in a text about a limit: ${[
      ...limitEnds.dates, ...limitEnds.shapes.map((shape) => `${shape} (not recognised as a date)`)
    ].join('; ') || 'none seen'}`] : []),
    ...(pressed ? [
      `  A press on level ${pressed.level}, beside the current one: ${pressed.thumbMoved === null ? 'slider gone' : `thumb ${pressed.thumbMoved ? 'moved' : 'stayed'}, level shown ${pressed.levelShown ?? 'unnamed'}`}, menu ${pressed.menuOpen ? 'open' : 'closed'}, dialogs opened ${pressed.dialogsOpened}, ${pressed.leftPage ? 'LEFT THE PAGE' : 'same page'}`,
      `  Words about a limit after that press: ${words(pressed.limitWords)}`
    ] : [])
  ];
}

function exitCodeFor({ earlier, notStarted, pages, putBack, noteLeft }) {
  if ((earlier && !earlier.putBack.confirmed) || (putBack ? !putBack.confirmed : noteLeft)) return 3;
  if (pages.some(({ results }) => results.some(({ status }) => status === 'broken'))) return 1;
  if (notStarted || pages.some(({ endedBy }) => endedBy)) return 2;
  return pages.some(({ changed }) => changed) ? 0 : 4;
}

function notBackText(setting, { found, code }, noteLeft) {
  return [
    `THE SETTING IS NOT BACK. It was ${settingText(setting)}.`,
    found ? `The menu now shows ${settingText(found)}.` : 'What the menu shows now could not be read.',
    code ? `Reason: ${code}.` : null,
    noteLeft
      ? `Run this check again and it will first try to put that setting back, or set it in ChatGPT and delete ${NOTE}.`
      : 'Its note is gone, so set it in ChatGPT yourself.'
  ].filter(Boolean).join(' ');
}

function earlierText({ startedAt, setting, found, putBack, givenUp }, noteLeft) {
  const before = `The check started ${new Date(startedAt).toISOString()} had not put the setting back.`;
  if (putBack.confirmed) return `${before} This one has, before anything else: ${settingText(setting)}. The menu showed ${settingText(found)} until then.`;
  if (!givenUp) return `${before} This one could not either, so it checked no mode. ${found ? `When it began the menu showed ${settingText(found)}. ` : ''}${notBackText(setting, putBack, noteLeft)}`;
  return `${before} THAT SETTING IS NOT BACK: ${settingText(setting)}. The check cannot select it in the menu as it is now (${putBack.code}), so set it in ChatGPT yourself; it is no longer noted. The menu shows what this check found: ${settingText(found)}. No mode was checked. Run this again for that.`;
}

function notStartedText({ code, data }) {
  if (code === 'mode_check_note_unreadable') return `Not started: ${NOTE} cannot be read. An earlier check wrote it before it changed the model or level, so THE SETTING MAY NOT BE BACK. Look at it in ChatGPT, then delete the file.`;
  if (code === 'model_setting_unreadable') return `Not started: the menu did not show the current ${data.missing.join(' and ')}, so it could not be put back.`;
  if (code !== 'model_setting_not_selectable') return `Not started: ${code}`;
  const remedy = { option_disabled: 'Set another model in ChatGPT', current_level_may_be_closed: 'Set the lowest level in ChatGPT' }[data.reason];
  return [
    `Not started: the current setting, ${settingText(data.setting)}, might not be selectable again (${withReason(data.code, data.reason)}).`,
    remedy ? `${remedy}, then run this again.` : 'The picker refused it where it already is.'
  ].join(' ');
}

function reportText(report) {
  const { earlier, notStarted, setting, pages, putBack, noteLeft } = report;
  const lines = [];
  if (earlier) lines.push(earlierText(earlier, noteLeft));
  if (notStarted) lines.push(notStartedText(notStarted));
  if (setting) lines.push(`Setting before the check: ${settingText(setting)}.`);
  for (const { page, limited, limitedUntil, results, endedBy } of pages) {
    const until = (limitedUntil || []).map((date) => ` until ${date}`).join(' and');
    lines.push('', `${page === 'home' ? 'Home page' : 'Project page'}${limited ? ` (ChatGPT is limiting this account${until}, judging by its model menu)` : ''}`);
    lines.push(...results.map(resultText));
    if (endedBy) lines.push(`  Ended early: ${endedBy}. What is not listed was not tried.`);
  }
  const menu = pages[0]?.menu;
  if (menu) lines.push('', 'The model menu as the page has it:', ...menuLines(menu));
  if (putBack) {
    const count = (wanted) => pages.flatMap(({ results }) => results).filter(({ status }) => status === wanted).length;
    lines.push('', `${count('works')} work, ${count('broken')} broken, ${count('turned-off')} turned off, ${count('limited')} refused by the account's limit and so not checked.`);
    if (!pages.some(({ changed }) => changed)) lines.push('NO SELECTION CHANGED WHAT THE MENU SHOWS, so this run does not show that selecting works.');
    lines.push(putBack.confirmed ? `The setting is back, read from a newly loaded page: ${settingText(putBack.found)}.` : notBackText(setting, putBack, noteLeft));
    if (putBack.confirmed && noteLeft) lines.push(`Delete ${NOTE}: the check could not, and the next one would put this setting back again.`);
  }
  return lines.join('\n');
}

function refusalText(code, data) {
  if (code === 'runs_active') {
    const runs = data.runs.map(({ id, kind, vendorId, status }) => `  ${id} ${kind} ${vendorId || ''} ${status}`);
    return ['Not started: a run is active. Nothing was selected.', ...runs,
      ...(data.earlier ? [`An earlier check has not put this setting back: ${settingText(data.earlier.setting)}. Run this again when the run ends.`] : [])
    ].join('\n');
  }
  if (code === 'not_found') return 'The running app is from before this check. Restart it on the current code, once no run is active. Nothing was selected.';
  if (code === 'app_not_running') return 'No Agentify Desktop is running. Nothing was selected.';
  return `The check could not run: ${code}`;
}

async function main(args) {
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const projectUrl = args[0] === '--project' ? args[1] : undefined;
  if (args.length && (args.length !== 2 || !projectUrl)) {
    process.stderr.write(`usage: ${USAGE}\n`);
    return 64;
  }
  try {
    const conn = await ensureDesktopRunning({ stateDir: defaultStateDir(), start: false });
    process.stderr.write('Checking. This takes a few minutes.\n');
    const report = await requestJson({ ...conn, method: 'POST', path: '/modes/check', body: { projectUrl } });
    process.stdout.write(`${reportText(report)}\n`);
    return exitCodeFor(report);
  } catch (error) {
    if (isNoReply(error)) {
      process.stderr.write('The app did not answer to the end. THE SETTING MAY NOT BE BACK. Run this check again and it will put back what this one noted.\n');
      return 3;
    }
    const reply = error.data?.body;
    const code = reply?.error || error.message;
    process.stderr.write(`${refusalText(code, reply?.data)}\n`);
    if (code === 'invalid_chatgpt_url') return 64;
    if (code === 'runs_active') return 75;
    return 2;
  }
}

// The app sees the connection close and puts the setting back.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    process.stderr.write('Stopped. The app ends the check and puts the setting back. Run it again to see that it did.\n');
    process.exit(130);
  });
}
process.exitCode = await main(process.argv.slice(2));
