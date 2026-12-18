import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

import { pageScript } from '../page-script.mjs';
import { ProviderCore, waitFor } from '../provider-core.mjs';
import { makeTranscriptSnapshot } from '../library-blob-store.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';
import { parseNormalizedTranscriptV2 } from '../transcript-contract.mjs';
import { kimiAdapter } from '../providers/kimi/adapter.mjs';
import {
  createKimiCapture,
  describeFileCard,
  hashTurnText,
  kimiPageSelectors,
  stitchWindows,
  suffixPrefixOverlap
} from '../providers/kimi/capture.mjs';
import { kimiPickerSelectors } from '../providers/kimi/picker.mjs';
import { parseProviderProfile } from '../providers/profile-schema.mjs';
import { createDocument, el, FAST_TIMINGS } from './fixtures/provider-fake-dom.mjs';

const profile = JSON.parse(await fs.readFile(new URL('../providers/kimi/profile.json', import.meta.url), 'utf8'));
const parsedKimiProfile = parseProviderProfile(profile, { vendorId: 'kimi' });
const selectorsFor = (anchorId) => parsedKimiProfile.selectorsFor(anchorId);
const sel = (anchorId) => selectorsFor(anchorId)[0];

const CHAT = 'https://www.kimi.ai/chat/d5119f544a4282b90a070001';
const SIGNED = 'https://files.example/report.pdf?X-Amz-Signature=abcdef0123456789';
const user = (text, files = [], extra = {}) => ({ role: 'user', text, files, ...extra });
const answer = (text, extra = {}) => ({ role: 'assistant', text, ...extra });
const TURN_HEIGHT = 100;

// A conversation page. With `view`, the list scrolls; with `mounts`, only the
// turns around the viewport are in the page, as in a virtualized list.
function makeChat({ turns, url = CHAT, stop = false, view = null, mounts = null, at = Infinity, frozen = false, floor = 0 }) {
  const max = view === null ? 0 : Math.max(0, turns.length * TURN_HEIGHT - view);
  const state = { turns, url, stop, top: Math.min(at, max), tops: [], clicked: [], keys: [] };
  const control = (anchorId, name) => el('button', { matches: [sel(anchorId)], text: name, onClick: () => state.clicked.push(name) });
  const renderTurn = (turn) => (turn.role === 'user'
    ? el('div', {
      matches: [sel('user-turn')],
      children: [
        ...turn.files.map((file) => el('div', { matches: [sel('turn-attachment-item')], text: file })),
        ...(turn.image ? [el('img', { matches: ['img'] })] : []),
        el('div', { text: turn.text }),
        el('button', { text: 'Edit' })
      ]
    })
    : el('div', {
      matches: [sel('assistant-turn')],
      children: [
        el('div', {
          matches: [sel('tool-flow'), selectorsFor('answer-exclude').at(-1)],
          children: [control('tool-flow-toggle', 'tool summary'), control('tool-step-trigger', 'tool step'), el('div', { matches: [sel('answer-body')], text: 'Private reasoning' })]
        }),
        el('div', {
          matches: [sel('answer-body')],
          children: [
            ...(turn.code ? [el('div', { children: [el('header', { matches: [sel('answer-skip')], text: 'python Copy' }), el('pre', { text: turn.code })] })] : []),
            el('p', { text: turn.text })
          ]
        }),
        el('div', { matches: [sel('idle-signal')], children: [control('reference-toggle', 'reference')] })
      ]
    }));
  const render = () => {
    const first = mounts === null ? 0 : Math.max(0, Math.floor(state.top / TURN_HEIGHT) - mounts);
    const last = mounts === null ? turns.length : Math.ceil((state.top + view) / TURN_HEIGHT) + mounts;
    const list = el('div', {
      children: state.turns.slice(first, last).map(renderTurn),
      props: view === null ? {} : {
        overflowY: 'auto',
        scrollHeight: turns.length * TURN_HEIGHT,
        clientHeight: view,
        get scrollTop() { return state.top; },
        set scrollTop(value) {
          state.tops.push(value);
          if (!frozen) state.top = Math.min(max, Math.max(floor, value));
        }
      }
    });
    return [el('main', { children: [list] }), ...(state.stop ? [el('div', { matches: [sel('stop-button')] })] : [])];
  };
  const page = {
    async evaluate(js) {
      const document = createDocument({ url: state.url, body: render() });
      const value = vm.runInNewContext(js, {
        document,
        location: new URL(state.url),
        URL,
        window: { getComputedStyle: (node) => ({ visibility: node.hidden ? 'hidden' : 'visible', display: 'block', overflowY: node.overflowY }) }
      });
      return JSON.parse(JSON.stringify(value));
    },
    getUrl: async () => state.url,
    moveMouse: async () => {},
    mouseDown: async () => { state.clicked.push('pointer'); },
    mouseUp: async () => {},
    sendKey: async (key) => { state.keys.push(key); }
  };
  const core = new ProviderCore({ page, adapter: kimiAdapter, timings: { ...FAST_TIMINGS, controlMs: 20 } });
  return { state, page, core, capture: (options) => core.captureConversation(options) };
}

