import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import vm from 'node:vm';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { startHttpApi } from '../http-api.mjs';
import { createToolServer } from '../mcp-tool-server.mjs';
import { MCP_TOOLS } from '../mcp-tools.mjs';
import { createProviderControllerFactory } from '../provider-controller-factory.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { PROVIDER_DESCRIPTORS, SUPPORTED_PROVIDER_IDS, siteSupport } from '../providers/descriptors.mjs';
import { createRunStore } from '../run-store.mjs';
import { writeState } from '../state.mjs';

const readRepoFile = (name) => fs.readFile(new URL(`../${name}`, import.meta.url), 'utf8');
const { vendors: SITES } = JSON.parse(await readRepoFile('vendors.json'));
const MANUAL_SITES = SITES.filter(({ id }) => siteSupport(id) === 'manual');
const QUERYABLE_NAMES = SUPPORTED_PROVIDER_IDS.map((id) => PROVIDER_DESCRIPTORS[id].name);

// Removed once every test has closed its server. In a test's own hooks a failed
// removal would skip the hooks added after it and leave a server open, and this
// file would never end (node:test, Node 24.14.0).
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-site-support-'));
after(() => fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

// A server whose tabs are an open ChatGPT tab and two keyed tabs on `site`.
async function startOnSite(t, site, { settings = {}, seedRuns = async () => {}, defaultTabId = 't-default', openTab = null, controller = null } = {}) {
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'state-'));
  await seedRuns(createRunStore(stateDir));
  const opened = [];
  const closed = [];
  const shown = [];
  const pageCalls = [];
  const rows = [
    { id: 't-default', key: 'default', vendorId: 'chatgpt', vendorName: 'ChatGPT', url: 'https://chatgpt.com/' },
    { id: 't-site', key: 'notes', vendorId: site.id, vendorName: site.name, url: site.url },
    { id: 't-numbered', key: '123', vendorId: site.id, vendorName: site.name, url: site.url }
  ];
  const controllerFor = (id) => new Proxy({ runExclusive: async (fn) => await fn() }, {
    get(target, method) {
      if (method in target || typeof method !== 'string') return target[method];
      if (method === 'then') return undefined;
      return async () => {
        pageCalls.push(`${id}:${method}`);
        if (method === 'getUrl') return rows.find((row) => row.id === id)?.url;
        if (method === 'readPageText') return { text: 'page text', truncated: false, totalChars: 9 };
        return { ok: true, text: 'answer', codeBlocks: [], meta: { completionEvidence: { source: 'assistant-node', observedAt: 1 } } };
      };
    }
  });
  const open = async ({ key = null, vendorId, vendorName, url }) => {
    opened.push({ key, vendorId });
    const existing = key && rows.find((row) => row.key === key);
    if (existing) return existing.id;
    rows.push({ id: `t-new-${rows.length}`, key, vendorId, vendorName, url });
    return rows.at(-1).id;
  };
  const server = await startHttpApi({
    providerTabOperations: createProviderTabOperationLeases(),
    port: 0,
    token: 'secret',
    tabs: {
      listTabs: () => rows,
      ensureTab: openTab ?? open,
      createTab: open,
      closeTab: async (id) => { closed.push(id); return true; },
      getControllerById: (id) => controller ?? controllerFor(id)
    },
    defaultTabId,
    vendors: SITES,
    serverId: 'sid-site-support',
    stateDir,
    onShow: async ({ tabId }) => { shown.push(`show:${tabId}`); },
    onHide: async ({ tabId }) => { shown.push(`hide:${tabId}`); },
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 1_000, minTabGapMs: 0, minGlobalGapMs: 0, ...settings }),
    getStatus: async () => ({ ok: true })
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    await server.flushToolUsage?.();
  });
  const request = async (pth, body, method = 'POST') => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${pth}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify(body)
    });
    return { status: res.status, data: await res.json() };
  };
  const runIds = async () => (await request('/runs/list', { includeArchived: true })).data.runs.map(({ id }) => id);
  return { server, stateDir, request, runIds, opened, closed, shown, pageCalls };
}

