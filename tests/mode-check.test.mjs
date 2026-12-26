import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { text } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createToolServer } from '../mcp-tool-server.mjs';
import { writeState, writeToken } from '../state.mjs';
import { startModeCheckApp } from './fixtures/mode-check-app.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_URL = 'https://chatgpt.com/';
const PROJECT_URL = 'https://chatgpt.com/g/g-p-00000000000000000000000000000000/project';
// STEP_MS in http/mode-check.mjs.
const STEP_LIMIT_MS = 120_000;
// Few levels, because each selection reads the page dozens of times.
const LEVELS = { Latest: ['Instant', 'Medium', 'High', 'Pro'], 'GPT-6.2': ['Instant', 'Medium'] };

// One hook for everything a test opens: node:test skips the hooks added after one
// that fails (Node 24.14.0), and a server left open keeps this file running.
async function setup(t, account = null) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mode-check-'));
  const closers = [];
  let clock = null;
  t.after(async () => {
    for (const close of closers) await close();
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const file = (name) => path.join(stateDir, name);
  const readJson = async (name) => JSON.parse(await fs.readFile(file(name), 'utf8'));
  if (account) await fs.writeFile(file('account.json'), JSON.stringify(account));

  return {
    stateDir,
    closers,
    readJson,
    writeNote: (content) => fs.writeFile(file('mode-check.json'), content),
    hasNote: () => fs.access(file('mode-check.json')).then(() => true, () => false),
    account: () => readJson('account.json'),
    levelNow: async () => (await readJson('account.json').catch(() => ({}))).level,
    startApp: async (options) => {
      const app = await startModeCheckApp({ stateDir, ...options });
      ({ clock } = app);
      closers.push(async () => {
        app.server.closeAllConnections();
        await new Promise((resolve) => app.server.close(resolve));
        await app.server.flushToolUsage();
      });
      app.request = async (method, route, body) => {
        const res = await fetch(`http://127.0.0.1:${app.port}${route}`, {
          method, headers: { authorization: 'Bearer secret', 'content-type': 'application/json' }, body: body && JSON.stringify(body),
          // A run that wrongly starts while the pages are held would never answer.
          signal: AbortSignal.timeout(60_000)
        });
        return { status: res.status, data: await res.json() };
      };
      return app;
    },
    run: (...args) => {
      const child = spawn(process.execPath, [path.join(root, 'check-modes.mjs'), ...args], {
        env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir }, stdio: ['ignore', 'pipe', 'pipe']
      });
      closers.unshift(() => child.kill('SIGKILL'));
      let late = false;
      const limit = setTimeout(() => { late = true; child.kill('SIGKILL'); }, 180_000);
      const done = Promise.all([text(child.stdout), text(child.stderr), new Promise((resolve) => child.once('close', resolve))])
        .then(([out, err, code]) => {
          clearTimeout(limit);
          if (late) throw new Error(`the command did not end in 180 s; ${clock ?? 'no app runs in this process'}; it printed: ${out}${err}`);
          return { out, err, code };
        });
      return { child, done };
    }
  };
}

async function until(condition, what) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(20);
  }
  throw new Error(`never happened: ${what}`);
}

async function killAndTell(app, child) {
  child.kill('SIGKILL');
  await until(() => app.checkResponse.closed, 'the app has seen the connection close');
}

function assertNothingTypedOrSent(app) {
  for (const page of app.pages) {
    assert.deepEqual([page.state.composerText, page.state.composerClicks, page.state.sends], ['', 0, 0]);
    assert.deepEqual(page.keys.filter((key) => !['Escape', 'ArrowLeft', 'ArrowRight'].includes(key)), []);
  }
}

function assertOwnTabsClosed(app) {
  assert.equal(app.pages.slice(1).every((page) => page.closed), true);
  assert.deepEqual(app.tabs.listTabs().map((tab) => tab.key), ['default']);
}

async function assertNothingHeld(app) {
  const { runtime } = (await app.request('GET', '/status')).data;
  assert.deepEqual([runtime.inflightQueries, runtime.activeQueries], [0, []]);
  assertOwnTabsClosed(app);
}

// Connects an agent to this app. The function it returns calls a tool that must be
// refused, and returns the first line of the refusal. After it come the ID and the
// failure record of a run that failed.
async function agent(t, stateDir) {
  const client = new Client({ name: 'mode-check-test', version: '1.0.0' }, { capabilities: {} });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createToolServer({ folder: stateDir, argv: [], env: { AGENTIFY_DESKTOP_STATE_DIR: stateDir } }).connect(serverSide);
  await client.connect(clientSide);
  return async (name, args) => {
    const { isError, content } = await client.callTool({ name: `agentify_${name}`, arguments: args });
    assert.equal(isError, true, name);
    return content[0].text.split('\n')[0];
  };
}

