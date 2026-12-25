import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { createRunStore, parseModeReadFailures, parseResponseDebug, parseResponseRecovery } from '../run-store.mjs';
import { createRunTranscripts } from '../http/run-transcripts.mjs';
import { initialDotSubmission, encodeDotCursor } from '../chatgpt-recipient.mjs';

function completionReceipt(kind = 'assistant-response') {
  return {
    version: 1,
    kind,
    responsePath: '/tmp/response.md',
    artifactIds: ['response'],
    responseSha256: 'a'.repeat(64),
    capturedAt: Date.now()
  };
}

test('run-store: Dot identity and delivery survive summary, restart, and interruption', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-dot-run-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const recipient = { kind: 'dot', dotUrl: 'https://chatgpt.com/dots/fixture-conversation' };
  const dotBinding = { dotUrl: recipient.dotUrl, conversationId: 'fixture-conversation', roomId: 'fixture-room', peerAeonId: 'fixture-peer', accountKey: 'fixture-account' };
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({ id: 'dot-run', kind: 'send', status: 'running', recipient, dotBinding, dotSubmission: initialDotSubmission(), logicalRequest: { recipient, prompt: 'fixture' } });
  await store.patch('dot-run', { dotSubmission: { state: 'unknown', userMessageId: null, requestId: 'fixture-request' } });
  const restarted = createRunStore(stateDir);
  await restarted.load();
  const loaded = restarted.get('dot-run');
  assert.deepEqual(loaded.recipient, recipient);
  assert.deepEqual(loaded.dotBinding, dotBinding);
  assert.deepEqual(loaded.dotSubmission, { state: 'unknown', userMessageId: null, requestId: 'fixture-request' });
  assert.deepEqual(restarted.list()[0].dotSubmission, loaded.dotSubmission);
  await restarted.finalize('dot-run', { status: 'interrupted', failure: { step: 'send', code: 'interrupted_by_restart', submission: 'unknown' } });
  assert.deepEqual(restarted.get('dot-run').dotSubmission, loaded.dotSubmission);
  await assert.rejects(restarted.create({ id: 'missing-dot-proof', kind: 'send', status: 'running', recipient, dotBinding }), /invalid_dot_submission/);
  for (const fields of [
    { dotBinding, dotSubmission: { state: 'unknown', userMessageId: null, requestId: 'fixture-request' } },
    { recipient: { kind: 'chat' }, dotBinding },
    { logicalRequest: { recipient } },
    { logicalRequest: { operation: 'dot-talk', text: 'fixture' }, materializedReplay: { text: 'fixture' } }
  ]) {
    await assert.rejects(restarted.create({ id: 'lost-dot-recipient', kind: 'send', status: 'running', ...fields }), /invalid_dot_run/);
  }
  await restarted.create({ id: 'submitted-dot-run', kind: 'send', status: 'running', recipient, dotBinding, dotCursor: encodeDotCursor(dotBinding), dotSubmission: { state: 'submitted', userMessageId: 'fixture-user', requestId: 'fixture-request' } });
  await restarted.finalize('submitted-dot-run', { status: 'success' });
  assert.equal(restarted.get('submitted-dot-run').status, 'success');
});

test('run discovery filters all requests before limiting and omits prompts and diagnostics', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const phrase = 'Trail [A+3] 路线';
  const prompt = 'Private prompt '.repeat(20) + phrase;
  const common = { status: 'running', key: 'harbor', vendorId: 'gemini', kind: 'query' };
  await store.create({
    ...common, id: 'wanted', logicalRequest: { prompt }, promptPreview: 'Private preview',
    materializedReplay: { prompt: prompt + ' packed marker' }, detail: 'Internal diagnostics',
    imageDebug: { answerText: 'Private reply' }, promptDelivery: { checked: true, complete: false, firstMissingLine: 'Private line' }
  });
  await store.finalize('wanted', {
    status: 'error', failure: { step: 'send', code: 'send_unconfirmed', submission: 'unknown' }
  });
  await store.create({ ...common, id: 'other-site', vendorId: 'chatgpt', logicalRequest: { prompt } });
  await store.create({ ...common, id: 'other-key', key: 'harbor-extra', logicalRequest: { prompt } });
  await store.create({ ...common, id: 'dispatch', kind: 'send', logicalRequest: { text: phrase } });
  await store.create({ ...common, id: 'preview', promptPreview: phrase });
  const later = Date.now() + 100;
  for (let i = 0; i < 505; i++) {
    await store.create({ ...common, id: 'recent-' + i, updatedAt: later + i, logicalRequest: { prompt: 'unrelated' } });
  }
  assert.ok(!store.list({ limit: 500 }).some(r => r.id === 'wanted'));
  const filters = { key: 'harbor', vendorId: 'gemini', search: 'trail [a+3] 路线' };
  const page = store.listPage({ ...filters, status: 'error', limit: 1 });
  assert.equal(page.total, 1);
  assert.equal(page.runs[0].id, 'wanted');
  assert.deepEqual(page.runs[0].failure, { step: 'send', code: 'send_unconfirmed', submission: 'unknown' });
  assert.equal(page.runs[0].promptDeliveryIncomplete, true);
  assert.doesNotMatch(JSON.stringify(page), /Private|diagnostics|packed marker|logicalRequest|materializedReplay|imageDebug/);
  assert.equal(store.listPage({ search: 'packed marker' }).total, 0);
  assert.equal(store.listPage({ search: 'Private reply' }).total, 0);
  const browse = store.listPage({ ...filters, view: 'preview', status: 'error' });
  assert.equal(browse.runs[0].promptPreview, 'Private preview');
  assert.doesNotMatch(JSON.stringify(browse), /Private prompt|packed marker|Internal diagnostics|Private reply/);
  const all = store.listPage(filters);
  assert.deepEqual(all.runs.map(r => r.id).sort(), ['dispatch', 'preview', 'wanted']);
  assert.equal(all.activeCount, 2);
  assert.equal(all.searchCoverage.previewOnly, 1);
  assert.deepEqual(store.listPage({ ...filters, status: 'active' }).runs.map(r => r.id).sort(), ['dispatch', 'preview']);
  assert.equal(store.listPage({ key: 'harbor', status: 'active', limit: 1 }).total, 508);
});

test('run discovery links only published answer turns and leaves Dot messages private', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const common = { kind: 'query', status: 'running', conversationUrl: 'https://chatgpt.com/c/test',
    logicalRequest: { prompt: 'ΤΕΛΟΣ 🦉', profileScopeId: 'other-profile' } };
  for (const [id, state, providerMessageId] of [
    ['done', 'ready', 'answered'], ['waiting', 'pending', 'later'], ['failed', 'failed', 'unresolved'],
    ['unknown', 'ready', null], ['invalid', 'ready', { text: 'internal' }]
  ]) {
    await store.create({ ...common, id });
    await store.finalize(id, {
      status: 'success', completionReceipt: completionReceipt(),
      outputManifest: { transcript: { state, providerMessageId, snapshotPath: '/internal/path' } },
      responseDebug: { version: 1, providerMessageId: 'internal' }
    });
  }
  const recipient = { kind: 'dot', dotUrl: 'https://chatgpt.com/dots/private' };
  await store.create({
    id: 'dot', kind: 'send', status: 'running', recipient,
    dotBinding: { dotUrl: recipient.dotUrl, conversationId: 'private', roomId: 'private-room', peerAeonId: 'private-peer', accountKey: 'private-account' },
    dotSubmission: { state: 'unknown', requestId: 'private-request', userMessageId: null },
    logicalRequest: { recipient, text: 'private text' }, promptPreview: 'private preview',
    conversationUrl: recipient.dotUrl
  });
  const dot = store.listPage({ kind: 'send' }).runs[0];
  assert.equal(dot.recipient.kind, 'dot');
  assert.deepEqual(dot.dotSubmission, { state: 'unknown' });
  assert.doesNotMatch(JSON.stringify(dot), /private/);
  assert.doesNotMatch(JSON.stringify(store.listPage({ view: 'preview' })), /private/);
  assert.equal(store.listPage({ search: 'private' }).total, 0);
  const links = store.listPage({ search: 'τελοσ 🦉' });
  assert.equal(links.total, 5);
  assert.deepEqual(links.searchCoverage, { original: 5, previewOnly: 0, unavailable: 0 });
  assert.deepEqual(links.runs.filter(r => r.turnId).map(r => [r.id, r.turnId, r.profileScopeId]),
    [['done', 'provider:answered', 'other-profile']]);
  assert.doesNotMatch(JSON.stringify(links), /internal|private/);
});

