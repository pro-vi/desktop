import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureArtifactsDir, registerArtifact } from '../artifact-store.mjs';
import { offlineCli } from '../scripts/e2e-history-export.mjs';
import { exportHistory } from '../history-export.mjs';
import { attachment, hash, historyFixture, registerFile, saveRun, url } from './fixtures/history.mjs';

async function fixture(t) {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-index-'));
  t.after(() => fs.rm(stateDir, { recursive: true, force: true }));
  const run = async (args, query) => {
    const { result, code } = await offlineCli(stateDir, { args, query, denyWrite: args[0] !== 'index-history' });
    assert.equal(code, 0, JSON.stringify(result));
    return result;
  };
  return { ...historyFixture(stateDir), run };
}

async function readArtifact(f, id, text, meta = {}) {
  const tab = { tabId: randomUUID(), vendorId: 'chatgpt', tabKey: 'sample' };
  const dir = await ensureArtifactsDir({ ...tab, stateDir: f.stateDir });
  const file = path.join(dir, 'conversation-transcript-' + randomUUID() + '.md');
  await fs.writeFile(file, text, { mode: 0o600 });
  return registerArtifact({
    ...tab, stateDir: f.stateDir, kind: 'transcript', mime: 'text/markdown',
    filePath: file, source: 'agentify_read_conversation',
    meta: { role: 'conversation_transcript', sha256: hash(text), servedUrl: url(id), ...meta }
  });
}

test('one private archive index finds older turns and run fragments across restarts', async t => {
  const f = await fixture(t);
  const source = await f.register();
  await f.capture(source, ['Where is the bell?', 'In the archive room.']);
  await f.capture(source, ['Where is the bell?', 'Now in the museum.']);
  await f.capture(await f.register('other', 'work'), ['hidden', 'archive room']);
  await saveRun(f, 'fragment', { thread: 'fragment', request: 'first voyage', text: 'South by sea.' });
  const copy = await exportHistory({ stateDir: f.stateDir });
  const index = await f.run(['index-history', copy.manifestPath]);
  assert.equal(index.chats, 2);
  assert.equal(index.snapshots, 2);
  assert.equal(index.runs, 1);
  assert.equal((await fs.stat(index.indexPath)).mode & 0o777, 0o600);
  assert.equal(path.basename(index.indexPath), hash(await fs.readFile(index.indexPath)) + '.json');
  assert.deepEqual(await f.run(['index-history', copy.manifestPath]), index);
  const old = await f.run(['search-history', index.indexPath], 'archive room');
  assert.equal(old.hits.length, 1);
  assert.equal(old.hits[0].chat, 'thread');
  assert.equal(old.hits[0].role, 'assistant');
  assert.equal(old.hits[0].start, 7);
  assert.equal(old.hits[0].preview, undefined);
  const repeated = await f.run(['search-history', index.indexPath], 'Where is the bell?');
  assert.equal(repeated.hits.length, 1);
  assert.equal(repeated.hits[0].occurrences, 2);
  const fragment = await f.run(['search-history', index.indexPath], 'voyage');
  assert.equal(fragment.hits[0].kind, 'run');
  const answer = await f.run(['read-history', index.indexPath, String(fragment.hits[0].hit), '--reply']);
  assert.equal(answer.text, 'South by sea.');
});

test('registered rendered reads stay unassigned, keep role-like text intact and honor forgetting', async t => {
  const f = await fixture(t);
  const source = await f.register('retired', 'work');
  const text = 'User\nUnusual observation\n\nAssistant\nA label inside a quote\n\nAssistant\nAn answer';
  await readArtifact(f, 'good', text, { servedUrl: 'https://chatgpt.com/g/g-p-field/c/good' });
  await readArtifact(f, 'unaddressed', 'wrong input', { servedUrl: null });
  await readArtifact(f, 'retired', 'revoked');
  await readArtifact(f, 'incorrect', 'altered', { sha256: hash('original') });
  await f.store.forget(source.id);
  await f.register('retired', 'work');
  const found = await f.run(['index-history', '--reads']);
  assert.equal(found.chats, 1);
  assert.equal(found.reads, 1);
  assert.equal(found.skipped, 3);
  const entries = await f.run(['search-history', found.indexPath, '--project', 'g-p-field'], 'observation');
  assert.equal(entries.hits.length, 1);
  const hit = entries.hits[0];
  assert.equal(hit.kind, 'rendered');
  assert.equal(hit.role, undefined);
  const result = await f.run(['read-history', found.indexPath, String(hit.hit)]);
  assert.equal(result.text, text);
  assert.equal(result.profileScopeId, null);
  assert.equal(result.completeness, 'unknown');
  const none = await f.run(['search-history', found.indexPath], 'revoked');
  assert.equal(none.hits.length, 0);
  assert.equal((await exportHistory({ stateDir: f.stateDir })).withSnapshot, 0);
});

test('file lookup rechecks the copied bytes and reports a missing file as a gap', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const bytes = Buffer.from([0, 1, 2, 255]);
  const files = [attachment(source, 0, bytes.length), attachment(source, 1, bytes.length)];
  await f.capture(source, ['form', 'receipt'], (_, turns) => { turns[0].attachments = files; });
  await registerFile(f, source, files[0], bytes);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const { hits } = await f.run(['search-history', indexPath, '--role', 'file'], 'repeated name');
  assert.equal(hits.length, 2);
  const missing = hits.find(h => h.fileState === 'missing');
  const present = hits.find(h => h.fileState === 'copied');
  assert.ok(missing && present);
  const read = ['read-history', indexPath, String(present.hit)];
  const result = await f.run(read);
  assert.deepEqual(await fs.readFile(result.filePath), bytes);
  assert.equal(result.fileKey, files[0].fileKey);
  await fs.writeFile(result.filePath, Buffer.alloc(bytes.length));
  const changed = await offlineCli(f.stateDir, { args: read });
  assert.equal(changed.code, 1);
  assert.equal(changed.result.reason, 'archive_invalid');
});