const exchanges = (count) => Array.from({ length: count }, (_, i) => [user(`question ${i}`), answer(`answer ${i}`)]).flat();
const texts = (captured) => captured.turns.map((turn) => turn.text);
const ALL_VERIFIED = {
  topBoundaryVerified: true, bottomBoundaryVerified: true, branchVerified: true, continuityVerified: true, byteBudgetExceeded: false, paginationMetadataValid: true
};

test('full capture keeps document order, moves file cards out of the prompt text, and is complete', async () => {
  const { capture, state } = makeChat({ turns: [
    user('Summarize both files', ['probe-brief PDF 622 Bytes', 'probe-notes DOCX 93.4 KB']),
    answer('Both name Paris.'),
    user('Thanks'),
    answer('Done.')
  ] });
  const captured = await capture({ mode: 'full' });
  assert.deepEqual(captured.turns.map(({ role, text, ordinal }) => [role, text, ordinal]), [
    ['user', 'Summarize both files', 0], ['assistant', 'Both name Paris.', 1], ['user', 'Thanks', 2], ['assistant', 'Done.', 3]
  ]);
  const [brief, notes] = captured.turns[0].attachments;
  assert.deepEqual(
    [brief.name, brief.bytes, brief.kind, brief.ownership, brief.provenance, brief.downloadStatus, brief.occurrenceWithinMessage],
    ['probe-brief.pdf', 622, 'file', 'user-attachment', 'dom', 'unverified', 0]
  );
  assert.match(brief.fileKey, /^ca2_[a-f0-9]{64}$/);
  assert.deepEqual([notes.name, notes.bytes, notes.occurrenceWithinMessage], ['probe-notes.docx', null, 1]);
  assert.deepEqual(captured.turns.map((turn) => turn.filesState), ['observed', 'verified_empty', 'verified_empty', 'verified_empty']);
  assert.deepEqual(captured.completeness, ALL_VERIFIED);
  assert.deepEqual([captured.complete, captured.reason, captured.hasEarlier, captured.hasLater], [true, null, false, false]);
  assert.deepEqual(state.clicked, []);
});

test('a complete capture is accepted as a library snapshot of the same conversation', async () => {
  const captured = await makeChat({ turns: [user('Read it', ['probe-brief PDF 622 Bytes']), answer('Read.')] }).capture({ mode: 'full' });
  assert.deepEqual(parseNormalizedTranscriptV2(captured.normalizedTranscript, { identity: captured.identity }), captured.normalizedTranscript);
  const { captureSource, completeness, filesStateByTurn, sources, toolUse } = captured;
  const bytes = captured.turns.reduce((sum, turn) => sum + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text), 0);
  const snapshot = makeTranscriptSnapshot({
    identity: captured.identity,
    normalizedTranscript: captured.normalizedTranscript,
    origin: {
      kind: 'live-capture',
      conversationUrl: captured.conversationUrl,
      captureEvidence: { topBoundary: true, bottomBoundary: true, orderedWindowStitching: true, scrollPasses: 0, windowCount: 1, messageCount: 2, providerIdCount: 0, byteCount: bytes }
    },
    observation: { captureSource, completeness, filesStateByTurn, sources, toolUse },
    capturedAt: captured.capturedAt
  });
  assert.equal(snapshot.contentHash, captured.normalizedTranscript.contentHash);
});

