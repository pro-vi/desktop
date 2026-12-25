// The shared server with the shipped tools, reached as a client reaches it:
// through bin/agentify-mcp. mcp-server.mjs, which serves the same tools over
// stdio, is what it must agree with.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { describe, it } from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CallToolResultSchema, ResultSchema } from '@modelcontextprotocol/sdk/types.js';

import { lastWords } from '../mcp-connector-link.mjs';
import { MCP_TOOL_PROFILE_NAMES, resolveMcpToolProfile } from '../mcp-tool-profile.mjs';
import { MCP_TOOLS } from '../mcp-tools.mjs';
import { alive, Checkout, CONNECTOR, pause, shippedFiles, until } from './fixtures/mcp-connector/checkout.mjs';

const recorded = JSON.parse(fs.readFileSync(new URL('./fixtures/mcp-tools-list.json', import.meta.url), 'utf8'));
const PROFILES = [...MCP_TOOL_PROFILE_NAMES, 'core,library', 'operations,library'];
const recordedList = (profile) => recorded.lists[profile].map((tool) => recorded.definitions[tool] ?? tool);

function checkoutFor(t, options) {
  const checkout = new Checkout({ files: shippedFiles(), ...options });
  t.after(() => checkout.end());
  return checkout;
}

async function connect(t, checkout, { command, args = [], cwd = checkout.top, env = {} }) {
  const client = new Client({ name: 'shared-server-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command, args, cwd, env: { ...checkout.env, ...env }, stderr: 'ignore' }));
  return client;
}
const overStdio = (t, checkout, options) =>
  connect(t, checkout, { ...options, command: process.execPath, args: [checkout.path('mcp-server.mjs'), ...(options.args ?? [])] });
const shared = (t, checkout, options) => connect(t, checkout, { ...options, command: checkout.path(CONNECTOR) });

// These schemas keep every field, which client.listTools() and callTool() in SDK
// 1.32.3 do not.
const listTools = async (client) => (await client.request({ method: 'tools/list' }, ResultSchema)).tools;
const callTool = (client, name, args, options) =>
  client.request({ method: 'tools/call', params: { name, arguments: args } }, CallToolResultSchema.passthrough(), { timeout: 180_000, ...options });

// An app of one caller. It answers /health as the app in its state file, so no
// call starts another one.
async function startApp(t, checkout, name, reply = async () => ({ status: 404, body: { error: 'not_found' } })) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === '/health') return res.end(JSON.stringify({ ok: true, serverId: name }));
    const request = { path: req.url, authorization: req.headers.authorization, body: await json(req).catch(() => null), dropped: false };
    res.once('close', () => { request.dropped = !res.writableEnded; });
    requests.push(request);
    const { status = 200, body } = await reply(request);
    res.writeHead(status).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const stateDir = path.join(checkout.top, `state-${name}`);
  fs.mkdirSync(stateDir);
  fs.writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({ port: server.address().port, serverId: name }));
  return { requests, env: { AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: `token-of-${name}` } };
}

// A value that a schema accepts, so that handlers run. Every text is a relative
// path, because a handler that takes paths then shows whose folder it used.
function sample(schema) {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum) return schema.enum[0];
  const [first] = schema.anyOf ?? schema.oneOf ?? [];
  if (first) return sample(first);
  if (schema.type === 'object') return sampleObject(schema, Object.keys(schema.properties ?? {}));
  if (schema.type === 'array') return [sample(schema.items ?? {})];
  if (schema.type === 'boolean') return true;
  if (schema.type === 'number' || schema.type === 'integer') return Math.max(1, schema.minimum ?? 1);
  if (schema.pattern) {
    const accepts = new RegExp(schema.pattern);
    const known = ['a'.repeat(64), 'sample-id', 'profile-main', '6941a0b1-1111-4222-8333-444455557777', '2026-01-01T00:00:00.000Z'];
    return known.find((text) => accepts.test(text)) ?? 'sample';
  }
  return 'notes/x.md';
}
// A deadline is long, so that no answer depends on how fast this machine is.
const sampleObject = (schema, names) => Object.fromEntries(names.map((name) =>
  [name, name === 'timeoutMs' ? 60_000 : sample(schema.properties[name])]));