test('a repeated question opens the latest tracked reply and exposes earlier versions', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const request = '🕰 Where are the maps?';
  const first = await f.capture(source, [request, 'Archive.']);
  const latest = await f.capture(source, [request, 'Gallery.', 'Details follow.', 'Next question?'], (_, turns) => {
    turns[2].role = 'assistant';
    turns[3].role = 'user';
  });
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const args = ['search-history', indexPath, '--role', 'user'];
  const one = await f.run(args, 'maps?');
  assert.equal(one.completeness, 'unknown');
  assert.equal(one.total, 1);
  assert.equal(one.hits[0].occurrences, 2);
  const current = await f.run(['read-history', indexPath, String(one.hits[0].hit), '--reply']);
  assert.equal(current.version, latest.snapshot.snapshotHash);
  assert.equal(current.text, 'Gallery.');
  assert.equal(current.moreReplies.length, 1);
  assert.equal((await f.run(['read-history', indexPath, String(current.moreReplies[0])])).text, 'Details follow.');
  const versions = await f.run([...args, '--versions'], 'maps?');
  assert.equal(versions.total, 2);
  const earlier = versions.hits.find(hit => hit.hit !== one.hits[0].hit);
  const old = await f.run(['read-history', indexPath, String(earlier.hit), '--reply']);
  assert.equal(old.version, first.snapshot.snapshotHash);
  assert.equal(old.text, 'Archive.');
  const end = await f.run(args, 'Next question');
  assert.equal((await f.run(['read-history', indexPath, String(end.hits[0].hit), '--reply'])).missingReply, true);
});

test('chat and file inventory needs no phrase and paginates before offering any text', async t => {
  const f = await fixture(t);
  const source = await f.register();
  await f.capture(source, ['🔭 中文', 'Echo'], (input, turns) => {
    input.conversationUrl = 'https://chatgpt.com/g/g-p-sky/c/thread';
    turns[0].attachments = [attachment(source, 0, 3)];
  });
  await f.capture(await f.register('second'), ['🔭 中文', 'Echo']);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const all = ['search-history', indexPath, '--list'];
  const files = await f.run([...all, '--role', 'file']);
  assert.equal(files.total, 1);
  assert.equal(files.hits[0].fileState, 'missing');
  const inventory = [...all, '--chat', 'thread', '--limit', '1'];
  const page = await f.run(inventory);
  assert.equal(page.total, 3);
  assert.equal(page.hits[0].preview, undefined);
  assert.equal(page.next, 1);
  const more = await f.run([...inventory, '--offset', String(page.next)]);
  assert.equal(more.hits[0].hit, files.hits[0].hit);
  const found = await f.run(['search-history', indexPath, '--project', 'g-p-sky', '--preview', '4'], '中');
  assert.equal(found.total, 1);
  assert.equal(found.hits[0].preview, ' 中文');
  const read = ['read-history', indexPath, String(found.hits[0].hit)];
  const opening = await f.run([...read, '--chars', '2']);
  assert.equal(opening.text, '🔭');
  assert.equal((await f.run([...read, '--start', String(opening.next)])).text, ' 中文');
  assert.equal((await offlineCli(f.stateDir, { args: [...read, '--start', '1'] })).code, 2);
});

test('an incomplete response stays visible without claiming a missing answer is text', async t => {
  const f = await fixture(t);
  const { responsePath } = await saveRun(f, 'sample', { text: 'old reply', request: 'missing reply' });
  await fs.writeFile(responsePath, 'new reply');
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const found = await f.run(['search-history', indexPath], 'missing reply');
  assert.equal(found.hits.length, 1);
  assert.equal(found.hits[0].kind, 'run');
  const reply = await f.run(['read-history', indexPath, String(found.hits[0].hit), '--reply']);
  assert.equal(reply.missingReply, true);
  assert.equal(reply.reason, 'changed');
  assert.equal(reply.text, undefined);
});

test('a Project search follows verified run destinations, never tentative or conflicting links', async t => {
  const f = await fixture(t);
  const project = 'g-p-' + 'b'.repeat(32);
  const link = id => 'https://chatgpt.com/g/' + project + '-old-label/c/' + id;
  for (const id of ['receipt', 'run', 'source', 'conflict', 'mismatch']) {
    const { file } = await saveRun(f, id, { thread: id, request: 'library schedule', text: 'Monday.' });
    const row = JSON.parse(await fs.readFile(file));
    if (id === 'receipt') row.completionReceipt.conversationUrl = link(id);
    if (id === 'run') row.conversationUrl = link(id);
    if (id === 'source') row.sourceChatUrl = link(id);
    if (id === 'conflict') {
      row.conversationUrl = link(id);
      row.completionReceipt.conversationUrl = 'https://chatgpt.com/g/g-p-winter/c/' + id;
    }
    if (id === 'mismatch') row.completionReceipt.conversationUrl = link('other');
    await fs.writeFile(file, JSON.stringify(row));
  }
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const manifest = JSON.parse(await fs.readFile(manifestPath));
  assert.equal(manifest.chats.length, 4);
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const args = ['search-history', indexPath, '--project', project, '--limit', '1'];
  const page = await f.run(args, 'schedule');
  assert.equal(page.total, 2);
  const next = await f.run([...args, '--offset', String(page.next)], 'schedule');
  assert.deepEqual([page.hits[0].chat, next.hits[0].chat].sort(), ['receipt', 'run']);
  assert.equal(page.hits[0].scopeInferred, true);
  assert.equal((await f.run(['search-history', indexPath], 'schedule')).total, 4);
  assert.equal(JSON.stringify(manifest).includes('old-label'), false);
});

