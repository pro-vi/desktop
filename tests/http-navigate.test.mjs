import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { startHttpApi } from '../http-api.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { createRunStore } from '../run-store.mjs';

// `opened` holds every address the signed-in window was sent to, and `queriedAt`
// the address it showed at each query.
async function startWithWindow(t, settings = {}, savedRuns = [], vendorId = 'chatgpt') {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-navigate-'));
  const store = createRunStore(stateDir);
  for (const run of savedRuns) await store.create(run);
  const opened = [];
  const queriedAt = [];
  const tab = { id: 't1', key: 'default', vendorId };
  let tabsMade = 0;
  let currentUrl = 'https://chatgpt.com/';
  const controller = {
    runExclusive: async (fn) => await fn(),
    navigate: async (url) => {
      opened.push(url);
      currentUrl = url;
    },
    ensureReady: async () => ({ ok: true }),
    getUrl: async () => currentUrl,
    query: async () => {
      queriedAt.push(currentUrl);
      throw new Error('query_reached');
    }
  };
  const makeTab = async () => {
    tabsMade += 1;
    return 't1';
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs: {
      listTabs: () => [{ ...tab }],
      updateTabMeta: (_tabId, patch) => { Object.assign(tab, patch); },
      ensureTab: makeTab,
      createTab: makeTab,
      getControllerById: () => controller
    },
    defaultTabId: 't1',
    serverId: 'sid-navigate',
    stateDir,
    providerTabOperations: createProviderTabOperationLeases(),
    getSettings: async () => settings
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
  return { server, post, opened, queriedAt, tabsMade: () => tabsMade };
}

const REFUSED = [
  ['file:///etc/hosts', 'unsupported_scheme'],
  ['data:text/html,<p>hello</p>', 'unsupported_scheme'],
  ['javascript:alert(1)', 'unsupported_scheme'],
  ['JavaScript:alert(1)', 'unsupported_scheme'],
  ['view-source:https://chatgpt.com/', 'unsupported_scheme'],
  ['blob:https://chatgpt.com/0b1c', 'unsupported_scheme'],
  ['about:blank', 'unsupported_scheme'],
  ['http://chatgpt.com/', 'unsupported_scheme'],
  ['chatgpt.com', 'malformed_url'],
  ['https://localhost/', 'private_host'],
  ['https://LOCALHOST.:8443/', 'private_host'],
  ['https://app.localhost/', 'private_host'],
  ['https://127.0.0.1/', 'private_host'],
  ['https://2130706433/', 'private_host'],
  ['https://0x7f.1/', 'private_host'],
  ['https://192.168.1.1/', 'private_host'],
  ['https://10.0.0.5/', 'private_host'],
  ['https://100.100.1.2/', 'private_host'],
  ['https://169.254.169.254/latest/meta-data', 'private_host'],
  ['https://[::1]/', 'private_host'],
  ['https://[::ffff:127.0.0.1]/', 'private_host'],
  ['https://[fd00::1]/', 'private_host'],
  ['https://router/', 'private_host'],
  ['https://localhost.localdomain/', 'private_host'],
  ['https://printer.local/', 'private_host'],
  ['https://db.internal/', 'private_host'],
  ['https://wiki.intranet/', 'private_host'],
  ['https://db.private/', 'private_host'],
  ['https://mail.corp/', 'private_host'],
  ['https://router.home/', 'private_host'],
  ['https://router.lan/', 'private_host'],
  ['https://nas.home.arpa/', 'private_host'],
  ['https://user@localhost/', 'private_host']
];

test('/navigate refuses an address a signed-in window has no business opening, and says why', async (t) => {
  const { post, opened, tabsMade } = await startWithWindow(t);
  for (const [url, reason] of REFUSED) {
    const { status, data } = await post('/navigate', { key: 'new-key', url });
    assert.equal(status, 400, url);
    assert.equal(data.error, 'address_not_allowed', url);
    assert.deepEqual(data.data, { field: 'url', reason }, url);
    assert.match(data.message, /^address_not_allowed: .*https/, url);
  }
  assert.deepEqual(opened, []);
  assert.equal(tabsMade(), 0);
});

test('/navigate opens supported sites, their sign-in pages, and a company sign-in host', async (t) => {
  const { post, opened } = await startWithWindow(t);
  const allowed = [
    'https://chatgpt.com/',
    'https://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project',
    'https://auth.openai.com/log-in',
    'https://gemini.google.com/u/1/app/0123456789abcdef',
    'https://www.kimi.ai/chat/d5119f544a4282b90a070001',
    'https://claude.ai/',
    'https://accounts.google.com/signin?continue=https%3A%2F%2Fchatgpt.com%2F',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    'https://sso.example-company.com/login'
  ];
  for (const url of allowed) {
    const { status, data } = await post('/navigate', { url });
    assert.equal(status, 200, url);
    assert.equal(data.url, url);
  }
  assert.deepEqual(opened, allowed);
});

test('an image request cannot open a refused address as its project, named or default', async (t) => {
  const address = 'file:///etc/hosts';
  for (const [field, settings, named] of [
    ['projectUrl', {}, { projectUrl: address }],
    ['defaultImageProjectUrl', { defaultImageProjectUrl: address }, {}]
  ]) {
    const { post, opened } = await startWithWindow(t, settings);
    const { status, data } = await post('/query', { prompt: 'draw a circle', imageGeneration: true, ...named });
    assert.deepEqual(opened, []);
    assert.equal(status, 400);
    assert.equal(data.error, 'address_not_allowed');
    assert.deepEqual(data.data, { field, reason: 'unsupported_scheme' });
  }
});

const PROJECT = 'http://chatgpt.com/g/g-p-0123456789abcdef0123456789abcdef/project';
const CONVERSATION = 'https://chatgpt.com/c/01234567-89ab-cdef-0123-456789abcdef';

// Written straight to the store, like a record from before addresses were checked.
const savedRun = (id, { kind = 'query', imageGeneration = false, ...fields }) => ({
  id,
  kind,
  status: 'running',
  key: 'default',
  vendorId: 'chatgpt',
  logicalRequest: { prompt: 'draw a circle', imageGeneration },
  materializedReplay: { kind, prompt: 'draw a circle', attachments: [], timeoutMs: 60_000 },
  ...fields
});

test('a saved run cannot be retried or opened at a refused address', async (t) => {
  const runs = [
    savedRun('image', { imageGeneration: true, projectUrl: PROJECT }),
    savedRun('query', { projectUrl: PROJECT }),
    savedRun('research', { kind: 'research', projectUrl: PROJECT }),
    savedRun('conversation', { conversationUrl: CONVERSATION.replace('https:', 'http:') })
  ];
  const { server, post, opened, tabsMade } = await startWithWindow(t, {}, runs);
  for (const { id: runId, conversationUrl } of runs) {
    for (const route of ['/runs/retry', '/runs/open']) {
      const { status, data } = await post(route, { runId, confirmResend: true });
      assert.deepEqual(opened, [], `${route} ${runId}`);
      assert.equal(status, 400, `${route} ${runId}`);
      assert.equal(data.error, 'address_not_allowed', `${route} ${runId}`);
      assert.deepEqual(data.data, { field: conversationUrl ? 'conversationUrl' : 'projectUrl', reason: 'unsupported_scheme' });
    }
  }
  assert.equal(tabsMade(), 0);
  assert.equal((await post('/runs/list', {})).data.runs.length, runs.length, 'no run was recorded');
  // The Control Center shows a code only if it ends the message and is on its list.
  await assert.rejects(server.openRun({ runId: 'image' }), { message: 'address_not_allowed' });
  assert.match(await fs.readFile(new URL('../ui/control-center.js', import.meta.url), 'utf8'), /'address_not_allowed'/);
});

test('a saved run with a conversation opens it, and leaves no refused project for the next request', async (t) => {
  for (const route of ['/runs/retry', '/runs/open']) {
    const { post, opened } = await startWithWindow(t, {}, [
      savedRun('image', { imageGeneration: true, projectUrl: PROJECT, conversationUrl: CONVERSATION, destination: { url: CONVERSATION } })
    ]);
    await post(route, { runId: 'image', confirmResend: true });
    await post('/query', { tabId: 't1', prompt: 'draw a square', imageGeneration: true });
    assert.deepEqual(opened, [CONVERSATION], route);
  }
});

test('a saved Gemini run ignores its project, since only ChatGPT has projects', async (t) => {
  const { post, opened, queriedAt } = await startWithWindow(t, {}, [
    savedRun('gemini', { vendorId: 'gemini', projectUrl: PROJECT, destination: { url: 'https://gemini.google.com/app' } })
  ], 'gemini');
  assert.equal((await post('/runs/open', { runId: 'gemini' })).status, 200);
  await post('/runs/retry', { runId: 'gemini', confirmResend: true });
  assert.equal(queriedAt.length, 1);
  assert.deepEqual(opened, []);
});
