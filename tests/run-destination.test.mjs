import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { startHttpApi } from '../http-api.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { createRunStore } from '../run-store.mjs';
import { writeProjects } from '../state.mjs';

const HOME = 'https://chatgpt.com/';
const SIGN_IN = 'https://auth.openai.com/log-in?state=one-time-value';
const PROJECT = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-reports/project';
const PROJECT_CHAT = 'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef-reports/c/in-the-project';
const SHARED = 'https://chatgpt.com/share/a-shared-chat';
const FIRST = 'https://chatgpt.com/c/first-chat';
const OTHER = 'https://chatgpt.com/c/other-chat';
const PROMPT = 'Now make it shorter.';

const failure = (code, data) => Object.assign(new Error(code), data ? { data } : {});

// Stand-in windows for the three sites. Each tab shows one address, and `sent`
// holds, for every prompt, the tab and the address it was typed at. `answer`
// decides what the next prompt meets; with none, the page answers it.
async function startWindows(t, { tabs: firstTabs = {}, savedRuns = [], savedKeys = null, settings = {} } = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-destination-'));
  const store = createRunStore(stateDir);
  for (const { end, ...run } of savedRuns) {
    await store.create(run);
    if (end) await store.finalize(run.id, end);
  }
  if (savedKeys) await writeProjects(savedKeys, stateDir);
  const homes = { chatgpt: HOME, gemini: 'https://gemini.google.com/', kimi: 'https://www.kimi.ai/' };
  const tabs = new Map(Object.entries(firstTabs).map(([id, tab]) => [id, { id, vendorId: 'chatgpt', key: null, projectUrl: null, ...tab }]));
  const sent = [];
  const state = { answer: null, maxTabs: Infinity, chatShowsAs: null, nextReadFails: false, movesOnceReady: null, waitedFor: new Set(), navigatedTo: [], redirects: new Map(), tabsOpened: 0, openedAt: [], modeReadIn: [], leavesFor: null };
  let chats = 0;

  const show = async (tab, url) => { tab.url = state.redirects.get(url) ?? url; };
  const chatAfterSend = (tab) => {
    if (state.chatShowsAs) return state.chatShowsAs;
    if (tab.url.includes('/c/') || tab.url.includes('/chat/') || /\/app\/./.test(tab.url)) return tab.url;
    chats += 1;
    if (tab.vendorId === 'gemini') return `${tab.url}/${String(chats).repeat(16)}`;
    if (tab.vendorId === 'kimi') return `${tab.url}chat/new-${chats}`;
    return tab.url.endsWith('/project') ? tab.url.replace(/project$/, `c/new-${chats}`) : `${HOME}c/new-${chats}`;
  };
  const controllers = new Map();
  const controllerFor = (tab) => {
    const deliver = async (args, finish) => {
      // Gemini and Kimi open the chat they are given, or a fresh one, by themselves.
      if (tab.vendorId === 'gemini') {
        await show(tab, args.chatUrl || `https://gemini.google.com${/\/u\/\d+/.exec(tab.url)?.[0] || ''}/app`);
        const account = /\/u\/(\d+)/.exec(tab.url)?.[1] || '0';
        if (args.expectedProfileScopeId && !args.expectedProfileScopeId.endsWith(`:acct-${account}`)) {
          throw failure('conversation_scope_mismatch', { reason: args.expectedProfileScopeId.includes(':acct-') ? 'account_slot_mismatch' : 'missing_account_scope' });
        }
      } else if (tab.vendorId === 'kimi') await show(tab, args.chatUrl || `${new URL(tab.url).origin}/`);
      if (state.leavesFor) tab.url = state.leavesFor;
      if (args.expectedConversationUrl && tab.url !== args.expectedConversationUrl) throw failure('conversation_scope_mismatch');
      sent.push({ tab: tab.id, at: tab.url, prompt: args.prompt });
      const { answer } = state;
      state.answer = null;
      const reply = answer ? await answer({ ...args, tab }) : null;
      if (reply) return reply;
      tab.url = chatAfterSend(tab);
      if (tab.vendorId === 'chatgpt') await args.onProgress?.({ conversationUrl: tab.url });
      return await finish(tab.url);
    };
    return {
      runExclusive: async (fn) => await fn(),
      getUrl: async () => {
        if (state.nextReadFails) {
          state.nextReadFails = false;
          throw new Error('page_gone');
        }
        if (state.nextAddressUnread) {
          state.nextAddressUnread = false;
          await new Promise(() => {});
        }
        return tab.url;
      },
      navigate: async (url) => {
        state.navigatedTo.push(url);
        await show(tab, url);
      },
      ensureReady: async () => {
        state.waitedFor.add(tab.vendorId);
        if (state.movesOnceReady) tab.url = state.movesOnceReady;
        if (state.projectRefused && tab.url === PROJECT) throw failure('project_unavailable', { status: 404 });
        return { promptVisible: true };
      },
      prepareChatEntry: async ({ chatUrl }) => await show(tab, chatUrl),
      readAnswerMode: async () => {
        state.modeReadIn.push(tab.id);
        return { responseModeEvidence: null, unverifiedReason: 'not_found' };
      },
      query: async (args) => await deliver(args, (conversationUrl) => ({
        text: 'Shorter.', meta: { conversationUrl, completionEvidence: { source: 'assistant-node', observedAt: 1 } }
      })),
      research: async (args) => await deliver(args, async (conversationUrl) => {
        const report = path.join(args.outDir, 'report.md');
        await fs.writeFile(report, '# Report\n');
        return {
          text: 'Report', meta: { completionEvidence: { source: 'deep-research-report', observedAt: 1 } },
          research: { files: [{ path: report, name: 'report.md', mime: 'text/markdown' }], exportedMarkdownPath: report },
          researchMeta: { activation: { activated: true, conversationUrl } }
        };
      })
    };
  };
  const openTab = async ({ key = null, vendorId = 'chatgpt', url, projectUrl = null, show: isShown = false }) => {
    const open = key && [...tabs.values()].find((tab) => tab.key === key);
    if (open) return open.id;
    if (tabs.size >= state.maxTabs) throw new Error('max_tabs_reached');
    state.tabsOpened += 1;
    state.openedAt.push(url || homes[vendorId]);
    const id = `opened-${state.tabsOpened}`;
    tabs.set(id, { id, key, vendorId, url: url || homes[vendorId], projectUrl, isShown });
    return id;
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    serverId: 'sid-run-destination',
    stateDir,
    defaultTabId: 'default',
    vendors: Object.entries(homes).map(([id, url]) => ({ id, name: id, url })),
    tabs: {
      listTabs: () => [...tabs.values()].map((tab) => ({ ...tab })),
      // No test here lasts as long as the idle sweep waits.
      idleTabIds: ({ idleMs }) => (idleMs ? [] : [...tabs.values()].filter((tab) => tab.id !== 'default' && !tab.isShown).map((tab) => tab.id)),
      updateTabMeta: (id, patch) => { Object.assign(tabs.get(id), patch); },
      ensureTab: openTab,
      createTab: openTab,
      closeTab: async (id) => { tabs.delete(id); },
      getControllerById: (id) => {
        if (!controllers.has(id)) controllers.set(id, controllerFor(tabs.get(id)));
        return controllers.get(id);
      }
    },
    providerTabOperations: createProviderTabOperationLeases(),
    getSettings: async () => ({ maxQueriesPerMinute: 1000, minTabGapMs: 0, minGlobalGapMs: 0, ...settings })
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await server.flushToolUsage();
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    return { status: res.status, data: await res.json() };
  };
  const run = async (runId) => (await post('/runs/get', { runId })).data.run;
  const readKeys = async () => JSON.parse(await fs.readFile(path.join(stateDir, 'projects.json'), 'utf8').catch(() => '{}'));
  return {
    server, post, run, sent, tabs, state,
    fail: (code, data, meanwhile) => {
      state.answer = async (args) => {
        await meanwhile?.(args);
        throw failure(code, data);
      };
    },
    retry: async (runId, body = {}) => await post('/runs/retry', { runId, confirmResend: true, ...body }),
    ended: async (runId) => {
      for (;;) {
        const current = await run(runId);
        if (current.finishedAt) return current;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    },
    readKeys,
    // The chat a key's next query goes to, as saved for it.
    keyChat: async (key) => (await readKeys())[key]?.conversationUrl ?? null,
    runCount: async () => (await post('/runs/list', { includeArchived: true })).data.runs.length
  };
}

test('an image run retried after its retry failed goes back to its own place, not to the chat its tab shows', async (t) => {
  for (const [place, startsAt, retriesAt, settings] of [
    ['a new chat', HOME, HOME, {}],
    ['an open chat', FIRST, FIRST, {}],
    ['a project', HOME, PROJECT, { defaultImageProjectUrl: PROJECT }],
    ['a chat in the project', PROJECT_CHAT, PROJECT_CHAT, { defaultImageProjectUrl: PROJECT }]
  ]) await t.test(place, async (t) => {
    const app = await startWindows(t, { settings, tabs: { default: { url: HOME }, images: { key: 'image-default', url: startsAt } } });
    const tab = app.tabs.get('images');
    const first = await app.post('/query', { prompt: PROMPT, imageGeneration: true });
    assert.equal(first.status, 200);
    app.fail('send_not_triggered');
    const failed = await app.retry(first.data.runId);
    assert.equal(failed.data.error, 'send_not_triggered');
    // A chat inside the project is no more the run's own than any other.
    tab.url = settings.defaultImageProjectUrl ? PROJECT_CHAT.replace('in-the-project', 'someone-elses') : OTHER;
    const again = await app.retry(failed.data.runId);
    assert.equal(again.status, 200, JSON.stringify(again.data));
    assert.deepEqual(app.sent.map(({ at }) => at), [startsAt === HOME ? retriesAt : startsAt, retriesAt, retriesAt]);
    assert.equal(await app.keyChat('image-default'), null);
  });
});

test('a run without a key is retried in the chat its tab showed when it was asked, or in the tab\'s project', async (t) => {
  for (const [projectUrl, at] of [[null, FIRST], [PROJECT, PROJECT]]) await t.test(at, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: FIRST, projectUrl } } });
    app.fail('send_not_triggered');
    const failed = await app.post('/query', { prompt: PROMPT });
    app.tabs.get('default').url = OTHER;
    const retried = await app.retry(failed.data.runId);
    assert.equal(retried.status, 200, JSON.stringify(retried.data));
    assert.deepEqual(app.sent.map((prompt) => prompt.at), [at, at]);
  });
});