test('only the identified active branch of an imported Project is searchable', async t => {
  const f = await fixture(t);
  const { record, importZip } = await import('./fixtures/history.mjs');
  const project = 'g-p-' + 'a'.repeat(32);
  await importZip(f, [
    { ...record('known', 'Located in Shanghai'), gizmo_id: project },
    { ...record('other', 'Located in Shanghai'), project_id: project, gizmo_id: 'g-p-' + 'b'.repeat(32) },
    record('outside', 'Located in Shanghai')
  ]);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const hits = await f.run(['search-history', indexPath, '--project', project], 'Shanghai');
  assert.deepEqual(hits.hits.map(x => x.chat), ['known']);
  const alternate = await f.run(['search-history', indexPath], 'alternate reply');
  assert.equal(alternate.total, 0);
});

test('saved reads require deletion history, unique registrations, safe storage and private text', async t => {
  const f = await fixture(t);
  const untouched = await readArtifact(f, 'good', 'kept');
  const args = ['index-history', '--reads'];
  const missingState = await offlineCli(f.stateDir, { args });
  assert.equal(missingState.code, 1);
  assert.equal(missingState.result.reason, 'unavailable');
  const off = await f.register('disabled', 'elsewhere');
  await f.store.setEnabled(off.id, false);
  await readArtifact(f, 'disabled', 'not authorized');
  await readArtifact(f, 'signed', 'A link https://example.invalid/download?sig=synthetic');
  await readArtifact(f, 'ambiguous', 'origin', { servedUrl: 'https://chatgpt.com/share/ambiguous' });
  await readArtifact(f, 'wrong', 'address', { servedUrl: 'https://example.invalid/c/wrong' });
  const writable = await readArtifact(f, 'permissions', 'insecure');
  await fs.chmod(writable.path, 0o644);
  const linked = await readArtifact(f, 'linked', 'kept');
  await fs.rename(linked.path, linked.path + '.original');
  await fs.symlink(untouched.path, linked.path);
  const repeated = await readArtifact(f, 'duplicate', 'duplicate');
  const ledger = path.join(f.stateDir, 'artifacts', 'index.jsonl');
  await fs.appendFile(ledger, JSON.stringify(repeated) + '\n');
  const result = await f.run(args);
  assert.equal(result.reads, 1);
  assert.equal(result.skipped, 8);
  assert.equal(result.completeness, 'unknown');
  const bytes = await fs.readFile(result.indexPath);
  assert.deepEqual(JSON.parse(bytes).texts, ['kept']);
  await fs.appendFile(ledger, '{"id":"a","id":"b"}\n');
  assert.equal((await offlineCli(f.stateDir, { args })).code, 1);
  assert.deepEqual(await fs.readFile(result.indexPath), bytes);
});

test('changing a read while indexing prevents publication and keeps the prior copy', async t => {
  const f = await fixture(t);
  await f.register();
  const read = await readArtifact(f, 'initial', 'original body');
  const original = await f.run(['index-history', '--reads']);
  const added = await readArtifact(f, 'added', 'new body');
  const { indexHistory } = await import('../history-index.mjs');
  const open = fs.open;
  let changed = false;
  t.mock.method(fs, 'open', async (name, ...args) => {
    if (!changed && path.basename(name) === added.name && await fs.realpath(name) === added.path) {
      changed = true;
      await fs.writeFile(read.path, 'altered bytes');
    }
    return open(name, ...args);
  });
  await assert.rejects(indexHistory({ stateDir: f.stateDir, source: '--reads' }), /source_changed/);
  assert.equal(changed, true);
  assert.deepEqual(await fs.readdir(path.dirname(original.indexPath)), [path.basename(original.indexPath)]);
  assert.equal(hash(await fs.readFile(original.indexPath)) + '.json', path.basename(original.indexPath));
});

test('damaged members, indexes, model data and unexpected files are refused without exposing text', async t => {
  const f = await fixture(t);
  await f.capture(await f.register(), ['book request', 'book arrived']);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const build = ['index-history', manifestPath];
  const { indexPath } = await f.run(build);
  const search = ['search-history', indexPath, '--meaning'];
  const missing = await offlineCli(f.stateDir, { args: search, query: 'book' });
  assert.equal(missing.result.reason, 'embeddings_missing');
  await fs.writeFile(indexPath + '.e5', Buffer.alloc(32), { mode: 0o600 });
  const damaged = await offlineCli(f.stateDir, { args: search, query: 'book' });
  assert.equal(damaged.result.reason, 'archive_invalid');
  const root = path.dirname(manifestPath);
  const extra = path.join(root, 'unexpected');
  await fs.writeFile(extra, 'extra');
  assert.equal((await offlineCli(f.stateDir, { args: build })).code, 1);
  await fs.unlink(extra);
  const manifest = JSON.parse(await fs.readFile(manifestPath));
  const file = path.join(root, manifest.chats[0].sources[0].snapshot.text.path);
  const bytes = await fs.readFile(file);
  bytes[0] ^= 1;
  await fs.writeFile(file, bytes);
  assert.equal((await offlineCli(f.stateDir, { args: build })).code, 1);
  const read = ['read-history', indexPath, '0'];
  assert.equal((await f.run(read)).text, 'book request');
  const body = await fs.readFile(indexPath);
  await fs.writeFile(indexPath, body.toString().replace('book request', 'lost request'));
  assert.equal((await offlineCli(f.stateDir, { args: read })).result.reason, 'archive_invalid');
  await fs.rename(indexPath, indexPath + '.copy');
  await fs.writeFile(indexPath + '.copy', body);
  await fs.symlink(indexPath + '.copy', indexPath);
  assert.equal((await offlineCli(f.stateDir, { args: read })).code, 1);
});

