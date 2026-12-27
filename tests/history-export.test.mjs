import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { declaredBins, offlineCli, sourceTree } from '../scripts/e2e-history-export.mjs';
import { exportHistory } from '../history-export.mjs';
import { decodeJson, resultFor } from '../history-export-contract.mjs';
import { createSavedRuns } from '../http/saved-runs.mjs';
import { buildLiveCaptureSnapshotV2, createTranscriptSyncService } from '../transcript-sync.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import {
  answer, attachment, hash, historyFixture, importZip, prompt, record, registerFile, saveRun, url
} from './fixtures/history.mjs';

async function fixture(t, options = {}) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-test-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  return { ...historyFixture(stateDir, options), run: input => exportHistory({ stateDir, ...input }) };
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

test('original ZIP rows stay paired by index across duplicates, branches, imports and saved runs', async t => {
  const f = await fixture(t);
  const live = await f.capture(await f.register());
  await saveRun(f, 'paired');
  const one = await importZip(f, [record('thread'), record('thread'), record('oldest')], { numbered: true });
  const two = await importZip(f, [record('thread', 'second import')]);
  const result = await f.run();
  const { data, read, root } = await openCopy(result);
  assert.equal(result.status, 'saved');
  assert.equal(result.rawRecords, 4);
  assert.equal(result.knownChats, 2);
  assert.equal(result.withSnapshot, 2);
  assert.equal(result.verifiedAnswers, 1);
  const sources = data.chats.find(chat => chat.identity.providerConversationId === 'thread').sources;
  const tracked = sources.find(ref => ref.kind === 'tracked');
  assert.deepEqual(await read(tracked.snapshot.original), await fs.readFile(live.file));
  for (const imported of [one, two]) {
    const refs = data.chats.flatMap(chat => chat.sources).filter(ref => ref.importId === imported.outcome.importId)
      .sort((a, b) => a.recordIndex - b.recordIndex);
    assert.equal(refs.length, imported.raw.length);
    for (const [index, ref] of refs.entries()) {
      assert.deepEqual(await read(ref.raw), imported.raw[index]);
      const version = JSON.parse(await read(ref.snapshot.original));
      assert.equal(version.origin.rawRecord.hash, hash(imported.raw[index]));
      assert.equal(version.origin.importId, ref.importId);
      assert.equal(version.turns.length, 2);
      assert.equal((await read(ref.snapshot.text)).includes('alternate reply'), false);
      assert.equal((await read(ref.raw)).includes('alternate reply'), true);
    }
    assert.deepEqual(await fs.readFile(imported.archive), imported.bytes);
  }
  const files = await fs.readdir(path.join(root, 'members'));
  const duplicate = hash(one.raw[0]) + '.json';
  assert.equal(files.filter(name => name === duplicate).length, 1);
  assert.deepEqual(await f.run(), result);
});

test('ambiguous branch, unknown ID and unsafe nested raw text have separate outcomes', async t => {
  const f = await fixture(t);
  const deep = JSON.parse('['.repeat(20) + JSON.stringify('Bearer ' + 'x'.repeat(20)) + ']'.repeat(20));
  const records = [{ ...record('ambiguous'), current_node: null }, { title: 'missing ID' }, { ...record('clean'), deep }];
  const source = await importZip(f, records);
  assert.equal(source.outcome.status, 'partial');
  const result = await f.run();
  const { data, read, bytes } = await openCopy(result);
  assert.equal(result.missingIds, 1);
  assert.equal(result.rawRecords, 1);
  assert.equal(result.noText, 1);
  assert.equal(result.withSnapshot, 1);
  assert.equal(data.unassigned[0].recordIndex, 1);
  assert.equal(bytes.includes('missing ID'), false);
  const [first, other] = data.chats.map(chat => chat.sources[0]);
  assert.equal(first.problem, 'active-branch-ambiguous');
  assert.equal(first.snapshot.reason, 'unsupported');
  assert.deepEqual(await read(first.raw), source.raw[0]);
  assert.equal(other.raw.reason, 'withheld');
  assert.ok(other.snapshot.original);
});

test('a damaged or misassigned original cannot replace an independently verified branch', async t => {
  const f = await fixture(t);
  const { store } = await importZip(f, [record('a'), record('b')]);
  const state = JSON.parse(await fs.readFile(store.statePath));
  await fs.writeFile(f.blobs.pathFor(state.records[0].rawRecord), 'damaged');
  let copy = await openCopy(await f.run());
  const retained = copy.data.chats[0].sources[0];
  assert.equal(retained.raw.reason, 'invalid');
  assert.ok(retained.snapshot.original);
  state.records[0].rawRecord = state.records[1].rawRecord;
  await fs.writeFile(store.statePath, JSON.stringify(state));
  copy = await openCopy(await f.run());
  assert.equal(copy.data.chats[0].sources[0].raw.reason, 'invalid');
  assert.equal(copy.data.chats[0].sources[0].snapshot.reason, 'invalid');
  assert.equal(copy.data.counts.rawRecords, 1);
});

test('scope reassignment invalidates an in-flight copy and keeps committed raw rows at cursor zero', async t => {
  const f = await fixture(t);
  const records = [record('thread')];
  const { store, outcome } = await importZip(f, records);
  const observed = atManifestWrite(t, () => store.reassignScope(outcome.importId, 'new-scope', true));
  assert.equal((await f.run()).reason, 'source_changed');
  observed();
  assert.equal((await f.run()).status, 'empty');
  const options = { profileScopeId: 'new-scope' };
  const before = await fs.readFile(store.statePath);
  const result = await f.run(options);
  assert.equal(result.status, 'partial');
  assert.equal(result.rawRecords, 1);
  assert.equal(result.withSnapshot, 0);
  const { data } = await openCopy(result);
  assert.equal(data.imports[0].cursor, 0);
  assert.equal(data.imports[0].suspension, 'scope-reassigned');
  assert.deepEqual(await fs.readFile(store.statePath), before);
  const resumed = await importZip(f, records, options);
  assert.equal(resumed.outcome.status, 'complete');
  const after = await f.run(options);
  assert.equal(after.withSnapshot, 1);
  assert.equal(after.rawRecords, 1);
  assert.equal(after.status, 'saved');
});

test('an import, a prior run and an orphan blob cannot restore forgotten content', async t => {
  const f = await fixture(t);
  await importZip(f, [record('hidden'), record('public')]);
  await saveRun(f, 'earlier', { thread: 'hidden' });
  const source = await f.register('hidden');
  await f.capture(source);
  await f.store.forget(source.id);
  const before = await f.run();
  const { bytes } = await openCopy(before);
  assert.equal(before.rawRecords, 1);
  assert.equal(bytes.includes('hidden'), false);
  await f.capture(await f.register('hidden'), ['after re-tracking']);
  const result = await f.run();
  assert.equal(result.rawRecords, 1);
  assert.equal(result.verifiedAnswers, 0);
  assert.equal(result.withSnapshot, 2);
});