test('a request whose page never says its address goes on after 5 s, and its record names no place', async (t) => {
  const app = await startWindows(t, { tabs: {
    default: { url: PROJECT_CHAT, projectUrl: PROJECT },
    gemini: { vendorId: 'gemini', url: 'https://gemini.google.com/u/2/app' },
    kimi: { vendorId: 'kimi', url: 'https://www.kimi.com/' }
  } });
  const realTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => realTimeout(fn, ms === 5_000 ? 1 : ms, ...args));
  for (const tabId of ['default', 'gemini', 'kimi']) {
    app.state.nextAddressUnread = true;
    app.fail('send_not_triggered');
    const failed = await app.post('/query', { tabId, vendorId: app.tabs.get(tabId).vendorId, prompt: PROMPT });
    assert.equal(failed.data.error, 'send_not_triggered', tabId);
    assert.equal((await app.run(failed.data.runId)).destination, null, tabId);
  }
});

test('a timeout on a sign-in page or a temporary chat leaves the run its conversation', async (t) => {
  for (const page of [SIGN_IN, `${HOME}c/local-chatgpt%3A0b1c`]) await t.test(new URL(page).pathname, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME } } });
    await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: 'Write a letter.' });
    app.fail('response_reconcile_timeout', { conversationUrl: page }, ({ tab }) => { tab.url = page; });
    const failed = await app.post('/query', { key: 'letter', prompt: PROMPT });
    const saved = await app.run(failed.data.runId);
    assert.deepEqual(saved.destination, { kind: 'conversation', url: FIRST });
    assert.equal(saved.conversationUrl, page, 'where it was last seen is kept beside it');
    const retried = await app.retry(failed.data.runId);
    assert.equal(retried.status, 200, JSON.stringify(retried.data));
    assert.equal(app.sent.at(-1).at, FIRST);
  });
});

