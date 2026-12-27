import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import {
  createPrivateLibraryBlobStore,
  makeTranscriptSnapshotV2
} from '../library-blob-store.mjs';
import { createLocalArtifactIndex } from '../local-artifact-index.mjs';
import { conversationUrlForLocation, locationFromConversationUrl } from '../provider-location.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { normalizeLiveCaptureV2 } from '../transcript-contract.mjs';
import {
  TRANSCRIPT_QUERY_DEFAULT_AROUND,
  findTextOccurrence,
  parseTranscriptQuery,
  queryTranscript,
  textMatchExcerpt,
  transcriptSearchPattern
} from '../transcript-query.mjs';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';

function makeConversation(turnPairs = 6, { textPad = '' } = {}) {
  const location = locationFromConversationUrl('https://chatgpt.com/c/6941a0b1-cccc-4222-8333-444455556666');
  const identity = identityFromOwnedLocation('profile-main', location);
  const rawTurns = [];
  for (let i = 0; i < turnPairs; i += 1) {
    rawTurns.push({
      providerMessageId: `u-${i}`,
      exchangeId: `ex-${i}`,
      role: 'user',
      text: `User prompt ${i}${textPad}`,
      attachments: i === 2
        ? [{ kind: 'file', name: 'notes.md', mime: 'text/markdown', bytes: 512, providerAssetId: 'u-file-2', provenance: 'backend', downloadStatus: 'downloadable' }]
        : []
    });
    rawTurns.push({
      providerMessageId: `a-${i}`,
      exchangeId: `ex-${i}`,
      parentTurnId: `provider:u-${i}`,
      role: 'assistant',
      text: `Assistant reply ${i}${textPad}`,
      artifacts: i === 2
        ? [{ kind: 'image', name: 'diagram.png', mime: 'image/png', bytes: 2048, width: 800, height: 600, providerAssetId: 'a-img-2', provenance: 'backend', downloadStatus: 'downloadable' }]
        : []
    });
  }
  const normalized = normalizeLiveCaptureV2({ identity, rawTurns });
  const filesStateByTurn = Object.fromEntries(normalized.turns.map((turn) => [
    turn.turnId,
    (turn.attachments.length || turn.artifacts.length) ? 'observed' : 'verified_empty'
  ]));
  return {
    identity,
    snapshotHash: 'e'.repeat(64),
    turns: normalized.turns,
    filesStateByTurn
  };
}

function savedLibrary() {
  const live = [], catalog = [], files = new Map(), reads = [];
  const identity = (id, provider = 'chatgpt', profileScopeId = 'profile-main') =>
    ({ provider, profileScopeId, providerConversationId: id });
  function add(account, text, { imported = false, enabled = true, date = 1, role = 'assistant' } = {}) {
    const hash = (files.size + 1).toString(16).padStart(64, '0');
    const ref = { kind: 'snapshot', algorithm: 'sha256', hash, contentHash: hash, byteLength: 1024 };
    files.set(hash, {
      identity: account, schemaVersion: 1, snapshotHash: hash, contentHash: hash,
      capturedAt: new Date(date).toISOString(),
      turns: [{ role, turnId: 'provider:turn', ordinal: 0, text }]
    });
    if (imported) catalog.push({ identity: account, latestImportedSnapshot: ref });
    else live.push({ id: hash, identity: account, latestLiveSnapshot: ref, enabled });
    return ref;
  }
  const make = (beforeRead = () => {}) => createTranscriptQueryService({
    store: { list: async () => structuredClone(live), findSource: assert.fail, getGenerationState: assert.fail },
    imported: {
      list: async ({ cursor }) => ({
        items: catalog.slice(Number(cursor || 0), Number(cursor || 0) + 1),
        nextCursor: Number(cursor || 0) + 1 < catalog.length ? String(Number(cursor || 0) + 1) : null
      }),
      latestImportedSnapshot: assert.fail
    },
    blobs: {
      getSnapshot: async ref => {
        reads.push(ref.hash);
        await beforeRead(ref);
        return files.get(ref.hash);
      },
      putSnapshot: assert.fail
    }
  });
  return { identity, add, live, catalog, files, reads, make };
}

test('saved search isolates accounts and providers and selects one latest snapshot per chat', async () => {
  const { identity, add, reads, make } = savedLibrary();
  const live = add(identity('one'), 'Marker live', { date: 3 });
  add(identity('one'), 'Marker superseded', { imported: true });
  add(identity('two'), 'Marker superseded');
  const archive = add(identity('two'), 'Marker imported', { date: 3, imported: true });
  add(identity('three'), 'Marker import only', { imported: true });
  add(identity('four'), 'Marker disabled', { enabled: false });
  add(identity('five', 'chatgpt', 'elsewhere'), 'Marker elsewhere');
  add(identity('six'), 'Marker question', { role: 'user' });
  const gem = add(identity('abc', 'gemini', 'profile-main:acct-1'), 'Marker Gemini');
  add(identity('xyz', 'gemini', 'profile-main:acct-2'), 'Marker second account');
  const kimi = add(identity('xyz', 'kimi', 'profile-main:kimi-ai'), 'Marker Kimi');
  const service = make();
  const query = { scope: 'saved', search: 'marker', roles: ['assistant'] };
  const result = await service.query(query);
  assert.deepEqual(result.coverage, { checked: 4, missing: 0, unavailable: 0 });
  assert.deepEqual(result.turns.map(t => t.text).sort(), ['Marker import only', 'Marker imported', 'Marker live']);
  assert.equal(result.turns.find(t => t.text === 'Marker live').snapshot.hash, live.hash);
  assert.equal(result.turns.find(t => t.text === 'Marker imported').snapshot.hash, archive.hash);
  assert.equal(reads.length, 6);
  for (const [provider, profileScopeId, ref] of [
    ['gemini', 'profile-main:acct-1', gem], ['kimi', 'profile-main:kimi-ai', kimi]
  ]) {
    const page = await service.query({ ...query, provider, profileScopeId });
    assert.equal(page.total, 1);
    assert.equal(page.turns[0].snapshot.hash, ref.hash);
    assert.equal(reads.at(-1), ref.hash);
  }
  assert.equal(reads.length, 8);
});