test('stream verified attachments once, preserving every turn reference and independent version', async t => {
  const f = await fixture(t);
  const s = await f.register();
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 7, 0xa5);
  bytes.write('first');
  bytes.write('last', bytes.length - 4);
  const image = Buffer.from([0, 255, 3, 127]);
  const a = attachment(s, 0, bytes.length);
  const b = attachment(s, 0, image.length, true);
  const prepare = (input, turns) => {
    turns[0].attachments = [a];
    turns[1].artifacts = [b];
  };
  const first = await f.capture(s, [prompt, answer], prepare);
  const initial = await fs.readFile(first.file);
  await f.capture(s, [prompt, 'new text'], prepare);
  const missing = await f.run();
  assert.equal(missing.status, 'partial');
  assert.equal(missing.missingFiles, 2);
  const { file } = await registerFile(f, s, a, bytes);
  await registerFile(f, s, b, image);
  const result = await f.run();
  assert.equal(result.status, 'saved', JSON.stringify(result));
  assert.equal(result.filesCopied, 2);
  assert.equal(result.missingFiles, 0);
  const { root, read, data } = await openCopy(result);
  const refs = data.chats[0].sources.filter(r => r.kind === 'asset');
  assert.equal(refs.length, 4);
  assert.equal(new Set(refs.map(r => r.snapshotHash)).size, 2);
  for (const ref of refs) {
    assert.deepEqual(await read(ref.file), ref.fileKey === a.fileKey ? bytes : image);
    assert.equal(ref.turnId, ref.fileKey === a.fileKey ? 'provider:message-0' : 'provider:message-1');
  }
  assert.equal((await fs.readdir(path.join(root, 'members'))).filter(n => n.endsWith('.bin')).length, 2);
  assert.deepEqual(await fs.readFile(first.file), initial);
  bytes[0] ^= 1;
  await fs.writeFile(file, bytes);
  const changed = await f.run();
  assert.equal(changed.status, 'partial');
  assert.equal(changed.missingFiles, 1);
  assert.equal(changed.gaps, 1);
  assert.equal(changed.filesCopied, 1);
  const altered = await openCopy(changed);
  assert.equal(altered.data.chats[0].sources.find(r => r.fileKey === a.fileKey).file.reason, 'changed');
  assert.equal((await read(refs.find(ref => ref.fileKey === a.fileKey).file))[0], 'f'.charCodeAt(0));
});

test('invalid registration, wrong identity, missing digest and file changes never authorize a copy', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const bytes = Buffer.from('artifact content');
  const files = Array.from({ length: 7 }, (_, index) => attachment(source, index, bytes.length));
  await f.capture(source, [prompt, answer], (_, turns) => { turns[0].attachments = files; });
  await registerFile(f, source, files[0], bytes, { sha256: null });
  await registerFile(f, source, files[1], bytes, { identity: { ...source.identity, profileScopeId: 'other' } });
  await registerFile(f, source, files[2], bytes, { bytes: bytes.length + 1 });
  const out = path.join(f.stateDir, 'outside');
  await fs.writeFile(out, bytes);
  const linked = await registerFile(f, source, files[3], bytes);
  await fs.unlink(linked.file);
  await fs.symlink(out, linked.file);
  await registerFile(f, source, files[4], bytes, { path: out });
  const missing = await registerFile(f, source, files[5], bytes);
  await fs.unlink(missing.file);
  const changed = await registerFile(f, source, files[6], bytes);
  await fs.appendFile(changed.file, 'x');
  const result = await f.run();
  assert.equal(result.filesCopied, 0);
  assert.equal(result.missingFiles, 7);
  const { root, data } = await openCopy(result);
  const byKey = new Map(data.chats[0].sources.filter(s => s.kind === 'asset').map(r => [r.fileKey, r.file]));
  assert.deepEqual(files.map(f => byKey.get(f.fileKey).reason),
    ['incomplete', 'invalid', 'changed', 'invalid', 'invalid', 'missing', 'changed']);
  assert.equal((await fs.readdir(path.join(root, 'members'))).some(n => n.endsWith('.bin')), false);
  await fs.writeFile(changed.index.indexPath, '{}');
  assert.equal((await f.run()).reason, 'unavailable');
});

test('the real sync default for an empty file list never proves provider coverage', async t => {
  const f = await fixture(t);
  const s = await f.register();
  const capture = async filesStateByTurn => {
    const { snapshot } = buildLiveCaptureSnapshotV2({
      conversationUrl: url('thread'), turns: [{ role: 'user', text: prompt, providerMessageId: 'only' }],
      capturedAt: '2026-12-15T00:00:00.000Z', filesStateByTurn
    }, { identity: s.identity });
    const ref = await f.blobs.putSnapshot(snapshot);
    const attempt = await f.store.beginAttempt(s.id);
    await f.store.commitComplete(attempt.id, ref, ref.contentHash);
    return snapshot;
  };
  const first = await capture();
  assert.equal(first.observation.filesStateByTurn['provider:only'], 'verified_empty');
  const empty = await f.run();
  assert.equal(empty.attachmentCoverage, 'unknown');
  assert.equal(empty.missingFiles, 0);
  for (const state of ['partial_unavailable', 'enumeration_unverified']) {
    await capture({ 'provider:only': state });
    const result = await f.run();
    assert.equal(result.status, 'partial');
    const { data } = await openCopy(result);
    const ref = data.chats[0].sources.find(s => s.latest);
    assert.deepEqual(ref.snapshot.incompleteFiles, [{ turnId: 'provider:only', state }]);
  }
});

test('a changed download registration prevents publication', async t => {
  const f = await fixture(t);
  const s = await f.register();
  const descriptor = attachment(s, 0, 4);
  await f.capture(s, [prompt], (_, turns) => { turns[0].attachments = [descriptor]; });
  const { index } = await registerFile(f, s, descriptor, Buffer.from('file'));
  const observed = atManifestWrite(t, () => index.removeByFileKey(descriptor.fileKey));
  const result = await f.run();
  observed();
  assert.equal(result.reason, 'source_changed');
  assert.equal((await f.run()).missingFiles, 1);
});

