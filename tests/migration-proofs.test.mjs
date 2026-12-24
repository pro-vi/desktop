import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { createProviderControllerFactory } from '../provider-controller-factory.mjs';
import {
  completionEvidenceFor,
  isQualifiedCompletionEvidence,
  parseCompletionEvidence
} from '../chatgpt-completion-evidence.mjs';
import { loadChatGptCompatibilityProfile } from '../chatgpt-compatibility.mjs';
import { evaluateChatGptAnchor } from '../chatgpt-compatibility-resolver.mjs';
import { normalizePersistedChatGptKeyMeta, resolveChatGptChatProfile } from '../chatgpt-mode-intent.mjs';
import { MODE_READ_LIMIT, modeIntentForResponseModeEvidence } from '../chatgpt-response-mode.mjs';
import { readChatGptResponseMetadataFromPage } from '../providers/chatgpt/response-metadata.mjs';
import { attachFiles } from '../providers/chatgpt/send.mjs';
import { ChromeCdpBrowserBackend } from '../chrome-cdp-backend.mjs';
import {
  freshRunAttempt,
  recordSendAcknowledged,
  recordSendGesture,
  strongerSubmission
} from '../run-failure.mjs';
import { parseConversationCapture } from '../transcript-contract.mjs';

const SELECTORS = JSON.parse(await fs.readFile(new URL('../selectors.json', import.meta.url), 'utf8'));
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Lightweight CSS matcher supporting tag, #id, .class, [attr], [attr="v"],
// [attr*="v" i], [attr$="v"], [attr^="v"], comma lists, descendant, child (>),
// and adjacent sibling (+) combinators so real controller scripts execute in
// node:vm without brittle script-substring mocks.
function matchSimpleSelector(node, raw) {
  if (!node || node.nodeType !== 1) return false;
  let token = raw.trim();
  if (!token) return false;
  if (token === '*') return true;

  const attrPattern = /\[\s*([a-zA-Z0-9_-]+)(?:\s*([*^$|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]"']+))(?:\s+(i))?)?\s*\]/g;
  const attrs = [];
  token = token.replace(attrPattern, (_, name, op, dq, sq, bare, flags) => {
    const val = dq ?? sq ?? bare ?? null;
    attrs.push({ name, op: op || null, val, ci: flags === 'i' });
    return '';
  });

  // Strip pseudo-classes like :not(...) conservatively
  const notMatches = [];
  token = token.replace(/:not\(([^)]+)\)/g, (_, inner) => {
    notMatches.push(inner.trim());
    return '';
  });
  token = token.replace(/:[a-z-]+(?:\([^)]*\))?/gi, '');

  const idMatches = [];
  token = token.replace(/#([a-zA-Z0-9_-]+)/g, (_, id) => {
    idMatches.push(id);
    return '';
  });

  const classMatches = [];
  token = token.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => {
    classMatches.push(cls);
    return '';
  });

  const tag = token.trim().toLowerCase();
  if (tag && node.tagName.toLowerCase() !== tag) return false;
  for (const id of idMatches) {
    if (node.getAttribute('id') !== id) return false;
  }
  const nodeClasses = String(node.getAttribute('class') || '').split(/\s+/).filter(Boolean);
  for (const cls of classMatches) {
    if (!nodeClasses.includes(cls)) return false;
  }
  for (const { name, op, val, ci } of attrs) {
    const actual = node.getAttribute(name);
    if (actual === null) return false;
    if (!op) continue;
    const lhs = ci ? actual.toLowerCase() : actual;
    const rhs = ci ? String(val).toLowerCase() : String(val);
    if (op === '=' && lhs !== rhs) return false;
    if (op === '*=' && !lhs.includes(rhs)) return false;
    if (op === '^=' && !lhs.startsWith(rhs)) return false;
    if (op === '$=' && !lhs.endsWith(rhs)) return false;
  }
  for (const inner of notMatches) {
    if (matchSingleSelector(node, inner)) return false;
  }
  return true;
}

function tokenizeComplexSelector(selector) {
  const tokens = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '[' || ch === '(') { depth += 1; current += ch; continue; }
    if (ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); current += ch; continue; }
    if (depth === 0 && (ch === '>' || ch === '+')) {
      if (current.trim()) tokens.push(current.trim());
      tokens.push(ch);
      current = '';
      continue;
    }
    if (depth === 0 && /\s/.test(ch)) {
      if (current.trim()) {
        tokens.push(current.trim());
        tokens.push(' ');
      }
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) tokens.push(current.trim());
  // Collapse redundant spaces around explicit combinators.
  const clean = [];
  for (const t of tokens) {
    if (t === ' ' && (clean.length === 0 || clean.at(-1) === '>' || clean.at(-1) === '+' || clean.at(-1) === ' ')) continue;
    if ((t === '>' || t === '+') && clean.at(-1) === ' ') clean.pop();
    clean.push(t);
  }
  if (clean.at(-1) === ' ') clean.pop();
  return clean;
}

function previousElementSibling(node) {
  const parent = node?.parentElement;
  if (!parent) return null;
  const siblings = parent.children;
  const idx = siblings.indexOf(node);
  return idx > 0 ? siblings[idx - 1] : null;
}

function matchSingleSelector(node, selector) {
  const tokens = tokenizeComplexSelector(selector);
  if (!tokens.length) return false;
  const matchAt = (current, idx) => {
    if (!matchSimpleSelector(current, tokens[idx])) return false;
    if (idx === 0) return true;
    const comb = tokens[idx - 1];
    if (comb === '>') return !!current.parentElement && matchAt(current.parentElement, idx - 2);
    if (comb === '+') {
      const prev = previousElementSibling(current);
      return !!prev && matchAt(prev, idx - 2);
    }
    for (let anc = current.parentElement; anc; anc = anc.parentElement) {
      if (matchAt(anc, idx - 2)) return true;
    }
    return false;
  };
  return matchAt(node, tokens.length - 1);
}

