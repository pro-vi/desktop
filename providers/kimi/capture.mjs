import crypto from 'node:crypto';

import { identityFromOwnedLocation } from '../../conversation-identity.mjs';
import { captureAnswer as captureAnswerScript, readPageText as readPageTextScript } from '../../page-script.mjs';
import { redactStrings, sanitizeBrowserText } from '../../privacy-projection.mjs';
import { normalizeToolUse } from '../../provider-core.mjs';
import { selectorsFromProfile } from '../profile-schema.mjs';
import { TRANSCRIPT_TURN_MAX_TEXT_CHARS, deriveWindowComplete, normalizeLiveCaptureV2 } from '../../transcript-contract.mjs';
import { locationFromConversationUrl } from './location.mjs';

const DEFAULT_TAIL_TURNS = 10;
const DEFAULT_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CAPTURE_MS = 120_000;
const PROVIDER_FILE = '[provider-file]';
const NOT_EXPANDED = 'historical_turn_not_expanded';
const IMAGE_TYPE = /^(?:png|jpe?g|webp|gif|bmp|heic)$/;
const HASH_CACHE_MAX = 512;
const HASH_CACHE_MAX_ENTRY_CHARS = 32_768;
const HASH_CACHE_MAX_TOTAL_CHARS = 4_000_000;
const turnTextHashCache = new Map();
let turnTextHashCacheChars = 0;

const KIMI_CAPTURE_ANCHORS = Object.freeze([
  'composer', 'send-button', 'send-disabled', 'stop-button', 'file-input',
  'attachment-area', 'attachment-item', 'attachment-pending', 'attachment-error', 'attachment-remove',
  'turn-attachment-item', 'turn-unread-media', 'user-turn', 'assistant-turn', 'answer-body',
  'answer-exclude', 'answer-skip', 'answer-error', 'code-language', 'citation',
  'source-item', 'source-panel', 'reference-toggle', 'signed-out-marker', 'idle-signal',
  'blocking-notice', 'tool-flow', 'tool-flow-toggle', 'tool-step', 'tool-step-thinking',
  'tool-step-trigger', 'tool-step-title', 'tool-step-link', 'tool-step-link-title', 'tool-step-link-site'
]);

export function kimiError(code, data = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = { vendorId: 'kimi', ...data };
  return error;
}

export function waitUntil(ctx, read, accept, timeoutMs) {
  return ctx.waitFor(read, accept, { timeoutMs });
}

// The conversation a page address names, or null when it names none.
export function conversationAt(url) {
  try {
    return locationFromConversationUrl(url);
  } catch {
    return null;
  }
}

const collapse = (text) => String(text || '').normalize('NFC').replace(/\s+/g, ' ').trim();

export function hashTurnText(text) {
  const raw = String(text || '');
  const cached = turnTextHashCache.get(raw);
  if (cached !== undefined) {
    turnTextHashCache.delete(raw);
    turnTextHashCache.set(raw, cached);
    return cached;
  }
  const digest = crypto.createHash('sha256').update(collapse(raw)).digest('hex');
  if (raw.length <= HASH_CACHE_MAX_ENTRY_CHARS) {
    while (
      turnTextHashCache.size >= HASH_CACHE_MAX ||
      (turnTextHashCache.size > 0 && turnTextHashCacheChars + raw.length > HASH_CACHE_MAX_TOTAL_CHARS)
    ) {
      const oldestKey = turnTextHashCache.keys().next().value;
      turnTextHashCache.delete(oldestKey);
      turnTextHashCacheChars = Math.max(0, turnTextHashCacheChars - oldestKey.length);
    }
    turnTextHashCache.set(raw, digest);
    turnTextHashCacheChars += raw.length;
  }
  return digest;
}

