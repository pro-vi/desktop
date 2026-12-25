import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import {
  createPrivateLibraryBlobStore,
  makeTranscriptSnapshot,
  makeTranscriptSnapshotV2
} from '../library-blob-store.mjs';
import { conversationUrlForLocation, locationFromConversationUrl } from '../provider-location.mjs';
import { writeState, writeToken } from '../state.mjs';
import { normalizeLiveCapture, normalizeLiveCaptureV2 } from '../transcript-contract.mjs';
import { queryTranscript, textMatchExcerpt, transcriptSearchPattern } from '../transcript-query.mjs';
import { createRunStore } from '../run-store.mjs';
import { createTranscriptReadService } from '../transcript-read.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const serverPath = path.join(repoDir, 'mcp-server.mjs');

async function startStubDesktop(t, handlers) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-mp-'));
  const token = 'test-token-mp';
  const received = [];
  const clients = new Set();
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/health') {
      await handlers['GET /health']?.({ req, res });
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, serverId: 'stub-mp' }));
      return;
    }
    if (url.pathname === '/status') {
      await handlers['GET /status']?.({ req, res });
      if (res.destroyed) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, serverId: 'stub-mp', tabs: [] }));
      return;
    }
    received.push({ method: req.method, path: url.pathname, body });
    const handler = handlers[`${req.method} ${url.pathname}`];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
      return;
    }
    const out = await handler({ body, req, res });
    res.writeHead(out.status || 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    try {
      for (const client of [...clients]) {
        clients.delete(client);
        await client.close().catch(() => {});
      }
    } finally {
      try {
        server.closeAllConnections?.();
        if (server.listening) await new Promise((resolve) => server.close(resolve));
      } finally {
        await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    }
  });
  const { port } = server.address();
  await writeToken(token, stateDir);
  await writeState({
    pid: process.pid,
    port,
    host: '127.0.0.1',
    serverId: 'stub-mp',
    startedAt: new Date().toISOString()
  }, stateDir);
  return { stateDir, port, token, received, clients };
}