function splitSelectorList(selectorList) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (const ch of String(selectorList || '')) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '[' || ch === '(') { depth += 1; current += ch; continue; }
    if (ch === ']' || ch === ')') { depth = Math.max(0, depth - 1); current += ch; continue; }
    if (depth === 0 && ch === ',') {
      if (current.trim()) parts.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function matchesSelectorList(node, selectorList) {
  return splitSelectorList(selectorList).some((part) => matchSingleSelector(node, part));
}

function makeNode(tag, {
  attrs = {},
  text = null,
  children = [],
  rect = { x: 20, y: 20, w: 400, h: 40 },
  hidden = false,
  disabled = false,
  isContentEditable = false,
  value = undefined,
  scroll = null,
  onClick = null,
  onSubmit = null,
  extra = {}
} = {}) {
  const node = {
    nodeType: 1,
    tagName: String(tag).toUpperCase(),
    attrs: { ...attrs },
    hidden,
    disabled,
    readOnly: false,
    isConnected: true,
    isContentEditable: isContentEditable || attrs.contenteditable === 'true',
    rectBox: rect,
    onClick,
    parentElement: null,
    parentNode: null,
    ownerDocument: null,
    childNodes: [],
    scrollTop: scroll?.scrollTop ?? 0,
    scrollHeight: scroll?.scrollHeight ?? rect.h,
    clientHeight: scroll?.clientHeight ?? rect.h,
    scrollWidth: scroll?.scrollWidth ?? rect.w,
    clientWidth: scroll?.clientWidth ?? rect.w,
    style: { overflowY: scroll?.overflowY || 'visible' },
    dataset: {},
    ...extra
  };
  if (value !== undefined) node.value = value;
  const makeTextNode = (v) => ({ nodeType: 3, nodeValue: String(v), textContent: String(v), parentElement: node, parentNode: node });
  const kids = [...(text === null ? [] : [makeTextNode(text)]), ...children];
  node.childNodes = kids;
  for (const child of kids) {
    child.parentElement = node;
    child.parentNode = node;
  }
  Object.defineProperty(node, 'children', { get: () => node.childNodes.filter((c) => c.nodeType === 1) });
  Object.defineProperty(node, 'textContent', {
    get: () => (node.value !== undefined && node.tagName === 'TEXTAREA'
      ? String(node.value)
      : node.childNodes.map((c) => c.textContent).join('')),
    set: (next) => {
      if (node.tagName === 'TEXTAREA') node.value = String(next ?? '');
      node.childNodes = next ? [makeTextNode(next)] : [];
    },
    configurable: true
  });
  Object.defineProperty(node, 'innerText', {
    get: () => (node.hidden ? '' : node.textContent),
    set: (next) => { node.textContent = next; },
    configurable: true
  });
  Object.defineProperty(node, 'className', { get: () => node.attrs.class || '' });
  Object.defineProperty(node, 'nextElementSibling', {
    get: () => {
      if (!node.parentElement) return null;
      const sibs = node.parentElement.children;
      const i = sibs.indexOf(node);
      return i >= 0 && i + 1 < sibs.length ? sibs[i + 1] : null;
    }
  });
  node.getAttribute = (name) => (Object.prototype.hasOwnProperty.call(node.attrs, name) ? String(node.attrs[name]) : null);
  node.setAttribute = (name, val) => { node.attrs[name] = String(val); };
  node.removeAttribute = (name) => { delete node.attrs[name]; };
  node.hasAttribute = (name) => Object.prototype.hasOwnProperty.call(node.attrs, name);
  node.matches = (sel) => matchesSelectorList(node, sel);
  node.closest = (sel) => {
    for (let cur = node; cur; cur = cur.parentElement) {
      if (cur.nodeType === 1 && matchesSelectorList(cur, sel)) return cur;
    }
    return null;
  };
  node.contains = (other) => {
    for (let cur = other; cur; cur = cur.parentElement) if (cur === node) return true;
    return false;
  };
  node.querySelectorAll = (sel) => {
    const out = [];
    const walk = (root) => {
      for (const child of root.childNodes || []) {
        if (child.nodeType !== 1) continue;
        if (matchesSelectorList(child, sel)) out.push(child);
        walk(child);
      }
    };
    walk(node);
    return out;
  };
  node.querySelector = (sel) => node.querySelectorAll(sel)[0] || null;
  node.getBoundingClientRect = () => {
    if (node.hidden) return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    const { x, y, w, h } = node.rectBox;
    return { x, y, top: y, left: x, right: x + w, bottom: y + h, width: w, height: h };
  };
  node.focus = () => { node.focused = true; };
  node.blur = () => { node.focused = false; };
  node.click = () => { node.onClick?.(node); };
  node.scrollIntoView = () => {};
  node.dispatchEvent = () => true;
  if (onSubmit) node.requestSubmit = () => onSubmit();
  return node;
}

function createChatGptVmPage({
  url = 'https://chatgpt.com/c/migration-proof',
  state = {},
  render,
  onNavigate = null,
  captureNetworkJson = null
}) {
  const winStore = {};
  let currentUrl = url;
  let documentTimeOrigin = 1_700_000_000_000;
  const navigations = [];
  let lastDoc = null;

  const buildDoc = () => {
    const bodyChildren = render(state, { url: currentUrl });
    const body = makeNode('body', { children: bodyChildren, rect: { x: 0, y: 0, w: 1280, h: 900 } });
    const documentElement = makeNode('html', { children: [body], rect: { x: 0, y: 0, w: 1280, h: 900 } });
    const doc = {
      readyState: 'complete',
      visibilityState: 'visible',
      title: 'ChatGPT',
      body,
      documentElement,
      scrollingElement: documentElement,
      get activeElement() {
        const walk = (n) => {
          for (const c of n.childNodes || []) {
            if (c.nodeType !== 1) continue;
            if (c.focused) return c;
            const found = walk(c);
            if (found) return found;
          }
          return null;
        };
        return walk(body) || body;
      },
      querySelectorAll: (sel) => body.querySelectorAll(sel),
      querySelector: (sel) => body.querySelector(sel),
      getElementById: (id) => body.querySelector(`[id="${id}"]`),
      createTreeWalker: (root) => {
        const textNodes = [];
        const walk = (n) => {
          for (const c of n.childNodes || []) {
            if (c.nodeType === 3) textNodes.push(c);
            else if (c.nodeType === 1) walk(c);
          }
        };
        walk(root);
        let idx = -1;
        return { nextNode: () => (++idx < textNodes.length ? textNodes[idx] : null) };
      }
    };
    const loc = new URL(currentUrl);
    const defaultView = {
      ...winStore,
      location: loc,
      innerHeight: 900,
      innerWidth: 1280,
      scrollY: 0,
      pageYOffset: 0,
      scrollTo: () => {},
      document: doc,
      getComputedStyle: (n) => ({
        display: n?.hidden ? 'none' : 'block',
        visibility: n?.hidden ? 'hidden' : 'visible',
        opacity: n?.hidden ? '0' : '1',
        pointerEvents: 'auto',
        overflowY: n?.style?.overflowY || 'visible',
        overflow: n?.style?.overflowY || 'visible'
      })
    };
    doc.defaultView = defaultView;
    const attachDoc = (n) => {
      n.ownerDocument = doc;
      for (const c of n.childNodes || []) if (c.nodeType === 1) attachDoc(c);
    };
    attachDoc(documentElement);
    lastDoc = doc;
    return { doc, defaultView };
  };

  const page = {
    state,
    navigations,
    async getUrl() { return currentUrl; },
    async navigate(next) {
      navigations.push(next);
      currentUrl = next;
      documentTimeOrigin += 1_000;
      // Clearing window-attached stop tokens simulates a real document reload.
      for (const k of Object.keys(winStore)) delete winStore[k];
      await onNavigate?.(next, state);
    },
    async evaluate(js) {
      const { doc, defaultView } = buildDoc();
      const context = {
        document: doc,
        window: defaultView,
        location: defaultView.location,
        getComputedStyle: defaultView.getComputedStyle,
        navigator: { userAgent: 'FakeBrowser' },
        NodeFilter: { SHOW_TEXT: 4 },
        Element: Object,
        HTMLElement: Object,
        URL,
        performance: { now: () => Date.now(), timeOrigin: documentTimeOrigin },
        setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 2)),
        clearTimeout,
        Event: class FakeEvent { constructor(type) { this.type = type; } },
        InputEvent: class FakeInputEvent { constructor(type) { this.type = type; } },
        MouseEvent: class FakeMouseEvent { constructor(type) { this.type = type; } },
        KeyboardEvent: class FakeKeyboardEvent { constructor(type) { this.type = type; } }
      };
      const result = await vm.runInNewContext(js, context);
      // Persist any __agentify* tokens attached to window across evaluations on the same document.
      for (const [k, v] of Object.entries(defaultView)) {
        if (k.startsWith('__agentify')) winStore[k] = v;
      }
      return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    },
    async moveMouse() {},
    async mouseDown() {},
    async mouseUp(x, y) {
      const { doc } = buildDoc();
      const hits = [];
      const walk = (n) => {
        for (const c of n.childNodes || []) {
          if (c.nodeType !== 1) continue;
          if (!c.hidden && c.onClick) {
            const r = c.getBoundingClientRect();
            if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hits.push(c);
          }
          walk(c);
        }
      };
      walk(doc.body);
      hits.at(-1)?.click();
    },
    async insertText(text) {
      state.promptText = `${state.promptText || ''}${text}`;
    },
    async sendKey(key, { modifiers = [] } = {}) {
      if (key === 'Backspace') state.promptText = '';
      if (key === 'Return' && modifiers.includes('shift')) state.promptText = `${state.promptText || ''}\n`;
      if (key === 'Return' && !modifiers.length && !state.disableEnterSend) state.onSend?.('enter');
    },
    ...(captureNetworkJson ? { captureNetworkJson } : {})
  };
  return page;
}