test('run discovery reports the coverage of partial records and counts active matches beyond the page', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  for (const status of ['queued', 'blocked', 'running']) {
    await store.create({ id: status, status, updatedAt: 1, stopRequested: status === 'running' });
  }
  await store.create({ id: 'broken', status: 'running', promptPreview: 'Low tide' });
  await store.finalize('broken', { status: 'stopped', failure: { code: 'unknown-cause', step: 'other', submission: 'submitted' } });
  const page = store.listPage({ limit: 1 });
  assert.equal(page.runs[0].status, 'stopped');
  assert.equal(page.activeCount, 3);
  assert.deepEqual(page.runs[0].failure, { code: 'unregistered_failure', step: null, submission: 'submitted' });
  assert.equal(store.listPage({ status: 'failed' }).total, 1);
  assert.equal(store.listPage({ status: 'running' }).runs[0].stopRequested, true);
  assert.deepEqual(store.listPage({ search: 'missing' }).searchCoverage, { original: 0, previewOnly: 1, unavailable: 3 });
  assert.equal(store.listPage({ search: 'tide' }).total, 1);
  for (const search of ['', ' ', '\ud800', 'a'.repeat(385)]) {
    assert.throws(() => store.listPage({ search }), /invalid_run_filter/);
  }
});

test('request matches quote the original prompt, sent text or older preview without replay data', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prompt = '📗'.repeat(260) + 'Tide [A+3] is 21.\n' + '🧭'.repeat(200);
  const search = 'tide [a+3]';
  const options = { view: 'match', search };
  const add = row => store.create({ status: 'running', ...row });
  await add({ id: 'main', logicalRequest: { prompt }, promptPreview: 'Opening preview',
    materializedReplay: { prompt: 'private packed bytes' }, imageDebug: { text: 'diagnostics' } });
  await add({ id: 'sent', kind: 'send', logicalRequest: { text: 'Tide [a+3] is 32.', prompt: 'decoy' } });
  await add({ id: 'report', kind: 'research', logicalRequest: { prompt: search } });
  await add({ id: 'old', promptPreview: 'short Tide [A+3]…' });
  await add({ id: 'retry', retryOf: 'main', promptPreview: 'private packed bytes', logicalRequest: { prompt } });
  await add({ id: 'lost', retryOf: 'old', promptPreview: 'private packed bytes' });
  assert.ok(store.listPage({ search }).runs.every(row => !row.requestMatch));
  assert.equal(store.listPage({ search, view: 'preview' }).runs.find(row => row.id === 'main').promptPreview, 'Opening preview');
  const page = store.listPage(options);
  assert.equal(page.requestMatch, true);
  assert.equal(page.total, 5);
  assert.equal(page.activeCount, 5);
  assert.deepEqual(page.searchCoverage, { original: 4, previewOnly: 1, unavailable: 1 });
  const hit = id => page.runs.find(row => row.id === id).requestMatch;
  const first = hit('main');
  assert.equal(first.origin, 'original');
  assert.equal(first.matchStart, 520);
  assert.equal(first.matchEnd, 530);
  assert.equal(first.fullTextChars, prompt.length);
  assert.ok(first.text.includes('Tide [A+3] is 21.') && first.text.isWellFormed() && first.text.length <= 384);
  assert.equal(first.text, prompt.slice(first.textStart, first.textStart + first.text.length));
  assert.deepEqual(hit('retry'), first);
  assert.equal(hit('sent').text, 'Tide [a+3] is 32.');
  assert.equal(hit('report').matchEnd, search.length);
  assert.deepEqual(hit('old'), { origin: 'preview', text: 'short Tide [A+3]…', fullTextChars: 17, textStart: 0, matchStart: 6, matchEnd: 16 });
  assert.doesNotMatch(JSON.stringify(page), /packed|diagnostics|decoy|Opening preview|promptPreview|logicalRequest|materializedReplay/);
  assert.equal(store.listPage({ ...options, search: 'private packed bytes' }).total, 0);
});

test('request matches keep the run list cached across a single lookup until a record changes', async t => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prompt = 'Crossing time. Revised crossing time.';
  for (const id of ['one', 'two', 'three']) {
    await store.create({ id, status: 'running', logicalRequest: { prompt } });
  }
  const search = 'crossing';
  let scans = 0;
  const find = String.prototype.search;
  t.mock.method(String.prototype, 'search', function (pattern) {
    if (this === prompt && pattern.source === search) scans++;
    return find.call(this, pattern);
  });
  const q = { view: 'match', search, limit: 1 };
  const page = store.listPage(q);
  assert.equal(scans, 3);
  const row = page.runs[0];
  const focused = store.listPage({ ...q, runId: row.id, matchStart: row.requestMatch.nextMatchStart });
  assert.equal(focused.total, 1);
  const before = scans;
  const next = store.listPage({ ...q, cursor: page.nextCursor });
  assert.notEqual(next.runs[0].id, row.id);
  assert.equal(scans, before);
  await store.patch(row.id, { logicalRequest: { prompt: 'Updated' } });
  assert.throws(() => store.listPage({ ...q, cursor: page.nextCursor }), /run_cursor_mismatch/);
  assert.ok(scans > before);
});

test('request matches advance through overlapping and distant occurrences independently of run pages', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prompt = '🍀aBaBa (old)' + '🪴'.repeat(300) + 'ABA (corrected)';
  const opts = { view: 'match', search: 'aba', limit: 1 };
  await store.create({ id: 'second', key: 'work', status: 'running', updatedAt: 1, logicalRequest: { prompt: 'aba' } });
  await store.create({ id: 'first', key: 'work', status: 'running', updatedAt: 2, logicalRequest: { prompt } });
  const first = store.listPage(opts);
  assert.equal(first.runs[0].id, 'first');
  assert.equal(first.total, 2);
  assert.ok(first.nextCursor);
  const a = first.runs[0].requestMatch;
  assert.equal(a.matchStart, 2);
  assert.equal(a.nextMatchStart, 4);
  const targeted = { ...opts, runId: 'first', matchStart: a.nextMatchStart };
  const second = store.listPage(targeted);
  assert.equal(second.total, 1);
  assert.equal(second.nextCursor, null);
  const b = second.runs[0].requestMatch;
  assert.equal(b.matchStart, 4);
  assert.equal(b.nextMatchStart, prompt.indexOf('ABA'));
  assert.equal(b.text, a.text);
  const c = store.listPage({ ...targeted, matchStart: b.nextMatchStart, previewChars: 32 }).runs[0].requestMatch;
  assert.equal(c.matchStart, b.nextMatchStart);
  assert.equal(c.nextMatchStart, undefined);
  assert.ok(c.text.includes('ABA (corrected)') && c.text.isWellFormed() && c.text.length <= 32);
  assert.equal(store.listPage({ ...opts, cursor: first.nextCursor }).runs[0].id, 'second');
  for (const changed of [{ matchStart: 1 }, { matchStart: 3 }, { matchStart: 1_000_000 }, { runId: 'second' },
    { runId: 'missing' }, { key: 'other' }, { status: 'success' }, { search: 'absent' }]) {
    const page = store.listPage({ ...targeted, ...changed });
    assert.equal(page.total, 0);
    assert.deepEqual(page.runs, []);
  }
  assert.throws(() => store.listPage({ ...opts, view: 'brief', cursor: first.nextCursor }), /run_cursor_mismatch/);
  const plain = store.listPage({ ...opts, view: 'brief' });
  assert.throws(() => store.listPage({ ...opts, cursor: plain.nextCursor }), /run_cursor_mismatch/);
  for (const changed of [{ view: 'preview' }, { view: 'brief' }, { view: 'summary' }, { runId: undefined },
    { runId: ' first ' }, { matchStart: undefined }, { matchStart: '4' }, { matchStart: -1 }, { matchStart: 4.5 },
    { previewChars: 1 }, { previewChars: 1_000_001 }, { search: undefined }, { cursor: first.nextCursor }]) {
    assert.throws(() => store.listPage({ ...targeted, ...changed }), /invalid_run_filter/);
  }
  assert.throws(() => store.listPage({ view: 'match' }), /invalid_run_filter/);
  assert.throws(() => store.listPage({ ...opts, previewChars: 900 }), /invalid_run_filter/);
});

test('request matches preserve whitespace and reopen a long match with the selected width', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const gap = '\r\n '.repeat(200);
  const prompt = '🐬' + 'Fix' + gap + 'this' + '🐬'.repeat(40) + 'FIX\tthis';
  await store.create({ id: 'run', status: 'running', logicalRequest: { prompt } });
  const opts = { view: 'match', search: 'fix this', flexibleWhitespace: true };
  const a = store.listPage(opts).runs[0].requestMatch;
  assert.equal(a.matchStart, 2);
  assert.equal(a.matchEnd, gap.length + 9);
  assert.equal(a.nextMatchStart, prompt.indexOf('FIX'));
  assert.equal(a.matchTruncated, true);
  assert.equal(a.text, prompt.slice(2, 386));
  const q = { ...opts, runId: 'run', matchStart: a.matchStart, previewChars: 1000 };
  const whole = store.listPage(q).runs[0].requestMatch;
  assert.equal(whole.text, prompt);
  assert.equal(whole.matchTruncated, undefined);
  const end = store.listPage({ ...q, matchStart: a.nextMatchStart }).runs[0].requestMatch;
  assert.equal(prompt.slice(end.matchStart, end.matchEnd), 'FIX\tthis');
  assert.equal(end.nextMatchStart, undefined);
  assert.equal(store.listPage({ ...opts, flexibleWhitespace: false }).total, 0);
});

