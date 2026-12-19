import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { makeTranscriptSnapshotV2 } from '../library-blob-store.mjs';
import { ProviderCore, waitFor } from '../provider-core.mjs';
import { createGeminiAdapter, geminiAdapter } from '../providers/gemini/adapter.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { normalizeLiveCaptureV2, parseNormalizedTranscriptV2 } from '../transcript-contract.mjs';
import { createFakePage, el, FAST_TIMINGS as FAST } from './fixtures/provider-fake-dom.mjs';

const branch = (anchorId, kind) => geminiAdapter.profile.anchors.get(anchorId).branches.find((item) => item.kind === kind)?.selector;

const CHAT_URL = 'https://gemini.google.com/u/1/app/0123456789abcdef';
const IDENTITY = Object.freeze({ provider: 'gemini', profileScopeId: 'profile-main:acct-1', providerConversationId: '0123456789abcdef' });
const SIGNED = 'https://lh3.googleusercontent.com/gg-dl/AIJ2gl-secret=s2720?sig=abcdef0123456789';
const id = (digit) => String(digit).repeat(16);

const NIH = { href: 'https://www.nih.gov/a#:~:text=risk', text: 'NIH\nInfection risk' };
const PMC = { href: 'https://pmc.ncbi.nlm.nih.gov/b', text: 'PubMed Central\nReview' };

function jpegBytes(width, height) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9
  ]);
}

const EXCHANGES = () => [
  { id: id(1), prompt: 'How do I prevent infection?', answer: 'Control blood sugar.', chips: [[NIH], [PMC]] },
  { id: id(2), prompt: 'And at home?', answer: 'Wash your hands.', chips: [[PMC]] },
  { id: id(3), prompt: 'Draw a red bicycle.', answer: '', images: [{ width: 2720, height: 1530 }] }
];

function renderAnswer(state, exchange, index, kind) {
  const react = kind === 'canonical';
  const chips = (exchange.chips || []).map((card, chip) => el('span', {
    matches: [branch('citation', kind)],
    attrs: state.stamps[`${exchange.id}:${chip}`] ? { 'data-provider-sources': state.stamps[`${exchange.id}:${chip}`] } : {},
    children: [el('button', {
      matches: [branch('citation-button', 'legacy')],
      rect: { x: 300 + chip * 80, y: 100 + index * 100, w: 60, h: 20 },
      text: `source ${chip}`,
      onClick: () => {
        state.chipClicks.push(`${exchange.id}:${chip}`);
        if (state.staleCard && state.lastCard) state.cardShows = state.lastCard;
        state.card = card;
        state.lastCard = card;
      }
    })]
  }));
  const images = (exchange.images || []).map((image, i) => {
    const rect = { x: 200, y: 400 + i * 200, w: 400, h: 150 };
    const loaded = !image.lazy || image.requested;
    const img = el('img', {
      matches: react ? [] : [branch('image-output-img', kind)],
      attrs: { src: SIGNED, alt: ', AI generated' },
      props: {
        naturalWidth: loaded ? image.width : 0,
        naturalHeight: loaded ? image.height : 0,
        complete: loaded,
        set loading(value) { if (value === 'eager' && !image.broken) image.requested = true; }
      },
      rect
    });
    const onClick = () => { state.saves.push(`${exchange.id}:${i}`); void state.finishDownload?.(image); };
    const control = { x: 560, y: rect.y + 5, w: 32, h: 32 };
    return react
      ? el('div', { children: [img, el('div', { children: [el('button', { matches: [branch('image-menu-button', kind)], rect: control, onClick: () => { state.imageMenu = onClick; } })] })] })
      : el('single-image', { matches: [branch('image-output', kind)], children: [img, el('button', { matches: [branch('image-download', kind)], rect: control, onClick })] });
  });
  const list = exchange.listed ? [el('sources-list', {
    matches: [branch('sources-list', kind)],
    children: exchange.listed.map((site) => el('a', { matches: ['a[href]'], attrs: { href: site.url }, text: site.title }))
  })] : [];
  const body = [
    el('p', { children: [exchange.answer, ...chips, ...(exchange.links || []).map((link) => el('a', { attrs: { href: link.href }, text: link.text }))] }),
    ...(exchange.pictures || []).map((src) => el('img', {
      matches: src.includes('googleusercontent.com') ? ['img[src*="googleusercontent.com"]'] : [],
      attrs: { src, alt: 'thumbnail' }
    })),
    ...images,
    el('button', { text: 'Edit' })
  ];
  const settled = exchange.status !== 'streaming';
  const thoughts = exchange.thoughts ? [el('div', { matches: [branch('thoughts-panel', kind), branch('answer-exclude', kind)], text: exchange.thoughts })] : [];
  return react
    ? el('section', {
      matches: [branch('assistant-turn', kind), branch('turn-status', kind), ...(settled ? [branch('idle-signal', kind)] : [])],
      attrs: { 'data-turn-status': settled ? 'settled' : 'streaming' },
      children: [el('h2', { text: 'Gemini said', rect: { x: 0, y: 0, w: 1, h: 1 } }), ...thoughts, ...body, ...list]
    })
    : el('model-response', {
      matches: [branch('assistant-turn', kind)],
      children: [
        ...thoughts,
        el('message-content', { children: [el('div', { matches: [branch('answer-body', kind)], children: body })] }),
        ...list,
        ...(settled ? [el('message-actions', { matches: [branch('idle-signal', kind)], text: 'Good response' })] : [])
      ]
    });
}

