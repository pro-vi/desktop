import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { startHttpApi } from '../http-api.mjs';
import { createToolServer } from '../mcp-tool-server.mjs';
import { createProviderControllerFactory } from '../provider-controller-factory.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { writeState } from '../state.mjs';
import { TabManager } from '../tab-manager.mjs';
import { ACCOUNT, CHATS, COMPOSER, linkRow, sidebar, sidebarPage } from './fixtures/gemini-sidebar.mjs';
import { FAST_TIMINGS } from './fixtures/provider-fake-dom.mjs';

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-list-'));
after(() => fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const VENDORS = [
  { id: 'chatgpt', name: 'ChatGPT', url: 'https://chatgpt.com/' },
  { id: 'gemini', name: 'Gemini', url: 'https://gemini.google.com/' },
  { id: 'kimi', name: 'Kimi', url: 'https://www.kimi.ai/' },
  { id: 'claude', name: 'Claude', url: 'https://claude.ai/' }
];
const LISTED = `${ACCOUNT}${sidebar(CHATS.map(linkRow).join(''))}<main>${COMPOSER}</main>`;

// The real MCP tools, HTTP routes, tab manager and Gemini reader, on made-up pages.
async function startApp(t, { html = () => LISTED, maxTabs = 6 } = {}) {
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'state-'));
  const opened = [];
  const tabs = new TabManager({
    maxTabs,
    createController: createProviderControllerFactory({ stateDir, timings: FAST_TIMINGS }),
    browserBackend: {
      createSession: async ({ tabId, vendorId, url, onClosed }) => {
        const page = sidebarPage((state) => (vendorId === 'gemini' ? html(state) : ''), { url: vendorId === 'gemini' ? 'https://gemini.google.com/app' : url });
        opened.push({ tabId, vendorId, page });
        return { page, presenter: {}, close: async () => { onClosed?.(); } };
      }
    }
  });
  const defaultTabId = await tabs.createTab({ key: 'default', url: VENDORS[0].url, vendorId: 'chatgpt', vendorName: 'ChatGPT', protectedTab: true });
  const operations = createProviderTabOperationLeases();
  const server = await startHttpApi({
    providerTabOperations: operations, tabs, vendors: VENDORS, defaultTabId, port: 0, token: 'secret', stateDir, serverId: 'list-app',
    getSettings: async () => ({}), getStatus: async () => ({ ok: true })
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await server.flushToolUsage?.();
  });
  await writeState({ port: server.address().port, serverId: 'list-app' }, stateDir);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createToolServer({
    folder: stateDir, argv: ['--tool-profile', 'core'], env: { AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: 'secret' }
  }).connect(serverSide);
  const client = new Client({ name: 'list-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(clientSide);
  const openTab = (key, vendorId = 'gemini') => tabs.createTab({ key, vendorId, vendorName: VENDORS.find(({ id }) => id === vendorId).name, url: VENDORS.find(({ id }) => id === vendorId).url });
  const list = (args = {}) => client.callTool({ name: 'agentify_list_conversations', arguments: args });
  return { client, list, tabs, opened, openTab, operations, geminiPages: () => opened.filter(({ vendorId }) => vendorId === 'gemini').map(({ page }) => page) };
}

test('a core session goes from "my latest Gemini chat" to its link', async (t) => {
  const app = await startApp(t);
  const result = await app.list();
  assert.equal(result.isError ?? false, false, result.content[0].text);
  assert.equal(result.content[0].text, [
    'Gemini, account 0: 4 of 4 loaded chats.',
    '1. [pinned] "Garden plan for spring" https://gemini.google.com/app/a1b2c3d4e5f60718',
    '2. "Bread with rye flour" https://gemini.google.com/app/0f1e2d3c4b5a6978',
    '3. "Garden plan for spring" https://gemini.google.com/app/1122334455667788',
    '4. "מתכון לחלה 🍞 בשבת" https://gemini.google.com/app/99aabbccddeeff00'
  ].join('\n'));
  const { tabId, conversations, ...facts } = result.structuredContent;
  assert.deepEqual(facts, {
    ok: true, vendorId: 'gemini', status: 'listed', accountIndex: 0, unreadablePositions: [], mayBeIncomplete: false, loadedCount: 4, hasMore: false
  });
  assert.equal(conversations.find((chat) => !chat.pinned).chatUrl, 'https://gemini.google.com/app/0f1e2d3c4b5a6978');
  assert.equal(app.tabs.listTabs().find(({ id }) => id === tabId).key, 'conversation-list:gemini');
});

test('limit cuts the list, and search covers the loaded titles', async (t) => {
  const long = { id: '4444555566667777', title: `${'🍞'.repeat(300)} end` };
  const app = await startApp(t, { html: () => `${ACCOUNT}${sidebar([...CHATS, long].map(linkRow).join(''), { box: '900/400' })}<main>${COMPOSER}</main>` });
  const cut = await app.list({ limit: 2 });
  assert.deepEqual([cut.structuredContent.conversations.length, cut.structuredContent.loadedCount, cut.structuredContent.hasMore], [2, 5, true]);
  assert.match(cut.content[0].text, /^Gemini, account 0: 2 of 5 loaded chats\.\nThe sidebar loads in parts, so older chats can be missing\.\n1\. /);
  const found = await app.list({ search: 'GARDEN  plan' });
  assert.deepEqual(found.structuredContent.conversations.map((chat) => chat.position), [1, 3]);
  assert.match(found.content[0].text, /2 of 5 loaded titles match, 2 shown\. Only the loaded part of the sidebar was searched\./);
  const none = await app.list({ search: 'g.*n' });
  assert.deepEqual([none.structuredContent.conversations, none.structuredContent.matchCount], [[], 0]);
  assert.match(none.content[0].text, /0 of 5 loaded titles match/);
  // A long title is searched whole and cut between letters.
  const [{ title }] = (await app.list({ search: ' end' })).structuredContent.conversations;
  assert.equal(title, `${'🍞'.repeat(199)}…`);
});

test('repeated calls keep one tab, and load an old list again', async (t) => {
  const app = await startApp(t);
  const now = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  await app.list();
  await app.list();
  const [page] = app.geminiPages();
  assert.deepEqual([app.geminiPages().length, page.navigations], [1, []]);
  ahead = 21_000;
  await app.list();
  assert.deepEqual([app.geminiPages().length, page.navigations], [1, ['https://gemini.google.com/app']]);
  await app.tabs.closeTab((await app.list()).structuredContent.tabId);
  await app.list();
  assert.deepEqual(app.geminiPages().map(({ navigations }) => navigations.length), [1, 0]);
});

test('a list that was still loading is given one more call before the page is loaded again', async (t) => {
  let isLoading = true;
  const app = await startApp(t, { html: () => (isLoading ? `${ACCOUNT}<nav></nav><div role="progressbar"></div>` : LISTED).replace('<nav></nav>', '<nav><div role="progressbar"></div></nav>') });
  const now = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => now() + ahead);
  const page = () => app.geminiPages()[0].navigations.length;
  for (const loads of [0, 0, 1]) {
    assert.equal((await app.list()).structuredContent.error, 'conversations_not_loaded');
    assert.equal(page(), loads);
    ahead += 30_000;
  }
  isLoading = false;
  assert.equal((await app.list()).structuredContent.status, 'listed');
  assert.equal(page(), 1);
});