test('offline launcher and package bins preserve dispatch, scope, help and exit codes', async t => {
  const f = await fixture(t);
  const dir = await fs.realpath(f.stateDir);
  const [launcher, gui, mcp] = await declaredBins(dir);
  const run = (args, options) => offlineCli(dir, { launcher, chain: true, args, ...options });
  const help = await run(['export-history', '--help']);
  assert.match(help.stdout, /export-history \[--profile-scope-id ID\]/);
  assert.match(help.stdout, /plaintext/);
  assert.equal(help.code, 0);
  const empty = await run();
  assert.equal(empty.code, 4);
  assert.equal(empty.result.status, 'empty');
  assert.deepEqual(await fs.readdir(dir), ['bin']);
  for (const args of [['--unknown'], ['--profile-scope-id'], ['--profile-scope-id', ''],
    ['--profile-scope-id', 'a', '--profile-scope-id', 'b'], ['--profile-scope-id', url('sentinel')],
    ['--profile-scope-id', dir], ['--destination', dir], ['sentinel']]) {
    const invalid = await run(['export-history', ...args]);
    assert.equal(invalid.code, 2);
    assert.deepEqual(invalid.result, {
      status: 'failed', reason: 'invalid_input', accountCoverage: 'unknown', attachmentCoverage: 'unknown'
    });
  }
  const absent = await offlineCli(path.join(dir, 'absent'), { chain: true });
  assert.equal(absent.code, 1);
  assert.equal(absent.result.reason, 'unavailable');
  await f.capture(await f.register());
  const scoped = await f.capture(await f.register('thread', 'work'), ['other sentinel']);
  const denied = await run(undefined, { denyWrite: true });
  assert.equal(denied.code, 1);
  assert.equal(denied.result.reason, 'io');
  const saved = await run(undefined, { relative: true });
  assert.equal(saved.code, 0);
  assert.equal(saved.result.knownChats, 1);
  assert.equal((await openCopy(saved.result)).data.profileScopeId, 'profile-main');
  assert.deepEqual((await offlineCli(dir)).result, saved.result);
  const other = await run(['export-history', '--profile-scope-id', 'work']);
  assert.equal(other.code, 0);
  const { data, read } = await openCopy(other.result);
  assert.equal(data.profileScopeId, 'work');
  assert.deepEqual(await read(data.chats[0].sources[0].snapshot.original), await fs.readFile(scoped.file));
  await fs.writeFile(f.store.statePath, '{');
  assert.equal((await run()).result.reason, 'unavailable');

  const input = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) + '\n';
  for (const [bin, args] of [[mcp, ['export-history']], [launcher, ['mcp']]]) {
    const reply = await offlineCli(dir, { launcher: bin, args, input });
    assert.equal(reply.code, 0);
    const tools = JSON.parse(reply.stdout).result.tools.map(tool => tool.name);
    assert.ok(tools.length);
    assert.ok(!tools.some(name => name.includes('export_history')));
  }
  for (const [bin, args] of [[gui, ['export-history']], [launcher, []], [launcher, ['gui']], [launcher, ['start']]]) {
    const blocked = await offlineCli(dir, { launcher: bin, args, expectLaunch: true });
    assert.notEqual(blocked.code, 0);
  }
});

test('CLI saves every independent version and keeps verified members when other sources break', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const original = await f.capture(source, [prompt, ...Array(115).fill('repeated 你好\nagain'), answer]);
  const bytes = await fs.readFile(original.file);
  const tuples = original.rawTurns.map(turn => [turn.role, turn.providerMessageId, turn.text]);
  const expectedText = original.rawTurns.map(turn =>
    (turn.role === 'user' ? 'User\n' : 'Assistant\n') + turn.text).join('\n\n');
  const run = async (code = 0) => {
    const before = sourceTree(f.stateDir);
    const cli = await offlineCli(f.stateDir, { chain: true });
    assert.deepEqual(sourceTree(f.stateDir), before);
    assert.equal(cli.code, code, cli.stdout);
    assert.equal(cli.result.knownChats, 1);
    const copy = await openCopy(cli.result);
    const { sources } = copy.data.chats[0];
    const parts = new Set();
    for (const ref of sources) {
      for (const m of [ref.file, ref.raw, ref.request, ref.answer, ref.snapshot?.original, ref.snapshot?.text]) {
        if (m?.path) {
          await copy.read(m);
          parts.add(path.basename(m.path));
        }
      }
    }
    assert.deepEqual((await fs.readdir(path.join(copy.root, 'members'))).sort(), [...parts].sort());
    const retained = sources.find(r => r.snapshot?.snapshotHash === original.ref.hash);
    if (retained) {
      const member = await copy.read(retained.snapshot.original);
      assert.deepEqual(member, bytes);
      assert.deepEqual(JSON.parse(member).turns.map(r => [r.role, r.identity.providerMessageId, r.text]), tuples);
      assert.equal((await copy.read(retained.snapshot.text)).toString(), expectedText);
    }
    return { ...copy, sources, result: cli.result, retained };
  };
  assert.ok((await run()).retained);
  const { responsePath } = await saveRun(f, 'saved');
  const paired = await run();
  assert.ok(paired.retained);
  assert.equal(paired.result.verifiedAnswers, 1);
  const branch = await importZip(f, [record('thread')]);
  const joined = await run();
  assert.ok(joined.retained);
  assert.deepEqual(await joined.read(joined.sources.find(r => r.kind === 'import').raw), branch.raw[0]);
  const file = Buffer.from('bytes in the registered file');
  const descriptor = attachment(source, 0, file.length);
  await f.capture(source, [prompt, 'newer'], (_, turns) => { turns[0].attachments = [descriptor]; });
  const { file: registered } = await registerFile(f, source, descriptor, file);
  const all = await run();
  assert.ok(all.retained);
  assert.deepEqual(all.sources.map(r => r.kind), ['asset', 'import', 'run', 'tracked', 'tracked']);
  assert.deepEqual(await all.read(all.sources[0].file), file);
  assert.equal(all.result.filesCopied, 1);
  const state = JSON.parse(await fs.readFile(branch.store.statePath));
  const rawFile = f.blobs.pathFor(state.records[0].rawRecord);
  const damage = [
    [original.file, bytes, null, copy => assert.ok(copy.sources.some(r => r.snapshot?.reason === 'missing'))],
    [responsePath, answer, 'tampered', copy => assert.equal(copy.result.verifiedAnswers, 0)],
    [rawFile, branch.raw[0], 'corrupt', copy => assert.equal(copy.result.rawRecords, 0)],
    [registered, file, Buffer.alloc(file.length), copy => assert.equal(copy.result.missingFiles, 1)]
  ];
  const breakFile = (name, replacement) => replacement ? fs.writeFile(name, replacement) : fs.unlink(name);
  for (const [name, saved, replacement, verify] of damage) {
    await breakFile(name, replacement);
    const copy = await run(3);
    assert.equal(copy.result.gaps, 1);
    verify(copy);
    await fs.writeFile(name, saved, { mode: 0o600 });
  }
  for (const [name, , replacement] of damage) await breakFile(name, replacement);
  const partial = await run(3);
  assert.equal(partial.result.gaps, damage.length);
  for (const [, , , verify] of damage) verify(partial);
  assert.equal(partial.result.withSnapshot, 1);
  assert.deepEqual(await partial.read(partial.sources.find(r => r.kind === 'run').request), Buffer.from(prompt));
  assert.deepEqual(await all.read(all.retained.snapshot.original), bytes);
});