function renderConversation(state) {
  const kind = state.ui === 'react' ? 'canonical' : 'legacy';
  const shown = state.exchanges.slice(state.loadedFrom, state.keepsOnly ? state.loadedFrom + state.keepsOnly : undefined);
  const rows = shown.map((exchange, index) => el('div', {
    matches: [branch('exchange', 'canonical')],
    attrs: exchange.id ? { id: exchange.id } : {},
    children: [
      el('div', {
        matches: [branch('user-turn', kind)],
        children: [
          ...(exchange.files || []).map((file) => (typeof file === 'string'
            ? el('div', { matches: [branch('turn-attachment-item', kind)], text: file })
            : el('button', { matches: [branch('turn-attachment-item', kind)], attrs: file.attrs || {}, text: file.text || '' }))),
          // The page shows one paragraph per typed line.
          ...(state.textless ? [] : exchange.prompt.split('\n')).map((line) => el('p', { text: line })),
          el('button', { text: 'Edit prompt' })
        ]
      }),
      ...(exchange.unanswered ? [] : [renderAnswer(state, state.textless ? { ...exchange, answer: '', chips: [], images: [] } : exchange, index, kind)]),
      ...(exchange.versions ? [renderAnswer(state, { ...exchange, answer: exchange.versions }, index, kind)] : [])
    ]
  }));
  const body = [state.scrolls
    ? el('div', {
      props: {
        scrollHeight: shown.length * 1_000,
        clientHeight: 800,
        get scrollTop() { return state.scrollTop; },
        set scrollTop(value) {
          state.scrollTop = value;
          // Reaching the top loads one older exchange above the place shown.
          if (value !== 0 || state.loadedFrom === 0 || state.neverLoads || state.loading) return;
          const load = () => {
            state.loading = false;
            state.loadedFrom -= 1;
            state.scrollTop = 1_000;
          };
          if (!state.loadMs) {
            load();
            return;
          }
          state.loading = true;
          setTimeout(load, state.loadMs);
        }
      },
      children: rows
    })
    : el('div', { children: rows })];
  if (state.stop) body.push(el('button', { matches: [branch('stop-button', 'legacy')] }));
  const card = state.cardShows || state.card;
  if (card) {
    body.push(el('div', {
      children: card.map((item) => (item.href
        ? el('a', { matches: [branch('source-card-link', 'legacy')], attrs: { href: item.href }, text: item.text })
        : el('div', { matches: [branch('source-card-file', 'legacy')], text: item.text })))
    }));
  }
  if (state.imageMenu) {
    body.push(el('div', {
      matches: [branch('image-menu-item', kind)],
      rect: { x: 800, y: 300, w: 200, h: 36 },
      text: 'Download full size',
      onClick: () => { const save = state.imageMenu; state.imageMenu = null; save(); }
    }));
  }
  return body;
}

function makeConversation({ ui = 'react', exchanges = EXCHANGES(), url = CHAT_URL, adapter = geminiAdapter, clock = null, ...overrides } = {}) {
  const state = {
    ui, exchanges, loadedFrom: 0, scrolls: false, scrollTop: 0, keepsOnly: null, stop: false, draws: true,
    stamps: {}, chipClicks: [], saves: [], card: null, cardShows: null, lastCard: null, imageMenu: null, menu: null,
    composerText: '',
    ...overrides
  };
  const page = createFakePage({ state, render: renderConversation, url });
  // A chip keeps its links on the page: what a page script stamps on it is
  // there in the next reading.
  page.evaluate = ((evaluate) => async (js) => {
    if (js.includes('requestAnimationFrame')) return state.draws;
    const value = await evaluate(js);
    clock?.tick(FAST.pollMs);
    const marked = page.lastDocument.allNodes().filter((node) => node.hasAttribute('data-provider-sources'));
    for (const node of marked) {
      const owner = [...ancestors(node)].find((item) => item.getAttribute('id'))?.getAttribute('id');
      const siblings = node.parentElement.children.filter((item) => item.matches(branch('citation', state.ui === 'react' ? 'canonical' : 'legacy')));
      state.stamps[`${owner}:${siblings.indexOf(node)}`] = node.getAttribute('data-provider-sources');
    }
    if (js.includes('a.countOnly') && !js.includes('"countOnly":true')) state.cardShows = null;
    return value;
  })(page.evaluate);
  page.sendKey = async (key) => {
    page.keys.push(key);
    if (key === 'Escape' && !state.stickyCard) state.card = null;
  };
  page.beginDownloadCapture = ({ outDir, timeoutMs }) => {
    let settle;
    const outcome = new Promise((resolve) => { settle = resolve; });
    const timer = setTimeout(() => settle({ status: 'timeout' }), timeoutMs);
    state.captures = (state.captures || 0) + 1;
    state.onCaptureReady?.(state);
    state.finishDownload = async (image) => {
      clearTimeout(timer);
      const filePath = path.join(outDir, 'Gemini_Generated_Image_x.jpeg');
      await fs.writeFile(filePath, jpegBytes(image.width, image.height));
      settle({ status: 'completed', path: filePath });
    };
    return { ready: Promise.resolve(true), outcome, cancel: () => { state.cancelled = true; clearTimeout(timer); settle({ status: 'cancelled' }); } };
  };
  const core = new ProviderCore({ page, adapter, timings: FAST });
  return { state, page, core };
}

