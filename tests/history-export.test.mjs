import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { exportHistory } from '../history-export.mjs';
import { decodeJson, resultFor } from '../history-export-contract.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import { createRunStore, runRecordPath } from '../run-store.mjs';
import { createSavedRuns } from '../http/saved-runs.mjs';
import { createPrivateLibraryBlobStore, makeTranscriptSnapshotV2 } from '../library-blob-store.mjs';
import { normalizeLiveCaptureV2 } from '../transcript-contract.mjs';
import { locationFromConversationUrl } from '../providers/chatgpt/location.mjs';
import { identityFromOwnedLocation } from '../conversation-identity.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const url = id => 'https://chatgpt.com/c/' + id;
const prompt = 'private sentinel\nfirst line 🦊';
const answer = '保留换行\nprivate last turn';

async function fixture(t, options = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-test-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs, ...options });
  async function register(id = 'thread', scope = 'profile-main') {
    const location = locationFromConversationUrl(url(id));
    return store.register({
      identity: identityFromOwnedLocation(scope, location), label: 'private title', tags: [],
      key: scope + '-' + id, target: { kind: 'owned-conversation', location }
    });
  }
  async function capture(source, texts = [prompt, answer], prepare = () => {}) {
    const rawTurns = texts.map((text, index) => ({
      text, role: index % 2 ? 'assistant' : 'user', providerMessageId: 'message-' + index
    }));
    const { identity } = source;
    const input = {
      identity, capturedAt: '2026-12-20T00:00:00.000Z',
      origin: {
        kind: 'live-capture', conversationUrl: url(identity.providerConversationId),
        captureEvidence: {
          topBoundary: true, bottomBoundary: true, orderedWindowStitching: true,
          scrollPasses: 1, windowCount: 1, messageCount: texts.length, providerIdCount: texts.length,
          byteCount: rawTurns.reduce((sum, turn) => sum + Buffer.byteLength(turn.text + turn.role + turn.providerMessageId), 0)
        }
      }
    };
    prepare(input, rawTurns);
    const normalizedTranscript = normalizeLiveCaptureV2({ identity, rawTurns });
    const snapshot = makeTranscriptSnapshotV2({ ...input, normalizedTranscript });
    const attempt = await store.beginAttempt(source.id);
    const ref = await blobs.putSnapshot(snapshot);
    await store.commitComplete(attempt.id, ref, ref.contentHash);
    return { ref, file: blobs.pathFor(ref), rawTurns, snapshot };
  }
  return { stateDir, store, blobs, register, capture, run: options => exportHistory({ stateDir, ...options }) };
}

async function openCopy(result) {
  assert.ok(result.manifestPath, JSON.stringify(result));
  const root = path.dirname(result.manifestPath);
  const bytes = await fs.readFile(result.manifestPath);
  assert.equal(hash(bytes), path.basename(root));
  assert.deepEqual(resultFor(bytes, result.manifestPath), result);
  const data = JSON.parse(bytes.toString());
  assert.equal(result.knownChats, result.withSnapshot + result.fragmentsOnly + result.noText);
  assert.equal(result.accountCoverage, 'unknown');
  assert.equal(result.attachmentCoverage, 'unknown');
  assert.equal(result.status, result.gaps ? 'partial' : 'saved');
  const { manifestPath, ...publicFields } = result;
  assert.doesNotMatch(JSON.stringify(publicFields), /private|thread|message-|title|sentinel|last turn/i);
  assert.match(manifestPath, /\/history-exports\/[a-f0-9]{64}\/[a-f0-9]{64}\/manifest\.json$/);
  const read = async member => {
    const contents = await fs.readFile(path.join(root, member.path));
    assert.equal(member.bytes, contents.length);
    assert.equal(hash(contents), member.sha256);
    assert.equal(member.path, 'members/' + member.sha256 + '.' + member.type);
    return contents;
  };
  return { data, read, root, bytes };
}