test('tail capture returns the last turns without scrolling up, and never as conversation positions', async () => {
  const { capture, state } = makeChat({ turns: exchanges(20), view: 300, mounts: 4 });
  const captured = await capture({ mode: 'tail', tailTurns: 3 });
  assert.deepEqual(texts(captured), ['answer 18', 'question 19', 'answer 19']);
  assert.deepEqual(captured.turns.map(({ ordinal, windowOrdinal }) => [ordinal, windowOrdinal]), [[null, 0], [null, 1], [null, 2]]);
  assert.deepEqual([captured.complete, captured.hasEarlier, captured.hasLater, captured.reason], [false, true, false, 'conversation_top_not_reached']);
  assert.equal(captured.normalizedTranscript, null);
  assert.ok(state.tops.length > 0 && state.tops.every((top) => top > 0), 'only scrolled toward the bottom');

  const cache = createTailCaptureCache();
  const stored = cache.set({ identity: captured.identity, turns: captured.turns, hasEarlier: captured.hasEarlier, filesStateByTurn: captured.filesStateByTurn, captureSource: captured.captureSource });
  assert.equal(stored.stored, true);
});

test('tail capture of a conversation that fits the window is complete', async () => {
  const captured = await makeChat({ turns: exchanges(2), view: 400 }).capture({ mode: 'tail' });
  assert.deepEqual([captured.complete, captured.turns.length, captured.turns.at(-1).ordinal], [true, 4, 3]);
  const cut = await makeChat({ turns: exchanges(2), view: 400 }).capture({ mode: 'tail', tailTurns: 2 });
  assert.deepEqual([cut.complete, cut.hasEarlier], [false, true]);
});

test('no capture opens a reference panel or a tool flow on any turn, even when asked to expand', async () => {
  for (const options of [{ mode: 'full' }, { mode: 'tail' }, { mode: 'full', expandHistoricalInteractive: true }]) {
    const { capture, state } = makeChat({ turns: exchanges(6), view: 300, mounts: 1 });
    const captured = await capture(options);
    assert.deepEqual([state.clicked, state.keys], [[], []]);
    assert.deepEqual(captured.sources, { state: 'partial', reason: 'historical_turn_not_expanded' });
    assert.deepEqual(captured.toolUse, { state: 'unread', reason: 'historical_turn_not_expanded' });
    assert.doesNotMatch(JSON.stringify(captured), /Private reasoning|tool summary/);
  }
});

test('signed links are replaced in turns, file names and page text', async () => {
  const { capture, core } = makeChat({ turns: [user(`Open ${SIGNED}`, [`${SIGNED} PDF 2 KB`]), answer(`From ${SIGNED}`)] });
  const captured = await capture({ mode: 'full' });
  assert.deepEqual(texts(captured), ['Open [provider-file]', 'From [provider-file]']);
  assert.equal(captured.turns[0].attachments[0].name, '[provider-file].pdf');
  const read = await core.readPageText({ maxChars: 1_000 });
  assert.equal(read.text.split('[provider-file]').length - 1, 3);
  assert.doesNotMatch(JSON.stringify({ captured, read }), /X-Amz-Signature/);
});

test('full capture walks a list that mounts only the turns near the viewport', async () => {
  const turns = exchanges(15);
  const { capture, state } = makeChat({ turns, view: 350, mounts: 1 });
  const captured = await capture({ mode: 'full' });
  assert.deepEqual(texts(captured), turns.map((turn) => turn.text));
  assert.deepEqual(captured.completeness, ALL_VERIFIED);
  assert.equal(state.top, turns.length * TURN_HEIGHT - 350);
});

test('full capture of a tall page that mounts every turn reads both ends and stops', async () => {
  const { capture, state } = makeChat({ turns: exchanges(15), view: 350 });
  const captured = await capture({ mode: 'full' });
  assert.deepEqual([captured.complete, captured.turns.length], [true, 30]);
  assert.ok(state.tops.every((top) => top === 0 || top === Number.MAX_SAFE_INTEGER), 'no step-by-step walk');
});