async function connectMcp(t, { stateDir, profile, clients = null }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath, '--tool-profile', profile],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir },
    stderr: 'pipe'
  });
  const client = new Client({ name: 'agentify-mp-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  if (clients) clients.add(client);
  else t.after(async () => { await client.close().catch(() => {}); });
  return client;
}

test('MCP replies use a run ID as the sole destination, including in detached mode', async t => {
  const stub = await startStubDesktop(t, {
    'POST /query/compose': async ({ body }) => ({ body: { ok: true, async: true, runId: body.runId } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const reply = ({ replyToRunId = 'saved', ...extra }) => client.callTool({
    name: 'agentify_query', arguments: {
      prompt: { text: 'Follow up', replyToRunId }, fireAndForget: true, modeIntent: 'thinking', ...extra
    }
  });
  const sent = await reply({ attachments: ['receipt.pdf'] });
  assert.equal(sent.isError || false, false);
  const { body } = stub.received[0];
  assert.equal(body.prompt, 'Follow up');
  assert.equal(body.replyToRunId, 'saved');
  assert.equal(body.runId, sent.structuredContent.runId);
  assert.notEqual(body.runId, body.replyToRunId);
  assert.equal(body.key, undefined);
  assert.equal(body.chatUrl, undefined);
  assert.deepEqual(body.attachments, [path.resolve('receipt.pdf')]);
  for (const key of ['model', 'key', 'tabId', 'chatUrl', 'projectUrl', 'liveSourceId', 'replyToRun']) {
    assert.equal((await reply({ [key]: 'other' })).isError, true, key);
  }
  assert.equal((await reply({ replyToRunId: ' ' })).isError, true);
  for (const args of [
    { prompt: 'Follow up', replyToRunId: 'saved' },
    { prompt: { text: 'Follow up', replyToRun: 'saved' } },
    { prompt: { text: 'Follow up' } },
    { prompt: { text: 'Follow up', replyToRunId: 'saved' }, contextSelections: [] }
  ]) {
    assert.equal((await client.callTool({ name: 'agentify_query', arguments: args })).isError, true);
  }
  assert.equal(stub.received.length, 1);
});

test('a refused argument names the wrong field inside a union', async t => {
  const stub = await startStubDesktop(t, {});
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const [name, args, field] of [
    ['agentify_query', { prompt: { replyToRunId: 'saved' } }, 'prompt.text'],
    ['agentify_research', { prompt: {} }, 'Required at prompt.text and Required at prompt.contextSelections'],
    ['agentify_query', { prompt: { text: 'Read', contextSelections: [{ startLine: 3 }] } }, 'prompt.contextSelections.0.path'],
    ['agentify_get_run', { runId: 'saved', answerOnly: { search: 5 } }, 'answerOnly.search']
  ]) {
    const refused = await client.callTool({ name, arguments: args });
    assert.equal(refused.isError, true);
    assert.ok(refused.content[0].text.includes(field), refused.content[0].text);
  }
  assert.equal(stub.received.length, 0);
});

test('a stop with a misspelled field is refused before it reaches the app', async t => {
  const stub = await startStubDesktop(t, {
    'POST /query/stop': async () => ({ body: { ok: true, requested: false, runStatus: 'success' } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const stop = args => client.callTool({ name: 'agentify_stop_query', arguments: args });
  const refused = await stop({ run_id: 'ended' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /run_id/);
  assert.equal(stub.received.length, 0);
  assert.equal((await stop({ runId: 'ended' })).structuredContent.runStatus, 'success');
  assert.deepEqual(stub.received.at(-1).body, { runId: 'ended' });
});

test('an oversized call is refused without ending the server', async t => {
  const stub = await startStubDesktop(t, {});
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const call = args => client.callTool({ name: 'agentify_get_run', arguments: args });
  assert.equal((await call({ runId: 5, extra: 'x'.repeat(11 * 1024 * 1024) })).isError, true);
  assert.equal((await call({ runId: 5 })).isError, true);
});

test('MCP sends selected context only over routes that understand required selections', async t => {
  const ok = async () => ({ body: { ok: true, runId: 'record', result: { text: 'Done' } } });
  const stub = await startStubDesktop(t, {
    'POST /query': ok,
    'POST /research': ok,
    'POST /query/compose': async args => args.body.key === 'old'
      ? { status: 404, body: { error: 'not_found' } } : ok(),
    'POST /research/compose': ok
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const selections = [
    { path: 'a.md', section: 'Refinement' }, { path: 'a.md', startLine: 3, endLine: 4 },
    { path: 'b.txt', diff: 'staged' }
  ];
  const send = (name, { contextSelections = selections, ...extra } = {}) =>
    client.callTool({ name, arguments: { prompt: { text: 'Read', contextSelections }, ...extra } });
  for (const tool of ['agentify_query', 'agentify_research']) {
    const answer = await send(tool);
    assert.equal(answer.isError || false, false, tool);
    const got = stub.received.at(-1);
    assert.equal(got.path, '/' + tool.slice(9) + '/compose');
    assert.equal(got.body.prompt, 'Read');
    assert.deepEqual(got.body.contextSelections, selections.map(s => ({ ...s, path: path.resolve(s.path) })));
  }
  for (const invalid of [[], [{ path: 'a.md', startLine: 0 }], [{ path: 'a.md', section: 'Read', diff: 'head' }]]) {
    assert.equal((await send('agentify_query', { contextSelections: invalid })).isError, true);
  }
  const refused = await send('agentify_query', { key: 'old' });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /restart/i);
  assert.equal(stub.received.length, 3);
  assert.ok(stub.received.every(r => r.path.endsWith('/compose')));
  assert.doesNotMatch(refused.content[0].text, /lost its connection/);
  for (const tool of ['agentify_query', 'agentify_research']) {
    const flat = await client.callTool({ name: tool, arguments: { prompt: 'Read', contextSelections: selections } });
    assert.equal(flat.isError, true);
    const answer = await client.callTool({ name: tool, arguments: { prompt: 'Plain prompt' } });
    assert.equal(answer.isError || false, false);
    assert.equal(stub.received.at(-1).path, '/' + tool.slice(9));
  }
});

test('MCP reads one verified slice of an answer and rejects incompatible or mismatched replies', async t => {
  const stub = await startStubDesktop(t, {
    'POST /runs/get': async ({ body }) => {
      const id = body.runId;
      const run = { id, status: 'success', kind: 'query', promptDeliveryIncomplete: true, modeUnverified: true, sourcesIncomplete: true };
      const data = { ok: true, answerVerified: true, run, textStart: 20, outputText: 'Answer', outputChars: 26, outputTruncated: false };
      if (id === 'older') return { body: { ok: true, run: { ...run, detail: 'unrequested' } } };
      if (id === 'changed') return { status: 409, body: { error: 'run_answer_changed', message: 'unrequested' } };
      if (id === 'private') return { status: 500, body: { error: 'privacy_projection_forbidden', message: 'unrequested' } };
      if (id === 'wrong') run.id = 'different';
      if (id === 'offset') data.textStart = 19;
      if (id === 'incomplete') data.outputChars++;
      if (id === 'extra') run.responseDebug = { description: 'unrequested' };
      return { body: data };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const answer = (runId, extra) => client.callTool({ name: 'agentify_get_run', arguments: { runId, answerOnly: true, textStart: 20, maxOutputChars: 6, ...extra } });
  const r = await answer('target');
  assert.equal(stub.received[0].body.view, 'answer');
  assert.equal(stub.received[0].body.textStart, 20);
  assert.equal(r.structuredContent.outputText, 'Answer');
  assert.match(r.content[0].text, /20\.\.26\/26/);
  assert.match(r.content[0].text, /prompt_delivery_incomplete/);
  assert.match(r.content[0].text, /mode_unverified/);
  assert.match(r.content[0].text, /sources_incomplete/);
  assert.match(r.content[0].text, /\nAnswer$/);
  const withheld = await answer('private');
  assert.equal(withheld.isError, true);
  assert.equal(withheld.content[0].text, 'privacy_projection_forbidden');
  for (const id of ['older', 'wrong', 'offset', 'incomplete', 'extra', 'changed']) {
    const refused = await answer(id);
    assert.equal(refused.isError, true, id);
    assert.doesNotMatch(JSON.stringify(refused), /unrequested|different|Answer/);
  }
  assert.equal((await answer('target', { full: true })).isError, true);
  assert.equal((await answer('target', { answerOnly: false })).isError, true);
});

test('MCP answer search returns the same verified passage on get and wait, including warnings on a miss', async t => {
  const run = { id: 'result', kind: 'research', status: 'success', modeDowngraded: true };
  const hit = { text: 'Retry now. RETRY\nnow.', textStart: 0, matchStart: 11, matchEnd: 20, occurrence: 2 };
  const reply = { ok: true, run, answerVerified: true, outputChars: hit.text.length, flexibleWhitespace: true, answerMatch: hit };
  let data = reply;
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async () => ({ body: { ok: true, run: { ...run, completionReceipt: {
      version: 1, kind: 'research-report', responsePath: '/fixture/report.md',
      responseSha256: 'a'.repeat(64), capturedAt: 1
    } } } }),
    'POST /runs/get': async () => ({ body: data })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const answerOnly = { search: 'retry now', occurrence: 'last', flexibleWhitespace: true };
  const read = (args = {}, name = 'agentify_get_run') =>
    client.callTool({ name, arguments: { runId: run.id, answerOnly, ...args } });
  const result = await read();
  assert.deepEqual(result.structuredContent, reply);
  assert.match(result.content[0].text, /^verified=0\.\.21\/21 .*occurrence=2.*matchStart=11 matchEnd=20.*mode_downgraded\nRetry now\. RETRY\nnow\.$/);
  assert.deepEqual(await read({}, 'agentify_wait_run'), result);
  assert.deepEqual(stub.received.map(r => r.path), ['/runs/get', '/runs/wait', '/runs/get']);
  assert.equal(stub.received[1].body.view, 'progress');
  assert.equal(stub.received[1].body.includeOutputText, false);
  assert.equal(stub.received[1].body.search, undefined);
  assert.deepEqual(stub.received[0].body, { runId: run.id, compact: true, view: 'answer-match', ...answerOnly, maxOutputChars: 384 });
  assert.deepEqual(stub.received.at(-1).body, stub.received[0].body);
  data = { ...reply, answerMatch: null };
  const miss = await read();
  assert.deepEqual(miss.structuredContent, data);
  assert.match(miss.content[0].text, /answerMatch=null.*mode_downgraded/);
  assert.doesNotMatch(miss.content[0].text, /retry/i);
  for (const patch of [
    { answerVerified: false }, { run: { ...run, id: 'different' } }, { run: { ...run, kind: 'send' } },
    { run: { ...run, status: 'error' } }, { outputChars: 20 }, { flexibleWhitespace: undefined },
    { answerMatch: undefined, outputText: 'unrequested' }, { answerMatch: null, flexibleWhitespace: undefined },
    ...[{ occurrence: 1 }, { text: hit.text.replace('RETRY', 'FOUND') }, { matchStart: 0 }, { matchEnd: 21 },
      { nextMatchStart: 20 }, { logicalRequest: 'unrequested' }].map(change => ({ answerMatch: { ...hit, ...change } }))
  ]) {
    data = { ...reply, ...patch };
    const bad = await read();
    assert.equal(bad.isError, true, JSON.stringify(patch));
    assert.equal(bad.content[0].text, 'run_answer_response_invalid');
    assert.equal(bad.structuredContent, undefined);
  }
  data = { ...reply, run: { ...run, kind: 'query' } };
  assert.equal((await read({}, 'agentify_wait_run')).isError, true);
  data = { ...reply, answerMatch: { ...hit, occurrence: undefined } };
  const exact = { search: 'retry now', matchStart: 11, flexibleWhitespace: true };
  assert.equal((await read({ answerOnly: exact })).structuredContent.answerMatch.matchStart, 11);
  assert.equal((await read({ answerOnly: { ...exact, matchStart: 0 } })).isError, true);
});

test('MCP answer search rejects ambiguous selectors before connecting to a run', async t => {
  const stub = await startStubDesktop(t, {});
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const name of ['agentify_get_run', 'agentify_wait_run']) {
    for (const invalid of [
      { full: true }, { textStart: 0 }, { includeOutputText: false }, { maxOutputChars: 2 },
      { search: 'term', answerOnly: true }, { occurrence: 'last' },
      ...[{ search: ' ' }, { search: 'x'.repeat(385) }, { search: '\ud800' }, { occurrence: 0 },
        { matchStart: -1 }, { matchStart: 0, occurrence: 1 }, { last: true }, { flexibleWhitespace: 1 }]
        .map(o => ({ answerOnly: { search: 'term', ...o } }))
    ]) {
      const result = await client.callTool({ name, arguments: { runId: 'r', answerOnly: { search: 'term' }, ...invalid } });
      assert.equal(result.isError, true, name + ' ' + JSON.stringify(invalid));
    }
  }
  assert.deepEqual(stub.received, []);
});

test('answer search checks the reported occurrence against earlier visible matches on get and wait', async t => {
  const run = { id: 'result', kind: 'query', status: 'success' };
  let answerMatch;
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async () => ({ body: { ok: true, run: { ...run, completionReceipt: {
      version: 1, kind: 'assistant-response', responsePath: '/fixture/answer.md',
      responseSha256: 'a'.repeat(64), capturedAt: 1
    } } } }),
    'POST /runs/get': async () => ({ body: { ok: true, run, answerVerified: true, outputChars: 6, answerMatch } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const name of ['agentify_get_run', 'agentify_wait_run']) {
    const read = (search, occurrence, maxOutputChars) => client.callTool({
      name, arguments: { runId: run.id, answerOnly: { search, occurrence }, maxOutputChars }
    });
    answerMatch = { text: 'aba', textStart: 3, matchStart: 5, matchEnd: 6, occurrence: 2 };
    assert.deepEqual((await read('a', 'last', 5)).structuredContent.answerMatch, answerMatch);
    for (const n of [1, 6]) {
      answerMatch.occurrence = n;
      assert.equal((await read('a', 'last', 5)).isError, true);
    }
    answerMatch = { text: 'aaaa', textStart: 2, matchStart: 4, matchEnd: 6, occurrence: 3 };
    assert.deepEqual((await read('aa', 3, 6)).structuredContent.answerMatch, answerMatch);
    answerMatch.occurrence = 2;
    assert.equal((await read('aa', 2, 6)).isError, true);
  }
});

test('answer search rejects next offsets contradicted by a clipped character or separator', async t => {
  let data;
  const stub = await startStubDesktop(t, { 'POST /runs/get': async () => ({ body: data }) });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const check = async (source, search, maxOutputChars, next, invalid) => {
    const flexibleWhitespace = search.includes(' ');
    const pattern = transcriptSearchPattern(search, flexibleWhitespace);
    const hit = textMatchExcerpt(source, pattern, { matchStart: 0, occurrence: 1 }, maxOutputChars);
    assert.equal(hit.nextMatchStart, next);
    data = {
      ok: true, answerVerified: true, run: { id: 'saved', status: 'success', kind: 'query' },
      outputChars: source.length, answerMatch: hit, ...(flexibleWhitespace ? { flexibleWhitespace } : {})
    };
    const read = () => client.callTool({ name: 'agentify_get_run',
      arguments: { runId: 'saved', answerOnly: { search, flexibleWhitespace }, maxOutputChars } });
    assert.deepEqual((await read()).structuredContent.answerMatch, hit);
    for (const at of invalid) {
      assert.equal(textMatchExcerpt(source, pattern, { matchStart: at }, maxOutputChars), null);
      hit.nextMatchStart = at;
      assert.equal((await read()).isError, true, search + ' at ' + at);
    }
  };
  await check('aa🌱aa', 'aa', 3, 4, [1, 2, 3]);
  await check('🌱🌱', '🌱', 3, 2, [3]);
  await check('a🌱a🌱a', 'a🌱a', 5, 3, [4]);
  await check('a' + ' '.repeat(12) + 'a a', 'a a', 4, 13, [4, 6, 12]);
  await check('a' + ' '.repeat(12) + 'b a b', 'a b', 4, 15, [4, 6, 13]);
});

test('answer search rejects overlaps that cannot fit across either edge of an excerpt', async t => {
  let data;
  const stub = await startStubDesktop(t, { 'POST /runs/get': async () => ({ body: data }) });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const read = async (search, source, target, width, bad) => {
    const flexibleWhitespace = search.includes(' ');
    const pattern = transcriptSearchPattern(search, flexibleWhitespace);
    const hit = textMatchExcerpt(source, pattern, target, width);
    data = {
      ok: true, answerVerified: true, run: { id: 'saved', status: 'success', kind: 'query' },
      outputChars: source.length, answerMatch: hit, ...(flexibleWhitespace ? { flexibleWhitespace } : {})
    };
    const ask = () => client.callTool({ name: 'agentify_get_run', arguments: { runId: 'saved',
      answerOnly: { search, flexibleWhitespace, occurrence: target.occurrence === 1 ? 1 : 'last' }, maxOutputChars: width } });
    assert.deepEqual((await ask()).structuredContent.answerMatch, hit);
    for (const patch of bad) {
      data.answerMatch = { ...hit, ...patch };
      assert.equal((await ask()).isError, true, JSON.stringify(patch));
    }
  };
  await read('ab', 'xabab', { matchStart: 3, occurrence: 2 }, 6, [{ occurrence: 3 }]);
  await read('ab', 'ababab', { matchStart: 4, occurrence: 3 }, 2, [{ occurrence: 4 }]);
  await read('aba', 'ababa', { matchStart: 2, occurrence: 2 }, 5, [{ occurrence: 3 }]);
  await read('a b c', 'a' + ' '.repeat(12) + 'b c a b c', { matchStart: 0, occurrence: 1 }, 5,
    [{ nextMatchStart: 7 }, { nextMatchStart: 13 }]);
  await read('a b a', 'a' + ' '.repeat(12) + 'B a b a', { matchStart: 0, occurrence: 1 }, 5,
    [{ nextMatchStart: 7 }, { nextMatchStart: 14 }]);
  await read('a b ', 'a' + ' '.repeat(8) + 'b a b ', { matchStart: 0, occurrence: 1 }, 4, []);
  await read('a a ', 'a' + ' '.repeat(8) + 'a a a ', { matchStart: 0, occurrence: 1 }, 4,
    [{ nextMatchStart: 11 }]);
});

test('a clipped answer must point to the first subsequent match that fits the saved text', async t => {
  let data;
  const stub = await startStubDesktop(t, { 'POST /runs/get': async () => ({ body: data }) });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const rejected = [];
  for (const [search, source, next, wrong] of [
    ['a a a', 'a    a    a', undefined, 5],
    ['🌱 🌱 🌱', '🌱      🌱      🌱', undefined, 8],
    ['a a a', 'a' + ' '.repeat(9) + 'a a a a', 10, 12],
    [' a ', ' a  X a  ', 5, 4]
  ]) {
    const pattern = transcriptSearchPattern(search, true);
    const hit = textMatchExcerpt(source, pattern, { matchStart: 0, occurrence: 1 }, search.length);
    assert.equal(hit.matchTruncated, true);
    assert.equal(hit.nextMatchStart, next);
    data = {
      ok: true, answerVerified: true, run: { id: 'saved', status: 'success', kind: 'query' },
      outputChars: source.length, answerMatch: hit, flexibleWhitespace: true
    };
    const read = () => client.callTool({ name: 'agentify_get_run',
      arguments: { runId: 'saved', answerOnly: { search, flexibleWhitespace: true }, maxOutputChars: search.length } });
    assert.deepEqual((await read()).structuredContent.answerMatch, hit);
    hit.nextMatchStart = wrong;
    rejected.push(!!(await read()).isError);
  }
  assert.deepEqual(rejected, [true, true, true, true]);
});

test('answer search requires the exact run ID before get or wait', async t => {
  const stub = await startStubDesktop(t, {});
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const name of ['agentify_get_run', 'agentify_wait_run']) {
    const result = await client.callTool({ name, arguments: { runId: ' padded ', answerOnly: { search: 'a' } } });
    assert.equal(result.isError, true);
  }
  assert.deepEqual(stub.received, []);
});

test('one answer-only wait follows revisions and returns the same verified range as get', async t => {
  const receipt = {
    version: 1, kind: 'research-report', responsePath: '/fixture/report.md',
    responseSha256: 'a'.repeat(64), capturedAt: 1
  };
  const run = { id: 'report', kind: 'research' };
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body }) => ({
      body: { ok: true, run: {
        ...run, detail: 'unrequested', revision: body.afterRevision + 3,
        ...(body.afterRevision === 0 ? { status: 'running' } : { status: 'success', completionReceipt: receipt })
      } }
    }),
    'POST /runs/get': async () => ({ body: {
      ok: true, answerVerified: true,
      run: { ...run, status: 'success', promptDeliveryIncomplete: true, modeDowngraded: true, sourcesIncomplete: true },
      textStart: 7, outputText: '🦉', outputChars: 12, outputTruncated: true
    } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const args = { runId: run.id, answerOnly: true, textStart: 7, maxOutputChars: 2 };
  const result = await client.callTool({ name: 'agentify_wait_run', arguments: args });
  assert.equal(result.isError || false, false);
  assert.equal(result.structuredContent.answerVerified, true);
  assert.equal(result.structuredContent.outputText, '🦉');
  assert.equal(result.structuredContent.outputTruncated, true);
  assert.match(result.content[0].text, /^verified=7\.\.9\/12 .*prompt_delivery_incomplete.*mode_downgraded.*sources_incomplete\n🦉$/);
  assert.doesNotMatch(JSON.stringify(result), /unrequested|report\.md|completionReceipt/);
  assert.deepEqual(stub.received.map(r => r.path), ['/runs/wait', '/runs/wait', '/runs/get']);
  assert.deepEqual(stub.received.slice(0, 2).map(r => r.body.afterRevision), [0, 3]);
  assert.ok(stub.received.slice(0, 2).every(r => r.body.includeOutputText === false));
  assert.equal(stub.received.at(-1).body.view, 'answer');
  assert.deepEqual(result, await client.callTool({ name: 'agentify_get_run', arguments: args }));
});

test('answer-only waits reject invalid requests before waiting and never substitute unchecked text', async t => {
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body: { runId } }) => ({
      body: { ok: true, run: {
        id: runId === 'other' ? 'different' : runId, kind: 'query', status: 'success', detail: 'unchecked',
        completionReceipt: runId === 'missing' ? null : {
          version: 1, kind: 'assistant-response', responsePath: '/fixture/output.md',
          responseSha256: 'a'.repeat(64), capturedAt: 1
        }
      } }
    }),
    'POST /runs/get': async ({ body: { runId } }) => runId === 'changed'
      ? { status: 409, body: { error: 'run_answer_changed', message: 'unchecked' } }
      : { body: { ok: true, run: { id: runId, status: 'success', detail: 'unchecked' } } }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const wait = args => client.callTool({
    name: 'agentify_wait_run', arguments: { runId: 'report', answerOnly: true, ...args }
  });
  for (const args of [
    { answerOnly: false, textStart: 0 }, { includeOutputText: false }, { textStart: -1 },
    { maxOutputChars: 1 }, { maxOutputChars: 1_000_001 }, { maxOutputChars: 4.5 }, { full: true }
  ]) {
    assert.equal((await wait(args)).isError, true);
  }
  assert.equal(stub.received.length, 0);
  for (const runId of ['missing', 'other', 'changed', 'older']) {
    const r = await wait({ runId });
    assert.equal(r.isError, true, runId);
    assert.doesNotMatch(JSON.stringify(r), /unchecked|different|output\.md/);
    if (runId === 'changed') assert.equal(r.content[0].text, 'run_answer_changed');
  }
  assert.deepEqual(stub.received.filter(r => r.path === '/runs/get').map(r => r.body.runId), ['changed', 'older']);
});

test('answer-only waits retain failure evidence and never fetch an answer after a failed run', async t => {
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body: { runId } }) => ({ body: { ok: true, run: {
      id: runId, kind: 'query', status: runId, revision: 7,
      failure: { step: 'wait', code: 'query_aborted', submission: 'submitted' }
    } } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const status of ['error', 'stopped', 'interrupted', 'unverified']) {
    const result = await client.callTool({ name: 'agentify_wait_run', arguments: { runId: status, answerOnly: true } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.run?.status, status);
    assert.equal(result.structuredContent.answerVerified, undefined);
    if (status !== 'unverified') assert.match(result.content[0].text, /failure=wait\/query_aborted submission=submitted/);
  }
  assert.equal(stub.received.length, 4);
  assert.ok(stub.received.every(r => r.path === '/runs/wait' && r.body.includeOutputText === false));
});

test('compact waits never expose an unverified preview or a failed replay from an older desktop', async t => {
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body: { runId } }) => ({ body: {
      ok: true, outputText: 'unverified body', run: {
        id: runId, kind: 'query', status: runId, revision: 3, detail: 'unverified preview',
        promptPreview: 'private question', outputManifest: { responsePath: '/private/output.md' },
        ...(runId === 'error' ? { failure: { step: 'send', code: 'send_not_triggered', submission: 'unknown' } } : {})
      }
    } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const runId of ['unverified', 'error']) {
    await t.test(runId, async () => {
      const r = await client.callTool({ name: 'agentify_wait_run', arguments: { runId, answerOnly: true } });
      assert.equal(r.isError, true);
      assert.equal(r.structuredContent.run.status, runId);
      assert.doesNotMatch(JSON.stringify(r), /private|unverified (preview|body)|outputManifest|promptPreview/);
      if (runId === 'error') {
        assert.equal(r.structuredContent.run.failure.submission, 'unknown');
        assert.match(r.content[0].text, /submission=unknown/);
      }
    });
  }
});

test('an older desktop cannot add a page preview to an ordinary wait or its deadline snapshot', async t => {
  const makeResult = body => ({
    ok: true, run: {
      id: body.runId, kind: 'research', status: 'success', phase: 'completed', revision: 2,
      detail: 'Unrelated page capture',
      completionReceipt: {
        version: 1, kind: 'research-report', responsePath: '/fixture/report.md',
        responseSha256: 'b'.repeat(64), capturedAt: 1
      }
    },
    ...(body.includeOutputText ? { outputText: 'AB', outputTruncated: true, maxOutputChars: 2 } : {})
  });
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body }) => {
      if (body.runId === 'timeout') await new Promise(resolve => setTimeout(resolve, 1_000));
      return { body: makeResult(body) };
    },
    'POST /runs/get': async ({ body }) => ({ body: makeResult(body) })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const args of [
    { runId: 'short', maxOutputChars: 2 }, { runId: 'status', includeOutputText: false },
    { runId: 'timeout', timeoutMs: 100 }
  ]) {
    await t.test(args.runId, async () => {
      const r = await client.callTool({ name: 'agentify_wait_run', arguments: args });
      assert.equal(r.structuredContent.run.status, 'success');
      assert.equal(!!r.isError, args.runId === 'timeout');
      assert.equal(!!r.structuredContent.waitTimedOut, args.runId === 'timeout');
      assert.equal(r.structuredContent.outputText, args.runId === 'short' ? 'AB' : undefined);
      assert.doesNotMatch(JSON.stringify(r), /Unrelated page capture/);
    });
  }
});

test('the standalone waiter distinguishes malformed progress from an unsupported run', async t => {
  const desktop = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body: { runId } }) => {
      if (runId === 'send') return { status: 409, body: { error: 'run_wait_unsupported' } };
      return { body: { ok: true, run: {
        id: runId === 'wrong' ? 'another' : runId, kind: 'query', status: 'running'
      } } };
    }
  });
  const invoke = promisify(execFile);
  for (const [id, code, reason] of [
    ['send', 64, 'run_wait_unsupported'],
    ['wrong', 2, 'invalid_run_wait_response'],
    ['missing-revision', 2, 'invalid_run_wait_response']
  ]) {
    await t.test(id, async () => {
      await assert.rejects(invoke(process.execPath, [path.join(repoDir, 'wait-run.mjs'), id], {
        env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: desktop.stateDir }, timeout: 5_000
      }), { code, stdout: '', stderr: reason + '\n' });
      assert.equal(desktop.received.filter(r => r.body.runId === id).length, 1);
    });
  }
});

test('compact waits reject unusable revisions and keep private errors out of the result', async t => {
  const seen = new Set();
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body: { runId } }) => {
      if (seen.has(runId)) return { status: 500, body: { error: 'unexpected_repeat' } };
      seen.add(runId);
      if (runId === 'conflict') return {
        status: 409, body: { error: 'run_status_unconfirmed', message: 'unrequested diagnostics' }
      };
      const run = { id: runId, kind: 'query', status: 'running' };
      if (runId === 'zero') run.revision = 0;
      if (runId === 'nested') Object.assign(run, {
        status: 'error', revision: { reason: 'unrequested details' },
        failure: { code: { value: 'unrequested cause' }, step: 'send', submission: 'submitted' }
      });
      if (runId === 'status') run.status = 'unrequested status';
      return { body: { ok: true, run } };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  for (const runId of ['missing', 'zero', 'nested', 'status', 'conflict']) {
    await t.test(runId, async () => {
      const result = await client.callTool({ name: 'agentify_wait_run', arguments: { runId, answerOnly: true } });
      assert.equal(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /unrequested/);
      assert.equal(result.content[0].text, runId === 'conflict' ? 'run_status_unconfirmed' : 'invalid_run_wait_response');
      assert.equal(stub.received.filter(x => x.body.runId === runId).length, 1);
    });
  }
});