test('CLI cannot attach revoked runs or catalog versions to a new lifetime', async t => {
  const f = await fixture(t);
  const old = await f.register('revoked');
  const first = await f.capture(old);
  const pin = {
    state: 'ready', snapshotPath: first.file, liveSourceId: old.id,
    snapshotHash: first.ref.hash, contentHash: first.ref.contentHash, providerMessageId: 'message-1'
  };
  await saveRun(f, 'prior', { thread: 'revoked', transcript: pin });
  await f.capture(await f.register('revoked', 'other'));
  const off = await f.register('disabled');
  await f.capture(off);
  await f.store.setEnabled(off.id, false);
  await f.capture(await f.register('active'));
  const { outcome, store } = await importZip(f, [record('revoked'), record('disabled'), record('active')]);
  const { result } = await offlineCli(f.stateDir, { beforeRecheck: () => f.store.forget(old.id) });
  assert.equal(result.reason, 'source_changed');
  const scoped = await openCopy((await offlineCli(f.stateDir)).result);
  assert.equal(scoped.data.chats.length, 1);
  assert.equal(scoped.data.counts.rawRecords, 1);
  for (const hidden of [old.id, off.id, first.ref.hash, 'revoked', 'prior', 'disabled']) {
    assert.equal(scoped.bytes.includes(hidden), false);
  }
  await f.capture(await f.register('revoked'), ['re-tracked']);
  const changed = await offlineCli(f.stateDir, {
    beforeRecheck: () => store.reassignScope(outcome.importId, 'reassigned', true)
  });
  assert.equal(changed.result.reason, 'source_changed');
  const current = await openCopy((await offlineCli(f.stateDir)).result);
  assert.equal(current.data.chats.length, 2);
  assert.equal(current.data.counts.rawRecords, 0);
  assert.equal(current.data.counts.verifiedAnswers, 0);
  assert.ok(!current.bytes.includes(first.ref.hash));
  const next = await offlineCli(f.stateDir, { args: ['export-history', '--profile-scope-id', 'reassigned'] });
  assert.equal(next.code, 3);
  assert.equal(next.result.rawRecords, 3);
  assert.equal(next.result.withSnapshot, 0);
  const only = await fixture(t);
  const { store: runs } = await saveRun(only, 'sole');
  const fragment = await offlineCli(only.stateDir, { chain: true });
  assert.equal(fragment.code, 3);
  assert.equal(fragment.result.fragmentsOnly, 1);
  assert.equal(fragment.result.verifiedAnswers, 1);
  await runs.archive('sole');
  assert.equal((await offlineCli(only.stateDir)).code, 4);
});

test('CLI interruption on either side of rename, competing writers and damaged destinations', async t => {
  const f = await fixture(t);
  const source = await f.register();
  await f.capture(source);
  const run = options => offlineCli(f.stateDir, options);
  const before = await run({ interrupt: 'before' });
  assert.equal(before.stdout, '');
  const base = path.join(f.stateDir, 'history-exports');
  const [scope] = await fs.readdir(base);
  const parent = path.join(base, scope);
  const [abandoned] = await fs.readdir(parent);
  assert.match(abandoned, /^\.stage-/);
  const abandonedManifest = path.join(parent, abandoned, 'manifest.json');
  const original = await fs.readFile(abandonedManifest);
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.code, 0);
  assert.deepEqual(a.result, b.result);
  const { root } = await openCopy(a.result);
  assert.deepEqual((await fs.readdir(parent)).sort(), [abandoned, path.basename(root)].sort());
  await f.capture(source, ['new']);
  const after = await run({ interrupt: 'after' });
  assert.equal(after.stdout, '');
  const published = await fs.readdir(parent);
  assert.equal(published.length, 3);
  const repeat = await run();
  assert.equal(repeat.code, 0);
  assert.notDeepEqual(repeat.result, a.result);
  const copy = await openCopy(repeat.result);
  assert.deepEqual((await fs.readdir(parent)).sort(), published.sort());
  const member = path.join(copy.root, copy.data.chats[0].sources[0].snapshot.original.path);
  await fs.writeFile(member, 'damaged');
  const retry = await run();
  assert.equal(retry.code, 1);
  assert.equal(retry.result.reason, 'archive_invalid');
  assert.equal(await fs.readFile(member, 'utf8'), 'damaged');
  assert.deepEqual(await fs.readFile(abandonedManifest), original);
  await openCopy(a.result);
});

test('revocations without the corresponding deletion history block re-export of a forgotten answer', async t => {
  const f = await fixture(t);
  const other = await f.register('unrelated');
  await f.store.forget(other.id);
  const source = await f.register();
  const run = await saveRun(f, 'old-run');
  assert.equal((await f.run()).verifiedAnswers, 1);
  await f.store.forget(source.id);
  assert.equal((await f.run()).status, 'empty');
  await alterRecord(f.store.statePath, state => {
    assert.equal(state.deletedSources.length, 2);
    state.deletedSources.pop();
  });
  const untouched = await fs.readFile(run.responsePath);
  const result = await offlineCli(f.stateDir);
  assert.equal(result.result.reason, 'unavailable');
  assert.equal(result.code, 1);
  assert.deepEqual(await fs.readFile(run.responsePath), untouched);
});

test('malformed text in a canonical snapshot cannot silently become a replacement character', async t => {
  const f = await fixture(t);
  const s = await f.register();
  await f.capture(s, ['whole']);
  const broken = await f.capture(s, ['bad\ud805text']);
  const result = await f.run();
  const { data, root } = await openCopy(result);
  assert.equal(result.status, 'partial');
  assert.equal(result.withSnapshot, 1);
  assert.equal(result.gaps, 1);
  assert.equal(data.chats[0].sources.find(r => r.latest).snapshot.reason, 'invalid');
  const names = await fs.readdir(path.join(root, 'members'));
  assert.equal(names.length, 2);
  assert.ok(!names.includes(hash(await fs.readFile(broken.file)) + '.json'));
});

test('malformed run provenance never authorizes a copy through input coercion', async t => {
  const f = await fixture(t);
  await saveRun(f, 'ok');
  const changes = [
    row => { row.vendorId = ['chatgpt']; },
    row => { delete row.kind; },
    row => { row.conversationUrl = [row.conversationUrl]; },
    row => { row.completionReceipt.conversationUrl = [row.conversationUrl]; },
    row => { row.completionReceipt.responsePath = [row.completionReceipt.responsePath]; },
    row => { row.revision = -1; }
  ];
  for (const [i, edit] of changes.entries()) {
    const { file } = await saveRun(f, 'invalid-' + i);
    await alterRecord(file, edit);
  }
  const result = await f.run();
  const { data } = await openCopy(result);
  assert.equal(result.verifiedAnswers, 1);
  assert.equal(data.unreadable, changes.length);
  assert.deepEqual(data.chats[0].sources.map(source => source.runId), ['ok']);
});