test('a movable archive contains every ordered turn in both original and readable form', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const texts = [prompt, ...Array(120).fill('same 🦉\nnext line'), answer];
  const { rawTurns, file, ref } = await f.capture(source, texts);
  const original = await fs.readFile(file);
  const result = await f.run();
  assert.equal(result.status, 'saved', JSON.stringify(result));
  assert.equal(result.knownChats, 1);
  assert.deepEqual(await f.run(), result);
  const { root, data, read, bytes } = await openCopy(result);
  const snapshot = data.chats[0].sources[0].snapshot;
  assert.equal(snapshot.snapshotHash, ref.hash);
  assert.notEqual(snapshot.snapshotHash, snapshot.original.sha256);
  assert.deepEqual(await read(snapshot.original), original);
  assert.deepEqual(JSON.parse(original).turns.map(turn => [turn.role, turn.identity.providerMessageId, turn.text]),
    rawTurns.map(turn => [turn.role, turn.providerMessageId, turn.text]));
  const text = rawTurns.map(turn => (turn.role === 'user' ? 'User\n' : 'Assistant\n') + turn.text).join('\n\n');
  assert.equal((await read(snapshot.text)).toString(), text);
  assert.deepEqual((await fs.readdir(path.join(root, 'members'))).sort(),
    [snapshot.original, snapshot.text].map(m => path.basename(m.path)).sort());
  assert.deepEqual((await fs.readdir(root)).sort(), ['manifest.json', 'members']);
  for (const name of ['', 'members', 'manifest.json', snapshot.original.path, snapshot.text.path]) {
    const stat = await fs.stat(path.join(root, name));
    assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600);
  }
  assert.equal(bytes.includes('private title'), false);
  assert.equal(bytes.includes(f.stateDir), false);
  const moved = path.join(f.stateDir, 'moved');
  await fs.rename(root, moved);
  assert.deepEqual(await fs.readFile(path.join(moved, snapshot.original.path)), original);
  assert.equal(await fs.readFile(path.join(moved, snapshot.text.path), 'utf8'), text);
  assert.deepEqual(await fs.readFile(file), original);
  const wrong = JSON.parse(bytes);
  wrong.chats[0].sources[0].kind = 'unexpected';
  assert.throws(() => resultFor(Buffer.from(JSON.stringify(wrong)), result.manifestPath));
});

test('a retained base, a later success and a running capture remain separate after compaction', async t => {
  const f = await fixture(t, { maxTerminalAttemptsPerSource: 1 });
  const s = await f.register();
  const old = await f.capture(s);
  const next = await f.capture(s, [prompt, 'later reply']);
  const open = await f.store.beginAttempt(s.id);
  const before = await fs.readFile(f.store.statePath);
  const result = await f.run();
  const { data } = await openCopy(result);
  const sources = data.chats[0].sources;
  assert.equal(sources.length, 3);
  assert.equal(sources.find(ref => !ref.attemptId).snapshot.snapshotHash, old.ref.hash);
  assert.equal(sources.find(ref => ref.latest).snapshot.snapshotHash, next.ref.hash);
  assert.equal(sources.find(ref => ref.attemptId === open.id).snapshot.reason, 'incomplete');
  assert.equal(result.gaps, 1);
  assert.deepEqual(await fs.readFile(f.store.statePath), before);
});

test('missing or corrupt blobs cannot erase an independent snapshot', async t => {
  const f = await fixture(t);
  const s = await f.register();
  const first = await f.capture(s);
  const latest = await f.capture(s, [prompt, 'a later answer']);
  await fs.writeFile(first.file, Buffer.alloc(first.ref.byteLength));
  const both = await f.run();
  assert.equal(both.withSnapshot, 1);
  assert.equal(both.gaps, 1);
  await fs.unlink(latest.file);
  const result = await f.run();
  const { data } = await openCopy(result);
  assert.equal(result.noText, 1);
  assert.equal(result.gaps, 3);
  assert.deepEqual(data.chats[0].sources.map(s => s.snapshot.reason).sort(), ['invalid', 'missing']);
  const fresh = await f.register('new');
  assert.equal((await f.run()).noText, 2);
  assert.equal((await f.store.getSource(fresh.id)).latestLiveSnapshot, null);
});