function renderStandardChatPage(state) {
  const messages = [];
  for (let i = 0; i < (state.messages || []).length; i += 1) {
    const m = state.messages[i];
    messages.push(makeNode('article', {
      attrs: { 'data-testid': `conversation-turn-${i + 1}` },
      rect: { x: 100, y: 80 + i * 70, w: 600, h: 60 },
      children: [
        makeNode('div', {
          attrs: {
            'data-message-author-role': m.role,
            'data-message-id': m.id
          },
          text: m.text,
          rect: { x: 100, y: 80 + i * 70, w: 600, h: 60 }
        })
      ]
    }));
  }
  const main = makeNode('main', {
    children: [
      makeNode('div', {
        attrs: { 'data-testid': 'conversation-turns' },
        children: messages,
        rect: { x: 80, y: 60, w: 700, h: 600 },
        scroll: { scrollTop: 0, scrollHeight: 600, clientHeight: 600, overflowY: 'auto' }
      }),
      makeNode('form', {
        attrs: { 'data-composer-placement': 'bottom' },
        rect: { x: 100, y: 720, w: 700, h: 90 },
        onSubmit: () => state.onSend?.('request_submit'),
        children: [
          makeNode('textarea', {
            attrs: { id: 'prompt-textarea', 'aria-label': 'Ask ChatGPT' },
            value: state.promptText || '',
            rect: { x: 120, y: 730, w: 560, h: 50 }
          }),
          makeNode('button', {
            attrs: { 'data-testid': 'send-button', type: 'submit', 'aria-label': 'Send prompt' },
            disabled: !String(state.promptText || '').trim(),
            rect: { x: 700, y: 735, w: 40, h: 40 },
            onClick: () => state.onSend?.('click')
          }),
          ...(state.generating ? [makeNode('button', {
            attrs: { 'data-testid': 'stop-button', 'aria-label': 'Stop generating' },
            rect: { x: 750, y: 735, w: 40, h: 40 }
          })] : [])
        ]
      })
    ]
  });
  const nodes = [main];
  if (state.proUsageDialogOpen) {
    nodes.push(makeNode('div', {
      attrs: { role: 'dialog' },
      rect: { x: 350, y: 260, w: 500, h: 220 },
      children: [
        makeNode('p', { text: 'Pro consumes usage faster. Pro thinks more to help with challenging tasks.', rect: { x: 370, y: 280, w: 460, h: 60 } }),
        makeNode('button', {
          text: 'Adjust effort',
          rect: { x: 400, y: 400, w: 130, h: 40 },
          onClick: () => { state.events.push('adjust_effort'); state.proUsageDialogOpen = false; }
        }),
        ...(state.omitGotItButton ? [] : [makeNode('button', {
          text: 'Got it',
          rect: { x: 560, y: 400, w: 100, h: 40 },
          onClick: () => {
            state.events.push('got_it');
            state.proUsageDialogOpen = false;
            if (state.gotItConfirmsSend !== false) state.completeSendAfterDialog?.();
          }
        })])
      ]
    }));
  }
  return nodes;
}

// 1. Receipt-backed completion qualification and monotonic send-gesture recording.
test('migration proof: completion qualification rejects missing evidence and send gesture refuses unrecorded dispatch', async () => {
  const valid = completionEvidenceFor('assistant-node');
  assert.equal(isQualifiedCompletionEvidence(valid), true);
  assert.equal(parseCompletionEvidence(valid)?.source, 'assistant-node');

  // Planted defect: unqualified or fabricated evidence must never qualify an answer.
  assert.equal(isQualifiedCompletionEvidence(null), false);
  assert.equal(isQualifiedCompletionEvidence({ source: 'unregistered-heuristic', observedAt: Date.now() }), false);

  // Monotonic send recording: failure to persist `unknown` blocks the send gesture.
  const failingAttempt = freshRunAttempt('send', async () => { throw new Error('disk_full'); });
  await assert.rejects(() => recordSendGesture(failingAttempt), /submission_not_recorded/);
  assert.equal(failingAttempt.submission, 'not-submitted');

  const recorded = [];
  const attempt = freshRunAttempt('send', async (state) => { recorded.push(state); });
  await recordSendGesture(attempt);
  assert.equal(attempt.submission, 'unknown');
  assert.deepEqual(recorded, ['unknown']);
  recordSendAcknowledged(attempt);
  assert.equal(attempt.submission, 'submitted');
  assert.equal(strongerSubmission(attempt.submission, 'unknown', 'not-submitted'), 'submitted');
});