// Computes the longest suffix of `left` equal to a prefix of `right` in linear
// time, and reports whether that overlap is the sole positive overlap.
export function suffixPrefixOverlap(left, right) {
  const maxOverlap = Math.min(left.length, right.length);
  if (maxOverlap <= 0) return { longest: 0, unique: false };
  const pi = new Int32Array(maxOverlap);
  let k = 0;
  for (let i = 1; i < maxOverlap; i += 1) {
    while (k > 0 && right[k] !== right[i]) k = pi[k - 1];
    if (right[k] === right[i]) k += 1;
    pi[i] = k;
  }
  k = 0;
  const start = left.length - maxOverlap;
  for (let i = start; i < left.length; i += 1) {
    const value = left[i];
    while (k > 0 && right[k] !== value) k = pi[k - 1];
    if (right[k] === value) k += 1;
    if (k === maxOverlap && i + 1 < left.length) k = pi[k - 1];
  }
  return { longest: k, unique: k > 0 && pi[k - 1] === 0 };
}

// Finds start indices where `needle[needleStart .. needleStart + needleLen - 1]`
// occurs in `haystack` in linear time without allocating slices.
export function findSequencePlaces(haystack, needle, {
  needleStart = 0,
  needleLen = needle.length - needleStart,
  maxMatches = Infinity
} = {}) {
  const places = [];
  if (needleLen <= 0) {
    for (let i = 0; i <= haystack.length && places.length < maxMatches; i += 1) places.push(i);
    return places;
  }
  if (needleLen > haystack.length) return places;
  const pi = new Int32Array(needleLen);
  let k = 0;
  for (let i = 1; i < needleLen; i += 1) {
    while (k > 0 && needle[needleStart + k] !== needle[needleStart + i]) k = pi[k - 1];
    if (needle[needleStart + k] === needle[needleStart + i]) k += 1;
    pi[i] = k;
  }
  k = 0;
  for (let i = 0; i < haystack.length; i += 1) {
    const value = haystack[i];
    while (k > 0 && needle[needleStart + k] !== value) k = pi[k - 1];
    if (needle[needleStart + k] === value) k += 1;
    if (k === needleLen) {
      places.push(i - needleLen + 1);
      if (places.length >= maxMatches) return places;
      k = pi[k - 1];
    }
  }
  return places;
}

export function kimiPageSelectors(profile) {
  return selectorsFromProfile(
    profile,
    {
      // While an answer is being written the Send container is the stop control,
      // so a click meant to send would end that answer instead.
      sendDisabled: [...profile.selectorsFor('send-disabled'), ...profile.selectorsFor('stop-button')]
    },
    { anchorIds: KIMI_CAPTURE_ANCHORS }
  );
}

// --- Functions below that take (a, h) run inside the page. ---