function* ancestors(node) {
  for (let current = node.parentElement; current; current = current.parentElement) yield current;
}

// The running query's answer, the way the core asks for it.
function answerOf({ page, core }, exchangeId, options = {}) {
  const ctx = contextFor(page, core);
  return geminiAdapter.capture.captureAnswer(ctx, { waited: { turnProof: { exchangeId } }, ...options });
}

function contextFor(page, core) {
  const ctx = {
    core, page, timings: core.timings, profileNamespace: 'profile-main',
    evalScript: (fn, args) => core.evalScript(fn, args),
    clickRect: (rect) => core.clickRect(rect),
    emitProgress: async () => {},
    throwIfStopRequested: () => {},
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  };
  ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);
  return ctx;
}

// Reading a transcript clicks nothing and presses no key.
function assertPassive({ state, page }) {
  assert.deepEqual(state.chipClicks, []);
  assert.deepEqual(page.clicks, []);
  assert.deepEqual(page.keys, []);
}

const NOT_EXPANDED = 'historical_turn_not_expanded';
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-adapter-capture-'));
test.after(async () => await fs.rm(root, { recursive: true, force: true }));

for (const ui of ['react', 'angular']) {
  test(`gemini capture (${ui} page): a full transcript names every turn by its server exchange and touches no citation chip`, async () => {
    const chat = makeConversation({ ui });
    const captured = await chat.core.captureConversation({ mode: 'full' });
    assert.deepEqual(captured.turns.map((turn) => [turn.ordinal, turn.role, turn.identity.providerMessageId, turn.exchangeId, turn.parentTurnId]), [
      [0, 'user', `${id(1)}:user`, id(1), null],
      [1, 'assistant', `${id(1)}:assistant`, id(1), `provider:${id(1)}:user`],
      [2, 'user', `${id(2)}:user`, id(2), null],
      [3, 'assistant', `${id(2)}:assistant`, id(2), `provider:${id(2)}:user`],
      [4, 'user', `${id(3)}:user`, id(3), null],
      [5, 'assistant', `${id(3)}:assistant`, id(3), `provider:${id(3)}:user`]
    ]);
    // No control labels, no screen-reader heading, no chip text.
    assert.deepEqual(captured.turns.map((turn) => turn.text), [
      'How do I prevent infection?', 'Control blood sugar.', 'And at home?', 'Wash your hands.', 'Draw a red bicycle.', '[Generated image]'
    ]);
    assert.equal(captured.complete, true);
    assert.equal(captured.captureSource, 'dom');
    assert.equal(captured.documentUrl, CHAT_URL);
    assert.deepEqual(captured.sources, { state: 'partial', reason: NOT_EXPANDED });
    assert.deepEqual(captured.toolUse, { state: 'unread', reason: NOT_EXPANDED });
    assert.deepEqual(Object.values(captured.filesStateByTurn), [
      'verified_empty', 'enumeration_unverified', 'verified_empty', 'enumeration_unverified', 'verified_empty', 'observed'
    ]);
    assertPassive(chat);
  });

  test(`gemini capture (${ui} page): a tail takes the newest turns without scrolling and says what it did not see`, async () => {
    const chat = makeConversation({ ui, scrolls: true, scrollTop: 2_200 });
    const captured = await chat.core.captureConversation({ mode: 'tail', tailTurns: 3 });
    // Three turns would open on an answer, so its question comes along.
    assert.deepEqual(captured.turns.map((turn) => [turn.ordinal, turn.windowOrdinal, turn.turnId]), [
      [null, 0, `provider:${id(2)}:user`], [null, 1, `provider:${id(2)}:assistant`],
      [null, 2, `provider:${id(3)}:user`], [null, 3, `provider:${id(3)}:assistant`]
    ]);
    assert.equal(captured.complete, false);
    assert.equal(captured.completeness.topBoundaryVerified, false);
    assert.equal(captured.completeness.bottomBoundaryVerified, true);
    assert.equal(chat.state.scrollTop, 2_200);
    assertPassive(chat);
  });

  test(`gemini capture (${ui} page): a generated image is an artifact with a scoped key and no address`, async () => {
    const { core } = makeConversation({ ui });
    const captured = await core.captureConversation({ mode: 'tail' });
    const { fileKey, assetFingerprint, ...file } = captured.turns.at(-1).artifacts[0];
    assert.match(fileKey, /^ca2_[0-9a-f]{64}$/);
    assert.match(assetFingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(file, {
      ownership: 'assistant-artifact', kind: 'image', name: 'gemini-image-1', mime: null, bytes: null, width: 2720, height: 1530,
      providerAssetId: null, occurrenceWithinMessage: 0, provenance: 'dom', downloadStatus: 'downloadable'
    });
    assert.doesNotMatch(JSON.stringify(captured), /googleusercontent/);

    // The same picture in another account's conversation has another key.
    const other = makeConversation({ ui, url: CHAT_URL.replace('/u/1/', '/') });
    const theirs = await other.core.captureConversation({ mode: 'tail' });
    assert.notEqual(theirs.turns.at(-1).artifacts[0].fileKey, fileKey);
  });
}

test('gemini capture: a full transcript loads older turns from the top, then puts the page back where it was', async () => {
  const chat = makeConversation({ scrolls: true, scrollTop: 200, loadedFrom: 2 });
  const captured = await chat.core.captureConversation({ mode: 'full' });
  assert.equal(captured.turns.length, 6);
  assert.equal(captured.complete, true);
  // 800 pixels from the bottom, as before.
  assert.equal(chat.state.scrollTop, 2_200);
  assertPassive(chat);
});

test('gemini capture: older turns that take a moment to load are waited for', async () => {
  const { core } = makeConversation({ scrolls: true, scrollTop: 200, loadedFrom: 2, loadMs: 6 });
  const captured = await core.captureConversation({ mode: 'full' });
  assert.equal(captured.turns.length, 6);
  assert.equal(captured.complete, true);
});

test('gemini capture: time spent requesting the first scroll is not evidence that history settled', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const { core, page, state } = makeConversation({ scrolls: true, scrollTop: 200, loadedFrom: 2, loadMs: 6 });
  const evaluate = page.evaluate;
  let delayed = false;
  page.evaluate = async (script) => {
    const view = await evaluate(script);
    if (view?.atTop && state.loading && !delayed) {
      // The browser's first view predates the pending history response.
      t.mock.timers.tick(FAST.stableMs + 1);
      delayed = true;
    } else {
      t.mock.timers.tick(FAST.pollMs);
    }
    return view;
  };
  const captured = await core.captureConversation({ mode: 'full' });
  assert.equal(delayed, true);
  assert.equal(captured.turns.length, 6);
  assert.equal(captured.complete, true);
  assert.equal(state.scrollTop, 2_200);
});