test('CLI on a fresh home never initializes Desktop and reports cancellation before publication', async t => {
  const home = await fixture(t);
  const stateDir = path.join(home.stateDir, '.agentify-desktop');
  const run = options => offlineCli(stateDir, { ...options, useHome: true });
  const absent = await run();
  assert.equal(absent.result.reason, 'unavailable');
  assert.deepEqual(await fs.readdir(home.stateDir), []);
  await fs.mkdir(stateDir, { mode: 0o700 });
  const f = historyFixture(stateDir);
  await f.capture(await f.register());
  const before = sourceTree(stateDir);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const stopped = await run({ beforeRecheck: child => assert.ok(child.kill(signal)) });
    assert.equal(stopped.code, 1);
    assert.equal(stopped.result.reason, 'cancelled');
    const root = path.join(stateDir, 'history-exports');
    const [scope] = await fs.readdir(root);
    assert.deepEqual(await fs.readdir(path.join(root, scope)), []);
  }
  const saved = await run();
  assert.equal(saved.code, 0);
  assert.equal(saved.result.knownChats, 1);
  assert.deepEqual(sourceTree(stateDir), before);
});

test('a replacement in private staging survives cleanup of a rejected copy', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  let replacement;
  const observed = atManifestWrite(t, async () => {
    const base = path.join(f.stateDir, 'history-exports');
    const [scope] = await fs.readdir(base);
    const [stage] = await fs.readdir(path.join(base, scope));
    const members = path.join(base, scope, stage, 'members');
    replacement = path.join(members, (await fs.readdir(members))[0]);
    await fs.rename(replacement, path.join(f.stateDir, 'displaced'));
    await fs.writeFile(replacement, 'different writer', { mode: 0o600, flag: 'wx' });
  });
  const failed = await f.run();
  observed();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.manifestPath, undefined);
  assert.equal(await fs.readFile(replacement, 'utf8'), 'different writer');
});

test('changing an empty run directory to a link prevents a tracked export', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  const runs = path.join(f.stateDir, 'runs');
  const unrelated = path.join(f.stateDir, 'unrelated');
  await fs.mkdir(runs);
  await fs.mkdir(unrelated);
  const observed = atManifestWrite(t, async () => {
    await fs.rename(runs, path.join(f.stateDir, 'previous'));
    await fs.symlink(unrelated, runs);
  });
  const changed = await f.run();
  observed();
  assert.equal(changed.reason, 'source_changed');
  assert.deepEqual(await fs.readdir(unrelated), []);
});

test('a recorded capture needs its own deletion even after a revocation ages out', async t => {
  const f = await fixture(t);
  const old = await f.register();
  const { ref } = await f.capture(old);
  const attempt = await f.store.beginAttempt(old.id);
  await f.store.commitUnchangedFreshness(attempt.id, { contentHash: ref.contentHash });
  await saveRun(f, 'saved');
  await f.store.forget(old.id);
  const other = await f.register('other');
  await f.store.forget(other.id);
  await alterRecord(f.store.generationsPath, generations => {
    assert.equal(generations.revokedLifetimes.length, 2);
    generations.revokedLifetimes.shift();
  });
  assert.equal((await f.run()).status, 'empty');
  await alterRecord(f.store.statePath, state => { state.deletedSources.shift(); });
  const result = await f.run();
  assert.equal(result.reason, 'unavailable');
  assert.equal(result.manifestPath, undefined);
});

test('a send without a tracked capture does not imply a deletion', async t => {
  const f = await fixture(t);
  await f.store.recordMutationStart({
    provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'thread'
  });
  await saveRun(f, 'ad-hoc');
  const result = await f.run();
  assert.equal(result.fragmentsOnly, 1);
  assert.equal(result.verifiedAnswers, 1);
});

test('a ready pin cannot revive an answer when both deletion records are missing', async t => {
  const f = await fixture(t);
  const old = await f.register();
  const { ref, file } = await f.capture(old);
  await saveRun(f, 'prior', { transcript: {
    state: 'ready', snapshotPath: file, liveSourceId: old.id,
    snapshotHash: ref.hash, contentHash: ref.contentHash, providerMessageId: 'message-1'
  } });
  assert.equal((await f.run()).verifiedAnswers, 1);
  await f.store.forget(old.id);
  assert.equal((await f.run()).status, 'empty');
  await fs.unlink(f.store.statePath);
  await fs.unlink(f.store.generationsPath);
  const { code, result } = await offlineCli(f.stateDir);
  assert.equal(result.reason, 'unavailable');
  assert.equal(code, 1);
  assert.equal(result.manifestPath, undefined);
});