// Every mounted turn in document order. File cards and buttons stay out of a
// turn's text. Nothing is clicked. With a.scrollTo the list is scrolled after
// its turns are read, so a caller reads again to see what that mounted.
function readKimiTurns(a, h) {
  const roles = new Map();
  for (const node of h.all(a.userTurn)) roles.set(node, 'user');
  for (const node of h.all(a.assistantTurn)) roles.set(node, 'assistant');
  const nodes = [];
  const visit = (node) => {
    if (roles.has(node)) nodes.push(node);
    else for (const child of Array.from(node?.children || [])) visit(child);
  };
  visit(document.body);

  const textWithout = (root, excluded) => {
    // Single bottom-up pass without per-ancestor querySelector scans: returns
    // null for subtrees containing no excluded element so h.textOf() runs once
    // at the highest clean ancestor.
    const walk = (node) => {
      if (node.nodeType !== 1) return null;
      if (h.matchesAny(node, excluded)) return '';
      const children = Array.from(node.childNodes || []);
      let dirty = false;
      let results = null;
      for (let i = 0; i < children.length; i += 1) {
        const res = walk(children[i]);
        if (res !== null) {
          if (!dirty) {
            dirty = true;
            results = new Array(children.length).fill(null);
          }
          results[i] = res;
        }
      }
      if (!dirty) return null;
      const parts = [];
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        const text = results[i] !== null
          ? results[i]
          : (child.nodeType === 3 ? String(child.textContent || '') : child.nodeType === 1 ? h.textOf(child) : '');
        if (text.trim()) parts.push(text);
      }
      return parts.join('\n');
    };
    const filtered = walk(root);
    if (filtered !== null) return filtered;
    if (root.nodeType === 3) return String(root.textContent || '');
    return root.nodeType === 1 ? h.textOf(root) : '';
  };
  const cardsIn = (turn) => {
    const cards = h.all(a.turnAttachmentItem, turn);
    return cards.filter((card) => !cards.some((other) => other !== card && other.contains(card)));
  };
  // Media or a file-like element the reader has no rule for: the turn may hold
  // a file that is not listed, so its file list cannot be called empty.
  const holdsUnreadMedia = (turn) => a.turnUnreadMedia
    .some((selector) => Array.from(turn.querySelectorAll(selector)).some((node) => !h.insideAny(node, a.turnAttachmentItem, turn)));

  const turns = nodes.map((node) => {
    if (roles.get(node) === 'user') {
      return {
        role: 'user',
        text: textWithout(node, [...a.turnAttachmentItem, 'button']).trim(),
        cards: cardsIn(node).map((card) => h.textOf(card).replace(/\s+/g, ' ').trim() || String(card.getAttribute('title') || '').trim()),
        unreadMedia: holdsUnreadMedia(node)
      };
    }
    const bodies = h.all(a.answerBody, node).filter((body) => !h.insideAny(body, a.answerExclude, node));
    return {
      role: 'assistant',
      text: bodies.map((body) => textWithout(body, [...a.answerSkip, 'button'])).join('\n\n').trim(),
      cards: [],
      unreadMedia: holdsUnreadMedia(node) || cardsIn(node).length > 0,
      idle: !!h.first(a.idle, node),
      error: !!h.first(a.answerError, node)
    };
  });

  let scroller = null;
  for (let node = nodes[0]?.parentElement; node && !scroller; node = node.parentElement) {
    const overflow = String(window.getComputedStyle(node).overflowY || '');
    if (/auto|scroll|overlay/.test(overflow) && node.scrollHeight > node.clientHeight + 1) scroller = node;
  }
  scroller = scroller || document.scrollingElement || null;
  if (scroller && typeof a.scrollTo === 'number') scroller.scrollTop = a.scrollTo;
  const notice = h.first(a.notice);
  return {
    url: String(location.href || ''),
    turns,
    stopVisible: !!h.first(a.stop),
    notice: notice ? h.textOf(notice).replace(/\s+/g, ' ').trim().slice(0, 300) : null,
    scroll: scroller
      ? { top: scroller.scrollTop, max: Math.max(0, scroller.scrollHeight - scroller.clientHeight), view: scroller.clientHeight }
      : { top: 0, max: 0, view: 0 }
  };
}

// The last answer's tool-call flow, as read on www.kimi.ai on 2026-11-18: a
// collapsed list of steps, each a thinking step or a tool step (class
// toolcall-<tool>, e.g. toolcall-web_search) whose trigger reveals the pages
// the tool found. Thinking steps are never read: their text is reasoning.
function readKimiToolFlow(a, h) {
  const turns = h.all(a.assistantTurn);
  const turn = turns[turns.length - 1];
  if (!turn) return { found: false };
  const flow = h.all(a.toolFlow, turn)[0];
  // Excluded nodes (Kimi's tool rollup) without a flow mean tool steps in a
  // structure this reader does not know.
  if (!flow) return { found: true, flow: false, excluded: h.all(a.answerExclude, turn).length > 0 };
  const toggle = h.all(a.toolFlowToggle, flow)[0] || null;
  const textIn = (selectors, root) => {
    const found = h.all(selectors, root)[0];
    return found ? h.textOf(found).replace(/\s+/g, ' ').trim() : '';
  };
  const containers = h.all(a.toolStep, flow);
  const steps = containers
    .filter((node) => !h.matchesAny(node, a.toolStepThinking))
    .map((node) => {
      const trigger = h.all(a.toolStepTrigger, node)[0] || null;
      const detailId = trigger?.getAttribute('aria-controls');
      const detail = detailId ? document.getElementById(detailId) : null;
      const toolClass = String(node.getAttribute('class') || '').split(/\s+/)
        .find((name) => /^toolcall-[a-z_]+$/.test(name) && !/^toolcall-(container|trigger|title|content)$/.test(name));
      return {
        tool: toolClass ? toolClass.slice('toolcall-'.length) : null,
        title: textIn(a.toolStepTitle, node),
        expandable: !!trigger,
        expanded: trigger ? trigger.getAttribute('aria-expanded') === 'true' : false,
        pages: detail ? h.all(a.toolStepLink, detail).map((link) => ({
          url: link.getAttribute('href'),
          title: textIn(a.toolStepLinkTitle, link) || h.textOf(link).replace(/\s+/g, ' ').trim(),
          site: textIn(a.toolStepLinkSite, link)
        })) : []
      };
    });
  return {
    found: true,
    flow: true,
    containers: containers.length,
    toggleExpanded: toggle ? toggle.getAttribute('aria-expanded') === 'true' : true,
    steps
  };
}