test('disabled, deleted and other-scope sources do not leak into a fresh copy', async t => {
  const f = await fixture(t);
  const deleted = await f.register('hidden');
  const other = await f.register('hidden', 'alternate');
  const disabled = await f.register('disabled');
  await f.capture(deleted);
  await f.capture(other);
  await f.capture(disabled);
  await f.store.setEnabled(disabled.id, false);
  await f.store.forget(deleted.id);
  const empty = await f.run();
  assert.equal(empty.status, 'empty');
  assert.equal(empty.excluded, 2);
  assert.equal(Object.hasOwn(empty, 'manifestPath'), false);
  assert.equal((await f.run({ profileScopeId: 'alternate' })).knownChats, 1);
  await f.capture(await f.register('visible'));
  const { data, bytes } = await openCopy(await f.run());
  assert.equal(data.chats.length, 1);
  assert.equal(bytes.includes('hidden'), false);
  assert.equal(bytes.includes(disabled.id), false);
  const again = await f.register('hidden');
  await f.capture(again, ['new lifetime']);
  const copy = await openCopy(await f.run());
  assert.equal(copy.bytes.includes(deleted.id), false);
  assert.equal(copy.data.chats.find(c => c.identity.providerConversationId === 'hidden').sources.length, 1);
});

test('empty, malformed, missing and symlinked authority never trigger store initialization', async t => {
  const f = await fixture(t);
  assert.equal((await f.run()).status, 'empty');
  assert.deepEqual(await fs.readdir(f.stateDir), []);
  const child = path.join(f.stateDir, 'missing');
  assert.equal((await exportHistory({ stateDir: child })).reason, 'unavailable');
  const target = path.join(f.stateDir, 'other');
  await fs.mkdir(target);
  await fs.symlink(target, child);
  assert.equal((await exportHistory({ stateDir: child })).reason, 'unsafe_storage');
  await f.register();
  const file = f.store.statePath;
  const original = await fs.readFile(file);
  await fs.writeFile(file, '{');
  assert.equal((await f.run()).reason, 'unavailable');
  await fs.unlink(file);
  assert.equal((await f.run()).reason, 'unavailable');
  const external = path.join(target, 'linked');
  await fs.writeFile(external, original, { mode: 0o600 });
  await fs.symlink(external, file);
  assert.equal((await f.run()).reason, 'unavailable');
  assert.deepEqual(await fs.readFile(external), original);
});

test('simultaneous exports converge, then refuse a damaged destination without repairing it', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  const [first, second] = await Promise.all([f.run(), f.run()]);
  assert.deepEqual(first, second);
  const { root, data } = await openCopy(first);
  const text = path.join(root, data.chats[0].sources[0].snapshot.text.path);
  const incomplete = 'User\n' + prompt;
  await fs.writeFile(text, incomplete);
  assert.equal((await f.run()).reason, 'archive_invalid');
  assert.equal(await fs.readFile(text, 'utf8'), incomplete);
  assert.deepEqual(await fs.readdir(path.dirname(root)), [path.basename(root)]);
});

test('deep keys, escaped values, duplicate fields and ambiguous encodings are refused', () => {
  const unpack = text => decodeJson(Buffer.from(text), { inspect: true });
  const nested = value => '['.repeat(19) + value + ']'.repeat(19);
  const fake = 'Bearer ' + 'x'.repeat(16);
  assert.deepEqual(unpack('{"text":"a:b\\"c"}'), { text: 'a:b"c' });
  assert.doesNotThrow(() => unpack(nested('"ordinary prose"')));
  for (const value of [JSON.stringify({ [fake]: true }), JSON.stringify(fake)]) {
    const escaped = nested(value.replace('Bearer', '\\u0042earer'));
    assert.throws(() => unpack(escaped), /privacy_projection_forbidden/);
  }
  assert.throws(() => unpack('{"id":"first","\\u0069d":"second"}'), /duplicate_key/);
  assert.throws(() => unpack('"\\ud800"'), /invalid_string/);
  assert.throws(() => unpack(Buffer.from([0x22, 0xff, 0x22])), /encoded data/);
});