test('gemini capture: history arriving on the next frame invalidates the apparent top', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const { core, page, state } = makeConversation({ scrolls: true, scrollTop: 200, loadedFrom: 2, neverLoads: true });
  const evaluate = page.evaluate;
  page.evaluate = async (script) => {
    t.mock.timers.tick(FAST.pollMs);
    if (script.includes('requestAnimationFrame') && state.loadedFrom > 0) {
      state.loadedFrom -= 1;
      state.scrollTop = 1_000;
    }
    return await evaluate(script);
  };
  const captured = await core.captureConversation({ mode: 'full' });
  assert.equal(captured.turns.length, 6);
  assert.equal(captured.complete, true);
  assert.equal(state.scrollTop, 2_200);
});

test('gemini capture: a prompt keeps its lines as typed', async () => {
  const { core } = makeConversation({ exchanges: [{ id: id(1), prompt: 'Compare these:\nsoap\nwater', answer: 'Both.' }] });
  assert.equal((await core.captureConversation({ mode: 'full' })).turns[0].text, 'Compare these:\nsoap\nwater');
});

test('gemini capture: a minimized page, which hears no scroll, never claims to have reached the top', async () => {
  const chat = makeConversation({ scrolls: true, scrollTop: 200, loadedFrom: 2, neverLoads: true, draws: false });
  const captured = await chat.core.captureConversation({ mode: 'full' });
  assert.equal(captured.turns.length, 2);
  assert.equal(captured.completeness.topBoundaryVerified, false);
  assert.equal(captured.complete, false);

  // With nothing to scroll there is nothing left to load.
  const short = makeConversation({ draws: false });
  assert.equal((await short.core.captureConversation({ mode: 'full' })).complete, true);
});

test('gemini capture: a page that drops turns while it scrolls gives an incomplete transcript', async () => {
  const { core } = makeConversation({ scrolls: true, scrollTop: 200, loadedFrom: 2, keepsOnly: 2 });
  const captured = await core.captureConversation({ mode: 'full' });
  assert.equal(captured.completeness.continuityVerified, false);
  assert.equal(captured.complete, false);
  assert.equal(captured.turns[0].ordinal, null);
});

test('gemini capture: a tail that holds every loaded turn does not claim older ones are missing or absent', async () => {
  const { core } = makeConversation({ scrolls: true, scrollTop: 1_200, loadedFrom: 1 });
  const captured = await core.captureConversation({ mode: 'tail' });
  assert.equal(captured.turns.length, 4);
  assert.equal(captured.completeness.topBoundaryVerified, false);
  assert.equal(captured.complete, false);
});

test('gemini capture: a short conversation\'s tail is the whole conversation', async () => {
  const { core } = makeConversation({ exchanges: EXCHANGES().slice(0, 1) });
  const captured = await core.captureConversation({ mode: 'tail' });
  assert.equal(captured.complete, true);
  assert.deepEqual(captured.turns.map((turn) => turn.ordinal), [0, 1]);
});