test('saved search pages the same grouped matches as a single chat and accounts for the whole byte budget', async () => {
  const { identity, add, make, files } = savedLibrary();
  const text = '🌙'.repeat(70) + (' [A+b] first [a+B] ' + '木'.repeat(100)).repeat(7);
  const ref = add(identity('short'), text);
  const query = { scope: 'saved', search: '[a+b]', limit: 3, previewChars: 48 };
  const snap = files.get(ref.hash);
  const single = queryTranscript({ ...snap, query: { search: query.search, previewChars: query.previewChars } });
  const service = make();
  const page = await service.query(query);
  assert.equal(page.total, single.turns.length);
  assert.ok(page.total > page.turns.length);
  const width = Buffer.byteLength(JSON.stringify(page));
  const bytes = await service.query({ ...query, maxResponseBytes: width - 1 });
  assert.ok(bytes.truncatedByBytes && bytes.turns.length === 2);
  assert.ok(Buffer.byteLength(JSON.stringify(bytes)) < width);
  const collected = [...bytes.turns];
  let cursor = bytes.nextCursor;
  while (cursor) {
    const part = await service.query({ ...query, cursor });
    collected.push(...part.turns);
    assert.ok(collected.length <= page.total);
    cursor = part.nextCursor;
  }
  const tuple = t => [t.turnId, t.textStart, t.matchStart, t.text];
  assert.deepEqual(collected.map(tuple), single.turns.map(tuple));
  assert.ok(collected.every(t => t.text.isWellFormed() && text.slice(t.textStart, t.textStart + t.text.length) === t.text));
  await assert.rejects(service.query({ ...query, maxResponseBytes: 512 }), /transcript_query_budget_too_small/);
  await assert.rejects(service.query({ ...query, cursor: '1.' + 'z'.repeat(43) }), /transcript_cursor_mismatch/);
});

test('saved search refuses a removed source during reads and stops after cancellation', async () => {
  const { identity, add, make, live, reads } = savedLibrary();
  for (let i = 0; i < 12; i++) add(identity('chat-' + i), 'target');
  const query = { scope: 'saved', search: 'target' };
  const remove = make(() => { if (reads.length === 1) live.shift(); });
  await assert.rejects(remove.query(query), /transcript_stale_capture/);
  reads.length = 0;
  const controller = new AbortController();
  const cancel = make(() => controller.abort());
  await assert.rejects(cancel.query(query, { signal: controller.signal }), { name: 'AbortError' });
  assert.ok(reads.length > 0 && reads.length < live.length);
});

test('saved search cancels before listing or opening another copy of the same conversation', async t => {
  await t.test('already aborted', async () => {
    let lists = 0;
    const service = createTranscriptQueryService({
      store: { list: async () => { lists++; return []; }, findSource: assert.fail, getGenerationState: assert.fail },
      blobs: { getSnapshot: assert.fail, putSnapshot: assert.fail }
    });
    await assert.rejects(service.query({ scope: 'saved', search: 'hello' }, { signal: AbortSignal.abort() }), { name: 'AbortError' });
    assert.equal(lists, 0);
  });
  await t.test('between the live and imported snapshots', async () => {
    const { identity, add, make, reads } = savedLibrary();
    const first = add(identity('duplicate'), 'live');
    add(identity('duplicate'), 'imported', { imported: true });
    const controller = new AbortController();
    const service = make(() => controller.abort());
    await assert.rejects(service.query({ scope: 'saved', search: 'hello' }, { signal: controller.signal }), { name: 'AbortError' });
    assert.deepEqual(reads, [first.hash]);
  });
});

test('saved search reports incomplete catalog reads instead of suggesting there were no matching chats', async t => {
  for (const [code, expected] of [
    ['catalog_cursor_mismatch', 'transcript_stale_capture'],
    ['catalog_store_io', 'transcript_service_unavailable'],
    ['catalog_store_corrupt_state', 'transcript_service_unavailable']
  ]) {
    await t.test(code, async () => {
      const service = createTranscriptQueryService({
        store: { list: async () => [], findSource: assert.fail, getGenerationState: assert.fail },
        imported: {
          list: async ({ cursor }) => {
            if (!cursor) return { items: [], nextCursor: 'another' };
            throw Object.assign(new Error('private cause'), { code });
          }
        },
        blobs: { getSnapshot: assert.fail, putSnapshot: assert.fail }
      });
      await assert.rejects(service.query({ scope: 'saved', search: 'term' }), { code: expected, message: expected });
    });
  }
});

test('saved search invalidates a cursor even if the number of matching passages stays unchanged', async () => {
  const { identity, add, make } = savedLibrary();
  add(identity('one'), 'red fox');
  add(identity('two'), 'red fox');
  const other = add(identity('three'), 'unrelated');
  let missing = false;
  const service = make(ref => {
    if (missing && ref.hash === other.hash) throw Object.assign(new Error('absent'), { code: 'library_blob_not_found' });
  });
  const query = { scope: 'saved', search: 'fox', limit: 1 };
  const { nextCursor: cursor, total } = await service.query(query);
  assert.equal(total, 2);
  assert.ok(cursor);
  const page = { ...query, cursor };
  for (const filters of [{ search: 'red' }, { roles: ['assistant'] }, { previewChars: 32 }]) {
    assert.equal((await service.query({ ...query, ...filters })).total, total);
    await assert.rejects(service.query({ ...page, ...filters }), /transcript_cursor_mismatch/);
  }
  missing = true;
  const gap = await service.query(query);
  assert.equal(gap.total, total);
  assert.equal(gap.coverage.unavailable, 1);
  await assert.rejects(service.query(page), /transcript_cursor_mismatch/);
  missing = false;
  assert.equal((await service.query(page)).turns.length, 1);
});

test('saved search never substitutes a replacement character for malformed stored text', async () => {
  const { identity, add, make } = savedLibrary();
  add(identity('invalid'), 'matched\uD83C');
  add(identity('valid'), 'matched🌙');
  const result = await make().query({ scope: 'saved', search: 'matched' });
  assert.deepEqual(result.coverage, { checked: 1, missing: 0, unavailable: 1 });
  assert.deepEqual(result.turns.map(t => t.text), ['matched🌙']);
});

test('saved search withholds a whole unsafe chat and reports coverage gaps on misses', async () => {
  const { identity, add, make, files } = savedLibrary();
  const wrong = add(identity('wrong'), 'target in another conversation');
  files.get(wrong.hash).identity = identity('elsewhere');
  const unsafe = add(identity('private'), 'target before a withheld turn');
  files.get(unsafe.hash).turns.push({ role: 'user', turnId: 'provider:user', text: 'https://oaiusercontent.com/file-fixture' });
  add(identity('normal'), 'answer');
  const service = make();
  const page = await service.query({ scope: 'saved', search: 'target', roles: ['assistant'], limit: 1 });
  assert.deepEqual(page.coverage, { checked: 1, missing: 0, unavailable: 2 });
  assert.equal(page.total, 0);
  assert.deepEqual(page.turns, []);
});

test('transcript query supports direct turn lookup with paired reply and per-turn files', () => {
  const conv = makeConversation(4);
  const res = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    filesStateByTurn: conv.filesStateByTurn,
    query: { turnId: 'u-2', includeReply: true }
  });
  assert.equal(res.turns.length, 2);
  assert.equal(res.turns[0].turnId, 'provider:u-2');
  assert.equal(res.turns[0].attachments.length, 1);
  assert.equal(res.turns[0].filesState, 'observed');
  assert.equal(res.turns[1].turnId, 'provider:a-2');
  assert.equal(res.turns[1].artifacts.length, 1);

  const byOrdinal = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { turnId: 4, includeReply: false }
  });
  assert.equal(byOrdinal.turns[0].turnId, 'provider:u-2');
});