function atManifestWrite(t, action) {
  const open = fs.open;
  let called = false;
  t.mock.method(fs, 'open', async (file, flags, ...args) => {
    if (!called && flags === 'wx' && path.basename(file) === 'manifest.json') {
      called = true;
      await action();
    }
    return open(file, flags, ...args);
  });
  return () => assert.equal(called, true);
}

for (const change of ['forget', 'replace bytes', 'cancel']) {
  test('publication stops before rename on ' + change, async t => {
    const f = await fixture(t);
    const source = await f.register();
    const { file } = await f.capture(source);
    const signal = new AbortController();
    const observed = atManifestWrite(t, async () => {
      if (change === 'forget') await f.store.forget(source.id);
      if (change === 'replace bytes') await fs.writeFile(file, 'different bytes');
      if (change === 'cancel') signal.abort();
    });
    const result = await f.run({ signal: signal.signal });
    observed();
    assert.equal(result.reason, change === 'cancel' ? 'cancelled' : 'source_changed');
    assert.equal(result.manifestPath, undefined);
    const root = path.join(f.stateDir, 'history-exports');
    const [scope] = await fs.readdir(root);
    assert.deepEqual(await fs.readdir(path.join(root, scope)), []);
  });
}

for (const error of ['ENOSPC', 'short']) {
  test('a ' + error + ' member write never publishes or damages another copy', async t => {
    const f = await fixture(t);
    const s = await f.register();
    await f.capture(s);
    const first = await f.run();
    const { root } = await openCopy(first);
    const sibling = path.join(path.dirname(root), '.stage-untouched');
    await fs.mkdir(sibling);
    await f.capture(s, ['newer']);
    const open = fs.open;
    let injected = false;
    t.mock.method(fs, 'open', async (file, flags, ...args) => {
      const handle = await open(file, flags, ...args);
      if (flags === 'wx' && file.endsWith('.txt') && !injected) {
        injected = true;
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async bytes => {
          await write(bytes.subarray(0, 1));
          if (error === 'ENOSPC') throw Object.assign(new Error('full'), { code: error });
        };
      }
      return handle;
    });
    const result = await f.run();
    assert.equal(injected, true);
    assert.equal(result.reason, error === 'ENOSPC' ? 'io' : 'archive_invalid');
    assert.deepEqual((await fs.readdir(path.dirname(root))).sort(), ['.stage-untouched', path.basename(root)]);
    await openCopy(first);
  });
}

test('loss of acknowledgement after rename is recoverable without duplicate output', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  const rename = fs.rename;
  let committed;
  t.mock.method(fs, 'rename', async (src, dst) => {
    await rename(src, dst);
    if (path.basename(src).startsWith('.stage-')) {
      committed = dst;
      throw new Error('lost acknowledgement');
    }
  });
  assert.equal((await f.run()).reason, 'io');
  assert.ok(committed);
  const retry = await openCopy(await f.run());
  assert.equal(retry.root, committed);
  assert.deepEqual(await fs.readdir(path.dirname(committed)), [path.basename(committed)]);
});

async function saveRun(f, id, {
  thread = 'thread', receiptId = thread, kind = 'query', text = answer, request = prompt,
  scope, transcript, archived = false, warnings = false
} = {}) {
  const store = createRunStore(f.stateDir);
  await store.load();
  const responsePath = path.join(f.stateDir, 'artifacts', id + '.md');
  await fs.mkdir(path.dirname(responsePath), { recursive: true });
  await fs.writeFile(responsePath, text);
  await store.create({
    id, kind, status: 'running', vendorId: 'chatgpt',
    logicalRequest: { prompt: request, ...(scope !== undefined && { profileScopeId: scope }) },
    materializedReplay: { prompt: 'replay must stay out' }, promptPreview: 'never export preview'
  });
  await store.finalize(id, {
    status: 'success', conversationUrl: url(thread),
    completionReceipt: {
      version: 1, kind: kind === 'query' ? 'assistant-response' : 'research-report',
      responsePath, responseSha256: hash(text), capturedAt: 42, conversationUrl: url(receiptId)
    },
    outputManifest: { transcript, ...(warnings && { modeVerification: 'unverified', captureNotes: { sourcesComplete: false } }) }
  });
  if (archived) await store.archive(id);
  return { store, responsePath, file: runRecordPath(f.stateDir, id) };
}