test('a retry of a run that continued a shared chat opens the shared chat again', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: 'Write a letter.' });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { key: 'letter', chatUrl: SHARED, prompt: PROMPT });
  app.tabs.get('opened-1').url = OTHER;
  app.fail('send_not_triggered');
  const failedAgain = await app.retry(failed.data.runId);
  assert.equal(await app.keyChat('letter'), FIRST);
  const retried = await app.retry(failedAgain.data.runId);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.deepEqual(app.sent.map(({ at }) => at), [FIRST, SHARED, SHARED, SHARED]);
  const { conversationUrl, sourceChatUrl } = await app.run(retried.data.runId);
  assert.equal(sourceChatUrl, SHARED);
  assert.equal(await app.keyChat('letter'), conversationUrl, 'the key follows the copy the retry made');
  // Once the link is gone, nothing is sent on the page that opens instead, also when
  // the tab is on the link and leaves it only after loading.
  for (const opensInstead of [HOME, OTHER]) {
    app.state.redirects.set(SHARED, opensInstead);
    const gone = await app.retry(failed.data.runId);
    assert.equal(gone.data.error, 'run_location_mismatch', JSON.stringify(gone.data));
    assert.match(gone.data.detail, /No prompt was sent\. .*agentify_query/);
    app.state.redirects.clear();
    app.state.movesOnceReady = opensInstead;
    app.tabs.get('opened-1').url = SHARED;
    assert.equal((await app.retry(failed.data.runId)).data.error, 'run_location_mismatch');
    app.state.movesOnceReady = null;
  }
  assert.equal(app.sent.length, 4);

  // Research asked on a shared chat's page starts from it again too.
  app.tabs.get('default').url = SHARED;
  app.fail('research_mode_activation_failed');
  const { runId } = (await app.post('/research', { prompt: PROMPT })).data;
  await app.ended(runId);
  app.tabs.get('default').url = OTHER;
  await app.retry(runId);
  assert.deepEqual(app.sent.slice(4).map(({ tab, at }) => [tab, at]), [['default', SHARED], ['default', SHARED]]);
});

test('a retry goes to the old chat of a key that has moved on, and moves the key only when it succeeds', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: PROMPT });
  await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
  assert.equal(await app.keyChat('letter'), OTHER);

  // The page reports its address while the retry is still at work.
  app.fail('response_reconcile_timeout', { conversationUrl: FIRST }, ({ onProgress }) => onProgress({ conversationUrl: FIRST }));
  const failedAgain = await app.retry(failed.data.runId);
  assert.equal(failedAgain.data.error, 'response_reconcile_timeout');
  assert.equal(await app.keyChat('letter'), OTHER);
  await app.post('/query', { key: 'letter', prompt: 'And its ending.' });

  const retried = await app.retry(failed.data.runId);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(await app.keyChat('letter'), FIRST);
  assert.deepEqual(app.sent.map(({ at }) => at), [FIRST, OTHER, FIRST, OTHER, FIRST]);
});

test('a retry whose answer cannot be saved leaves its key where it was', async (t) => {
  for (const [route, unsaved, code] of [
    ['/query', { text: 'Shorter.', meta: { conversationUrl: FIRST } }, 'completion_evidence_missing'],
    ['/research', { text: 'Report', meta: {}, research: { files: [] } }, 'research_output_incomplete']
  ]) await t.test(route, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME } } });
    await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: 'Write a letter.' });
    app.fail('send_not_triggered');
    const { runId } = (await app.post(route, { key: 'letter', prompt: PROMPT })).data;
    await app.ended(runId);
    await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
    app.state.answer = async () => unsaved;
    const retried = await app.retry(runId);
    assert.equal(retried.data.failure.code, code, JSON.stringify(retried.data));
    assert.equal(await app.keyChat('letter'), OTHER);
  });
});