test('transcript query supports roles outline with previewChars and anchor before/after/around slicing', () => {
  const conv = makeConversation(5);
  const usersOnly = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { roles: ['user'], previewChars: 16, limit: 3 }
  });
  assert.deepEqual(usersOnly.turns.map((t) => t.role), ['user', 'user', 'user']);
  assert.ok(usersOnly.nextCursor);

  const aroundDefault = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { anchorTurnId: 'provider:u-2', relation: 'around' }
  });
  assert.equal(TRANSCRIPT_QUERY_DEFAULT_AROUND, 2);
  assert.equal(aroundDefault.turns.length, 5);
  assert.equal(aroundDefault.turns[2].turnId, 'provider:u-2');

  const beforeOnlyUsers = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { anchorTurnId: 'provider:a-2', relation: 'before', roles: ['user'], limit: 2 }
  });
  assert.deepEqual(beforeOnlyUsers.turns.map((t) => t.turnId), ['provider:u-1', 'provider:u-2']);

  assert.throws(() => queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { anchorTurnId: 'provider:a-2', relation: 'around', roles: ['user'] }
  }), /transcript_anchor_filtered_out/);

  assert.throws(() => parseTranscriptQuery({ anchorTurnId: 'provider:u-2', relation: 'around', limit: 3 }), /transcript_query_conflict/);
  assert.throws(() => parseTranscriptQuery({ turnId: 'u-1', anchorTurnId: 'u-2' }), /transcript_query_conflict/);
  assert.throws(() => parseTranscriptQuery({ tail: 3, direction: 'forward' }), /transcript_query_conflict/);
  assert.throws(() => parseTranscriptQuery({ snapshot: 'a'.repeat(64), refresh: 'tail' }), /transcript_query_conflict/);
});

test('a partial tail cannot establish which message owns a canonical turn ID', async () => {
  const chatUrl = 'https://chatgpt.com/c/11111111-2222-4333-8444-555555555555';
  const rawTurns = [
    { role: 'assistant', providerMessageId: 'real', text: 'key is true' },
    { role: 'user', providerMessageId: 'provider:real', text: 'other message' }
  ];
  for (const warm of [false, true]) {
    let now = 0;
    let full = 0;
    let tail = 0;
    const service = createTranscriptQueryService({
      tailCache: createTailCaptureCache({ clock: () => now, ttlMs: 10 }),
      store: {
        findSource: async () => null,
        getGenerationState: async () => ({ sourceLifetimeId: 'life', mutationState: 'idle', mutationGeneration: 0 })
      },
      blobs: { getSnapshot: assert.fail, putSnapshot: assert.fail },
      capturePort: {
        captureFull: async () => {
          full++;
          return { rawTurns, conversationUrl: chatUrl, status: 'complete' };
        },
        captureTail: async () => {
          tail++;
          return { rawTurns: rawTurns.slice(-1), conversationUrl: chatUrl, status: 'partial', hasEarlier: true };
        }
      }
    });
    const [hit] = (await service.query({ chatUrl, search: 'true' })).turns;
    now += 10;
    if (warm) await service.query({ chatUrl, tail: 1 });
    const [opened] = (await service.query({ chatUrl, turnId: hit.turnId, textStart: hit.matchStart })).turns;
    assert.equal(opened.role, 'assistant');
    assert.equal(opened.text, 'true');
    assert.equal(tail, 1);
    assert.equal(full, 2);
  }
});

test('only a passage boundary with a following page can anchor a search cursor', () => {
  const input = makeConversation(1);
  const turns = [{ ...input.turns[0], text: 'hit..........hit hit..........hit' }];
  const read = options => queryTranscript({
    ...input, turns, query: { search: 'hit', previewChars: 16, limit: 1, ...options }
  });
  const forward = read({}).nextCursor;
  const backward = read({ tail: 1 }).nextCursor;
  assert.equal(read({ cursor: forward }).turns[0].matchStart, 17);
  assert.equal(read({ cursor: backward }).turns[0].matchStart, 17);
  for (const [cursor, matchStart] of [[forward, 13], [forward, 30], [backward, 0]]) {
    assert.throws(() => read({ cursor: { ...cursor, matchStart } }), /transcript_cursor_mismatch/);
  }
});

test('a search result reopens by exact turn ID even when a different message uses it as a provider ID', () => {
  const { identity, snapshotHash } = makeConversation(1);
  const raw = [
    { providerMessageId: 'provider:real', role: 'user', text: 'Other message' },
    { providerMessageId: 'real', role: 'assistant', text: 'Some detail here' }
  ];
  for (const rawTurns of [raw, [...raw].reverse()]) {
    const { turns } = normalizeLiveCaptureV2({ identity, rawTurns });
    const read = query => queryTranscript({ identity, snapshotHash, turns, query }).turns;
    const [hit] = read({ search: 'detail' });
    const [opened] = read({ turnId: hit.turnId, textStart: hit.matchStart });
    assert.equal(opened.text, 'detail here');
    assert.equal(opened.role, 'assistant');
    assert.equal(read({ anchorTurnId: hit.turnId, beforeCount: 0, afterCount: 0 })[0].role, 'assistant');
    assert.equal(read({ turnId: 'real' })[0].turnId, hit.turnId);
  }
});

test('flexible whitespace keeps original UTF-16 offsets, punctuation and turn boundaries', () => {
  const input = makeConversation(1);
  const source = '📚'.repeat(32) + 'Alpha\r\n\t  [x+1].*　Ω' + '🌍'.repeat(30);
  const turns = [{ ...input.turns[0], text: 'separate alpha' }, { ...input.turns[1], text: source }];
  const read = args => queryTranscript({ ...input, turns, query: args });
  const search = 'alpha [X+1].* \tω';
  const exact = read({ search });
  assert.deepEqual(exact.turns, []);
  assert.deepEqual(read({ search, flexibleWhitespace: false }), exact);
  const request = { search, flexibleWhitespace: true, previewChars: 40 };
  const page = read(request);
  assert.equal(page.flexibleWhitespace, true);
  assert.equal(page.turns.length, 1);
  const [hit] = page.turns;
  assert.equal(hit.matchStart, 64);
  assert.equal(hit.matchEnd, source.indexOf('🌍'));
  assert.equal(hit.text, source.slice(hit.textStart, hit.textStart + hit.text.length));
  assert.ok(hit.text.includes('Alpha\r\n\t  [x+1].*　Ω') && hit.text.isWellFormed());
  assert.equal(read({ turnId: hit.turnId, textStart: hit.textStart, previewChars: 40 }).turns[0].text, hit.text);
  for (const text of ['alpha[x+1].* Ω', 'alpha x1 ω', 'separate alpha 📚', 'alpha [x+1].*ω', 'alpha [x+1] .* Ω', '📚 📚']) {
    assert.deepEqual(read({ ...request, search: text }).turns, []);
  }
  assert.deepEqual(read({ ...request, roles: ['user'] }).turns, []);
  for (const extra of [{}, { turnId: 0 }, { search: ' ' }, { search, flexibleWhitespace: 'yes' }]) {
    assert.throws(() => parseTranscriptQuery({ flexibleWhitespace: true, ...extra }), /transcript_query_/);
  }
});