async function alterRecord(file, edit) {
  const record = JSON.parse(await fs.readFile(file));
  edit(record);
  await fs.writeFile(file, JSON.stringify(record));
}

test('untruncated verified query and research fragments survive without a library', async t => {
  const f = await fixture(t);
  const long = '\ufeff' + '🦊\n'.repeat(600) + answer;
  const { store, responsePath } = await saveRun(f, 'first', { text: long, warnings: true });
  await saveRun(f, 'second', { kind: 'research', scope: 'profile-main' });
  const result = await f.run();
  assert.deepEqual(await f.run(), result);
  const { data, read, bytes } = await openCopy(result);
  assert.equal(result.verifiedAnswers, 2);
  assert.equal(result.fragmentsOnly, 1);
  assert.equal(result.gaps, 1);
  assert.equal(result.withSnapshot, 0);
  const [first, second] = data.chats[0].sources;
  assert.equal(first.scopeInferred, true);
  assert.equal(second.scopeInferred, false);
  assert.deepEqual(first.warnings, { modeUnverified: true, sourcesIncomplete: true });
  assert.equal(second.operation, 'research');
  assert.deepEqual(await read(first.answer), Buffer.from(long));
  assert.deepEqual(await read(first.request), Buffer.from(prompt));
  assert.deepEqual(await read(second.answer), Buffer.from(answer));
  assert.equal(bytes.includes('replay'), false);
  assert.equal(bytes.includes('preview'), false);
  const http = createSavedRuns({ stateDir: f.stateDir });
  assert.equal(await http.verifiedAnswerText(store.get('first')), long);
  await fs.writeFile(responsePath, 'edited');
  await assert.rejects(http.verifiedAnswerText(store.get('first')), /run_answer_changed/);
  const changed = await f.run();
  assert.equal(changed.verifiedAnswers, 1);
  const retained = await openCopy(changed);
  assert.equal(retained.data.chats[0].sources[0].answer.reason, 'changed');
  assert.deepEqual(await retained.read(retained.data.chats[0].sources[0].request), Buffer.from(prompt));
});

test('ready pins require the owned source and assistant turn and ignore stored paths', async t => {
  const f = await fixture(t, { maxTerminalAttemptsPerSource: 1 });
  const source = await f.register();
  const initial = await f.capture(source);
  await f.capture(source, [prompt, 'middle']);
  await f.capture(source, [prompt, 'latest']);
  const transcript = {
    state: 'ready', snapshotPath: path.join(f.stateDir, 'never-open'), liveSourceId: source.id,
    snapshotHash: initial.ref.hash, contentHash: initial.ref.contentHash, providerMessageId: 'message-1'
  };
  await saveRun(f, 'valid', { transcript });
  await saveRun(f, 'user-turn', { transcript: { ...transcript, providerMessageId: 'message-0' } });
  await saveRun(f, 'poll', { transcript: { ...transcript, providerMessageIdFromPoll: true } });
  await saveRun(f, 'bad-hash', { transcript: { ...transcript, contentHash: 'a'.repeat(64) } });
  const result = await f.run();
  const { data, read } = await openCopy(result);
  assert.equal(result.knownChats, 1);
  assert.equal(result.withSnapshot, 1);
  assert.equal(result.verifiedAnswers, 4);
  const runs = data.chats[0].sources.filter(ref => ref.kind === 'run');
  assert.equal(runs.filter(r => r.snapshot.reason === 'invalid').length, 3);
  const pinned = runs.find(r => r.runId === 'valid').snapshot;
  assert.equal(pinned.snapshotHash, initial.ref.hash);
  assert.deepEqual(await read(pinned.original), await fs.readFile(initial.file));
  await f.store.forget(source.id);
  assert.equal((await f.run()).status, 'empty');
  await f.capture(await f.register(), ['after forget']);
  assert.equal((await f.run()).verifiedAnswers, 0);
});