test('request matches can jump to a one-based occurrence or the last overlapping hit', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prompt = '🦉aBaBa' + '-'.repeat(600) + 'abaBa';
  await store.create({ id: 'main', status: 'running', logicalRequest: { prompt } });
  await store.create({ id: 'other', status: 'running', logicalRequest: { prompt } });
  const select = (occurrence, extra) => store.listPage({ view: 'match', runId: 'main', search: 'aba', occurrence, ...extra });
  for (const [index, matchStart] of [2, 4, 607, 609].entries()) {
    const page = select(index + 1);
    assert.equal(page.total, 1);
    assert.equal(page.runs[0].id, 'main');
    const hit = page.runs[0].requestMatch;
    assert.equal(hit.matchStart, matchStart);
    assert.equal(hit.occurrence, index + 1);
    assert.equal(hit.matchEnd, matchStart + 3);
    assert.equal(hit.text, prompt.slice(hit.textStart, hit.textStart + hit.text.length));
  }
  assert.deepEqual(select('last'), select(4));
  assert.equal(select(5).total, 0);
  assert.equal(select('last', { key: 'different' }).total, 0);
  assert.equal(select('last', { search: 'absent' }).total, 0);
  assert.throws(() => select(2, { matchStart: 4 }), /invalid_run_filter/);
  assert.throws(() => select(2, { runId: undefined }), /invalid_run_filter/);
  for (const invalid of [-1, 0, 1.1, false, null, '1', 'latest', 2 ** 54]) {
    assert.throws(() => select(invalid), /invalid_run_filter/);
  }
  await store.patch('main', { logicalRequest: { prompt: 'A \nA\t\t\tA' } });
  const changed = select('last', { search: 'a a', flexibleWhitespace: true }).runs[0].requestMatch;
  assert.equal(changed.occurrence, 2);
  assert.equal(changed.matchStart, 3);
  assert.equal(changed.matchEnd, 8);
  assert.equal(changed.nextMatchStart, undefined);
});

test('request matches check the complete source for privacy and malformed text before slicing', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const search = 'umbrella';
  for (const [id, prompt] of [['allowed', search], ['hidden', 'https://oaiusercontent.com/fixture'],
    ['broken', '\ud800'], ['irrelevant', 'unused https://oaiusercontent.com/fixture']]) {
    await store.create({ id, status: 'running', logicalRequest: {
      prompt: id === 'allowed' || id === 'irrelevant' ? prompt : prompt + ' '.repeat(600) + search
    }, promptPreview: 'unsafe preview umbrella' });
  }
  const recipient = { kind: 'dot', dotUrl: 'https://chatgpt.com/dots/private' };
  await store.create({
    id: 'dot', kind: 'send', status: 'running', recipient, dotSubmission: initialDotSubmission(),
    dotBinding: { dotUrl: recipient.dotUrl, conversationId: 'private', roomId: 'private-room', peerAeonId: 'private-peer', accountKey: 'private-account' },
    logicalRequest: { recipient, text: search }, promptPreview: search
  });
  const opts = { view: 'match', search };
  const page = store.listPage(opts);
  assert.deepEqual(page.runs.map(r => r.id), ['allowed']);
  assert.deepEqual(page.searchCoverage, { original: 1, previewOnly: 0, unavailable: 3 });
  assert.doesNotMatch(JSON.stringify(page), /fixture|private|unsafe|dot|broken|hidden/);
  const dot = store.listPage({ ...opts, runId: 'dot', matchStart: 0 });
  assert.equal(dot.total, 0);
  assert.deepEqual(dot.searchCoverage, { original: 0, previewOnly: 0, unavailable: 0 });
  await store.patch('allowed', { logicalRequest: { prompt: search + ' https://oaiusercontent.com/fixture' } });
  assert.equal(store.listPage(opts).total, 0);
});

test('request matches and verified answer matches belong to the same filtered run on every page', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  for (const id of ['one', 'two', 'three']) {
    await store.create({ id, status: 'running', logicalRequest: { prompt: id + ' port port' } });
    await store.finalize(id, { status: 'success', completionReceipt: completionReceipt() });
  }
  const reads = [];
  const list = q => store.listAnswerPage({ view: 'match', search: 'port', answerSearch: 'size', limit: 1, ...q }, async run => {
    reads.push(run.id);
    return run.id === 'two' ? 'none' : run.id + ' size=17';
  });
  const first = await list({});
  assert.equal(first.total, 2);
  const last = await list({ cursor: first.nextCursor });
  const hit = last.runs[0];
  assert.notEqual(hit.id, first.runs[0].id);
  assert.equal(hit.requestMatch.text, hit.id + ' port port');
  assert.equal(hit.answerMatch.text, hit.id + ' size=17');
  const q = { runId: hit.id, matchStart: hit.requestMatch.nextMatchStart };
  reads.length = 0;
  const selected = await list(q);
  assert.equal(selected.runs[0].requestMatch.matchStart, q.matchStart);
  assert.deepEqual(reads, [hit.id]);
  assert.equal((await list({ runId: 'two', matchStart: 4 })).total, 0);
  await store.archive(hit.id);
  assert.equal((await list(q)).total, 0);
  assert.equal((await list({ ...q, includeArchived: true })).total, 1);
});

test('flexible whitespace filters requests and verified answers without exposing packed content', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const outputs = ['🌙'.repeat(350) + 'Try \r\n  [a+]X', 'try [a+]x', 'try[a+]x'];
  for (const id of ['0', '1', '2']) {
    await store.create({
      id, status: 'running', logicalRequest: { prompt: id === '1' ? 'Check this' : 'check\n\tthis' },
      materializedReplay: { prompt: 'private\ncontents' }
    });
    await store.finalize(id, { status: 'success', completionReceipt: completionReceipt() });
  }
  const read = async r => outputs[r.id];
  const search = 'Check this';
  const answerSearch = 'try [A+]x';
  assert.equal(store.listPage({ search }).total, 1);
  assert.equal(store.listPage({ search, flexibleWhitespace: true }).total, 3);
  assert.equal(store.listPage({ search: 'private contents', flexibleWhitespace: true }).total, 0);
  assert.equal((await store.listAnswerPage({ answerSearch }, read)).total, 1);
  const result = await store.listAnswerPage({ answerSearch, search, flexibleWhitespace: true }, read);
  assert.equal(result.total, 2);
  assert.equal(result.flexibleWhitespace, true);
  const hit = result.runs.find(r => r.id === '0').answerMatch;
  assert.equal(hit.matchStart, 700);
  assert.equal(hit.matchEnd, outputs[0].length);
  assert.equal(hit.text, outputs[0].slice(hit.textStart));
  assert.ok(hit.text.isWellFormed() && hit.text.includes('Try \r\n  [a+]X'));
  const wide = 'first' + '\t'.repeat(400) + 'last';
  const page = await store.listAnswerPage({ answerSearch: 'first last', flexibleWhitespace: true }, async () => wide);
  assert.equal(page.runs[0].answerMatch.matchTruncated, true);
  assert.equal(page.runs[0].answerMatch.matchEnd, wide.length);
  assert.equal(page.runs[0].answerMatch.text, wide.slice(0, 384));
  // The excerpt ends before a character that would not fit whole.
  const cut = 'first last' + 'x'.repeat(373) + '🌱 and more';
  assert.equal((await store.listAnswerPage({ answerSearch: 'first last' }, async () => cut)).runs[0].answerMatch.text, cut.slice(0, 383));
  for (const invalid of [{ flexibleWhitespace: true }, { search, flexibleWhitespace: 'true' }]) {
    assert.throws(() => store.listPage(invalid), /invalid_run_filter/);
  }
});