test('a leftover download registration cannot revive a file on re-tracking', async t => {
  const f = await fixture(t);
  const old = await f.register();
  const bytes = Buffer.from('prior attachment');
  const descriptor = attachment(old, 0, bytes.length);
  const prepare = (_, turns) => { turns[0].attachments = [descriptor]; };
  await f.capture(old, [prompt], prepare);
  const { index, file } = await registerFile(f, old, descriptor, bytes);
  assert.equal((await f.run()).filesCopied, 1);
  const sync = createTranscriptSyncService({
    store: f.store, blobs: f.blobs, localArtifactIndex: index,
    capture: { captureOwnedSource: assert.fail }, providerTabOperations: createProviderTabOperationLeases()
  });
  const rename = fs.rename;
  let interrupted = false;
  t.mock.method(fs, 'rename', async (from, to) => {
    if (to === index.indexPath) {
      interrupted = true;
      throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    }
    return rename(from, to);
  });
  await sync.forget(old.id);
  assert.equal(interrupted, true);
  assert.equal((await f.run()).status, 'empty');
  const fresh = await f.register();
  assert.notEqual(old.id, fresh.id);
  assert.equal(attachment(fresh, 0, bytes.length).fileKey, descriptor.fileKey);
  await f.capture(fresh, ['fresh'], prepare);
  const { result } = await offlineCli(f.stateDir);
  const copy = await openCopy(result);
  assert.equal(result.filesCopied, 0);
  assert.equal(result.missingFiles, 1);
  assert.equal(copy.data.chats[0].sources.find(s => s.kind === 'asset').file.reason, 'incomplete');
  assert.equal((await fs.readdir(path.join(copy.root, 'members'))).some(n => n.endsWith('.bin')), false);
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('explicit prompt prefixes remain separate from the prompt and from packed replay', async t => {
  const f = await fixture(t);
  const prefix = 'Only include 2025.\n保留前缀  ';
  const original = await saveRun(f, 'original');
  const blocked = await saveRun(f, 'blocked');
  const invalid = await saveRun(f, 'invalid');
  const empty = await saveRun(f, 'empty');
  await alterRecord(original.file, r => {
    r.logicalRequest.promptPrefix = prefix;
    r.materializedReplay.promptPrefix = 'packed context';
  });
  await alterRecord(blocked.file, r => { r.logicalRequest.promptPrefix = 'Bearer ' + 'x'.repeat(16); });
  await alterRecord(invalid.file, r => { r.logicalRequest.promptPrefix = ['unexpected']; });
  await alterRecord(empty.file, r => { r.logicalRequest.promptPrefix = ''; });
  const { result } = await offlineCli(f.stateDir);
  const { read, data, root } = await openCopy(result);
  const byId = new Map(data.chats[0].sources.map(s => [s.runId, s]));
  assert.ok(byId.get('original').promptPrefix, 'missing authored prefix');
  assert.deepEqual(await read(byId.get('original').promptPrefix), Buffer.from(prefix));
  assert.deepEqual(byId.get('blocked').promptPrefix, { reason: 'withheld' });
  assert.deepEqual(byId.get('invalid').promptPrefix, { reason: 'invalid' });
  assert.equal(Object.hasOwn(byId.get('empty'), 'promptPrefix'), false);
  for (const source of byId.values()) {
    assert.deepEqual(await read(source.request), Buffer.from(prompt));
    assert.deepEqual(await read(source.answer), Buffer.from(answer));
  }
  assert.equal(result.gaps, 3);
  assert.equal(result.verifiedAnswers, 4);
  assert.equal((await fs.readdir(path.join(root, 'members'))).length, 3);
});

for (const state of ['open', 'interrupted']) {
  test('an ' + state + ' import still counts a gap when its committed rows are excluded', async t => {
    const f = await fixture(t);
    const revoked = await f.register('excluded-thread');
    await f.store.forget(revoked.id);
    const { store, outcome } = await importZip(f, [record('excluded-thread')]);
    assert.equal((await f.run()).status, 'empty');
    await f.capture(await f.register('visible'));
    assert.equal((await f.run()).status, 'saved');
    await alterRecord(store.statePath, raw => {
      const [item] = raw.imports;
      item.capacity.recordCount = 2;
      item.status = state === 'open' ? 'open' : 'partial';
      if (state === 'interrupted') item.suspension = { reason: 'interrupted', observedAt: item.updatedAt };
    });
    const { result, code } = await offlineCli(f.stateDir);
    const { data, bytes } = await openCopy(result);
    assert.equal(result.status, 'partial');
    assert.equal(code, 3);
    assert.equal(result.gaps, 1);
    assert.equal(result.rawRecords, 0);
    assert.equal(data.imports.length, 0);
    assert.equal(data.unfinishedImports, 1);
    assert.equal(bytes.includes(outcome.importId), false);
    assert.equal(bytes.includes('excluded-thread'), false);
  });
}

for (const change of ['archived run', 'changed answer', 'changed member', 'added member']) {
  test('publication observes a late change during source verification for ' + change, async t => {
    const f = await fixture(t);
    await f.capture(await f.register());
    const { store, responsePath } = await saveRun(f, 'late');
    const base = path.join(f.stateDir, 'history-exports');
    const open = fs.open;
    let checks = 0;
    let modified;
    t.mock.method(fs, 'open', async (file, ...args) => {
      if (file === f.store.statePath && ++checks === 2) {
        if (change === 'archived run') await store.archive('late');
        else if (change === 'changed answer') await fs.writeFile(responsePath, Buffer.alloc(Buffer.byteLength(answer)));
        else {
          const [scope] = await fs.readdir(base);
          const [stage] = await fs.readdir(path.join(base, scope));
          const members = path.join(base, scope, stage, 'members');
          if (change === 'changed member') {
            modified = path.join(members, (await fs.readdir(members))[0]);
            await fs.writeFile(modified, Buffer.alloc((await fs.stat(modified)).size));
          } else {
            modified = path.join(members, 'unrelated');
            await fs.writeFile(modified, 'other writer', { mode: 0o600, flag: 'wx' });
          }
        }
      }
      return open(file, ...args);
    });
    const result = await f.run();
    assert.ok(checks >= 2);
    assert.equal(result.reason, modified ? 'archive_invalid' : 'source_changed');
    const [scope] = await fs.readdir(base);
    const siblings = await fs.readdir(path.join(base, scope));
    assert.ok(siblings.every(name => name.startsWith('.stage-')), 'published the rejected tree');
    if (modified) await fs.access(modified);
    const retry = await f.run();
    await openCopy(retry);
    assert.equal(retry.verifiedAnswers, modified ? 1 : 0);
  });
}

test('publication syncs every destination parent, including reuse after lost acknowledgement', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  const synced = new Set();
  const open = fs.open;
  const rename = fs.rename;
  let committed;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => {
      await sync();
      synced.add(file);
    };
    return handle;
  });
  t.mock.method(fs, 'rename', async (src, dst) => {
    await rename(src, dst);
    if (path.basename(src).startsWith('.stage-')) {
      committed = dst;
      throw new Error('lost acknowledgement');
    }
  });
  assert.equal((await f.run()).reason, 'io');
  assert.ok(committed);
  const parent = path.dirname(committed);
  const ancestors = [f.stateDir, path.dirname(parent)];
  const established = ancestors.map(dir => synced.has(dir));
  synced.clear();
  const { root } = await openCopy(await f.run());
  assert.equal(root, committed);
  assert.deepEqual([...established, synced.has(parent)], [true, true, true]);
});

function countReads(t, paths) {
  const reads = new Map(paths.map(file => [file, 0]));
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    const handle = await open(file, ...args);
    if (reads.has(file)) {
      for (const name of ['readFile', 'createReadStream']) {
        const read = handle[name].bind(handle);
        handle[name] = (...options) => {
          reads.set(file, reads.get(file) + 1);
          return read(...options);
        };
      }
    }
    return handle;
  });
  return () => [...reads.values()];
}

test('each registered path is verified once plus the cutoff check across versions', async t => {
  const f = await fixture(t);
  const s = await f.register();
  const bytes = Buffer.alloc(512 * 1024, 0xa5);
  const attachments = [attachment(s, 0, bytes.length), attachment(s, 1, bytes.length)];
  const paths = [];
  for (const item of attachments) paths.push((await registerFile(f, s, item, bytes)).file);
  for (let i = 0; i < 4; i++) {
    await f.capture(s, [prompt, 'version ' + i], (_, turns) => { turns[0].attachments = attachments; });
  }
  const reads = countReads(t, paths);
  const result = await f.run();
  const { data, read } = await openCopy(result);
  const refs = data.chats[0].sources.filter(ref => ref.kind === 'asset');
  assert.equal(refs.length, 8);
  assert.equal(result.filesCopied, 2);
  assert.deepEqual(await read(refs[0].file), bytes);
  assert.deepEqual(reads(), [2, 2]);
  await fs.writeFile(paths[1], Buffer.alloc(bytes.length));
  const changed = await f.run();
  assert.equal(changed.missingFiles, 1);
  assert.equal(changed.filesCopied, 1);
});