test('flexible whitespace includes the whole leading or trailing run and keeps escapes literal', () => {
  const input = makeConversation(1);
  const indent = '\n\t'.repeat(800);
  const text = 'before' + indent + '\\s+?' + indent + 'after';
  const read = search => queryTranscript({
    ...input, turns: [{ ...input.turns[1], text }],
    query: { search, flexibleWhitespace: true, previewChars: 16 }
  }).turns;
  const [hit] = read(' \\s+?\r\n');
  assert.equal(hit.matchStart, 6);
  assert.equal(hit.matchEnd, text.indexOf('after'));
  assert.equal(hit.matchTruncated, true);
  assert.equal(read('before ')[0].matchEnd, text.indexOf('\\'));
  assert.deepEqual(read(' af ter'), []);
  assert.deepEqual(read(' s+? '), []);
});

test('flexible whitespace groups nearby hits and pages variable-width overlaps in both directions', () => {
  const input = makeConversation(1);
  const spans = ['A\nB', 'a\t   B', 'A \n\n  B', 'A B'];
  const text = spans.join('🌔'.repeat(30));
  const read = (options, value = text) => queryTranscript({
    ...input, turns: [{ ...input.turns[1], text: value }],
    query: { search: 'a b', flexibleWhitespace: true, previewChars: 24, ...options }
  });
  const all = read({});
  assert.deepEqual(all.turns.map(h => text.slice(h.matchStart, h.matchEnd)), spans);
  const head = read({ limit: 2 });
  const tail = read({ tail: 2 });
  assert.deepEqual(read({ cursor: head.nextCursor }).turns, tail.turns);
  assert.deepEqual(read({ cursor: tail.nextCursor }).turns, head.turns);
  const reversed = read({ tail: 2, order: 'reverse' });
  assert.deepEqual(reversed.turns, [...tail.turns].reverse());
  assert.deepEqual(read({ cursor: reversed.nextCursor, order: 'reverse' }).turns, [...head.turns].reverse());
  const close = read({}, 'a  b a\nb same line');
  assert.equal(close.turns.length, 1);
  assert.equal(close.turns[0].text, 'a  b a\nb same line');
  const overlap = 'abcde   abcde \nabcde\tabcde';
  const found = read({ search: 'abcde abcde', previewChars: 16 }, overlap);
  assert.deepEqual(found.turns.map(t => [t.matchStart, t.matchEnd]), [[0, 13], [8, 20], [15, 26]]);
  assert.ok(Buffer.byteLength(JSON.stringify(head)) > 512);
  const budget = Buffer.byteLength(JSON.stringify(head)) - 1;
  const small = read({ limit: 2, maxResponseBytes: budget });
  assert.equal(small.turns.length, 1);
  assert.ok(small.nextCursor && Buffer.byteLength(JSON.stringify(small)) <= budget);
  assert.equal(read({ cursor: small.nextCursor }).turns[0].matchStart, all.turns[1].matchStart);
});

test('flexible whitespace excludes a clipped final separator when centering a passage', () => {
  const input = makeConversation(1);
  const text = '#'.repeat(16) + 'a x a       y' + '#'.repeat(12);
  const page = queryTranscript({
    ...input, turns: [{ ...input.turns[1], text }],
    query: { search: 'a ', flexibleWhitespace: true, previewChars: 16 }
  });
  assert.deepEqual(page.turns.map(h => [h.matchStart, h.matchEnd]), [[16, 18], [20, 28]]);
  assert.equal(page.turns[0].text, text.slice(9, 25));
  assert.equal(page.turns[1].text, text.slice(16, 32));
});

test('flexible whitespace reports a long match even when only the prefix fits', () => {
  const input = makeConversation(1);
  const text = '🌙' + 'first' + '\t  \n'.repeat(500) + 'last. first last';
  const q = { search: 'first last', flexibleWhitespace: true, previewChars: 16 };
  const read = query => queryTranscript({ ...input, turns: [{ ...input.turns[0], text }], query });
  const { turns } = read(q);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].matchStart, 2);
  assert.equal(turns[0].textStart, 2);
  assert.equal(turns[0].matchEnd, text.indexOf('.'));
  assert.equal(turns[0].matchTruncated, true);
  assert.equal(turns[0].text, text.slice(2, 18));
  assert.equal(turns[1].matchEnd, text.length);
  assert.equal(turns[1].matchTruncated, undefined);
  const recovered = read({ turnId: turns[0].turnId, textStart: 2 }).turns[0];
  assert.equal(recovered.text.slice(0, turns[0].matchEnd - 2), text.slice(2, text.indexOf('.')));
});

test('saved and single-chat cursors bind the spacing mode even if every match is identical', async () => {
  const { identity, add, make, files } = savedLibrary();
  const ref = add(identity('case'), 'one word' + '-'.repeat(40) + 'one word');
  const input = files.get(ref.hash);
  const service = make();
  for (const read of [
    async query => queryTranscript({ ...input, query }),
    async query => service.query({ scope: 'saved', ...query })
  ]) {
    const opts = { search: 'one word', previewChars: 16, limit: 1 };
    const a = await read(opts);
    const b = await read({ ...opts, flexibleWhitespace: true });
    assert.ok(a.nextCursor && b.nextCursor);
    assert.equal(b.flexibleWhitespace, true);
    assert.equal(b.turns[0].matchEnd, 8);
    assert.equal((await read({ ...opts, cursor: a.nextCursor, flexibleWhitespace: false })).turns[0].matchStart, 48);
    await assert.rejects(read({ ...opts, cursor: b.nextCursor }), /transcript_cursor_mismatch/);
    await assert.rejects(read({ ...opts, cursor: a.nextCursor, flexibleWhitespace: true }), /transcript_cursor_mismatch/);
  }
});

test('search finds literal text beyond the preview, preserving the original role, text and file counts', () => {
  const input = makeConversation(4, { textPad: '🧱'.repeat(300) + ' 档案 [A+b].* = 37\n' + '🧱'.repeat(300) });
  const query = { search: '[a+B].*', roles: ['assistant'], previewChars: 36 };
  const result = queryTranscript({ ...input, query });
  assert.deepEqual(result.turns.map(t => t.ordinal), [1, 3, 5, 7]);
  for (const t of result.turns) {
    const original = input.turns[t.ordinal].text;
    assert.equal(t.matchStart, original.indexOf('[A+b].*'));
    assert.equal(t.text, original.slice(t.textStart, t.textStart + t.text.length));
    assert.ok(t.text.isWellFormed() && t.text.length <= 36);
    assert.match(t.text, /档案 \[A\+b\]\.\* = 37/);
    assert.equal(t.textTruncated, true);
    assert.equal(t.fullTextChars, original.length);
  }
  assert.equal(result.turns[2].artifactCount, 1);
  assert.equal(result.turns[2].artifacts, undefined);
  const files = queryTranscript({ ...input, query: { ...query, includeFiles: true } });
  assert.equal(files.turns[2].artifacts[0].name, 'diagram.png');
  assert.deepEqual(queryTranscript({ ...input, query: { search: 'diagram.png' } }).turns, []);
  assert.deepEqual(queryTranscript({ ...input, query: { search: 'User prompt', roles: ['assistant'] } }).turns, []);
});