test('a retry whose page leaves the chat before Send sends nothing, and says what to do', async (t) => {
  for (const imageGeneration of [false, true]) await t.test(imageGeneration ? 'an image' : 'a question', async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME }, letters: { key: 'letter', url: FIRST } } });
    app.fail('send_not_triggered');
    const failed = await app.post('/query', { key: 'letter', prompt: PROMPT, imageGeneration });
    app.state.leavesFor = OTHER;
    const retried = await app.retry(failed.data.runId);
    assert.equal(retried.data.error, 'conversation_scope_mismatch', JSON.stringify(retried.data));
    assert.match(retried.data.detail, /No prompt was sent\. .*agentify_query/);
    assert.equal(app.sent.length, 1);
  });
});

test('a retry in a project saves the same place for its key as a first run there', async (t) => {
  for (const route of ['/query', '/research']) await t.test(route, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME } } });
    // The project is all there is to save while the new chat shows a temporary address.
    app.state.chatShowsAs = `${HOME}c/local-chatgpt%3A0b1c`;
    const ask = async (key) => await app.ended((await app.post(route, { key, projectUrl: PROJECT, prompt: PROMPT })).data.runId);
    assert.equal((await ask('first')).status, 'success');
    app.fail('send_not_triggered');
    const failed = await ask('retried');
    app.state.chatShowsAs = null;
    await app.post('/query', { key: 'retried', chatUrl: OTHER, prompt: 'Start another letter.' });
    app.state.chatShowsAs = `${HOME}c/local-chatgpt%3A0b1c`;
    const retried = await app.retry(failed.id);
    assert.equal(retried.status, 200, JSON.stringify(retried.data));
    const keys = await app.readKeys();
    assert.equal(keys.first.projectUrl, PROJECT);
    assert.deepEqual(keys.retried.location, keys.first.location);
  });
});

test('a retry saves no project for its key that only its tab showed', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME }, letters: { key: 'letter', url: PROJECT } } });
  // The run goes as far as a chat in the project, and its record then names the project.
  app.fail('send_not_triggered', null, async ({ onProgress }) => await onProgress({ conversationUrl: PROJECT_CHAT }));
  const failed = await app.post('/query', { key: 'letter', prompt: PROMPT });
  await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
  app.state.chatShowsAs = `${HOME}c/local-chatgpt%3A0b1c`;
  const retried = await app.retry(failed.data.runId);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(app.sent.at(-1).at, PROJECT);
  assert.equal(await app.keyChat('letter'), OTHER);
});

test('a retry whose page leaves the chat after Send does not advise sending the prompt again', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: PROMPT });
  app.fail('conversation_scope_mismatch', null, async ({ recordSubmission }) => await recordSubmission('submitted'));
  const retried = await app.retry(failed.data.runId);
  assert.equal(retried.data.failure.submission, 'submitted', JSON.stringify(retried.data));
  assert.equal(retried.data.detail, undefined);
  assert.doesNotMatch((await app.run(retried.data.runId)).detail, /send the prompt/);
});

test('a retry that cannot read where its tab is takes the tab to the place', async (t) => {
  for (const [vendorId, place, elsewhere] of [
    ['chatgpt', HOME, OTHER], ['gemini', 'https://gemini.google.com/app', 'https://gemini.google.com/u/1/app/fedcba9876543210'],
    ['kimi', 'https://www.kimi.ai/', 'https://www.kimi.com/chat/other']
  ]) await t.test(vendorId, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME }, site: { vendorId, url: place } } });
    app.fail('send_not_triggered');
    const failed = await app.post('/query', { vendorId, tabId: 'site', prompt: PROMPT });
    app.tabs.get('site').url = elsewhere;
    app.state.nextReadFails = true;
    const retried = await app.retry(failed.data.runId);
    assert.equal(retried.status, 200, JSON.stringify(retried.data));
    assert.equal(app.sent.at(-1).at, place);
  });
});

test('a retried reply is refused once its key has gone on to another chat, and says what to do', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  const first = await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: 'Write a letter.' });
  app.fail('send_not_triggered');
  const reply = await app.post('/query/compose', { replyToRunId: first.data.runId, prompt: PROMPT });
  assert.equal(reply.data.error, 'send_not_triggered', JSON.stringify(reply.data));
  await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
  const refused = await app.retry(reply.data.runId);
  assert.equal(refused.status, 409);
  assert.match(refused.data.message, /^run_location_mismatch: .*nothing was sent.*chatUrl to agentify_query/);
  assert.equal(app.sent.length, 3);
});

test('a reply to a run whose key has gone on to another chat says what to do', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  const first = await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: 'Write a letter.' });
  await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
  const refused = await app.post('/query/compose', { replyToRunId: first.data.runId, prompt: PROMPT });
  assert.equal(refused.status, 409);
  assert.match(refused.data.message, /^run_location_mismatch: .*no longer its chat, so nothing was sent.*chatUrl to agentify_query/);
  assert.equal(app.sent.length, 2);
});