// What to call a tool with: nothing, every argument it accepts and, when each is
// wanted, one it does not know, and each argument with a wrong type and alone.
function inputsFor({ inputSchema }, each) {
  const names = Object.keys(inputSchema.properties ?? {});
  const required = sampleObject(inputSchema, inputSchema.required ?? []);
  return [
    undefined, required, sampleObject(inputSchema, names),
    ...(each ? [{ extra: 1 }, ...names.flatMap((name) => [{ [name]: { wrong: true } }, { ...required, ...sampleObject(inputSchema, [name]) }])] : [])
  ];
}

// Both servers make up run IDs and tab keys.
const withoutIds = (value) => JSON.parse(JSON.stringify(value)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g, 'some-id'));

it('no profile is told to use a tool it lacks when the server ends', () => {
  for (const profile of PROFILES) {
    const tools = new Set(resolveMcpToolProfile({ argv: ['--tool-profile', profile], env: {} }).tools);
    for (const runId of [undefined, 'r1']) {
      const text = lastWords(tools, runId);
      for (const name of text.match(/agentify_\w+/g) ?? []) assert.ok(tools.has(name), `${profile}: ${text}`);
      // A tool that starts a run must never be called again without a look.
      const starts = ['agentify_query', 'agentify_research', 'agentify_image_gen', 'agentify_retry_run'].some((name) => tools.has(name));
      if (starts) assert.match(text, /goes on|check before you repeat it/, profile);
    }
  }
  assert.ok([...MCP_TOOLS.keys()].length > 50);
});

