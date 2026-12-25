import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';

import { encodeDotCursor } from '../chatgpt-recipient.mjs';
import { requestJson } from '../mcp-lib.mjs';
import { MCP_TOOL_PROFILE_NAMES, resolveMcpToolProfile } from '../mcp-tool-profile.mjs';
import { createToolServer } from '../mcp-tool-server.mjs';
import { MCP_TOOLS } from '../mcp-tools.mjs';
import { writeState } from '../state.mjs';

const serverPath = fileURLToPath(new URL('../mcp-server.mjs', import.meta.url));
const recordedLists = new URL('./fixtures/mcp-tools-list.json', import.meta.url);

async function connectClient(t, transport) {
  const client = new Client({ name: 'tool-server-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

// Removed once every test has closed its servers. In a test's own hooks a failed
// removal would skip the hooks added after it and leave a server open, and this
// file would never end (node:test, Node 24.14.0).
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tool-server-'));
after(() => fs.rm(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const tempFolder = () => fs.mkdtemp(path.join(tempRoot, 'folder-'));

// A stand-in for the app. It must answer /health as the app in its state.json,
// or the call under test finds no app. `reply` answers other routes.
async function startApp(t, { token, health = async () => {}, reply = async () => ({ status: 404, body: { error: 'not_found' } }) }) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') {
      await health();
      return res.end(JSON.stringify({ ok: true, serverId: token }));
    }
    const closed = new Promise((resolve) => res.once('close', () => resolve(!res.writableEnded)));
    const request = { path: req.url, authorization: req.headers.authorization, body: await json(req).catch(() => null), closed };
    requests.push(request);
    const { status = 200, body } = await reply(request);
    res.writeHead(status).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stop = () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  t.after(stop);
  const stateDir = await tempFolder();
  await writeState({ port: server.address().port, serverId: token }, stateDir);
  const env = { AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token };
  return { env, requests, baseUrl: `http://127.0.0.1:${server.address().port}`, token, stop };
}

async function connectInProcess(t, server) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  return connectClient(t, clientSide);
}

const connectCaller = (t, { folder = os.tmpdir(), argv = [], env, ...shared }) =>
  connectInProcess(t, createToolServer({ folder, argv, env }, shared));

// ResultSchema keeps every field. client.listTools() in SDK 1.32.3 drops unknown ones.
const listTools = async (client) => (await client.request({ method: 'tools/list' }, ResultSchema)).tools;

// Every tool once, as the full profile lists it. A profile's list then names
// its tools, and holds a whole definition only where it differs from that.
function compactLists(lists) {
  const definitions = Object.fromEntries(lists.full.map((tool) => [tool.name, tool]));
  return {
    definitions,
    lists: Object.fromEntries(Object.entries(lists).map(([profile, tools]) => [
      profile,
      tools.map((tool) => (isDeepStrictEqual(tool, definitions[tool.name]) ? tool.name : tool))
    ]))
  };
}

function oneEntryPerLine(object) {
  const lines = Object.entries(object).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{\n${lines.join(',\n')}\n}`;
}

// A change to a tool's description or arguments changes what every agent
// reads. When it is meant, record the lists again and review their diff:
// RECORD_MCP_TOOLS_LIST=1 node --test tests/mcp-tool-server.test.mjs
test('mcp-server.mjs lists the recorded tools for each profile and for mixed ones', async (t) => {
  const profiles = [...MCP_TOOL_PROFILE_NAMES, 'core,library', 'operations,library'];
  const compact = compactLists(Object.fromEntries(await Promise.all(profiles.map(async (profile) => {
    const client = await connectClient(t, new StdioClientTransport({
      command: process.execPath, args: [serverPath, '--tool-profile', profile], stderr: 'ignore'
    }));
    return [profile, await listTools(client)];
  }))));
  if (process.env.RECORD_MCP_TOOLS_LIST) {
    await fs.writeFile(recordedLists, `{"definitions": ${oneEntryPerLine(compact.definitions)},\n"lists": ${oneEntryPerLine(compact.lists)}}\n`);
  }
  assert.deepEqual(compact, JSON.parse(await fs.readFile(recordedLists, 'utf8')));
});

test('the list is built once for a set of profiles, however the set is written', async () => {
  const listed = async (...argv) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createToolServer({ folder: os.tmpdir(), argv, env: {} }).connect(serverSide);
    const reply = Promise.withResolvers();
    clientSide.onmessage = reply.resolve;
    await clientSide.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    return (await reply.promise).result.tools;
  };
  const both = await listed('--tool-profile', 'core,library');
  assert.equal(await listed('--tool-profile=library, core,core'), both);
  assert.equal(await listed('--tool-profile', 'full'), await listed('--tool-profile', 'core,full'));
  assert.notEqual(await listed('--tool-profile', 'core'), both);
});

test('a refused call reads as it does from the SDK\'s own McpServer', async (t) => {
  const app = await startApp(t, { token: 'refusals' });
  const reference = new McpServer({ name: 'reference', version: '1.0.0' });
  for (const [name, { description, inputSchema, handler }] of MCP_TOOLS) {
    reference.registerTool(name, { description: String(description), inputSchema }, (args, { signal }) => handler(args, {
      folder: os.tmpdir(),
      signal,
      run: () => {},
      connect: async () => ({ request: (request) => requestJson({ baseUrl: app.baseUrl, token: app.token, ...request }) })
    }));
  }
  const clients = await Promise.all([connectCaller(t, { env: app.env }), connectInProcess(t, reference)]);
  const refused = { total: 0, byApp: 0 };
  for (const name of [...MCP_TOOLS.keys(), 'agentify_unknown']) {
    const fields = Object.keys(MCP_TOOLS.get(name)?.inputSchema.shape || {});
    // Without arguments, with none, with an extra one, and with each of the
    // wrong type. The app refuses what the schemas accept, so handlers throw.
    for (const input of [undefined, {}, { extra: 1 }, ...fields.map((field) => ({ [field]: { wrong: true } }))]) {
      const [ours, theirs] = await Promise.all(clients.map((client) => client.callTool({ name, arguments: input })));
      assert.deepEqual(ours, theirs, `${name} ${JSON.stringify(input)}`);
      if (ours.isError) refused.total += 1;
      if (ours.content[0].text === 'not_found') refused.byApp += 1;
    }
  }
  assert.ok(refused.total > 300 && refused.byApp > 30, JSON.stringify(refused));
  const query = (prompt) => Promise.all(clients.map((client) => client.callTool({ name: 'agentify_query', arguments: { prompt } })));
  const [ours, theirs] = await query({ text: 'neither a reply nor a selection' });
  assert.match(ours.content[0].text, /^MCP error -32602: Input validation error: Invalid arguments for tool agentify_query: /);
  assert.deepEqual(ours, theirs);
});

test('a tool outside the caller\'s profile is not found', async (t) => {
  const client = await connectCaller(t, { argv: ['--tool-profile', 'library'], env: {} });
  const result = await client.callTool({ name: 'agentify_query', arguments: { prompt: 'Hello' } });
  assert.deepEqual(result, { content: [{ type: 'text', text: 'MCP error -32602: Tool agentify_query not found' }], isError: true });
});

test('two callers in different folders each get their own relative paths', async (t) => {
  const app = await startApp(t, { token: 'folders', reply: async () => ({ body: { ok: true, result: { text: '' } } }) });
  const folders = { a: await tempFolder(), b: await tempFolder() };
  const clients = {};
  for (const name of ['a', 'b']) clients[name] = await connectCaller(t, { folder: folders[name], env: app.env });
  const elsewhere = path.join(os.tmpdir(), 'elsewhere.md');
  const files = { attachments: ['notes/x.png', elsewhere], contextPaths: [' ./x.md '] };
  const contextSelections = [{ path: 'notes/../x.md', startLine: 1, endLine: 2 }, { path: elsewhere, section: 'One' }];
  // Each call says which caller sent it in a field that comes back in the body.
  const calls = [
    ['agentify_query', (from) => ({ ...files, prompt: { text: from, contextSelections } }), '/query/compose'],
    ['agentify_research', (from) => ({ ...files, prompt: { text: from, contextSelections } }), '/research/compose'],
    ['agentify_image_gen', (from) => ({ prompt: from, attachments: files.attachments }), '/query'],
    ['agentify_save_bundle', (from) => ({ name: from, ...files }), '/bundles/save'],
    ['agentify_add_watch_folder', (from) => ({ name: from, folderPath: 'inbox' }), '/watch-folders/add']
  ];
  for (const [name, input, route] of calls) {
    app.requests.length = 0;
    await Promise.all(Object.entries(clients).map(([from, client]) => client.callTool({ name, arguments: input(from) })));
    const bodies = app.requests.filter((request) => request.path === route).map((request) => request.body);
    assert.equal(bodies.length, 2, name);
    for (const body of bodies) {
      const folder = folders[body.prompt ?? body.name];
      const inFolder = (relative) => path.join(folder, relative);
      if (body.attachments) assert.deepEqual(body.attachments, [inFolder('notes/x.png'), elsewhere], name);
      if (body.contextPaths) assert.deepEqual(body.contextPaths, [inFolder('x.md')], name);
      if (route.endsWith('/compose')) assert.deepEqual(body.contextSelections.map((item) => item.path), [inFolder('x.md'), elsewhere], name);
      if (body.path) assert.equal(body.path, inFolder('inbox'));
    }
  }
});

test('absolute paths work without the caller\'s folder', async (t) => {
  const app = await startApp(t, { token: 'absolute', reply: async () => ({ body: { ok: true, result: { text: '' } } }) });
  const gone = { get folder() { throw new Error('folder_deleted'); }, argv: [], env: app.env };
  const client = await connectInProcess(t, createToolServer(gone));
  const file = path.join(os.tmpdir(), 'x.md');
  const query = (item) => client.callTool({ name: 'agentify_query', arguments: {
    prompt: { text: 'Read', contextSelections: [{ path: item, section: 'One' }] }, attachments: [file], contextPaths: [file]
  } });
  assert.equal((await query(file)).isError, undefined);
  assert.equal((await client.callTool({ name: 'agentify_add_watch_folder', arguments: { folderPath: os.tmpdir() } })).isError, undefined);
  assert.equal((await query('x.md')).content[0].text, 'folder_deleted');
});

test('two callers in one process reach the apps their environments name', async (t) => {
  const reply = async () => ({ body: { ok: true, tabs: [] } });
  const [first, second] = [await startApp(t, { token: 'app-one', reply }), await startApp(t, { token: 'app-two', reply })];
  const { dir, base } = path.parse(second.env.AGENTIFY_DESKTOP_STATE_DIR);
  const clients = await Promise.all([
    connectCaller(t, { env: first.env }),
    // A state folder can be relative too.
    connectCaller(t, { folder: dir, env: { ...second.env, AGENTIFY_DESKTOP_STATE_DIR: base } })
  ]);
  await Promise.all(clients.map((client) => client.callTool({ name: 'agentify_tabs', arguments: {} })));
  for (const app of [first, second]) {
    assert.deepEqual(app.requests.map((request) => [request.path, request.authorization]), [['/tabs', `Bearer ${app.token}`]]);
  }
});

test('a call that is cancelled, or whose client leaves, closes its own request and no other', { timeout: 20_000 }, async (t) => {
  let onArrival;
  const app = await startApp(t, {
    token: 'cancel',
    reply: (request) => new Promise(() => { onArrival(request); })
  });
  const start = async (client, name, input) => {
    const arrived = new Promise((resolve) => { onArrival = resolve; });
    const cancel = new AbortController();
    const call = client.callTool({ name, arguments: input }, undefined, { signal: cancel.signal });
    call.catch(() => {});
    // The client in SDK 1.32.3 keeps a 60 s timer for a call until it is answered
    // or cancelled.
    t.after(() => cancel.abort());
    return { call, cancel, request: await arrived };
  };
  const patient = await connectCaller(t, { env: app.env });
  const other = await start(patient, 'agentify_wait_run', { runId: 'other' });
  for (const [name, input] of [['agentify_query', { prompt: 'Hello' }], ['agentify_wait_run', { runId: 'mine' }]]) {
    const caller = await connectCaller(t, { env: app.env });
    const cancelled = await start(caller, name, input);
    cancelled.cancel.abort();
    await assert.rejects(cancelled.call);
    assert.equal(await cancelled.request.closed, true, name);
    const left = await start(caller, name, input);
    await caller.close();
    assert.equal(await left.request.closed, true, name);
  }
  assert.equal(await Promise.race([other.request.closed, 'open']), 'open');
});

test('a session whose folder was deleted before it started still gets its tools', { skip: process.platform === 'win32' }, async (t) => {
  const folder = await tempFolder();
  const client = await connectClient(t, new StdioClientTransport({
    command: '/bin/sh',
    args: ['-c', 'cd "$0" && rmdir "$0" && exec "$@"', folder, process.execPath, serverPath, '--tool-profile', 'admin'],
    stderr: 'ignore'
  }));
  assert.equal((await listTools(client)).length, 2);
});

// Tests that run a server directly rely on this: a stand-in app that ends too early
// must not be replaced by the real one, signed out and on the real network.
test('a call whose stand-in app has ended fails, and starts no app', { timeout: 100_000 }, async (t) => {
  // A start would look for Electron here and find none (electron 39.8.10).
  process.env.ELECTRON_OVERRIDE_DIST_PATH = await tempFolder();
  t.after(() => { delete process.env.ELECTRON_OVERRIDE_DIST_PATH; });
  const app = await startApp(t, { token: 'ended' });
  const ownProcess = new StdioClientTransport({ command: process.execPath, args: [serverPath], env: { ...process.env, ...app.env }, stderr: 'ignore' });
  const clients = [await connectCaller(t, app), await connectClient(t, ownProcess)];
  await app.stop();
  const results = await Promise.all(clients.map((client) => client.callTool({ name: 'agentify_status', arguments: {} })));
  assert.deepEqual(results.map(({ isError, content }) => [isError, content[0].text]), Array(2).fill([true, 'app_not_running']));
});

test('an app that stops during a wait leaves the caller the run to wait for again', async (t) => {
  const receipt = { version: 1, kind: 'assistant-response', responsePath: '/r.md', responseSha256: 'a'.repeat(64), capturedAt: 1 };
  for (const { name, args, stopsAt } of [
    { name: 'while the run is going', args: {}, stopsAt: '/runs/wait' },
    { name: 'while the run is going, before a verified answer', args: { answerOnly: true }, stopsAt: '/runs/wait' },
    { name: 'before a deadline', args: { timeoutMs: 60_000 }, stopsAt: '/runs/wait' },
    { name: 'while the finished answer is read', args: { answerOnly: true }, stopsAt: '/runs/get' }
  ]) {
    await t.test(name, async (t) => {
      const app = await startApp(t, { token: 'stopping', reply: async (request) => {
        if (request.path === stopsAt) { app.stop(); await request.closed; }
        return { body: { ok: true, run: { id: 'r1', kind: 'query', status: 'success', completionReceipt: receipt } } };
      } });
      const client = await connectCaller(t, { env: app.env });
      const result = await client.callTool({ name: 'agentify_wait_run', arguments: { runId: 'r1', ...args } });
      assert.deepEqual(result, {
        content: [{ type: 'text', text: 'Agentify Desktop stopped during this call. runId=r1. Call agentify_wait_run with this runId.' }],
        isError: true
      });
    });
  }
});

test('an app that stops answering ends a status call and a wait, with or without a deadline', { timeout: 20_000 }, async (t) => {
  const app = await startApp(t, { token: 'hung', reply: () => new Promise(() => {}) });
  const client = await connectCaller(t, { env: app.env });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const interval = globalThis.setInterval;
  // Seconds in place of the real half minute and five minutes.
  t.mock.method(AbortSignal, 'timeout', (ms) => timeout(ms / 10));
  t.mock.method(globalThis, 'setInterval', (tick, ms) => interval(tick, ms / 300));
  const texts = [];
  for (const [name, input] of [
    ['agentify_status', {}],
    ['agentify_wait_run', { runId: 'r1', timeoutMs: 50 }],
    ['agentify_wait_run', { runId: 'r1' }]
  ]) {
    const result = await client.callTool({ name, arguments: input });
    assert.equal(result.isError, true, name);
    texts.push(result.content[0].text);
  }
  assert.deepEqual(texts, [
    'Agentify Desktop did not report its status within 30 s. The checked tab may be hung.',
    'run_wait_timeout',
    'Agentify Desktop stopped during this call. runId=r1. Call agentify_wait_run with this runId.'
  ]);
  assert.deepEqual(app.requests.map((request) => request.path), ['/status', '/runs/wait', '/runs/get', '/runs/wait']);
});

const silentText = (minutes) =>
  `Agentify Desktop did not answer within ${minutes} min. A tab may be hung, or busy with a run. The app may still finish this call.`;

// What each tool needs to reach the app, where that is anything.
const identity = { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: '6941a0b1-1111-4222-8333-444455557777' };
const dotCursor = encodeDotCursor({ dotUrl: 'https://chatgpt.com/dots/c1', conversationId: 'c1', roomId: 'r1', peerAeonId: 'a1', accountKey: 'k1' });
const SMALLEST_ARGS = {
  agentify_dot_talk: { text: 'Hello' },
  agentify_dot_wait: { after: dotCursor },
  agentify_query: { prompt: 'Hello' },
  agentify_research: { prompt: 'Hello' },
  agentify_query_transcript: { identity },
  agentify_download_conversation_artifacts: { artifactKeys: ['ca2_1'] },
  agentify_import_selected_chatgpt_export: { profileScopeId: 'profile-main' },
  agentify_import_chatgpt_export: { grantId: `grant-${randomUUID()}`, profileScopeId: 'profile-main' },
  agentify_reassign_chatgpt_import: { importId: randomUUID(), newProfileScopeId: 'profile-main', confirm: true },
  agentify_verify_catalog_conversation: { identity, key: 'k' },
  agentify_track_transcript: { label: 'l', tags: [], key: 'k', profileScopeId: 'profile-main' },
  agentify_sync_transcript: { sourceId: randomUUID() },
  agentify_get_transcript: { identity },
  agentify_forget_transcript: { sourceId: randomUUID(), confirm: true },
  agentify_navigate: { url: 'https://chatgpt.com/' },
  agentify_image_gen: { prompt: 'A red bicycle' },
  agentify_add_watch_folder: { folderPath: '/inbox' },
  agentify_tab_close: { tabId: 't1' }
};
const smallestArgs = (name) => SMALLEST_ARGS[name] ??
  (Object.hasOwn(MCP_TOOLS.get(name).inputSchema.shape, 'runId') && name !== 'agentify_stop_query' ? { runId: 'r1' }
    : /bundle|remove_watch/.test(name) && name !== 'agentify_list_bundles' ? { name: 'b' } : {});

// These send or save something, and how long that takes is not known beforehand.
const NO_LIMIT = [
  'agentify_dot_talk', 'agentify_query', 'agentify_research', 'agentify_retry_run', 'agentify_image_gen',
  'agentify_import_selected_chatgpt_export', 'agentify_import_chatgpt_export',
  'agentify_download_conversation_artifacts', 'agentify_download_images', 'agentify_save_artifacts', 'agentify_scan_watch_folder'
];

test('every call ends when the app never answers it, except those that send or save', { timeout: 90_000 }, async (t) => {
  // Each call first has 30 s to find the app, and those stay real: a slow machine
  // can need more than a tenth of them while all these calls start. The status call
  // also has 30 s for its answer. It goes last, when every other call has found the
  // app, so only those are cut.
  let lookups = 0;
  const othersFoundIt = Promise.withResolvers();
  const app = await startApp(t, {
    token: 'silent', reply: () => new Promise(() => {}),
    health: async () => { if (++lookups === calls - 1) othersFoundIt.resolve(); }
  });
  const client = await connectCaller(t, { argv: ['--tool-profile', 'full'], env: app.env });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const interval = globalThis.setInterval;
  t.mock.method(AbortSignal, 'timeout', (ms) => timeout(lookups < calls ? ms : ms / 10));
  t.mock.method(globalThis, 'setInterval', (tick, ms) => interval(tick, ms / 600));
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  const call = (name, args) => client.callTool({ name, arguments: args }, undefined, { signal: cancel.signal, timeout: 600_000 })
    .then((result) => result.content[0].text);

  const unlimited = NO_LIMIT.map((name) => call(name, smallestArgs(name)).catch(() => {}));
  const minutes = {
    agentify_provider_options: 5.5, agentify_open_run: 5.5, agentify_recheck_run_mode: 5.5, agentify_ensure_ready: 15,
    agentify_read_conversation: 20, agentify_query_transcript: 20, agentify_sync_transcript: 20
  };
  const ownText = {
    agentify_status: 'Agentify Desktop did not report its status within 30 s. The checked tab may be hung.',
    agentify_wait_run: 'Agentify Desktop stopped during this call. runId=r1. Call agentify_wait_run with this runId.'
  };
  const limited = [
    ...[...MCP_TOOLS.keys()].filter((name) => !NO_LIMIT.includes(name))
      .map((name) => [name, smallestArgs(name), ownText[name] ?? silentText(minutes[name] ?? 5)]),
    // A wait the caller asks for comes on top.
    ['agentify_ensure_ready', { timeoutMs: 60_000 }, silentText(6)],
    ['agentify_ensure_ready', { timeoutMs: -1 }, silentText(15)],
    ['agentify_open_run', { runId: 'r1', timeoutMs: 60_000 }, silentText(6)],
    ['agentify_provider_options', { timeoutMs: 120_000 }, silentText(7)],
    ['agentify_recheck_run_mode', { runId: 'r1', timeoutMs: 60_000 }, silentText(6)]
  ];
  const calls = NO_LIMIT.length + limited.length;
  const answers = await Promise.all(limited.map(async ([name, args]) => {
    if (name === 'agentify_status') await othersFoundIt.promise;
    return [name, args, await call(name, args)];
  }));
  assert.deepEqual(answers, limited);
  assert.equal(await Promise.race([...unlimited, 'open']), 'open');
  assert.ok(app.requests.length >= MCP_TOOLS.size, `${app.requests.length} requests`);
});

test('a call says which run it started or waits for, before it is answered', async (t) => {
  const seen = [];
  const app = await startApp(t, { token: 'runs', reply: async ({ path: route, body }) => {
    // What the app was sent, and what was known of the run by then.
    seen.push([route, body.runId, runs.at(-1)?.[1]]);
    return { body: { ok: true, async: true, runId: body.runId ?? 'named-by-the-app', result: { text: '' } } };
  } });
  const runs = [];
  const client = await connectCaller(t, { env: app.env, onRun: (requestId, runId) => runs.push([requestId, runId]) });
  for (const [name, input] of [
    ['agentify_query', { prompt: 'Hello' }],
    ['agentify_image_gen', { prompt: 'A red bicycle' }],
    ['agentify_wait_run', { runId: ' r1 ' }],
    ['agentify_research', { prompt: 'Hello' }]
  ]) {
    seen.length = 0;
    runs.length = 0;
    await client.callTool({ name, arguments: input });
    const [[, sent, known]] = seen;
    if (name === 'agentify_research') {
      // The app names this run itself.
      assert.deepEqual([known, runs.map(([, runId]) => runId)], [undefined, ['named-by-the-app']], name);
    } else {
      assert.ok(sent, name);
      assert.equal(known, sent, name);
    }
    assert.equal(runs.length, 1, name);
  }
});

test('a call is counted from its start until its work has ended, also after its caller left', { timeout: 20_000 }, async (t) => {
  const open = new Map();
  const ended = Promise.withResolvers();
  const onCall = (name) => {
    open.set(name, (open.get(name) ?? 0) + 1);
    return (error) => { open.delete(name); if (name === 'agentify_image_gen') ended.resolve(error); };
  };
  const { client, call, release } = await startTwoStepCall(t, TWO_STEP_CALLS[0], { onCall });
  assert.deepEqual([...open], [['agentify_image_gen', 1]]);
  await client.close();
  await assert.rejects(call);
  assert.deepEqual([...open], [['agentify_image_gen', 1]]);
  release();
  assert.equal(await ended.promise, undefined);
  const errors = [];
  const other = await connectCaller(t, { env: {}, onCall: () => (error) => errors.push(error) });
  await other.callTool({ name: 'agentify_get_run', arguments: {} });
  await other.callTool({ name: 'agentify_unknown', arguments: {} });
  assert.deepEqual(errors.map((error) => error.code), [-32602]);
});

test('a call counts as cancelled only when the cancel ended it', { timeout: 20_000 }, async (t) => {
  // One cancelled call after the app has its request. What the shared server hears when it ends.
  const endOf = async (name, input, { answer, stop }) => {
    const asked = Promise.withResolvers();
    const cancelled = Promise.withResolvers();
    const ended = Promise.withResolvers();
    const app = await startApp(t, { token: `cancel-${name}`, reply: async () => {
      asked.resolve();
      await cancelled.promise;
      return answer ?? await new Promise(() => {});
    } });
    const client = await connectCaller(t, { env: app.env, stop: stop?.signal, onCall: () => ended.resolve });
    const cancel = new AbortController();
    const call = client.callTool({ name, arguments: input }, undefined, { signal: cancel.signal });
    await asked.promise;
    stop?.abort();
    cancel.abort('private');
    await assert.rejects(call);
    cancelled.resolve();
    return ended.promise;
  };
  // This tool wraps the client's reason in an error of its own.
  assert.deepEqual(await endOf('agentify_query', { prompt: 'Hello' }, {}), { name: 'cancelled' });
  // This one goes on after a cancel, so another fault can end it.
  const failed = await endOf('agentify_image_gen', { prompt: 'A red bicycle' }, { answer: { status: 500, body: { error: 'disk_full' } } });
  assert.equal(failed.data?.body?.error, 'disk_full');
  // A server that stops closes its connections, and that cancels their calls too.
  const stopped = await endOf('agentify_query', { prompt: 'Hello' }, { stop: new AbortController() });
  assert.notEqual(stopped.name, 'cancelled');
});

test('a query still looking for its app when the server stops is never sent', { timeout: 20_000 }, async (t) => {
  const checked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const app = await startApp(t, {
    token: 'stop-early',
    health: () => { checked.resolve(); return release.promise; },
    reply: async () => ({ body: { ok: true, tabs: [] } })
  });
  const stop = new AbortController();
  const stopping = await connectCaller(t, { env: app.env, stop: stop.signal });
  const answer = stopping.callTool({ name: 'agentify_query', arguments: { prompt: 'Hello' } });
  await checked.promise;
  stop.abort();
  release.resolve();
  assert.equal((await answer).isError, true);
  // The query would have gone out before this later call is answered.
  await (await connectCaller(t, { env: app.env })).callTool({ name: 'agentify_tabs', arguments: {} });
  assert.deepEqual(app.requests.map((request) => request.path), ['/tabs']);
});

test('a wait ends when the app stops answering after the run has finished', { timeout: 20_000 }, async (t) => {
  const receipt = { version: 1, kind: 'assistant-response', responsePath: '/r.md', responseSha256: 'a'.repeat(64), capturedAt: 1 };
  const app = await startApp(t, { token: 'hung-late', reply: (request) => (request.path === '/runs/wait'
    ? { body: { ok: true, run: { id: 'r1', kind: 'query', status: 'success', completionReceipt: receipt } } }
    : new Promise(() => {})) });
  const client = await connectCaller(t, { env: app.env });
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (tick, ms) => interval(tick, ms / 300));
  const result = await client.callTool({ name: 'agentify_wait_run', arguments: { runId: 'r1', answerOnly: true } });
  assert.match(result.content[0].text, /^Agentify Desktop stopped during this call\. runId=r1\./);
});

test('a refused token is reported as that, not as a missing answer or list', async (t) => {
  const app = await startApp(t, { token: 'refused', reply: async () => ({ status: 401, body: { error: 'unauthorized' } }) });
  const client = await connectCaller(t, { env: app.env });
  for (const [name, input] of [
    ['agentify_get_run', { runId: 'r1', answerOnly: true }],
    ['agentify_list_runs', {}],
    ['agentify_query_transcript', { scope: 'saved', search: 'word' }]
  ]) {
    const result = await client.callTool({ name, arguments: input });
    assert.deepEqual(result, { content: [{ type: 'text', text: 'unauthorized' }], isError: true }, name);
  }
});

// Both tools make a second request after a slow first one.
const TWO_STEP_CALLS = [
  { name: 'agentify_image_gen', profile: 'core', args: { prompt: 'A red bicycle' }, steps: ['/query', '/artifacts/save'],
    first: { tabId: 't1', result: { text: '' } } },
  { name: 'agentify_import_selected_chatgpt_export', profile: 'library', args: { profileScopeId: 'profile-main' }, steps: ['/catalog/export-grant', '/catalog/import'],
    first: { status: 'granted', grant: { grantId: 'grant-1', profileScopeId: 'profile-main', expiresAt: '2026-12-23T00:00:00.000Z' } } }
];

async function startTwoStepCall(t, { name, profile, args, steps, first }, shared) {
  const [arrived, release, second] = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const app = await startApp(t, { token: 'two-steps', reply: async (request) => {
    if (request.path === steps[0]) { arrived.resolve(request); await release.promise; return { body: first }; }
    if (request.path === steps[1]) second.resolve();
    return { body: { ok: true, tabs: [] } };
  } });
  const client = await connectCaller(t, { argv: ['--tool-profile', profile], env: app.env, ...shared });
  const cancel = new AbortController();
  t.after(() => cancel.abort());
  const call = client.callTool({ name, arguments: args }, undefined, { signal: cancel.signal });
  call.catch(() => {});
  const request = await arrived.promise;
  return { app, client, call, cancel, request, release: () => release.resolve(), second: second.promise };
}

test('only the two tools that need it finish after a cancel', () => {
  const marked = [...MCP_TOOLS].filter(([, tool]) => tool.finishAfterCancel).map(([name]) => name);
  assert.deepEqual(marked.sort(), TWO_STEP_CALLS.map(({ name }) => name).sort());
});

test('an image call or a file picker cancelled while its app is being found is never sent', { timeout: 20_000 }, async (t) => {
  for (const { name, profile, args } of TWO_STEP_CALLS) {
    for (const end of ['cancels', 'leaves']) {
      await t.test(`${name}, caller ${end}`, async (t) => {
        const [checked, release] = [Promise.withResolvers(), Promise.withResolvers()];
        const app = await startApp(t, {
          token: 'cancel-early',
          health: () => { checked.resolve(); return release.promise; },
          reply: async () => ({ body: { ok: true, tabs: [] } })
        });
        const client = await connectCaller(t, { argv: ['--tool-profile', profile], env: app.env });
        const cancel = new AbortController();
        const call = client.callTool({ name, arguments: args }, undefined, { signal: cancel.signal });
        call.catch(() => {});
        await checked.promise;
        if (end === 'cancels') cancel.abort();
        else await client.close();
        await assert.rejects(call);
        const later = await connectCaller(t, { env: app.env });
        release.resolve();
        // The call would have gone out before these are answered one by one.
        for (let i = 0; i < 5; i += 1) await later.callTool({ name: 'agentify_tabs', arguments: {} });
        assert.deepEqual([...new Set(app.requests.map((request) => request.path))], ['/tabs']);
      });
    }
  }
});

test('a cancel between finding the app and the first request still counts', async (t) => {
  const app = await startApp(t, { token: 'cancel-between', reply: async () => ({ body: { ok: true } }) });
  const [found, go, sent] = [Promise.withResolvers(), Promise.withResolvers(), Promise.withResolvers()];
  const tool = MCP_TOOLS.get('agentify_image_gen');
  t.after(() => MCP_TOOLS.set('agentify_image_gen', tool));
  MCP_TOOLS.set('agentify_image_gen', { ...tool, handler: async (args, caller) => {
    const { request } = await caller.connect();
    found.resolve();
    await go.promise;
    const sending = request({ method: 'POST', path: '/query', body: args });
    sent.resolve(sending);
    return sending;
  } });
  const client = await connectCaller(t, { env: app.env });
  const cancel = new AbortController();
  const call = client.callTool({ name: 'agentify_image_gen', arguments: { prompt: 'A red bicycle' } }, undefined, { signal: cancel.signal });
  call.catch(() => {});
  await found.promise;
  cancel.abort();
  await assert.rejects(call);
  go.resolve();
  await assert.rejects(sent.promise);
  assert.deepEqual(app.requests, []);
});

test('images are saved and a picked export is imported after the caller cancels or leaves', { timeout: 20_000 }, async (t) => {
  for (const step of TWO_STEP_CALLS) {
    for (const end of ['cancels', 'leaves']) {
      await t.test(`${step.name}, caller ${end}`, async (t) => {
        const { app, client, call, cancel, request, release, second } = await startTwoStepCall(t, step);
        if (end === 'cancels') cancel.abort();
        else await client.close();
        await assert.rejects(call);
        // A cancel that reached the app would have closed the first request
        // before this later call is answered.
        await (await connectCaller(t, { env: app.env })).callTool({ name: 'agentify_tabs', arguments: {} });
        release();
        assert.equal(await request.closed, false, 'the first request was dropped');
        await second;
        assert.deepEqual(app.requests.map((item) => item.path), [step.steps[0], '/tabs', step.steps[1]]);
      });
    }
  }
});

test('a stop ends an image call and an import before their second request', { timeout: 20_000 }, async (t) => {
  for (const step of TWO_STEP_CALLS) {
    await t.test(step.name, async (t) => {
      const stop = new AbortController();
      const { app, call, release } = await startTwoStepCall(t, step, { stop: stop.signal });
      stop.abort();
      release();
      assert.equal((await call).isError, true);
      // The second request, after a connection check of its own, would have gone
      // out before these later calls are answered one by one.
      const later = await connectCaller(t, { env: app.env });
      for (let i = 0; i < 5; i += 1) await later.callTool({ name: 'agentify_tabs', arguments: {} });
      assert.deepEqual([...new Set(app.requests.map((item) => item.path))], [step.steps[0], '/tabs']);
    });
  }
});

test('detached queries started in the same millisecond get tabs of their own', async (t) => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  const app = await startApp(t, { token: 'keys', reply: async ({ body }) => ({ body: { ok: true, async: true, runId: body.runId, key: body.key } }) });
  const clients = [await connectCaller(t, { env: app.env }), await connectCaller(t, { env: app.env })];
  await Promise.all(clients.map((client) => client.callTool({ name: 'agentify_query', arguments: { prompt: 'Hello', fireAndForget: true } })));
  const keys = app.requests.map((request) => request.body.key);
  assert.equal(new Set(keys).size, 2, keys.join());
  for (const key of keys) assert.match(key, /^async-/);
});

test('a blocking query says when another model or mode answered', async (t) => {
  // modelUsed can name the model that was confirmed before Send.
  const metas = {
    otherModel: { modelUsed: 'K3.1 Pro', degradedFrom: { model: { requested: 'K3.1 Pro', afterAnswer: 'K2.8' } } },
    otherMode: { modelUsed: 'gpt-6-2', degradedFrom: { modeIntent: 'extended-pro' } },
    asAsked: { modelUsed: 'gpt-6-2', degradedFrom: null }
  };
  const app = await startApp(t, { token: 'downgraded', reply: async ({ body }) => ({
    body: { ok: true, runId: body.runId, result: { text: 'Answer', meta: metas[body.prompt] } }
  }) });
  const client = await connectCaller(t, { env: app.env });
  const said = {};
  for (const prompt of Object.keys(metas)) {
    const { content } = await client.callTool({ name: 'agentify_query', arguments: { prompt } });
    said[prompt] = content.map((block) => block.text);
  }
  assert.deepEqual(said, {
    otherModel: ['Answer', 'mode_downgraded answered_by=K2.8'],
    otherMode: ['Answer', 'mode_downgraded'],
    asAsked: ['Answer']
  });
});

test('an answer-only wait says where to read why a run failed, and shows no text the app sent', async (t) => {
  const failure = { step: 'finalize', code: 'completion_evidence_missing', submission: 'submitted' };
  const app = await startApp(t, { token: 'reasons', reply: async ({ body: { runId } }) => ({
    body: { ok: true, run: { id: runId, kind: 'query', status: runId, revision: 2, failure, detail: 'Nothing was saved: unverified text' } }
  }) });
  const client = await connectCaller(t, { env: app.env });
  const wait = (runId) => client.callTool({ name: 'agentify_wait_run', arguments: { runId, answerOnly: true } });
  const { isError, content, structuredContent } = await wait('error');
  const next = 'For the reason, call agentify_get_run with this runId.';
  assert.equal(isError, true);
  assert.deepEqual(content[0].text.split('\n').slice(1), ['failure=finalize/completion_evidence_missing submission=submitted', next]);
  assert.equal(structuredContent.next, next);
  assert.doesNotMatch(JSON.stringify(structuredContent), /unverified text/);
  // This run did not fail, and agentify_get_run gives no reason for it.
  assert.doesNotMatch(JSON.stringify(await wait('unverified')), /unverified text|For the reason/);
  assert.match((await client.callTool({ name: 'agentify_get_run', arguments: { runId: 'error' } })).content[0].text, /detail=Nothing was saved/);
  // Every caller that can wait can also follow that advice.
  for (const { tools } of MCP_TOOL_PROFILE_NAMES.map((profile) => resolveMcpToolProfile({ argv: ['--tool-profile', profile], env: {} }))) {
    if (tools.includes('agentify_wait_run')) assert.ok(tools.includes('agentify_get_run'));
  }
});

test('a silent or stopped app is not reported as a lost answer', { timeout: 20_000 }, async (t) => {
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (tick, ms) => interval(tick, ms / 300));
  const read = async (reply) => {
    const app = await startApp(t, { token: 'no-answer', reply: () => reply(app) });
    const client = await connectCaller(t, { env: app.env });
    return (await client.callTool({ name: 'agentify_get_run', arguments: { runId: 'r1', answerOnly: true } })).content[0].text;
  };
  assert.equal(await read(() => new Promise(() => {})), silentText(5));
  assert.equal(await read((app) => { app.stop(); return new Promise(() => {}); }), 'fetch failed');
  assert.equal(await read(async () => ({ status: 409, body: { error: 'run_answer_unavailable' } })), 'run_answer_unavailable');
});