test('search cursors distinguish corrections in one answer, both ways, even when bytes shorten a page', () => {
  const input = makeConversation(1);
  const notes = ['Monday', 'Tuesday', 'Friday', 'Saturday'];
  const text = notes.map(day => '🧱'.repeat(400) + 'Deadline ' + day).join(' ');
  const turns = [{ ...input.turns[1], text }];
  const read = query => queryTranscript({ ...input, turns, query: { search: 'deadline', ...query } });
  const all = read({});
  assert.equal(all.turns.length, notes.length);
  const positions = all.turns.map(t => t.matchStart);
  assert.deepEqual(positions, [...text.matchAll(/Deadline/g)].map(m => m.index));
  for (const [i, t] of all.turns.entries()) assert.ok(t.text.includes(notes[i]));
  const first = read({ limit: 1 });
  const second = read({ cursor: first.nextCursor, limit: 1 });
  assert.equal(second.turns[0].matchStart, positions[1]);
  const back = read({ cursor: second.prevCursor, limit: 1 });
  assert.deepEqual(back.turns, first.turns);
  const tail = read({ tail: 2, order: 'reverse' });
  assert.deepEqual(tail.turns.map(t => t.matchStart), positions.slice(2).reverse());
  assert.deepEqual(read({ cursor: tail.nextCursor }).turns.map(t => t.matchStart), positions.slice(0, 2).reverse());
  for (const changed of [{ search: 'Monday' }, { search: undefined }, { previewChars: 120 }, { roles: ['assistant'] }]) {
    assert.throws(() => read({ cursor: first.nextCursor, ...changed }), /transcript_cursor_mismatch/);
  }
  assert.throws(() => read({ cursor: { ...first.nextCursor, matchStart: 1 } }), /transcript_cursor_mismatch/);
  const maxResponseBytes = Buffer.byteLength(JSON.stringify(second));
  const budgeted = read({ maxResponseBytes, cursor: first.nextCursor });
  assert.ok(budgeted.truncatedByBytes && budgeted.turns.length === 1);
  assert.deepEqual(budgeted.turns, second.turns);
  assert.ok(Buffer.byteLength(JSON.stringify(budgeted)) <= maxResponseBytes);
  assert.equal(read({ cursor: budgeted.nextCursor }).turns[0].matchStart, positions[2]);
  assert.throws(() => read({ maxResponseBytes: 512 }), /transcript_query_budget_too_small/);
});

test('a direct read can continue from the end of an excerpt through a byte-clipped message', () => {
  const input = makeConversation(1);
  const text = '🧱'.repeat(300) + 'interval=37 ' + '你好\n"🧱'.repeat(300);
  const turns = [{ ...input.turns[0], text }];
  const read = query => queryTranscript({ ...input, turns, query }).turns[0];
  const hit = read({ search: 'interval' });
  let start = hit.textStart + hit.text.length;
  const parts = [];
  const expected = text.slice(start);
  while (true) {
    const chunk = read({ turnId: hit.turnId, textStart: start, maxResponseBytes: 1400 });
    assert.equal(chunk.textStart, start);
    assert.ok(chunk.text.length && chunk.text.isWellFormed());
    assert.equal(chunk.fullTextChars, text.length);
    parts.push(chunk.text);
    start += chunk.text.length;
    if (start >= chunk.fullTextChars) break;
  }
  assert.equal(parts.join(''), expected);
  assert.ok(parts.length > 1);
  assert.equal(read({ turnId: 0, textStart: hit.matchStart, previewChars: 16 }).text, text.slice(hit.matchStart, hit.matchStart + 16));
  for (const textStart of [1, -1, 2.5, '10', text.length + 1]) {
    assert.throws(() => read({ turnId: 0, textStart }), /transcript_query_invalid/);
  }
  assert.throws(() => read({ textStart: 16 }), /transcript_query_conflict/);
  assert.throws(() => read({ textStart: 16, turnId: 0, includeReply: true }), /transcript_query_conflict/);
});

test('search shares the available context between nearby occurrences in the same passage', () => {
  const input = makeConversation(1);
  const pair = 'Reading A: 21' + 'x'.repeat(150) + 'READING B: 34';
  const text = 'L'.repeat(400) + pair + 'R'.repeat(400);
  const turns = [{ ...input.turns[0], text }];
  const { turns: hits } = queryTranscript({ ...input, turns, query: { search: 'reading' } });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].matchStart, 400);
  assert.equal(hits[0].text.length, 384);
  assert.ok(hits[0].text.includes('L'.repeat(90) + pair + 'R'.repeat(90)));
  const [whole] = queryTranscript({ ...input, turns, query: { search: 'B: 34', previewChars: text.length } }).turns;
  assert.equal(whole.textStart, 0);
  assert.equal(whole.text, text);
});

test('search groups nearby matches and never infers absence from a partial window', () => {
  const input = makeConversation(1);
  const text = 'İß [a] [a] ' + 'y'.repeat(400) + '[a]';
  const turns = [{ ...input.turns[0], text }];
  const page = queryTranscript({ ...input, turns, query: { search: '[a]' } });
  assert.deepEqual(page.turns.map(t => t.matchStart), [text.indexOf('[a]'), text.lastIndexOf('[a]')]);
  assert.ok(page.turns[0].text.includes('[a] [a]'));
  assert.throws(() => queryTranscript({ ...input, sourceKind: 'live-window', query: { direction: 'backward', search: 'missing' } }),
    /transcript_full_capture_required/);
  for (const search of ['', '   ', 8, {}, '\uD83E', 'x'.repeat(385)]) {
    assert.throws(() => parseTranscriptQuery({ search }), /transcript_query_invalid/);
  }
  assert.throws(() => parseTranscriptQuery({ search: 'x'.repeat(17), previewChars: 16 }), /transcript_query_invalid/);
  for (const other of [{ turnId: 0 }, { anchorTurnId: 'a-0' }, { includeReply: true }]) {
    assert.throws(() => parseTranscriptQuery({ search: 'text', ...other }), /transcript_query_conflict/);
  }
});

test('overlapping literals remain visible across excerpt edges without splitting a surrogate pair', () => {
  const input = makeConversation(1);
  for (const unit of ['a', '🎥']) {
    const search = unit.repeat(16 / unit.length);
    const turns = [{ ...input.turns[0], text: search + unit }];
    const result = queryTranscript({ ...input, turns, query: { search, previewChars: 16 } });
    assert.deepEqual(result.turns.map(t => t.matchStart), [0, unit.length]);
    for (const t of result.turns) assert.equal(t.text, search);
  }
});