test('lookup rejects unbounded or ambiguous requests and keeps a short passage whole', async t => {
  const f = await fixture(t);
  await f.capture(await f.register(), ['first', 'a short passage with a late match']);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const search = ['search-history', indexPath];
  const page = await f.run([...search, '--preview', '36'], 'match');
  assert.equal(page.hits[0].preview, 'a short passage with a late match');
  assert.equal(page.hits[0].previewStart, 0);
  const { historyLookup } = await import('../history-search.mjs');
  const { Readable } = await import('node:stream');
  for (const [args, query = 'text'] of [
    [['--limit', '0']], [['--offset', '-1']], [['--preview', '1001']], [['--role', 'invented']],
    [['--list', '--meaning']], [['--chat', 'a/b']], [['--project', 'not-a-project']], [['--versions', '--versions']],
    [[], ''], [[], ' '.repeat(10)], [[], 'a'.repeat(4097)], [[], Buffer.from([255])]
  ]) {
    await assert.rejects(historyLookup({
      mode: 'search-history', stateDir: f.stateDir, args: [indexPath, ...args], stdin: Readable.from([Buffer.from(query)])
    }), /invalid_input/);
  }
});

test('semantic passage ranking preserves UTF-16 window positions and rejects broken records', async () => {
  const { nearestPassages } = await import('../history-meaning.mjs');
  function row(n, start, end, score) {
    const bytes = Buffer.alloc(12 + 384 * 4);
    bytes.writeUInt32LE(n);
    bytes.writeUInt32LE(start, 4);
    bytes.writeUInt32LE(end, 8);
    bytes.writeFloatLE(score, 12);
    return bytes;
  }
  const texts = ['🔭中文', 'a'];
  const q = row(0, 0, 1, 1);
  const payload = Buffer.concat([row(0, 0, 2, 0.25), row(0, 2, 4, 0.75), row(1, 0, 1, -0.25)]);
  const result = nearestPassages(payload, q, texts);
  assert.deepEqual(result.get(0), { start: 2, end: 4, similarity: 0.75 });
  assert.equal(result.get(1).similarity, -0.25);
  for (const bad of [payload.subarray(1), row(2, 0, 1, 1), row(0, 0, 5, 1), row(0, 1, 2, 1), row(0, 0, 2, NaN)]) {
    assert.throws(() => nearestPassages(bad, q, texts), /archive_invalid/);
  }
});

test('when an exchange ID is missing on one side, direct reply lookup follows the same user boundary', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const text = ['Inquiry one', 'Answer one', 'Inquiry two', 'Answer two', 'Inquiry three', 'Inquiry four', 'Answer four'];
  await f.capture(source, text, (_, turns) => {
    turns[0].exchangeId = 'observed';
    turns[1].exchangeId = 'chain-ex:message-0';
    turns[1].parentTurnId = 'provider:message-0';
    turns[2].exchangeId = 'chain-ex:message-2';
    turns[3].exchangeId = 'observed';
    turns[3].parentTurnId = 'provider:message-2';
    turns[5].role = 'user';
    turns[6].role = 'assistant';
  });
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const results = await f.run(['search-history',indexPath, '--role', 'user'], 'Inquiry');
  const replies = [];
  for (const { hit } of results.hits) {
    const r = await f.run(['read-history', indexPath, String(hit), '--reply']);
    replies.push(r.missingReply ? null : r.text);
  }
  assert.deepEqual(replies, ['Answer one', 'Answer two', null, 'Answer four']);
});

test('archived runs with repeated prompts use the most recent checked receipt', async t => {
  const f = await fixture(t);
  for (const [run, capturedAt, text] of [['a', 1000, 'past'], ['z', 2000, 'present']]) {
    const { file } = await saveRun(f, run, { text, request: 'train schedule' });
    const row = JSON.parse(await fs.readFile(file));
    row.completionReceipt.capturedAt = capturedAt;
    await fs.writeFile(file, JSON.stringify(row));
  }
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const { hits } = await f.run(['search-history', indexPath], 'train schedule');
  const answer = await f.run(['read-history', indexPath, String(hits[0].hit), '--reply']);
  assert.equal(answer.text, 'present');
  assert.equal(answer.capturedAt, new Date(2000).toISOString());
});

test('an imported transcript without a file observation reports uncertain enumeration', async t => {
  const f = await fixture(t);
  const { importZip, record } = await import('./fixtures/history.mjs');
  await importZip(f, [record('imported', 'Monday morning')]);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const { hits } = await f.run(['search-history', indexPath], 'Monday');
  const answer = await f.run(['read-history', indexPath, String(hits[0].hit)]);
  assert.equal(answer.filesState, 'enumeration_unverified');
});

test('a byte-order mark in the literal phrase is part of the match', async t => {
  const f = await fixture(t);
  const { responsePath } = await saveRun(f, 'weather', { request: 'snow day', text: '\ufeffsnow day' });
  assert.equal((await fs.readFile(responsePath, 'utf8')).charCodeAt(0), 0xfeff);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const { hits } = await f.run(['search-history', indexPath], '\ufeffsnow day');
  assert.deepEqual(hits.map(h => [h.role, h.start]), [['assistant', 0]]);
});