test('windows that can be joined in more than one way, or ends that cannot be reached, are partial', async () => {
  const repeated = Array.from({ length: 15 }, () => [user('ping'), answer('OK')]).flat();
  const ambiguous = await makeChat({ turns: repeated, view: 350, mounts: 1 }).capture({ mode: 'full' });
  assert.deepEqual([ambiguous.complete, ambiguous.completeness.continuityVerified, ambiguous.reason], [false, false, 'ambiguous_message_overlap']);

  const floored = await makeChat({ turns: exchanges(15), view: 350, mounts: 1, floor: 500 }).capture({ mode: 'full' });
  assert.deepEqual([floored.complete, floored.hasEarlier], [false, true]);

  const frozen = await makeChat({ turns: exchanges(15), view: 350, mounts: 1, at: 500, frozen: true }).capture({ mode: 'full' });
  assert.deepEqual([frozen.complete, frozen.hasEarlier, frozen.hasLater], [false, true, true]);
});

test('an answer still running, a turn with no text, a missing first user turn and a size limit each leave the capture partial', async () => {
  const partial = async (chat, options = {}) => {
    const captured = await makeChat(chat).capture({ mode: 'full', ...options });
    assert.equal(captured.complete, false);
    assert.equal(captured.normalizedTranscript, null);
    return captured;
  };
  assert.equal((await partial({ turns: exchanges(1), stop: true })).reason, 'conversation_generation_active');
  const unread = await partial({ turns: [user('q'), answer(''), user('q2'), answer('a2')] });
  assert.deepEqual([unread.reason, texts(unread)], ['conversation_message_text_unavailable', ['q', 'q2', 'a2']]);
  assert.equal((await partial({ turns: [answer('a'), ...exchanges(1)] })).reason, 'conversation_leading_turn_missing');
  const limited = await partial({ turns: exchanges(3) }, { maxCaptureBytes: 20 });
  assert.deepEqual([limited.reason, limited.completeness.byteBudgetExceeded, texts(limited)], ['max_capture_bytes', true, ['question 2', 'answer 2']]);
  // One turn longer than a transcript turn may be.
  const oversized = await partial({ turns: [user('q'), answer('x'.repeat(1_000_001)), ...exchanges(1)] });
  assert.deepEqual([oversized.reason, texts(oversized)], ['max_capture_bytes', ['question 0', 'answer 0']]);
  const empty = await partial({ turns: [] });
  assert.deepEqual([empty.reason, empty.turns], ['conversation_messages_not_found', []]);
});

test('a page that is not a conversation, or that changes to another, is not captured', async () => {
  await assert.rejects(makeChat({ turns: exchanges(1), url: 'https://www.kimi.ai/' }).capture(), { code: 'invalid_provider_url' });
  const moving = makeChat({ turns: exchanges(1) });
  const evaluate = moving.page.evaluate;
  let reads = 0;
  moving.page.evaluate = async (js) => {
    if ((reads += 1) === 2) moving.state.url = 'https://www.kimi.com/chat/d5119f544a4282b90a070001';
    return await evaluate(js);
  };
  await assert.rejects(moving.capture(), { code: 'conversation_navigation_changed' });
});

test('the same conversation id on kimi.ai and kimi.com gives separate identities and file keys', async () => {
  const turns = [user('Read it', ['probe-brief PDF 622 Bytes']), answer('Read.')];
  const ai = await makeChat({ turns }).capture();
  const com = await makeChat({ turns, url: CHAT.replace('kimi.ai', 'kimi.com') }).capture();
  assert.deepEqual([ai.identity.profileScopeId, com.identity.profileScopeId], ['profile-main:kimi-ai', 'profile-main:kimi-com']);
  assert.equal(ai.identity.providerConversationId, com.identity.providerConversationId);
  assert.notEqual(ai.turns[0].attachments[0].fileKey, com.turns[0].attachments[0].fileKey);
});