test('a quoted match keeps its place among all matches, however little of the text is quoted', () => {
  const gap = ' '.repeat(12);
  for (const [text, search, width, spans] of [
    ['aa🌱aa', 'aa', 3, [[0, 2], [4, 6]]],
    ['🌱🌱', '🌱', 3, [[0, 2], [2, 4]]],
    ['a🌱a🌱a', 'a🌱a', 5, [[0, 4], [3, 7]]],
    ['xabab', 'ab', 6, [[1, 3], [3, 5]]],
    ['ababab', 'ab', 2, [[0, 2], [2, 4], [4, 6]]],
    ['ababa', 'aba', 5, [[0, 3], [2, 5]]],
    ['a' + gap + 'a a', 'a a', 4, [[0, 14], [13, 16]]],
    ['a' + gap + 'b a b', 'a b', 4, [[0, 14], [15, 18]]],
    ['a' + gap + 'b c a b c', 'a b c', 5, [[0, 16], [17, 22]]],
    ['a' + gap + 'B a b a', 'a b a', 5, [[0, 16], [15, 20]]],
    ['a' + gap + 'b a b ', 'a b ', 4, [[0, 15], [15, 19]]],
    ['a' + gap + 'a a a ', 'a a ', 4, [[0, 15], [13, 17], [15, 19]]],
    ['a' + gap + 'a' + gap + 'a', 'a a a', 5, [[0, 27]]],
    ['🌱' + gap + '🌱' + gap + '🌱', '🌱 🌱 🌱', 8, [[0, 30]]],
    ['a' + gap + 'a a a a', 'a a a', 5, [[0, 16], [13, 18], [15, 20]]],
    ['a' + gap + '🌕', 'a 🌕', 14, [[0, 15]]],
    [' a  X a  ', ' a ', 3, [[0, 4], [5, 9]]],
    [' a' + 'x'.repeat(350) + ' '.repeat(80) + 'a', ' a', 384, [[0, 2], [352, 433]]]
  ]) {
    const pattern = transcriptSearchPattern(search, search.includes(' '));
    const label = JSON.stringify([text, search, width]);
    for (const [i, [matchStart, matchEnd]] of spans.entries()) {
      const found = findTextOccurrence(text, pattern, i + 1);
      assert.deepEqual(found, { matchStart, occurrence: i + 1 }, label);
      const { text: quote, textStart, ...place } = textMatchExcerpt(text, pattern, found, width);
      const clipped = matchEnd - matchStart > width;
      assert.deepEqual(place, {
        matchStart, matchEnd, occurrence: i + 1,
        ...(clipped ? { matchTruncated: true } : {}), ...(spans[i + 1] ? { nextMatchStart: spans[i + 1][0] } : {})
      }, label);
      const end = textStart + quote.length;
      assert.equal(quote, text.slice(textStart, end), label);
      assert.ok(quote.isWellFormed() && quote.length <= width, label);
      assert.ok(clipped ? textStart === matchStart && quote.length >= width - 1 : textStart <= matchStart && matchEnd <= end, label);
    }
    assert.deepEqual(findTextOccurrence(text, pattern, 'last'), { matchStart: spans.at(-1)[0], occurrence: spans.length }, label);
    assert.equal(findTextOccurrence(text, pattern, spans.length + 1), null, label);
    for (let at = 0; at <= text.length; at++) {
      if (!spans.some(([start]) => start === at)) assert.equal(textMatchExcerpt(text, pattern, { matchStart: at }, width), null, label + at);
    }
  }
});

test('the privacy check runs on the source message before a search or preview can split a URL', () => {
  const input = makeConversation(1);
  const text = 'Opening paragraph ' + 'x'.repeat(500) +
    ' https://files.oaiusercontent.com/' + 'z'.repeat(500) + 'ending';
  const turns = [{ ...input.turns[0], text }];
  for (const query of [{ turnId: 0, previewChars: 16 }, { turnId: 0, maxResponseBytes: 900 },
    { search: 'ending' }, { search: 'absent' }]) {
    assert.throws(() => queryTranscript({ ...input, turns, query }), /privacy_projection_forbidden/);
  }
  assert.doesNotThrow(() => queryTranscript({ ...input, query: { search: 'User prompt' } }));
});

test('paging rechecks changed source text even when the object or identifier is reused', () => {
  const input = makeConversation(1);
  const turn = { ...input.turns[0] };
  const read = t => queryTranscript({ ...input, turns: [t], query: { search: 'prompt' } });
  assert.equal(read(turn).turns.length, 1);
  const text = turn.text + 'x'.repeat(600) + ' https://files.oaiusercontent.com/example';
  assert.throws(() => read({ ...turn, text }), /privacy_projection_forbidden/);
  turn.text = text;
  assert.throws(() => read(turn), /privacy_projection_forbidden/);
});

test('cursor_accepts_reordered_identical_roles and rejects mismatched roles or snapshot hashes', () => {
  const conv = makeConversation(5);
  const page1 = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { roles: ['assistant', 'user'], direction: 'forward', limit: 3 }
  });
  assert.ok(page1.nextCursor);

  // Adjacent non-firing case: identical role set in different array order succeeds.
  const page2 = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { roles: ['user', 'assistant'], direction: 'forward', limit: 3, cursor: page1.nextCursor }
  });
  assert.equal(page2.turns.length, 3);
  assert.equal(page2.turns[0].ordinal, 3);

  // Backward prevCursor from page2 steps cleanly back to page1.
  assert.ok(page2.prevCursor);
  const backToPage1 = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { roles: ['user', 'assistant'], direction: 'backward', limit: 3, cursor: page2.prevCursor }
  });
  assert.deepEqual(backToPage1.turns.map((t) => t.ordinal), [0, 1, 2]);

  // Firing cases: different roles or different snapshot hash fail with transcript_cursor_mismatch.
  assert.throws(() => queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { roles: ['user'], direction: 'forward', limit: 3, cursor: page1.nextCursor }
  }), /transcript_cursor_mismatch/);

  assert.throws(() => queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: 'f'.repeat(64),
    turns: conv.turns,
    query: { roles: ['user', 'assistant'], direction: 'forward', limit: 3, cursor: page1.nextCursor }
  }), /transcript_cursor_mismatch/);
});