test('gemini capture: a complete transcript becomes a library snapshot, and a partial one fits the tail cache only', async () => {
  const { core } = makeConversation();
  const full = await core.captureConversation({ mode: 'full' });
  const raw = full.turns.map((turn) => ({ ...turn, providerMessageId: turn.identity.providerMessageId }));
  const normalized = normalizeLiveCaptureV2({ identity: IDENTITY, rawTurns: raw });
  assert.deepEqual(normalized.turns, full.turns);
  parseNormalizedTranscriptV2(normalized, { identity: IDENTITY });
  const evidence = {
    topBoundary: true, bottomBoundary: true, orderedWindowStitching: true, scrollPasses: 0, windowCount: 1,
    messageCount: 6, providerIdCount: 6, byteCount: 1
  };
  const { captureSource, completeness, filesStateByTurn, sources, toolUse } = full;
  const snapshot = makeTranscriptSnapshotV2({
    identity: IDENTITY,
    normalizedTranscript: normalized,
    origin: { kind: 'live-capture', conversationUrl: full.documentUrl, captureEvidence: evidence },
    observation: { captureSource, completeness, filesStateByTurn, sources, toolUse },
    capturedAt: full.capturedAt
  });
  assert.equal(snapshot.contentHash, normalized.contentHash);

  const tail = await makeConversation({ scrolls: true, scrollTop: 2_200 }).core.captureConversation({ mode: 'tail', tailTurns: 2 });
  const stored = createTailCaptureCache().set({ identity: IDENTITY, turns: tail.turns, filesStateByTurn: tail.filesStateByTurn, expectedDocumentUrl: CHAT_URL, actualDocumentUrl: tail.documentUrl });
  assert.equal(stored.stored, true);
});

test('gemini capture: citation links read for an answer do not change its transcript text', async () => {
  const chat = makeConversation();
  const before = await chat.core.captureConversation({ mode: 'full' });
  await answerOf(chat, id(1));
  assert.deepEqual(chat.state.chipClicks, [`${id(1)}:0`, `${id(1)}:1`]);
  const after = await chat.core.captureConversation({ mode: 'full' });
  assert.deepEqual(after.turns, before.turns);
});

test('gemini capture: opening every answer\'s citations is opt-in', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const { state, core } = makeConversation({ clock: t.mock.timers });
  const captured = await core.captureConversation({ mode: 'full', expandHistoricalInteractive: true });
  assert.deepEqual(state.chipClicks, [`${id(1)}:0`, `${id(1)}:1`, `${id(2)}:0`]);
  assert.deepEqual(captured.sources, { state: 'complete', reason: null });
  assert.match(captured.turns[3].text, /Wash your hands\. \[1\]\(https:\/\/pmc\.ncbi\.nlm\.nih\.gov\/b\)/);
});

test('gemini capture: signed addresses in a prompt, a link or a picture never reach a turn', async () => {
  const { core } = makeConversation({
    exchanges: [{
      id: id(1),
      prompt: `What is ${SIGNED} for?`,
      answer: 'It is a preview.',
      links: [{ href: SIGNED, text: 'the file' }, { href: 'https://example.org/page', text: 'the page' }],
      pictures: ['https://lh3.googleusercontent.com/a/unsigned-thumbnail=s64', SIGNED]
    }]
  });
  const captured = await core.captureConversation({ mode: 'full' });
  const text = JSON.stringify(captured);
  assert.doesNotMatch(text, /googleusercontent|sig=/);
  assert.equal(captured.turns[0].text, 'What is [provider-file] for?');
  assert.match(captured.turns[1].text, /\[the file\]\(\[provider-file\]\).*\[the page\]\(https:\/\/example\.org\/page\)/);
});

test('gemini capture: a link to a Google-hosted picture that the person typed stays in the prompt', async () => {
  const prompt = 'Why does ![logo](https://lh3.googleusercontent.com/a/logo) not show?';
  const { core } = makeConversation({ exchanges: [{ id: id(1), prompt, answer: 'It is private.' }] });
  assert.equal((await core.captureConversation({ mode: 'full' })).turns[0].text, prompt);
});

test('gemini capture: turns that show before their text are waited for, and never taken for empty ones', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const chat = makeConversation({ textless: true, clock: t.mock.timers });
  const { evaluate } = chat.page;
  const readings = [];
  chat.page.evaluate = async (js) => {
    const value = await evaluate(js);
    if (typeof value?.hasMessage === 'boolean') {
      readings.push(value.hasMessage);
      chat.state.textless = false;
    }
    return value;
  };
  assert.equal((await chat.core.captureConversation({ mode: 'full' })).complete, true);
  assert.deepEqual(readings.slice(0, 2), [false, true]);
});

test('gemini capture: permanently textless turns time out as unavailable', async () => {
  await assert.rejects(makeConversation({ textless: true }).core.captureConversation({ mode: 'full' }),
    (error) => error.code === 'conversation_capture_timeout' && error.data.reason === 'conversation_message_text_unavailable');
});