test('run search cursors do not cross spacing modes or leak cached matches between them', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  for (const id of ['one', 'two', 'three']) {
    await store.create({ id, status: 'running', logicalRequest: { prompt: 'hello world' } });
    await store.finalize(id, { status: 'success', completionReceipt: completionReceipt() });
  }
  const read = async () => 'hello world';
  for (const list of [
    async q => store.listPage({ search: 'hello world', limit: 1, ...q }),
    async q => store.listAnswerPage({ answerSearch: 'hello world', limit: 1, ...q }, read)
  ]) {
    const literal = await list({});
    const loose = await list({ flexibleWhitespace: true });
    assert.equal(loose.flexibleWhitespace, true);
    assert.notEqual(loose.nextCursor, literal.nextCursor);
    assert.equal((await list({ flexibleWhitespace: false, cursor: literal.nextCursor })).total, 3);
    await assert.rejects(list({ cursor: loose.nextCursor }), /run_cursor_mismatch/);
    await assert.rejects(list({ cursor: literal.nextCursor, flexibleWhitespace: true }), /run_cursor_mismatch/);
  }
});

test('answer search rechecks returned files without rescanning each page, and honors cancellation and archive', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  for (let n = 0; n < 43; n++) {
    const id = 'item-' + n;
    await store.create({ id, status: 'running', kind: 'query' });
    await store.finalize(id, { status: 'success', completionReceipt: completionReceipt() });
  }
  const opts = { answerSearch: 'reading', limit: 6 };
  const calls = [];
  const read = async r => {
    calls.push(r.id);
    return 'reading ' + r.id;
  };
  const first = await store.listAnswerPage(opts, read);
  assert.equal(calls.length, 43);
  const other = await store.listAnswerPage({ answerSearch: 'item', limit: 2 }, read);
  assert.equal(other.total, 43);
  store.listPage({ status: 'active' });
  const beforeNext = calls.length;
  const next = await store.listAnswerPage({ ...opts, cursor: first.nextCursor }, read);
  assert.deepEqual(calls.slice(beforeNext), next.runs.map(r => r.id));
  assert.throws(() => store.listPage(opts), /invalid_run_filter/);
  const cancel = new AbortController();
  const start = calls.length;
  await assert.rejects(store.listAnswerPage(opts, r => {
    cancel.abort();
    return read(r);
  }, cancel.signal), { name: 'AbortError' });
  assert.ok(calls.length - start < 43);
  const target = first.runs[0].id;
  await assert.rejects(store.listAnswerPage(opts, async r => {
    if (r.id === target) await store.archive(target);
    return read(r);
  }), /run_cursor_mismatch/);
  const fresh = await store.listAnswerPage(opts, read);
  assert.equal(fresh.total, 42);
  assert.ok(!fresh.runs.some(r => r.id === target));
});

test('run discovery pages tied timestamps without gaps and refuses a changed selection', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  for (const id of ['left', 'center', 'right', 'old']) {
    await store.create({ id, status: 'running', kind: 'query', key: 'k', startedAt: 10, updatedAt: 20, archivedAt: id === 'old' ? 21 : null });
  }
  const initial = store.listPage({ key: 'k', limit: 2 });
  assert.equal(initial.total, 3);
  assert.equal(initial.activeCount, 3);
  const cursor = initial.nextCursor;
  assert.ok(cursor);
  const next = store.listPage({ key: 'k', limit: 1, cursor });
  assert.equal(next.nextCursor, null);
  assert.deepEqual([...initial.runs, ...next.runs].map(r => r.id).sort(), ['center', 'left', 'right']);
  assert.throws(() => store.listPage({ key: 'k', cursor: 'unknown' }), /run_cursor_mismatch/);
  assert.throws(() => store.listPage({ key: 'k', cursor: '1' + cursor.slice(1) }), /run_cursor_mismatch/);
  for (const changed of [{ includeArchived: true }, { status: 'active' }, { key: 'different' }]) {
    assert.throws(() => store.listPage({ key: 'k', cursor, ...changed }), /run_cursor_mismatch/);
  }
  await store.create({ id: 'new', status: 'running', key: 'k' });
  assert.throws(() => store.listPage({ key: 'k', cursor }), /run_cursor_mismatch/);
  assert.equal(store.listPage({ includeArchived: true }).total, 5);
});

test('run discovery omits replay-derived previews and draft identifiers from older records', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const packed = 'Packed file path: local-only.md';
  for (const [id, prompt] of [['missing', null], ['authored', 'Short original']]) {
    await store.create({
      id, status: 'running', kind: 'query', retryOf: 'first', conversationUrl: 'https://chatgpt.com/c/123',
      logicalRequest: { prompt }, materializedReplay: { prompt: packed }, promptPreview: packed,
      responseDebug: { version: 1, providerMessageId: 'draft' }
    });
    await store.finalize(id, {
      status: 'success', completionReceipt: completionReceipt(),
      degradedFrom: { modeIntent: 'extended-pro' },
      outputManifest: { transcript: { state: 'ready' }, captureNotes: { sourcesComplete: false } }
    });
  }
  const preview = store.listPage({ view: 'preview' });
  assert.doesNotMatch(JSON.stringify(preview), /local-only|draft/);
  assert.doesNotMatch(JSON.stringify(store.listPage({ view: 'summary' })), /local-only/);
  assert.equal(preview.runs.find(r => r.id === 'authored').promptPreview, 'Short original');
  assert.equal(preview.runs.find(r => r.id === 'missing').promptPreview, undefined);
  assert.ok(preview.runs.every(r => !r.turnId && r.modeDowngraded && r.sourcesIncomplete));
  const absent = store.listPage({ search: 'local-only' });
  assert.equal(absent.total, 0);
  assert.deepEqual(absent.searchCoverage, { original: 1, previewOnly: 0, unavailable: 1 });
});

test('run discovery rechecks revised records between pages and isolates returned data', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const filter = { search: 'same phrase', limit: 1 };
  for (const id of ['a', 'b', 'c']) {
    await store.create({ id, status: 'running', updatedAt: id.charCodeAt(0), logicalRequest: { prompt: 'same phrase' } });
  }
  const first = store.listPage(filter);
  first.searchCoverage.original = 0;
  first.runs[0].status = 'success';
  const next = store.listPage({ ...filter, cursor: first.nextCursor });
  assert.equal(next.runs[0].id, 'b');
  assert.equal(next.searchCoverage.original, 3);
  assert.equal(store.listPage(filter).runs[0].status, 'running');
  await store.patch('a', { phase: 'waiting' });
  assert.throws(() => store.listPage({ ...filter, cursor: first.nextCursor }), /run_cursor_mismatch/);
  const moved = store.listPage(filter);
  assert.equal(moved.runs[0].id, 'a');
  await store.finalize('a', { status: 'success', completionReceipt: completionReceipt() });
  assert.equal(store.listPage(filter).activeCount, 2);
  await store.archive('a');
  assert.throws(() => store.listPage({ ...filter, cursor: moved.nextCursor }), /run_cursor_mismatch/);
  assert.equal(store.listPage(filter).total, 2);
});

test('run-store: create, patch, finalize, and archive lifecycle', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-'));
  const store = createRunStore(stateDir);
  await store.load();

  const created = await store.create({
    id: 'run-1',
    kind: 'query',
    source: 'mcp',
    status: 'running',
    phase: 'preparing_context',
    promptPreview: 'summarize repo',
    startedAt: Date.now(),
    logicalRequest: { prompt: 'Summarize this repo.' },
    materializedReplay: { prompt: 'Summarize this repo.', attachments: [] }
  });
  assert.equal(created.id, 'run-1');
  assert.equal(created.status, 'running');

  const slotPatched = await store.patch('run-1', {
    providerSlot: { status: 'leased', leaseId: 'lease-1', runId: 'run-1', acquiredAt: 123 }
  });
  assert.equal(slotPatched.providerSlot.status, 'leased');
  assert.equal(slotPatched.providerSlot.leaseId, 'lease-1');

  const patched = await store.patch('run-1', { status: 'blocked', blocked: true, blockedKind: 'login' });
  assert.equal(patched.status, 'blocked');
  assert.equal(patched.blocked, true);
  assert.equal(patched.blockedKind, 'login');

  const finalized = await store.finalize('run-1', { status: 'success', detail: 'Done.', conversationUrl: 'https://chatgpt.com/c/abc', completionReceipt: completionReceipt() });
  assert.equal(finalized.status, 'success');
  assert.equal(typeof finalized.finishedAt, 'number');
  assert.equal(finalized.conversationUrl, 'https://chatgpt.com/c/abc');

  const archived = await store.archive('run-1');
  assert.equal(typeof archived.archivedAt, 'number');

  const listed = store.list({ includeArchived: true });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, 'run-1');
  assert.equal('logicalRequest' in listed[0], false);
  assert.equal('materializedReplay' in listed[0], false);
});