test('a retry that ends before it begins leaves no tab behind', async (t) => {
  const app = await startWindows(t, { settings: { maxInflightQueries: 1 }, tabs: { default: { url: HOME }, asked: { url: HOME } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { tabId: 'asked', prompt: PROMPT });
  app.fail('send_not_triggered');
  const keyed = await app.post('/query', { key: 'letter', prompt: PROMPT });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let isHeld;
  const began = new Promise((resolve) => { isHeld = resolve; });
  app.state.answer = async () => { isHeld(); await held; };
  const running = app.post('/query', { key: 'long', prompt: 'Take your time.' });
  await began;
  const refuse = async (runId, body) => assert.equal((await app.retry(runId, body)).data.reason, 'provider_slot');
  const settled = async (ids) => {
    for (let looks = 0; looks < 200 && String([...app.tabs.keys()]) !== String(ids); looks += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual([...app.tabs.keys()], ids);
  };
  // The tab that the run was asked in was not opened by its retry.
  await refuse(failed.data.runId);
  assert.ok(app.tabs.has('asked'));
  app.tabs.delete('asked');
  const before = [...app.tabs.keys()];
  for (let tries = 0; tries < 3; tries += 1) await refuse(failed.data.runId);
  await settled(before);
  // A person can be at work in a tab that was opened on screen. The next one still closes.
  await refuse(failed.data.runId, { show: true });
  const shown = [...app.tabs.keys()].at(-1);
  await refuse(failed.data.runId);
  await settled([...before, shown]);
  app.tabs.delete(shown);
  // A queued retry that is stopped before its turn.
  const queued = await app.retry(failed.data.runId, { fireAndForget: true });
  assert.equal(app.tabs.size, before.length + 1);
  await app.post('/query/stop', { runId: queued.data.runId });
  await app.ended(queued.data.runId);
  await settled(before);
  // A key's tab is one tab however often it is retried, and another call can use it.
  app.tabs.delete([...app.tabs.values()].find((tab) => tab.key === 'letter')?.id);
  for (let tries = 0; tries < 2; tries += 1) await refuse(keyed.data.runId);
  assert.deepEqual([...app.tabs.values()].slice(1).map((tab) => tab.key).sort(), ['letter', 'long']);
  release();
  assert.equal((await running).status, 200);
  // A retry that reached the page keeps its tab, for the retry after it.
  app.fail('send_not_triggered');
  const reached = await app.retry(failed.data.runId);
  assert.equal(reached.data.error, 'send_not_triggered');
  assert.equal(app.tabs.size, before.length + 1);
});

test('a retry in a deleted chat sends nothing, says what to do, and leaves the key', async (t) => {
  for (const route of ['/query', '/research']) await t.test(route, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME } } });
    await app.post('/query', { key: 'letter', chatUrl: FIRST, prompt: 'Write a letter.' });
    app.fail('send_not_triggered');
    const { runId } = (await app.post(route, { key: 'letter', prompt: PROMPT })).data;
    await app.ended(runId);
    await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
    app.state.redirects.set(FIRST, HOME);
    const retried = await app.retry(runId);
    assert.equal(retried.status, 409);
    assert.equal(retried.data.error, 'run_location_mismatch');
    assert.equal(retried.data.failure.submission, 'not-submitted');
    assert.match(retried.data.detail, /No prompt was sent\. .*agentify_query/);
    assert.equal(await app.keyChat('letter'), OTHER);
    assert.equal(app.sent.length, 3);
  });
});

test('a retry in a deleted project sends nothing and says what to do', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { key: 'letter', projectUrl: PROJECT, prompt: PROMPT });
  app.tabs.get('opened-1').url = OTHER;
  app.state.projectRefused = true;
  const retried = await app.retry(failed.data.runId);
  assert.equal(retried.data.error, 'project_unavailable');
  assert.match(retried.data.detail, /No prompt was sent\. .*projectUrl/);
  assert.equal(app.sent.length, 1);
});

test('a retry is refused when its key now talks to a Dot', async (t) => {
  const dotUrl = 'https://chatgpt.com/dots/fixture';
  // The app has just started, and has read its runs but not yet its keys.
  const { readFile } = fs;
  t.mock.method(fs, 'readFile', async (file, ...args) => {
    if (String(file).endsWith('projects.json')) await new Promise((resolve) => setTimeout(resolve, 300));
    return await readFile.call(fs, file, ...args);
  });
  const app = await startWindows(t, {
    tabs: { default: { url: HOME } },
    savedKeys: { letter: {
      recipient: { kind: 'dot', dotUrl },
      dotBinding: { dotUrl, conversationId: 'c', roomId: 'r', peerAeonId: 'p', accountKey: 'a' }
    } },
    savedRuns: [oldRun('1', { request: { chatUrl: FIRST }, end: failedEnd })]
  });
  const refused = await app.retry('1');
  assert.equal(refused.data.error, 'recipient_conflict');
  assert.equal(app.state.tabsOpened, 0);
});

test('a run that started a new chat is retried in a new chat, whatever became of the first', async (t) => {
  for (const [name, projectUrl, page] of [['on the home page', undefined, HOME], ['in a project', PROJECT, PROJECT]]) {
    await t.test(name, async (t) => {
      const app = await startWindows(t, { tabs: { default: { url: HOME } } });
      app.fail('response_reconcile_timeout', null, ({ tab }) => { tab.url = PROJECT_CHAT; });
      const failed = await app.post('/query', { key: 'letter', projectUrl, prompt: PROMPT });
      const retried = await app.retry(failed.data.runId);
      assert.equal(retried.status, 200, JSON.stringify(retried.data));
      assert.deepEqual(app.sent.map(({ at }) => at), [page, page]);
      assert.deepEqual((await app.run(retried.data.runId)).destination, (await app.run(failed.data.runId)).destination);
    });
  }
});