// 2. Passive ChatGPT compatibility observation preserves legacy fallback detection.
test('migration proof: passive compatibility resolver detects legacy fallback and fails when legacy branch is removed', async () => {
  const profile = await loadChatGptCompatibilityProfile();
  const anchor = profile.anchors.find((item) => item.branches.some((b) => b.kind === 'legacy'));
  assert.ok(anchor, 'expected at least one anchor with a legacy fallback branch');
  const legacyBranch = anchor.branches.find((b) => b.kind === 'legacy');

  // Build a minimal DOM matching only the legacy branch selector (not canonical).
  const legacyPage = {
    async evaluate(js) {
      const fakeNode = {
        tagName: 'DIV',
        isContentEditable: true,
        disabled: false,
        getAttribute: (name) => (name === 'role' ? 'textbox' : name === 'contenteditable' ? 'true' : ''),
        getBoundingClientRect: () => ({ x: 10, y: 10, width: 300, height: 40 }),
        ownerDocument: { defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) } }
      };
      const fakeDoc = {
        querySelectorAll: (sel) => (sel === legacyBranch.selector ? [fakeNode] : [])
      };
      return vm.runInNewContext(js, { document: fakeDoc });
    }
  };

  const resolved = await evaluateChatGptAnchor({ page: legacyPage, profile, anchorId: anchor.id });
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.branchKind, 'legacy');
  assert.equal(resolved.healthStatus, 'degraded');

  // Planted defect: dropping legacy branches from a profile copy causes anchor absence.
  const withoutLegacy = {
    ...profile,
    anchors: profile.anchors.map((item) => item.id !== anchor.id
      ? item
      : { ...item, branches: item.branches.filter((b) => b.kind !== 'legacy') })
  };
  const failed = await evaluateChatGptAnchor({ page: legacyPage, profile: withoutLegacy, anchorId: anchor.id });
  assert.equal(failed.status, 'absent');
  assert.equal(failed.healthStatus, 'fail');
  assert.equal(failed.postcondition.reasonCode, 'anchor-absent');
});

for (const url of ['https://chatgpt.com/', 'https://chatgpt.com/c/existing']) {
  test('ChatGPT rejects a foreign provider scope before editing the composer at ' + url, async () => {
    const state = { messages: [], promptText: '', sent: 0 };
    state.onSend = () => { state.sent++; state.promptText = ''; };
    const page = createChatGptVmPage({ url, state, render: renderStandardChatPage });
    const controller = await createProviderControllerFactory({ selectors: SELECTORS })({ vendorId: 'chatgpt', page });
    const records = [];
    await assert.rejects(controller.send({
      text: 'Do not send', expectedProfileScopeId: 'profile-work:acct-1',
      recordSubmission: async (value) => { records.push(value); }
    }), (error) => error.code === 'conversation_scope_mismatch' && error.failureSubmission === 'not-submitted');
    assert.equal(state.sent, 0);
    assert.equal(state.promptText, '');
    assert.deepEqual(records, []);
  });
}

test('Stop at the first owned URL settles the new conversation as uncertain', async () => {
  const assigned = 'https://chatgpt.com/c/assigned';
  const events = [];
  const state = { promptText: '', generating: false, messages: [], onSend() {
    state.messages.push({ role: 'user', id: 'sent', text: state.promptText });
    state.promptText = '';
    state.generating = true;
    void page.navigate(assigned);
  } };
  const page = createChatGptVmPage({ url: 'https://chatgpt.com/', state, render: renderStandardChatPage });
  const create = createProviderControllerFactory({
    selectors: SELECTORS,
    onMutationStart: ({ identity, documentUrl }) => events.push([identity.profileScopeId, documentUrl]),
    onMutationResolved: ({ state }) => events.push(state)
  });
  const controller = await create({ page, vendorId: 'chatgpt' });
  await assert.rejects(controller.query({
    prompt: 'First turn', timeoutMs: 5_000, modeIntent: 'none', expectedProfileScopeId: 'profile-work',
    onProgress: async ({ conversationUrl }) => {
      if (conversationUrl === assigned) {
        events.push('stop');
        await controller.requestStop();
      }
    }
  }), (err) => err.message === 'query_aborted' && err.failureSubmission === 'submitted');
  assert.deepEqual(events, [['profile-work', assigned], 'stop', 'submission_uncertain']);
});

test('ChatGPT matches each requested file to a distinct visible attachment', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-chip-match-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const files = ['a.txt', 'data.txt'].map((name) => path.join(dir, name));
  for (const file of files) await fs.writeFile(file, 'fixture');
  for (const { label, shown, valid } of [
    { label: 'two distinct attachments', shown: ['data.txt', 'a.txt'], valid: true },
    { label: 'two unnamed previews with separate removal controls', shown: ['', ''], valid: true },
    { label: 'one unnamed preview with two actions', shown: [''], valid: false },
    { label: 'only the longer filename', shown: ['data.txt'], valid: false },
    { label: 'two copies of the same filename', shown: ['data.txt', 'data.txt'], valid: false },
    { label: 'an extra attachment from another draft', shown: ['a.txt', 'data.txt', 'extra.txt'], valid: false },
    { label: 'unrelated attachments', shown: ['other.txt', 'foreign.txt'], valid: false }
  ]) {
    await t.test(label, async (t) => {
      t.mock.timers.enable({ apis: ['Date'], now: 1_000 });
      const browser = createChatGptVmPage({
        render: () => shown.map((name) => makeNode('div', {
          attrs: { 'data-testid': 'attachment' },
          children: [
            makeNode('div', { attrs: { 'data-testid': 'file-name' }, text: name }),
            makeNode('button', { attrs: { 'aria-label': 'Remove file' } }),
            makeNode('button', { attrs: { 'aria-label': 'Preview' } })
          ]
        }))
      });
      const page = {
        selectors: SELECTORS,
        runCompatibilityCapability: (_id, operation) => operation(),
        async eval(script) {
          if (script.includes('upload_menu_item_visible')) return { action: 'file_input_ready' };
          if (script.includes('const fileData =')) return { ok: true, count: files.length };
          const status = await browser.evaluate(script);
          t.mock.timers.tick(30_001);
          return status;
        }
      };
      const attempt = attachFiles(page, { progress() {}, throwIfStopRequested() {} }, files, { pollMs: 1 });
      if (valid) await attempt;
      else await assert.rejects(attempt, /attachment_upload_stalled/);
    });
  }
});