test('files that cannot be listed are never reported as absent', async () => {
  const captured = await makeChat({ turns: [user('photo', [], { image: true }), answer('a'), user('blank card', ['']), answer('b'), user('', ['only-file PDF 2 KB']), answer('c')] }).capture();
  const prompts = captured.turns.filter((turn) => turn.role === 'user');
  assert.deepEqual(prompts.map((turn) => turn.filesState), ['enumeration_unverified', 'partial_unavailable', 'observed']);
  // A user turn of files alone shows only their names.
  assert.deepEqual(prompts.map((turn) => turn.text), ['photo', 'blank card', 'only-file.pdf']);
});

test('code-block chrome and turn buttons stay out of captured text', async () => {
  const captured = await makeChat({ turns: [user('show code'), answer('That prints 1.', { code: 'print(1)' })] }).capture();
  assert.deepEqual(texts(captured), ['show code', 'print(1)\nThat prints 1.']);
});

test('a file card gives a name with its extension, and a size only when the page shows it exactly', () => {
  assert.deepEqual(describeFileCard('probe-brief PDF 622 Bytes'), { name: 'probe-brief.pdf', bytes: 622, kind: 'file' });
  assert.deepEqual(describeFileCard('doc_01_passport\nPDF 152.7 KB'), { name: 'doc_01_passport.pdf', bytes: null, kind: 'file' });
  assert.deepEqual(describeFileCard('scan.png PNG 2 MB'), { name: 'scan.png', bytes: null, kind: 'image' });
  assert.deepEqual(describeFileCard('notes without a type'), { name: 'notes without a type', bytes: null, kind: 'file' });
  assert.equal(describeFileCard('  '), null);
});

// The answer a run has just finished, whose panel and steps may be opened.
function finishedAnswer({ flow = [], panelOpens = true } = {}) {
  const state = { flowOpen: false, expanded: new Set(), panelOpen: false };
  const steps = flow.map((step, i) => ({ ...step, i }));
  const rects = new Map();
  const at = (name, rect, act) => { rects.set(name, { rect, act }); return rect; };
  const render = () => [
    el('div', { matches: [sel('assistant-turn')], children: [
      el('div', { matches: [sel('tool-flow'), selectorsFor('answer-exclude').at(-1)], children: [
        el('button', { matches: [sel('tool-flow-toggle')], attrs: { 'aria-expanded': String(state.flowOpen) }, rect: at('toggle', { x: 0, y: 0, w: 10, h: 10 }, () => { state.flowOpen = true; }) }),
        ...steps.map((step) => el('div', { matches: [sel('tool-step')], attrs: { class: `toolcall-container toolcall-${step.tool}` }, children: [
          el('div', {
            matches: [sel('tool-step-trigger')],
            attrs: { 'aria-controls': `d${step.i}`, 'aria-expanded': String(state.expanded.has(step.i)) },
            rect: at(`step${step.i}`, { x: 0, y: 20 * (step.i + 1), w: 10, h: 10 }, () => { if (!step.stuck) state.expanded.add(step.i); }),
            children: [el('span', { matches: [sel('tool-step-title')], text: step.title })]
          }),
          el('div', { attrs: { id: `d${step.i}` }, children: state.expanded.has(step.i) ? (step.pages || []).map((url) => el('a', { matches: [sel('tool-step-link')], attrs: { href: url }, text: url })) : [] })
        ] }))
      ] }),
      el('div', { matches: [sel('answer-body')], text: 'Answer' }),
      el('div', { matches: [sel('reference-toggle')], rect: at('reference', { x: 0, y: 500, w: 10, h: 10 }, () => { if (panelOpens) state.panelOpen = true; }) })
    ] }),
    ...(state.panelOpen ? [el('div', { matches: [sel('source-panel')] })] : [])
  ];
  const ctx = {
    timings: FAST_TIMINGS,
    throwIfStopRequested: () => {},
    sleep: async () => {},
    evalScript: async (fn, args) => {
      const document = createDocument({ url: CHAT, body: render() });
      return JSON.parse(JSON.stringify(vm.runInNewContext(pageScript(fn, args), {
        document, location: new URL(CHAT), URL, window: { getComputedStyle: () => ({ visibility: 'visible', display: 'block' }) }
      })));
    },
    clickRect: async (rect) => [...rects.values()].find((entry) => entry.rect.y === rect.y).act()
  };
  ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);
  return { read: () => createKimiCapture({ profile: parsedKimiProfile }).captureAnswer(ctx) };
}