test('repeated attempts keep all references while reading one snapshot plus its cutoff check', async t => {
  const f = await fixture(t);
  const s = await f.register();
  const { ref, file } = await f.capture(s);
  for (let i = 0; i < 3; i++) {
    const attempt = await f.store.beginAttempt(s.id);
    await f.store.commitUnchangedFreshness(attempt.id, { contentHash: ref.contentHash });
  }
  const reads = countReads(t, [file]);
  const { data, read } = await openCopy(await f.run());
  const refs = data.chats[0].sources;
  assert.equal(new Set(refs.map(r => r.attemptId)).size, 4);
  assert.deepEqual(refs.map(r => r.snapshot.snapshotHash), Array(4).fill(ref.hash));
  assert.equal(refs.filter(r => r.latest).length, 1);
  assert.deepEqual(reads(), [2]);
  assert.deepEqual(await read(refs[0].snapshot.original), await fs.readFile(file));
});

for (const options of [['-h'], ['--profile-scope-id', '--help'], ['--destination', '/invalid', '--help'],
  ['--help', '--help'], ['--unknown', '--help'], ['-h', '--profile-scope-id', 'work']]) {
  test('offline help and argument validation for ' + options.join(' '), async t => {
    const f = await fixture(t);
    const dir = await fs.realpath(f.stateDir);
    const [launcher] = await declaredBins(dir);
    const call = await offlineCli(dir, { launcher, args: ['export-history', ...options], chain: true });
    if (options.length === 1) {
      assert.equal(call.code, 0);
      assert.match(call.stdout, /export-history \[--profile-scope-id ID\]/);
    } else {
      assert.equal(call.code, 2);
      assert.equal(call.result.reason, 'invalid_input');
    }
    assert.deepEqual(await fs.readdir(dir), ['bin']);
  });
}

for (const binding of ['ready snapshot', 'explicit source']) {
  test('a new library cannot replace missing deletion history for a run with ' + binding, async t => {
    const f = await fixture(t);
    const old = await f.register();
    const { ref, file } = await f.capture(old);
    const run = await saveRun(f, 'prior', { transcript: binding === 'ready snapshot' ? {
      state: 'ready', snapshotPath: file, liveSourceId: old.id,
      snapshotHash: ref.hash, contentHash: ref.contentHash, providerMessageId: 'message-1'
    } : undefined });
    if (binding === 'explicit source') {
      await alterRecord(run.file, record => { record.logicalRequest.liveSourceId = old.id; });
    }
    assert.equal((await f.run()).verifiedAnswers, 1);
    await f.store.forget(old.id);
    assert.equal((await f.run()).status, 'empty');
    await fs.unlink(f.store.statePath);
    await fs.unlink(f.store.generationsPath);
    const fresh = historyFixture(f.stateDir);
    const source = await fresh.register();
    assert.notEqual(source.id, old.id);
    await fresh.capture(source, ['fresh']);
    const { result } = await offlineCli(f.stateDir);
    assert.equal(result.reason, 'unavailable');
    assert.equal(result.manifestPath, undefined);
  });
}

for (const evidence of ['content hash', 'path', 'answer ID', 'conflicting source']) {
  test('a damaged ready pin still needs deletion history for its ' + evidence, async t => {
    const f = await fixture(t);
    const old = await f.register();
    const { ref, file } = await f.capture(old);
    const pin = { state: 'ready', liveSourceId: old.id };
    if (evidence === 'content hash') pin.contentHash = ref.contentHash;
    if (evidence === 'path') pin.snapshotPath = file;
    if (evidence === 'answer ID') pin.providerMessageId = 'message-1';
    await saveRun(f, 'old', { transcript: pin });
    assert.equal((await f.run()).verifiedAnswers, 1);
    await f.store.forget(old.id);
    assert.equal((await f.run()).status, 'empty');
    await fs.unlink(f.store.statePath);
    await fs.unlink(f.store.generationsPath);
    const fresh = historyFixture(f.stateDir);
    const thread = evidence === 'conflicting source' ? 'thread' : 'unrelated';
    await fresh.capture(await fresh.register(thread), ['fresh']);
    const { result } = await offlineCli(f.stateDir);
    assert.equal(result.reason, 'unavailable');
    assert.equal(result.manifestPath, undefined);
  });
}

test('invalid source IDs leave anonymous gaps without blocking unrelated evidence', async t => {
  const f = await fixture(t);
  await f.capture(await f.register('visible'));
  await saveRun(f, 'valid', { thread: 'visible' });
  const bad = [[], '', {}, ['looks-valid']];
  for (const [index, id] of bad.entries()) {
    const run = await saveRun(f, 'broken-' + index, { thread: 'bad-' + index });
    if (index % 2 === 0) await alterRecord(run.file, r => { r.logicalRequest.liveSourceId = id; });
    else await run.store.attachTranscript('broken-' + index, { state: 'ready', liveSourceId: id, snapshotHash: {} });
  }
  const { result } = await offlineCli(f.stateDir);
  const { data, bytes } = await openCopy(result);
  assert.equal(result.knownChats, 1);
  assert.equal(result.verifiedAnswers, 1);
  assert.equal(result.gaps, bad.length);
  assert.equal(data.unreadable, bad.length);
  assert.equal(bytes.includes('broken-'), false);
});

test('a malformed optional hash cannot erase the run or identify a missing source', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  await f.capture(await f.register('unrelated'));
  const run = await saveRun(f, 'tracked');
  await run.store.attachTranscript('tracked', { state: 'ready', snapshotHash: [] });
  const { result } = await offlineCli(f.stateDir);
  const { data, read } = await openCopy(result);
  assert.equal(result.knownChats, 2);
  assert.equal(result.verifiedAnswers, 1);
  assert.equal(result.gaps, 1);
  const entry = data.chats.flatMap(chat => chat.sources).find(s => s.kind === 'run');
  assert.equal(entry.snapshot.reason, 'invalid');
  assert.deepEqual(await read(entry.answer), Buffer.from(answer));
});