test('restart recovery identifies a poll without advertising it as a final answer', async t => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-recovered-reply-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  for (const id of ['known', 'poll-only']) {
    await store.create({ id, key: 'work', kind: 'query', status: 'running' });
    await store.finalize(id, {
      status: 'success', completionReceipt: completionReceipt(), conversationUrl: 'https://chatgpt.com/c/test',
      outputManifest: { transcript: { state: 'pending', ...(id === 'known' ? { providerMessageId: 'final' } : {}) } },
      responseDebug: { version: 1, providerMessageId: 'draft' }
    });
  }
  const restarted = createRunStore(stateDir);
  await restarted.load();
  const service = createRunTranscripts({
    runStore: restarted,
    transcriptSync: {
      resolveSource: async () => ({ status: 'resolved', source: { id: 'source' } }),
      sync: async () => ({ outcome: { kind: 'complete', snapshot: {} } }),
      inspectSnapshot: async () => ({ turnIds: ['draft', 'final'], snapshotPath: '/fixture/chat.json' })
    }
  });
  await service.reconcilePendingTranscripts();
  await restarted.load();
  const rows = restarted.listPage().runs;
  assert.equal(rows.find(r => r.id === 'known').turnId, 'provider:final');
  assert.equal(rows.find(r => r.id === 'poll-only').turnId, undefined);
  const saved = restarted.get('poll-only').outputManifest.transcript;
  assert.equal(saved.snapshotPath, '/fixture/chat.json');
  assert.equal(saved.providerMessageIdFromPoll, true);
});

test('run previews keep the last complete character before the ellipsis', async () => {
  const store = createRunStore('/unused', { writeFile: async () => {} });
  const prefix = 'x'.repeat(138);
  const logicalRequest = { prompt: prefix + '🦉on the trail' };
  await store.create({ id: 'retry', status: 'running', kind: 'query', retryOf: 'first', logicalRequest });
  await store.create({ id: 'saved', status: 'running', kind: 'send',
    logicalRequest: { text: logicalRequest.prompt }, promptPreview: logicalRequest.prompt.slice(0, 139) + '…' });
  for (const view of ['preview', 'summary']) {
    assert.deepEqual(store.listPage({ view }).runs.map(r => r.promptPreview), [prefix + '…', prefix + '…']);
  }
});

test('transcript recovery checks the saved answer even beyond the recent-run list', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-pending-answers-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  const url = 'https://chatgpt.com/c/recover-answer';
  const pending = { state: 'pending' };
  for (const [id, transcript] of [
    ['older', { ...pending, providerMessageId: 'reply' }],
    ['missing', { ...pending, providerMessageId: null }],
    ['legacy', pending]
  ]) {
    await store.create({ id, kind: 'query', key: 'thread', status: 'running' });
    await store.finalize(id, {
      status: 'success', conversationUrl: url, completionReceipt: completionReceipt(),
      outputManifest: { transcript },
      responseDebug: { version: 1, providerMessageId: id === 'older' ? 'stale' : 'reply' }
    });
  }
  const recent = { ...store.get('older'), updatedAt: Date.now() + 1_000, outputManifest: {} };
  for (let i = 0; i < 200; ++i) {
    const id = `recent-${i}`;
    await fs.writeFile(path.join(stateDir, 'runs', id + '.json'), JSON.stringify({ ...recent, id }));
  }
  const restarted = createRunStore(stateDir);
  await restarted.load();
  assert.equal(restarted.list({ limit: 200 }).length, 200);
  assert.ok(restarted.list({ limit: 200 }).every(({ id }) => id.startsWith('recent-')));
  const service = createRunTranscripts({
    runStore: restarted,
    transcriptSync: {
      resolveSource: async () => ({ status: 'resolved', source: { id: 'source' } }),
      sync: async () => ({ outcome: { kind: 'complete', snapshot: {} } }),
      inspectSnapshot: async () => ({ turnIds: ['reply'], snapshotPath: '/fixture/snapshot.json' })
    }
  });
  await service.reconcilePendingTranscripts();
  for (const id of ['older', 'legacy']) {
    const run = await service.awaitRunTranscriptTerminal(id);
    assert.equal(run.outputManifest.transcript.state, 'ready', id);
    assert.equal(run.outputManifest.transcript.providerMessageId, 'reply');
  }
  const missing = await service.awaitRunTranscriptTerminal('missing');
  assert.equal(missing.outputManifest.transcript.reason, 'answer_turn_unverified');
});

test('run-store: load hydrates index from per-run files', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-load-'));
  const storeA = createRunStore(stateDir);
  await storeA.load();
  await storeA.create({
    id: 'run-2',
    kind: 'query',
    source: 'http',
    status: 'error',
    detail: 'timeout_waiting_for_response',
    promptPreview: 'long prompt',
    startedAt: Date.now()
  });

  const storeB = createRunStore(stateDir);
  await storeB.load();
  const got = storeB.get('run-2');
  assert.equal(got?.id, 'run-2');
  assert.equal(got?.status, 'error');
});

test('run-store: load preserves proofless legacy success as explicit unverified history', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-legacy-unverified-'));
  const dir = path.join(stateDir, 'runs');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'legacy-query.json'), JSON.stringify({
    id: 'legacy-query',
    kind: 'query',
    status: 'success',
    phase: 'completed',
    startedAt: 1,
    updatedAt: 2,
    finishedAt: 2
  }));
  await fs.writeFile(path.join(dir, 'wrong-research.json'), JSON.stringify({
    id: 'wrong-research',
    kind: 'research',
    status: 'success',
    phase: 'completed',
    startedAt: 1,
    updatedAt: 2,
    finishedAt: 2,
    completionReceipt: completionReceipt('assistant-response')
  }));
  await fs.writeFile(path.join(dir, 'verified-query.json'), JSON.stringify({
    id: 'verified-query',
    kind: 'query',
    status: 'success',
    phase: 'completed',
    startedAt: 1,
    updatedAt: 2,
    finishedAt: 2,
    completionReceipt: completionReceipt('assistant-response')
  }));
  await fs.writeFile(path.join(dir, 'case-research.json'), JSON.stringify({
    id: 'case-research',
    kind: 'Research',
    status: 'SUCCESS',
    phase: 'completed',
    startedAt: 1,
    updatedAt: 2,
    finishedAt: 2
  }));

  const store = createRunStore(stateDir);
  await store.load();
  const legacyQuery = store.get('legacy-query');
  const wrongResearch = store.get('wrong-research');
  assert.equal(legacyQuery.status, 'unverified');
  assert.equal(legacyQuery.phase, 'unverified');
  assert.equal(legacyQuery.completionReceipt, null);
  assert.deepEqual(legacyQuery.completionVerification, {
    status: 'legacy-unverified',
    legacyStatus: 'success',
    reason: 'missing_completion_receipt'
  });
  assert.equal(wrongResearch.status, 'unverified');
  assert.equal(wrongResearch.completionReceipt, null);
  assert.equal(wrongResearch.completionVerification.reason, 'completion_receipt_kind_mismatch');
  assert.equal(store.get('verified-query').status, 'success');
  assert.equal(store.get('verified-query').completionVerification, null);
  assert.equal(store.get('case-research').kind, 'research');
  assert.equal(store.get('case-research').status, 'unverified');
  assert.equal(store.get('case-research').completionVerification.reason, 'missing_completion_receipt');
  assert.equal(store.list({ includeArchived: true }).length, 4);

  const archived = await store.archive('legacy-query');
  assert.equal(archived.status, 'unverified');
  assert.equal(typeof archived.archivedAt, 'number');
  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  assert.equal(reloaded.get('legacy-query').status, 'unverified');
});

test('run-store: case-variant output kinds cannot bypass modern receipt enforcement', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-case-kind-'));
  const store = createRunStore(stateDir);
  await store.load();
  await assert.rejects(() => store.create({
    id: 'modern-upper-query',
    kind: 'QUERY',
    status: 'success'
  }), /missing_completion_receipt/);
});

test('run-store: response diagnostics persist as an exact content-free summary', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-response-debug-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({
    id: 'run-response-debug',
    kind: 'query',
    status: 'running',
    responseDebug: {
      version: 1,
      softDeadlineMs: 1_000,
      reconcileGraceMs: 500,
      hardDeadlineMs: 1_500,
      elapsedMs: 1_200,
      count: 0,
      stop: true,
      sendFound: false,
      pageTextChanged: true,
      preSendPageTextChars: 46_000,
      pageTextChars: 69_682,
      textPreview: 'PRIVATE RESPONSE TEXT',
      currentUrl: 'https://chatgpt.com/c/private'
    }
  });
  await store.finalize('run-response-debug', { status: 'error', detail: 'hard deadline', failure: { step: 'wait', code: 'response_reconcile_timeout', submission: 'submitted' } });

  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const summary = reloaded.getSummary('run-response-debug');
  assert.equal(summary.responseDebug.version, 1);
  assert.equal(summary.responseDebug.hardDeadlineMs, 1_500);
  assert.equal(summary.responseDebug.stop, true);
  assert.equal(summary.responseDebug.preSendPageTextChars, 46_000);
  assert.equal(summary.responseDebug.pageTextChars, 69_682);
  assert.equal('textPreview' in summary.responseDebug, false);
  assert.equal('currentUrl' in summary.responseDebug, false);
  assert.equal(JSON.stringify(summary).includes('PRIVATE RESPONSE TEXT'), false);
});