test('a masked URL is withheld from registered reads and run text before search', async t => {
  const f = await fixture(t);
  await f.register();
  const parenthesized = 'https://example.invalid/file(1).pdf?sig=synthetic';
  const escaped = 'https://example.invalid/file?a=1&amp;sig=synthetic';
  await readArtifact(f, 'one', escaped);
  await readArtifact(f, 'two', parenthesized);
  await readArtifact(f, 'three', 'Discuss file(1).pdf');
  const read = await f.run(['index-history', '--reads']);
  assert.deepEqual([read.reads, read.skipped], [1, 2]);
  await saveRun(f, 'report', { text: parenthesized, request: escaped });
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { chats } = JSON.parse(await fs.readFile(manifestPath));
  const run = chats[0].sources.find(r => r.kind === 'run');
  assert.equal(run.request.reason, 'withheld');
  assert.equal(run.answer.reason, 'withheld');
  const { indexPath } = await f.run(['index-history', manifestPath]);
  assert.equal((await f.run(['search-history', indexPath], 'synthetic')).total, 0);
});

for (const kind of ['index', 'embeddings']) {
  test('an interrupted ' + kind + ' publication recovers and leaves foreign links alone', async t => {
    const f = await fixture(t);
    await f.register();
    await readArtifact(f, 'ignored', 'body', { servedUrl: null });
    const args = ['index-history', '--reads'];
    const { indexPath } = await f.run(args);
    const { historyLookup } = await import('../history-search.mjs');
    const build = () => historyLookup({
      mode: kind === 'index' ? 'index-history' : 'embed-history',
      args: [kind === 'index' ? '--reads' : indexPath], stateDir: f.stateDir
    });
    const file = kind === 'index' ? indexPath : indexPath + '.e5';
    const before = await build();
    const original = await fs.readFile(file);
    const pending = path.join(path.dirname(file), '.' + path.basename(file) + '.tmp-1-' + randomUUID());
    await fs.link(file, pending);
    assert.equal((await fs.stat(file)).nlink, 2);
    assert.deepEqual(await build(), before);
    assert.equal((await fs.stat(file)).nlink, 1);
    assert.deepEqual(await fs.readFile(file), original);
    const foreign = file + '.sibling';
    await fs.link(file, foreign);
    await assert.rejects(build);
    assert.equal((await fs.stat(foreign)).nlink, 2);
  });
}

test('cached embeddings count texts with passages and reject foreign reuse on every call', async t => {
  const f = await fixture(t);
  const { embedHistory } = await import('../history-meaning.mjs');
  await f.register();
  await readArtifact(f, 'empty', '   ');
  const { indexPath } = await f.run(['index-history', '--reads']);
  const data = JSON.parse(await fs.readFile(indexPath));
  const args = { stateDir: f.stateDir, data, indexPath };
  const wrong = { ...args, previous: { indexPath, data: { ...data, info: { profileScopeId: 'another' } } } };
  await assert.rejects(embedHistory(wrong), /invalid_input/);
  const first = await embedHistory(args);
  const repeat = await embedHistory(args);
  assert.equal(first.embedded, 0);
  assert.equal(repeat.reused, 0);
  await assert.rejects(embedHistory(wrong), /invalid_input/);
});

test('the launcher distinguishes missing inputs and unsafe permissions from damaged content', async t => {
  const f = await fixture(t);
  await f.register();
  const search = ['search-history', path.join(f.stateDir, 'history-indexes', 'a'.repeat(64) + '.json')];
  for (const args of [search, ['index-history', '--reads']]) {
    const { result } = await offlineCli(f.stateDir, { args, query: 'book' });
    assert.equal(result.reason, 'unavailable');
  }
  await readArtifact(f, 'book', 'blue book');
  const { indexPath } = await f.run(['index-history', '--reads']);
  await fs.chmod(indexPath, 0o644);
  const { result } = await offlineCli(f.stateDir, { args: ['search-history', indexPath], query: 'book' });
  assert.equal(result.reason, 'unsafe_storage');
});

test('short reads page through assistant replies without returning the entire chain', async t => {
  const f = await fixture(t);
  const turns = ['status', ...Array.from({ length: 131 }, (_, i) => 'Reply ' + i)];
  await f.capture(await f.register(), turns, (_, rows) => { for (const row of rows.slice(1)) row.role = 'assistant'; });
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const read = (hit, extra = []) => f.run(['read-history', indexPath, String(hit), '--chars', '2', ...extra]);
  const question = await read(0);
  assert.equal(question.replyCount, 131);
  assert.deepEqual(question.replies, [1]);
  const first = await read(0, ['--reply']);
  assert.deepEqual(first.moreReplies, [2]);
  const second = await read(first.moreReplies[0]);
  assert.deepEqual(second.moreReplies, [3]);
  const last = await read(131);
  assert.equal(last.moreReplies, undefined);
});