test('the finished answer opens its tool steps; one that cannot be read is unread, not absent', async () => {
  const shown = finishedAnswer({ flow: [{ tool: 'ipython', title: 'Ran Python code' }, { tool: 'web_search', title: 'Found 1 web pages', pages: ['https://a.example/'] }] });
  const { meta } = await shown.read();
  assert.equal(meta.toolUse.state, 'shown');
  assert.deepEqual(meta.toolUse.steps.map(({ tool, kind, count, pages }) => [tool, kind, count, pages.length]), [['ipython', null, null, 0], ['web_search', 'search', 1, 1]]);
  assert.deepEqual(meta.captureNotes, { references: 'open', sourcesComplete: true });

  const reasonFor = async (flow) => (await finishedAnswer({ flow }).read()).meta.toolUse.reason;
  assert.equal(await reasonFor([{ tool: 'web_search', title: 'Found 2 web pages', stuck: true }]), 'tool_steps_not_expanded:1');
  assert.equal(await reasonFor([{ tool: 'web_search', title: 'Found 7 web pages' }]), 'search_pages_unread:1');
  assert.equal(await reasonFor([]), 'tool_steps_missing');
});

test('a reference panel that does not open keeps the answer and says its sources are incomplete', async () => {
  const { markdown, meta } = await finishedAnswer({ panelOpens: false }).read();
  assert.equal(markdown, 'Answer');
  assert.deepEqual(meta.captureNotes, { references: 'did_not_open', sourcesComplete: false });
});

test('readTurns strips nested excluded elements in a single pass without per-ancestor querySelector scans', async () => {
  let innerQuerySelectorCalls = 0;
  const wrapSpy = (node) => {
    const orig = node.querySelector;
    node.querySelector = (selector) => {
      innerQuerySelectorCalls += 1;
      return orig.call(node, selector);
    };
    for (const child of node.childNodes || []) {
      if (child.nodeType === 1) wrapSpy(child);
    }
    return node;
  };
  const commentNode = { nodeType: 8, textContent: 'ignored comment', parentElement: null };
  const bodyNode = wrapSpy(el('div', {
    matches: [sel('answer-body')],
    children: [
      el('div', { children: [el('p', { text: 'Clean lead paragraph.' }), el('span', { text: ' Kept inline.' })] }),
      commentNode,
      el('div', {
        children: [
          el('div', { matches: [sel('answer-skip')], text: 'python Copy' }),
          el('pre', { text: 'x = 1' }),
          el('button', { text: 'Run' })
        ]
      }),
      el('p', { text: 'Final line.' })
    ]
  }));
  const userContent = wrapSpy(el('div', {
    children: [
      el('div', { matches: [sel('turn-attachment-item')], text: 'spec PDF 10 KB' }),
      el('div', { children: [el('span', { text: 'Prompt body' }), el('button', { text: 'Edit' })] })
    ]
  }));
  const doc = createDocument({
    url: CHAT,
    body: [
      el('div', { matches: [sel('user-turn')], children: [userContent] }),
      el('div', { matches: [sel('assistant-turn')], children: [bodyNode] })
    ]
  });
  const ctx = {
    timings: FAST_TIMINGS,
    throwIfStopRequested: () => {},
    sleep: async () => {},
    evalScript: async (fn, args) => JSON.parse(JSON.stringify(vm.runInNewContext(pageScript(fn, args), {
      document: doc,
      location: new URL(CHAT),
      URL,
      window: { getComputedStyle: () => ({ visibility: 'visible', display: 'block', overflowY: 'visible' }) }
    })))
  };
  ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);
  const read = await createKimiCapture({ profile: parsedKimiProfile }).readTurns(ctx);
  assert.equal(innerQuerySelectorCalls, 0);
  assert.deepEqual(read.turns.map((turn) => [turn.role, turn.text]), [
    ['user', 'Prompt body'],
    ['assistant', 'Clean lead paragraph. Kept inline.\nx = 1\nFinal line.']
  ]);
});