test('run-store: response diagnostics never coerce malformed boundary values', () => {
  assert.equal(parseResponseDebug({ version: '1', elapsedMs: 10 }), null);
  const parsed = parseResponseDebug({
    version: 1,
    elapsedMs: '10',
    count: null,
    stopCount: false,
    hardDeadlineMs: 20,
    stop: true,
    freshStopCount: 1,
    pageTextChars: 'many',
    preSendPageTextChars: -5,
    providerMessageId: 42,
    preSendProviderMessageId: ''
  });
  assert.equal(parsed.elapsedMs, null);
  assert.equal(parsed.count, null);
  assert.equal(parsed.stopCount, null);
  assert.equal(parsed.hardDeadlineMs, 20);
  assert.equal(parsed.stop, true);
  assert.equal(parsed.freshStopCount, 1);
  assert.equal(parsed.pageTextChars, null);
  assert.equal(parsed.preSendPageTextChars, null);
  assert.equal(parsed.providerMessageId, null);
  assert.equal(parsed.preSendProviderMessageId, null);
  const withIds = parseResponseDebug({
    version: 1,
    providerMessageId: 'msg-new',
    preSendProviderMessageId: 'msg-old'
  });
  assert.equal(withIds.providerMessageId, 'msg-new');
  assert.equal(withIds.preSendProviderMessageId, 'msg-old');
  const replaced = parseResponseDebug({
    version: 1,
    replyMessageIds: ['msg-draft', 'msg-final'],
    replacedReplyReload: 'reloaded'
  });
  assert.deepEqual(replaced.replyMessageIds, ['msg-draft', 'msg-final']);
  assert.equal(replaced.replacedReplyReload, 'reloaded');
  assert.equal(parseResponseDebug({ version: 1, replyMessageIds: ['msg-draft', 7] }).replyMessageIds, null);
  assert.equal(parseResponseDebug({ version: 1, replyMessageIds: 'msg-draft' }).replyMessageIds, null);
});

test('run-store: response recovery accepts only content-free closed evidence', () => {
  assert.deepEqual(parseResponseRecovery({
    status: 'partial',
    reason: 'conversation_generation_active',
    assistantCount: 2,
    advanced: false,
    text: 'PRIVATE RESPONSE TEXT'
  }), {
    status: 'partial',
    reason: 'conversation_generation_active',
    assistantCount: 2,
    advanced: false
  });
  assert.equal(parseResponseRecovery({ status: 'future', reason: 'unknown' }), null);
  assert.equal(parseResponseRecovery({ status: 'error', reason: 'private response text' }), null);
});

test('run-store: finalize is exact-once for terminal state', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-finalize-'));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({
    id: 'run-3',
    kind: 'query',
    source: 'ui',
    status: 'running',
    startedAt: Date.now()
  });

  const first = await store.finalize('run-3', { status: 'stopped', detail: 'user_stop', failure: { step: 'wait', code: 'query_aborted', submission: 'submitted' } });
  const second = await store.finalize('run-3', { status: 'success', detail: 'should_not_replace', completionReceipt: completionReceipt() });

  assert.equal(first.status, 'stopped');
  assert.equal(second.status, 'stopped');
  assert.equal(second.detail, 'user_stop');
  assert.equal(second.finishedAt, first.finishedAt);
});

test('run-store: failed mode reads are kept as bounded reason-and-text pairs, at most three', () => {
  for (const value of [undefined, null, 'conversation_body_unreadable', {}, [], [{ reason: 'Not A Code' }], [{ detail: 'no reason' }], [['conversation_body_unreadable']]]) {
    assert.equal(parseModeReadFailures(value), null);
  }
  assert.deepEqual(parseModeReadFailures([{ reason: 'conversation_body_unreadable', detail: 'No resource with given identifier found', extra: 'dropped' }]), [
    { reason: 'conversation_body_unreadable', detail: 'No resource with given identifier found' }
  ]);
  assert.deepEqual(
    parseModeReadFailures([
      { reason: 'private response text', detail: 'x' },
      { reason: 'conversation_response_status_503', detail: 7 },
      null,
      { reason: 'page_reload_failed', detail: `${'z'.repeat(250)}\u0000` },
      { reason: 'conversation_body_timeout' },
      { reason: 'conversation_body_unreadable', detail: 'a fourth usable entry' }
    ]),
    [
      { reason: 'conversation_response_status_503', detail: null },
      { reason: 'page_reload_failed', detail: 'z'.repeat(200) },
      { reason: 'conversation_body_timeout', detail: null }
    ]
  );
});

test('run-store: archive metadata cannot reopen or rewrite a terminal run', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-archive-terminal-'));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({ id: 'run-archive-terminal', kind: 'query', status: 'running' });
  const terminal = await store.finalize('run-archive-terminal', {
    status: 'success',
    detail: 'original',
    completionReceipt: completionReceipt()
  });
  const attemptedRewrite = await store.patch('run-archive-terminal', {
    archivedAt: Date.now(),
    status: 'error',
    detail: 'rewritten',
    completionReceipt: null
  });

  assert.equal(attemptedRewrite.status, 'success');
  assert.equal(attemptedRewrite.detail, 'original');
  assert.deepEqual(attemptedRewrite.completionReceipt, terminal.completionReceipt);
  assert.equal(attemptedRewrite.archivedAt, null);

  const archived = await store.archive('run-archive-terminal');
  assert.equal(archived.status, 'success');
  assert.equal(archived.detail, 'original');
  assert.deepEqual(archived.completionReceipt, terminal.completionReceipt);
  assert.equal(typeof archived.archivedAt, 'number');
});

test('run-store: a mode recheck moves only a finished unverified mode to observed, once', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-mode-recheck-'));
  const store = createRunStore(stateDir);
  await store.load();
  const evidence = { source: 'response_metadata', conversationId: 'c1', providerMessageId: 'answer', modelSlug: 'gpt-5-6-pro', resolvedModelSlug: null, requestedModelSlug: null };
  const recheck = (overrides = {}) => ({
    label: 'Response received',
    modeFields: {
      modeUsed: 'extended-pro',
      degradedFrom: null,
      responseModeEvidence: evidence,
      modeVerification: 'observed',
      modeVerificationReason: null,
      modeRecheck: { checkedAt: '2026-11-03T00:00:00.000Z', completionReason: 'conversation_response_not_seen' },
      ...overrides
    }
  });
  const unverifiedManifest = { responsePath: '/tmp/response.md', modeUsed: null, modeVerification: 'unverified', modeVerificationReason: 'conversation_response_not_seen', responseModeEvidence: null, transcript: { state: 'ready' } };

  await store.create({ id: 'running', kind: 'query', status: 'running', outputManifest: unverifiedManifest });
  const stillRunning = await store.recordModeRecheck('running', recheck());
  assert.equal(stillRunning.modeUsed, null);
  assert.equal(stillRunning.outputManifest.modeVerification, 'unverified');

  await store.create({ id: 'finished', kind: 'query', status: 'running' });
  const finished = await store.finalize('finished', { status: 'success', label: 'Response received (mode unverified)', modeIntent: 'extended-pro', outputManifest: unverifiedManifest, completionReceipt: completionReceipt() });
  const rechecked = await store.recordModeRecheck('finished', recheck());
  assert.equal(rechecked.status, 'success');
  assert.equal(rechecked.finishedAt, finished.finishedAt);
  assert.deepEqual(rechecked.completionReceipt, finished.completionReceipt);
  assert.equal(rechecked.label, 'Response received');
  assert.equal(rechecked.modeUsed, 'extended-pro');
  assert.deepEqual(rechecked.outputManifest, {
    ...unverifiedManifest,
    modeUsed: 'extended-pro',
    degradedFrom: null,
    responseModeEvidence: evidence,
    modeVerification: 'observed',
    modeVerificationReason: null,
    modeRecheck: { checkedAt: '2026-11-03T00:00:00.000Z', completionReason: 'conversation_response_not_seen' }
  });

  const second = await store.recordModeRecheck('finished', recheck({ modeUsed: 'thinking', degradedFrom: { modeIntent: 'extended-pro' } }));
  assert.equal(second.revision, rechecked.revision);
  assert.equal(second.modeUsed, 'extended-pro');
  await assert.rejects(store.recordModeRecheck('finished', recheck({ responseModeEvidence: null })), /mode_recheck_evidence_required/);

  const restarted = createRunStore(stateDir);
  await restarted.load();
  assert.equal(restarted.get('finished').outputManifest.modeVerification, 'observed');
});