test('a tool answers while the default tab hangs', { timeout: 90_000 }, async t => {
  // The app answers /status by running a script in the default tab.
  const stub = await startStubDesktop(t, {
    'GET /status': () => new Promise(() => {}),
    'POST /runs/get': async ({ body }) => ({ body: { ok: true, run: { id: body.runId, kind: 'query', status: 'success' } } })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const result = await client.callTool({ name: 'agentify_get_run', arguments: { runId: 'saved' } });
  assert.equal(result.isError || false, false);
  assert.equal(result.structuredContent.run.id, 'saved');
});

test('an answer-only deadline also cancels the connection check', { timeout: 90_000 }, async t => {
  const closed = Promise.withResolvers();
  const handlers = {};
  const stub = await startStubDesktop(t, handlers);
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  // Answer one call first, so that starting up cannot consume the deadline
  // before the stalled request exists.
  const ready = await client.callTool({ name: 'agentify_status', arguments: { detail: true } });
  assert.equal(ready.structuredContent?.ok, true);
  let entered = false;
  handlers['GET /health'] = ({ res }) => new Promise(resolve => {
    entered = true;
    // Longer than each deadline below, and shorter than the 30 s a call has to find
    // the app, which would end the check as well.
    const timer = setTimeout(resolve, 20_000);
    res.on('close', () => { clearTimeout(timer); closed.resolve(!res.writableEnded); resolve(); });
  });
  // The deadline is meant to pass during the check. A machine too slow to have
  // begun the check by then is given longer.
  let result;
  for (const timeoutMs of [500, 5_000, 15_000]) {
    result = await client.callTool({
      name: 'agentify_wait_run', arguments: { runId: 'connecting', answerOnly: true, timeoutMs }
    });
    if (entered) break;
  }
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.waitTimedOut, true);
  assert.equal(entered, true);
  assert.equal(await closed.promise, true);
  assert.deepEqual(stub.received, []);
});

test('an answer-only deadline and cancellation cover the final read without touching the run', { timeout: 90_000 }, async t => {
  const reads = new Map(['timeout', 'cancel'].map(id => [id, {
    entered: Promise.withResolvers(), closed: Promise.withResolvers()
  }]));
  const stub = await startStubDesktop(t, {
    'POST /runs/wait': async ({ body }) => ({ body: { ok: true, run: {
      id: body.runId, kind: 'query', status: 'success', detail: 'private preview',
      completionReceipt: {
        version: 1, kind: 'assistant-response', responsePath: '/fixture/reply.md',
        responseSha256: 'a'.repeat(64), capturedAt: 1
      }
    } } }),
    'POST /runs/get': async ({ body, res }) => {
      const read = reads.get(body.runId);
      read.entered.resolve();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 30_000);
        res.on('close', () => { clearTimeout(timer); read.closed.resolve(!res.writableEnded); resolve(); });
      });
      return { body: { ok: true, run: { detail: 'private preview' } } };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const sent = () => stub.received.map(r => r.path);
  // One deadline covers the wait and then the read, and is meant to pass during
  // the read. A machine too slow to get that far is given longer.
  let deadline;
  let tries = 0;
  for (const timeoutMs of [1_000, 5_000, 25_000]) {
    tries += 1;
    const startedAt = performance.now();
    deadline = await client.callTool({
      name: 'agentify_wait_run', arguments: { runId: 'timeout', answerOnly: true, timeoutMs }
    });
    assert.ok(performance.now() - startedAt > 0.9 * timeoutMs, 'the deadline passed early');
    if (sent().includes('/runs/get')) break;
  }
  assert.equal(deadline.isError, true);
  assert.equal(deadline.structuredContent?.waitTimedOut, true);
  assert.doesNotMatch(JSON.stringify(deadline), /private preview|reply\.md/);
  assert.deepEqual(sent().filter(path => path !== '/runs/wait'), ['/runs/get']);
  assert.equal(sent().at(-1), '/runs/get');
  assert.ok(sent().length <= tries + 1, 'at most one wait for each try');
  assert.equal(await reads.get('timeout').closed.promise, true);

  const beforeCancel = sent().length;
  const cancel = new AbortController();
  const waiting = client.callTool({
    name: 'agentify_wait_run', arguments: { runId: 'cancel', answerOnly: true }
  }, undefined, { signal: cancel.signal });
  await reads.get('cancel').entered.promise;
  cancel.abort();
  await assert.rejects(waiting);
  assert.equal(await reads.get('cancel').closed.promise, true);
  assert.deepEqual(sent().slice(beforeCancel), ['/runs/wait', '/runs/get']);
});

test('MCP flexible whitespace refuses a cursor issued for literal spacing or an impossible turn length', async t => {
  const query = { search: 'one two', previewChars: 16, limit: 1 };
  const page = flexibleWhitespace => queryTranscript({
    identity: 'chatgpt/profile-main/owned', snapshotHash: 'c'.repeat(64),
    turns: [{ turnId: 'provider:first', role: 'assistant', text: 'one two' + '-'.repeat(24) + 'one two' }],
    query: { ...query, flexibleWhitespace }
  });
  const valid = page(true);
  const badSize = structuredClone(valid);
  badSize.turns[0].fullTextChars = 10_000_000;
  const pages = [valid, { ...valid, nextCursor: page(false).nextCursor }, badSize];
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async () => ({ body: pages.shift() })
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const result = [];
  for (let i = 0; i < 3; i++) {
    const r = await client.callTool({
      name: 'agentify_query_transcript',
      arguments: { ...query, flexibleWhitespace: true, chatUrl: 'https://chatgpt.com/c/owned' }
    });
    result.push(r.isError ? r.content[0].text : 'ok');
  }
  assert.deepEqual(result, ['ok', 'transcript_mcp_response_invalid', 'transcript_mcp_response_invalid']);
  assert.equal(pages.length, 0);
});

test('MCP flexible whitespace verifies original ranges and refuses unsupported or misleading searches', async t => {
  let alter;
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async ({ body }) => {
      const run = {
        id: 'selected', status: 'success', vendorId: 'chatgpt', kind: 'query', key: 'test',
        updatedAt: 100, conversationUrl: null,
        answerMatch: { textStart: 4, matchStart: 6, matchEnd: 19, outputChars: 800, text: 'A Wharf.\r\n  bay' }
      };
      const page = { ok: true, total: 1, activeCount: 0, runs: [run], nextCursor: null,
        flexibleWhitespace: body.flexibleWhitespace, answerCoverage: { verified: 10, unavailable: 2 } };
      alter(page, run.answerMatch);
      return { body: page };
    },
    'POST /transcripts/query': async ({ body }) => {
      const hit = {
        conversation: { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'owned' },
        snapshot: { kind: 'snapshot', algorithm: 'sha256', hash: 'a'.repeat(64), contentHash: 'b'.repeat(64), byteLength: 900 },
        turnId: 'provider:one', role: 'assistant', textStart: 4, matchStart: 6, matchEnd: 19,
        fullTextChars: 800, text: 'A Wharf.\r\n  bay'
      };
      const page = {
        ...(body.scope ? { scope: 'saved', provider: 'chatgpt', profileScopeId: 'profile-main',
          coverage: { checked: 1, missing: 0, unavailable: 0 }, total: 1 }
          : { coverage: 'complete', hasEarlier: false, hasLater: false }),
        flexibleWhitespace: body.flexibleWhitespace, nextCursor: null, truncatedByBytes: false, turns: [hit]
      };
      alter(page, hit);
      return { body: page };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const search = 'wharf. BAY';
  const call = (name, args) => client.callTool({ name, arguments: { ...args, flexibleWhitespace: true } });
  for (const [name, args, width] of [
    ['agentify_list_runs', { answerSearch: search }, 384],
    ['agentify_query_transcript', { search, chatUrl: 'https://chatgpt.com/c/owned', previewChars: 16 }, 16],
    ['agentify_query_transcript', { search, scope: 'saved', previewChars: 16 }, 16]
  ]) {
    alter = () => {};
    const ok = await call(name, args);
    assert.equal(ok.structuredContent?.flexibleWhitespace, true);
    assert.match(ok.content[0].text, /flexibleWhitespace=true/);
    assert.match(ok.content[0].text, /matchStart=6 matchEnd=19/);
    const empty = page => {
      if (page.total !== undefined) page.total = 0;
      (page.runs ?? page.turns).length = 0;
    };
    alter = empty;
    assert.equal((await call(name, args)).structuredContent?.flexibleWhitespace, true);
    const wide = (_, hit) => Object.assign(hit, {
      textStart: 6, text: 'Wharf.'.padEnd(width), matchEnd: 500, matchTruncated: true
    });
    alter = wide;
    assert.match((await call(name, args)).content[0].text, /matchEnd=500 matchTruncated=true/);
    const pair = { ...args, [args.search ? 'search' : 'answerSearch']: 'a 🌕' };
    const clipped = (_, hit) => Object.assign(hit, {
      textStart: 0, matchStart: 0, text: 'a'.padEnd(width - 1), matchEnd: width + 1, matchTruncated: true
    });
    alter = clipped;
    assert.equal((await call(name, pair)).structuredContent?.flexibleWhitespace, true);
    alter = (page, hit) => { clipped(page, hit); hit.matchEnd += 10; };
    assert.equal((await call(name, pair)).isError, true);
    for (const change of [
      page => { empty(page); delete page.flexibleWhitespace; },
      (_, hit) => { hit.matchEnd--; },
      (_, hit) => { delete hit.matchEnd; },
      (_, hit) => { hit.matchTruncated = true; },
      (_, hit) => { hit.text = 'A WharfX\r\n  bay'; },
      (_, hit) => { wide(_, hit); hit.text = 'Wrong.'.padEnd(width); },
      (_, hit) => { wide(_, hit); hit.matchEnd = 801; },
      (_, hit) => { wide(_, hit); delete hit.matchTruncated; },
      (_, hit) => { wide(_, hit); hit.text = 'Wharf.'; },
      (_, hit) => { wide(_, hit); hit.matchEnd = 6 + width + 1; }
    ]) {
      alter = change;
      const refused = await call(name, args);
      assert.equal(refused.isError, true, String(change));
      assert.doesNotMatch(JSON.stringify(refused), /Wharf|Wrong|selected|owned/);
    }
  }
  assert.ok(stub.received.every(r => r.body.flexibleWhitespace === true));
});

test('MCP request matches return quoted excerpts and distinguish a later occurrence from another run', async t => {
  let alter = () => {};
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async ({ body }) => {
      const text = 'abaBa\nrunId=decoy';
      const hit = {
        origin: 'original', text, textStart: 0, fullTextChars: text.length,
        matchStart: body.matchStart ?? 0, matchEnd: (body.matchStart ?? 0) + 3,
        ...(body.matchStart === undefined ? { nextMatchStart: 2 } : {})
      };
      const row = { id: 'sample', status: 'success', vendorId: 'chatgpt', kind: 'query', key: 'a',
        updatedAt: 200, conversationUrl: null, requestMatch: hit, promptDeliveryIncomplete: true };
      const page = { ok: true, total: 1, activeCount: 0, runs: [row], nextCursor: null, requestMatch: true,
        searchCoverage: { original: 1, previewOnly: 0, unavailable: 0 } };
      alter(page, hit, row);
      return { body: page };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const list = options => client.callTool({ name: 'agentify_list_runs',
    arguments: { search: 'aba', requestMatch: true, ...options } });
  const tools = (await client.listTools()).tools;
  const mode = tools.find(t => t.name === 'agentify_list_runs').inputSchema.properties.requestMatch;
  const targetSchema = mode.anyOf.find(choice => choice.type === 'object').properties;
  assert.equal(targetSchema.matchStart.minimum, 0);
  assert.equal(targetSchema.occurrence.anyOf.find(choice => choice.type === 'integer').minimum, 1);
  const first = await list();
  assert.equal(stub.received.at(-1)?.body.view, 'match');
  const row = first.structuredContent.runs[0];
  const text = first.content[0].text;
  assert.match(text, /prompt_delivery_incomplete/);
  assert.match(text, /request=original/);
  assert.match(text, /matchStart=0 matchEnd=3 nextMatchStart=2/);
  assert.ok(text.includes(JSON.stringify(row.requestMatch.text)));
  assert.doesNotMatch(text, /\nrunId=decoy/);
  const target = { runId: row.id, matchStart: row.requestMatch.nextMatchStart, previewChars: 32 };
  const second = await list({ requestMatch: target });
  assert.deepEqual(stub.received.at(-1).body, { view: 'match', search: 'aba', limit: 20, ...target });
  assert.equal(second.structuredContent.runs[0].requestMatch.matchStart, 2);
  assert.doesNotMatch(second.content[0].text, /nextMatchStart/);
  alter = (page, hit) => { page.searchCoverage = { original: 0, previewOnly: 1, unavailable: 0 }; hit.origin = 'preview'; };
  assert.match((await list()).content[0].text, /request=preview/);
  const calls = stub.received.length;
  for (const invalid of [{ search: undefined }, { search: undefined, answerSearch: 'aba' }, { detail: true }, { includePreview: true },
    { requestMatch: {} }, { requestMatch: { ...target, text: 'invalid' } }, { requestMatch: target, cursor: 'opaque' },
    { requestMatch: { ...target, matchStart: -1 } }, { requestMatch: { ...target, runId: ' ' } }]) {
    assert.equal((await list(invalid)).isError, true);
  }
  assert.equal(stub.received.length, calls);
  const empty = page => { page.runs = []; page.total = 0; };
  alter = empty;
  assert.equal((await list()).structuredContent.total, 0);
  for (const change of [
    page => { empty(page); delete page.requestMatch; },
    (_, hit) => { hit.matchStart++; },
    (_, hit) => { hit.matchEnd--; },
    (_, hit) => { delete hit.matchEnd; },
    (_, hit) => { hit.text = 'other'; },
    (_, hit) => { hit.fullTextChars = 2; },
    (_, hit) => { hit.nextMatchStart = 0; },
    (_, hit) => { delete hit.nextMatchStart; },
    (_, hit) => { hit.nextMatchStart = 11; },
    (_, hit) => { hit.origin = 'preview'; },
    (_, hit) => { hit.path = '/private'; },
    (_, hit, r) => { delete r.requestMatch; },
    (_, hit, r) => { r.logicalRequest = { prompt: 'private' }; }
  ]) {
    alter = change;
    const invalid = await list();
    assert.equal(invalid.isError, true, String(change));
    assert.doesNotMatch(JSON.stringify(invalid), /decoy|sample|private/);
  }
  alter = (_, hit, r) => { r.id = 'wrong-run'; };
  assert.equal((await list({ requestMatch: target })).isError, true);
  alter = () => {};
  assert.equal((await list({ requestMatch: false })).isError, true);
});

test('MCP request matches reject a next offset inside a clipped whitespace run', async t => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prompt = ' a' + 'x'.repeat(350) + ' '.repeat(80) + 'a';
  await store.create({ id: 'one', status: 'running', logicalRequest: { prompt } });
  let next;
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async ({ body }) => {
      const page = store.listPage(body);
      if (next !== undefined) page.runs[0].requestMatch.nextMatchStart = next;
      return { body: { ok: true, ...page } };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const call = () => client.callTool({ name: 'agentify_list_runs',
    arguments: { search: ' a', flexibleWhitespace: true, requestMatch: true } });
  assert.equal((await call()).structuredContent.runs[0].requestMatch.nextMatchStart, 352);
  const refused = [];
  for (next of [353, 383, 384]) refused.push((await call()).isError);
  assert.deepEqual(refused, [true, true, true]);
});

test('MCP request matches verify an ordinal and reject a mismatched occurrence', async t => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prompt = '🦉 A A\nA ' + '🌱'.repeat(300) + ' A\t A';
  await store.create({ id: 'one', status: 'running', logicalRequest: { prompt } });
  let alter = () => {};
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async ({ body }) => {
      const page = store.listPage(body);
      if (page.total) alter(page.runs[0].requestMatch);
      return { body: { ok: true, ...page } };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const call = (occurrence, extra) => client.callTool({ name: 'agentify_list_runs',
    arguments: { search: 'a a', flexibleWhitespace: true, requestMatch: { runId: 'one', occurrence, ...extra } } });
  const second = await call(2);
  const hit = second.structuredContent?.runs[0].requestMatch;
  assert.equal(hit?.occurrence, 2);
  assert.equal(hit.matchStart, 5);
  assert.equal(hit.nextMatchStart, prompt.indexOf('A\t A'));
  assert.match(second.content[0].text, /occurrence=2/);
  const final = (await call('last')).structuredContent.runs[0].requestMatch;
  assert.equal(final.occurrence, 3);
  assert.equal(final.nextMatchStart, undefined);
  assert.equal(final.matchStart, hit.nextMatchStart);
  assert.equal((await call(4)).structuredContent.total, 0);
  const sent = stub.received.length;
  for (const invalid of [-1, 0, '2', 'latest', 1.1, null]) assert.equal((await call(invalid)).isError, true);
  assert.equal((await call(1, { matchStart: 3 })).isError, true);
  assert.equal(stub.received.length, sent);
  alter = match => { match.matchStart = 3; match.matchEnd = 6; match.nextMatchStart = 5; };
  assert.equal((await call(2)).isError, true);
  alter = match => { match.occurrence = 1; };
  assert.equal((await call(2)).isError, true);
  alter = match => { delete match.occurrence; };
  assert.equal((await call('last')).isError, true);
});

test('MCP request matches rule out packed retry previews and impossible answer coverage', async t => {
  let mutate = () => {};
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async () => {
      const hit = { origin: 'original', text: 'topic', textStart: 0, matchStart: 0, matchEnd: 5, fullTextChars: 5 };
      const row = {
        id: 'r', kind: 'query', key: 'key', vendorId: 'chatgpt', updatedAt: 1, conversationUrl: null,
        status: 'success', retryOf: 'initial', requestMatch: hit,
        answerMatch: { text: 'found', textStart: 0, matchStart: 0, outputChars: 5 }
      };
      const page = {
        ok: true, requestMatch: true, total: 1, activeCount: 0, runs: [row], nextCursor: null,
        searchCoverage: { original: 1, previewOnly: 0, unavailable: 0 },
        answerCoverage: { verified: 1, unavailable: 0 }
      };
      mutate(page, hit);
      return { body: page };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const list = () => client.callTool({ name: 'agentify_list_runs', arguments: {
    search: 'topic', answerSearch: 'found', requestMatch: { runId: 'r', matchStart: 0 }
  } });
  const allowed = await list();
  assert.equal(allowed.structuredContent.runs[0].retryOf, 'initial');
  assert.equal(allowed.structuredContent.runs[0].requestMatch.origin, 'original');
  const results = [];
  for (mutate of [
    (page, hit) => {
      hit.origin = 'preview';
      page.searchCoverage = { original: 0, previewOnly: 1, unavailable: 0 };
    },
    page => { page.answerCoverage = { verified: 7, unavailable: 9 }; }
  ]) {
    const r = await list();
    results.push(r.isError && !JSON.stringify(r).includes('topic'));
  }
  assert.deepEqual(results, [true, true]);
});

test('MCP answer search validates the excerpt, coverage and offsets before returning text', async t => {
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async ({ body }) => {
      const run = {
        id: 'selected', status: 'success', vendorId: 'chatgpt', kind: 'query', key: body.key,
        updatedAt: 100, conversationUrl: 'https://chatgpt.com/c/selected', sourcesIncomplete: true,
        answerMatch: { textStart: 4, matchStart: 6, outputChars: 800, text: 'A Wharf.\nrunId=decoy' }
      };
      const page = { ok: true, total: 1, activeCount: 0, runs: [run], nextCursor: null,
        answerCoverage: { verified: 10, unavailable: 2 } };
      if (body.key === 'old') delete page.answerCoverage;
      if (body.key === 'no-match') delete run.answerMatch;
      if (body.key === 'position') run.answerMatch.matchStart++;
      if (body.key === 'unrelated') run.answerMatch.text = 'Unrelated';
      if (body.key === 'length') run.answerMatch.outputChars = 5;
      if (body.key === 'unverified') run.status = 'unverified';
      if (body.key === 'empty') page.answerCoverage.verified = 0;
      if (body.key === 'extra') run.answerMatch.responsePath = 'Unrelated';
      return { body: page };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const list = (key, extra) => client.callTool({
    name: 'agentify_list_runs', arguments: { key, answerSearch: 'wharf.', ...extra }
  });
  const r = await list('ok');
  assert.equal(stub.received[0]?.body.answerSearch, 'wharf.');
  assert.equal(r.structuredContent.runs[0].answerMatch.matchStart, 6);
  assert.match(r.content[0].text, /verifiedAnswers=10 unavailableAnswers=2/);
  assert.match(r.content[0].text, /sources_incomplete.*answer=4\.\.24\/800.*Wharf\./);
  assert.doesNotMatch(r.content[0].text, /\nrunId=decoy/);
  for (const key of ['old', 'no-match', 'position', 'unrelated', 'length', 'unverified', 'empty', 'extra']) {
    const refused = await list(key);
    assert.equal(refused.isError, true, key);
    assert.doesNotMatch(JSON.stringify(refused), /decoy|Unrelated|selected/);
  }
  assert.equal((await list('ok', { answerSearch: undefined })).isError, true);
});

test('MCP run discovery keeps the failure checkpoint, supports detail and refuses an unfiltered server', async t => {
  const run = {
    id: 'sample', status: 'error', vendorId: 'gemini', kind: 'query', key: 'test-key',
    updatedAt: 1700000000000, conversationUrl: 'https://gemini.google.com/app/1234567890abcdef',
    failure: { step: 'send', code: 'send_unconfirmed', submission: 'unknown' },
    promptDeliveryIncomplete: true, retryOf: 'original'
  };
  const page = { ok: true, runs: [run], activeCount: 0, total: 1, nextCursor: null };
  const stub = await startStubDesktop(t, {
    'POST /runs/list': async ({ body }) => {
      const row = { ...run, key: body.key || run.key };
      if (body.key === 'old-app') return { body: { ok: true, runs: [{ ...row, detail: 'unrelated detail' }] } };
      if (body.key === 'bad-page') return { body: { ...page, runs: [row], total: 2, nextCursor: null } };
      if (body.key === 'empty') return { body: { ...page, runs: [] } };
      if (body.key === 'stale') return { body: { ...page, runs: [{ ...row, promptPreview: 'unrelated detail' }] } };
      if (body.key === 'bad-count') return { body: { ...page, runs: [row], activeCount: 1 } };
      if (body.key === 'duplicate') return { body: { ...page, total: 2, runs: [row, row] } };
      if (body.key === 'impossible') return { body: { ...page, total: 2, activeCount: 1, nextCursor: '1.' + 'a'.repeat(43), runs: [row] } };
      if (body.key === 'not-searched') return { body: { ...page, runs: [row], searchCoverage: { original: 0, previewOnly: 0, unavailable: 1 } } };
      if (body.key === 'wrong-turn') return { body: { ...page, runs: [{ ...row, turnId: 'provider:reply' }] } };
      if (body.key === 'mixed-recipient') return { body: { ...page, runs: [{ ...row, recipient: { kind: 'dot' } }] } };
      if (body.key === 'bad-reply') return { status: 500, body: { error: 'server_error', message: 'unrelated detail' } };
      if (body.view === 'preview') return { body: { ...page, unreadableCount: 1, runs: [{ ...row, promptPreview: 'line\nrunId=decoy' }] } };
      if (body.view === 'summary') return { body: { ...page, runs: [{ ...run, detail: 'Requested details' }] } };
      if (body.search) return { body: { ...page, searchCoverage: { original: 3, previewOnly: 2, unavailable: 1 },
        runs: [{ ...row, status: 'success', failure: undefined, turnId: 'provider:answer', profileScopeId: 'alternate' }] } };
      return { body: page };
    }
  });
  const client = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const list = args => client.callTool({ name: 'agentify_list_runs', arguments: args });
  const result = await list({});
  assert.equal(stub.received[0].body.view, 'brief');
  assert.equal(result.structuredContent.runs[0].id, 'sample');
  assert.match(result.content[0].text, /failure=send\/send_unconfirmed submission=unknown/);
  assert.match(result.content[0].text, /prompt_delivery_incomplete/);
  assert.match(result.content[0].text, /original/);
  const rich = await list({ detail: true });
  assert.equal(JSON.parse(rich.content[0].text)[0].detail, 'Requested details');
  const browsed = await list({ includePreview: true });
  assert.equal(browsed.structuredContent.runs[0].promptPreview, 'line\nrunId=decoy');
  assert.match(browsed.content[0].text, /unreadable=1/);
  assert.doesNotMatch(browsed.content[0].text, /\nrunId=decoy/);
  const found = await list({ search: 'private request' });
  assert.match(found.content[0].text, /previewOnly=2 unavailable=1/);
  assert.match(found.content[0].text, /profileScopeId=alternate turnId=provider:answer/);
  assert.doesNotMatch(JSON.stringify(found), /private request/);
  for (const key of ['old-app', 'bad-page', 'empty', 'stale', 'wrong-key', 'bad-count', 'wrong-turn', 'mixed-recipient', 'bad-reply', 'duplicate']) {
    const refused = await list({ key });
    assert.equal(refused.isError, true, key);
    assert.doesNotMatch(JSON.stringify(refused), /unrelated detail|sample/, key);
    if (key === 'old-app') assert.match(refused.content[0].text, /Control Center/);
  }
  for (const status of ['failed', 'error']) {
    assert.equal((await list({ key: 'impossible', status, limit: 1 })).isError, true);
  }
  assert.equal((await list({ key: 'not-searched', search: 'test' })).isError, true);
  const ops = await connectMcp(t, { ...stub, profile: 'operations' });
  const desc = (await ops.listTools()).tools.find(r => r.name === 'agentify_list_runs').description;
  assert.doesNotMatch(desc, /agentify_query_transcript|agentify_get_run/);
  assert.match(desc, /detail/);
});

test('provider options explain a hidden menu without echoing provider data or opening a tab', async (t) => {
  const stub = await startStubDesktop(t, {
    'POST /provider-options': async ({ body }) => ({
      status: 409,
      body: {
        error: 'picker_confirmation_failed',
        data: { pageVisibility: body.tabId === 'background' ? 'hidden' : 'visible', reason: 'mode_menu_not_opened', text: 'unrelated page detail' }
      }
    })
  });
  const client = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const inspect = (tabId) => client.callTool({ name: 'agentify_provider_options', arguments: { model: 'gemini', tabId } });
  const hidden = await inspect('background');
  assert.equal(hidden.isError, true);
  assert.deepEqual(hidden.structuredContent, { error: 'picker_confirmation_failed', pageVisibility: 'hidden' });
  assert.match(hidden.content[0].text, /show the tab/i);
  assert.equal(JSON.stringify(hidden).includes('unrelated page detail'), false);
  const visible = await inspect('foreground');
  assert.equal(visible.isError, true);
  assert.match(visible.content[0].text, /picker_confirmation_failed/);
  assert.doesNotMatch(visible.content[0].text, /hidden|show the tab/i);
  assert.deepEqual(stub.received.map((call) => call.path), ['/provider-options', '/provider-options']);
});

test('cancelling a saved search closes its HTTP request', { timeout: 10_000 }, async t => {
  const entered = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async ({ res }) => {
      res.once('close', () => closed.resolve(!res.writableEnded));
      entered.resolve();
      await closed.promise;
      return { body: {} };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const cancel = new AbortController();
  const call = client.callTool({
    name: 'agentify_query_transcript', arguments: { scope: 'saved', search: 'word' }
  }, undefined, { signal: cancel.signal });
  await Promise.race([entered.promise, call]);
  cancel.abort();
  await assert.rejects(call);
  assert.equal(await closed.promise, true);
  assert.equal(stub.received.length, 1);
});

test('saved search refuses changes to an excerpt or its pinned snapshot on the same page', async t => {
  let alter;
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async () => {
      const first = {
        conversation: { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'owned' },
        snapshot: { kind: 'snapshot', algorithm: 'sha256', hash: 'a'.repeat(64), contentHash: 'b'.repeat(64), byteLength: 1000 },
        turnId: 'provider:first', textStart: 0, matchStart: 0, fullTextChars: 7, role: 'assistant', text: 'matched'
      };
      const second = { ...structuredClone(first), turnId: 'provider:second' };
      alter(second);
      return { body: {
        scope: 'saved', provider: 'chatgpt', profileScopeId: 'profile-main',
        coverage: { checked: 1, missing: 0, unavailable: 0 }, total: 2,
        nextCursor: null, truncatedByBytes: false, turns: [first, second]
      } };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'library' });
  const call = () => client.callTool({ name: 'agentify_query_transcript', arguments: { scope: 'saved', search: 'matched' } });
  alter = () => {};
  assert.equal((await call()).structuredContent.turns.length, 2);
  for (const [label, change] of [
    ['content hash', hit => { hit.snapshot.contentHash = 'c'.repeat(64); }],
    ['byte length', hit => { hit.snapshot.byteLength++; }],
    ['duplicate', hit => { hit.turnId = 'provider:first'; }],
    ['oversized turn', hit => { hit.fullTextChars = 2_000_000; }]
  ]) {
    await t.test(label, async () => {
      alter = change;
      const r = await call();
      assert.equal(r.isError, true);
      assert.equal(r.content[0].text, 'transcript_mcp_response_invalid');
    });
  }
});

test('saved search through MCP returns scoped passages and rejects private or inconsistent results', async t => {
  let change = () => {};
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async () => {
      const body = {
        scope: 'saved', provider: 'chatgpt', profileScopeId: 'profile-main',
        coverage: { checked: 8, missing: 1, unavailable: 2 }, total: 2, nextCursor: '1.' + 'a'.repeat(43),
        truncatedByBytes: false, turns: [{
          conversation: { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'thread' },
          snapshot: { kind: 'snapshot', algorithm: 'sha256', hash: 'a'.repeat(64), contentHash: 'b'.repeat(64), byteLength: 8192 },
          turnId: 'provider:one', role: 'assistant', text: 'A [quote] here', textStart: 3, matchStart: 5, fullTextChars: 100
        }]
      };
      change(body, body.turns[0]);
      return { body };
    }
  });
  const client = await connectMcp(t, { ...stub, profile: 'core' });
  const call = args => client.callTool({
    name: 'agentify_query_transcript', arguments: { scope: 'saved', search: '[QuOtE]', limit: 1, roles: ['assistant'], ...args }
  });
  const result = await call();
  assert.equal(result.isError || false, false);
  assert.equal(result.structuredContent.turns[0].conversation.providerConversationId, 'thread');
  const text = result.content[0].text;
  for (const field of ['checked=8', 'missing=1', 'unavailable=2', 'nextCursor=1.', 'thread', 'provider:one', '[quote]', 'matchStart=5']) {
    assert.ok(text.includes(field), field);
  }
  assert.equal(stub.received[0].body.scope, 'saved');
  for (const extra of [{ key: 'other' }, { show: true }, { refresh: 'auto' }, { search: '' }, { includeFiles: true }, { provider: 'gemini' }]) {
    assert.equal((await call(extra)).isError, true);
  }
  assert.equal(stub.received.length, 1);
  for (const alter of [
    page => { delete page.coverage; },
    page => { page.profileScopeId = 'foreign'; },
    page => { page.total = 0; },
    page => { page.nextCursor = null; },
    page => { page.coverage.checked = 0; },
    (_, hit) => { hit.conversation.profileScopeId = 'foreign'; },
    (_, hit) => { hit.conversation.provider = 'gemini'; },
    (_, hit) => { hit.path = '/unrequested'; },
    (_, hit) => { hit.role = 'user'; },
    (_, hit) => { hit.snapshot.hash = 'invalid'; },
    (_, hit) => { hit.matchStart++; },
    (_, hit) => { hit.fullTextChars = 2; },
    (_, hit) => { hit.text += ' https://oaiusercontent.com/file-fixture'; }
  ]) {
    change = alter;
    const refused = await call();
    assert.equal(refused.isError, true);
    assert.doesNotMatch(JSON.stringify(refused), /unrequested|foreign|thread|\[quote\]|oaiusercontent/);
  }
});

test('Gemini incomplete history offers a visible retry without retrying or revealing the request', async (t) => {
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async () => ({ status: 409, body: { error: 'transcript_capture_incomplete' } })
  });
  const client = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const chatUrl = 'https://gemini.google.com/app/1234567890abcdef';
  const call = args => client.callTool({
    name: 'agentify_query_transcript', arguments: { chatUrl, search: 'private phrase', ...args }
  });
  const first = await call({});
  assert.equal(first.isError, true);
  assert.equal(stub.received.length, 1);
  assert.equal(first.structuredContent?.error, 'transcript_capture_incomplete');
  assert.match(first.content[0].text, /show=true/);
  assert.doesNotMatch(JSON.stringify(first), /private phrase|1234567890abcdef/);
  const again = await call({ show: true, refresh: 'full' });
  assert.equal(again.isError, true);
  assert.doesNotMatch(again.content[0].text, /show=true/);
  assert.equal(stub.received.at(-1).body.show, true);
  const other = await call({ chatUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555' });
  assert.doesNotMatch(other.content[0].text, /show=true/);
});

test('search verifies the literal and the presence of the next page in each direction', async (t) => {
  const hit = { turnId: 'provider:a', text: 'size 10', textStart: 0, matchStart: 0, role: 'assistant' };
  const only = { coverage: 'complete', turns: [hit], hasEarlier: false, hasLater: false, nextCursor: null, prevCursor: null };
  const pages = [
    only,
    { ...only, hasLater: true },
    { ...only, hasEarlier: true, nextCursor: {} },
    { ...only, turns: [], nextCursor: {} },
    { ...only, turns: [{ ...hit, matchStart: 2 }] }
  ];
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async () => ({ body: pages.shift() })
  });
  const client = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const results = [];
  for (const direction of ['forward', 'forward', 'backward', 'forward', 'forward']) {
    const r = await client.callTool({
      name: 'agentify_query_transcript',
      arguments: { chatUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555', search: 'SIZE', direction }
    });
    results.push(r.isError ? r.content[0].text : 'ok');
  }
  assert.equal(pages.length, 0);
  assert.deepEqual(results, ['ok', ...Array(4).fill('transcript_mcp_response_invalid')]);
});

test('transcript search distinguishes a genuine miss from incomplete or malformed HTTP successes', async (t) => {
  const empty = { coverage: 'complete', turns: [], hasEarlier: false, hasLater: false, nextCursor: null, prevCursor: null };
  const bad = [
    {},
    { coverage: 'complete' },
    { ...empty, coverage: 'tail-only' },
    { ...empty, turns: [{ text: 'unusable reply' }] },
    { ...empty, hasLater: true }
  ];
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async ({ body }) => ({ body: bad[body.search] ?? empty })
  });
  const client = await connectMcp(t, { stateDir: stub.stateDir, profile: 'library', clients: stub.clients });
  const call = search => client.callTool({
    name: 'agentify_query_transcript',
    arguments: { chatUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555', search }
  });
  const absent = await call('absent');
  assert.deepEqual(absent.structuredContent.turns, []);
  assert.match(absent.content[0].text, /coverage=complete passages=0/);
  for (const i of bad.keys()) {
    const failure = await call(String(i));
    assert.equal(failure.isError, true);
    assert.match(failure.content[0].text, /transcript_mcp_response_invalid/);
    assert.doesNotMatch(JSON.stringify(failure), /unusable reply/);
  }
});

test('transcript text exposes clipping and a usable cursor for another match in the same turn', async (t) => {
  const chatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555';
  const nextCursor = {
    kind: 'snapshot', schemaVersion: 2, identityKey: 'chatgpt:profile-main:fixture',
    snapshotHash: 'e'.repeat(64), anchorTurnId: 'provider:a', matchStart: 100,
    direction: 'forward', order: 'chronological', filterHash: 'f'.repeat(64)
  };
  const stub = await startStubDesktop(t, {
    'POST /transcripts/query': async ({ body }) => ({
      body: {
        coverage: 'complete', hasEarlier: !!body.cursor, hasLater: !body.cursor,
        nextCursor: body.search && !body.cursor ? nextCursor : null,
        turns: [{
          turnId: 'provider:a', role: 'assistant', fullTextChars: 800, textTruncated: true,
          ...(body.search ? { matchStart: body.cursor ? 500 : 100 } : {}),
          textStart: body.search ? (body.cursor ? 500 : 100) : 0,
          text: body.search ? (body.cursor ? 'Size 48' : 'Size 32') : 'Opening sentence'
        }]
      }
    })
  });
  const client = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const call = args => client.callTool({ name: 'agentify_query_transcript', arguments: { chatUrl, ...args } });
  const preview = await call({ previewChars: 16 });
  assert.match(preview.content[0].text, /truncated.*16\/800/);
  const first = await call({ search: 'size', limit: 1 });
  assert.match(first.content[0].text, /matchStart=100/);
  assert.match(first.content[0].text, /100.*Size 32/);
  const cursor = JSON.parse(first.content[0].text.match(/^nextCursor=(.+)$/m)[1]);
  assert.deepEqual(cursor, nextCursor);
  const next = await call({ search: 'size', cursor });
  assert.match(next.content[0].text, /500.*Size 48/);
  assert.doesNotMatch(next.content[0].text, /nextCursor=/);
  assert.deepEqual(stub.received.at(-1).body, { chatUrl, search: 'size', cursor });
});

test('mcp stdio core (16 tools) and library (12 tools) expose multi-provider query, options, and transcript tools with privacy protection', async (t) => {
  const stub = await startStubDesktop(t, {
    'POST /provider-options': async ({ body }) => ({
      status: 200,
      body: {
        ok: true,
        tabId: 'tab-1',
        vendorId: body.model || 'chatgpt',
        url: 'https://chatgpt.com/',
        current: { model: 'Default', effort: 'Pro', sliderIndex: 5, surface: 'work', fast: true },
        models: [
          { optionId: 'default', label: 'Default', selected: true },
          { optionId: 'astra', label: '6.3 Astra', selected: false }
        ],
        efforts: [{ sliderIndex: 0, label: 'Instant', selected: false }, { sliderIndex: 5, label: 'Pro', selected: true }],
        accountLimited: true,
        surfaces: [{ id: 'chat', label: 'Chat', active: false, supported: true }, { id: 'work', label: 'Work', active: true, supported: true }],
        tools: [{ id: 'research', label: 'Deep research', supported: true, active: false }]
      }
    }),
    'POST /transcripts/query': async ({ body }) => {
      if (body.chatUrl === 'https://gemini.google.com/u/1/app/1234567890abcdef') {
        return {
          status: 200,
          body: {
            coverage: 'complete',
            hasEarlier: false,
            hasLater: false,
            truncatedByBytes: false,
            nextCursor: null,
            prevCursor: null,
            turns: [
              {
                turnId: 'provider:ex-1:user',
                ordinal: 0,
                role: 'user',
                text: 'Analyze attached chart',
                attachments: [{ fileKey: `ca2_${'a'.repeat(64)}`, name: 'chart.png', ownership: 'user-attachment', kind: 'image' }],
                artifacts: [],
                filesState: 'observed'
              }
            ]
          }
        };
      }
      if (body.chatUrl === 'https://www.kimi.com/chat/secret-leak-case') {
        return {
          status: 500,
          body: {
            error: 'internal_error',
            message: 'failed fetching https://files.oaiusercontent.com/file?sig=superSecret123456'
          }
        };
      }
      return {
        status: 200,
        body: {
          coverage: 'tail-only',
          hasEarlier: true,
          hasLater: false,
          truncatedByBytes: false,
          nextCursor: null,
          prevCursor: null,
          turns: [{ turnId: 'provider:u-9', ordinal: null, windowOrdinal: 0, role: 'user', text: 'Latest turn', attachments: [], artifacts: [] }]
        }
      };
    },
    'POST /query': async ({ body }) => ({
      status: 200,
      body: {
        ok: true,
        runId: body.runId,
        text: 'Confirmed reply',
        conversationUrl: 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555',
        meta: {
          modeUsed: 'instant',
          outputManifest: {
            runId: body.runId,
            answerMarkdownPath: '/tmp/answer.md',
            answerTextPath: '/tmp/answer.txt',
            metadataPath: '/tmp/metadata.json'
          }
        }
      }
    })
  });

  const coreClient = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const coreTools = (await coreClient.listTools()).tools;
  assert.equal(coreTools.length, 16);
  const coreNames = coreTools.map((tool) => tool.name);
  assert.ok(coreNames.includes('agentify_provider_options'));
  assert.ok(coreNames.includes('agentify_query_transcript'));

  const libraryClient = await connectMcp(t, { stateDir: stub.stateDir, profile: 'library', clients: stub.clients });
  const libNames = (await libraryClient.listTools()).tools.map((tool) => tool.name);
  assert.equal(libNames.length, 12);
  assert.ok(libNames.includes('agentify_query_transcript'));

  // 1. agentify_provider_options works read-only.
  const optsRes = await coreClient.callTool({ name: 'agentify_provider_options', arguments: { model: 'chatgpt', key: 'main' } });
  assert.equal(optsRes.isError || false, false);
  assert.equal(optsRes.structuredContent.current.sliderIndex, 5);
  assert.equal(optsRes.structuredContent.models.length, 2);
  assert.match(optsRes.content[0].text, /^accountLimited=true$/m);

  // 2. agentify_query_transcript works across Gemini, ChatGPT, and Kimi with multi-provider identities and maxResponseBytes.
  const gemRes = await coreClient.callTool({
    name: 'agentify_query_transcript',
    arguments: {
      chatUrl: 'https://gemini.google.com/u/1/app/1234567890abcdef',
      roles: ['user'],
      previewChars: 120,
      maxResponseBytes: 50_000
    }
  });
  assert.equal(gemRes.isError || false, false);
  assert.equal(gemRes.structuredContent.coverage, 'complete');
  assert.equal(gemRes.structuredContent.turns[0].attachments[0].name, 'chart.png');

  // 3. agentify_query preserves effort: 0, fast: false, surface: 'chat', and arbitrary modelIntent!
  const queryRes = await coreClient.callTool({
    name: 'agentify_query',
    arguments: {
      model: 'chatgpt',
      modelIntent: '6.2 Sol',
      effort: 0,
      surface: 'chat',
      fast: false,
      prompt: 'Ping'
    }
  });
  assert.equal(queryRes.isError || false, false);
  const sentQuery = stub.received.find((r) => r.path === '/query');
  assert.equal(sentQuery.body.modelIntent, '6.2 Sol');
  assert.equal(sentQuery.body.effort, 0);
  assert.equal(sentQuery.body.surface, 'chat');
  assert.equal(sentQuery.body.fast, false);

  // 4. Privacy projection strips signed temporary URLs from MCP error payloads!
  const errRes = await coreClient.callTool({
    name: 'agentify_query_transcript',
    arguments: { chatUrl: 'https://www.kimi.com/chat/secret-leak-case', tail: 1 }
  });
  assert.equal(errRes.isError, true);
  assert.doesNotMatch(JSON.stringify(errRes), /superSecret123456|sig=/);
});

test('mcp stdio library profile tracks, lists, syncs, and pages Gemini, Kimi, and v1/v2 ChatGPT transcripts with strict scope validation', async (t) => {
  const libStateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-mcp-lib-'));

  const blobs = createPrivateLibraryBlobStore({ stateDir: libStateDir });
  const store = createTranscriptStore({ stateDir: libStateDir, blobs });
  const readService = createTranscriptReadService({ sources: store, blobs });

  const chatgptUrl = 'https://chatgpt.com/c/6941a0b1-1111-4222-8333-444455557777';
  const geminiUrl = 'https://gemini.google.com/u/1/app/0123456789abcdef';
  const kimiUrl = 'https://www.kimi.com/chat/d5119f544a4282b90a070001';

  const urlByKey = {
    'chatgpt-tab': chatgptUrl,
    'gemini-tab': geminiUrl,
    'kimi-tab': kimiUrl
  };

  function makeV1ChatGptSnapshot(url) {
    const loc = locationFromConversationUrl(url);
    const id = identityFromOwnedLocation('profile-main', loc);
    const rawTurns = [
      { ordinal: 0, providerMessageId: 'v1-u0', role: 'user', text: 'Legacy question' },
      { ordinal: 1, providerMessageId: 'v1-a0', role: 'assistant', text: 'Legacy answer' }
    ];
    const capture = {
      status: 'complete',
      conversationUrl: url,
      capturedAt: '2026-12-16T10:00:00.000Z',
      rawTurns,
      evidence: {
        topBoundary: true,
        bottomBoundary: true,
        orderedWindowStitching: true,
        scrollPasses: 1,
        windowCount: 1,
        messageCount: rawTurns.length,
        providerIdCount: rawTurns.length,
        byteCount: rawTurns.reduce((sum, turn) =>
          sum + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0)
      }
    };
    return makeTranscriptSnapshot({
      identity: id,
      normalizedTranscript: normalizeLiveCapture(capture),
      origin: { kind: 'live-capture', conversationUrl: url, captureEvidence: capture.evidence },
      capturedAt: capture.capturedAt
    });
  }

  function makeV2Snapshot(url, label, capturedAt) {
    const loc = locationFromConversationUrl(url);
    const id = identityFromOwnedLocation('profile-main', loc);
    const normalized = normalizeLiveCaptureV2({
      identity: id,
      rawTurns: [
        {
          providerMessageId: `${label}-u0`,
          exchangeId: `${label}-ex0`,
          role: 'user',
          text: `${label} user prompt`,
          attachments: [
            { kind: 'file', name: `${label}.md`, mime: 'text/markdown', bytes: 64, providerAssetId: `${label}-att0`, provenance: 'backend', downloadStatus: 'downloadable' }
          ]
        },
        {
          providerMessageId: `${label}-a0`,
          exchangeId: `${label}-ex0`,
          parentTurnId: `provider:${label}-u0`,
          role: 'assistant',
          text: `${label} assistant reply`,
          artifacts: [
            { kind: 'image', name: `${label}.png`, mime: 'image/png', bytes: 256, width: 64, height: 64, providerAssetId: `${label}-art0`, provenance: 'backend', downloadStatus: 'downloadable' }
          ]
        }
      ]
    });
    return makeTranscriptSnapshotV2({
      identity: id,
      normalizedTranscript: normalized,
      origin: {
        kind: 'live-capture',
        conversationUrl: conversationUrlForLocation(loc),
        captureEvidence: {
          topBoundary: true,
          bottomBoundary: true,
          orderedWindowStitching: true,
          scrollPasses: 0,
          windowCount: 1,
          messageCount: 2,
          providerIdCount: 2,
          byteCount: 128
        }
      },
      capturedAt
    });
  }

  let syncSnapshotForSource = new Map();
  let tamperTrackOrigin = false;
  let tamperGetConversationUrl = false;

  const stub = await startStubDesktop(t, {
    'POST /transcripts/track': async ({ body }) => {
      const targetUrl = urlByKey[body.key];
      const location = locationFromConversationUrl(targetUrl);
      const identity = identityFromOwnedLocation(body.profileScopeId, location);
      if (tamperTrackOrigin) {
        const existing = await store.findSource(identity);
        return {
          status: 200,
          body: {
            ...existing,
            state: 'tracked',
            lastAttempt: null,
            latestLiveSnapshot: null,
            target: {
              kind: 'owned-conversation',
              location: { ...existing.target.location, origin: 'https://www.kimi.ai' }
            }
          }
        };
      }
      const source = await store.register({
        identity,
        label: body.label,
        tags: body.tags,
        key: body.key,
        target: { kind: 'owned-conversation', location }
      });
      return { status: 200, body: source };
    },
    'GET /transcripts/list': async () => ({
      status: 200,
      body: await store.list()
    }),
    'POST /transcripts/sync': async ({ body }) => {
      const snap = syncSnapshotForSource.get(body.sourceId);
      const ref = await blobs.putSnapshot(snap);
      const attempt = await store.beginAttempt(body.sourceId);
      const committed = await store.commitComplete(attempt.id, ref, snap.contentHash);
      return { status: 200, body: committed };
    },
    'POST /transcripts/get': async ({ body }) => {
      const page = await readService.get(body);
      if (tamperGetConversationUrl) {
        return {
          status: 200,
          body: { ...page, conversationUrl: 'https://gemini.google.com/u/0/app/0123456789abcdef' }
        };
      }
      return { status: 200, body: page };
    }
  });
  // Added after the stub's own hook: added before it, a failed removal would skip
  // that hook and leave the stub's server open (node:test, Node 24.14.0).
  t.after(async () => { await fs.rm(libStateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  const libraryClient = await connectMcp(t, { stateDir: stub.stateDir, profile: 'library', clients: stub.clients });

  // 1. Track ChatGPT, Gemini (/u/1), and Kimi (kimi.com) sources through MCP stdio.
  const chatTrack = await libraryClient.callTool({
    name: 'agentify_track_transcript',
    arguments: { label: 'ChatGPT thread', tags: ['v1'], key: 'chatgpt-tab', profileScopeId: 'profile-main' }
  });
  assert.equal(chatTrack.isError || false, false);
  const chatSourceId = chatTrack.structuredContent.id;
  const chatIdentity = chatTrack.structuredContent.identity;

  const gemTrack = await libraryClient.callTool({
    name: 'agentify_track_transcript',
    arguments: { label: 'Gemini acct-1 thread', tags: ['gemini'], key: 'gemini-tab', profileScopeId: 'profile-main' }
  });
  assert.equal(gemTrack.isError || false, false);
  assert.equal(gemTrack.structuredContent.identity.provider, 'gemini');
  assert.equal(gemTrack.structuredContent.identity.profileScopeId, 'profile-main:acct-1');
  const gemSourceId = gemTrack.structuredContent.id;
  const gemIdentity = gemTrack.structuredContent.identity;

  const kimiTrack = await libraryClient.callTool({
    name: 'agentify_track_transcript',
    arguments: { label: 'Kimi com thread', tags: ['kimi'], key: 'kimi-tab', profileScopeId: 'profile-main' }
  });
  assert.equal(kimiTrack.isError || false, false);
  assert.equal(kimiTrack.structuredContent.identity.provider, 'kimi');
  assert.equal(kimiTrack.structuredContent.identity.profileScopeId, 'profile-main:kimi-com');
  const kimiSourceId = kimiTrack.structuredContent.id;
  const kimiIdentity = kimiTrack.structuredContent.identity;

  // 2. List all three multi-provider sources together.
  const listRes = await libraryClient.callTool({ name: 'agentify_list_transcripts', arguments: {} });
  assert.equal(listRes.isError || false, false);
  assert.equal(listRes.structuredContent.count, 3);
  assert.deepEqual(
    listRes.structuredContent.sources.map((s) => s.identity.provider).sort(),
    ['chatgpt', 'gemini', 'kimi']
  );

  // 3. Sync and page a v1 ChatGPT snapshot, then sync a newer v2 ChatGPT snapshot and page it with cursor continuation.
  const chatV1Snap = makeV1ChatGptSnapshot(chatgptUrl);
  syncSnapshotForSource.set(chatSourceId, chatV1Snap);
  const syncChatV1 = await libraryClient.callTool({
    name: 'agentify_sync_transcript',
    arguments: { sourceId: chatSourceId }
  });
  assert.equal(syncChatV1.isError || false, false);
  assert.equal(syncChatV1.structuredContent.status, 'complete');

  const getChatV1 = await libraryClient.callTool({
    name: 'agentify_get_transcript',
    arguments: { identity: chatIdentity }
  });
  assert.equal(getChatV1.isError || false, false);
  assert.equal(getChatV1.structuredContent.normalizationVersion, 1);
  assert.equal(getChatV1.structuredContent.structuredTurns.length, 2);

  const chatV2Snap = makeV2Snapshot(chatgptUrl, 'chatgpt-v2', '2026-12-17T10:00:00.000Z');
  syncSnapshotForSource.set(chatSourceId, chatV2Snap);
  const syncChatV2 = await libraryClient.callTool({
    name: 'agentify_sync_transcript',
    arguments: { sourceId: chatSourceId }
  });
  assert.equal(syncChatV2.isError || false, false);
  assert.equal(syncChatV2.structuredContent.status, 'complete');

  const getChatV2Page1 = await libraryClient.callTool({
    name: 'agentify_get_transcript',
    arguments: { identity: chatIdentity, limit: 1 }
  });
  assert.equal(getChatV2Page1.isError || false, false);
  assert.equal(getChatV2Page1.structuredContent.normalizationVersion, 2);
  assert.equal(getChatV2Page1.structuredContent.structuredTurns.length, 1);
  assert.deepEqual(
    Object.keys(getChatV2Page1.structuredContent.structuredTurns[0]).sort(),
    ['identity', 'ordinal', 'rawRole', 'role', 'text', 'turnId']
  );
  assert.ok(getChatV2Page1.structuredContent.nextCursor);

  const getChatV2Page2 = await libraryClient.callTool({
    name: 'agentify_get_transcript',
    arguments: {
      identity: chatIdentity,
      snapshot: getChatV2Page1.structuredContent.snapshot,
      cursor: getChatV2Page1.structuredContent.nextCursor,
      limit: 1
    }
  });
  assert.equal(getChatV2Page2.isError || false, false);
  assert.equal(getChatV2Page2.structuredContent.normalizationVersion, 2);
  assert.equal(getChatV2Page2.structuredContent.structuredTurns[0].text, 'chatgpt-v2 assistant reply');
  assert.equal(getChatV2Page2.structuredContent.nextCursor, null);

  // 4. Sync and page Gemini and Kimi v2 snapshots.
  syncSnapshotForSource.set(gemSourceId, makeV2Snapshot(geminiUrl, 'gemini-v2', '2026-12-17T10:01:00.000Z'));
  const syncGem = await libraryClient.callTool({ name: 'agentify_sync_transcript', arguments: { sourceId: gemSourceId } });
  assert.equal(syncGem.isError || false, false);
  assert.equal(syncGem.structuredContent.status, 'complete');

  const getGem = await libraryClient.callTool({ name: 'agentify_get_transcript', arguments: { identity: gemIdentity } });
  assert.equal(getGem.isError || false, false);
  assert.equal(getGem.structuredContent.normalizationVersion, 2);
  assert.equal(getGem.structuredContent.conversationUrl, geminiUrl);
  assert.equal(getGem.structuredContent.structuredTurns.length, 2);

  syncSnapshotForSource.set(kimiSourceId, makeV2Snapshot(kimiUrl, 'kimi-v2', '2026-12-17T10:02:00.000Z'));
  const syncKimi = await libraryClient.callTool({ name: 'agentify_sync_transcript', arguments: { sourceId: kimiSourceId } });
  assert.equal(syncKimi.isError || false, false);
  assert.equal(syncKimi.structuredContent.status, 'complete');

  const getKimi = await libraryClient.callTool({ name: 'agentify_get_transcript', arguments: { identity: kimiIdentity } });
  assert.equal(getKimi.isError || false, false);
  assert.equal(getKimi.structuredContent.normalizationVersion, 2);
  assert.equal(getKimi.structuredContent.conversationUrl, kimiUrl);

  // 5. Scope mismatch in track or page response fails closed in MCP validation.
  tamperTrackOrigin = true;
  const badTrack = await libraryClient.callTool({
    name: 'agentify_track_transcript',
    arguments: { label: 'Tampered Kimi', tags: [], key: 'kimi-tab', profileScopeId: 'profile-main' }
  });
  tamperTrackOrigin = false;
  assert.equal(badTrack.isError, true);
  assert.match(JSON.stringify(badTrack), /transcript_mcp_response_invalid/);

  tamperGetConversationUrl = true;
  const badGet = await libraryClient.callTool({
    name: 'agentify_get_transcript',
    arguments: { identity: gemIdentity }
  });
  tamperGetConversationUrl = false;
  assert.equal(badGet.isError, true);
  assert.match(JSON.stringify(badGet), /transcript_mcp_response_invalid/);
});

test('MCP run results never present an older draft poll as a published turn', async t => {
  const run = {
    id: 'older', kind: 'query', status: 'success', phase: 'completed', revision: 3,
    completionReceipt: {
      version: 1, kind: 'assistant-response', responsePath: '/fixture/reply.md',
      responseSha256: 'b'.repeat(64), capturedAt: 1_700_000_000_000
    },
    responseDebug: { version: 1, providerMessageId: 'draft' },
    outputManifest: { transcript: { state: 'ready', snapshotPath: '/fixture/chat.json' } }
  };
  const get = async () => ({ body: { ok: true, run } });
  const desktop = await startStubDesktop(t, { 'POST /runs/get': get, 'POST /runs/wait': get });
  const client = await connectMcp(t, { ...desktop, profile: 'core' });
  for (const name of ['agentify_get_run', 'agentify_wait_run']) {
    const r = await client.callTool({ name, arguments: { runId: run.id, includeOutputText: false } });
    assert.match(r.content[0].text, /transcript=\/fixture\/chat.json/);
    assert.doesNotMatch(r.content[0].text, /turn=|draft/);
  }
  Object.assign(run.outputManifest.transcript, { providerMessageId: 'draft', providerMessageIdFromPoll: true });
  const recovered = await client.callTool({ name: 'agentify_get_run', arguments: { runId: run.id } });
  assert.match(recovered.content[0].text, /transcript=\/fixture\/chat.json/);
  assert.doesNotMatch(recovered.content[0].text, /turn=|draft/);
});

test('MCP get and wait point to the verified answer even when the last page read named a different turn', async (t) => {
  const run = {
    id: 'reply', kind: 'query', status: 'success', phase: 'completed', revision: 3,
    completionReceipt: {
      version: 1, kind: 'assistant-response', responsePath: '/fixture/reply.md',
      responseSha256: 'b'.repeat(64), capturedAt: 1_700_000_000_000
    },
    responseDebug: { providerMessageId: 'prior' },
    outputManifest: { transcript: { state: 'ready', snapshotPath: '/fixture/chat.json', providerMessageId: 'final:assistant' } }
  };
  const get = async () => ({ body: { ok: true, run } });
  const desktop = await startStubDesktop(t, { 'POST /runs/get': get, 'POST /runs/wait': get });
  const client = await connectMcp(t, { ...desktop, profile: 'core' });
  for (const name of ['agentify_get_run', 'agentify_wait_run']) {
    await t.test(name, async () => {
      const result = await client.callTool({ name, arguments: { runId: run.id, includeOutputText: false } });
      assert.equal(result.isError || false, false);
      const lines = result.content[0].text.split('\n');
      assert.ok(lines.includes('transcript=/fixture/chat.json'));
      assert.deepEqual(lines.filter(line => line.startsWith('turn=')), ['turn=final:assistant']);
    });
  }
});

test('mcp stdio core forwards optional profileScopeId on agentify_download_conversation_artifacts', async (t) => {
  const sampleKey = `ca2_${'a'.repeat(64)}`;
  const stub = await startStubDesktop(t, {
    'POST /conversation-artifacts/download': async ({ body }) => ({
      status: 200,
      body: {
        ok: true,
        tabId: 'tab-gem',
        requestedCount: 1,
        savedCount: 1,
        outcomes: [{
          status: 'saved',
          artifactKey: sampleKey,
          artifact: {
            id: 'art-scoped-1',
            path: '/tmp/chart.png',
            name: 'chart.png',
            mime: 'image/png',
            kind: 'image',
            savedAt: '2026-12-17T10:00:00.000Z'
          }
        }],
        echoedProfileScopeId: body.profileScopeId || null
      }
    })
  });

  const coreClient = await connectMcp(t, { stateDir: stub.stateDir, profile: 'core', clients: stub.clients });
  const res = await coreClient.callTool({
    name: 'agentify_download_conversation_artifacts',
    arguments: {
      model: 'gemini',
      chatUrl: 'https://gemini.google.com/app/0123456789abcdef',
      profileScopeId: 'profile-work:acct-0',
      artifactKeys: [sampleKey]
    }
  });
  assert.equal(res.isError || false, false, JSON.stringify(res));
  const downloadCall = stub.received.find((entry) => entry.path === '/conversation-artifacts/download');
  assert.ok(downloadCall);
  assert.equal(downloadCall.body.profileScopeId, 'profile-work:acct-0');
  assert.deepEqual(downloadCall.body.artifactKeys, [sampleKey]);
  assert.equal(res.structuredContent.savedCount, 1);
});