function assertRefusal({ status, data }, site) {
  assert.equal(data.error, 'site_not_queryable');
  assert.equal(status, 400);
  assert.equal(data.data.vendorId, site.id);
  assert.match(data.message, /^site_not_queryable: /);
  assert.ok(data.message.includes(site.name), data.message);
  assert.match(data.message, /can be .*read/);
  for (const name of QUERYABLE_NAMES) assert.ok(data.message.includes(name), `${name}: ${data.message}`);
}

async function waitForEnd(app, runId) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { run } = (await app.request('/runs/get', { runId })).data;
    if (run?.finishedAt) return run;
    assert.ok(Date.now() < deadline, `run ${runId} did not end`);
    await sleep(25);
  }
}

const savedRun = (site, patch = {}) => ({
  id: `saved-${site.id}`,
  kind: 'query',
  source: 'mcp',
  status: 'error',
  phase: 'finalize',
  key: 'notes',
  vendorId: site.id,
  vendorName: site.name,
  promptPreview: 'an earlier question',
  startedAt: 1,
  finishedAt: 2,
  logicalRequest: { kind: 'query', prompt: 'an earlier question', key: 'notes', vendorId: site.id },
  materializedReplay: { kind: 'query', prompt: 'an earlier question', attachments: [] },
  ...patch
});

test('site support: a site takes prompts only if it has a descriptor, and vendors.json states no level', () => {
  assert.deepEqual(Object.keys(PROVIDER_DESCRIPTORS), [...SUPPORTED_PROVIDER_IDS]);
  assert.deepEqual(MANUAL_SITES.map(({ id }) => id).sort(), ['aistudio', 'claude', 'grok', 'perplexity']);
  // A level written in vendors.json would be a second place that states it.
  for (const site of SITES) assert.deepEqual(Object.keys(site), ['id', 'name', 'url']);
});