test('run-store: terminal success cannot retain an in-flight phase', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-terminal-phase-'));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({
    id: 'run-terminal-phase',
    kind: 'query',
    source: 'mcp',
    status: 'running',
    phase: 'waiting_for_response',
    startedAt: Date.now()
  });

  const finalized = await store.finalize('run-terminal-phase', {
    status: 'success',
    detail: 'done',
    completionReceipt: completionReceipt()
  });

  assert.equal(finalized.status, 'success');
  assert.equal(finalized.phase, 'completed');

  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'run-terminal-phase.json'), 'utf8'));
  assert.equal(persisted.status, 'success');
  assert.equal(persisted.phase, 'completed');
});

test('run-store: stale in-flight runs can be finalized after restart', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-stale-'));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({
    id: 'run-stale',
    kind: 'query',
    source: 'mcp',
    status: 'running',
    phase: 'waiting_for_response',
    startedAt: Date.now()
  });

  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const finalized = await reloaded.finalizeStaleRunning({
    status: 'stopped',
    detail: 'Interrupted by restart.'
  });

  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].status, 'stopped');
  assert.equal(finalized[0].phase, 'stopped');
  assert.equal(finalized[0].detail, 'Interrupted by restart.');
  assert.equal(typeof finalized[0].finishedAt, 'number');
  assert.equal(finalized[0].stopRequested, true);
  assert.equal(typeof finalized[0].stopRequestedAt, 'number');
});

test('run-store: interrupted restart does not invent a stop request timestamp', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-interrupted-'));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({
    id: 'run-interrupted',
    kind: 'query',
    source: 'mcp',
    status: 'running',
    phase: 'waiting_for_response',
    startedAt: Date.now()
  });

  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const [interrupted] = await reloaded.finalizeStaleRunning({
    status: 'interrupted',
    detail: 'Interrupted by Agentify Desktop restart.'
  });

  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.stopRequested, false);
  assert.equal(interrupted.stopRequestedAt, null);
});

test('run-store: interrupted restart preserves prior stop request evidence', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-interrupted-stop-'));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({
    id: 'run-interrupted-stop',
    kind: 'query',
    source: 'mcp',
    status: 'running',
    phase: 'reconciling_response',
    stopRequested: true,
    stopRequestedAt: 123,
    startedAt: 100
  });

  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const [interrupted] = await reloaded.finalizeStaleRunning({
    status: 'interrupted',
    detail: 'Interrupted by Agentify Desktop restart.'
  });

  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.stopRequested, true);
  assert.equal(interrupted.stopRequestedAt, 123);
});

test('run-store: interrupted restart preserves every partial stop evidence shape verbatim', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-interrupted-stop-shapes-'));
  const store = createRunStore(stateDir);
  await store.load();
  const cases = [
    { id: 'false-null', stopRequested: false, stopRequestedAt: null },
    { id: 'true-null', stopRequested: true, stopRequestedAt: null },
    { id: 'false-time', stopRequested: false, stopRequestedAt: 123 },
    { id: 'true-time', stopRequested: true, stopRequestedAt: 456 }
  ];
  for (const item of cases) {
    await store.create({
      id: item.id,
      kind: 'query',
      status: 'running',
      stopRequested: item.stopRequested,
      stopRequestedAt: item.stopRequestedAt,
      startedAt: 100
    });
  }

  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const interrupted = await reloaded.finalizeStaleRunning({ status: 'interrupted' });
  const byId = new Map(interrupted.map((run) => [run.id, run]));
  for (const item of cases) {
    assert.equal(byId.get(item.id).stopRequested, item.stopRequested, item.id);
    assert.equal(byId.get(item.id).stopRequestedAt, item.stopRequestedAt, item.id);
  }
});

test('run-store: queued writes keep finalized runs terminal on disk', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-queue-'));
  let writeCount = 0;
  const store = createRunStore(stateDir, {
    writeFile: async (filePath, data) => {
      writeCount += 1;
      if (writeCount === 2) await new Promise((resolve) => setTimeout(resolve, 25));
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, data, 'utf8');
    }
  });
  await store.load();
  await store.create({
    id: 'run-4',
    kind: 'query',
    source: 'http',
    status: 'running',
    startedAt: Date.now()
  });

  await Promise.all([
    store.patch('run-4', { phase: 'waiting_for_response', status: 'running' }),
    store.finalize('run-4', { status: 'success', detail: 'done', completionReceipt: completionReceipt() })
  ]);

  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'run-4.json'), 'utf8'));
  assert.equal(persisted.status, 'success');
  assert.equal(persisted.detail, 'done');
  assert.equal(typeof persisted.finishedAt, 'number');
});

test('run-store: revisions publish only after durable writes and support multiple listeners', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-revisions-'));
  const store = createRunStore(stateDir);
  await store.load();
  const seenA = [];
  const seenB = [];
  const unsubscribeA = store.subscribe((run) => seenA.push(run.revision));
  const unsubscribeB = store.subscribe((run) => seenB.push(run.revision));
  const created = await store.create({ id: 'run-revision', kind: 'query', status: 'running' });
  const patched = await store.patch('run-revision', { phase: 'waiting_for_response' });
  unsubscribeA();
  await store.finalize('run-revision', { status: 'interrupted', failure: { step: 'wait', code: 'interrupted_by_restart', submission: 'unknown' } });
  unsubscribeB();

  assert.deepEqual([created.revision, patched.revision], [1, 2]);
  assert.deepEqual(seenA, [1, 2]);
  assert.deepEqual(seenB, [1, 2, 3]);
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'run-revision.json'), 'utf8'));
  assert.equal(persisted.revision, 3);
});

test('run-store: failed persistence publishes no transition and leaves memory unchanged', async () => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-write-failure-'));
  let fail = false;
  const store = createRunStore(stateDir, {
    writeFile: async (filePath, data) => {
      if (fail) throw new Error('disk_full');
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await fs.writeFile(filePath, data, 'utf8');
    }
  });
  await store.load();
  await store.create({ id: 'run-write-failure', kind: 'query', status: 'running' });
  const seen = [];
  store.subscribe((run) => seen.push(run.revision));
  fail = true;
  await assert.rejects(() => store.patch('run-write-failure', { phase: 'waiting_for_response' }), /disk_full/);
  assert.equal(store.get('run-write-failure').revision, 1);
  assert.equal(store.get('run-write-failure').phase, null);
  assert.deepEqual(seen, []);
});

test('run-store: researchMeta persists, merges on patch, and stays out of list summaries', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-research-'));
  t.after(async () => {
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const store = createRunStore(stateDir);
  await store.load();

  await store.create({
    id: 'run-research-1',
    kind: 'research',
    source: 'mcp',
    status: 'running',
    phase: 'exporting_output',
    startedAt: Date.now(),
    promptPreview: 'deep research',
    researchMeta: {
      activation: {
        requested: true,
        activated: true,
        error: null,
        tabId: 't-research',
        conversationUrl: 'https://chatgpt.com/c/research-1'
      },
      outputManifest: {
        dir: '/tmp/research-output',
        responsePath: '/tmp/research-output/response.md',
        exportedMarkdownPath: '/tmp/research-output/export.md',
        files: [{ id: 'artifact-1', path: '/tmp/research-output/response.md', name: 'response.md' }]
      }
    }
  });

  const full = store.get('run-research-1');
  assert.equal(full?.researchMeta?.activation?.activated, true);
  assert.equal(full?.researchMeta?.outputManifest?.responsePath, '/tmp/research-output/response.md');

  await store.patch('run-research-1', {
    researchMeta: {
      outputManifest: {
        responsePath: '/tmp/research-output/final-response.md'
      }
    }
  });

  const patched = store.get('run-research-1');
  assert.equal(patched?.researchMeta?.activation?.activated, true);
  assert.equal(patched?.researchMeta?.outputManifest?.responsePath, '/tmp/research-output/final-response.md');
  assert.equal(patched?.researchMeta?.outputManifest?.exportedMarkdownPath, '/tmp/research-output/export.md');

  await store.finalize('run-research-1', { status: 'success', completionReceipt: completionReceipt('research-report') });

  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const fromDisk = reloaded.get('run-research-1');
  assert.equal(fromDisk?.researchMeta?.activation?.activated, true);
  assert.equal(fromDisk?.researchMeta?.outputManifest?.responsePath, '/tmp/research-output/final-response.md');

  const listed = store.list({ includeArchived: true });
  assert.equal(listed.length, 1);
  assert.equal('researchMeta' in listed[0], false);

  const summary = store.getSummary('run-research-1', { includeResearchMeta: true });
  assert.equal('logicalRequest' in summary, false);
  assert.equal('materializedReplay' in summary, false);
  assert.equal(summary.researchMeta.activation.activated, true);
  assert.equal(summary.researchMeta.activation.debug, undefined);
  assert.equal(summary.researchMeta.outputManifest.responsePath, '/tmp/research-output/final-response.md');
});

test('run-store: finishing a run writes its failure exactly when it ends error, stopped or interrupted', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-failure-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  await store.load();
  const failure = { step: 'send', code: 'send_not_triggered', submission: 'unknown' };
  for (const status of ['error', 'stopped', 'interrupted']) {
    await store.create({ id: `no-failure-${status}`, kind: 'query', status: 'running' });
    await assert.rejects(store.finalize(`no-failure-${status}`, { status }), /missing_run_failure/);
    assert.equal(store.get(`no-failure-${status}`).finishedAt, null);
    const finished = await store.finalize(`no-failure-${status}`, { status, failure });
    assert.deepEqual(finished.failure, failure);
  }
  await store.create({ id: 'success-with-failure', kind: 'query', status: 'running' });
  await assert.rejects(
    store.finalize('success-with-failure', { status: 'success', completionReceipt: completionReceipt(), failure }),
    /run_failure_requires_failed_status/
  );
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'no-failure-error.json'), 'utf8'));
  assert.deepEqual(persisted.failure, failure);
});