for (const reuse of [false, true]) {
  for (const change of ['add member', 'alter manifest']) {
    test('final verification rejects a concurrent ' + change + (reuse ? ' on reuse' : ' on first publication'), async t => {
      const f = await fixture(t);
      await f.capture(await f.register());
      if (reuse) assert.equal((await f.run()).status, 'saved');
      const open = fs.open;
      let root;
      let changed = false;
      t.mock.method(fs, 'open', async (file, ...args) => {
        if (path.basename(file) === 'manifest.json' && /^[a-f0-9]{64}$/.test(path.basename(path.dirname(file)))) {
          root = path.dirname(file);
          if (change === 'add member' && !changed) {
            changed = true;
            await fs.writeFile(path.join(root, 'members', 'extra'), 'extra', { mode: 0o600, flag: 'wx' });
          }
        } else if (root && path.dirname(file) === path.join(root, 'members') && !changed) {
          changed = true;
          const manifest = path.join(root, 'manifest.json');
          await fs.writeFile(manifest, Buffer.alloc((await fs.stat(manifest)).size));
        }
        return open(file, ...args);
      });
      const result = await f.run();
      assert.ok(changed);
      assert.equal(result.reason, 'archive_invalid');
      assert.equal(result.manifestPath, undefined);
      assert.equal((await f.run()).reason, 'archive_invalid');
    });
  }
}

for (const code of ['ENOTSUP', 'EINVAL', 'EIO']) {
  test('unsupported or failed directory sync with ' + code + ' prevents acknowledgement', async t => {
    const f = await fixture(t);
    await f.capture(await f.register());
    const open = fs.open;
    const base = path.join(f.stateDir, 'history-exports');
    let afterRename = false;
    let failing = true;
    let attempts = 0;
    t.mock.method(fs, 'open', async (file, ...args) => {
      const handle = await open(file, ...args);
      if (failing && (afterRename ? path.dirname(file) === base : file === f.stateDir)) {
        handle.sync = async () => {
          attempts++;
          throw Object.assign(new Error('sync failed'), { code });
        };
      }
      return handle;
    });
    const first = await f.run();
    assert.equal(attempts, 1);
    assert.equal(first.reason, 'io');
    assert.equal(first.manifestPath, undefined);
    afterRename = true;
    for (let i = 0; i < 2; i++) {
      const result = await f.run();
      assert.equal(attempts, i + 2);
      assert.equal(result.reason, 'io');
      assert.equal(result.manifestPath, undefined);
    }
    failing = false;
    const { root } = await openCopy(await f.run());
    assert.deepEqual(await fs.readdir(path.dirname(root)), [path.basename(root)]);
  });
}

test('standalone help works for the launcher and its existing command names', async t => {
  const f = await fixture(t);
  const dir = await fs.realpath(f.stateDir);
  const [launcher] = await declaredBins(dir);
  for (const args of [['--help'], ['-h'], ['help'], ['gui', '--help'], ['mcp', '-h']]) {
    const { code, stdout } = await offlineCli(dir, { launcher, args, chain: true });
    assert.equal(code, 0);
    assert.match(stdout, /export-history \[--profile-scope-id ID\]/);
  }
  assert.deepEqual(await fs.readdir(dir), ['bin']);
});

for (const selection of ['foreign', 'disabled', 'forgotten', 'tracked again']) {
  for (const issue of ['invalid', 'missing']) {
    test(issue + ' references cannot affect an export when the chat is ' + selection, async t => {
      const f = await fixture(t);
      await f.capture(await f.register('visible'));
      const s = await f.register('hidden', selection === 'foreign' ? 'other' : 'profile-main');
      if (selection === 'disabled') await f.store.setEnabled(s.id, false);
      if (selection === 'forgotten' || selection === 'tracked again') await f.store.forget(s.id);
      if (selection === 'tracked again') await f.capture(await f.register('hidden'), ['new']);
      const before = await f.run();
      assert.equal(before.status, 'saved');
      const options = { thread: 'hidden', scope: s.identity.profileScopeId };
      const run = await saveRun(f, 'bad-request', options);
      await alterRecord(run.file, record => {
        record.logicalRequest.liveSourceId = issue === 'invalid' ? {} : 'source-absent';
      });
      await saveRun(f, 'bad-pin', { ...options, transcript: {
        state: 'ready', liveSourceId: issue === 'invalid' ? [] : 'source-absent', contentHash: 'c'.repeat(64)
      } });
      assert.deepEqual(await f.run(), before);
    });
  }
}

for (const damage of ['upper case', 'truncation', 'source ID alone']) {
  test('a registered source still requires deletion history with ' + damage, async t => {
    const f = await fixture(t);
    const old = await f.register();
    const { ref } = await f.capture(old);
    const pin = { state: 'ready', liveSourceId: old.id };
    if (damage === 'upper case') pin.snapshotHash = ref.hash.toUpperCase();
    if (damage === 'truncation') pin.snapshotHash = ref.hash.slice(0, -1);
    await saveRun(f, 'lost', { transcript: pin });
    const before = await f.run();
    assert.equal(before.verifiedAnswers, 1);
    await f.store.forget(old.id);
    assert.equal((await f.run()).status, 'empty');
    await fs.unlink(f.store.statePath);
    await fs.unlink(f.store.generationsPath);
    const fresh = historyFixture(f.stateDir);
    await fresh.capture(await fresh.register('unrelated'), ['fresh']);
    const { code, result } = await offlineCli(f.stateDir);
    assert.equal(result.reason, 'unavailable');
    assert.equal(code, 1);
    assert.equal(result.manifestPath, undefined);
    assert.deepEqual(await fs.readdir(path.dirname(path.dirname(before.manifestPath))),
      [path.basename(path.dirname(before.manifestPath))]);
  });
}

for (const damage of ['only answer ID', 'only hash', 'only path', 'malformed source ID', 'malformed after re-tracking']) {
  test('a current request retains its answer despite pin damage: ' + damage, async t => {
    const f = await fixture(t);
    if (damage === 'malformed after re-tracking') await f.store.forget((await f.register()).id);
    const s = await f.register();
    const { ref, file } = await f.capture(s);
    const pin = { state: 'ready' };
    if (damage === 'only answer ID') pin.providerMessageId = 'message-1';
    if (damage === 'only hash') pin.contentHash = ref.contentHash;
    if (damage === 'only path') pin.snapshotPath = file;
    if (damage.startsWith('malformed')) pin.liveSourceId = [s.id];
    const run = await saveRun(f, 'bound', { transcript: pin });
    await alterRecord(run.file, record => { record.logicalRequest.liveSourceId = s.id; });
    const result = await f.run();
    const { data, read } = await openCopy(result);
    assert.equal(result.verifiedAnswers, 1);
    assert.equal(result.gaps, 1);
    assert.equal(data.unreadable, 0);
    const entry = data.chats[0].sources.find(ref => ref.kind === 'run');
    assert.equal(entry.snapshot.reason, 'invalid');
    assert.deepEqual(await read(entry.request), Buffer.from(prompt));
    assert.deepEqual(await read(entry.answer), Buffer.from(answer));
  });
}