test('the production ChatGPT controller binds dispatch, mutation and qualified reply to one attempt', async () => {
  const events = [];
  const url = 'https://chatgpt.com/c/scoped-thread';
  const state = {
    promptText: '',
    messages: [{ role: 'assistant', id: 'prior-message', text: 'Prior answer' }],
    onSend() {
      events.push('input');
      state.messages.push({ role: 'user', id: 'next-user', text: state.promptText });
      state.promptText = '';
      state.generating = true;
    }
  };
  let polls = 0;
  const page = createChatGptVmPage({
    url, state,
    render(s) {
      if (s.generating && ++polls === 2) {
        s.messages.push({ role: 'assistant', id: 'new-message', text: 'New answer' });
        s.generating = false;
      }
      return renderStandardChatPage(s);
    }
  });
  const mutations = [];
  const createController = createProviderControllerFactory({
    selectors: SELECTORS,
    onMutationStart: (change) => { events.push('mutation'); mutations.push(change); },
    onMutationResolved: (change) => { events.push(change.state); mutations.push(change); }
  });
  const controller = await createController({ tabId: 'scoped-tab', vendorId: 'chatgpt', page });
  const realNow = Date.now;
  let now = 3_000_000;
  Date.now = () => { now += 500; return now; };
  try {
    const result = await controller.runExclusive(() => controller.query({
      prompt: 'Hello',
      modeIntent: 'none',
      timeoutMs: 60_000,
      expectedProfileScopeId: 'profile-work',
      onStageChange: (stage) => events.push(stage),
      recordSubmission: async (value) => { events.push(value); }
    }));
    assert.equal(result.text, 'New answer');
    assert.deepEqual(events, [
      'unknown', 'dispatch_possible', 'mutation', 'input', 'submitted',
      'submission_observed', 'answer_identified', 'answer_qualified', 'idle'
    ]);
    const attempt = controller.lastSubmissionAttempt;
    assert.equal(attempt.documentUrl, url);
    assert.equal(attempt.scopedIdentity.profileScopeId, 'profile-work');
    assert.equal(attempt.preSendBaseline.snapshot.providerMessageId, 'prior-message');
    assert.equal(attempt.preSendBaseline.snapshot.count, 1);
    assert.equal(Object.hasOwn(attempt.preSendBaseline.snapshot, 'pageText'), false);
    assert.equal(Object.hasOwn(attempt.preSendBaseline.snapshot, 'lastText'), false);
    assert.equal(JSON.stringify(attempt).includes('Prior answer'), false);
    assert.equal(attempt.answerProof.providerMessageId, 'new-message');
    assert.equal(attempt.completionEvidence.source, 'assistant-node');
    assert.ok(attempt.preSendStopToken);
    assert.equal(attempt.preSendStopToken, attempt.sendReceipt.preSendStopToken);
    assert.equal(result.meta.attemptId, attempt.attemptId);
    assert.equal(result.meta.submissionStage, 'answer_qualified');
    assert.equal(mutations.length, 2);
    for (const mutation of mutations) {
      assert.equal(mutation.attemptId, attempt.attemptId);
      assert.deepEqual(mutation.identity, attempt.scopedIdentity);
    }
    assert.deepEqual(page.navigations, []);
  } finally {
    Date.now = realNow;
  }
});

// 3. Turn-identity gate refuses reusing a prior assistant message after send.
test('migration proof: turn-identity gate accepts a new provider message id and rejects reusing the prior id', async () => {
  const runScenario = async ({ emitNewId }) => {
    let pollsAfterSend = 0;
    const state = {
      promptText: '',
      generating: false,
      messages: [
        { role: 'user', id: 'user-1', text: 'First question' },
        { role: 'assistant', id: 'msg-prior', text: 'Previous answer that must never be returned.' }
      ],
      onSend: () => {
        state.messages.push({ role: 'user', id: 'user-2', text: state.promptText });
        state.promptText = '';
        state.generating = true;
      }
    };
    const page = createChatGptVmPage({
      state,
      render: (s) => {
        if (s.messages.some((m) => m.id === 'user-2')) {
          pollsAfterSend += 1;
          if (emitNewId && pollsAfterSend === 2) {
            s.messages.push({ role: 'assistant', id: 'msg-new', text: 'Fresh verified answer for turn two.' });
          }
          if (pollsAfterSend >= 3) s.generating = false;
        }
        return renderStandardChatPage(s);
      }
    });
    const controller = new ChatGPTController({
      page,
      selectors: SELECTORS,
      vendorId: 'chatgpt',
      stateDir: os.tmpdir(),
      navigationTimeoutMs: 500,
      responseSettlementTimeoutMs: 100
    });
    const realNow = Date.now;
    let fakeNow = 5_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    try {
      return await controller.query({
        prompt: 'Second question',
        modeIntent: 'none',
        timeoutMs: emitNewId ? 60_000 : 12_000
      });
    } finally {
      Date.now = realNow;
    }
  };

  const ok = await runScenario({ emitNewId: true });
  assert.equal(ok.text, 'Fresh verified answer for turn two.');
  assert.equal(ok.meta.providerMessageId, 'msg-new');

  // Planted defect: if only `msg-prior` remains after send, query must NOT qualify it as the new answer.
  await assert.rejects(
    () => runScenario({ emitNewId: false }),
    /timeout_waiting_for_response|response_reconcile_timeout/
  );
});

// 4. Cold-start capture gating waits for hydrating messages and stays partial if none arrive.
test('migration proof: cold-start capture waits for hydrated assistant nodes and refuses empty completion', async () => {
  const runCapture = async ({ hydrateAtPoll }) => {
    let evals = 0;
    const state = {
      promptText: '',
      messages: []
    };
    const page = createChatGptVmPage({
      url: 'https://chatgpt.com/c/cold-start-thread',
      state,
      render: (s) => {
        evals += 1;
        if (hydrateAtPoll !== null && evals >= hydrateAtPoll && s.messages.length === 0) {
          s.messages.push(
            { role: 'user', id: 'u1', text: 'Cold start prompt' },
            { role: 'assistant', id: 'a1', text: 'Hydrated assistant response' }
          );
        }
        return renderStandardChatPage(s);
      }
    });
    const controller = new ChatGPTController({
      page,
      selectors: SELECTORS,
      vendorId: 'chatgpt',
      stateDir: os.tmpdir(),
      captureHostTimeoutMs: 5_000
    });
    return await controller.captureConversation({ firstMessageWaitMs: 60, firstMessagePollMs: 5 });
  };

  const complete = await runCapture({ hydrateAtPoll: 2 });
  assert.equal(complete.status, 'complete', `cold-start capture returned: ${JSON.stringify(complete)}`);
  assert.equal(complete.rawTurns.length, 2);
  assert.equal(complete.rawTurns[1].text, 'Hydrated assistant response');

  // Planted defect: when page never hydrates assistant messages, capture must stay partial.
  const partial = await runCapture({ hydrateAtPoll: null });
  assert.equal(partial.status, 'partial');
  assert.equal(partial.reason, 'conversation_messages_not_found');
});