test('a retry whose new chat does not open sends nothing', async (t) => {
  for (const [projectUrl, page, opensInstead] of [
    [undefined, HOME, OTHER], [undefined, HOME, `${HOME}?temporary-chat=true`],
    [PROJECT, PROJECT, PROJECT_CHAT], [PROJECT, PROJECT, HOME]
  ]) {
    await t.test(`${page} opens ${opensInstead}`, async (t) => {
      const app = await startWindows(t, { tabs: { default: { url: HOME } } });
      app.fail('send_not_triggered');
      const failed = await app.post('/query', { key: 'letter', projectUrl, prompt: PROMPT });
      app.tabs.get('opened-1').url = FIRST;
      app.state.redirects.set(page, opensInstead);
      const retried = await app.retry(failed.data.runId);
      assert.equal(retried.data.error, 'run_location_mismatch', JSON.stringify(retried.data));
      assert.equal(app.sent.length, 1);
    });
  }
});

test('a research run is retried where it was asked, and moves its key only when it succeeds', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  await app.post('/query', { key: 'market', chatUrl: FIRST, prompt: 'Compare the two.' });
  app.fail('research_mode_activation_failed');
  const { runId } = (await app.post('/research', { key: 'market', prompt: PROMPT })).data;
  assert.equal((await app.ended(runId)).status, 'error');
  await app.post('/query', { key: 'market', chatUrl: OTHER, prompt: 'Start again.' });
  app.fail('research_mode_activation_failed');
  await app.retry(runId);
  assert.equal(await app.keyChat('market'), OTHER);
  const retried = await app.retry(runId);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.deepEqual(app.sent.map(({ at }) => at), [FIRST, FIRST, OTHER, FIRST, FIRST]);
  assert.equal(await app.keyChat('market'), FIRST);

  // One that started a new chat starts another.
  app.tabs.get('default').url = HOME;
  app.fail('research_mode_activation_failed');
  const inNewChat = (await app.post('/research', { prompt: PROMPT })).data.runId;
  await app.ended(inNewChat);
  app.tabs.get('default').url = OTHER;
  await app.retry(inNewChat);
  assert.deepEqual(app.sent.slice(-2).map(({ tab, at }) => [tab, at]), [['default', HOME], ['default', HOME]]);
});

test('Gemini and Kimi runs are retried in their chat, or in a new one of the same account or site address', async (t) => {
  for (const [vendorId, chat, fresh, elsewhere] of [
    ['gemini', 'https://gemini.google.com/u/2/app/0123456789abcdef', 'https://gemini.google.com/u/2/app', 'https://gemini.google.com/u/1/app/fedcba9876543210'],
    ['kimi', 'https://www.kimi.com/chat/first', 'https://www.kimi.com/', 'https://www.kimi.ai/chat/other']
  ]) await t.test(vendorId, async (t) => {
    const app = await startWindows(t, { tabs: { default: { url: HOME }, site: { vendorId, key: 'notes', url: chat } } });
    // Where the page was at Send and at the end says nothing about where it was to go.
    app.fail('send_not_triggered', { conversationUrl: elsewhere }, async ({ recordSubmission }) => {
      if (vendorId === 'gemini') await recordSubmission('unknown', 'profile-main:acct-1');
    });
    const newChat = await app.post('/query', { vendorId, key: 'notes', prompt: PROMPT });
    app.fail('send_not_triggered');
    const inChat = await app.post('/query', { vendorId, key: 'notes', chatUrl: chat, prompt: PROMPT });
    for (const [failed, at] of [[newChat, fresh], [inChat, chat]]) {
      app.tabs.get('site').url = elsewhere;
      const retried = await app.retry(failed.data.runId);
      assert.equal(retried.status, 200, JSON.stringify(retried.data));
      assert.equal(app.sent.at(-1).at, at);
    }
    // The controller waits for the page itself, and opens a chat itself: there it can
    // wait for a person when the site asks for one.
    assert.equal(app.state.waitedFor.has(vendorId), false);
    assert.equal(app.state.navigatedTo.includes(chat), false);
    // With its tab closed, the retry opens one there.
    app.tabs.delete('site');
    await app.retry(newChat.data.runId);
    assert.deepEqual(app.sent.at(-1), { tab: 'opened-1', at: fresh, prompt: PROMPT });
    // Here the site opens another account, or its other address, than the one named.
    const sentBefore = app.sent.length;
    app.state.redirects.set(fresh, vendorId === 'gemini' ? 'https://gemini.google.com/u/1/app' : 'https://www.kimi.ai/');
    app.tabs.get('opened-1').url = elsewhere;
    const refused = await app.retry(newChat.data.runId);
    assert.equal(refused.data.error, vendorId === 'gemini' ? 'conversation_scope_mismatch' : 'run_location_mismatch', JSON.stringify(refused.data));
    assert.match(refused.data.detail, /No prompt was sent\. .*agentify_query/);
    assert.equal(app.sent.length, sentBefore);
  });
});

