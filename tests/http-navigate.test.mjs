import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { startHttpApi } from '../http-api.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';

// `opened` holds every address the signed-in window was sent to.
async function startWithWindow(t, settings = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-http-navigate-'));
  const opened = [];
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
    query: async () => { throw new Error('query_reached'); }
  };
  const makeTab = async () => {
    tabsMade += 1;
    return 't1';
  };
  const server = await startHttpApi({
    port: 0,
    token: 'secret',
    tabs: {
      listTabs: () => [{ id: 't1', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT' }],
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
  return { post, opened, tabsMade: () => tabsMade };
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