test('no tab of another caller is read, moved or waited for', async (t) => {
  const app = await startApp(t);
  const own = await app.openTab('vendor:gemini');
  await app.openTab('someone');
  assert.ok(app.operations.reserve(`tab:${own}`, { id: 'a run', kind: 'query' }));
  const before = app.opened.map(({ page }) => page.evaluations.length);
  assert.equal((await app.list()).structuredContent.status, 'listed');
  assert.deepEqual(app.opened.slice(0, 3).map(({ page }) => [page.evaluations.length, page.navigations.length]), before.map((count) => [count, 0]));
});

test('a tab that the caller names is read as it is, and never opened or loaded', async (t) => {
  const app = await startApp(t);
  const tabId = await app.openTab('second account');
  const [page] = app.geminiPages();
  page.url = 'https://gemini.google.com/u/1/app/1122334455667788';
  for (const args of [{ key: 'second account' }, { tabId }, { tabId, key: 'second account', model: 'gemini' }]) {
    const { structuredContent } = await app.list(args);
    assert.deepEqual([structuredContent.tabId, structuredContent.accountIndex, structuredContent.conversations[1].chatUrl],
      [tabId, 1, 'https://gemini.google.com/u/1/app/0f1e2d3c4b5a6978']);
  }
  assert.deepEqual([page.navigations, app.geminiPages().length], [[], 1]);

  const refused = async (args) => { const { isError, content } = await app.list(args); assert.equal(isError, true); return content[0].text; };
  assert.match(await refused({ key: 'gone' }), /^tab_not_found: No tab is open under this key or tabId\. Leave both out/);
  assert.match(await refused({ tabId: 'gone' }), /^tab_not_found: /);
  assert.match(await refused({ tabId, key: 'default' }), /^selector_conflict$/);
  assert.match(await refused({ tabId, model: 'chatgpt' }), /^key_vendor_mismatch$/);
  assert.ok(app.operations.reserve(`tab:${tabId}`, { id: 'a run', kind: 'query' }));
  assert.match(await refused({ tabId }), /^tab_busy: Another call is using this tab\. Call again/);
  assert.equal(app.geminiPages().length, 1);
});