test('a run without a key is retried in its own tab, and in a new one once that is closed, never in a key\'s', async (t) => {
  const app = await startWindows(t, { tabs: { spare: { url: FIRST } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { tabId: 'spare', prompt: PROMPT });
  // The key has a tab and no saved chat yet, so its next prompt goes where the tab is.
  app.fail('send_not_triggered');
  await app.post('/query', { key: 'draft', prompt: 'Write a letter.' });
  await app.retry(failed.data.runId);
  app.tabs.delete('spare');
  const retried = await app.retry(failed.data.runId);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  await app.post('/query', { key: 'draft', prompt: 'Write a letter.' });
  assert.deepEqual(app.sent.map(({ tab, at }) => [tab, at]), [
    ['spare', FIRST], ['opened-1', HOME], ['spare', FIRST], ['opened-2', FIRST], ['opened-1', HOME]
  ]);
});

test('a run whose tab is closed is opened and rechecked in one new tab on its site, and each retry gets its own', async (t) => {
  for (const [vendorId, url] of [['chatgpt', FIRST], ['gemini', 'https://gemini.google.com/app/0123456789abcdef'], ['kimi', 'https://www.kimi.com/chat/first']]) {
    await t.test(vendorId, async (t) => {
      const app = await startWindows(t, { tabs: { spare: { vendorId, url }, others: { vendorId, key: 'other', url } } });
      const ask = async () => {
        app.state.answer = async () => ({ text: 'Shorter.', meta: {
          conversationUrl: url, providerMessageId: 'answer-1', modeVerification: 'unverified', completionEvidence: { source: 'assistant-node', observedAt: 1 }
        } });
        return (await app.post('/query', { vendorId, tabId: 'spare', chatUrl: url, prompt: PROMPT })).data.runId;
      };
      const [runId, otherRunId] = [await ask(), await ask()];
      app.tabs.delete('spare');
      const open = async (id = runId) => (await app.post('/runs/open', { runId: id, show: false })).data.tabId;
      assert.deepEqual([await open(), await open()], ['opened-1', 'opened-1']);
      const recheck = await app.post('/runs/recheck-mode', { runId });
      assert.equal(recheck.status, 200, JSON.stringify(recheck.data));
      assert.deepEqual(app.state.modeReadIn, ['opened-1']);
      assert.equal(await open(otherRunId), 'opened-2');
      const retries = [(await app.retry(runId)).data.tabId, (await app.retry(runId)).data.tabId];
      assert.deepEqual([...retries, await open()], ['opened-3', 'opened-4', 'opened-1']);
      // Once that one is closed too, the run is opened in another.
      app.tabs.delete('opened-1');
      assert.equal(await open(), 'opened-5');
      assert.equal(app.tabs.get('others').url, url);
      assert.equal(app.sent.some(({ tab }) => tab === 'others'), false);
    });
  }
});

test('opening or retrying a run does not move the tab in which its retry goes on', async (t) => {
  const app = await startWindows(t, { tabs: { spare: { url: HOME } } });
  const { runId } = (await app.post('/query', { tabId: 'spare', prompt: PROMPT })).data;
  app.tabs.delete('spare');
  const { tabId } = (await app.retry(runId)).data;
  const chat = app.tabs.get(tabId).url;
  await app.post('/runs/open', { runId, show: false });
  await app.retry(runId);
  await app.post('/query', { tabId, prompt: 'And shorter still.' });
  assert.deepEqual(app.sent.at(-1), { tab: tabId, at: chat, prompt: 'And shorter still.' });
});

test('a run is not opened again in its tab while a prompt is at work there', async (t) => {
  const app = await startWindows(t, { tabs: { spare: { url: FIRST } } });
  const { runId } = (await app.post('/query', { tabId: 'spare', prompt: PROMPT })).data;
  app.tabs.delete('spare');
  const open = async () => await app.post('/runs/open', { runId, show: false });
  const { tabId } = (await open()).data;
  let refused = null;
  app.fail('send_not_triggered', undefined, async ({ tab }) => {
    tab.url = OTHER;
    refused = { ...await open(), at: tab.url };
  });
  await app.post('/query', { tabId, prompt: 'Something else.' });
  assert.deepEqual([refused.status, refused.data.error, refused.at], [409, 'tab_busy', OTHER]);
  assert.equal((await open()).data.tabId, tabId);
});

test('a retry that needs one tab more than the app may open sends nothing, and says what to do', async (t) => {
  const app = await startWindows(t, { tabs: { spare: { url: FIRST }, letters: { key: 'letter', url: HOME } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { tabId: 'spare', prompt: PROMPT });
  app.tabs.delete('spare');
  app.state.maxTabs = 1;
  for (const fireAndForget of [false, true]) {
    const refused = await app.retry(failed.data.runId, { fireAndForget });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.error, 'max_tabs_reached');
    assert.match(refused.data.message, /^max_tabs_reached: .*Nothing was sent\. Close a tab of your own/);
  }
  assert.equal(app.sent.length, 1);
  assert.equal(await app.runCount(), 1);
  assert.equal(app.tabs.get('letters').url, HOME);
  // The refusal leaves nothing held, so the retry goes through once there is room.
  app.tabs.delete('letters');
  assert.equal((await app.retry(failed.data.runId)).status, 200);
});

test('a retry that has to open a tab opens it at the run\'s project, and sets no project on the tab', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME } } });
  app.fail('send_not_triggered');
  const failed = await app.post('/query', { key: 'letter', projectUrl: PROJECT, prompt: PROMPT });
  app.tabs.clear();
  const retried = await app.retry(failed.data.runId);
  assert.equal(retried.status, 200, JSON.stringify(retried.data));
  assert.equal(app.state.openedAt.at(-1), PROJECT);
  assert.equal(app.tabs.get('opened-2').projectUrl, null);
});