// Scrolls a tool-flow control of the last answer into view and returns where
// to click it: a.target is "toggle" for the flow summary, or a step's index.
function placeKimiToolControl(a, h) {
  const turns = h.all(a.assistantTurn);
  const flow = turns.length ? h.all(a.toolFlow, turns[turns.length - 1])[0] : null;
  if (!flow) return { found: false };
  const step = a.target === 'toggle' ? null : h.all(a.toolStep, flow).filter((item) => !h.matchesAny(item, a.toolStepThinking))[a.target];
  const node = a.target === 'toggle' ? h.all(a.toolFlowToggle, flow)[0] : step ? h.all(a.toolStepTrigger, step)[0] : null;
  if (!node) return { found: false };
  node.scrollIntoView?.({ block: 'center' });
  return { found: true, rect: h.rectOf(node) };
}

function placeKimiReferenceToggle(a, h) {
  const turns = h.all(a.assistantTurn);
  const toggle = turns.length ? h.first(a.referenceToggle, turns[turns.length - 1]) : null;
  const panelOpen = !!h.first(a.sourcePanel);
  if (!toggle) return { found: false, panelOpen };
  toggle.scrollIntoView?.({ block: 'center' });
  return { found: true, panelOpen, rect: h.rectOf(toggle) };
}

// Only chips inside the composer's attachment area are read or deleted: a file
// list elsewhere may use the same classes.
function placeKimiDraftChip(a, h) {
  const nodes = h.all(a.attachmentArea).flatMap((area) => h.all(a.attachmentItem, area)).filter(h.visible);
  const chips = nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  if (!chips.length) return { count: 0, names: [] };
  chips[0].scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  const remove = h.all(a.attachmentRemove, chips[0])[0];
  return {
    count: chips.length,
    names: chips.map((chip) => h.textOf(chip).replace(/\s+/g, ' ').trim().slice(0, 200)),
    rect: h.rectOf(chips[0]),
    remove: remove ? h.rectOf(remove) : null
  };
}

// --- Projection of page readings into transcript content ---

// A composer chip read "<name> <TYPE> <size>" on 2026-11-18 ("probe-brief PDF
// 622 Bytes"), with the extension shown only as the type. A sent turn's file
// card is read the same way, though none has been seen live. A size in bytes is
// exact; one in KB or MB is rounded, so it is not recorded.
export function describeFileCard(cardText) {
  const shown = sanitizeBrowserText(collapse(cardText)).slice(0, 1_000);
  if (!shown) return null;
  const parts = /^(.+?)\s+([a-z0-9]{2,5})\s+([\d.,]+)\s*(bytes?|[kmg]b)$/i.exec(shown);
  if (!parts) return { name: shown, bytes: null, kind: 'file' };
  const [, stem, type, size, unit] = parts;
  const extension = type.toLowerCase();
  return {
    name: stem.toLowerCase().endsWith(`.${extension}`) ? stem : `${stem}.${extension}`,
    bytes: /^bytes?$/i.test(unit) && /^\d+$/.test(size) ? Number(size) : null,
    kind: IMAGE_TYPE.test(extension) ? 'image' : 'file'
  };
}