// 5. Prompt delivery check catches missing lines between staged prompt and recorded user turn.
test('migration proof: prompt delivery reports complete on full match and flags dropped lines', async () => {
  const prompt = 'Line one stays intact.\nLine two carries critical constraint.\nLine three closes request.';
  const runDelivery = async ({ dropSecondLine }) => {
    let polls = 0;
    const state = {
      promptText: '',
      generating: false,
      messages: [],
      onSend: () => {
        const recorded = dropSecondLine
          ? 'Line one stays intact.\nLine three closes request.'
          : state.promptText;
        state.messages.push({ role: 'user', id: 'u-del', text: recorded });
        state.promptText = '';
        state.generating = true;
      }
    };
    const page = createChatGptVmPage({
      state,
      render: (s) => {
        if (s.messages.some((m) => m.id === 'u-del')) {
          polls += 1;
          if (polls === 2) s.messages.push({ role: 'assistant', id: 'a-del', text: 'Acknowledged delivery check.' });
          if (polls >= 3) s.generating = false;
        }
        return renderStandardChatPage(s);
      }
    });
    const controller = new ChatGPTController({
      page,
      selectors: SELECTORS,
      vendorId: 'chatgpt',
      stateDir: os.tmpdir()
    });
    const realNow = Date.now;
    let fakeNow = 6_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    try {
      return await controller.query({ prompt, modeIntent: 'none', timeoutMs: 60_000 });
    } finally {
      Date.now = realNow;
    }
  };

  const full = await runDelivery({ dropSecondLine: false });
  assert.equal(full.meta.promptDelivery.checked, true);
  assert.equal(full.meta.promptDelivery.complete, true);
  assert.equal(full.meta.promptDelivery.missingLineCount, 0);

  // Planted defect: a dropped prompt line must flip complete to false.
  const dropped = await runDelivery({ dropSecondLine: true });
  assert.equal(dropped.meta.promptDelivery.checked, true);
  assert.equal(dropped.meta.promptDelivery.complete, false);
  assert.equal(dropped.meta.promptDelivery.missingLineCount, 1);
});

// 6. Ordered stitching by ID overlap requires contiguous overlap and rejects unanchored gaps.
test('migration proof: transcript contract and capture reject unverified overlap or missing boundaries', () => {
  const validCapture = parseConversationCapture({
    status: 'complete',
    conversationUrl: 'https://chatgpt.com/c/stitch-proof',
    capturedAt: '2026-12-17T07:00:00.000Z',
    rawTurns: [
      { ordinal: 0, providerMessageId: 'm0', role: 'user', text: 'Turn 0' },
      { ordinal: 1, providerMessageId: 'm1', role: 'assistant', text: 'Turn 1' }
    ],
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 1,
      windowCount: 2,
      messageCount: 2,
      providerIdCount: 2,
      byteCount: Buffer.byteLength('userTurn 0m0') + Buffer.byteLength('assistantTurn 1m1')
    }
  });
  assert.equal(validCapture.status, 'complete');

  // Planted defect: declaring complete when orderedWindowStitching is false must fail closed.
  assert.throws(
    () => parseConversationCapture({
      ...validCapture,
      evidence: { ...validCapture.evidence, orderedWindowStitching: false }
    }),
    /complete_without_boundaries/
  );

  // Ambiguous overlap stays partial and preserves its closed diagnostic reason.
  const partialGap = parseConversationCapture({
    status: 'partial',
    reason: 'ambiguous_message_overlap',
    conversationUrl: 'https://chatgpt.com/c/stitch-proof',
    capturedAt: '2026-12-17T07:00:00.000Z',
    rawTurns: validCapture.rawTurns,
    evidence: { ...validCapture.evidence, orderedWindowStitching: false }
  });
  assert.equal(partialGap.status, 'partial');
  assert.equal(partialGap.reason, 'ambiguous_message_overlap');
});

// 7. Dot recipient isolation blocks ordinary chat operations and enforces immutable recipient binding.
test('migration proof: Dot binding stays isolated from ordinary chat operations', async () => {
  let evaluations = 0;
  const controller = new ChatGPTController({
    vendorId: 'chatgpt',
    recipient: { kind: 'dot', dotUrl: 'https://chatgpt.com/fixture-dot' },
    stateDir: os.tmpdir(),
    page: { evaluate: async () => { evaluations += 1; return null; } },
    selectors: SELECTORS
  });

  // Planted defect: attempting to run ordinary chat actions or rewrite recipient fails closed.
  await assert.rejects(() => controller.query({ prompt: 'ordinary chat' }), /recipient_conflict/);
  await assert.rejects(() => controller.research({ prompt: 'ordinary research' }), /recipient_conflict/);
  await assert.rejects(() => controller.send({ text: 'ordinary send' }), /recipient_conflict/);
  await assert.rejects(() => controller.readConversationText(), /dot_operation_unsupported/);
  assert.throws(() => { controller.recipient = { kind: 'chat' }; }, TypeError);
  assert.equal(evaluations, 0);

  // Persisted Dot metadata cannot be reused by a chat profile or stored without dot recipient.
  assert.throws(
    () => resolveChatGptChatProfile({
      savedMeta: {
        recipient: { kind: 'dot', dotUrl: 'https://chatgpt.com/dots/fixture-dot' },
        dotBinding: {
          dotUrl: 'https://chatgpt.com/dots/fixture-dot',
          conversationId: 'conv-1',
          roomId: 'room-1',
          peerAeonId: 'peer-1',
          accountKey: 'acct-1'
        }
      }
    }),
    /recipient_conflict/
  );
  assert.throws(
    () => normalizePersistedChatGptKeyMeta({ dotBinding: { dotId: 'dot-1' } }),
    /saved_dot_binding_invalid/
  );
});