test('a Gemini account the request names is the one its run was for, and one without a number is never filled in', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME }, site: { vendorId: 'gemini', url: 'https://gemini.google.com/u/1/app' } } });
  // Both are refused before Send: the tab is in another account than the one named.
  const ask = async (profileScopeId) => {
    const { runId, error } = (await app.post('/query', { vendorId: 'gemini', tabId: 'site', prompt: PROMPT, profileScopeId })).data;
    assert.equal(error, 'conversation_scope_mismatch');
    return { runId, url: (await app.run(runId)).destination.url };
  };
  const named = await ask('profile-main:acct-3');
  assert.equal(named.url, 'https://gemini.google.com/u/3/app');
  assert.equal((await app.retry(named.runId)).status, 200);
  assert.equal(app.sent.at(-1).at, named.url);

  app.tabs.get('site').url = 'https://gemini.google.com/u/1/app';
  const unnumbered = await ask('profile-main');
  assert.equal(unnumbered.url, 'https://gemini.google.com/u/1/app');
  const sentBefore = app.sent.length;
  const refused = await app.retry(unnumbered.runId);
  assert.equal(refused.data.error, 'conversation_scope_mismatch');
  assert.doesNotMatch(refused.data.detail, /the tab was not on/, 'the name is the cause, not the page');
  assert.equal(app.sent.length, sentBefore);
});

const REFUSAL = /^retry_destination_unknown: .*nothing was sent.*agentify_/i;

test('a retry is refused before a tab opens when the record does not say where the prompt was to go', async (t) => {
  const app = await startWindows(t, { tabs: { default: { url: HOME }, letters: { key: 'letter', url: SIGN_IN } } });
  app.fail('timeout_waiting_for_prompt', { kind: 'login', url: SIGN_IN });
  const failed = await app.post('/query', { key: 'letter', prompt: PROMPT });
  assert.equal((await app.run(failed.data.runId)).destination, null);
  // A ChatGPT tab that a person took to another site gives no destination either.
  app.tabs.get('default').url = 'https://gemini.google.com/app/0123456789abcdef';
  app.fail('timeout_waiting_for_prompt');
  const astray = await app.post('/query', { prompt: PROMPT });
  assert.equal((await app.run(astray.data.runId)).destination, null);

  app.tabs.delete('letters');
  const refused = await app.retry(failed.data.runId);
  assert.equal(refused.status, 409);
  assert.equal(refused.data.error, 'retry_destination_unknown');
  assert.match(refused.data.message, REFUSAL);
  assert.equal(app.state.tabsOpened, 0);
  assert.equal(await app.runCount(), 2);
  assert.equal(app.sent.length, 2);
  // The Control Center shows a code only if it ends the message and is on its list.
  await assert.rejects(app.server.retryRun({ runId: failed.data.runId }), { message: 'retry_destination_unknown' });
  assert.match(await fs.readFile(new URL('../ui/control-center.js', import.meta.url), 'utf8'), /'retry_destination_unknown'/);
});

// Records as they were written before a run kept its destination.
const oldRun = (id, { request = {}, ...fields } = {}) => ({
  id, kind: 'query', status: 'running', key: 'letter', vendorId: 'chatgpt',
  logicalRequest: { prompt: PROMPT, key: 'letter', ...request },
  materializedReplay: { kind: 'query', prompt: PROMPT, attachments: [], timeoutMs: 60_000 },
  ...fields
});
const failedEnd = { status: 'error', failure: { step: 'send', code: 'send_not_triggered', submission: 'not-submitted' } };
const answeredEnd = (conversationUrl) => ({
  status: 'success', conversationUrl,
  completionReceipt: { version: 1, kind: 'assistant-response', responsePath: '/answer.md', responseSha256: 'a'.repeat(64), capturedAt: 1 }
});

test('an older record is retried only when its request named the chat', async (t) => {
  const cases = [
    // [name, record, where the prompt goes, or null for a refusal]
    ['named a chat', oldRun('1', { request: { chatUrl: FIRST }, end: failedEnd }), FIRST],
    ['named a shared chat', oldRun('2', { request: { chatUrl: SHARED }, end: failedEnd }), SHARED],
    // None of these records says where the prompt was to go.
    ['failed on some page', oldRun('3', { end: { ...failedEnd, conversationUrl: OTHER } }), null],
    ['was answered', oldRun('4', { end: answeredEnd(FIRST) }), null],
    ['a Gemini image', oldRun('5', { vendorId: 'gemini', request: { imageGeneration: true }, end: failedEnd }), null]
  ];
  const app = await startWindows(t, {
    tabs: { default: { url: OTHER } },
    savedRuns: cases.map(([, run]) => run)
  });
  await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Start another letter.' });
  for (const [name, { id }, at] of cases) {
    const before = app.sent.length;
    app.fail('send_not_triggered');
    const { data } = await app.retry(id);
    if (at) {
      assert.equal(app.sent[before]?.at, at, `${name}: ${JSON.stringify(data)}`);
      // The new attempt keeps what the older record did not.
      const again = await app.retry(data.runId);
      assert.equal(app.sent[before + 1]?.at, at, `${name}, again: ${JSON.stringify(again.data)}`);
    } else {
      assert.equal(data.error, 'retry_destination_unknown', name);
      assert.match(data.message, REFUSAL);
      assert.equal(app.sent.length, before, name);
    }
    await app.post('/query', { key: 'letter', chatUrl: OTHER, prompt: 'Back to the letter.' });
  }
});