test('gemini capture: a sent file is listed apart from the prompt, with verified user filesState when selector is live-observed', async () => {
  const { core } = makeConversation({
    exchanges: [{
      id: id(1),
      prompt: 'Summarize this.',
      files: [{ attrs: { 'aria-label': 'View file agentify-live-probe-note.txt' }, text: 'TXT\nagentify…be-note.txt' }],
      answer: 'Done.'
    }]
  });
  const captured = await core.captureConversation({ mode: 'full' });
  assert.equal(captured.turns[0].text, 'Summarize this.');
  const [file] = captured.turns[0].attachments;
  assert.deepEqual([file.name, file.ownership, file.provenance, file.downloadStatus], ['agentify-live-probe-note.txt', 'user-attachment', 'dom', 'unverified']);
  assert.equal(captured.filesStateByTurn[captured.turns[0].turnId], 'observed');

  // When turn-attachment-item has only guess branches, user turns stay enumeration_unverified.
  const rawProfile = JSON.parse(await fs.readFile(new URL('../providers/gemini/profile.json', import.meta.url), 'utf8'));
  const guessProfile = {
    ...rawProfile,
    anchors: rawProfile.anchors.map((a) => (a.id === 'turn-attachment-item'
      ? { ...a, branches: a.branches.map((b) => ({ ...b, source: 'guess' })) }
      : a))
  };
  const { core: guessCore } = makeConversation({
    adapter: createGeminiAdapter({ profile: guessProfile }),
    exchanges: [{ id: id(1), prompt: 'Summarize this.', files: ['brief.pdf'], answer: 'Done.' }]
  });
  const guessCaptured = await guessCore.captureConversation({ mode: 'full' });
  assert.equal(guessCaptured.filesStateByTurn[guessCaptured.turns[0].turnId], 'enumeration_unverified');
});

test('gemini capture: text in the thinking panel is not answer text', async () => {
  for (const ui of ['react', 'angular']) {
    const chat = makeConversation({ ui, exchanges: [{ id: id(1), prompt: 'Why?', answer: 'Because.', thoughts: 'The person seems to want a reason.' }] });
    assert.equal((await chat.core.captureConversation({ mode: 'full' })).turns[1].text, 'Because.');
    const answer = await answerOf(chat, id(1));
    assert.deepEqual([answer.markdown, answer.text], ['Because.', 'Because.']);
  }
});

test('gemini capture: a running answer, a question without one, two versions of an answer and an unreadable turn each leave it incomplete', async () => {
  const [first, second] = EXCHANGES();
  for (const [name, exchanges, overrides, field] of [
    ['stop control', [first, second], { stop: true }, 'bottomBoundaryVerified'],
    ['streaming turn', [first, { ...second, status: 'streaming' }], {}, 'bottomBoundaryVerified'],
    ['no answer', [first, { ...second, unanswered: true }], {}, 'bottomBoundaryVerified'],
    ['two versions', [{ ...first, versions: 'Another version.' }, second], {}, 'branchVerified'],
    ['empty turn', [{ ...first, answer: '', chips: [] }, second], {}, 'continuityVerified']
  ]) {
    const captured = await makeConversation({ exchanges, ...overrides }).core.captureConversation({ mode: 'full' });
    assert.equal(captured.complete, false, name);
    assert.deepEqual(Object.keys(captured.completeness).filter((key) => captured.completeness[key] === false && key !== 'byteBudgetExceeded'), [field], name);
  }
});

test('gemini capture: past the byte budget the newest turns are kept and the window is not complete', async () => {
  const { core } = makeConversation();
  const captured = await core.captureConversation({ mode: 'full', maxCaptureBytes: 40 });
  assert.equal(captured.turns.at(-1).turnId, `provider:${id(3)}:assistant`);
  assert.ok(captured.turns.length < 6);
  assert.deepEqual([captured.completeness.byteBudgetExceeded, captured.completeness.topBoundaryVerified, captured.complete], [true, false, false]);
});

test('gemini capture: turns without a server exchange id are identified within the capture', async () => {
  const { core } = makeConversation({ ui: 'angular', exchanges: EXCHANGES().map(({ id: _id, ...exchange }) => exchange) });
  const captured = await core.captureConversation({ mode: 'full' });
  assert.ok(captured.turns.every((turn) => turn.identity.kind === 'snapshot-local' && turn.exchangeId === null));
  assert.equal(captured.complete, true);
});

test('gemini capture: an image still loading is asked for, and one that never loads is listed as partly known', async () => {
  const lazy = makeConversation({ exchanges: [{ id: id(1), prompt: 'Draw.', answer: '', images: [{ width: 2720, height: 1530, lazy: true }] }] });
  const loaded = await lazy.core.captureConversation({ mode: 'full' });
  assert.equal(loaded.turns[1].artifacts[0].width, 2720);
  assertPassive(lazy);

  const broken = makeConversation({ exchanges: [{ id: id(1), prompt: 'Draw.', answer: '', images: [{ width: 2720, height: 1530, lazy: true, broken: true }] }] });
  const partial = await broken.core.captureConversation({ mode: 'full' });
  assert.equal(partial.turns[1].artifacts[0].downloadStatus, 'unverified');
  assert.equal(partial.filesStateByTurn[partial.turns[1].turnId], 'partial_unavailable');
});

test('gemini capture: a page that is not a saved conversation, or that moves to another one, gives no transcript', async () => {
  await assert.rejects(makeConversation({ url: 'https://gemini.google.com/app' }).core.captureConversation(), /not_canonical/);
  await assert.rejects(makeConversation({ exchanges: [] }).core.captureConversation(), (error) => error.code === 'conversation_capture_timeout');
  const moving = makeConversation();
  const { evaluate } = moving.page;
  moving.page.evaluate = async (js) => {
    const value = await evaluate(js);
    if (js.includes('latestExchangeId')) moving.page.url = 'https://gemini.google.com/u/1/app/fedcba9876543210';
    return value;
  };
  await assert.rejects(moving.core.captureConversation({ mode: 'full' }), /conversation_navigation_changed/);
});