test('mismatched, archived and other-scope records never supply a fragment', async t => {
  const f = await fixture(t);
  await saveRun(f, 'wrong', { receiptId: 'elsewhere' });
  await saveRun(f, 'archived', { archived: true });
  await saveRun(f, 'other', { scope: 'other-account' });
  await saveRun(f, 'bad-scope', { scope: '' });
  const legacy = await saveRun(f, 'legacy');
  await alterRecord(legacy.file, record => { record.completionReceipt.kind = 'research-report'; });
  await fs.writeFile(path.join(f.stateDir, 'runs', 'malformed.json'), '{');
  const before = await f.run();
  assert.equal(before.noText, 0);
  assert.equal(before.verifiedAnswers, 0);
  assert.equal(before.knownChats, 0);
  assert.equal(before.gaps, 3);
  await f.capture(await f.register());
  const result = await f.run();
  const { data, root } = await openCopy(result);
  assert.equal(result.knownChats, 1);
  assert.equal(result.verifiedAnswers, 0);
  assert.equal(result.gaps, 4);
  assert.deepEqual(data.chats[0].sources.filter(s => s.kind === 'run').map(s => s.runId), ['legacy', 'wrong']);
  assert.equal((await fs.readdir(path.join(root, 'members'))).length, 2);
});

test('invalid answer bytes, forbidden prompts and unsafe links are independent gaps', async t => {
  const f = await fixture(t);
  await saveRun(f, 'utf8', { text: Buffer.from([0xc0, 0xaf]) });
  await saveRun(f, 'hidden', { request: 'Bearer ' + 'x'.repeat(16) });
  const linked = await saveRun(f, 'link');
  const out = path.join(f.stateDir, 'unrelated');
  await fs.writeFile(out, answer);
  await fs.unlink(linked.responsePath);
  await fs.symlink(out, linked.responsePath);
  const outside = await saveRun(f, 'outside');
  await alterRecord(outside.file, record => { record.completionReceipt.responsePath = out; });
  const result = await f.run();
  const { data, read } = await openCopy(result);
  const refs = Object.fromEntries(data.chats[0].sources.map(r => [r.runId, r]));
  assert.equal(result.verifiedAnswers, 1);
  assert.equal(refs.hidden.request.reason, 'withheld');
  assert.deepEqual(await read(refs.hidden.answer), Buffer.from(answer));
  assert.equal(refs.utf8.answer.reason, 'invalid');
  assert.equal(refs.link.answer.reason, 'invalid');
  assert.equal(refs.outside.answer.reason, 'invalid');
});

for (const change of ['archive run', 'new run', 'edit answer']) {
  test('run selection is rechecked on ' + change, async t => {
    const f = await fixture(t);
    const { store, responsePath } = await saveRun(f, 'original');
    const observed = atManifestWrite(t, async () => {
      if (change === 'archive run') await store.archive('original');
      if (change === 'new run') await saveRun(f, 'added');
      if (change === 'edit answer') await fs.writeFile(responsePath, 'edited');
    });
    const result = await f.run();
    observed();
    assert.equal(result.reason, 'source_changed');
    assert.equal(result.manifestPath, undefined);
  });
}

test('a stale pin leaves its independent answer while a conflicting account cannot contribute', async t => {
  const f = await fixture(t);
  const other = await f.register('thread', 'other');
  const transcript = { state: 'ready', liveSourceId: 'missing-source' };
  await saveRun(f, 'independent', { transcript });
  await saveRun(f, 'crossed', { transcript: { ...transcript, liveSourceId: other.id } });
  const result = await f.run();
  const { data } = await openCopy(result);
  assert.equal(result.fragmentsOnly, 1);
  assert.equal(result.verifiedAnswers, 1);
  assert.equal(data.chats[0].sources.length, 1);
  assert.equal(data.chats[0].sources[0].runId, 'independent');
  assert.equal(data.chats[0].sources[0].snapshot.reason, 'invalid');
});