describe('the shared server with the shipped tools', { concurrency: 3, skip: process.platform === 'win32' }, () => {
  it('the shared server lists what mcp-server.mjs lists, for every profile and for mixed ones', async (t) => {
    const checkout = checkoutFor(t);
    await Promise.all(PROFILES.map(async (profile) => {
      const client = await shared(t, checkout, { args: ['--tool-profile', profile] });
      assert.deepEqual(await listTools(client), recordedList(profile), profile);
      assert.deepEqual(client.getServerVersion(), { name: 'agentify-desktop', version: '0.1.0' });
    }));
    assert.equal(checkout.text('server.log').match(/listening$/gm).length, 1);
  });

  it('two callers at once get what mcp-server.mjs answers each of them, for every profile', { timeout: 600_000 }, async (t) => {
    const checkout = checkoutFor(t);
    const compared = { calls: 0, refused: 0, requests: 0, inFolder: 0 };
    const accepting = async ({ body }) => ({ body: { ok: true, runId: body?.runId, key: body?.key, result: { text: 'an answer' } } });
    const refusing = async () => ({ status: 409, body: { error: 'tab_busy', message: 'The tab is busy.' } });

    // What the client gets for its calls, and what they sent to its app. Calls to
    // different tools run at the same time, so the requests have no fixed order.
    const record = async (client, app, tools, each) => {
      app.requests.length = 0;
      const replies = await Promise.all([...tools, { name: 'agentify_unknown', inputSchema: {} }].map(async (tool) => {
        const got = [];
        for (const input of inputsFor(tool, each)) got.push([tool.name, input, await callTool(client, tool.name, input)]);
        return got;
      }));
      const requests = app.requests.map(({ path: route, authorization, body }) => JSON.stringify(withoutIds({ route, authorization, body })));
      return { replies: withoutIds(replies.flat()), requests: requests.sort() };
    };

    const compare = async (profile, { each = false, reply = accepting } = {}) => {
      const tools = recordedList(profile);
      const kind = `${profile}${each ? ', each argument' : ''}${reply === refusing ? ', refused' : ''}`;
      // The callers differ in every way a caller can: folder, app, token, options.
      const callers = await Promise.all(['a', 'b'].map(async (letter) => {
        const name = `${letter}-${kind.replace(/\W+/g, '-')}`;
        const cwd = path.join(checkout.top, `folder-${name}`);
        fs.mkdirSync(cwd);
        const app = await startApp(t, checkout, name, reply);
        const options = {
          cwd,
          env: { ...app.env, ...(letter === 'b' ? { AGENTIFY_MCP_TOOL_PROFILE: profile } : {}) },
          args: letter === 'a' ? ['--tool-profile', profile] : ['--show-tabs']
        };
        const [stdio, connected] = await Promise.all([overStdio(t, checkout, options), shared(t, checkout, options)]);
        return { name, cwd, app, stdio, connected };
      }));
      const expected = await Promise.all(callers.map((caller) => record(caller.stdio, caller.app, tools, each)));
      const actual = await Promise.all(callers.map((caller) => record(caller.connected, caller.app, tools, each)));
      for (const [i, { name, cwd, stdio, connected }] of callers.entries()) {
        for (const part of ['replies', 'requests']) {
          assert.equal(actual[i][part].length, expected[i][part].length, `${name}: ${part}`);
          for (const [k, one] of actual[i][part].entries()) assert.deepEqual(one, expected[i][part][k], name);
        }
        const sent = actual[i].requests;
        assert.ok(sent.every((request) => JSON.parse(request).authorization === `Bearer token-of-${name}`), name);
        assert.ok(!sent.join('\n').includes(callers[1 - i].cwd), `${name} got the other's folder`);
        compared.calls += actual[i].replies.length;
        compared.refused += actual[i].replies.filter(([, , result]) => result.isError).length;
        compared.requests += sent.length;
        compared.inFolder += sent.join('\n').split(path.join(cwd, 'notes/x.md')).length - 1;
        await Promise.all([stdio.close(), connected.close()]);
      }
    };
    // The profile with every tool is tried also with each argument, and with an app
    // that refuses. Four at a time, because each starts four processes.
    const comparisons = [...PROFILES.map((profile) => [profile]), ['full', { each: true }], ['full', { reply: refusing }]];
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next; (next = comparisons.pop());) await compare(...next);
    }));
    t.diagnostic(JSON.stringify(compared));
    // So that the comparison cannot pass by comparing nothing.
    assert.ok(compared.calls > 2_000 && compared.requests > 1_000 && compared.inFolder > 50, JSON.stringify(compared));
    assert.ok(compared.refused > 500 && compared.refused < compared.calls - 500, JSON.stringify(compared));

    // Names, durations and codes only: a line of this log can be shown to any client.
    const log = checkout.text('server.log');
    const line = /^\d{4}-\d\d-\d\dT[\d:.]+Z (starting|listening|agentify_\w+ \d+ ms( [\w.-]{1,60})?)$/;
    assert.deepEqual(log.split('\n').filter((text) => text && !line.test(text)), []);
    assert.match(log, / agentify_query \d+ ms -32602$/m);
    assert.equal(log.match(/listening$/gm).length, 1);
  });

  it('two callers send the same relative path at once, and each keeps its own folder', async (t) => {
    const checkout = checkoutFor(t);
    const both = Promise.withResolvers();
    const seen = [];
    const reply = async (request) => {
      seen.push(request);
      if (seen.length === 2) both.resolve();
      await both.promise;    // neither is answered before both have arrived
      return { body: { ok: true, result: { text: '' } } };
    };
    await Promise.all(['a', 'b'].map(async (name) => {
      const cwd = path.join(checkout.top, `folder-${name}`);
      fs.mkdirSync(cwd);
      const app = await startApp(t, checkout, name, reply);
      const client = await shared(t, checkout, { cwd, env: app.env });
      const args = { prompt: 'Hello', contextPaths: ['./x.md'], attachments: ['notes/x.png'] };
      assert.equal((await callTool(client, 'agentify_query', args)).isError, undefined);
      const [{ body }] = app.requests;
      assert.deepEqual([body.contextPaths, body.attachments], [[path.join(cwd, 'x.md')], [path.join(cwd, 'notes/x.png')]]);
    }));
  });

  it('a call that is cancelled, or whose client leaves, closes its own request and no other', async (t) => {
    const checkout = checkoutFor(t);
    const app = await startApp(t, checkout, 'a', () => new Promise(() => {}));
    const open = async (client, name, args) => {
      const before = app.requests.length;
      const cancel = new AbortController();
      const call = callTool(client, name, args, { signal: cancel.signal });
      call.catch(() => {});
      t.after(() => cancel.abort());    // the client of SDK 1.32.3 keeps a timer for a call until it ends
      await until('the request', () => app.requests.length > before);
      return { cancel, request: app.requests.at(-1) };
    };
    const [patient, caller] = await Promise.all([shared(t, checkout, { env: app.env }), shared(t, checkout, { env: app.env })]);
    const other = await open(patient, 'agentify_wait_run', { runId: 'other' });
    const cancelled = await open(caller, 'agentify_query', { prompt: 'Hello' });
    cancelled.cancel.abort();
    await until('the cancelled request to close', () => cancelled.request.dropped);
    const left = await open(caller, 'agentify_wait_run', { runId: 'mine' });
    await caller.close();
    await until('the request of the client that left to close', () => left.request.dropped);
    assert.equal(other.request.dropped, false);
  });

  it('a call that the server\'s end interrupts names its run, and reaches the app once', async (t) => {
    const checkout = checkoutFor(t);
    const app = await startApp(t, checkout, 'a', () => new Promise(() => {}));
    const clients = Object.fromEntries(await Promise.all(['core', 'media', 'operations'].map(async (profile) =>
      [profile, await shared(t, checkout, { env: app.env, args: ['--tool-profile', profile] })])));
    const calls = [
      ['core', 'agentify_query', { prompt: 'Hello' }, (id) => `Its run goes on: runId=${id}. Call agentify_wait_run with this runId.`],
      ['core', 'agentify_image_gen', { prompt: 'A red bicycle' }, (id) => `Its run goes on: runId=${id}. Call agentify_wait_run with this runId.`],
      ['core', 'agentify_wait_run', { runId: 'r1' }, () => 'Its run goes on: runId=r1. Call agentify_wait_run with this runId.'],
      ['core', 'agentify_research', { prompt: 'Hello' }, () => 'A run it started goes on: find it with agentify_list_runs. Repeat a wait.'],
      ['media', 'agentify_image_gen', { prompt: 'A red bicycle' }, () => 'It may have taken effect: check before you repeat it.'],
      ['operations', 'agentify_retry_run', { runId: 'r2' }, () => 'A run it started goes on: find it with agentify_list_runs. Repeat a wait.']
    ];
    for (const signal of ['SIGKILL', 'SIGTERM']) {
      const open = [];
      for (const [profile, name, args, next] of calls) {
        const before = app.requests.length;
        const answer = callTool(clients[profile], name, args);
        await until('the request', () => app.requests.length > before);
        open.push({ name, answer, next: next(app.requests.at(-1).body.runId) });
      }
      const requests = app.requests.length;
      await checkout.kill(signal);
      for (const { name, answer, next } of open) {
        assert.deepEqual(await answer, {
          isError: true, content: [{ type: 'text', text: `The shared Agentify MCP server stopped during this call. ${next}` }]
        }, `${name}, ${signal}`);
      }
      // The next server is up, and has sent the app nothing on its own.
      await listTools(clients.core);
      assert.equal(app.requests.length, requests);
    }
  });

  it('a stopping server sends the app nothing more for the calls it ends', async (t) => {
    const checkout = checkoutFor(t);
    const release = Promise.withResolvers();
    const app = await startApp(t, checkout, 'a', async () => {
      await release.promise;
      return { body: { ok: true, tabId: 't1', result: { text: '' } } };
    });
    const client = await shared(t, checkout, { env: app.env });
    // Images are downloaded in a second request, after the first is answered.
    const answer = callTool(client, 'agentify_image_gen', { prompt: 'A red bicycle' });
    await until('the first request', () => app.requests.length === 1);
    // While its connector is paused, the server waits for it to read what is on its way.
    const connector = client.transport.pid;
    const server = checkout.server;
    await pause(connector);
    process.kill(server, 'SIGTERM');
    await until('the lock to say so', () => checkout.text('lock') === `stopping ${server}`);
    release.resolve();
    await until('the call to end', () => /agentify_image_gen \d+ ms AbortError$/m.test(checkout.text('server.log')));
    assert.ok(alive(server), 'the server did not wait, so this shows nothing');
    process.kill(connector, 'SIGCONT');
    assert.match((await answer).content[0].text, /stopped during this call/);
    assert.deepEqual(app.requests.map((request) => request.path), ['/query']);
  });

  it('a client that names no state folder reaches the app in its own home folder', async (t) => {
    const checkout = checkoutFor(t);
    await Promise.all(['a', 'b'].map(async (name) => {
      const app = await startApp(t, checkout, name, async () => ({ body: { ok: true, tabs: [] } }));
      const home = path.join(checkout.top, `home-${name}`);
      fs.mkdirSync(home);
      fs.renameSync(app.env.AGENTIFY_DESKTOP_STATE_DIR, path.join(home, '.agentify-desktop'));
      const env = { HOME: home, AGENTIFY_DESKTOP_TOKEN: app.env.AGENTIFY_DESKTOP_TOKEN };
      const client = await shared(t, checkout, { env });
      await callTool(client, 'agentify_tabs', {});
      assert.deepEqual(app.requests.map((request) => request.path), ['/tabs'], name);
    }));
    assert.equal(checkout.text('server.log').match(/listening$/gm).length, 1);
  });

  it('start options that no server accepts reach the client as the reason, and no other client', async (t) => {
    const checkout = checkoutFor(t);
    const [wrong, right] = await Promise.all([
      shared(t, checkout, { args: ['--tool-profile', 'nope'] }), shared(t, checkout, { args: ['--tool-profile', 'admin'] })
    ]);
    const [only, ...rest] = await listTools(wrong);
    assert.deepEqual([only.name, rest], ['agentify_status', []]);
    assert.match(only.description, /invalid_tool_profile:nope; valid=full,core/);
    assert.match((await callTool(wrong, 'agentify_status', {})).content[0].text, /invalid_tool_profile:nope/);
    assert.deepEqual(await listTools(right), recordedList('admin'));
  });

  it('the first call starts an app that is down, for its own caller, and the app outlives the server', async (t) => {
    const checkout = checkoutFor(t);
    // Stands in for Electron. It is the app of its state folder, and says how it was started.
    const electron = checkout.path('node_modules/.bin/electron');
    fs.mkdirSync(path.dirname(electron));
    // Its first line is that of the real one, and no client has node on its PATH.
    fs.writeFileSync(electron, `#!/usr/bin/env node
  const fs = require('node:fs');
  const path = require('node:path');
  const { env } = process;
  const folder = env.AGENTIFY_DESKTOP_STATE_DIR;
  const server = require('node:http').createServer((req, res) => {
    res.end(JSON.stringify({ ok: true, serverId: String(process.pid), tabs: [] }));
  }).listen(0, '127.0.0.1', () => {
    fs.mkdirSync(folder, { recursive: true });
    const started = { showTabs: env.AGENTIFY_DESKTOP_SHOW_TABS, token: env.AGENTIFY_DESKTOP_TOKEN, chrome: env.AGENTIFY_DESKTOP_CHROME_BIN, entry: process.argv[2] };
    fs.writeFileSync(path.join(folder, 'started.json'), JSON.stringify(started));
    fs.writeFileSync(path.join(folder, 'state.json'), JSON.stringify({ port: server.address().port, serverId: String(process.pid) }));
  });
  `, { mode: 0o755 });
    fs.writeFileSync(checkout.path('main.mjs'), '');
    const stateOf = (name) => path.join(checkout.top, `state-${name}`);
    const clientOf = (name, args, chrome) => shared(t, checkout, { args, env: {
      PATH: '/nowhere', AGENTIFY_MCP_NODE: process.execPath,
      AGENTIFY_DESKTOP_STATE_DIR: stateOf(name), AGENTIFY_DESKTOP_TOKEN: name, AGENTIFY_DESKTOP_CHROME_BIN: chrome
    } });
    const start = async (name, ...options) => {
      const client = await clientOf(name, ...options);
      assert.equal((await callTool(client, 'agentify_tabs', {})).isError, undefined, name);
      return { client, started: JSON.parse(fs.readFileSync(path.join(stateOf(name), 'started.json'), 'utf8')) };
    };
    // Electron's launcher would download a missing binary. The call fails instead.
    const early = await callTool(await clientOf('early', []), 'agentify_tabs', {});
    assert.match(early.content[0].text, /^missing_electron_binary/);
    assert.equal(fs.existsSync(stateOf('early')), false);
    fs.mkdirSync(checkout.path('node_modules/electron/dist'), { recursive: true });
    for (const file of ['path.txt', 'dist/electron']) fs.writeFileSync(checkout.path('node_modules/electron', file), 'electron');
    // The version that this commit names. Another major version is refused.
    const manifest = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    fs.writeFileSync(checkout.path('package.json'), manifest);
    fs.writeFileSync(checkout.path('node_modules/electron/dist/version'), JSON.parse(manifest).devDependencies.electron.replace(/^\D+/, ''));
    // The app runs in the server's folder. A path is meant from the caller's, and a
    // bare name is looked up on the PATH.
    const [a, b] = await Promise.all([start('a', ['--show-tabs'], './tools/chrome'), start('b', [], 'chrome')]);
    const entry = checkout.path('main.mjs');
    assert.deepEqual(a.started, { showTabs: 'true', token: 'a', chrome: path.join(checkout.top, 'tools/chrome'), entry });
    assert.deepEqual(b.started, { token: 'b', chrome: 'chrome', entry });
    // The app does not hold the lock of the server that started it, and stays.
    const appOf = (name) => JSON.parse(fs.readFileSync(path.join(stateOf(name), 'state.json'), 'utf8')).serverId;
    const first = appOf('a');
    await checkout.kill();
    assert.equal((await callTool(a.client, 'agentify_tabs', {})).isError, undefined);
    assert.equal(checkout.text('server.log').match(/listening$/gm).length, 2);
    assert.equal(appOf('a'), first);
  });
});