const line = (status, asked) => new RegExp(`^  ${status} +${asked} `, 'm');

// Several at once: each has an app of its own, with its own clock.
describe('check-modes', { concurrency: 8 }, () => {
  test('selects everything the menu offers on both pages, sends nothing, and puts the setting back', async (t) => {
    const account = { model: 'GPT-6.2', level: 'Medium', fast: true };
    const state = await setup(t, account);
    let moved = false;
    const app = await state.startApp({
      menu: { levels: LEVELS },
      onPage: (page) => {
        const { evaluate } = page;
        page.evaluate = (js) => {
          // As if a press had led from the project page to one of its chats.
          if (!moved && page.url === PROJECT_URL && page.state.history.length) {
            moved = true;
            page.url = PROJECT_URL.replace('/project', '/c/a-private-chat');
          }
          return evaluate(js);
        };
      }
    });
    const release = app.hold({ level: 'Pro' });
    const command = state.run('--project', PROJECT_URL);
    await until(async () => await state.levelNow() === 'Pro', 'the modes are being checked');

    // The provider slots are held, so no run starts on a level the check selected.
    const run = await app.request('POST', '/query', { key: 'other', prompt: 'A private question' });
    assert.deepEqual([run.status, run.data.error], [429, 'rate_limited']);
    const second = await state.run().done;
    assert.equal(second.code, 75);
    assert.match(second.err, /mode-check chatgpt running/);
    assert.doesNotMatch(second.err, /earlier check/);

    const before = app.clock.now();
    release();
    const { out, code } = await command.done;
    assert.equal(code, 0, out);
    // What the code waits for by itself, on two pages: about 45 s.
    assert.ok(app.clock.now() - before < 120_000, `the check waited ${app.clock.now() - before} ms`);
    for (const asked of [
      'extended-pro', 'thinking', 'instant', 'level 3', 'surface chat', 'Fast off', 'model GPT-6.2', 'model Latest'
    ]) assert.equal(out.match(new RegExp(line('works', asked), 'gm'))?.length, 2, asked);
    assert.match(out, /16 work, 0 broken, 0 turned off, 0 refused/);
    assert.match(out, /The setting is back, read from a newly loaded page: GPT-6\.2, Medium \(level 2\), Fast on\./);
    assert.doesNotMatch(out, /g-p-|private|secret|https?:/);
    const [projectPage, ...others] = app.pages.filter((page) => page.navigations.includes(PROJECT_URL));
    assert.deepEqual([moved, others, projectPage?.url, projectPage?.navigations], [true, [], PROJECT_URL, [PROJECT_URL, PROJECT_URL]]);
    assert.equal(app.pages.filter((page) => page !== projectPage).every((page) => page.url === HOME_URL), true);
    assert.deepEqual(await state.account(), account);
    assert.equal(await state.hasNote(), false);
    assertNothingTypedOrSent(app);
    await app.tabs.closeTab(app.tabs.listTabs().find((tab) => tab.key === 'other').id);
    assertOwnTabsClosed(app);
  });

  test('while it runs, an agent that queries, waits for it or reads it is told so', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({ menu: { levels: LEVELS } });
    const refused = await agent(t, state.stateDir);
    const release = app.hold({ level: 'Pro' });
    const command = state.run();
    await until(async () => await state.levelNow() === 'Pro', 'the modes are being checked');
    const runtime = async () => (await app.request('GET', '/status')).data.runtime;
    const [{ id: runId }] = (await runtime()).activeQueries;
    const why = 'A check of the ChatGPT modes (npm run check-modes) is running, and no run can start beside it. Try again in a few minutes.';
    assert.equal(await refused('query', { key: 'other', prompt: 'A private question' }), `rate_limited: ${why}`);
    assert.equal(await refused('image_gen', { key: 'other', prompt: 'A private picture' }), `rate_limited: ${why}`);
    for (const answerOnly of [undefined, true]) {
      assert.equal(await refused('wait_run', { runId, answerOnly }), `run_not_found: ${why}`);
      assert.equal(await refused('get_run', { runId, answerOnly }), `run_not_found: ${why}`);
    }
    assert.equal(await refused('get_run', { runId: 'another-id' }), 'run_not_found');
    await killAndTell(app, command.child);
    release();
    await until(async () => (await runtime()).inflightQueries === 0, 'the check has ended');
    assert.equal(await refused('get_run', { runId }), 'run_not_found');
  });

  test('a menu that renamed a level fails and names the mode', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({ menu: { levels: { Latest: ['Instant', 'Medium', 'Max'] } } });
    const { out, code } = await state.run().done;
    assert.equal(code, 1);
    assert.match(out, /^  BROKEN +extended-pro +effort_intent_unsupported: level_not_on_slider; found open: Medium, Max, Instant$/m);
    assert.match(out, line('works', 'thinking'));
    assert.deepEqual(await state.account(), { model: 'Latest', level: 'Medium' });
    assertNothingTypedOrSent(app);
  });

  // Reading these menus works; only selecting in them fails.
  for (const [how, ignoreModelClicks, reason] of [
    ['stays open', true, 'picker_confirmation_failed: model_not_selected; expected Latest$'],
    ['closes', 'closes', 'selection_not_shown; the picker confirmed Latest, .+, but the menu read again shows GPT-6\\.2, ']
  ]) {
    test(`a model list that ${how} and selects nothing fails every mode`, async (t) => {
      const state = await setup(t, { model: 'GPT-6.2', level: 'Medium' });
      await state.startApp({ menu: { levels: { Latest: ['Instant', 'Medium', 'Pro'], 'GPT-6.2': ['Instant', 'Medium', 'Pro'] }, ignoreModelClicks } });
      const { out, code } = await state.run().done;
      assert.equal(code, 1, out);
      for (const mode of ['extended-pro', 'thinking', 'instant']) assert.match(out, new RegExp(`^  BROKEN +${mode} +${reason}`, 'm'));
      assert.match(out, line('BROKEN', 'model Latest'));
    });
  }

  test('a limited account is reported as limited, its menu is described, and no dialog is pressed', async (t) => {
    const state = await setup(t);
    const levels = { 'GPT-6.2 Sol': ['Instant', 'Medium', 'High'], 'GPT-6.3 Astra': ['Light', 'Pro'], 'GPT-6.1 Terra': ['Light'] };
    const limitTexts = ['Astra usage is paused until Dec 27, 3:00 PM. Add credits to go on.', 'Terra usage is paused until Ada returns on day 3.'];
    const app = await state.startApp({ limited: true, menu: { levels, closedLevelDialog: true, limitTexts } });
    const { out, code } = await state.run().done;
    assert.equal(code, 4, out);
    assert.match(out, /NO SELECTION CHANGED WHAT THE MENU SHOWS/);
    assert.match(out, /^Home page \(ChatGPT is limiting this account until Dec 27, 3:00 PM, judging by its model menu\)$/m);
    assert.match(out, /^  What follows "until" in a text about a limit: Dec 27, 3:00 PM; <word> <word> <word> <word> <number> \(not recognised as a date\)$/m);
    assert.doesNotMatch(out, /paused|Ada/);
    assert.match(out, /^  LIMITED +extended-pro +account_limited: dialog_opened; found open: Instant$/m);
    assert.match(out, line('LIMITED', 'thinking'));
    assert.match(out, line('works', 'instant'));
    assert.match(out, line('LIMITED', 'model GPT-6.3 Astra'));
    assert.match(out, /data-merged-picker: true/);
    assert.match(out, /<div role="menuitem"> Add credits/);
    assert.match(out, /<div role="menuitemradio" aria-checked="false" aria-disabled="true"> GPT-6\.3 Astra/);
    assert.match(out, /Pointing at "Add credits": its text stayed/);
    assert.match(out, /A press on level 2, beside the current one: thumb stayed, level shown Instant, menu open, dialogs opened 1, same page/);
    assert.deepEqual(app.pages.map((page) => page.state.creditsClicks + page.state.dialogClicks).filter(Boolean), []);
    assertNothingTypedOrSent(app);
    assertOwnTabsClosed(app);
  });

  test('a limited account passes when a level that is still open can be selected', async (t) => {
    const state = await setup(t);
    const levels = { 'GPT-6.2 Sol': ['Instant', 'Medium'], 'GPT-6.3 Astra': ['Pro'] };
    await state.startApp({ limited: true, menu: { levels, openLevels: ['Instant', 'Medium'], disabledModels: ['GPT-6.3 Astra'] } });
    const { out, code } = await state.run().done;
    assert.equal(code, 0, out);
    assert.match(out, line('LIMITED', 'extended-pro'));
    assert.match(out, line('works', 'thinking'));
  });

  test('a limit that shows only at the first mode ends the check before it changes the setting', async (t) => {
    const state = await setup(t, { model: 'Latest', level: 'High' });
    await state.startApp({
      menu: { levels: LEVELS, limitTexts: ['Usage is paused until Dec 27, 3:00 PM.'] },
      // The page the modes are checked on learns of the limit once its menu has been read and closed.
      onPage: (page, number) => {
        if (number !== 3) return;
        const { evaluate, state: shown } = page;
        let wasOpen = false;
        page.evaluate = async (js) => {
          if (wasOpen && !shown.open) Object.assign(shown, { creditsShown: true, disabledModels: ['GPT-6.2'], openLevels: ['Instant'] });
          wasOpen = shown.open;
          return await evaluate(js);
        };
      }
    });
    const { out, code } = await state.run('--project', PROJECT_URL).done;
    assert.equal(code, 2, out);
    assert.match(out, line('LIMITED', 'extended-pro'));
    assert.doesNotMatch(out, /thinking|Project page/);
    assert.match(out, /^Home page \(ChatGPT is limiting this account until Dec 27, 3:00 PM, judging by its model menu\)$/m);
    assert.match(out, /Ended early: account_limited/);
    assert.match(out, /The setting is back, read from a newly loaded page: Latest, High \(level 3\)/);
    assert.equal(await state.levelNow(), 'High');
  });

  test('an app killed between two modes leaves a note, and the next check puts that setting back', async (t) => {
    const state = await setup(t);
    const app = spawn(process.execPath, [
      path.join(root, 'tests/fixtures/mode-check-app.mjs'), JSON.stringify({ stateDir: state.stateDir, menu: { levels: LEVELS }, hold: { level: 'Pro' } })
    ], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    state.closers.push(() => app.kill('SIGKILL'));
    await until(async () => (await state.readJson('state.json').catch(() => null))?.port, 'the app is up');
    const cut = state.run();
    await until(async () => await state.levelNow() === 'Pro', 'the first mode is saved to the account');
    app.kill('SIGKILL');
    const { err, code } = await cut.done;
    assert.equal(code, 3);
    assert.match(err, /THE SETTING MAY NOT BE BACK/);
    assert.deepEqual((await state.readJson('mode-check.json')).setting, { model: 'Latest', level: 'Medium', position: 1, fast: null });
    assert.notEqual(await state.levelNow(), 'Medium');

    await state.startApp({ menu: { levels: LEVELS } });
    const next = await state.run().done;
    assert.equal(next.code, 0, next.out);
    assert.match(next.out, /had not put the setting back\. This one has, before anything else: Latest, Medium \(level 2\)\./);
    assert.equal(await state.levelNow(), 'Medium');
    assert.equal(await state.hasNote(), false);
  });

  test('a killed command, and a stop, end the check early with the setting back', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({ menu: { levels: LEVELS } });
    let release = app.hold({ level: 'Pro' });
    const killed = state.run();
    await until(async () => await state.levelNow() === 'Pro', 'the first mode is saved to the account');
    await killAndTell(app, killed.child);
    release();
    await until(async () => !(await state.hasNote()), 'the note is gone');
    assert.equal(await state.levelNow(), 'Medium');
    assert.equal(app.pages.some((page) => page.state.history.includes('High')), false);
    const runtime = async () => (await app.request('GET', '/status')).data.runtime;
    await until(async () => (await runtime()).inflightQueries === 0, 'the slots are free');
    assertOwnTabsClosed(app);

    // The tab that notes the setting is stopped, and the check goes on in other tabs.
    const tabsBefore = app.pages.length;
    release = app.hold({ level: 'Medium' });
    const stopped = state.run('--project', PROJECT_URL);
    await until(async () => (await runtime()).activeQueries.length, 'the check is listed');
    const [{ tabId, kind }] = (await runtime()).activeQueries;
    assert.equal(kind, 'mode-check');
    const stopping = app.request('POST', '/query/stop', { tabId });
    await until(async () => (await runtime()).activeQueries[0].stopRequested, 'the stop has arrived');
    release();
    await stopping;
    const { out, code } = await stopped.done;
    assert.equal(code, 2);
    assert.equal(out.match(/Ended early: query_aborted/g).length, 2);
    assert.equal(app.pages.some((page) => page.navigations.includes(PROJECT_URL)), false);
    assert.match(out, /The setting is back/);
    assert.deepEqual(app.pages.slice(tabsBefore).flatMap((page) => page.state.history), []);
    assertNothingTypedOrSent(app);
  });

  // As chrome-cdp-backend.mjs raises a protocol error: with data, and no code of its own.
  const closedPage = Object.assign(new Error('Inspected target navigated or closed'), { data: { code: -32000 } });
  for (const [how, fail, reason] of [
    ['stops answering', (app) => { app.clock.passLimits(STEP_LIMIT_MS); return new Promise(() => {}); }, 'page_not_answering'],
    ['closes', () => Promise.reject(closedPage), 'unexpected_error']
  ]) {
    test(`a page that ${how} ends its part, breaks no mode, and the setting is put back in a new tab`, async (t) => {
      const state = await setup(t);
      const app = await state.startApp({
        menu: { levels: LEVELS },
        onPage: (page, count) => {
          if (count !== 3) return;
          const { evaluate } = page;
          page.evaluate = (js) => (page.state.history.length ? fail(app) : evaluate(js));
        }
      });
      const { out, code } = await state.run().done;
      assert.equal(code, 2, out);
      assert.match(out, new RegExp(`Ended early: ${reason}`));
      assert.match(out, /The setting is back/);
      await assertNothingHeld(app);
    });
  }

  test('a tab that opens too late is closed', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({
      menu: { levels: LEVELS },
      onPage: async (_page, count) => {
        if (count !== 3) return;
        app.clock.passLimits(STEP_LIMIT_MS);
        // On the app's clock, like all it does for the check.
        await sleep(50);
      }
    });
    const { out, code } = await state.run().done;
    assert.equal(code, 2, out);
    assert.match(out, /Ended early: page_not_answering/);
    await assertNothingHeld(app);
  });

  test('a tab that does not close holds no slot', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({
      menu: { levels: LEVELS },
      onPage: (page, count) => {
        if (count !== 3) return;
        // No other tab can open while this one is closing, so each later try runs into its limit too.
        page.beforeClose = () => {
          app.clock.passLimits(STEP_LIMIT_MS, { later: true });
          return new Promise(() => {});
        };
      }
    });
    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, /THE SETTING IS NOT BACK\. .+ Reason: page_not_answering\./);
    assert.equal((await app.request('GET', '/status')).data.runtime.inflightQueries, 0);
    assert.equal(await state.hasNote(), true);
  });

  test('a setting that is not back is reported also when its note was deleted meanwhile', async (t) => {
    const state = await setup(t);
    let accountTakesSaves = true;
    const app = await state.startApp({
      menu: { levels: LEVELS },
      onPage: async (_page, count) => {
        if (count !== 4) return;
        accountTakesSaves = false;
        await fs.rm(path.join(state.stateDir, 'mode-check.json'));
      }
    });
    const { write } = app.account;
    app.account.write = (setting) => { if (accountTakesSaves) write(setting); };
    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, /THE SETTING IS NOT BACK\. .+ Its note is gone, so set it in ChatGPT yourself\./);
  });

  test('a setting the account did not keep is reported, however the page looked', async (t) => {
    const account = { model: 'GPT-6.2', level: 'Medium' };
    const state = await setup(t, account);
    let accountTakesSaves = true;
    const app = await state.startApp({
      menu: { levels: LEVELS },
      // The default tab, the one that notes the setting, the home page, then the first that puts it back.
      onPage: (_page, count) => { if (count === 4) accountTakesSaves = false; }
    });
    const { write } = app.account;
    app.account.write = (setting) => { if (accountTakesSaves) write(setting); };
    const { out, code } = await state.run().done;
    assert.equal(code, 3);
    assert.match(out, /THE SETTING IS NOT BACK\. It was GPT-6\.2, Medium \(level 2\)\. The menu now shows GPT-6\.2, Instant \(level 1\)\./);
    assert.equal(await state.hasNote(), true);

    const again = await state.run().done;
    assert.equal(again.code, 3);
    assert.match(again.out, /This one could not either, so it checked no mode\./);
    assert.match(again.out, /THE SETTING IS NOT BACK\. It was GPT-6\.2, Medium \(level 2\)\./);
    assert.equal(await state.hasNote(), true);

    accountTakesSaves = true;
    assert.equal((await state.run().done).code, 0);
    assert.deepEqual(await state.account(), account);
    assert.equal(await state.hasNote(), false);
  });

  test('a second try puts back what the first could not, and a model turned off without a limit fails nothing', async (t) => {
    const state = await setup(t);
    let accountTakesSaves = true;
    const app = await state.startApp({
      menu: { levels: LEVELS, disabledModels: ['GPT-6.2'] },
      onPage: (_page, count) => { accountTakesSaves = count !== 4; }
    });
    const { write } = app.account;
    app.account.write = (setting) => { if (accountTakesSaves) write(setting); };
    const { out, code } = await state.run().done;
    assert.equal(code, 0, out);
    assert.match(out, /^  turned off +model GPT-6\.2 +model_intent_unsupported: option_disabled$/m);
    assert.equal(app.pages.length, 5);
    assert.equal(await state.levelNow(), 'Medium');
  });

  test('an earlier setting comes back first, across models whose sliders differ, on a page slow to save', async (t) => {
    // GPT-6 is part of the name GPT-6.2, whose slider has no third level.
    const state = await setup(t, { model: 'GPT-6.2', level: 'Medium' });
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'GPT-6', level: 'Pro', position: 2, fast: null } }));
    const app = await state.startApp({ saveDelayMs: 1_500, menu: { levels: { Latest: ['Instant', 'Medium', 'Pro'], 'GPT-6.2': ['Instant', 'Medium'], 'GPT-6': ['Instant', 'Medium', 'Pro'] } } });
    const { out, code } = await state.run().done;
    assert.equal(code, 0, out);
    assert.match(out, /This one has, before anything else: GPT-6, Pro \(level 3\)\. The menu showed GPT-6\.2, Medium \(level 2\) until then\./);
    assert.deepEqual(await state.account(), { model: 'GPT-6', level: 'Pro' });
    assert.equal(await state.hasNote(), false);
    // The default tab, one that reads the note's menu, and four more: no put-back needed its second try.
    assert.equal(app.pages.length, 6);
  });

  test('a model with its own slider comes back on the menu merged with Work', async (t) => {
    const state = await setup(t, { model: 'GPT-6.2 Sol', level: 'Extra High' });
    const levels = { Default: ['Instant', 'Medium', 'High', 'Light', 'Medium', 'Pro'], 'GPT-6.2 Sol': ['Instant', 'Medium', 'High', 'Extra High'] };
    await state.startApp({ menu: { levels, mergedPicker: 'true', closesOnModel: true } });
    const { out, code } = await state.run().done;
    assert.equal(code, 0, out);
    for (const asked of ['extended-pro', 'thinking', 'instant', 'level 3', 'level 4', 'level 5', 'surface work', 'model Default']) assert.match(out, line('works', asked));
    assert.match(out, /The setting is back, read from a newly loaded page: GPT-6\.2 Sol, Extra High \(level 4\)\./);
    assert.equal((await state.account()).model, 'GPT-6.2 Sol');
  });

  // Of a level that is gone the model is still selected, so the account has moved by then.
  for (const [what, setting, refusedWith] of [
    ['model', { model: 'GPT-5.6', level: 'High', position: 2, fast: null }, 'model_intent_unsupported'],
    ['level', { model: 'Latest', level: 'Ultra', position: 4, fast: null }, 'effort_intent_unsupported'],
    ['switch for Fast on', { model: 'GPT-6.2', level: 'Medium', position: 1, fast: true }, 'fast_toggle_unsupported'],
    ['switch for Fast off', { model: 'GPT-6.2', level: 'Medium', position: 1, fast: false }, 'fast_not_shown']
  ]) {
    test(`a noted ${what} that is gone is given up for the setting the check found`, async (t) => {
      const account = { model: 'GPT-6.2', level: 'Medium' };
      const state = await setup(t, account);
      await state.writeNote(JSON.stringify({ startedAt: Date.now(), setting }));
      await state.startApp({ menu: { levels: LEVELS } });
      const { out, code } = await state.run().done;
      assert.equal(code, 3, out);
      assert.match(out, new RegExp(`THAT SETTING IS NOT BACK: ${setting.model}, ${setting.level} .+ The check cannot select it in the menu as it is now \\(${refusedWith}\\)`));
      assert.match(out, /The menu shows what this check found: GPT-6\.2, Medium \(level 2\)\. No mode was checked\./);
      assert.deepEqual(await state.account(), account);
      assert.equal(await state.hasNote(), false);
    });
  }

  test('a noted setting is not given up while no report can say so', async (t) => {
    const account = { model: 'GPT-6.2', level: 'Medium' };
    const state = await setup(t, account);
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'Latest', level: 'Light', position: 1, fast: null } }));
    const app = await state.startApp({ menu: { levels: LEVELS } });
    const release = app.hold({ model: 'Latest' });
    const killed = state.run();
    await until(async () => (await state.account().catch(() => ({}))).model === 'Latest', 'the noted model is selected');
    await killAndTell(app, killed.child);
    release();
    await until(async () => (await app.request('GET', '/status')).data.runtime.inflightQueries === 0, 'the check has ended');
    assert.deepEqual(await state.account(), account);
    assert.equal(await state.hasNote(), true);

    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, /NOT BACK: Latest, Light \(level 2\)\. The check cannot select it in the menu as it is now \(level_renamed_or_moved\)/);
    assert.equal(await state.hasNote(), false);
  });

  for (const [what, gap] of [['without a slider', { noSlider: ['GPT-6.2'] }], ['with levels that have no name', { nameless: ['GPT-6.2'] }]]) {
    test(`a model ${what} does not keep the setting from coming back`, async (t) => {
      const state = await setup(t);
      const app = await state.startApp({ menu: { levels: { Latest: ['Instant', 'Medium', 'Pro'], 'GPT-6.2': ['Instant', 'Medium'] }, ...gap } });
      const { out, code } = await state.run().done;
      assert.equal(code, 0, out);
      assert.match(out, /^  works +model GPT-6\.2 +GPT-6\.2, no level named/m);
      assert.deepEqual(await state.account(), { model: 'Latest', level: 'Medium' });

      // The same after a check that was cut off on that model.
      await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'Latest', level: 'Pro', position: 2, fast: null } }));
      app.account.write({ model: 'GPT-6.2', level: 'Instant' });
      const next = await state.run().done;
      assert.equal(next.code, 0, next.out);
      assert.match(next.out, /This one has, before anything else: Latest, Pro \(level 3\)\. The menu showed GPT-6\.2, no level named/);
    });
  }

  test('a setting that is given up leaves Fast as it was, also where its switch is not shown', async (t) => {
    const account = { model: 'Default', level: 'Instant', fast: false };
    const state = await setup(t, account);
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'Default', level: 'Light', position: 3, fast: true } }));
    await state.startApp({ menu: { levels: { Default: ['Instant', 'Medium', 'High', 'Low', 'Medium', 'Pro'] }, mergedPicker: 'true', fastFrom: 3 } });
    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, /\(level_renamed_or_moved\)/);
    assert.deepEqual(await state.account(), account);
  });

  test('a Fast switch that is not shown any more leaves open whether the setting is back', async (t) => {
    const state = await setup(t, { model: 'Latest', level: 'Medium', fast: false });
    await state.startApp({ menu: { levels: LEVELS }, onPage: (page, count) => { page.state.fastHidden = count > 3; } });
    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, line('works', 'Fast on'));
    assert.match(out, /THE SETTING IS NOT BACK\. It was Latest, Medium \(level 2\), Fast off\. .+ Reason: fast_not_shown\./);
    assert.equal(await state.hasNote(), true);
  });

  test('a noted level that has moved on the merged menu is not called back', async (t) => {
    const state = await setup(t, { model: 'Default', level: 'Instant' });
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'Default', level: 'Light', position: 3, fast: null } }));
    await state.startApp({ menu: { levels: { Default: ['Instant', 'Medium', 'Light', 'High', 'Medium', 'Pro'] }, mergedPicker: 'true' } });
    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, /THAT SETTING IS NOT BACK: Default, Light \(level 4\)\. .+ \(level_renamed_or_moved\)/);
    assert.deepEqual(await state.account(), { model: 'Default', level: 'Instant' });
  });

  test('a level whose name on the page is not the one in the picker\'s table comes back', async (t) => {
    const account = { model: 'Default', level: 'Low' };
    const state = await setup(t, account);
    await state.startApp({ menu: { levels: { Default: ['Instant', 'Medium', 'High', 'Low', 'Medium', 'Pro'], 'GPT-6.2 Sol': ['Instant', 'Medium'] }, mergedPicker: 'true' } });
    const { out, code } = await state.run().done;
    assert.equal(code, 0, out);
    assert.match(out, /^  works +level 4 +Default, Low \(level 4\)$/m);
    assert.deepEqual(await state.account(), account);
  });

  test('the setting a check found is named when neither it nor the noted one can be selected', async (t) => {
    const state = await setup(t, { model: 'GPT-6.3 Astra', level: 'Pro' });
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'GPT-6.2 Sol', level: 'High', position: 2, fast: null } }));
    await state.startApp({ limited: true });
    const { out, code } = await state.run().done;
    assert.equal(code, 3, out);
    assert.match(out, /When it began the menu showed GPT-6\.3 Astra, Pro \(level 3\)\. THE SETTING IS NOT BACK\. It was GPT-6\.2 Sol, High \(level 3\)\. The menu now shows GPT-6\.2 Sol, /);
    assert.equal(await state.hasNote(), true);
  });

  test('a setting put back for an earlier check is not put back again when this one does not start', async (t) => {
    const state = await setup(t);
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'GPT-6.2 Sol', level: 'Medium', position: 1, fast: null } }));
    await state.startApp({ limited: true, menu: { openLevels: ['Instant', 'Medium'] } });
    const { out, code } = await state.run().done;
    assert.equal(code, 2, out);
    assert.match(out, /This one has, before anything else: GPT-6\.2 Sol, Medium \(level 2\)\. The menu showed GPT-6\.2 Sol, Instant \(level 1\) until then\./);
    assert.match(out, /^Not started: .+ Set the lowest level in ChatGPT/m);
    assert.equal((await state.account()).level, 'Medium');
    assert.equal(await state.hasNote(), false);
  });

  test('a note that cannot be read stops the check', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({ menu: { levels: LEVELS } });
    for (const content of ['', '{}']) {
      await state.writeNote(content);
      const { out, code } = await state.run().done;
      assert.equal(code, 3);
      assert.match(out, /mode-check\.json in the state folder cannot be read\. .+ THE SETTING MAY NOT BE BACK/);
    }
    assert.equal(app.pages.length, 1);
    assert.equal(await state.hasNote(), true);
  });

  for (const [what, options, account, message] of [
    ['is on a model the picker will not take with Fast', { menu: { mergedPicker: 'true', levels: { 'GPT-6.2 Sol': ['Instant', 'Medium'] } } },
      { model: 'GPT-6.2 Sol', level: 'Medium', fast: true }, /^Not started: .+ \(fast_toggle_unsupported\)\. The picker refused it where it already is\./m],
    ['is on a model the limit turned off', { limited: true }, { model: 'GPT-6.3 Astra', level: 'Light' }, /^Not started: .+ \(account_limited: option_disabled\)\. Set another model/m],
    ['is on a level the limit may have closed', { limited: true }, { model: 'GPT-6.2 Sol', level: 'Medium' }, /^Not started: .+ \(account_limited: current_level_may_be_closed\)\. Set the lowest level/m]
  ]) {
    test(`a setting that ${what} is not left`, async (t) => {
      const state = await setup(t, account);
      const app = await state.startApp(options);
      const { out, code } = await state.run().done;
      assert.equal(code, 2, out);
      assert.match(out, message);
      assert.deepEqual(app.pages.flatMap((page) => page.state.history), []);
      assert.equal(await state.hasNote(), false);
      assertOwnTabsClosed(app);
    });
  }

  test('an active run is named and nothing is selected', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({
      onPage: (page, count) => { if (count === 2) page.evaluate = () => new Promise(() => {}); }
    });
    const run = await app.request('POST', '/query', { key: 'other', prompt: 'A private question', fireAndForget: true });
    const { err, code } = await state.run().done;
    assert.equal(code, 75);
    // Its status goes from queued to running while the command starts.
    assert.match(err, new RegExp(`${run.data.runId} query chatgpt (?:queued|running)`));
    assert.doesNotMatch(err, /private/);
    assert.equal(app.pages.length, 2);
    assert.equal(await state.hasNote(), false);
  });

  test('a setting that cannot be read is left alone, unless an earlier check noted another', async (t) => {
    const state = await setup(t);
    const app = await state.startApp({ menu: { statusFor: () => '' } });
    const { out, code } = await state.run().done;
    assert.equal(code, 2);
    assert.match(out, /did not show the current level/);
    assert.equal(await state.hasNote(), false);
    assert.deepEqual(app.pages.flatMap((page) => page.state.history), []);

    // An earlier check's level is selected by its place, and its name stays open.
    await state.writeNote(JSON.stringify({ startedAt: 1, setting: { model: 'Latest', level: 'Pro', position: 4, fast: null } }));
    const noted = await state.run().done;
    assert.equal(noted.code, 3);
    assert.match(noted.out, /THE SETTING IS NOT BACK\. It was Latest, Pro \(level 5\)\. The menu now shows Latest, no level named \(level 5\)\. Reason: level_name_unreadable\./);
    assert.equal(await state.hasNote(), true);
    assertOwnTabsClosed(app);
  });

  test('no running app, an app from before the check, and wrong arguments select nothing', async (t) => {
    const state = await setup(t);
    const none = await state.run().done;
    assert.deepEqual([none.code, none.err], [2, 'No Agentify Desktop is running. Nothing was selected.\n']);

    const older = http.createServer((req, res) => {
      const health = req.url === '/health';
      res.writeHead(health ? 200 : 404).end(JSON.stringify(health ? { ok: true, serverId: 'older' } : { error: 'not_found' }));
    }).listen(0, '127.0.0.1');
    state.closers.push(() => older.close());
    await new Promise((resolve) => older.once('listening', resolve));
    await writeToken('secret', state.stateDir);
    await writeState({ port: older.address().port, serverId: 'older' }, state.stateDir);
    const old = await state.run().done;
    assert.equal(old.code, 2);
    assert.match(old.err, /from before this check/);

    for (const args of [['--project'], ['--projects', PROJECT_URL]]) assert.equal((await state.run(...args).done).code, 64);
  });
});