test('a historic member withheld for privacy does not erase other safe messages or create replies', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const { buildManifest, memberFor, encode } = await import('../history-export-contract.mjs');
  const { formatConversationIdentity } = await import('../conversation-identity.mjs');
  const old = 'https://example.invalid/form(1).txt?sig=synthetic';
  const texts = ['What about my form?', old, 'Next?', 'Confirmed.'];
  const members = texts.map(text => memberFor('txt', hash(text), Buffer.byteLength(text)));
  const sources = [0, 2].map(i => ({
    kind: 'run', runId: 'run-' + i, revision: 2, operation: 'query', scopeInferred: false,
    warnings: {}, request: members[i], answer: members[i + 1]
  }));
  const { identity } = source;
  const { bytes } = buildManifest({
    profileScopeId: identity.profileScopeId, unassigned: [], imports: [], unreadable: 0, excluded: 0,
    chats: new Map([[formatConversationIdentity(identity), { identity, sources }]])
  });
  const base = path.join(f.stateDir, 'history-exports', hash(encode(['chatgpt', identity.profileScopeId])), hash(bytes));
  const manifest = path.join(base, 'manifest.json');
  await fs.mkdir(path.join(base, 'members'), { recursive: true, mode: 0o700 });
  await fs.writeFile(manifest, bytes, { mode: 0o600 });
  for (const [i, m] of members.entries()) await fs.writeFile(path.join(base, m.path), texts[i], { mode: 0o600 });
  const result = await f.run(['index-history', manifest]);
  assert.equal(result.withheldMembers, 1);
  const { indexPath } = result;
  assert.deepEqual(JSON.parse(await fs.readFile(indexPath)).texts, [texts[0], texts[2], texts[3]]);
  const question = await f.run(['read-history', indexPath, '0']);
  assert.equal(question.replyCount, 0);
  assert.equal((await f.run(['read-history', indexPath, '0', '--reply'])).reason, 'withheld');
  assert.equal((await f.run(['read-history', indexPath, '1', '--reply'])).text, 'Confirmed.');
  await fs.appendFile(path.join(base, members[1].path), '!');
  const corrupted = await offlineCli(f.stateDir, { args: ['index-history', manifest] });
  assert.equal(corrupted.result.reason, 'archive_invalid');
});

test('nested link punctuation and escaped separators cannot hide signed URLs from history checks', async t => {
  const f = await fixture(t);
  await f.register();
  const nested = 'https://example.invalid/form(a(1)).png?sig=synthetic';
  const escaped = 'https://example.invalid/x?a=v&#38;sig=synthetic';
  const hex = 'https://example.invalid/x?a=v&#x26;token=synthetic';
  await readArtifact(f, 'first', nested);
  await readArtifact(f, 'second', escaped);
  await readArtifact(f, 'third', hex);
  await readArtifact(f, 'safe', 'https://example.invalid/form(a(1)).png');
  const result = await f.run(['index-history', '--reads']);
  assert.deepEqual([result.reads, result.skipped], [1, 3]);
  await saveRun(f, 'nested', { text: nested, request: escaped });
  const copy = await exportHistory({ stateDir: f.stateDir });
  const { chats } = JSON.parse(await fs.readFile(copy.manifestPath));
  const entry = chats[0].sources.find(s => s.kind === 'run');
  assert.equal(entry.request.reason, 'withheld');
  assert.equal(entry.answer.reason, 'withheld');
});

test('two rebuilds can settle the same interrupted write without accepting a foreign link', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const { createPrivateFileSystem } = await import('../private-filesystem.mjs');
  const boundaryPath = f.stateDir;
  const dest = path.join(boundaryPath,'index');
  const temp = path.join(boundaryPath,'.index.tmp-1-' + randomUUID());
  await fs.writeFile(dest, 'body', { mode: 0o600 });
  await fs.link(dest, temp);
  const both = Promise.withResolvers();
  const removed = Promise.withResolvers();
  let calls = 0;
  const disk = createPrivateFileSystem({ operations: {
    ...fs,
    async unlink(file) {
      assert.equal(file, temp);
      if (++calls === 1) {
        await both.promise;
        await fs.unlink(file);
        removed.resolve();
      } else {
        both.resolve();
        await removed.promise;
        await fs.unlink(file);
      }
    }
  } });
  await Promise.all([disk.settleImmutable(dest, { boundaryPath }), disk.settleImmutable(dest, { boundaryPath })]);
  assert.equal(calls, 2);
  assert.equal((await fs.stat(dest)).nlink, 1);
  await fs.link(dest, dest + '.other');
  await assert.rejects(disk.settleImmutable(dest, { boundaryPath }), /private_file_link_count/);
});

test('an aborted cache hit cannot return success', async t => {
  const f = await fixture(t);
  await f.register();
  await readArtifact(f, 'ignored', 'body', { servedUrl: null });
  const { indexPath } = await f.run(['index-history', '--reads']);
  const { historyLookup } = await import('../history-search.mjs');
  const run = signal => historyLookup({ stateDir: f.stateDir, mode: 'embed-history', args: [indexPath], signal });
  await run();
  const controller = new AbortController();
  const open = fs.open;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === indexPath + '.e5') controller.abort();
    return open(file, ...args);
  });
  await assert.rejects(run(controller.signal), { name: 'AbortError' });
});

test('a size failure in the collection cannot publish a smaller set of registered reads', async t => {
  const f = await fixture(t);
  await f.register();
  await readArtifact(f, 'one', 'M'.repeat(2500));
  await readArtifact(f, 'two', 'N'.repeat(2500));
  await readArtifact(f, 'three', 'O');
  const { registerHooks } = await import('node:module');
  const url = new URL('../history-index.mjs?limited', import.meta.url).href;
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === url && specifier === 'node:buffer') {
        return { url: 'data:text/javascript,export const constants={MAX_STRING_LENGTH:4096}', shortCircuit: true };
      }
      return next(specifier, context);
    }
  });
  try {
    const { indexHistory } = await import(url);
    await assert.rejects(indexHistory({ stateDir: f.stateDir, source: '--reads' }), /index_too_large/);
  } finally {
    hook.deregister();
  }
  await assert.rejects(fs.stat(path.join(f.stateDir, 'history-indexes')), { code: 'ENOENT' });
  assert.equal((await f.run(['index-history', '--reads'])).reads, 3);
});