// 8. Repeated response-mode metadata verification retries transient misses up to MODE_READ_LIMIT.
test('migration proof: response mode read repeats retryable misses and refuses non-retryable or exhausted reads', async () => {
  const conversationUrl = 'https://chatgpt.com/c/mode-repeat-proof';
  const providerMessageId = 'msg-astra-pro';
  let reads = 0;
  const controller = new ChatGPTController({
    vendorId: 'chatgpt',
    stateDir: os.tmpdir(),
    selectors: SELECTORS,
    modeReadRetryDelayMs: 1,
    page: {
      captureNetworkJson: async () => {
        reads += 1;
        if (reads < MODE_READ_LIMIT) {
          return {
            ok: true,
            status: 200,
            body: { conversation_id: 'mode-repeat-proof', messages: [] }
          };
        }
        return {
          ok: true,
          status: 200,
          body: {
            conversation_id: 'mode-repeat-proof',
            messages: [
              {
                id: providerMessageId,
                author: { role: 'assistant' },
                metadata: { model_slug: 'gpt-6.3-astra-wm', thinking_effort: 'ultra' }
              }
            ]
          }
        };
      }
    }
  });

  const ok = await controller.readAnswerMode({ conversationUrl, providerMessageId });
  assert.equal(reads, MODE_READ_LIMIT);
  assert.equal(ok.modeReadFailures.length, MODE_READ_LIMIT - 1);
  assert.equal(modeIntentForResponseModeEvidence(ok.responseModeEvidence), 'extended-pro');

  // Planted defect: a non-retryable mismatch stops immediately on read 1 and never accepts stale evidence.
  let badReads = 0;
  const failing = new ChatGPTController({
    vendorId: 'chatgpt',
    stateDir: os.tmpdir(),
    selectors: SELECTORS,
    modeReadRetryDelayMs: 1,
    page: {
      captureNetworkJson: async () => {
        badReads += 1;
        return {
          ok: true,
          status: 200,
          body: {
            conversation_id: 'mode-repeat-proof',
            messages: [
              {
                id: providerMessageId,
                author: { role: 'user' },
                metadata: { model_slug: 'gpt-6.3-astra-wm', thinking_effort: 'ultra' }
              }
            ]
          }
        };
      }
    }
  });
  const refused = await failing.readAnswerMode({ conversationUrl, providerMessageId });
  assert.equal(badReads, 1);
  assert.equal(refused.responseModeEvidence, null);
  assert.equal(refused.unverifiedReason, 'answer_message_not_assistant');

  // Direct transport proof: unowned URL never reloads.
  let commands = 0;
  const unowned = await readChatGptResponseMetadataFromPage(
    {
      captureNetworkJson: async () => {
        commands += 1;
        return { ok: true, status: 200, body: {} };
      }
    },
    {
      conversationUrl: 'https://example.test/c/other',
      providerMessageId
    }
  );
  assert.deepEqual(unowned, { unavailable: 'conversation_url_unowned' });
  assert.equal(commands, 0);
});

// 9. Image download frame isolation rejects another tab's iframe download.
test('migration proof: chrome-cdp download capture ignores another tab iframe and accepts its own iframe', async (t) => {
  const listeners = new Map();
  let folder = null;
  let targets = 0;
  const frameOwners = new Map([
    ['IFRAME-TAB-A', 'session-1'],
    ['IFRAME-TAB-B', 'session-2']
  ]);
  const client = {
    connected: true,
    ws: {},
    async send(method, params = {}, sessionId) {
      if (method === 'Target.createTarget') return { targetId: `target-${++targets}` };
      if (method === 'Target.attachToTarget') return { sessionId: `session-${targets}` };
      if (method === 'Browser.getWindowForTarget') return { windowId: targets };
      if (method === 'Browser.setDownloadBehavior') folder = params.downloadPath;
      if (method === 'DOM.getFrameOwner') {
        await tick(10);
        if (frameOwners.get(params.frameId) !== sessionId) throw new Error('Frame with the given id was not found.');
        return { backendNodeId: 1 };
      }
      return {};
    },
    on(method, handler) {
      listeners.set(method, [...(listeners.get(method) || []), handler]);
      return () => listeners.set(method, (listeners.get(method) || []).filter((h) => h !== handler));
    }
  };
  const backend = new ChromeCdpBrowserBackend({ stateDir: os.tmpdir() });
  backend.started = true;
  backend.client = client;
  const sessionA = await backend.createSession({ url: 'https://gemini.google.com/app' });
  const sessionB = await backend.createSession({ url: 'https://gemini.google.com/app' });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-migration-dl-'));
  t.after(async () => await fs.rm(root, { recursive: true, force: true }));
  const emitDownload = async (guid, name, frameId) => {
    for (const h of listeners.get('Browser.downloadWillBegin') || []) h({ guid, frameId, suggestedFilename: name, url: `blob:${guid}` });
    await fs.writeFile(path.join(folder, name), name, 'utf8');
    for (const h of listeners.get('Browser.downloadProgress') || []) h({ guid, state: 'completed', receivedBytes: name.length });
  };

  // Planted defect: if only tab A's iframe downloads while tab B listens, tab B must time out (never take tab A's file).
  const dirOnlyForeign = path.join(root, 'only-foreign');
  await fs.mkdir(dirOnlyForeign, { recursive: true });
  const foreignOnlyCapture = sessionB.page.beginDownloadCapture({ outDir: dirOnlyForeign, timeoutMs: 150 });
  assert.equal(await foreignOnlyCapture.ready, true);
  await emitDownload('dl-foreign', 'foreign.png', 'IFRAME-TAB-A');
  assert.deepEqual(await foreignOnlyCapture.outcome, { status: 'timeout' });

  // Positive control: tab B ignores tab A's iframe download and takes its own iframe's download.
  const dirOwn = path.join(root, 'own');
  await fs.mkdir(dirOwn, { recursive: true });
  const ownCapture = sessionB.page.beginDownloadCapture({ outDir: dirOwn, timeoutMs: 1_500 });
  assert.equal(await ownCapture.ready, true);
  await emitDownload('dl-a', 'from-a.png', 'IFRAME-TAB-A');
  await emitDownload('dl-b', 'from-b.png', 'IFRAME-TAB-B');
  const outcome = await ownCapture.outcome;
  assert.equal(outcome.status, 'completed');
  assert.equal(outcome.path, path.join(dirOwn, 'from-b.png'));
});