function filesStateOf(files, unreadMedia) {
  if (files.some((file) => !file)) return 'partial_unavailable';
  if (unreadMedia) return 'enumeration_unverified';
  return files.length ? 'observed' : 'verified_empty';
}

function projectTurn(turn) {
  const files = turn.cards.map(describeFileCard);
  const named = files.filter(Boolean);
  return {
    filesState: filesStateOf(files, turn.unreadMedia),
    raw: {
      role: turn.role,
      providerMessageId: null,
      // A user turn of files alone shows only their names.
      text: sanitizeBrowserText(turn.text) || named.map((file) => file.name).join('\n'),
      attachments: named.map((file, index) => ({
        ...file,
        occurrenceWithinMessage: index,
        provenance: 'dom',
        downloadStatus: 'unverified'
      }))
    }
  };
}

function projectSource(source) {
  const url = source.url ? sanitizeBrowserText(source.url) : null;
  const title = sanitizeBrowserText(source.title);
  const file = source.file ? sanitizeBrowserText(source.file) : null;
  return url === source.url
    ? { ...source, title, file }
    : { ...source, url: null, title, file: title || PROVIDER_FILE };
}

const turnKey = (turn) => `${turn.role}:${turn.textHash || hashTurnText(turn.text)}:${(turn.cards || []).join('|')}`;
const windowKey = (read) => JSON.stringify([read.turns.map(turnKey), read.scroll.top, read.scroll.max]);
const atBottom = (read) => read.scroll.max - read.scroll.top <= 1;

// Joins the next window of a list read top to bottom. Windows are less than a
// screen apart, so they share at least one turn; when the shared run can be
// placed in more than one way the join is ambiguous.
export function stitchWindows(merged, next) {
  const windowLen = Math.min(merged.length, next.length);
  const left = new Array(windowLen);
  const offset = merged.length - windowLen;
  for (let i = 0; i < windowLen; i += 1) left[i] = turnKey(merged[offset + i]);
  const right = next.map(turnKey);
  const { longest, unique } = suffixPrefixOverlap(left, right);
  return { turns: [...merged, ...next.slice(longest)], continuous: unique };
}

function incompleteReason({ readable, projected, startsWithUserTurn, pageRead, completeness, timedOut }) {
  if (!readable.length) return 'conversation_messages_not_found';
  if (pageRead.read.stopVisible) return 'conversation_generation_active';
  if (completeness.byteBudgetExceeded) return 'max_capture_bytes';
  if (timedOut) return 'conversation_capture_timeout';
  if (pageRead.stalled) return 'conversation_scroll_stalled';
  if (readable.length < projected.length) return 'conversation_message_text_unavailable';
  if (!pageRead.continuous) return 'ambiguous_message_overlap';
  if (pageRead.top && !startsWithUserTurn) return 'conversation_leading_turn_missing';
  if (!completeness.topBoundaryVerified) return 'conversation_top_not_reached';
  return 'conversation_scroll_stalled';
}

// Kimi names a step's tool in its class (toolcall-web_search), and a search
// step's title its page count ("Found 7 web pages").
const isSearchTool = (tool) => /search/.test(String(tool || ''));
const searchPageCount = (title) => {
  const found = /(\d+)\s+web\s+pages?/i.exec(String(title || ''));
  return found ? Number(found[1]) : null;
};