test('partial live-window cursor enforces ordinal null and raises transcript_window_exhausted_full_required', () => {
  const conv = makeConversation(5);
  const tailTurns = conv.turns.slice(-3).map((turn, idx) => ({ ...turn, ordinal: null, windowOrdinal: idx }));

  // Numeric ordinal lookup rejected on partial tail window.
  assert.throws(() => queryTranscript({
    sourceKind: 'live-window',
    identity: conv.identity,
    captureGeneration: 2,
    windowId: 'win_abc',
    coverage: 'tail-only',
    hasEarlierInSource: true,
    turns: tailTurns,
    query: { turnId: 8 }
  }), /transcript_ordinal_requires_complete/);

  const page1 = queryTranscript({
    sourceKind: 'live-window',
    identity: conv.identity,
    captureGeneration: 2,
    windowId: 'win_abc',
    coverage: 'tail-only',
    hasEarlierInSource: true,
    turns: tailTurns,
    query: { tail: 2 }
  });
  assert.equal(page1.coverage, 'tail-only');
  assert.equal(page1.totalTurns, null);
  assert.deepEqual(page1.turns.map((t) => t.ordinal), [null, null]);
  assert.deepEqual(page1.turns.map((t) => t.windowOrdinal), [1, 2]);
  assert.equal(page1.hasEarlier, true);
  assert.equal(page1.nextCursor.kind, 'live-window');

  const page2 = queryTranscript({
    sourceKind: 'live-window',
    identity: conv.identity,
    captureGeneration: 2,
    windowId: 'win_abc',
    coverage: 'tail-only',
    hasEarlierInSource: true,
    turns: tailTurns,
    query: { direction: 'backward', limit: 2, cursor: page1.nextCursor }
  });
  assert.deepEqual(page2.turns.map((t) => t.windowOrdinal), [0]);
  assert.equal(page2.hasEarlier, true);
  assert.ok(page2.nextCursor);

  // Paging past the earliest cached turn must NOT falsely report empty turn-0 completion.
  assert.throws(() => queryTranscript({
    sourceKind: 'live-window',
    identity: conv.identity,
    captureGeneration: 2,
    windowId: 'win_abc',
    coverage: 'tail-only',
    hasEarlierInSource: true,
    turns: tailTurns,
    query: { direction: 'backward', limit: 2, cursor: page2.nextCursor }
  }), /transcript_window_exhausted_full_required/);
});

test('maxResponseBytes enforces aggregate byte budget while preserving newest turns on tail queries', () => {
  const conv = makeConversation(5, { textPad: ` ${'x'.repeat(800)}` });
  const tailBudgeted = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { tail: 8, order: 'chronological', maxResponseBytes: 3500 }
  });
  assert.equal(tailBudgeted.truncatedByBytes, true);
  assert.ok(Buffer.byteLength(JSON.stringify(tailBudgeted), 'utf8') <= 3500);
  // Must keep the newest turn (ordinal 9), NOT drop it in favor of older turns!
  assert.equal(tailBudgeted.turns.at(-1).ordinal, 9);
  assert.equal(tailBudgeted.hasEarlier, true);
  assert.ok(tailBudgeted.nextCursor);

  // Follow cursor backward and confirm zero gaps between pages.
  const earlierPage = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { direction: 'backward', limit: 8, order: 'chronological', maxResponseBytes: 3500, cursor: tailBudgeted.nextCursor }
  });
  assert.equal(earlierPage.turns.at(-1).ordinal, tailBudgeted.turns[0].ordinal - 1);

  // Single oversized turn still admits 1 clipped turn within budget.
  const hugeConv = makeConversation(1, { textPad: ` ${'y'.repeat(10_000)}` });
  const singleOversized = queryTranscript({
    sourceKind: 'snapshot',
    identity: hugeConv.identity,
    snapshotHash: hugeConv.snapshotHash,
    turns: hugeConv.turns,
    query: { tail: 1, maxResponseBytes: 2048 }
  });
  assert.equal(singleOversized.turns.length, 1);
  assert.equal(singleOversized.truncatedByBytes, true);
  assert.equal(singleOversized.turns[0].textTruncated, true);
  assert.ok(singleOversized.turns[0].fullTextChars > 10_000);
  assert.ok(Buffer.byteLength(JSON.stringify(singleOversized), 'utf8') <= 2048);
});

test('budgeted before-anchor queries set hasEarlier without false hasLater and single-turn clipping preserves flags', () => {
  const conv = makeConversation(5, { textPad: ` ${'z'.repeat(800)}` });
  const beforeBudgeted = queryTranscript({
    sourceKind: 'snapshot',
    identity: conv.identity,
    snapshotHash: conv.snapshotHash,
    turns: conv.turns,
    query: { anchorTurnId: 'provider:a-4', relation: 'before', limit: 8, maxResponseBytes: 3000 }
  });
  assert.equal(beforeBudgeted.truncatedByBytes, true);
  assert.ok(Buffer.byteLength(JSON.stringify(beforeBudgeted), 'utf8') <= 3000);
  assert.equal(beforeBudgeted.hasEarlier, true);
  assert.equal(beforeBudgeted.hasLater, false);
  // Must retain turns closest to the anchor rather than dropping the tail end.
  assert.equal(beforeBudgeted.turns.at(-1).turnId, 'provider:u-4');

  const hugeConv = makeConversation(1, { textPad: ` ${'y'.repeat(6000)}` });
  const clippedFinalTurn = queryTranscript({
    sourceKind: 'snapshot',
    identity: hugeConv.identity,
    snapshotHash: hugeConv.snapshotHash,
    turns: hugeConv.turns,
    query: { turnId: 'a-0', includeReply: false, maxResponseBytes: 1500 }
  });
  assert.equal(clippedFinalTurn.turns.length, 1);
  assert.equal(clippedFinalTurn.truncatedByBytes, true);
  assert.equal(clippedFinalTurn.turns[0].textTruncated, true);
  assert.equal(clippedFinalTurn.hasEarlier, true);
  assert.equal(clippedFinalTurn.hasLater, false);
  assert.ok(Buffer.byteLength(JSON.stringify(clippedFinalTurn), 'utf8') <= 1500);
});

test('a turn preview stops on a Unicode boundary, even when the byte limit clips it again', () => {
  const input = makeConversation(1);
  const text = 'x'.repeat(15) + '🧱' + '\n"\\\t你好🧱'.repeat(600);
  const turns = [{ ...input.turns[0], text }];
  const preview = queryTranscript({ ...input, turns, query: { turnId: 0, previewChars: 16 } });
  assert.equal(preview.turns[0].text, 'x'.repeat(15));
  for (const maxResponseBytes of [1400, 1401, 2048, 4096]) {
    const page = queryTranscript({ ...input, turns, query: { turnId: 0, previewChars: 3000, maxResponseBytes } });
    const [turn] = page.turns;
    assert.equal(turn.fullTextChars, text.length);
    assert.ok(turn.text.length > 16 && text.startsWith(turn.text));
    assert.ok(turn.text.isWellFormed());
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= maxResponseBytes);
  }
});

test('around slices keep the other side when one neighbor exceeds the byte limit', () => {
  const input = makeConversation(2);
  for (const side of ['before', 'after']) {
    const texts = ['x'.repeat(4000), 'target', 'first reply', 'second reply'];
    if (side === 'after') texts.reverse();
    const turns = input.turns.map((t, i) => ({ ...t, text: texts[i] }));
    const page = queryTranscript({
      ...input, turns, query: { anchorTurnId: texts.indexOf('target'), maxResponseBytes: 2000 }
    });
    assert.deepEqual(page.turns.map(t => t.text), texts.filter(t => !t.startsWith('x')));
    assert.equal(page.truncatedByBytes, true);
    assert.equal(page.hasEarlier, side === 'before');
    assert.equal(page.hasLater, side === 'after');
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 2000);
  }
});