// 10. Pro usage warning dialog handling clicks "Got it" once without clicking "Adjust effort".
test('migration proof: Pro usage warning dialog confirms Got it once and fails closed when dialog blocks send', async () => {
  const runDialog = async ({ omitGotItButton = false, gotItConfirmsSend = true } = {}) => {
    let pollsAfterSend = 0;
    const state = {
      promptText: '',
      generating: false,
      proUsageDialogOpen: false,
      omitGotItButton,
      gotItConfirmsSend,
      events: [],
      messages: [],
      onSend: (via) => {
        state.events.push(`send:${via}`);
        if (!state.proUsageDialogOpen && !state.messages.length) {
          state.proUsageDialogOpen = true;
        }
      },
      completeSendAfterDialog: () => {
        state.messages.push({ role: 'user', id: 'u-pro', text: state.promptText });
        state.promptText = '';
        state.generating = true;
      }
    };
    const page = createChatGptVmPage({
      state,
      render: (s) => {
        if (s.messages.some((m) => m.id === 'u-pro')) {
          pollsAfterSend += 1;
          if (pollsAfterSend === 2) s.messages.push({ role: 'assistant', id: 'a-pro', text: 'Pro dialog confirmed answer.' });
          if (pollsAfterSend >= 3) s.generating = false;
        }
        return renderStandardChatPage(s);
      }
    });
    const controller = new ChatGPTController({
      page,
      selectors: SELECTORS,
      vendorId: 'chatgpt',
      stateDir: os.tmpdir()
    });
    const realNow = Date.now;
    let fakeNow = 7_000_000;
    Date.now = () => { fakeNow += 400; return fakeNow; };
    try {
      const result = await controller.query({ prompt: 'Check Pro warning dialog', modeIntent: 'none', timeoutMs: 60_000 });
      return { result, events: state.events };
    } finally {
      Date.now = realNow;
    }
  };

  const confirmed = await runDialog();
  assert.equal(confirmed.result.text, 'Pro dialog confirmed answer.');
  assert.equal(confirmed.events.filter((e) => e === 'got_it').length, 1);
  assert.equal(confirmed.events.includes('adjust_effort'), false);

  // Planted defect: if "Got it" is absent and prompt never sends, query must fail closed instead of succeeding.
  await assert.rejects(() => runDialog({ omitGotItButton: true }), /send_unconfirmed|send_not_triggered/);
});

// 11. Replaced-reply reload rereads final clean text after mid-generation message ID replacement.
test('migration proof: replaced reply reloads final clean answer and refuses mismatched reload text', async () => {
  const runReplaced = async ({ reloadedText }) => {
    let waitPolls = 0;
    let inWaitPhase = false;
    let reloaded = false;
    const state = {
      promptText: '',
      generating: false,
      messages: [
        { role: 'user', id: 'u-prev', text: 'Earlier prompt' },
        { role: 'assistant', id: 'a-prev', text: 'Earlier reply' }
      ],
      onSend: () => {
        state.messages.push({ role: 'user', id: 'u-cur', text: state.promptText });
        state.promptText = '';
        state.generating = true;
      }
    };
    const page = createChatGptVmPage({
      url: 'https://chatgpt.com/c/replaced-reply-proof',
      state,
      onNavigate: () => {
        reloaded = true;
        state.generating = false;
        state.messages = [
          { role: 'user', id: 'u-prev', text: 'Earlier prompt' },
          { role: 'assistant', id: 'a-prev', text: 'Earlier reply' },
          { role: 'user', id: 'u-cur', text: 'Question triggering replacement' },
          { role: 'assistant', id: 'msg-final', text: reloadedText }
        ];
      },
      render: (s) => {
        if (!reloaded && inWaitPhase) {
          waitPolls += 1;
          const rest = s.messages.filter((m) => m.id !== 'msg-draft' && m.id !== 'msg-final');
          if (waitPolls <= 2) {
            s.messages = [...rest, { role: 'assistant', id: 'msg-draft', text: 'Truncated draft prefix' }];
          } else {
            s.messages = [...rest, { role: 'assistant', id: 'msg-final', text: 'Truncated draft prefix\n\nClean final answer' }];
          }
          if (waitPolls >= 5) s.generating = false;
        }
        return renderStandardChatPage(s);
      }
    });
    const controller = new ChatGPTController({
      page,
      selectors: SELECTORS,
      vendorId: 'chatgpt',
      stateDir: os.tmpdir(),
      navigationTimeoutMs: 5_000
    });
    const progress = [];
    const realNow = Date.now;
    let fakeNow = 8_000_000;
    Date.now = () => { fakeNow += 1_000; return fakeNow; };
    try {
      const result = await controller.query({
        prompt: 'Question triggering replacement',
        modeIntent: 'none',
        timeoutMs: 600_000,
        durableObservation: true,
        onProgress: (p) => {
          if (p?.phase === 'waiting_for_response') inWaitPhase = true;
          progress.push(p);
        }
      });
      const debug = progress.filter((p) => p?.phase === 'response_received').at(-1)?.responseDebug || {};
      return { result, debug, navigations: page.navigations };
    } finally {
      Date.now = realNow;
    }
  };

  const ok = await runReplaced({ reloadedText: 'Clean final answer' });
  assert.equal(ok.result.text, 'Clean final answer', `debug=${JSON.stringify(ok.debug)} nav=${JSON.stringify(ok.navigations)}`);
  assert.equal(ok.debug.replacedReplyReload, 'reloaded');
  assert.equal(ok.navigations.length, 1);

  // Planted defect: if reloaded page shows unrelated text, controller keeps shown text and flags mismatch.
  const mismatch = await runReplaced({ reloadedText: 'Completely unrelated text' });
  assert.equal(mismatch.result.text, 'Truncated draft prefix\n\nClean final answer');
  assert.equal(mismatch.debug.replacedReplyReload, 'reloaded_reply_not_matched');
});

// 12. Stop-during-dispatch preserves monotonic `unknown` submission state (never resets to `not-submitted`).
test('migration proof: stop requested during send dispatch preserves unknown submission state', async () => {
  const recordedStates = [];
  let controller = null;
  const state = {
    promptText: '',
    generating: false,
    messages: [],
    onSend: () => {
      // Simulate stop arriving immediately as the send gesture dispatches.
      void controller.requestStop();
    }
  };
  const page = createChatGptVmPage({
    state,
    render: (s) => renderStandardChatPage(s)
  });
  controller = new ChatGPTController({
    page,
    selectors: SELECTORS,
    vendorId: 'chatgpt',
    stateDir: os.tmpdir()
  });

  await assert.rejects(
    () => controller.query({
      prompt: 'Prompt stopped mid-dispatch',
      modeIntent: 'none',
      timeoutMs: 10_000,
      recordSubmission: async (submissionState) => { recordedStates.push(submissionState); }
    }),
    (error) => {
      assert.equal(error?.message, 'query_aborted');
      assert.equal(error?.failureSubmission, 'unknown');
      return true;
    }
  );
  assert.ok(recordedStates.includes('unknown'), `expected unknown recorded before stop, got ${JSON.stringify(recordedStates)}`);
  assert.equal(recordedStates.includes('not-submitted'), false);
});