export function createKimiCapture({ profile, selectors = kimiPageSelectors(profile) }) {
  const readTurns = (ctx, scrollTo = null) => ctx.evalScript(readKimiTurns, { ...selectors, scrollTo });

  // Reads until the window has stayed the same for holdMs, holding the scroll
  // position so turns loaded above the first one are followed upward.
  async function settleAt(ctx, { scrollTo, holdMs, deadline }) {
    let read = await readTurns(ctx, scrollTo);
    let key = windowKey(read);
    let since = Date.now();
    while (Date.now() - since < holdMs) {
      if (Date.now() >= deadline) return { ...read, settled: false };
      ctx.throwIfStopRequested();
      await ctx.sleep(ctx.timings.pollMs);
      read = await readTurns(ctx, scrollTo);
      const nextKey = windowKey(read);
      if (nextKey !== key) {
        key = nextKey;
        since = Date.now();
      }
    }
    return { ...read, settled: true };
  }

  async function readTailWindow(ctx, deadline) {
    const read = await settleAt(ctx, { scrollTo: Number.MAX_SAFE_INTEGER, holdMs: ctx.timings.pollMs, deadline });
    return {
      read,
      turns: read.turns,
      top: read.settled && read.scroll.max <= 1,
      bottom: read.settled && atBottom(read),
      continuous: true
    };
  }

  async function readFullWindow(ctx, deadline) {
    const tail = await readTailWindow(ctx, deadline);
    if (tail.read.scroll.max <= 1) return tail;
    const first = await settleAt(ctx, { scrollTo: 0, holdMs: ctx.timings.stableMs, deadline });
    const top = first.settled && first.scroll.top <= 1;
    let read = await settleAt(ctx, { scrollTo: Number.MAX_SAFE_INTEGER, holdMs: ctx.timings.pollMs, deadline });
    // The same turns at both ends: the page keeps every turn mounted.
    if (JSON.stringify(read.turns.map(turnKey)) === JSON.stringify(first.turns.map(turnKey))) {
      return { read, turns: read.turns, top, bottom: read.settled && atBottom(read), continuous: true };
    }
    let turns = first.turns;
    let continuous = true;
    read = await settleAt(ctx, { scrollTo: 0, holdMs: ctx.timings.pollMs, deadline });
    while (!atBottom(read) && Date.now() < deadline) {
      const previousTop = read.scroll.top;
      read = await settleAt(ctx, {
        scrollTo: previousTop + Math.max(1, Math.floor(read.scroll.view * 0.8)),
        holdMs: ctx.timings.pollMs,
        deadline
      });
      if (read.scroll.top <= previousTop) return { read, turns, top, bottom: false, continuous, stalled: true };
      const joined = stitchWindows(turns, read.turns);
      turns = joined.turns;
      continuous = continuous && joined.continuous;
    }
    return { read, turns, top, bottom: read.settled && atBottom(read), continuous };
  }

  // Reads the conversation without opening any reference panel or tool flow,
  // so what those hold is reported as not read. A caller's request to expand
  // old turns changes nothing here.
  async function captureConversation(ctx, {
    mode = 'full',
    tailTurns = DEFAULT_TAIL_TURNS,
    maxCaptureBytes = DEFAULT_CAPTURE_BYTES,
    timeoutMs = DEFAULT_CAPTURE_MS,
    identity: requestedIdentity = null,
    profileScopeId = null
  } = {}) {
    const deadline = Date.now() + timeoutMs;
    const location = locationFromConversationUrl(await ctx.page.getUrl());
    const { conversationUrl } = location;
    await waitUntil(ctx, () => readTurns(ctx), (read) => read.turns.length > 0, ctx.timings.controlMs);
    const pageRead = mode === 'tail' ? await readTailWindow(ctx, deadline) : await readFullWindow(ctx, deadline);
    if (conversationAt(pageRead.read.url)?.conversationUrl !== conversationUrl) {
      throw kimiError('conversation_navigation_changed', { reason: 'conversation_changed_during_capture' });
    }

    const projected = pageRead.turns.map(projectTurn);
    const readable = projected.filter((turn) => turn.raw.text);
    const wanted = mode === 'tail' ? readable.slice(-Math.max(1, Math.floor(tailTurns))) : readable;
    // Newest turns first, up to the first one that does not fit.
    let bytes = 0;
    const tooLarge = wanted.findLastIndex(({ raw }) => {
      bytes += Buffer.byteLength(raw.text);
      return bytes > maxCaptureBytes || raw.text.length > TRANSCRIPT_TURN_MAX_TEXT_CHARS;
    });
    const kept = wanted.slice(tooLarge + 1);
    const startsWithUserTurn = readable[0]?.raw.role === 'user';
    const completeness = {
      topBoundaryVerified: pageRead.top && startsWithUserTurn && kept.length === readable.length,
      bottomBoundaryVerified: pageRead.bottom && !pageRead.read.stopVisible,
      // The page shows one branch of the conversation, the one it is on.
      branchVerified: true,
      continuityVerified: pageRead.continuous && !pageRead.stalled && readable.length === projected.length,
      byteBudgetExceeded: kept.length < wanted.length,
      // A rendered page has no pagination metadata to contradict.
      paginationMetadataValid: true
    };
    const complete = kept.length > 0 && deriveWindowComplete(completeness);
    const reason = complete ? null : incompleteReason({
      readable, projected, startsWithUserTurn, pageRead, completeness, timedOut: Date.now() >= deadline
    });

    const effectiveProfileScopeId = requestedIdentity?.profileScopeId || profileScopeId || ctx.profileNamespace;
    const identity = identityFromOwnedLocation(effectiveProfileScopeId, location);
    const normalized = kept.length
      ? normalizeLiveCaptureV2({ identity, rawTurns: kept.map((turn) => turn.raw) })
      : null;
    const turns = (normalized?.turns || []).map((turn, index) => ({
      ...turn,
      // A partial window's positions are not positions in the conversation.
      ...(complete ? {} : { ordinal: null, windowOrdinal: index }),
      filesState: kept[index].filesState
    }));
    return {
      identity,
      conversationUrl,
      documentUrl: pageRead.read.url,
      capturedAt: new Date().toISOString(),
      captureSource: 'dom',
      turns,
      normalizedTranscript: complete ? normalized : null,
      filesStateByTurn: Object.fromEntries(turns.map((turn) => [turn.turnId, turn.filesState])),
      sources: { state: 'partial', reason: NOT_EXPANDED },
      toolUse: { state: 'unread', reason: NOT_EXPANDED },
      completeness,
      complete,
      hasEarlier: !completeness.topBoundaryVerified,
      hasLater: !completeness.bottomBoundaryVerified,
      reason
    };
  }

  // The Reference panel of the answer just finished holds its cited sources.
  async function openReferencePanel(ctx) {
    const read = () => ctx.evalScript(placeKimiReferenceToggle, selectors);
    const placed = await read();
    if (!placed.found) return { references: 'none_shown', sourcesComplete: true };
    if (placed.panelOpen) return { references: 'open', sourcesComplete: true };
    await ctx.sleep(Math.min(200, ctx.timings.menuMs));
    // Scrolling the control into view moved it: click where it is now.
    await ctx.clickRect((await read()).rect);
    const opened = await waitUntil(ctx, read, (value) => value.panelOpen, ctx.timings.menuMs);
    return opened.panelOpen
      ? { references: 'open', sourcesComplete: true }
      : { references: 'did_not_open', sourcesComplete: false };
  }

  async function readToolUse(ctx) {
    const read = () => ctx.evalScript(readKimiToolFlow, selectors);
    let flow = await read();
    if (!flow.found) return { state: 'unread', reason: 'assistant_turn_missing' };
    if (!flow.flow) return flow.excluded ? { state: 'unread', reason: 'tool_structure_unrecognized' } : { state: 'none' };
    if (!flow.containers) return { state: 'unread', reason: 'tool_steps_missing' };
    if (!flow.toggleExpanded) {
      const toggle = await ctx.evalScript(placeKimiToolControl, { ...selectors, target: 'toggle' });
      if (!toggle.found) return { state: 'unread', reason: 'tool_flow_toggle_missing' };
      await ctx.clickRect(toggle.rect);
      flow = await waitUntil(ctx, read, (value) => value.toggleExpanded, ctx.timings.menuMs);
      if (!flow.toggleExpanded) return { state: 'unread', reason: 'tool_flow_did_not_expand' };
    }
    if (!flow.steps.length) return { state: 'none' };
    for (let index = 0; index < flow.steps.length; index += 1) {
      ctx.throwIfStopRequested();
      const step = flow.steps[index];
      if (!step.expandable || step.expanded) continue;
      const place = await ctx.evalScript(placeKimiToolControl, { ...selectors, target: index });
      if (!place.found) continue;
      await ctx.clickRect(place.rect);
      // A search step lists its pages once expanded; another tool's step (a
      // terminal command, Python) can list none, so expanded is enough there.
      flow = await waitUntil(
        ctx,
        read,
        (value) => value.steps[index]?.expanded && (value.steps[index].pages.length > 0 || !isSearchTool(step.tool)),
        ctx.timings.menuMs
      );
    }
    flow = await read();
    const unexpanded = flow.steps.filter((step) => step.expandable && !step.expanded).length;
    if (unexpanded) return { state: 'unread', reason: `tool_steps_not_expanded:${unexpanded}` };
    // A search step that says it found pages but lists none was not read.
    const emptySearches = flow.steps.filter((step) => isSearchTool(step.tool) && searchPageCount(step.title) > 0 && !step.pages.length).length;
    if (emptySearches) return { state: 'unread', reason: `search_pages_unread:${emptySearches}` };
    return {
      state: 'shown',
      steps: flow.steps.map((step) => ({
        tool: step.tool,
        kind: isSearchTool(step.tool) ? 'search' : null,
        title: step.title,
        count: isSearchTool(step.tool) ? searchPageCount(step.title) : null,
        pages: step.pages
      }))
    };
  }

  // Sources and tool steps add to a finished answer; failing to open one must
  // not cost the answer itself.
  async function withoutLosingAnswer(read, fallback) {
    try {
      return await read();
    } catch (error) {
      if (error?.code === 'query_aborted') throw error;
      return fallback(error?.message || 'read_failed');
    }
  }

  async function captureAnswer(ctx) {
    const captureNotes = await withoutLosingAnswer(
      () => openReferencePanel(ctx),
      (reason) => ({ references: 'failed', sourcesComplete: false, reason })
    );
    const captured = await ctx.evalScript(captureAnswerScript, selectors);
    const markdown = sanitizeBrowserText(captured?.markdown);
    if (!captured?.found || !markdown) {
      throw kimiError('answer_capture_failed', { reason: captured?.reason || 'answer_empty' });
    }
    // Read last, so opening tool steps cannot change the answer text.
    const toolUse = await withoutLosingAnswer(
      () => readToolUse(ctx),
      (reason) => ({ state: 'unread', reason })
    );
    const sources = captured.sources.map(projectSource);
    const text = sanitizeBrowserText(captured.text);
    return {
      markdown,
      sources,
      meta: { plainText: text, sources, toolUse: normalizeToolUse(redactStrings(toolUse)), captureNotes }
    };
  }

  async function readPageText(ctx, { maxChars = 200_000 } = {}) {
    const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
    const read = await ctx.evalScript(readPageTextScript, { maxChars: limit });
    return {
      text: sanitizeBrowserText(read.text),
      truncated: read.totalChars > limit,
      totalChars: read.totalChars
    };
  }

  // A send Kimi refuses stays in the composer as a draft, files included, and
  // the next chat shows those files again (seen 2026-11-18). A chip's delete
  // control works only once the pointer has rested on the chip.
  async function clearDraftAttachments(ctx) {
    const read = () => ctx.evalScript(placeKimiDraftChip, selectors);
    let chip = await read();
    const before = chip.names;
    while (chip.count > 0) {
      ctx.throwIfStopRequested();
      await ctx.page.moveMouse(Math.round(chip.rect.x + chip.rect.w / 2), Math.round(chip.rect.y + chip.rect.h / 2));
      await ctx.sleep(Math.min(300, ctx.timings.menuMs));
      chip = await waitUntil(ctx, read, (value) => !value.count || value.remove, ctx.timings.menuMs);
      if (!chip.remove) break;
      const { count } = chip;
      await ctx.clickRect(chip.remove);
      chip = await waitUntil(ctx, read, (value) => value.count < count, ctx.timings.menuMs);
      if (chip.count >= count) break;
    }
    return { removed: before.slice(0, before.length - chip.count), remaining: chip.names };
  }

  return Object.freeze({ readTurns, captureConversation, captureAnswer, readPageText, clearDraftAttachments });
}