test('tight byte limits still select the requested around anchor before its neighbors', () => {
  const input = makeConversation(4, { textPad: 'x'.repeat(4000) });
  const page = queryTranscript({ ...input, query: { anchorTurnId: 4, maxResponseBytes: 1800 } });
  assert.deepEqual(page.turns.map(t => t.ordinal), [4]);
  assert.equal(page.truncatedByBytes, true);
  assert.equal(page.hasEarlier, true);
  assert.equal(page.hasLater, true);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 1800);
});

test('transcript query service hits tail cache by bare providerMessageId, exposes capturedAt, skips local index when includeFiles is false, and wakes on mutation resolve', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-tq-service-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const rawStore = createTranscriptStore({ stateDir, blobs });
  const rawLocalIndex = createLocalArtifactIndex({ stateDir });
  const tailCache = createTailCaptureCache();

  const pendingObserved = Promise.withResolvers();
  let persistedAt;
  let getGenerationStateCalls = 0;
  let callsAtTailCaptureStart = null;
  let lookupManyCalls = 0;
  let importedSnapshotCalls = 0;
  let tailCalls = 0;
  let fullCalls = 0;

  const store = {
    ...rawStore,
    async getGenerationState(identityOrSourceId) {
      getGenerationStateCalls += 1;
      const state = await rawStore.getGenerationState(identityOrSourceId);
      if (state.mutationState === 'pending_send') pendingObserved.resolve();
      return state;
    },
    async resolveMutationState(...args) {
      const state = await rawStore.resolveMutationState(...args);
      persistedAt = performance.now();
      return state;
    }
  };
  const localArtifactIndex = {
    ...rawLocalIndex,
    async lookupMany(keys) {
      lookupManyCalls += 1;
      return await rawLocalIndex.lookupMany(keys);
    }
  };

  const snapUrl = 'https://chatgpt.com/c/6941a0b1-dddd-4222-8333-444455550001';
  const snapLoc = locationFromConversationUrl(snapUrl);
  const snapIdentity = identityFromOwnedLocation('profile-main', snapLoc);
  const snapCapturedAt = '2026-12-17T11:22:33.000Z';
  const normalizedSnap = normalizeLiveCaptureV2({
    identity: snapIdentity,
    rawTurns: [
      {
        providerMessageId: 'snap-u0',
        exchangeId: 'snap-ex0',
        role: 'user',
        text: 'Analyze file',
        attachments: [{ kind: 'file', name: 'spec.md', mime: 'text/markdown', bytes: 120, providerAssetId: 'f-spec', provenance: 'backend', downloadStatus: 'downloadable' }]
      },
      {
        providerMessageId: 'snap-a0',
        exchangeId: 'snap-ex0',
        role: 'assistant',
        text: 'Analysis complete'
      }
    ]
  });
  const snapshot = makeTranscriptSnapshotV2({
    identity: snapIdentity,
    normalizedTranscript: normalizedSnap,
    origin: {
      kind: 'live-capture',
      conversationUrl: conversationUrlForLocation(snapLoc),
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
    capturedAt: snapCapturedAt
  });
  const source = await rawStore.register({
    identity: snapIdentity,
    label: 'Fresh snapshot source',
    tags: [],
    key: 'fresh-snap',
    target: { kind: 'owned-conversation', location: snapLoc }
  });
  const ref = await blobs.putSnapshot(snapshot);
  const attempt = await rawStore.beginAttempt(source.id);
  const initGen = await rawStore.getGenerationState(source.id);
  await rawStore.commitComplete(attempt.id, ref, snapshot.contentHash, {
    startGeneration: initGen.mutationGeneration,
    sourceLifetimeId: initGen.sourceLifetimeId
  });

  const tailUrl = 'https://chatgpt.com/c/6941a0b1-dddd-4222-8333-444455550002';
  const service = createTranscriptQueryService({
    store,
    blobs,
    tailCache,
    localArtifactIndex,
    imported: {
      latestImportedSnapshot: async () => {
        importedSnapshotCalls += 1;
        return null;
      }
    },
    capturePort: {
      captureTail: async ({ location }) => {
        tailCalls += 1;
        callsAtTailCaptureStart = getGenerationStateCalls;
        return {
          captureSource: 'backend',
          conversationUrl: conversationUrlForLocation(location) || tailUrl,
          completeness: {
            topBoundaryVerified: false,
            bottomBoundaryVerified: true,
            branchVerified: true,
            continuityVerified: true,
            byteBudgetExceeded: false,
            paginationMetadataValid: true
          },
          hasEarlier: true,
          hasLater: false,
          turns: [
            { providerMessageId: 'u-tail', exchangeId: 'ex-tail', role: 'user', text: 'Latest question' },
            { providerMessageId: 'a-tail', exchangeId: 'ex-tail', role: 'assistant', text: 'Latest answer' }
          ]
        };
      },
      captureFull: async () => {
        fullCalls += 1;
        throw new Error('unexpected_full_capture');
      }
    }
  });

  // 1. Fresh snapshot query exposes capturedAt, skips archive import lookup, and skips localArtifactIndex when includeFiles is false.
  const snapRes = await service.query({ chatUrl: snapUrl, limit: 2, includeFiles: false });
  assert.equal(snapRes.sourceKind, 'snapshot');
  assert.equal(snapRes.capturedAt, snapCapturedAt);
  assert.equal(importedSnapshotCalls, 0);
  assert.equal(lookupManyCalls, 0);

  // 2. Bare providerMessageId lookup hits cached partial tail window without escalating to full capture.
  const populated = await service.query({ chatUrl: tailUrl, tail: 2 });
  assert.equal(populated.sourceKind, 'live-window');
  assert.equal(tailCalls, 1);
  assert.equal(fullCalls, 0);

  const byBareId = await service.query({ chatUrl: tailUrl, turnId: 'u-tail', includeReply: true });
  assert.equal(byBareId.sourceKind, 'live-window');
  assert.equal(tailCalls, 1);
  assert.equal(fullCalls, 0);
  assert.deepEqual(byBareId.turns.map((turn) => turn.turnId), ['provider:u-tail', 'provider:a-tail']);

  // 3. Pending mutation wait wakes immediately when onMutationResolved fires instead of polling.
  await service.onMutationStart(snapIdentity, { expectedDocumentUrl: snapUrl });
  getGenerationStateCalls = 0;
  callsAtTailCaptureStart = null;
  const pendingQuery = service.query({ chatUrl: snapUrl, tail: 1, pendingWaitMs: 5_000 });
  await pendingObserved.promise;
  await service.onMutationResolved(snapIdentity, 'idle');
  const afterWake = await pendingQuery;
  // Notification follows the durable generation write, which can itself take a second.
  const elapsedMs = performance.now() - persistedAt;
  assert.ok(elapsedMs < 1_000, `expected prompt wake after mutation resolve, took ${elapsedMs}ms`);
  assert.equal(callsAtTailCaptureStart, 2);
  assert.equal(afterWake.turns.length, 1);
});
