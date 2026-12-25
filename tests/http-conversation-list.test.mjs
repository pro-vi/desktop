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
import { ACCOUNT, CHATS, COMPOSER, OPEN_SWITCH, linkRow, sidebar, sidebarPage } from './fixtures/gemini-sidebar.mjs';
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
async function startApp(t, { html = () => LISTED, maxTabs = 6, timings = {}, onOpen = () => {}, chatListOpenMs } = {}) {
  const stateDir = await fs.mkdtemp(path.join(tempRoot, 'state-'));
  const opened = [];
  const tabs = new TabManager({
    maxTabs,
    createController: createProviderControllerFactory({ stateDir, timings: { ...FAST_TIMINGS, ...timings } }),
    browserBackend: {
      createSession: async ({ tabId, vendorId, url, onClosed }) => {
        const page = sidebarPage((state) => (vendorId === 'gemini' ? html(state) : ''), { url: vendorId === 'gemini' ? 'https://gemini.google.com/app' : url });
        if (vendorId === 'gemini') await onOpen(page);
        opened.push({ tabId, vendorId, page });
        return { page, presenter: {}, close: async () => { onClosed?.(); } };
      }
    }
  });
  const defaultTabId = await tabs.createTab({ key: 'default', url: VENDORS[0].url, vendorId: 'chatgpt', vendorName: 'ChatGPT', protectedTab: true });
  const operations = createProviderTabOperationLeases();
  const server = await startHttpApi({
    providerTabOperations: operations, tabs, vendors: VENDORS, defaultTabId, port: 0, token: 'secret', stateDir, serverId: 'list-app', chatListOpenMs,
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
  const ownTab = () => tabs.listTabs().find(({ key }) => key === 'conversation-list:gemini');
  return { client, list, tabs, ownTab, opened, openTab, operations, geminiPages: () => opened.filter(({ vendorId }) => vendorId === 'gemini').map(({ page }) => page) };
}

test('a core session goes from "my latest Gemini chat" to its link', async (t) => {
  const app = await startApp(t);
  const result = await app.list();
  assert.equal(result.isError ?? false, false, result.content[0].text);
  assert.equal(result.content[0].text.replace(/\d+ s ago/, 'N s ago'), [
    'Gemini, account 0: 4 of 4 loaded chats.',
    'The page was loaded N s ago. A chat started elsewhere since then is missing.',
    '1. [pinned] "Garden plan for spring" https://gemini.google.com/app/a1b2c3d4e5f60718',
    '2. "Bread with rye flour" https://gemini.google.com/app/0f1e2d3c4b5a6978',
    '3. "Garden plan for spring" https://gemini.google.com/app/1122334455667788',
    '4. "מתכון לחלה 🍞 בשבת" https://gemini.google.com/app/99aabbccddeeff00'
  ].join('\n'));
  const { conversations, pageAgeSeconds, ...facts } = result.structuredContent;
  assert.deepEqual(facts, {
    ok: true, vendorId: 'gemini', accountIndex: 0, unreadablePositions: [], latestMayBeLeftOut: false, mayBeIncomplete: false, loadedCount: 4, hasMore: false
  });
  assert.ok(Number.isInteger(pageAgeSeconds));
  assert.equal(conversations.find((chat) => !chat.pinned).chatUrl, 'https://gemini.google.com/app/0f1e2d3c4b5a6978');
  assert.deepEqual(app.tabs.listTabs().map(({ key }) => key).sort(), ['conversation-list:gemini', 'default']);
});

test('limit cuts the list, and search covers the loaded titles', async (t) => {
  const long = { id: '4444555566667777', title: `${'🍞'.repeat(300)} end` };
  const app = await startApp(t, { html: () => `${ACCOUNT}${sidebar([...CHATS, long].map(linkRow).join(''), { box: '900/400' })}<main>${COMPOSER}</main>` });
  const cut = await app.list({ limit: 2 });
  assert.deepEqual([cut.structuredContent.conversations.length, cut.structuredContent.loadedCount, cut.structuredContent.hasMore], [2, 5, true]);
  assert.match(cut.content[0].text, /^Gemini, account 0: 2 of 5 loaded chats\.\nThe page was loaded .*\nThe sidebar loads in parts, so older chats can be missing\.\n1\. /);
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

test('repeated calls keep one tab, load an old page again, and say how old the page is', async (t) => {
  const app = await startApp(t);
  await app.list();
  const [page] = app.geminiPages();
  page.loadedAt = Date.now() - 15_000;
  assert.match((await app.list()).content[0].text, /The page was loaded 1\d s ago\. A chat started elsewhere since then is missing\./);
  assert.deepEqual([app.geminiPages().length, page.navigations], [1, []]);
  page.loadedAt = Date.now() - 61_000;
  await app.list();
  assert.deepEqual([app.geminiPages().length, page.navigations], [1, ['https://gemini.google.com/app']]);
  page.url = 'https://gemini.google.com/app/1122334455667788';
  page.loadedAt = Date.now() - 1_800_000;
  const kept = await app.list();
  assert.equal(kept.structuredContent.keptBecause, 'other_page');
  assert.match(kept.content[0].text, /loaded 30 min ago\. .*It was not loaded again, because its tab shows another page\. Closing the tab "Gemini chat list"/);
  await app.tabs.closeTab(app.ownTab().id);
  await app.list();
  assert.deepEqual(app.geminiPages().map(({ navigations }) => navigations.length), [1, 0]);
});

test('a tab in which a person signs in is left alone, and the reply says so', async (t) => {
  let html = LISTED;
  const app = await startApp(t, { html: () => html });
  await app.list();
  const [page] = app.geminiPages();
  html = '<form><input type="password"></form>';
  page.url = 'https://accounts.google.com/v3/signin/challenge/pwd';
  page.loadedAt = Date.now() - 600_000;
  const { content: [{ text }], structuredContent } = await app.list();
  assert.deepEqual([structuredContent.error, page.navigations, app.geminiPages().length], ['conversations_signed_out', [], 1]);
  assert.match(text, /show the tab "Gemini chat list" in the Agentify Control Center and sign in/);
  assert.equal(structuredContent.tabId, undefined);
});

test('a page that hangs ends the call, and the next caller is not refused for it', async (t) => {
  const app = await startApp(t, { timings: { conversationListMs: 60, conversationReadMs: 20 } });
  await app.list();
  const [page] = app.geminiPages();
  const read = page.evaluate;
  page.evaluate = (js) => (page.navigations.length ? read(js) : new Promise(() => {}));
  page.navigate = async () => { throw new Error('ERR_FAILED (-2)'); };
  assert.equal((await app.list()).structuredContent.reason, 'page_did_not_open');
  page.navigate = async (url) => { page.navigations.push(url); };
  assert.equal((await app.list()).structuredContent.conversations.length, 4);
});

test('a load that never ends blocks no later call', async (t) => {
  const app = await startApp(t, { timings: { navigationMs: 30 } });
  await app.list();
  const [page] = app.geminiPages();
  page.loadedAt = Date.now() - 90_000;
  page.navigate = () => new Promise(() => {});
  assert.equal((await app.list()).structuredContent.reason, 'page_did_not_open');
  // The tab whose load is stuck is closed, and another one opened.
  assert.equal((await app.list()).structuredContent.conversations.length, 4);
  assert.deepEqual([app.geminiPages().length, app.tabs.listTabs().length], [2, 2]);
});

test('a stuck tab that cannot be closed ends the call too', async (t) => {
  const app = await startApp(t, { timings: { navigationMs: 30 }, chatListOpenMs: 40 });
  await app.list();
  const [page] = app.geminiPages();
  page.loadedAt = Date.now() - 90_000;
  page.navigate = () => new Promise(() => {});
  await app.list();
  t.mock.method(app.tabs, 'closeTab', () => new Promise(() => {}));
  for (let tries = 0; tries < 2; tries += 1) assert.equal((await app.list()).structuredContent.reason, 'page_did_not_open');
});

test('an opening that never ends is given up, and a later one is found open', async (t) => {
  let open;
  const opening = new Promise((resolve) => { open = resolve; });
  const app = await startApp(t, { chatListOpenMs: 40, onOpen: () => opening });
  for (let tries = 0; tries < 2; tries += 1) {
    const { content, structuredContent } = await app.list();
    assert.equal(structuredContent.reason, 'page_did_not_open', content[0].text);
  }
  open();
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal((await app.list()).structuredContent.conversations.length, 4);
  assert.equal(app.geminiPages().length, 1);
});

test('two calls at once share one tab, and the second is told to call again', async (t) => {
  const app = await startApp(t);
  await app.list();
  const results = await Promise.all([app.list(), app.list()]);
  assert.equal(app.geminiPages().length, 1);
  const refused = results.filter(({ isError }) => isError);
  assert.equal(refused.length, 1);
  assert.match(refused[0].content[0].text, /^tab_busy: Another call is using this tab\. Call again in a few seconds\.$/);
});

test('a tab that cannot open for want of a network says so', async (t) => {
  let error = 'ERR_INTERNET_DISCONNECTED (-106) loading \'https://gemini.google.com/\'';
  const app = await startApp(t, { onOpen: () => { if (error) throw new Error(error); } });
  const { content, structuredContent } = await app.list();
  assert.deepEqual([structuredContent.error, structuredContent.reason], ['conversations_not_loaded', 'page_did_not_open']);
  assert.match(content[0].text, /The network may be down/);
  error = 'max_tabs_reached';
  assert.match((await app.list()).content[0].text, /^max_tabs_reached/);
  error = null;
  assert.equal((await app.list()).structuredContent.conversations.length, 4);
});

test('a chat that the page gives no link for is named as the latest', async (t) => {
  const row = '<gem-nav-list-item data-test-id="conversation"><span>New</span></gem-nav-list-item>';
  const app = await startApp(t, { html: () => `${ACCOUNT}${sidebar(row + CHATS.slice(1).map(linkRow).join(''))}<main>${COMPOSER}</main>` });
  const { content: [{ text }] } = await app.list();
  assert.match(text, /Left out, because the page names no link for them or hides them: position 1\.\nThe latest chat can be missing from this list\./);
});

test('no tab of another caller is read, moved or waited for', async (t) => {
  const app = await startApp(t);
  const own = await app.openTab('vendor:gemini');
  await app.openTab('someone');
  assert.ok(app.operations.reserve(`tab:${own}`, { id: 'a run', kind: 'query' }));
  const before = app.opened.map(({ page }) => page.evaluations.length);
  assert.equal((await app.list()).structuredContent.conversations.length, 4);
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

test('an empty list is a refusal that does not say there are no chats', async (t) => {
  const app = await startApp(t, { html: () => `${ACCOUNT}${OPEN_SWITCH}${sidebar('')}<main>${COMPOSER}</main>` });
  const { isError, content: [{ text }] } = await app.list();
  assert.equal(isError, true);
  assert.match(text, /^conversations_none_shown: Gemini's list of chats is open, with nothing in it\. This does not mean that there are no chats\./);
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