// --- the running query's answer ---

test('gemini capture: the running answer\'s citations become numbered sources, one card at a time', async (t) => {
  // A stale card changes on the next simulated read. Let those reads
  // advance the clock even when the host pauses between them.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  for (const ui of ['react', 'angular']) {
    for (const staleCard of [false, true]) {
      const chat = makeConversation({ ui, staleCard, clock: t.mock.timers });
      const answer = await answerOf(chat, id(1));
      assert.equal(answer.markdown, 'Control blood sugar. [1](https://www.nih.gov/a) [2](https://pmc.ncbi.nlm.nih.gov/b)');
      assert.deepEqual(answer.sources.map((source) => [source.index, source.url, source.title]), [
        [1, 'https://www.nih.gov/a', 'NIH Infection risk'], [2, 'https://pmc.ncbi.nlm.nih.gov/b', 'PubMed Central Review']
      ]);
      assert.equal(answer.meta.captureNotes.sourcesComplete, true);
      assert.deepEqual(answer.meta.toolUse.steps.map((step) => [step.tool, step.count]), [['cited_pages', 2]]);
      assert.equal(answer.meta.providerMessageId, `${id(1)}:assistant`);
      assert.deepEqual(chat.page.keys, ['Escape', 'Escape']);
    }
  }
});

test('gemini capture: one citation reading before the deadline is insufficient to credit a source', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const chat = makeConversation();
  const evaluate = chat.page.evaluate;
  chat.page.evaluate = async (script) => {
    const value = await evaluate(script);
    t.mock.timers.tick(value?.signature ? FAST.menuMs + 1 : FAST.pollMs);
    return value;
  };
  const answer = await answerOf(chat, id(1));
  assert.equal(chat.state.chipClicks.length, 2);
  assert.deepEqual(answer.sources, []);
  assert.equal(answer.meta.captureNotes.sourcesComplete, false);
});

test('gemini capture: citations stay closed unless they are asked for', async () => {
  const chat = makeConversation();
  const answer = await answerOf(chat, id(1), { expandCitations: false });
  assert.equal(answer.markdown, 'Control blood sugar.');
  assert.deepEqual(answer.sources, []);
  assertPassive(chat);
});

test('gemini capture: a card that will not close ends the reading instead of mislabeling the next chip', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const chat = makeConversation({ stickyCard: true, clock: t.mock.timers });
  const answer = await answerOf(chat, id(1));
  assert.deepEqual(chat.state.chipClicks, [`${id(1)}:0`]);
  assert.deepEqual([answer.meta.captureNotes.stopped, answer.meta.captureNotes.sourcesComplete], ['card_still_open', false]);
  assert.deepEqual(answer.sources.map((source) => source.url), ['https://www.nih.gov/a']);
});

test('gemini capture: a citation of an attached file is a source with a name and no address', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
  const chat = makeConversation({ clock: t.mock.timers, exchanges: [{ id: id(1), prompt: 'Read it.', answer: 'It says yes.', chips: [[{ text: 'agreement.pdf' }]] }] });
  const answer = await answerOf(chat, id(1));
  assert.deepEqual(answer.sources.map((source) => [source.url, source.file]), [[null, 'agreement.pdf']]);
  assert.equal(answer.markdown, 'It says yes. [1]');
});

test('gemini capture: tool use is the listed sites, unread behind a thinking panel, and none when the list is empty', async () => {
  const plain = { id: id(1), prompt: 'Why?', answer: 'Because.' };
  const toolUse = async (extra) => (await answerOf(makeConversation({ exchanges: [{ ...plain, ...extra }] }), id(1))).meta.toolUse;
  assert.deepEqual((await toolUse({ listed: [{ url: 'https://example.org/b', title: 'Example' }] })).steps.map((step) => [step.tool, step.pages[0].url]), [['sources_list', 'https://example.org/b']]);
  assert.deepEqual(await toolUse({ listed: [], thoughts: 'Hm.' }), { state: 'unread', reason: 'thinking_panel_not_read', steps: null });
  assert.deepEqual(await toolUse({ listed: [] }), { state: 'none', reason: null, steps: [] });
  assert.deepEqual(await toolUse({}), { state: 'unread', reason: 'sources_list_missing', steps: null });
});

test('gemini capture: an answer that is not on the page any more fails instead of giving another one', async () => {
  await assert.rejects(answerOf(makeConversation(), id(9)), (error) => error.code === 'answer_capture_failed' && error.data.reason === 'assistant_turn_missing');
});

// --- downloading a recorded file ---

async function recorded(ui = 'react') {
  const chat = makeConversation({ ui });
  const captured = await chat.core.captureConversation({ mode: 'full' });
  const turn = captured.turns.at(-1);
  const outDir = await fs.mkdtemp(path.join(root, 'out-'));
  return { ...chat, turn, descriptor: turn.artifacts[0], outDir, ctx: contextFor(chat.page, chat.core) };
}

const downloadOne = (chat, options = {}) => geminiAdapter.capabilities.conversationArtifacts.downloadOne(chat.ctx, {
  descriptor: chat.descriptor, turnId: chat.turn.turnId, identity: IDENTITY, outDir: chat.outDir, ...options
});