test('other sites are refused by name before a tab opens', async (t) => {
  const app = await startApp(t);
  for (const [args, name] of [[{ model: 'chatgpt' }, 'ChatGPT'], [{ model: 'kimi' }, 'Kimi'], [{ model: 'claude' }, 'Claude'], [{ key: 'default' }, 'ChatGPT']]) {
    const result = await app.list(args);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, `conversations_unsupported: The chats of ${name} cannot be listed yet. Only Gemini's can: pass model "gemini", or no tab.`);
  }
  assert.equal(app.opened.length, 1);
});

test('a refusal says what to do, and a changed page also what it holds', async (t) => {
  const row = '<gem-nav-list-item data-test-id="conversation"><span>Quilted zebra ledger</span></gem-nav-list-item>';
  const app = await startApp(t, { html: () => `${ACCOUNT}${sidebar(row)}<main>${COMPOSER}</main>` });
  const { isError, content: [{ text }], structuredContent } = await app.list();
  assert.equal(isError, true);
  const [sentence, structure] = text.split('\nstructure=');
  assert.match(sentence, /^conversations_page_changed: Gemini's page is not built as this tool expects\. It shows chats, but names no link or id for them\. This does not mean that there are no chats\./);
  assert.deepEqual(JSON.parse(structure), structuredContent.structure);
  assert.equal(structuredContent.reason, 'rows_without_links');
  assert.doesNotMatch(JSON.stringify([text, structuredContent]), /quilt|zebra|ledger|tarn/i);
});

test('a list without chats says so in words', async (t) => {
  const app = await startApp(t, { html: () => `${ACCOUNT}${sidebar('')}<main>${COMPOSER}</main>` });
  const { content, structuredContent } = await app.list();
  assert.deepEqual([content[0].text, structuredContent.status], ['Gemini, account 0: the sidebar shows an empty list, so there are no chats.', 'no_chats']);
});

test('an app that is older than the tool is named as the reason', async (t) => {
  const { createServer } = await import('node:http');
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'old-'));
  const old = createServer((req, res) => res.writeHead(req.url === '/health' ? 200 : 404).end(JSON.stringify(req.url === '/health' ? { ok: true, serverId: 'old' } : { error: 'not_found' })));
  await new Promise((resolve) => old.listen(0, '127.0.0.1', resolve));
  t.after(() => { old.closeAllConnections(); old.close(); });
  await writeState({ port: old.address().port, serverId: 'old' }, stateDir);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createToolServer({ folder: stateDir, argv: [], env: { AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: 'secret' } }).connect(serverSide);
  const client = new Client({ name: 'old-app', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(clientSide);
  const { isError, content } = await client.callTool({ name: 'agentify_list_conversations', arguments: {} });
  assert.equal(isError, true);
  assert.equal(content[0].text, 'not_found: The running Agentify Desktop app is older than this tool and cannot list chats. Restart the app when no run is active, then call again.');
});