test('site support: the README lists each site under its level', async () => {
  const section = (await readRepoFile('README.md')).match(/\n## Supported sites\n([\s\S]*?)\n## /)[1];
  const listed = Object.fromEntries([...section.matchAll(/\*\*(.+?):\*\*(.*)\n((?:- .*\n?)+)/g)]
    .map(([, level, , bullets]) => [level, [...bullets.matchAll(/^- (.+?): `(.+?)`/gm)].map(([, name, host]) => `${name} ${host}`).sort()]));
  const expected = (level) => SITES.filter(({ id }) => siteSupport(id) === level)
    .map(({ id, name, url }) => `${name} ${id === 'kimi' ? 'www.kimi.ai' : new URL(url).hostname.replace(/^www\./, '')}`).sort();
  assert.deepEqual(listed, { 'Queried and read': expected('query'), 'Manual only': expected('manual') });
});

test('site support: the Control Center marks the manual-only sites and holds no list of its own', async () => {
  const source = await readRepoFile('ui/control-center.js');
  for (const { name } of MANUAL_SITES) assert.ok(!source.includes(name), `${name} is written in the page`);
  const label = source.match(/opt\.textContent = (`.*`);/)[1];
  for (const { id, name } of SITES) {
    const text = vm.runInNewContext(label, { v: { id, name, support: siteSupport(id) } });
    assert.equal(text, siteSupport(id) === 'manual' ? `${name} (manual only)` : name);
  }
  const identityProviders = source.match(/SUPPORTED_IDENTITY_PROVIDERS = new Set\((\[.*?\])\)/)[1];
  assert.deepEqual([...vm.runInNewContext(identityProviders)], [...SUPPORTED_PROVIDER_IDS]);
  assert.match(source, /'site_not_queryable'/);
  // The window gets its sites, with their levels, from the app.
  assert.match(await readRepoFile('main.mjs'), /cleaned\.push\(\{ id, name, url, support: siteSupport\(id\) \}\)/);
});

test('site support: the query tools name no manual-only site', () => {
  const textOf = (name) => {
    const { description, inputSchema } = MCP_TOOLS.get(name);
    return [String(description), ...Object.values(inputSchema.shape).map((field) => field.description || '')].join('\n');
  };
  const manualName = new RegExp(`\\b(?:${MANUAL_SITES.flatMap(({ id, name }) => [id, name]).join('|')}|AI Studio)\\b`, 'i');
  assert.match(textOf('agentify_read_page'), manualName, 'a tool that reads pages still names one');
  for (const name of [
    'agentify_query', 'agentify_image_gen', 'agentify_research', 'agentify_retry_run', 'agentify_stop_query',
    'agentify_provider_options', 'agentify_dot_talk'
  ]) assert.doesNotMatch(textOf(name), manualName, name);
  for (const name of ['agentify_query', 'agentify_provider_options', 'agentify_tab_create']) {
    for (const id of SUPPORTED_PROVIDER_IDS) assert.match(textOf(name), new RegExp(`\\b${id}\\b`), `${name} names ${id}`);
  }
  assert.match(textOf('agentify_image_gen'), /site_not_queryable/);
});

for (const site of MANUAL_SITES) {
  test(`site support: no request sends a prompt to ${site.name}`, async (t) => {
    const app = await startOnSite(t, site, { settings: { defaultImageKey: 'notes' } });
    const attachment = path.join(app.stateDir, 'evidence.txt');
    await fs.writeFile(attachment, 'evidence\n');
    const contextSelections = [{ path: attachment, startLine: 1, endLine: 1 }];
    const chatUrl = new URL('/chat/abc123', site.url).href;
    const requests = [
      ['query by model', '/query', { model: site.id }],
      ['query by site name', '/query', { model: site.name }],
      ['query by vendor id', '/query', { vendorId: site.id }],
      ['query on an open tab', '/query', { tabId: 't-site' }],
      ['query on a tab named in the address', '/query?tabId=t-site', {}],
      ['query on a saved key', '/query', { key: 'notes' }],
      ['query on a key sent as a number', '/query', { key: 123 }],
      ['query with a ChatGPT hint on the site\'s tab', '/query', { model: 'chatgpt', tabId: 't-site' }],
      ['query by chat address', '/query', { chatUrl }],
      ['query with a new key', '/query', { key: 'fresh', model: site.id }],
      ['detached query', '/query', { key: 'notes', fireAndForget: true }],
      ['query with a file upload', '/query', { key: 'notes', attachments: [attachment] }],
      ['query with selected context', '/query/compose', { key: 'notes', contextSelections }],
      ['query with a model choice', '/query', { key: 'notes', modelIntent: 'gpt-6', effort: 'high' }],
      ['image by model', '/query', { model: site.id, imageGeneration: true }],
      ['image on a saved key', '/query', { key: 'notes', imageGeneration: true }],
      ['image on the default image key', '/query', { imageGeneration: true }],
      ['research by model', '/research', { model: site.id }],
      ['research on an open tab', '/research', { tabId: 't-site' }],
      ['research on a tab named in the address', '/research?tabId=t-site', {}],
      ['research on a saved key', '/research', { key: 'notes' }],
      ['research on a key sent as a number', '/research', { key: 123 }],
      ['research with selected context', '/research/compose', { key: 'notes', contextSelections }],
      ['send by model', '/send', { model: site.id }],
      ['send on an open tab', '/send', { tabId: 't-site' }],
      ['send on a tab named in the address', '/send?tabId=t-site', {}],
      ['send on a saved key', '/send', { key: 'notes' }],
      ['send by chat address', '/send', { chatUrl }],
      ['picker options', '/provider-options', { model: site.id }]
    ];
    for (const [name, pth, body] of requests) {
      await t.test(name, async () => {
        const prompt = pth.startsWith('/send') ? { text: 'hello' } : { prompt: 'hello' };
        assertRefusal(await app.request(pth, { ...prompt, ...body }), site);
        assert.deepEqual(app.opened, [], 'no tab was asked for');
        assert.deepEqual(app.pageCalls, [], 'nothing reached a page');
        assert.deepEqual(await app.runIds(), [], 'no run was recorded');
      });
    }
  });

  test(`site support: a saved ${site.name} run can be read but not sent again`, async (t) => {
    const interrupted = savedRun(site);
    const finished = savedRun(site, { id: `finished-${site.id}`, status: 'stopped', key: null, tabId: 't-gone' });
    const elsewhere = savedRun(site, { id: `moved-${site.id}`, vendorId: null, vendorName: null });
    const app = await startOnSite(t, site, {
      seedRuns: async (store) => {
        for (const run of [interrupted, finished, elsewhere]) await store.create(run);
      }
    });
    const saved = [interrupted.id, finished.id, elsewhere.id].sort();
    assert.deepEqual((await app.runIds()).sort(), saved);
    const read = await app.request('/runs/get', { runId: interrupted.id });
    assert.equal(read.status, 200);
    assert.equal(read.data.run.vendorId, site.id);

    for (const runId of [interrupted.id, finished.id, elsewhere.id]) {
      assertRefusal(await app.request('/runs/retry', { runId, confirmResend: true }), site);
    }
    assertRefusal(await app.request('/runs/retry', { runId: interrupted.id }), site);
    await assert.rejects(app.server.retryRun({ runId: interrupted.id, fireAndForget: true }), { code: 'site_not_queryable' });
    assertRefusal(await app.request('/query', { prompt: 'and then?', replyToRunId: interrupted.id }), site);
    assert.deepEqual(app.opened, []);
    assert.deepEqual(app.pageCalls, []);
    assert.deepEqual((await app.runIds()).sort(), saved);
  });

  test(`site support: ${site.name} can still be opened, shown, read and closed`, async (t) => {
    const app = await startOnSite(t, site);
    const ok = async (pth, body) => {
      const { status, data } = await app.request(pth, body);
      assert.equal(status, 200, `${pth}: ${JSON.stringify(data)}`);
      return data;
    };
    const { tabId } = await ok('/tabs/create', { model: site.id, key: 'by-hand', show: true });
    assert.deepEqual(app.opened, [{ key: 'by-hand', vendorId: site.id }]);
    await ok('/ensure-ready', { key: 'notes', model: site.id });
    await ok('/navigate', { tabId: 't-site', url: site.url });
    const read = await ok('/read-page', { key: 'notes', model: site.id });
    assert.equal(read.text, 'page text');
    assert.equal(read.tabId, 't-site');
    await ok('/show', { tabId: 't-site' });
    await ok('/hide', { tabId: 't-site' });
    await ok('/tabs/close', { tabId });
    assert.deepEqual(app.shown, [`show:${tabId}`, 'show:t-site', 'hide:t-site']);
    assert.deepEqual(app.closed, [tabId]);
    assert.deepEqual([...new Set(app.pageCalls)].sort(), ['ensureReady', 'getUrl', 'navigate', 'readPageText'].map((name) => `t-site:${name}`));
  });

  test(`site support: a ${site.name} page takes no prompt even when no route refused it`, async () => {
    const touched = [];
    const page = new Proxy({}, {
      get: (_target, method) => (method === 'then' ? undefined : async () => { touched.push(method); return null; })
    });
    const createController = createProviderControllerFactory({ stateDir: tempRoot });
    const controller = await createController({ tabId: 't-site', page, vendorId: site.id, vendorName: site.name });
    const refusal = { code: 'site_not_queryable', data: { vendorId: site.id, vendor: site.name, supported: QUERYABLE_NAMES } };
    // Without a refusal the call would wait for this page, up to an hour for
    // research. The stop ends it after a second, so the test fails and does not hang.
    const assertRefused = async (call) => {
      const stop = setTimeout(() => controller.requestStop(), 1_000);
      try {
        await assert.rejects(call(), refusal);
      } finally {
        clearTimeout(stop);
      }
    };
    await assertRefused(() => controller.query({ prompt: 'hello', attachments: [path.join(tempRoot, 'evidence.txt')] }));
    await assertRefused(() => controller.query({ prompt: 'hello', imageGeneration: true }));
    await assertRefused(() => controller.research({ prompt: 'hello' }));
    await assertRefused(() => controller.send({ text: 'hello' }));
    assert.deepEqual(touched, []);
  });
}

test('site support: an agent is told what it can do with the site and which ones it can query', async (t) => {
  const site = MANUAL_SITES[0];
  const app = await startOnSite(t, site, { seedRuns: (store) => store.create(savedRun(site)) });
  await writeState({ port: app.server.address().port, serverId: 'sid-site-support' }, app.stateDir);
  const env = { AGENTIFY_DESKTOP_STATE_DIR: app.stateDir, AGENTIFY_DESKTOP_TOKEN: 'secret' };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createToolServer({ folder: app.stateDir, argv: [], env }).connect(serverSide);
  const client = new Client({ name: 'site-support-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(clientSide);
  for (const [name, args] of [
    ['agentify_query', { prompt: 'hello', model: site.id }],
    ['agentify_image_gen', { prompt: 'hello', key: 'notes' }],
    ['agentify_research', { prompt: 'hello', key: 'notes' }],
    ['agentify_retry_run', { runId: savedRun(site).id }]
  ]) {
    const { isError, content } = await client.callTool({ name, arguments: args });
    assert.equal(isError, true, name);
    assert.equal(
      content[0].text,
      `site_not_queryable: ${site.name} can be opened and read, but not queried. Sites that can be queried: ChatGPT, Gemini, Kimi. No prompt was sent.`,
      name
    );
  }
  assert.deepEqual(app.pageCalls, []);
});

test('site support: a site with an adapter still takes a prompt beside a manual-only tab', async (t) => {
  const app = await startOnSite(t, MANUAL_SITES[0]);
  for (const body of [{ prompt: 'hello' }, { prompt: 'hello', key: 'work' }, { prompt: 'hello', tabId: 't-default', key: 'notes' }]) {
    const { status, data } = await app.request('/query', body);
    assert.equal(status, 200, JSON.stringify(data));
    assert.notEqual(data.tabId, 't-site');
  }
  assert.ok(app.pageCalls.some((call) => call.endsWith(':query')));
  assert.ok(app.pageCalls.every((call) => !call.startsWith('t-site:')));
});

test('site support: a default tab on a manual-only site takes no query, and research goes to ChatGPT', async (t) => {
  const site = MANUAL_SITES[0];
  const app = await startOnSite(t, site, { defaultTabId: 't-site' });
  assertRefusal(await app.request('/query', { prompt: 'hello' }), site);
  assert.deepEqual(app.opened, []);
  for (const [index, vendorId] of [undefined, null, ''].entries()) {
    const { status, data } = await app.request('/research', { prompt: 'hello', vendorId });
    assert.equal(status, 202, JSON.stringify(data));
    await waitForEnd(app, data.runId);
    assert.deepEqual(app.opened[index], { key: 'vendor:chatgpt', vendorId: 'chatgpt' });
  }
  assert.ok(app.pageCalls.every((call) => !call.startsWith('t-site:')));
});

test('site support: a run whose tab turns out to be on a manual-only site ends unsent and holds nothing', async (t) => {
  const site = MANUAL_SITES[0];
  const page = new Proxy({}, { get: (_target, method) => (method === 'then' ? undefined : async () => null) });
  const controller = await createProviderControllerFactory({ stateDir: tempRoot })({ tabId: 't-site', page, vendorId: site.id, vendorName: site.name });
  // Stands in for a route that picked the wrong tab: no request can name this one.
  const app = await startOnSite(t, site, { controller, openTab: async () => 't-site' });
  const target = { key: 'elsewhere', timeoutMs: 1_000 };
  const requests = [
    ['/query', { ...target, prompt: 'hello' }],
    ['/query', { ...target, prompt: 'hello', fireAndForget: true }],
    ['/send', { ...target, text: 'hello' }]
  ];
  for (const [pth, body] of requests) {
    const response = await app.request(pth, body);
    if (!body.fireAndForget) assertRefusal(response, site);
    const run = await waitForEnd(app, response.data.runId);
    assert.equal(run.status, 'error');
    assert.deepEqual([run.failure.step, run.failure.code, run.failure.submission], ['admission', 'site_not_queryable', 'not-submitted']);
    assert.match(run.detail, /can be opened and read, but not queried/);
    assert.deepEqual(app.server.getRuntimeState().activeQueries, []);
    assert.deepEqual(app.server.getRuntimeState().providerSlots.activeLeases, []);
  }
  const usage = await app.request('/usage', undefined, 'GET');
  assert.deepEqual(usage.data.runFailures, { explained: requests.length, unregistered: 0, notRecorded: 0 });
});