test('the history URL check respects decoded JSON line breaks and still inspects escaped keys and strings', async t => {
  const { decodeJson } = await import('../history-export-contract.mjs');
  const f = await fixture(t);
  const url = 'https://example.invalid/form(1).pdf';
  for (const separator of ['\n', '\t', '\r']) {
    const text = url + separator + '`?token=example`';
    const original = Buffer.from(JSON.stringify({ body: text }));
    assert.equal(decodeJson(original, { inspect: true }).body, text);
  }
  for (const link of [url + '?sig=synthetic', url + '?a=x&#38;sig=synthetic']) {
    for (const value of [{ body: link }, { [link]: 'ok' }]) {
      for (const json of [JSON.stringify(value), JSON.stringify(value).replace('sig', '\\u0073ig')]) {
        assert.throws(() => decodeJson(Buffer.from(json), { inspect: true }), { code: 'privacy_projection_forbidden' });
      }
    }
  }
  await f.capture(await f.register(), [url + '\n`?token=example`', 'Safe reply']);
  const copy = await exportHistory({ stateDir: f.stateDir });
  assert.equal(copy.withSnapshot, 1);
  assert.equal((await f.run(['index-history', copy.manifestPath])).snapshots, 1);
});

test('a manual hard link with a partial temp name never belongs to a crashed publisher', async t => {
  const { privateFileSystem } = await import('../private-filesystem.mjs');
  const { stateDir } = await fixture(t);
  const file = path.join(stateDir, 'body');
  const manual = path.join(stateDir, '.body.tmp-manual');
  await fs.writeFile(file, 'unrelated', { mode: 0o600 });
  await fs.link(file, manual);
  await assert.rejects(privateFileSystem.settleImmutable(file, { boundaryPath: stateDir }), /private_file_link_count/);
  assert.equal((await fs.stat(manual)).nlink, 2);
});

test('archive occurrence selects a distant correction in each entry, independent of versions', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const text = 'Status pending.\n' + 'More notes 📝.\n'.repeat(160) + 'STATUS confirmed.';
  await f.capture(source, ['First question', text]);
  await f.capture(source, ['Second question', text]);
  await saveRun(f, 'log', { thread: 'elsewhere', request: 'Any change?', text });
  await readArtifact(f, 'print', text);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const reads = await f.run(['index-history', '--reads']);
  for (const [index, count] of [[indexPath, 2], [reads.indexPath, 1]]) {
    const args = ['search-history', index];
    const first = await f.run(args, 'status');
    assert.equal(first.total, count);
    assert.ok(first.hits.every(hit => hit.start === 0 && !('matchNumber' in hit) && !('preview' in hit)));
    const last = await f.run([...args, '--occurrence', 'last', '--preview', '48'], 'status');
    assert.equal(last.total, count);
    for (const hit of last.hits) {
      assert.equal(hit.matchNumber, 2);
      assert.equal(hit.occurrences, hit.kind === 'snapshot' ? 2 : 1);
      assert.equal(hit.start, text.indexOf('STATUS'));
      assert.equal(hit.end, hit.start + 6);
      assert.equal(hit.nextMatchStart, undefined);
      assert.equal(hit.preview, text.slice(hit.previewStart, hit.previewStart + 48));
      assert.ok(hit.preview.endsWith('confirmed.'));
      const read = await f.run(['read-history', index, String(hit.hit), '--start', String(hit.start)]);
      assert.equal(read.text, 'STATUS confirmed.');
    }
  }
  const versions = ['search-history', indexPath, '--chat', 'thread', '--versions', '--occurrence', '2', '--limit', '1'];
  const page = await f.run(versions, 'status');
  assert.equal(page.total, 2);
  assert.equal(page.hits[0].occurrences, 1);
  assert.equal(page.hits[0].preview, undefined);
  const next = await f.run([...versions, '--offset', String(page.next)], 'status');
  assert.notEqual(next.hits[0].hit, page.hits[0].hit);
  assert.equal(next.hits[0].start, text.indexOf('STATUS'));
  assert.equal(next.next, undefined);
});

test('archive occurrence counts overlapping matches without splitting Unicode text', async t => {
  const f = await fixture(t);
  await f.register();
  const text = '🔭🔭🔭🔭';
  await readArtifact(f, 'print', text);
  const { indexPath } = await f.run(['index-history', '--reads']);
  const args = ['search-history', indexPath, '--occurrence'];
  const second = await f.run([...args, '2', '--preview', '8'], '🔭🔭');
  const [hit] = second.hits;
  assert.equal(hit.previewStart, 0);
  assert.equal(hit.preview, text);
  assert.deepEqual([hit.matchNumber, hit.start, hit.end, hit.nextMatchStart], [2, 2, 6, 4]);
  const last = await f.run([...args, 'last'], '🔭🔭');
  assert.deepEqual([last.hits[0].matchNumber, last.hits[0].start, last.hits[0].end], [3, 4, 8]);
  const missing = await f.run([...args, '4'], '🔭🔭');
  assert.equal(missing.total, 0);
});