test('run-store: an old failed record with no failure loads and reads as not recorded', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-old-failure-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(stateDir, 'runs'), { recursive: true });
  const old = { id: 'old-error', kind: 'query', status: 'error', phase: 'failed', label: 'Prompt not sent', startedAt: 100, updatedAt: 200, finishedAt: 200 };
  await fs.writeFile(path.join(stateDir, 'runs', 'old-error.json'), JSON.stringify(old));
  const store = createRunStore(stateDir);
  await store.load();
  assert.equal(store.get('old-error').failure, null);
  assert.equal('failure' in store.getSummary('old-error'), false);
  assert.equal(store.get('old-error').label, 'Prompt not sent');
  // Archiving it is not finishing it, so the missing record does not block it.
  const archived = await store.archive('old-error');
  assert.equal(typeof archived.archivedAt, 'number');
  assert.equal(archived.failure, null);
  assert.deepEqual(store.countFailures(), { explained: 0, unregistered: 0, notRecorded: 1 });
});

test('run-store: a record loaded with an unknown step reads as unregistered_failure and still loads', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-unknown-step-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  await fs.mkdir(path.join(stateDir, 'runs'), { recursive: true });
  await fs.writeFile(path.join(stateDir, 'runs', 'newer-app.json'), JSON.stringify({
    id: 'newer-app', kind: 'query', status: 'error', phase: 'failed', startedAt: 100, updatedAt: 200, finishedAt: 200,
    failure: { step: 'teleport', code: 'send_not_triggered', submission: 'unknown' }
  }));
  const store = createRunStore(stateDir);
  await store.load();
  assert.deepEqual(store.get('newer-app').failure, {
    step: null,
    code: 'unregistered_failure',
    submission: 'unknown',
    detail: 'send_not_triggered step=teleport'
  });
  assert.deepEqual(store.countFailures(), { explained: 0, unregistered: 1, notRecorded: 0 });
});

test('run-store: restart recovery writes the failure from the run\'s last live phase', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-restart-failure-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  await store.load();
  // Cut off before any gesture that can send: the record still holds the
  // `not-submitted` it was created with, since `unknown` is saved before a
  // gesture.
  await store.create({ id: 'live-at-navigate', kind: 'query', status: 'running', phase: 'resuming_conversation' });
  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  const [interrupted] = await reloaded.finalizeStaleRunning({ status: 'interrupted', detail: 'Interrupted by Agentify Desktop restart.' });
  const failure = { step: 'navigate', code: 'interrupted_by_restart', submission: 'not-submitted' };
  assert.equal(interrupted.phase, 'interrupted');
  assert.deepEqual(interrupted.failure, failure);
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'live-at-navigate.json'), 'utf8'));
  assert.deepEqual(persisted.failure, failure);
});

test('run-store: a new run is created at not-submitted whatever the caller passed, and a Dot run keeps its own checkpoint', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-submission-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  await store.load();
  const created = await store.create({ id: 'fresh-run', kind: 'query', status: 'running', submission: 'submitted' });
  assert.equal(created.submission, 'not-submitted');
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'fresh-run.json'), 'utf8'));
  assert.equal(persisted.submission, 'not-submitted');
  // The failure line carries it for a failed run; a summary does not.
  assert.equal('submission' in store.getSummary('fresh-run'), false);
  const recipient = { kind: 'dot', dotUrl: 'https://chatgpt.com/dots/fixture-conversation' };
  const dot = await store.create({ id: 'dot-run', kind: 'send', status: 'running', recipient, dotSubmission: initialDotSubmission(), logicalRequest: { recipient, prompt: 'fixture' } });
  assert.equal(dot.submission, null);
  assert.equal((await store.patch('dot-run', { submission: 'unknown' })).submission, null);
});

test('run-store: a run keeps the destination it was created with, through every later write and a restart', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-destination-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  await store.load();
  const destination = { kind: 'conversation', url: 'https://chatgpt.com/c/first' };
  const elsewhere = { kind: 'conversation', url: 'https://chatgpt.com/c/other' };
  const failure = { step: 'send', code: 'send_not_triggered', submission: 'not-submitted' };
  await store.create({ id: 'aimed', kind: 'query', status: 'running', destination, conversationUrl: destination.url });
  await store.create({ id: 'unknown', kind: 'query', status: 'running' });
  for (const id of ['aimed', 'unknown']) {
    await store.patch(id, { destination: elsewhere, conversationUrl: elsewhere.url });
    await store.finalize(id, { status: 'error', failure, destination: elsewhere, conversationUrl: null });
    await store.archive(id);
  }
  const reopened = createRunStore(stateDir);
  await reopened.load();
  assert.deepEqual(reopened.get('aimed').destination, destination);
  assert.equal(reopened.get('unknown').destination, null);

  // The address decides the kind, whatever a record says.
  await store.create({ id: 'mislabelled', kind: 'query', status: 'running', destination: { kind: 'new-chat', url: elsewhere.url } });
  assert.deepEqual(store.get('mislabelled').destination, elsewhere);
});

test('run-store: the recorded submission never decreases', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-submission-rises-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  await store.load();
  await store.create({ id: 'rising', kind: 'query', status: 'running' });
  assert.equal((await store.patch('rising', { submission: 'unknown' })).submission, 'unknown');
  assert.equal((await store.patch('rising', { submission: 'not-submitted' })).submission, 'unknown');
  assert.equal((await store.patch('rising', { submission: 'submitted' })).submission, 'submitted');
  // A late write of a weaker state, or a write that names none, keeps it.
  assert.equal((await store.patch('rising', { submission: 'not-submitted' })).submission, 'submitted');
  assert.equal((await store.patch('rising', { submission: 'unknown' })).submission, 'submitted');
  assert.equal((await store.patch('rising', { phase: 'waiting_for_response', submission: null })).submission, 'submitted');
  const persisted = JSON.parse(await fs.readFile(path.join(stateDir, 'runs', 'rising.json'), 'utf8'));
  assert.equal(persisted.submission, 'submitted');
});

test('run-store: restart recovery takes the submission the record saved, and unknown from an older record without it', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-run-store-restart-submission-'));
  t.after(async () => fs.rm(stateDir, { recursive: true, force: true }));
  const store = createRunStore(stateDir);
  await store.load();
  // `unknown` was saved before a gesture; nothing after it.
  await store.create({ id: 'after-gesture', kind: 'query', status: 'running', phase: 'sending_prompt' });
  await store.patch('after-gesture', { submission: 'unknown' });
  // The page acknowledged the send.
  await store.create({ id: 'acknowledged', kind: 'query', status: 'running', phase: 'sending_prompt' });
  await store.patch('acknowledged', { submission: 'unknown' });
  await store.patch('acknowledged', { submission: 'submitted' });
  // Written by a build before the field: no evidence.
  await fs.writeFile(path.join(stateDir, 'runs', 'older.json'), JSON.stringify({
    id: 'older', kind: 'query', status: 'running', phase: 'resuming_conversation', startedAt: 100, updatedAt: 200
  }));
  const reloaded = createRunStore(stateDir);
  await reloaded.load();
  assert.equal(reloaded.get('older').submission, null);
  await reloaded.finalizeStaleRunning({ status: 'interrupted', detail: 'Interrupted by Agentify Desktop restart.' });
  assert.deepEqual(reloaded.get('after-gesture').failure, { step: 'send', code: 'interrupted_by_restart', submission: 'unknown' });
  assert.deepEqual(reloaded.get('acknowledged').failure, { step: 'send', code: 'interrupted_by_restart', submission: 'submitted' });
  assert.deepEqual(reloaded.get('older').failure, { step: 'navigate', code: 'interrupted_by_restart', submission: 'unknown' });
  assert.equal(reloaded.get('older').submission, null);
});
