import crypto from 'node:crypto';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateChatGptAnchor } from '../../chatgpt-compatibility-resolver.mjs';

export const EVALUATION_TERMINATION_TIMEOUT_MS = 5_000;

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function jitter(minMs, maxMs) {
  const min = Math.max(0, Number(minMs) || 0);
  const max = Math.max(min, Number(maxMs) || 0);
  return Math.floor(min + Math.random() * (max - min + 1));
}

export function clipText(value, max = 240) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 3))}...`;
}

export function chatSurfaceActivationError(surface, attempts = []) {
  const error = new Error('chat_surface_activation_failed');
  error.data = {
    reason: surface?.reason || 'chat_surface_unconfirmed',
    attempts,
    state: surface || null,
    hint: 'Agentify sends only on a ChatGPT surface (Chat or unified Work under ChatGPT mode, not Codex or legacy Composer-mode Work). Use a ChatGPT conversation or start a new one.'
  };
  return error;
}

function modeOptionLooksSelected({ ariaChecked, ariaSelected, ariaPressed, ariaCurrent, dataState } = {}) {
  const truthy = (value) => String(value ?? '').trim().toLowerCase() === 'true';
  const current = String(ariaCurrent ?? '').trim().toLowerCase();
  const state = String(dataState ?? '').trim().toLowerCase();
  return (
    truthy(ariaChecked) ||
    truthy(ariaSelected) ||
    truthy(ariaPressed) ||
    (current.length > 0 && current !== 'false') ||
    state === 'checked' ||
    state === 'active' ||
    state === 'on'
  );
}

function chatgptComposerSurface({ document, prompt, visible, isSelected }) {
  const groups = Array.from(document.querySelectorAll('[aria-label="Composer mode"]'));
  const group = groups.find(visible);
  const choices = group
    ? Array.from(group.querySelectorAll('button, [role="tab"], [role="switch"]')).filter(visible)
    : [];
  const name = (node) => String(node?.getAttribute?.('aria-label') || node?.textContent || '').trim().toLowerCase();
  const chat = choices.find((node) => name(node) === 'chat');
  const work = choices.find((node) => name(node) === 'work');
  const selected = (node) => isSelected({
    ariaPressed: node?.getAttribute?.('aria-pressed'),
    ariaChecked: node?.getAttribute?.('aria-checked'),
    ariaSelected: node?.getAttribute?.('aria-selected'),
    dataState: node?.getAttribute?.('data-state')
  });
  const labels = ['aria-label', 'placeholder'].map((attribute) => String(prompt?.getAttribute?.(attribute) || '').trim());
  const workComposer = labels.some((label) => /^work with chatgpt\b/i.test(label));
  const chatComposer = labels.some((label) => /^(ask|message) chatgpt$|^ask anything$/i.test(label));
  // As of ChatGPT web 2026-12-14 -> 2026-12-16 the composer has no Chat/Work
  // group (`[aria-label="Composer mode"]`). The sidebar header names the mode
  // instead ("Switch mode, current mode: ChatGPT", a menu of ChatGPT and
  // Codex), and stays in the DOM even when the sidebar is collapsed. Under
  // ChatGPT, Chat vs Work is determined by the 6-level Power slider: level 0
  // (Instant, gpt-6-2) labels existing threads "Ask ChatGPT", levels 1-5
  // (-wm work models: 6.2 Sol Medium/High, 6.3 Astra Light/Medium/Pro) label
  // existing threads "Work with ChatGPT", and a new project chat labels its
  // prompt "New chat in <project>". When the page has no Chat/Work group at
  // all and its mode is ChatGPT, all three labels are valid ChatGPT surfaces;
  // Codex or a legacy Work-only page without a ChatGPT header is still refused.
  const modePrefix = 'Switch mode, current mode:';
  const modeSwitches = Array.from(document.querySelectorAll(`button[aria-label^="${modePrefix}"]`));
  const modeSwitch = modeSwitches.find(visible) || modeSwitches[0] || null;
  const mode = (modeSwitch?.getAttribute?.('aria-label') || '').slice(modePrefix.length).trim().toLowerCase() || null;
  const unifiedChatGpt = mode === 'chatgpt' && !groups.length;
  const projectChatComposer = unifiedChatGpt && labels.some((label) => /^new chat in \S/i.test(label));
  const unifiedWorkComposer = unifiedChatGpt && workComposer;
  const seen = { mode, composerLabel: labels.find(Boolean) || null };
  if (chat && work) {
    const chatSelected = selected(chat);
    const workSelected = selected(work);
    if (!chatSelected && (workSelected || workComposer)) {
      const r = chat.getBoundingClientRect();
      return {
        active: false, action: 'pointer_chat_surface', reason: 'chat_surface_switch_required',
        rect: { x: r.x, y: r.y, w: r.width, h: r.height }, ...seen
      };
    }
    if (chatSelected && !workSelected && !workComposer) {
      return { active: true, action: 'none', reason: 'chat_surface_confirmed', surface: 'chat', ...seen };
    }
  } else if (unifiedWorkComposer) {
    return { active: true, action: 'none', reason: 'chat_surface_confirmed', surface: 'work', ...seen };
  } else if (workComposer || (!group && mode && mode !== 'chatgpt')) {
    return { active: false, action: 'none', reason: 'chat_surface_required', ...seen };
  } else if (!group && (chatComposer || projectChatComposer)) {
    return { active: true, action: 'none', reason: 'chat_surface_confirmed', surface: 'chat', ...seen };
  }
  return { active: false, action: 'none', reason: 'chat_surface_unconfirmed', ...seen };
}

// ChatGPT web observed 2026-10-10 clips long user turns until Show more is
// expanded. Read the expanded DOM; a preview is not a complete message.
async function expandChatGptUserMessages(nodes) {
  const buttons = nodes.flatMap((node) => Array.from(node.querySelectorAll?.('button[aria-expanded="false"]') || [])
    .filter((button) => button.getAttribute('aria-expanded') === 'false' &&
      String(button.textContent || '').trim().toLowerCase() === 'show more'));
  if (!buttons.length) return { ok: true, expanded: false };
  try {
    for (const button of buttons) button.click();
  } catch {
    return { ok: false, expanded: false };
  }
  const deadline = performance.now() + 1_000;
  while (buttons.some((button) => button.getAttribute('aria-expanded') !== 'true')) {
    if (performance.now() >= deadline || nodes.some((node) => node.isConnected === false)) return { ok: false, expanded: false };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { ok: nodes.every((node) => node.isConnected !== false), expanded: true };
}

export { expandChatGptUserMessages, modeOptionLooksSelected };

// Page code that reads the composer's surface. It expects `prompt` and `visible`
// in scope. Each script that chooses or submits a send runs it again, because
// the tab can leave ChatGPT after the last check, and another site's composer
// can carry a label that passes for ChatGPT's.
export const READ_CHAT_SURFACE_JS = `
      ${modeOptionLooksSelected.toString()}
      ${chatgptComposerSurface.toString()}
      const chatSurface = location.hostname === 'chatgpt.com'
        ? chatgptComposerSurface({ document, prompt, visible, isSelected: modeOptionLooksSelected })
        : { active: false, reason: 'page_not_on_chatgpt' };`;

// Stop controls already visible before a send are recorded by element, and
// later counted as this send's own only if they are new elements or carry a
// different data-testid or aria-label. A count baseline cannot tell them
// apart: as of the ChatGPT web app on 2026-11-18, a control matching the stop
// selector is visible on project pages before the send and gone after the
// route change to the new conversation, so a baseline of one hid the reply's
// own stop control and Pro answers were saved mid-stream.
const PRE_SEND_STOP_CONTROLS_KEY = '__agentifyPreSendStopControls';

function stopControlState(node) {
  return [node.getAttribute('data-testid') || '', node.getAttribute('aria-label') || ''].join('|');
}

// Page-script statement: record the visible stop controls in `stopNodes` under
// `token` before the send.
export function recordPreSendStopControlsScript(token) {
  return `try {
    const stopControlState = ${stopControlState.toString()};
    const states = new WeakMap();
    for (const n of stopNodes) states.set(n, stopControlState(n));
    window[${JSON.stringify(PRE_SEND_STOP_CONTROLS_KEY)}] = { token: ${JSON.stringify(token)}, states };
  } catch {}`;
}

// Page-script expression: how many visible stop controls in `stopNodes` were
// not on the page before the send recorded under `token`. With no record for
// that token (no token, or the document was replaced) every visible one
// counts: a missing baseline may make the wait run long, but must not hide the
// reply's own stop control and cut its answer.
export function freshStopCountScript(token) {
  if (!token) return 'stopNodes.length';
  return `(() => {
    const stopControlState = ${stopControlState.toString()};
    const baseline = window[${JSON.stringify(PRE_SEND_STOP_CONTROLS_KEY)}];
    const states = baseline && baseline.token === ${JSON.stringify(token)} ? baseline.states : null;
    if (!states) return stopNodes.length;
    return stopNodes.filter((n) => states.get(n) !== stopControlState(n)).length;
  })()`;
}

export const HOST_DOM_COLLECTION_HELPERS_JS = String.raw`
  const visible = (n) => {
    if (!n) return false;
    const r = n.getBoundingClientRect();
    const style = window.getComputedStyle(n);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const uniq = (nodes) => {
    const out = [];
    const seen = new Set();
    for (const n of nodes) {
      if (!n || seen.has(n)) continue;
      seen.add(n);
      out.push(n);
    }
    return out;
  };
  const queryAll = (sel) => {
    if (!sel) return [];
    try {
      return Array.from(document.querySelectorAll(sel));
    } catch {
      return [];
    }
  };
`;

// Shared page-script snippet defining `findChatGptPrompt()` across entry and
// send evaluations so prompt candidate discovery, editability filtering, and
// composer scoring stay in one place. Expects `visible` to be in scope unless
// `defineVisible: true` is passed.
export function buildFindChatGptPromptScript(promptSelector, { defineVisible = false } = {}) {
  const promptSel = JSON.stringify(promptSelector || '');
  return `${defineVisible ? `
  const visible = (n) => {
    if (!n) return false;
    const r = n.getBoundingClientRect();
    const style = window.getComputedStyle(n);
    return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };` : ''}
  const findChatGptPrompt = () => {
    const editable = (n) => {
      if (!n) return false;
      if (!visible(n)) return false;
      if (n.matches('textarea')) return !n.disabled && !n.readOnly;
      if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
      return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
    };
    const score = (n) => {
      const r = n.getBoundingClientRect();
      const label = [
        n.getAttribute('aria-label') || '',
        n.getAttribute('placeholder') || '',
        n.getAttribute('name') || '',
        n.getAttribute('id') || '',
        n.getAttribute('data-testid') || ''
      ].join(' ').toLowerCase();
      let s = 0;
      if (/prompt|message|ask|chat|query|input/.test(label)) s += 80;
      if (n.matches('textarea')) s += 50;
      if (n.isContentEditable || n.getAttribute('contenteditable') === 'true') s += 35;
      if (n.getAttribute('role') === 'textbox') s += 25;
      if (r.width >= 260 && r.height >= 26) s += 20;
      s += Math.min(180, Math.max(0, (r.width * r.height) / 2500));
      s += Math.max(0, r.y / 8);
      return s;
    };
    const base = ${promptSel} ? Array.from(document.querySelectorAll(${promptSel})) : [];
    const fallback = Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'));
    const seen = new Set();
    let best = null;
    let bestScore = -Infinity;
    for (const n of [...base, ...fallback]) {
      if (!n || seen.has(n)) continue;
      seen.add(n);
      if (!editable(n)) continue;
      const s = score(n);
      if (s > bestScore) {
        bestScore = s;
        best = n;
      }
    }
    return best;
  };`;
}

let nextPageTraceInstance = 0;

const PAGE_TRACE_EVAL_METHODS = new Set(['evaluate', 'evaluateDeepResearch']);
const PAGE_TRACE_INPUT_METHODS = new Set([
  'sendKey',
  'insertText',
  'moveMouse',
  'mouseDown',
  'mouseUp',
  'setFileInputFiles'
]);
const PAGE_TRACE_UUID_V4_RE = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/gi;
const PAGE_TRACE_EPOCH_MS_RE = /\b1[7-9]\d{11}\b/g;

function normalizeTraceTempPath(value) {
  if (typeof value !== 'string') return value;
  const roots = [os.tmpdir()];
  try {
    const realTmp = fsSync.realpathSync(os.tmpdir());
    if (realTmp && !roots.includes(realTmp)) roots.push(realTmp);
  } catch {}
  for (const root of roots) {
    const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
    if (value.startsWith(prefix)) {
      const rest = value.slice(prefix.length).split(path.sep);
      if (rest.length > 1) {
        rest[0] = rest[0].replace(/-[A-Za-z0-9]{6}$/, '-<tmp>');
      }
      return `<tmpdir>/${rest.join('/')}`;
    }
  }
  return value;
}

// Records ordered script hashes and input gestures per controller instance when
// AGENTIFY_PAGE_TRACE names an output file.
export function wrapPageForTrace(page, traceFile) {
  const instance = ++nextPageTraceInstance;
  const writeLine = (record) => {
    fsSync.appendFileSync(traceFile, `${JSON.stringify(record)}\n`, 'utf8');
  };
  writeLine({ instance, kind: 'init' });
  if (!page || typeof page !== 'object') return page;

  const uuids = new Map();
  const timestamps = new Map();
  const normalizeVolatile = (text) => String(text)
    .replace(PAGE_TRACE_UUID_V4_RE, (match) => {
      const key = match.toLowerCase();
      if (!uuids.has(key)) uuids.set(key, `<uuid:${uuids.size + 1}>`);
      return uuids.get(key);
    })
    .replace(PAGE_TRACE_EPOCH_MS_RE, (match) => {
      if (!timestamps.has(match)) timestamps.set(match, `<ts:${timestamps.size + 1}>`);
      return timestamps.get(match);
    });
  const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

  const proxy = new Proxy(page, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      if (PAGE_TRACE_EVAL_METHODS.has(prop)) {
        return function tracedEval(script, ...rest) {
          if (this === proxy) {
            if (typeof script === 'function') {
              const payload = `fn:${normalizeVolatile(script.toString())}\0${normalizeVolatile(JSON.stringify(rest))}`;
              writeLine({ instance, kind: 'eval', method: prop, form: 'function', digest: sha256(payload) });
            } else {
              const digest = sha256(normalizeVolatile(String(script)));
              const argsJson = rest.length ? normalizeVolatile(JSON.stringify(rest)) : null;
              writeLine({ instance, kind: 'eval', method: prop, form: 'string', digest, ...(argsJson ? { args: argsJson } : {}) });
            }
          }
          return Reflect.apply(value, target, [script, ...rest]);
        };
      }
      if (PAGE_TRACE_INPUT_METHODS.has(prop)) {
        return function tracedInput(...args) {
          if (this === proxy) {
            const tracedArgs = prop === 'setFileInputFiles' && Array.isArray(args[0])
              ? [args[0].map(normalizeTraceTempPath), ...args.slice(1)]
              : args;
            writeLine({ instance, kind: 'input', method: prop, args: normalizeVolatile(JSON.stringify(tracedArgs)) });
          }
          return Reflect.apply(value, target, args);
        };
      }
      return function forwardedMethod(...args) {
        return Reflect.apply(value, target, args);
      };
    }
  });
  return proxy;
}

export function chatGptStepRun(ctx) {
  return {
    get requested() { return ctx.core?.currentRun?.requested === true; },
    set preSendStopToken(value) { ctx.submission.preSendStopToken = value; },
    throwIfStopRequested: ctx.throwIfStopRequested,
    assertReplyLocation: ctx.options?.expectedConversationUrl ? ctx.assertPageScope : null,
    expectedAttachmentHashes: ctx.options?.expectedAttachmentHashes,
    progress: ctx.emitProgress,
    recordDispatchPossible: ctx.submission?.recordDispatchPossible,
    recordSubmissionObserved: ctx.submission?.recordSubmissionObserved
  };
}

// Wraps the browser page driven by one ChatGPT controller: script evaluation,
// pointer and keyboard gestures, deadline guards, and compatibility checks.
export class ChatGPTPage {
  #controller;
  #throwIfStopRequested;

  constructor(controller, { throwIfStopRequested = () => {} } = {}) {
    this.#controller = controller;
    this.#throwIfStopRequested = throwIfStopRequested;
    this.mouse = { x: 30, y: 30 };
    this.compatibilityTerminalAttempts = new Map();
  }

  get selectors() {
    return this.#controller.selectors;
  }

  get vendorId() {
    return this.#controller.vendorId;
  }

  get recipient() {
    return this.#controller.recipient;
  }

  get uiContract() {
    return this.#controller.uiContract;
  }

  get onCompatibilityObservation() {
    const fn = this.#controller.onCompatibilityObservation;
    return typeof fn === 'function' ? fn : null;
  }

  get compatibilityBackend() {
    return this.#controller.compatibilityBackend;
  }

  get captureHostTimeoutMs() {
    return this.#controller.captureHostTimeoutMs;
  }

  get navigationTimeoutMs() {
    return this.#controller.timings.navigationMs;
  }

  get responseSettlementTimeoutMs() {
    return this.#controller.responseSettlementTimeoutMs;
  }

  get raw() {
    return this.#controller.page;
  }

  transcriptDependencySelector(dependency, fallback = null) {
    const mappedSelector = this.uiContract?.profile?.exemptions
      ?.find((entry) => entry?.dependency === dependency)?.selector;
    if (typeof mappedSelector === 'string' && mappedSelector.trim()) return mappedSelector;
    return this.uiContract?.kind === 'chatgpt' ? null : fallback;
  }

  async eval(js, options) {
    const page = this.raw;
    return options !== undefined
      ? await page.evaluate(js, options)
      : await page.evaluate(js);
  }

  async evalCapture(js) {
    return await this.raw.evaluate(js);
  }

  async evalDeepResearch(js) {
    const page = this.raw;
    if (typeof page?.evaluateDeepResearch !== 'function') return null;
    return await page.evaluateDeepResearch(js);
  }

  async getUrl() {
    return await this.raw.getUrl();
  }

  async navigate(url) {
    return await this.#controller.navigate(url);
  }

  async sendKey(key, { modifiers = [] } = {}) {
    await this.raw.sendKey(key, { modifiers });
  }

  async trySendKey(key) {
    await this.raw?.sendKey?.(key).catch(() => {});
  }

  async insertText(text) {
    await this.raw.insertText(text);
  }

  async moveMouse(x, y) {
    await this.raw.moveMouse(x, y);
  }

  async mouseDown(x, y, options) {
    await this.raw.mouseDown(x, y, options);
  }

  async mouseUp(x, y, options) {
    await this.raw.mouseUp(x, y, options);
  }

  async setFileInputFiles(files) {
    await this.raw.setFileInputFiles(files);
  }

  async moveMouseTo(x, y, { throwIfStopRequested = null } = {}) {
    const checkStop = typeof throwIfStopRequested === 'function'
      ? throwIfStopRequested
      : this.#throwIfStopRequested;
    const from = { ...this.mouse };
    const steps = Math.max(6, Math.min(22, Math.floor(Math.hypot(x - from.x, y - from.y) / 35)));
    for (let i = 1; i <= steps; i++) {
      checkStop();
      const t = i / steps;
      const nx = Math.round(from.x + (x - from.x) * t + jitter(-2, 2));
      const ny = Math.round(from.y + (y - from.y) * t + jitter(-2, 2));
      await this.raw.moveMouse(nx, ny);
      await sleep(jitter(6, 18));
      this.mouse = { x: nx, y: ny };
    }
  }

  async clickAt(x, y, beforeInput = null, { throwIfStopRequested = null } = {}) {
    await this.moveMouseTo(x, y, { throwIfStopRequested });
    if (beforeInput) await beforeInput();
    await this.raw.mouseDown(x, y, { button: 'left', clickCount: 1 });
    try {
      await sleep(jitter(20, 60));
      if (beforeInput) await beforeInput();
    } catch (error) {
      // Release outside the viewport to cancel the pressed send button.
      await this.raw.moveMouse(-1, -1);
      this.mouse = { x: -1, y: -1 };
      await this.raw.mouseUp(-1, -1, { button: 'left', clickCount: 1 });
      throw error;
    }
    await this.raw.mouseUp(x, y, { button: 'left', clickCount: 1 });
  }

  async #settleCaptureTermination() {
    const page = this.raw;
    if (typeof page?.terminateEvaluation !== 'function') return;
    let terminationTimeoutId = null;
    try {
      await Promise.race([
        Promise.resolve().then(async () => await page.terminateEvaluation()).catch(() => false),
        new Promise((resolve) => {
          terminationTimeoutId = setTimeout(resolve, EVALUATION_TERMINATION_TIMEOUT_MS);
        })
      ]);
    } finally {
      if (terminationTimeoutId !== null) clearTimeout(terminationTimeoutId);
    }
  }

  async runCaptureWithHostDeadline(operation) {
    let timeoutId = null;
    let expired = false;
    let termination = Promise.resolve();
    const running = Promise.resolve().then(operation);
    const deadline = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        expired = true;
        this.#controller.quarantineExclusiveUntil(running);
        termination = this.#settleCaptureTermination();
        const error = new Error('conversation_capture_timeout');
        error.code = 'conversation_capture_timeout';
        reject(error);
      }, this.captureHostTimeoutMs);
    });
    try {
      const value = await Promise.race([running, deadline]);
      if (expired) {
        const error = new Error('conversation_capture_timeout');
        error.code = 'conversation_capture_timeout';
        throw error;
      }
      return value;
    } catch (error) {
      if (!expired) throw error;
      running.catch(() => {});
      await termination.catch(() => {});
      const timeout = new Error('conversation_capture_timeout');
      timeout.code = 'conversation_capture_timeout';
      throw timeout;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }

  async runResponseObservationWithDeadline(operation, timeoutMs, { terminateEvaluation = true } = {}) {
    let timeoutId = null;
    let expired = false;
    let termination = Promise.resolve();
    const running = Promise.resolve().then(operation);
    const deadlineMs = Math.max(1, Math.floor(Number(timeoutMs) || 1));
    const deadline = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        expired = true;
        this.#controller.quarantineExclusiveUntil(running);
        if (terminateEvaluation) termination = this.#settleCaptureTermination();
        const error = new Error('response_observation_deadline');
        error.code = 'response_observation_deadline';
        reject(error);
      }, deadlineMs);
    });
    try {
      const value = await Promise.race([running, deadline]);
      if (expired) {
        const error = new Error('response_observation_deadline');
        error.code = 'response_observation_deadline';
        throw error;
      }
      return value;
    } catch (error) {
      if (!expired) throw error;
      running.catch(() => {});
      await termination.catch(() => {});
      let settlementTimer = null;
      try {
        await Promise.race([
          running.catch(() => {}),
          new Promise((resolve) => {
            settlementTimer = setTimeout(resolve, this.responseSettlementTimeoutMs);
            settlementTimer.unref?.();
          })
        ]);
      } finally {
        if (settlementTimer !== null) clearTimeout(settlementTimer);
      }
      const timeout = new Error('response_observation_deadline');
      timeout.code = 'response_observation_deadline';
      throw timeout;
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
  }

  async recordCompatibilityObservation(observation) {
    if (this.recipient.kind === 'dot' && !String(observation?.capabilityId || '').startsWith('dot-')) {
      return { accepted: false, reason: 'dot-capability-required' };
    }
    const observer = this.onCompatibilityObservation;
    if (
      this.vendorId !== 'chatgpt' ||
      this.uiContract?.kind !== 'chatgpt' ||
      !observer
    ) {
      return { accepted: false, reason: 'not-chatgpt' };
    }
    try {
      const result = await observer.call(this.#controller, observation);
      return { accepted: result?.accepted !== false, result: result || null };
    } catch {
      return { accepted: false, reason: 'observation-sink-failed' };
    }
  }

  async finalizeCompatibilityTerminal(capabilityId, {
    attemptId = null,
    mode = null,
    status = 'satisfied',
    artifactCount = 0
  } = {}) {
    const pending = this.compatibilityTerminalAttempts.get(capabilityId);
    if (!pending || (attemptId && pending.attemptId !== attemptId) || (mode && pending.mode !== mode)) {
      return { accepted: false, reason: 'stale-terminal' };
    }
    const result = await this.recordCompatibilityObservation({
      schemaVersion: 1,
      observationId: crypto.randomUUID(),
      attemptId: pending.attemptId,
      observedAt: Date.now(),
      contractHash: this.uiContract.profile.contractHash,
      vendorId: 'chatgpt',
      backend: this.compatibilityBackend,
      capabilityId,
      kind: 'terminal',
      mode: pending.mode,
      status,
      artifactCount
    });
    if (result.accepted) this.compatibilityTerminalAttempts.delete(capabilityId);
    return result;
  }

  async runCompatibilityCapability(capabilityId, operation, {
    anchorId = null,
    postcondition = () => true,
    authoritativeTerminal = false,
    mapResult = null,
    // An anchor that only exists once the operation has produced it (the reply
    // a response observation waits for) is resolved after the operation.
    resolveAnchorAfterOperation = false
  } = {}) {
    if (typeof operation !== 'function') throw new Error('compatibility_operation_required');
    const contract = this.uiContract;
    if (
      this.vendorId !== 'chatgpt' ||
      contract?.kind !== 'chatgpt' ||
      !this.onCompatibilityObservation
    ) {
      return await operation();
    }
    const capability = contract.profile.capabilities.find(({ id }) => id === capabilityId);
    if (!capability) throw new Error(`unknown_chatgpt_capability:${capabilityId}`);
    const selectedAnchorId = anchorId || capability.anchorIds[0];
    const attemptId = crypto.randomUUID();
    const common = () => ({
      schemaVersion: 1,
      observationId: crypto.randomUUID(),
      attemptId,
      observedAt: Date.now(),
      contractHash: contract.profile.contractHash,
      vendorId: 'chatgpt',
      backend: this.compatibilityBackend
    });
    const resolveAnchor = async () => await evaluateChatGptAnchor({
      page: this.raw,
      uiContract: contract,
      anchorId: selectedAnchorId
    });
    let resolution = resolveAnchorAfterOperation ? null : await resolveAnchor();
    const emitResolution = async () => {
      if (resolution.kind === 'apparatus') {
        return await this.recordCompatibilityObservation({
          ...common(),
          kind: 'apparatus',
          stage: resolution.stage,
          verdict: 'incomplete',
          reasonCode: resolution.reasonCode
        });
      }
      if (resolution.status === 'resolved') {
        return await this.recordCompatibilityObservation({
          ...common(),
          capabilityId,
          kind: 'resolution',
          anchorId: resolution.anchorId,
          branchId: resolution.branchId,
          branchKind: resolution.branchKind,
          branchSource: resolution.branchSource,
          selectorHash: resolution.selectorHash,
          rolloutSignature: resolution.rolloutSignature
        });
      }
      return null;
    };
    const emitCapability = async (status, reasonCode) =>
      await this.recordCompatibilityObservation({
        ...common(),
        capabilityId,
        kind: 'capability',
        postconditionId: capability.postconditionId,
        status,
        reasonCode,
        rolloutSignature: resolution.rolloutSignature || contract.profile.contractHash
      });
    const emitTerminal = async (status) =>
      await this.recordCompatibilityObservation({
        ...common(),
        capabilityId,
        kind: 'terminal',
        mode: capability.terminalMode,
        status,
        artifactCount: 0
      });

    try {
      const operationResult = await operation();
      if (!resolution) resolution = await resolveAnchor();
      const result = typeof mapResult === 'function'
        ? await mapResult(operationResult, resolution)
        : operationResult;
      const behaviorPassed = !!(await postcondition(result));
      const resolutionStatus = resolution.kind === 'resolution' ? resolution.healthStatus : null;
      const status = !behaviorPassed || resolutionStatus === 'fail'
        ? 'fail'
        : resolutionStatus === 'degraded' ? 'degraded' : 'ok';
      const reasonCode = !behaviorPassed
        ? 'postcondition-failed'
        : resolutionStatus === 'fail' ? 'anchor-postcondition-failed'
          : resolutionStatus === 'degraded' ? 'legacy-branch' : 'postcondition-satisfied';
      if (resolution.kind !== 'apparatus') await emitResolution();
      await emitCapability(status, reasonCode);
      if (resolution.kind === 'apparatus') await emitResolution();
      if (authoritativeTerminal) await emitTerminal(behaviorPassed ? 'satisfied' : 'failed');
      if (capability.terminalMode === 'receipt-backed' || capability.terminalMode === 'artifact-backed') {
        this.compatibilityTerminalAttempts.set(capabilityId, { attemptId, mode: capability.terminalMode });
      }
      return result;
    } catch (error) {
      if (!resolution) resolution = await resolveAnchor();
      if (resolution.kind !== 'apparatus') await emitResolution();
      await emitCapability('fail', 'operation-failed');
      if (resolution.kind === 'apparatus') await emitResolution();
      if (authoritativeTerminal) await emitTerminal('failed');
      if (capability.terminalMode === 'receipt-backed' || capability.terminalMode === 'artifact-backed') {
        this.compatibilityTerminalAttempts.set(capabilityId, { attemptId, mode: capability.terminalMode });
      }
      throw error;
    }
  }
}