test('archive flexible whitespace returns original ranges even across a long separator', async t => {
  const f = await fixture(t);
  await f.register();
  const text = 'Map\n  drawer (1). 🗂 map' + '\t'.repeat(1100) + 'drawer (1).';
  await readArtifact(f, 'print', text);
  const { indexPath } = await f.run(['index-history', '--reads']);
  const args = ['search-history', indexPath];
  const phrase = 'map drawer (1).';
  assert.equal((await f.run(args, phrase)).total, 0);
  const flexible = [...args, '--flexible-whitespace'];
  const [first] = (await f.run(flexible, phrase)).hits;
  assert.equal(first.start, 0);
  assert.equal(first.end, text.indexOf(' 🗂'));
  assert.equal(first.matchTruncated, undefined);
  assert.equal(first.preview, undefined);
  const [last] = (await f.run([...flexible, '--preview', '20', '--occurrence', 'last'], phrase)).hits;
  assert.equal(last.start, text.indexOf('map'));
  assert.equal(last.end, text.length);
  assert.equal(last.matchTruncated, true);
  assert.equal(last.preview, text.slice(last.start, last.start + 20));
  assert.equal(last.matchNumber, 2);
});

test('archive occurrence preserves the reply paired to the selected question version', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const question = 'Map drawer or map\ndrawer?';
  await f.capture(source, [question, 'First cabinet.']);
  await f.capture(source, [question, 'Second cabinet.']);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const args = ['search-history', indexPath, '--role', 'user', '--flexible-whitespace', '--occurrence', '2'];
  const [hit] = (await f.run(args, 'map drawer')).hits;
  assert.equal(hit.occurrences, 2);
  assert.equal(hit.start, question.indexOf('map'));
  assert.equal((await f.run(['read-history', indexPath, String(hit.hit), '--reply'])).text, 'Second cabinet.');
});

test('archive occurrence rejects invalid ordinals and options outside literal search', async t => {
  const f = await fixture(t);
  await f.register();
  await readArtifact(f, 'print', 'sample');
  const { indexPath } = await f.run(['index-history', '--reads']);
  for (const flags of [
    ...['0', '-1', '1.5', '01', '9007199254740992', 'LAST'].map(value => ['--occurrence', value]),
    ['--occurrence'], ['--occurrence', '1', '--occurrence', '2'], ['--flexible-whitespace', '--flexible-whitespace'],
    ...['--list', '--meaning'].flatMap(mode => [[mode, '--occurrence', 'last'], [mode, '--flexible-whitespace']])
  ]) {
    const { code } = await offlineCli(f.stateDir, { args: ['search-history', indexPath, ...flags], query: 'sample' });
    assert.equal(code, 2, flags.join(' '));
  }
});

test('archive previews preserve only the selected run’s warnings across versions', async t => {
  const f = await fixture(t);
  const message = { text: 'North road. Take the north\nroad.', request: 'Which road?' };
  await saveRun(f, 'clean', message);
  const { file } = await saveRun(f, 'warned', { ...message, warnings: true });
  const row = JSON.parse(await fs.readFile(file));
  row.completionReceipt.capturedAt++;
  row.degradedFrom = { modeIntent: 'extended-pro' };
  row.promptDelivery = { checked: true, complete: false, firstMissingLine: 'private line' };
  await fs.writeFile(file, JSON.stringify(row));
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const { indexPath } = await f.run(['index-history', manifestPath]);
  const args = ['search-history', indexPath, '--role', 'assistant'];
  const query = 'north road';
  const location = (await f.run(args, query)).hits[0];
  assert.equal(location.occurrences, 2);
  assert.equal(location.warnings, undefined);
  const selected = await f.run(['read-history', indexPath, String(location.hit)]);
  assert.equal(selected.version, 'warned');
  assert.deepEqual(selected.warnings, {
    modeUnverified: true, sourcesIncomplete: true, modeDowngraded: true, promptDeliveryIncomplete: true
  });
  const show = [...args, '--preview', '48'];
  for (const flags of [[], ['--flexible-whitespace', '--occurrence', 'last']]) {
    const [answer] = (await f.run([...show, ...flags], query)).hits;
    assert.equal(answer.hit, location.hit);
    assert.deepEqual(answer.warnings, selected.warnings);
  }
  const split = await f.run([...show, '--versions'], query);
  const listed = await f.run([...show, '--list']);
  for (const page of [split, listed]) {
    assert.equal(page.total, 2);
    assert.deepEqual(page.hits.find(hit => hit.hit === location.hit).warnings, selected.warnings);
    assert.equal(page.hits.find(hit => hit.hit !== location.hit).warnings, undefined);
    assert.doesNotMatch(JSON.stringify(page), /private line/);
  }
  const [request] = (await f.run(['search-history', indexPath, '--role', 'user', '--preview', '10'], 'Which')).hits;
  assert.deepEqual(request.warnings, selected.warnings);
  assert.equal((await f.run(['read-history', indexPath, String(request.hit), '--reply'])).hit, location.hit);
});

test('a new index digest cannot turn arbitrary fields into run warnings', async t => {
  const { stateDir } = await fixture(t);
  const root = path.join(stateDir, 'history-indexes');
  await fs.mkdir(root, { mode: 0o700 });
  const { historyLookup } = await import('../history-search.mjs');
  const info = { profileScopeId: 'profile-main', completeness: 'unknown' };
  for (const [kind, warnings] of [
    ['run', { firstMissingLine: 'unrelated details' }], ['run', { modeUnverified: 'unknown' }],
    ['run', null], ['run', undefined], ['snapshot', { promptDeliveryIncomplete: true }]
  ]) {
    const entries = [{ chat: 'test', role: 'assistant', kind, text: 0, warnings }];
    const bytes = JSON.stringify({ kind: 'agentify-history-index', entries, info, texts: ['A reply.'] });
    const file = path.join(root, hash(bytes) + '.json');
    await fs.writeFile(file, bytes, { mode: 0o600 });
    for (const [mode, ...args] of [['search-history', '--list', '--preview', '30'], ['read-history', '0']]) {
      await assert.rejects(historyLookup({ mode, args: [file, ...args], stateDir }), /archive_invalid/);
    }
  }
});