test('stitchWindows joins overlapping windows in linear time and flags ambiguous or disjoint joins', () => {
  const turn = (role, text, cards = []) => ({ role, text, cards });
  const a = [turn('user', 'q1'), turn('assistant', 'a1'), turn('user', 'q2'), turn('assistant', 'a2')];
  const b = [turn('user', 'q2'), turn('assistant', 'a2'), turn('user', 'q3'), turn('assistant', 'a3')];
  const unique = stitchWindows(a, b);
  assert.equal(unique.continuous, true);
  assert.deepEqual(unique.turns.map((t) => t.text), ['q1', 'a1', 'q2', 'a2', 'q3', 'a3']);

  const repeated = [turn('user', 'ping'), turn('assistant', 'ok'), turn('user', 'ping'), turn('assistant', 'ok')];
  const ambiguous = stitchWindows(repeated, repeated);
  assert.equal(ambiguous.continuous, false);
  assert.equal(ambiguous.turns.length, 4);

  const disjoint = stitchWindows([turn('user', 'q1')], [turn('user', 'q2')]);
  assert.equal(disjoint.continuous, false);
  assert.deepEqual(disjoint.turns.map((t) => t.text), ['q1', 'q2']);

  assert.deepEqual(stitchWindows([], [turn('user', 'q1')]), { turns: [turn('user', 'q1')], continuous: false });
  assert.deepEqual(suffixPrefixOverlap(['a', 'b', 'a'], ['a', 'b', 'a']), { longest: 3, unique: false });
  assert.deepEqual(suffixPrefixOverlap(['x', 'a', 'b'], ['a', 'b', 'c']), { longest: 2, unique: true });

  // Large overlapping windows stitch accurately without quadratic work.
  const all = Array.from({ length: 600 }, (_, i) => turn(i % 2 === 0 ? 'user' : 'assistant', `turn-${i}`));
  const firstHalf = all.slice(0, 400);
  const secondHalf = all.slice(200, 600);
  const large = stitchWindows(firstHalf, secondHalf);
  assert.equal(large.continuous, true);
  assert.equal(large.turns.length, 600);
  assert.equal(large.turns[0].text, 'turn-0');
  assert.equal(large.turns[599].text, 'turn-599');
});

test('kimiPageSelectors and kimiPickerSelectors stay disjoint so merging never strips stop-button from sendDisabled, and hashTurnText bounds large inputs', () => {
  const parsedProfile = parseProviderProfile(profile, { vendorId: 'kimi' });
  const pageSel = kimiPageSelectors(parsedProfile);
  const pickerSel = kimiPickerSelectors(parsedProfile);

  assert.equal(Object.hasOwn(pickerSel, 'sendDisabled'), false);
  const merged = { ...pageSel, ...pickerSel };
  assert.deepEqual(merged.sendDisabled, [
    ...parsedProfile.selectorsFor('send-disabled'),
    ...parsedProfile.selectorsFor('stop-button')
  ]);
  assert.deepEqual(kimiAdapter.selectors.sendDisabled, merged.sendDisabled);

  // Oversized turn strings (> 32,768 chars) still hash deterministically without poisoning the LRU cache.
  const hugeText = 'k'.repeat(40_000);
  const hugeDigestA = hashTurnText(hugeText);
  const hugeDigestB = hashTurnText(hugeText);
  assert.equal(hugeDigestA.length, 64);
  assert.equal(hugeDigestA, hugeDigestB);

  // Large volume of mid-sized strings stays bounded under total char cap while preserving exact digests.
  const midA = `entry-0-${'x'.repeat(20_000)}`;
  const midDigestA = hashTurnText(midA);
  for (let i = 1; i <= 260; i += 1) {
    assert.equal(hashTurnText(`entry-${i}-${'x'.repeat(20_000)}`).length, 64);
  }
  assert.equal(hashTurnText(midA), midDigestA);
});