test('gemini download: an unchanged image is saved and traced to its turn', async () => {
  for (const ui of ['react', 'angular']) {
    const chat = await recorded(ui);
    const saved = await downloadOne(chat);
    assert.deepEqual(chat.state.saves, [`${id(3)}:0`]);
    assert.deepEqual([saved.width, saved.height, saved.mime, saved.artifactKey], [2720, 1530, 'image/jpeg', chat.descriptor.fileKey]);
    assert.deepEqual([saved.provenance.turnId, saved.provenance.profileScopeId, saved.provenance.conversationUrl], [chat.turn.turnId, 'profile-main:acct-1', CHAT_URL]);
    assert.deepEqual(chat.state.chipClicks, []);
  }
});

test('gemini download: a replaced image is refused before any download starts', async () => {
  const chat = await recorded();
  chat.state.exchanges[2].images[0] = { width: 1024, height: 1024 };
  await assert.rejects(downloadOne(chat), (error) => error.code === 'conversation_changed' && error.data.reason === 'asset_fingerprint_changed');
  assert.equal(chat.state.captures, undefined);

  // With the key alone there is no telling which image it was; it is refused all the same.
  const outcomes = await chat.core.downloadConversationArtifacts({ artifactKeys: [chat.descriptor.fileKey], outDir: chat.outDir });
  assert.deepEqual(outcomes, [{ status: 'conversation_changed', artifactKey: chat.descriptor.fileKey }]);
  assert.deepEqual(chat.state.saves, []);
});

test('gemini download: an image or a conversation that changes just before the click is refused, and the capture is closed', async () => {
  for (const change of [
    (chat) => { chat.state.exchanges[2].images[0] = { width: 1024, height: 1024 }; },
    (chat) => { chat.page.url = 'https://gemini.google.com/u/1/app/fedcba9876543210'; }
  ]) {
    const chat = await recorded();
    chat.state.onCaptureReady = () => change(chat);
    await assert.rejects(downloadOne(chat), /conversation_changed/);
    assert.deepEqual(chat.state.saves, []);
    assert.equal(chat.state.imageMenu, null);
    assert.equal(chat.state.cancelled, true);
  }
});

test('gemini download: another conversation, another account or a turn that is gone is refused', async () => {
  const chat = await recorded();
  await assert.rejects(downloadOne(chat, { identity: { ...IDENTITY, profileScopeId: 'profile-main:acct-0' } }), (error) => error.code === 'conversation_changed' && error.data.reason === 'conversation_identity_mismatch');
  chat.state.exchanges.pop();
  await assert.rejects(downloadOne(chat), (error) => error.code === 'conversation_changed' && error.data.reason === 'owning_turn_missing');
  chat.page.url = 'https://gemini.google.com/app';
  await assert.rejects(downloadOne(chat), (error) => error.code === 'conversation_changed' && error.data.reason === 'conversation_not_open');
  assert.deepEqual(chat.state.saves, []);
});

test('gemini download: each file of a batch has its own outcome, and a sent file is not offered for download', async () => {
  const chat = makeConversation({ exchanges: [{ id: id(1), prompt: 'Use it.', files: ['brief.pdf'], answer: '', images: [{ width: 2720, height: 1530 }] }] });
  const { turns } = await chat.core.captureConversation({ mode: 'full' });
  const [sent, image, unknown] = [turns[0].attachments[0].fileKey, turns[1].artifacts[0].fileKey, `ca2_${'0'.repeat(64)}`];
  const outDir = await fs.mkdtemp(path.join(root, 'out-'));
  const outcomes = await chat.core.downloadConversationArtifacts({ artifactKeys: [sent, image, unknown], outDir });
  assert.deepEqual(outcomes.map((outcome) => outcome.status), ['unsupported', 'downloaded', 'conversation_changed']);
  assert.equal(outcomes[1].filePath, path.join(outDir, 'Gemini_Generated_Image_x.jpeg'));
  assert.equal(outcomes[1].provenance.assetFingerprint, turns[1].artifacts[0].assetFingerprint);
});

test('gemini download: artifact capture and download succeed under a non-default profileScopeId', async () => {
  const workUrl = 'https://gemini.google.com/app/0123456789abcdef';
  const workScope = 'profile-work:acct-0';
  const chat = makeConversation({
    url: workUrl,
    exchanges: [{ id: id(1), prompt: 'Draw chart.', answer: '', images: [{ width: 2720, height: 1530 }] }]
  });
  const captured = await chat.core.captureConversation({ mode: 'full', profileScopeId: workScope });
  const imageFile = captured.turns[1].artifacts[0];
  assert.ok(imageFile?.fileKey?.startsWith('ca2_'));

  const outDir = await fs.mkdtemp(path.join(root, 'out-work-'));
  const outcomes = await chat.core.downloadConversationArtifacts({
    artifactKeys: [imageFile.fileKey],
    profileScopeId: workScope,
    outDir
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0].status, 'downloaded');
  assert.equal(outcomes[0].provenance.profileScopeId, workScope);
  assert.equal(outcomes[0].provenance.conversationUrl, workUrl);
  assert.equal(outcomes[0].provenance.assetFingerprint, imageFile.assetFingerprint);
});
