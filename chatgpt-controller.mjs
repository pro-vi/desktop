import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeChatGptModeIntent, normalizeChatGptModelIntent } from './chatgpt-mode-intent.mjs';
import { locationFromConversationUrl, parseChatGptEntryTarget } from './providers/chatgpt/location.mjs';
import { parseChatGptRecipient, parseDotBinding, assertSameDotBinding, parseDotCursor, encodeDotCursor, parseDotMessageBatch } from './chatgpt-recipient.mjs';
import { dotPageScript, parseDotPageObservation } from './chatgpt-dot-ui.mjs';
import {
  identityFromOwnedLocation,
  providerConversationIdFromOwnedLocation
} from './conversation-identity.mjs';
import {
  downloadChatGptFileViaPage,
  revalidateChatGptFileDescriptor
} from './providers/chatgpt/artifacts.mjs';
import { modeIntentForResponseModeEvidence } from './providers/chatgpt/response-metadata.mjs';
import { ProviderCore } from './provider-core.mjs';
import { parsePickerRequest, pickerError } from './picker-contract.mjs';
import { createChatGptAdapter } from './providers/chatgpt/adapter.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  isChatGptWorkOnlyModelLabel
} from './providers/chatgpt/picker-v2.mjs';
import {
  ChatGPTPage,
  HOST_DOM_COLLECTION_HELPERS_JS,
  clipText,
  createControllerRun,
  createLiveRunView,
  freshStopCountScript,
  recordPreSendStopControlsScript,
  sleep
} from './providers/chatgpt/page.mjs';
import {
  assertChatBeforeSend,
  detectChallenge,
  ensureChat,
  ensureReady,
  navigateToNewDocument,
  prepareChatEntry,
  waitForPromptVisible
} from './providers/chatgpt/entry.mjs';
import {
  applyModeIntent,
  applyModelIntent,
  buildModeIntentProvenance,
  buildModelIntentProvenance
} from './providers/chatgpt/picker.mjs';
import {
  DEEP_RESEARCH_INLINE_SELECTION_SELECTOR,
  attachFiles,
  clickSend,
  focusPrompt,
  openComposerAction,
  readPromptDelivery,
  typePrompt,
  typePromptAfterInlineResearchSelection
} from './providers/chatgpt/send.mjs';
import {
  chatgptMessageId,
  chatgptMessageRole
} from './providers/chatgpt/message-identity.mjs';
import {
  captureChatGptConversationV2,
  captureConversation,
  captureConversationBundle,
  chatgptFileCardName,
  chatgptMessageArea,
  chatgptOlderHistoryLoading,
  chatgptStepMessageArea,
  inspectConversationRoute,
  readConversationText,
  readPageText
} from './providers/chatgpt/capture.mjs';
import {
  defaultReconcileGraceMs,
  extractConversationUrl,
  readAnswerMode,
  readLastAssistantState,
  waitForAssistantStable
} from './providers/chatgpt/wait.mjs';
import { stampRunFailure } from './run-failure.mjs';

export {
  chatgptFileCardName,
  chatgptMessageArea,
  chatgptMessageId,
  chatgptMessageRole,
  chatgptOlderHistoryLoading,
  chatgptStepMessageArea,
  defaultReconcileGraceMs,
  freshStopCountScript,
  recordPreSendStopControlsScript
};

async function removeOwnedDownloadFile(outDir, filePath) {
  const root = path.resolve(String(outDir || ''));
  const candidate = path.resolve(String(filePath || ''));
  const relative = path.relative(root, candidate);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return false;
  await fs.rm(candidate, { force: true }).catch(() => {});
  return true;
}

function buildResearchMeta({ activated = false, error = null, tabId = null, conversationUrl = null, debug = null } = {}) {
  return {
    activation: {
      requested: true,
      activated: !!activated,
      error: error ? String(error) : null,
      tabId: tabId || null,
      conversationUrl: conversationUrl || null,
      debug: debug && typeof debug === 'object' ? safeClone(debug) : null
    }
  };
}

function safeClone(value) {
  return globalThis.structuredClone
    ? globalThis.structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

const NESTED_DOM_COLLECTION_HELPERS_JS = String.raw`
  const visible = (n) => {
    if (!n) return false;
    const r = n.getBoundingClientRect();
    const style = d.defaultView?.getComputedStyle?.(n);
    return r.width > 0 && r.height > 0 && style && style.visibility !== 'hidden' && style.display !== 'none';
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
      return Array.from(d.querySelectorAll(sel));
    } catch {
      return [];
    }
  };
`;

class Mutex {
  #p = Promise.resolve();
  async run(fn) {
    const start = this.#p;
    let release;
    this.#p = new Promise((r) => (release = r));
    await start;
    try {
      return await fn();
    } finally {
      release();
    }
  }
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
function wrapPageForTrace(page, traceFile) {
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

export class ChatGPTController {
  #chatPage;

  constructor({
    page,
    selectors,
    onBlocked,
    onUnblocked,
    stateDir,
    vendorId = null,
    vendorName = null,
    profileNamespace = 'profile-main',
    recipient = undefined,
    uiContract = null,
    onCompatibilityObservation = null,
    compatibilityBackend = 'electron',
    captureHostTimeoutMs = 330_000,
    navigationTimeoutMs = 30_000,
    responseSettlementTimeoutMs = 5_000,
    submitReadyTimeoutMs = 180_000,
    modeReadRetryDelayMs = 2_000
  }) {
    const traceFile = process.env.AGENTIFY_PAGE_TRACE;
    this.page = traceFile ? wrapPageForTrace(page, traceFile) : page;
    this.selectors = selectors;
    this.vendorId = vendorId;
    this.vendorName = vendorName;
    this.profileNamespace = typeof profileNamespace === 'string' && profileNamespace.trim()
      ? profileNamespace.trim()
      : 'profile-main';
    const parsedRecipient = parseChatGptRecipient(recipient);
    if (parsedRecipient.kind === 'dot' && vendorId !== 'chatgpt') throw new Error('recipient_conflict');
    Object.defineProperty(this, 'recipient', { value: parsedRecipient, enumerable: true });
    this.uiContract = uiContract;
    this.onCompatibilityObservation =
      typeof onCompatibilityObservation === 'function' ? onCompatibilityObservation : null;
    this.compatibilityBackend = compatibilityBackend === 'chrome-cdp' ? 'chrome-cdp' : 'electron';
    const parsedCaptureHostTimeoutMs = Math.floor(Number(captureHostTimeoutMs));
    this.captureHostTimeoutMs = Number.isSafeInteger(parsedCaptureHostTimeoutMs) &&
      parsedCaptureHostTimeoutMs >= 1 && parsedCaptureHostTimeoutMs <= 10 * 60_000
      ? parsedCaptureHostTimeoutMs
      : 330_000;
    const parsedNavigationTimeoutMs = Math.floor(Number(navigationTimeoutMs));
    this.navigationTimeoutMs = Number.isSafeInteger(parsedNavigationTimeoutMs) &&
      parsedNavigationTimeoutMs >= 1 && parsedNavigationTimeoutMs <= 5 * 60_000
      ? parsedNavigationTimeoutMs
      : 30_000;
    const parsedResponseSettlementTimeoutMs = Math.floor(Number(responseSettlementTimeoutMs));
    this.responseSettlementTimeoutMs = Number.isSafeInteger(parsedResponseSettlementTimeoutMs) &&
      parsedResponseSettlementTimeoutMs >= 1 && parsedResponseSettlementTimeoutMs <= 30_000
      ? parsedResponseSettlementTimeoutMs
      : 5_000;
    const parsedSubmitReadyTimeoutMs = Math.floor(Number(submitReadyTimeoutMs));
    this.submitReadyTimeoutMs = Number.isSafeInteger(parsedSubmitReadyTimeoutMs) &&
      parsedSubmitReadyTimeoutMs >= 1 && parsedSubmitReadyTimeoutMs <= 10 * 60_000
      ? parsedSubmitReadyTimeoutMs
      : 180_000;
    this.modeReadRetryDelayMs = modeReadRetryDelayMs;
    this.onBlocked = onBlocked;
    this.onUnblocked = onUnblocked;
    this.stateDir = stateDir;
    this.mutex = new Mutex();
    this.exclusiveQuarantine = null;
    this.blocked = false;
    this.blockedKind = null;
    this.serverId = null;
    this.currentRun = null;
    this.#chatPage = new ChatGPTPage(this, {
      throwIfStopRequested: () => this.#throwIfStopRequested()
    });
    this.compatibilityTerminalAttempts = this.#chatPage.compatibilityTerminalAttempts;
    this.adapter = createChatGptAdapter({ chatPage: this.#chatPage, controller: this });
    this.core = new ProviderCore({
      page: this.page,
      adapter: this.adapter,
      vendorId: this.vendorId || 'chatgpt',
      vendorName: this.vendorName || 'ChatGPT',
      profileNamespace: this.profileNamespace,
      onBlocked: this.onBlocked,
      onUnblocked: this.onUnblocked
    });
  }

  hasCapability(name) {
    return this.core.hasCapability(name);
  }

  async listProviderOptions(options = {}) {
    return await this.core.listProviderOptions(options);
  }

  async recordCompatibilityObservation(observation) {
    return await this.#chatPage.recordCompatibilityObservation(observation);
  }

  async finalizeCompatibilityTerminal(capabilityId, options) {
    return await this.#chatPage.finalizeCompatibilityTerminal(capabilityId, options);
  }

  async runCompatibilityCapability(capabilityId, operation, options) {
    return await this.#chatPage.runCompatibilityCapability(capabilityId, operation, options);
  }

  async runExclusive(fn) {
    return await this.mutex.run(async () => {
      if (this.exclusiveQuarantine !== null) {
        const error = new Error('tab_busy');
        error.code = 'tab_busy';
        throw error;
      }
      return await fn();
    });
  }

  quarantineExclusiveUntil(operation) {
    const settling = Promise.resolve(operation).then(
      () => undefined,
      () => undefined
    );
    const prior = this.exclusiveQuarantine;
    const quarantine = prior === null
      ? settling
      : Promise.all([prior, settling]).then(() => undefined);
    this.exclusiveQuarantine = quarantine;
    void quarantine.finally(() => {
      if (this.exclusiveQuarantine === quarantine) this.exclusiveQuarantine = null;
    });
  }

  async navigate(url) {
    return await this.#chatPage.navigate(url);
  }

  #blockedState() {
    const controller = this;
    return {
      get blocked() { return controller.blocked; },
      set blocked(value) { controller.blocked = value; },
      get blockedKind() { return controller.blockedKind; },
      set blockedKind(value) { controller.blockedKind = value; },
      get onBlocked() { return controller.onBlocked; },
      get onUnblocked() { return controller.onUnblocked; }
    };
  }

  async prepareChatEntry(options = {}) {
    return await prepareChatEntry(this.#chatPage, this.#stepRun(), this.#blockedState(), {
      ...options,
      ensureReady: (readyOptions) => this.ensureReady(readyOptions)
    });
  }

  async #navigateToNewDocument(url, deadline) {
    return await navigateToNewDocument(this.#chatPage, url, deadline);
  }

  async #eval(js, options) {
    return await this.#chatPage.eval(js, options);
  }

  async readAnswerMode(options = {}) {
    return await readAnswerMode(this.#chatPage, this.#stepRun(), {
      ...options,
      modeReadRetryDelayMs: this.modeReadRetryDelayMs
    });
  }

  async #evalDeepResearch(js) {
    return await this.#chatPage.evalDeepResearch(js);
  }

  async #readDeepResearchText({ maxChars = 200_000 } = {}) {
    const text = await this.#evalDeepResearch(`(() => {
      const cap = ${maxChars};
      const clean = (s) => String(s || '').replace(/\\u0000/g, '').replace(/\\s+\\n/g, '\\n').trim();
      const rootFrame = document.querySelector('#root');
      const d = rootFrame?.contentDocument || document;
      const root = rootFrame?.contentDocument
        ? (d.body || d.documentElement)
        : (rootFrame || d.body || d.documentElement);
      let txt = clean(root?.innerText) || clean(d.body?.innerText) || clean(d.documentElement?.innerText);
      if (!txt) txt = clean(root?.textContent) || clean(d.body?.textContent) || clean(d.documentElement?.textContent);
      return txt.slice(0, cap);
    })()`);
    return String(text || '');
  }

  #stepRun() {
    const active = this.currentRun;
    if (
      active &&
      typeof active.progress === 'function' &&
      typeof active.throwIfStopRequested === 'function'
    ) {
      return active;
    }
    return createLiveRunView(() => this.currentRun, {
      progress: async (patch) => await this.#emitProgress(patch),
      throwIfStopRequested: () => this.#throwIfStopRequested()
    });
  }

  async #emitProgress(patch) {
    if (typeof this.currentRun?.progress === 'function') {
      await this.currentRun.progress(patch);
      return;
    }
    if (!this.currentRun?.onProgress || !patch || typeof patch !== 'object') return;
    try {
      await this.currentRun.onProgress({ ...patch });
    } catch {}
  }

  async getUrl() {
    return await this.#chatPage.getUrl();
  }

  async runDotPageOperation(options = {}) {
    if (this.recipient.kind !== 'dot') throw new Error('recipient_conflict');
    return parseDotPageObservation(await this.#eval(dotPageScript(options)), { binding: options.binding || this.dotBinding || null });
  }

  async inspectDotBinding() {
    return (await this.runDotPageOperation()).binding;
  }

  async prepareDotEntry({ recipient = this.recipient, dotBinding = null, timeoutMs = 30_000 } = {}) {
    const requested = parseChatGptRecipient(recipient);
    if (requested.kind !== 'dot' || this.recipient.kind !== 'dot') throw new Error('recipient_conflict');
    const expected = dotBinding ? parseDotBinding(dotBinding) : this.dotBinding || null;
    const url = expected?.dotUrl || requested.dotUrl || 'https://chatgpt.com/';
    const current = await this.getUrl();
    if (current !== url) await this.navigate(url);
    const deadline = Date.now() + timeoutMs;
    let opened = !!expected || !!requested.dotUrl;
    let lastUnconfirmed;
    while (Date.now() < deadline) {
      this.#throwIfStopRequested();
      if (!opened) {
        const entry = await this.#eval(dotPageScript({ action: 'open' }));
        opened = entry?.state === 'opening';
        if (!opened) {
          try { parseDotPageObservation(entry); } catch (error) {
            if (error.message !== 'dot_binding_unconfirmed') throw error;
            lastUnconfirmed = error;
          }
        }
      }
      if (opened) {
        try {
          const observation = await this.runDotPageOperation({ binding: expected });
          if (expected) assertSameDotBinding(expected, observation.binding);
          if (requested.dotUrl) {
            const requestedPath = new URL(requested.dotUrl).pathname;
            if (requestedPath !== new URL(observation.binding.dotUrl).pathname && requestedPath !== `/dots/${encodeURIComponent(observation.binding.conversationId)}`) {
              const error = new Error('dot_binding_mismatch');
              error.data = { mismatchedFields: ['dotUrl'] };
              throw error;
            }
          }
          this.dotBinding = observation.binding;
          return observation.binding;
        } catch (error) {
          if (error.message !== 'dot_binding_unconfirmed') throw error;
          lastUnconfirmed = error;
        }
      }
      await sleep(200);
    }
    throw lastUnconfirmed || new Error('dot_binding_unconfirmed');
  }

  async readDotMessages({ after = undefined, limit = 32, maxChars = 20_000, binding = this.dotBinding } = {}) {
    if (!binding) throw new Error('dot_binding_unconfirmed');
    const cursor = after === undefined ? null : parseDotCursor(after);
    if (cursor) assertSameDotBinding(cursor.binding, binding);
    let observation;
    const deadline = Date.now() + 2_000;
    while (true) {
      try {
        observation = await this.runDotPageOperation({ action: 'read', binding, ...(cursor ? { after: cursor.messageId } : {}), limit, maxChars });
        break;
      } catch (error) {
        if (error.message !== 'dot_cursor_unavailable' || !cursor || Date.now() >= deadline) throw error;
        await this.runDotPageOperation({ action: 'history', binding });
        await sleep(200);
      }
    }
    const messages = observation.received;
    if (!Array.isArray(messages)) throw new Error('dot_binding_unconfirmed');
    const unconfirmed = new Set(observation.unconfirmedRequestIds);
    const last = messages.at(-1)?.id ?? cursor?.messageId ?? observation.messages.filter((message) => message.deliveryState === '' && !message.deleted && !unconfirmed.has(message.requestId || message.id)).at(-1)?.id ?? null;
    return parseDotMessageBatch({ binding: observation.binding, messages, cursor: !messages.length && after !== undefined ? after : encodeDotCursor(observation.binding, last), hasMore: observation.hasMore });
  }

  async talkDot({ text, binding, timeoutMs = 30_000, recordDotSubmission, recordDotCursor } = {}) {
    if (this.recipient.kind !== 'dot') throw new Error('recipient_conflict');
    if (typeof text !== 'string' || !text.trim() || text.length > 200_000) throw new Error('invalid_dot_request');
    if (typeof recordDotSubmission !== 'function' || typeof recordDotCursor !== 'function') throw new Error('invalid_dot_submission');
    const run = createControllerRun({ kind: 'send', step: 'send' });
    this.currentRun = run;
    try {
      this.#throwIfStopRequested();
      const before = await this.runDotPageOperation({ binding });
      if (before.draftChars !== 0 || before.uploadCount !== 0) throw new Error('dot_draft_conflict');
      if (before.historyAfter !== null) throw new Error('dot_cursor_unavailable');
      const unconfirmed = new Set(before.unconfirmedRequestIds);
      const canonical = before.messages.filter((message) => message.deliveryState === '' && !unconfirmed.has(message.requestId || message.id));
      if (canonical.length !== before.messages.length) throw new Error('dot_delivery_unconfirmed');
      const cursor = encodeDotCursor(before.binding, canonical.at(-1)?.id ?? null);
      await recordDotCursor(cursor);
      const requestId = crypto.randomUUID();
      await recordDotSubmission({ state: 'unknown', userMessageId: null, requestId });
      this.#throwIfStopRequested();
      const submitted = await this.runDotPageOperation({ action: 'submit', binding: before.binding, text, requestId });
      if (submitted.submitted !== true) throw new Error('dot_delivery_unconfirmed');
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        this.#throwIfStopRequested();
        const observation = await this.runDotPageOperation({ binding: before.binding });
        const matches = observation.messages.filter((message) => message.direction === 'outgoing' && message.requestId === requestId);
        if (matches.length > 1) throw new Error('dot_delivery_unconfirmed');
        const accepted = matches[0];
        if (accepted && accepted.id !== requestId && accepted.deliveryState === '' && !observation.unconfirmedRequestIds.includes(requestId)) {
          await recordDotSubmission({ state: 'submitted', userMessageId: accepted.id, requestId });
          return { userMessageId: accepted.id, cursor };
        }
        await sleep(200);
      }
      throw new Error('dot_delivery_unconfirmed');
    } catch (error) {
      // http-api.mjs takes this run's submission from its saved checkpoint.
      throw stampRunFailure(error, run);
    } finally {
      this.currentRun = null;
    }
  }

  #transcriptDependencySelector(dependency, fallback = null) {
    return this.#chatPage.transcriptDependencySelector(dependency, fallback);
  }

  async inspectConversationRoute() {
    return await inspectConversationRoute(this.#chatPage);
  }

  async readPageText(options = {}) {
    return await readPageText(this.#chatPage, {
      ...options,
      readDeepResearchText: (readOptions) => this.#readDeepResearchText(readOptions)
    });
  }

  async captureConversation(options = {}) {
    if (options?.v2 || options?.preferBackend) {
      return await this.core.captureConversation({ ...options, alreadyExclusive: true });
    }
    return await captureConversation(this.#chatPage, options);
  }

  async #captureConversationBundle(options = {}) {
    return await captureConversationBundle(this.#chatPage, options);
  }

  async readConversationText(options = {}) {
    return await readConversationText(this.#chatPage, options);
  }

  async #locateConversationArtifactTarget(descriptor, { timeoutMs = 20_000 } = {}) {
    const messageSelector = this.#transcriptDependencySelector(
      'transcript-message',
      '[data-message-author-role]'
    );
    const ownerSelector = this.#transcriptDependencySelector(
      'transcript-message-id',
      '[data-message-id]'
    );
    const turnOrdinalSelector = this.#transcriptDependencySelector(
      'transcript-turn-ordinal',
      '[data-testid^="conversation-turn-"]'
    );
    const artifactDownloadSelector = this.#transcriptDependencySelector(
      'conversation-artifact-download-button',
      'button[aria-label="Download file"]'
    );
    const artifactNamedButtonSelector = this.#transcriptDependencySelector(
      'conversation-artifact-named-button',
      'button[aria-label]'
    );
    if (
      !messageSelector ||
      !ownerSelector ||
      !turnOrdinalSelector ||
      !artifactDownloadSelector ||
      !artifactNamedButtonSelector
    ) return { status: 'capture_unavailable' };
    const cap = Math.max(1_000, Math.min(60_000, Math.floor(Number(timeoutMs) || 20_000)));
    return await this.#eval(`(async () => {
      const operation = 'locate-conversation-artifact';
      const target = ${JSON.stringify(descriptor)};
      const messageSelector = ${JSON.stringify(messageSelector)};
      const ownerSelector = ${JSON.stringify(ownerSelector)};
      const turnOrdinalSelector = ${JSON.stringify(turnOrdinalSelector)};
      const artifactDownloadSelector = ${JSON.stringify(artifactDownloadSelector)};
      const artifactNamedButtonSelector = ${JSON.stringify(artifactNamedButtonSelector)};
      const deadline = performance.now() + ${cap};
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const messageRole = ${chatgptMessageRole.toString()};
      const providerMessageId = ${chatgptMessageId.toString()};
      const cardName = ${chatgptFileCardName.toString()};
      const messageAreaFor = ${chatgptMessageArea.toString()};
      const stepArea = ${chatgptStepMessageArea.toString()};
      const olderHistoryLoadingIn = ${chatgptOlderHistoryLoading.toString()};
      // The search-unit markup has no turn ordinals: a card is found by its
      // message id, and the column-reverse message area is stepped, not
      // scrolled from a top at scrollTop 0.
      const searchUnitMarkup = document.querySelector?.('[data-chatgpt-search-unit-key]') != null &&
        document.querySelector?.(turnOrdinalSelector) == null;
      const served = (node) => {
        if (!node || node.isConnected === false || node.hidden === true) return false;
        if (node.getAttribute?.('aria-hidden') === 'true' || node.hasAttribute?.('inert')) return false;
        if (node.closest?.('[aria-hidden="true"], [inert]')) return false;
        try {
          const style = window.getComputedStyle?.(node);
          return style?.display !== 'none' && style?.visibility !== 'hidden' &&
            style?.visibility !== 'collapse' && style?.contentVisibility !== 'hidden';
        } catch {
          return false;
        }
      };
      const turnOrdinal = (owner) => {
        const matched = /^conversation-turn-(\d+)$/.exec(owner?.getAttribute?.('data-testid') || '');
        return matched ? Number(matched[1]) : null;
      };
      const messageId = (node) => providerMessageId(node, ownerSelector) || null;
      const isAssistant = (node) => String(messageRole(node) || '').trim().toLowerCase() === 'assistant';
      const messagesIn = (owner) => {
        const nodes = Array.from(owner?.querySelectorAll?.(messageSelector) || []);
        if (owner?.matches?.(messageSelector)) nodes.unshift(owner);
        return [...new Set(nodes)];
      };
      const artifactName = (scopeNode, downloadButton) => {
        let container = downloadButton?.parentElement || null;
        let depth = 0;
        while (container && container !== scopeNode && depth < 8) {
          const candidates = Array.from(container.querySelectorAll?.(artifactNamedButtonSelector) || [])
            .filter((candidate) => candidate !== downloadButton && served(candidate))
            .filter((candidate) => String(candidate.getAttribute?.('aria-label') || '').trim() !== 'Download file');
          if (candidates.length === 1) return cardName(candidates[0].getAttribute?.('aria-label'), container);
          if (candidates.length > 1) return null;
          container = container.parentElement;
          depth += 1;
        }
        return null;
      };
      const scrollParentFor = (node) => {
        let current = node?.parentElement || null;
        while (current) {
          try {
            const style = window.getComputedStyle?.(current);
            if (/(auto|scroll)/.test(String(style?.overflowY || '')) && current.scrollHeight > current.clientHeight) {
              return current;
            }
          } catch {}
          current = current.parentElement;
        }
        return document.scrollingElement || document.documentElement;
      };
      let quietPasses = 0;
      let searchDirection = 'up';
      while (performance.now() < deadline) {
        const owners = Array.from(document.querySelectorAll(turnOrdinalSelector)).filter(served);
        const exactMessages = Array.from(document.querySelectorAll(messageSelector))
          .filter(served)
          .filter(isAssistant)
          .filter((node) => messageId(node) === target.providerMessageId);
        if (exactMessages.length > 1) return { status: 'capture_unavailable' };
        const exactOwner = (searchUnitMarkup ? exactMessages[0] : null) ||
          exactMessages[0]?.closest?.(turnOrdinalSelector) ||
          owners.find((owner) => turnOrdinal(owner) === target.providerTurnIndex) || null;
        if (exactOwner) {
          const matchingMessages = (exactMessages.length ? exactMessages : messagesIn(exactOwner))
            .filter(served)
            .filter(isAssistant)
            .filter((node) => messageId(node) === target.providerMessageId);
          if (matchingMessages.length !== 1) return { status: 'capture_unavailable' };
          const downloads = Array.from(exactOwner.querySelectorAll?.(artifactDownloadSelector) || []).filter(served);
          const button = downloads[target.occurrenceWithinMessage] || null;
          if (!button) return { status: 'capture_unavailable' };
          const name = artifactName(exactOwner, button);
          if (name !== target.name) return { status: 'name_mismatch' };
          button.scrollIntoView?.({ block: 'center', inline: 'center' });
          await wait(80);
          const rectangle = button.getBoundingClientRect?.();
          if (
            Number(rectangle?.width || 0) > 0 &&
            Number(rectangle?.height || 0) > 0
          ) {
            return {
              status: 'found',
              x: rectangle.left + rectangle.width / 2,
              y: rectangle.top + rectangle.height / 2
            };
          }
        }
        if (searchUnitMarkup) {
          // Search every served window: up to the top, then down to the bottom.
          const nodes = Array.from(document.querySelectorAll(messageSelector));
          const area = messageAreaFor(nodes);
          const edge = searchDirection === 'up' ? nodes[0] : nodes[nodes.length - 1];
          const moved = stepArea(area, edge, searchDirection);
          await wait(200);
          if (moved) {
            quietPasses = 0;
            continue;
          }
          if (searchDirection === 'up' && olderHistoryLoadingIn(area, nodes[0])) {
            quietPasses = 0;
            await wait(300);
            continue;
          }
          quietPasses += 1;
          if (quietPasses >= 3) {
            if (searchDirection === 'down') return { status: 'not_found' };
            searchDirection = 'down';
            quietPasses = 0;
          }
          continue;
        }
        const ordinals = owners.map(turnOrdinal).filter(Number.isSafeInteger).sort((left, right) => left - right);
        const scroller = scrollParentFor(exactOwner || owners[0] || document.body);
        if (!scroller) return { status: 'capture_unavailable' };
        const before = Number(scroller.scrollTop || 0);
        const maximum = Math.max(0, Number(scroller.scrollHeight || 0) - Number(scroller.clientHeight || 0));
        const step = Math.max(240, Math.floor(Number(scroller.clientHeight || 0) * 0.8));
        const shouldMoveUp = ordinals.length === 0 || target.providerTurnIndex < ordinals[0];
        const next = shouldMoveUp
          ? Math.max(0, before - step)
          : Math.min(maximum, before + step);
        scroller.scrollTop = next;
        await wait(140);
        const after = Number(scroller.scrollTop || 0);
        quietPasses = Math.abs(after - before) < 0.5 ? quietPasses + 1 : 0;
        if (quietPasses >= 4) return { status: 'not_found' };
      }
      return { status: 'capture_unavailable' };
    })()`);
  }

  async downloadConversationArtifacts({
    artifactKeys = [],
    maxFiles = 6,
    maxBytesPerFile = 100 * 1024 * 1024,
    timeoutMs = 20_000,
    profileScopeId = null,
    outDir = path.join(this.stateDir, 'downloads')
  } = {}) {
    const keys = Array.from(artifactKeys, String).slice(0, Math.max(0, Number(maxFiles) || 0));
    if (!keys.length) return [];
    let target;
    try {
      target = parseChatGptEntryTarget(await this.getUrl());
      if (target?.kind !== 'canonical-conversation') throw new Error('not_canonical');
    } catch {
      return keys.map((artifactKey) => ({ status: 'conversation_changed', artifactKey }));
    }
    const ownedLocation = locationFromConversationUrl(target.chatUrl);
    const providerConversationId = providerConversationIdFromOwnedLocation(ownedLocation);

    const v2Keys = keys.filter((k) => k.startsWith('ca2_'));
    const v1Keys = keys.filter((k) => !k.startsWith('ca2_'));
    const outcomeByKey = new Map();

    if (v2Keys.length > 0) {
      const effectiveProfileScopeId = typeof profileScopeId === 'string' && profileScopeId.trim()
        ? profileScopeId.trim()
        : this.profileNamespace || 'profile-main';
      const identity = identityFromOwnedLocation(effectiveProfileScopeId, ownedLocation);
      const liveCapture = await captureChatGptConversationV2(this.#chatPage, {
        mode: 'full',
        identity,
        preferBackend: true,
        maxCaptureBytes: 16 * 1024 * 1024,
        timeoutMs
      }).catch(() => null);
      const liveTurns = Array.isArray(liveCapture?.turns) ? liveCapture.turns : [];
      for (const artifactKey of v2Keys) {
        if (liveTurns.length === 0) {
          outcomeByKey.set(artifactKey, { status: 'download_failed', artifactKey, reason: 'capture_unavailable' });
          continue;
        }
        let matched;
        try {
          matched = revalidateChatGptFileDescriptor({
            requestedKey: artifactKey,
            expectedIdentity: identity,
            liveIdentity: identity,
            liveTurns
          });
        } catch (err) {
          const code = err?.code || err?.message;
          outcomeByKey.set(
            artifactKey,
            code === 'conversation_changed' || code === 'conversation_scope_mismatch'
              ? { status: 'conversation_changed', artifactKey }
              : { status: 'not_found', artifactKey }
          );
          continue;
        }
        const desc = matched.descriptor;
        if (desc.downloadStatus === 'unavailable_on_provider') {
          outcomeByKey.set(artifactKey, { status: 'download_failed', artifactKey, reason: 'download_unavailable' });
          continue;
        }
        const saved = await downloadChatGptFileViaPage(this.page, {
          assetId: desc.providerAssetId,
          conversationId: providerConversationId,
          fileName: desc.name,
          mime: desc.mime,
          outDir,
          maxBytesPerFile,
          timeoutMs
        });
        let postConvId = null;
        try {
          const postTarget = parseChatGptEntryTarget(await this.getUrl());
          if (postTarget?.kind === 'canonical-conversation') {
            postConvId = providerConversationIdFromOwnedLocation(locationFromConversationUrl(postTarget.chatUrl));
          }
        } catch {}
        if (postConvId !== providerConversationId) {
          if (saved?.path) await removeOwnedDownloadFile(outDir, saved.path).catch(() => {});
          outcomeByKey.set(artifactKey, { status: 'conversation_changed', artifactKey });
          continue;
        }
        if (!saved?.ok) {
          if (saved?.reason === 'size_limit_exceeded') {
            outcomeByKey.set(artifactKey, { status: 'size_limit_exceeded', artifactKey, maxBytes: saved.maxBytes || maxBytesPerFile });
          } else {
            outcomeByKey.set(artifactKey, { status: 'download_failed', artifactKey, reason: saved?.reason || 'download_unavailable' });
          }
          continue;
        }
        const providerMessageId = matched.turnId.startsWith('provider:')
          ? matched.turnId.slice('provider:'.length)
          : null;
        outcomeByKey.set(artifactKey, {
          status: 'downloaded',
          artifactKey,
          filePath: saved.path,
          originalName: desc.name,
          mime: saved.mime || desc.mime || null,
          bytes: saved.bytes,
          sha256: saved.sha256,
          provenance: {
            schemaVersion: 2,
            artifactKey,
            conversationUrl: target.chatUrl,
            provider: identity.provider,
            profileScopeId: identity.profileScopeId,
            providerConversationId,
            turnId: matched.turnId,
            providerMessageId,
            providerTurnIndex: matched.turnIndex,
            ...(matched.exchangeId ? { exchangeId: matched.exchangeId } : {}),
            ownership: desc.ownership,
            occurrenceWithinMessage: desc.occurrenceWithinMessage,
            assetFingerprint: desc.assetFingerprint,
            name: desc.name,
            kind: desc.kind
          }
        });
      }
      if (v1Keys.length === 0) {
        return keys.map((k) => outcomeByKey.get(k) || { status: 'not_found', artifactKey: k });
      }
    }

    const bundle = await this.#captureConversationBundle({
      maxCaptureBytes: 16 * 1024 * 1024,
      providerConversationId
    });
    if (bundle.artifactInventory.status !== 'complete') {
      return keys.map((artifactKey) => outcomeByKey.get(artifactKey) || ({
        status: 'download_failed',
        artifactKey,
        reason: 'capture_unavailable'
      }));
    }
    const descriptorByKey = new Map(
      bundle.artifactInventory.items.map((descriptor) => [descriptor.artifactKey, descriptor])
    );
    const outcomes = [];
    for (const artifactKey of v1Keys) {
      const descriptor = descriptorByKey.get(artifactKey);
      if (!descriptor) {
        outcomes.push({ status: 'not_found', artifactKey });
        continue;
      }
      const firstTarget = await this.#locateConversationArtifactTarget(descriptor, { timeoutMs });
      if (firstTarget?.status !== 'found') {
        outcomes.push({
          status: firstTarget?.status === 'name_mismatch' || firstTarget?.status === 'capture_unavailable'
            ? 'download_failed'
            : 'not_found',
          artifactKey,
          ...(firstTarget?.status === 'name_mismatch'
            ? { reason: 'name_mismatch' }
            : firstTarget?.status === 'capture_unavailable'
              ? { reason: 'capture_unavailable' }
              : {})
        });
        continue;
      }
      if (typeof this.page?.beginDownloadCapture !== 'function') {
        outcomes.push({ status: 'download_failed', artifactKey, reason: 'download_unavailable' });
        continue;
      }
      const capture = this.page.beginDownloadCapture({
        timeoutMs,
        outDir,
        maxBytes: maxBytesPerFile
      });
      const captureReady = await capture.ready;
      if (!captureReady) {
        await capture.outcome;
        outcomes.push({ status: 'download_failed', artifactKey, reason: 'download_unavailable' });
        continue;
      }
      const stableTarget = await this.#locateConversationArtifactTarget(descriptor, {
        timeoutMs: Math.min(timeoutMs, 5_000)
      });
      let currentConversationId = null;
      try {
        const currentTarget = parseChatGptEntryTarget(await this.getUrl());
        if (currentTarget?.kind === 'canonical-conversation') {
          currentConversationId = providerConversationIdFromOwnedLocation(
            locationFromConversationUrl(currentTarget.chatUrl)
          );
        }
      } catch {}
      if (currentConversationId !== providerConversationId) {
        capture.cancel?.();
        await capture.outcome;
        outcomes.push({ status: 'conversation_changed', artifactKey });
        continue;
      }
      if (stableTarget?.status !== 'found') {
        capture.cancel?.();
        await capture.outcome;
        outcomes.push({
          status: stableTarget?.status === 'name_mismatch' || stableTarget?.status === 'capture_unavailable'
            ? 'download_failed'
            : 'not_found',
          artifactKey,
          ...(stableTarget?.status === 'name_mismatch'
            ? { reason: 'name_mismatch' }
            : stableTarget?.status === 'capture_unavailable'
              ? { reason: 'capture_unavailable' }
              : {})
        });
        continue;
      }
      await this.#clickAt(stableTarget.x, stableTarget.y);
      const downloaded = await capture.outcome;
      if (downloaded?.status === 'size_limit_exceeded') {
        outcomes.push({
          status: 'size_limit_exceeded',
          artifactKey,
          maxBytes: downloaded.maxBytes
        });
        continue;
      }
      if (downloaded?.status !== 'completed') {
        outcomes.push({
          status: 'download_failed',
          artifactKey,
          reason: downloaded?.status === 'timeout'
            ? 'timeout'
            : downloaded?.status === 'unavailable'
              ? 'download_unavailable'
              : 'interrupted'
        });
        continue;
      }
      const suggestedName = String(downloaded.suggestedName || downloaded.name || '').trim();
      if (suggestedName !== descriptor.name) {
        await removeOwnedDownloadFile(outDir, downloaded.path);
        outcomes.push({ status: 'download_failed', artifactKey, reason: 'name_mismatch' });
        continue;
      }
      outcomes.push({
        status: 'downloaded',
        artifactKey,
        filePath: downloaded.path,
        originalName: descriptor.name,
        mime: downloaded.mime || null,
        provenance: {
          schemaVersion: descriptor.schemaVersion,
          artifactKey,
          conversationUrl: target.chatUrl,
          providerConversationId: descriptor.providerConversationId,
          providerMessageId: descriptor.providerMessageId,
          providerTurnIndex: descriptor.providerTurnIndex,
          occurrenceWithinMessage: descriptor.occurrenceWithinMessage,
          name: descriptor.name,
          kind: descriptor.kind
        }
      });
    }
    for (const outcome of outcomes) {
      if (outcome?.artifactKey) outcomeByKey.set(outcome.artifactKey, outcome);
    }
    return keys.map((k) => outcomeByKey.get(k) || { status: 'not_found', artifactKey: k });
  }

  async #openComposerAction(options = {}) {
    return await openComposerAction(this.#chatPage, this.#stepRun(), options);
  }

  async #applyModelIntent(options = {}) {
    const requested = normalizeChatGptModelIntent(options?.modelIntent, { fallback: null });
    const runImpl = async () => await applyModelIntent(this.#chatPage, this.#stepRun(), {
      ...options,
      focusPrompt: (focusOptions) => this.#focusPrompt(focusOptions)
    });
    if (!requested) return await runImpl();
    return await this.runCompatibilityCapability(
      'mode-model',
      runImpl,
      // A tab that just opened can still be assembling its composer when the
      // mode is requested; the control this operation used exists afterwards.
      {
        anchorId: 'chat-mode-button',
        resolveAnchorAfterOperation: true,
        postcondition: (result) => result?.active === true,
        authoritativeTerminal: true
      }
    );
  }

  async #applyModeIntent(options = {}) {
    const requested = normalizeChatGptModeIntent(options?.modeIntent, { fallback: null });
    const runImpl = async () => await applyModeIntent(this.#chatPage, this.#stepRun(), {
      ...options,
      focusPrompt: (focusOptions) => this.#focusPrompt(focusOptions)
    });
    if (!requested) return await runImpl();
    return await this.runCompatibilityCapability(
      'mode-model',
      runImpl,
      // A tab that just opened can still be assembling its composer when the
      // mode is requested; the control this operation used exists afterwards.
      {
        anchorId: 'chat-mode-button',
        resolveAnchorAfterOperation: true,
        postcondition: (result) => result?.active === true,
        authoritativeTerminal: true
      }
    );
  }

  async detectChallenge() {
    return await detectChallenge(this.#chatPage);
  }

  async waitForPromptVisible(options = {}) {
    return await waitForPromptVisible(this.#chatPage, this.#stepRun(), this.#blockedState(), options);
  }

  async ensureReady(options = {}) {
    return await ensureReady(this.#chatPage, this.#stepRun(), this.#blockedState(), options);
  }

  async #ensureChat(options = {}) {
    return await ensureChat(this.#chatPage, this.#stepRun(), this.#blockedState(), {
      ...options,
      ensureReady: (readyOptions) => this.ensureReady(readyOptions)
    });
  }

  async #assertChatBeforeSend() {
    return await assertChatBeforeSend(this.#chatPage, this.#stepRun());
  }

  #throwIfStopRequested() {
    if (typeof this.currentRun?.throwIfStopRequested === 'function') {
      this.currentRun.throwIfStopRequested();
      return;
    }
    if (!this.currentRun?.requested) return;
    const err = new Error('query_aborted');
    err.data = {
      reason: this.currentRun.reason || 'user_stop',
      requestedAt: this.currentRun.requestedAt || null
    };
    throw err;
  }

  async #clickVisibleStop() {
    const stopSel = JSON.stringify(this.selectors.stopButton);
    return await this.#eval(`(() => {
      const visible = (n) => {
        if (!n) return false;
        const r = n.getBoundingClientRect();
        const style = window.getComputedStyle(n);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const stop = Array.from(document.querySelectorAll(${stopSel})).find(visible);
      if (!stop) return false;
      try {
        stop.click();
        return true;
      } catch {
        return false;
      }
    })()`);
  }

  async requestStop({ reason = 'user_stop' } = {}) {
    if (this.currentRun) {
      this.currentRun.requested = true;
      this.currentRun.requestedAt = Date.now();
      this.currentRun.reason = reason || 'user_stop';
    }
    if (this.recipient.kind === 'dot') return { ok: true, requested: !!this.currentRun, clicked: false };
    const clicked = await this.#clickVisibleStop().catch(() => false);
    return { ok: true, requested: !!this.currentRun || !!clicked, clicked };
  }

  async #clickAt(x, y, beforeInput = null) {
    await this.#chatPage.clickAt(x, y, beforeInput);
  }

  async #focusPrompt(options = {}) {
    return await focusPrompt(this.#chatPage, this.#stepRun(), options);
  }

  async #typePrompt(prompt, options = {}) {
    return await typePrompt(this.#chatPage, this.#stepRun(), prompt, options);
  }

  async #readPromptDelivery(prompt) {
    return await readPromptDelivery(this.#chatPage, prompt);
  }

  async #typePromptAfterInlineResearchSelection(prompt) {
    return await typePromptAfterInlineResearchSelection(this.#chatPage, this.#stepRun(), prompt);
  }

  async #clickSend() {
    return await clickSend(this.#chatPage, this.#stepRun(), {
      submitReadyTimeoutMs: this.submitReadyTimeoutMs,
      assertChatBeforeSend: () => this.#assertChatBeforeSend()
    });
  }

  async #attachFiles(files) {
    return await attachFiles(this.#chatPage, this.#stepRun(), files);
  }

  async #waitForAssistantStable(options = {}) {
    return await waitForAssistantStable(this.#chatPage, this.#stepRun(), {
      ...options,
      readDeepResearchText: (readOptions) => this.#readDeepResearchText(readOptions),
      navigateToNewDocument: (url, deadline) => this.#navigateToNewDocument(url, deadline)
    });
  }

  async #readLastAssistantState(options = {}) {
    return await readLastAssistantState(this.#chatPage, options);
  }

  async query({
    prompt,
    attachments = [],
    timeoutMs = 10 * 60_000,
    onProgress = null,
    recordSubmission = null,
    recipient = undefined,
    imageGeneration = false,
    modeIntent = null,
    modelIntent = null,
    effort = null,
    surface = null,
    fast = null,
    durableObservation = false,
    reconcileGraceMs = null,
    recoveryTimeoutMs = null,
    backstopSlackMs = null
  } = {}) {
    const requestedRecipient = parseChatGptRecipient(recipient);
    if (requestedRecipient.kind !== this.recipient.kind) throw new Error('recipient_conflict');
    if (requestedRecipient.kind === 'dot') throw new Error('dot_binding_unconfirmed');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('missing_prompt');
    if (prompt.length > 200_000) throw new Error('prompt_too_large');
    const run = createControllerRun({ kind: 'query', step: 'navigate', onProgress, recordSubmission });
    this.currentRun = run;
    try {
      await this.#ensureChat({ timeoutMs });
      run.step = 'mode';
      const useTwoViewPicker = Boolean(
        effort !== null ||
        surface !== null ||
        fast !== null ||
        (modelIntent && !normalizeChatGptModelIntent(modelIntent, { fallback: null }))
      );
      let parsedPickerIntent = null;
      let confirmedTwoViewPicker = null;
      if (useTwoViewPicker) {
        parsedPickerIntent = parsePickerRequest({ modelIntent, effort, surface, fast, modeIntent });
        confirmedTwoViewPicker = await this.runCompatibilityCapability(
          'mode-model',
          async () => await applyChatGptTwoViewPicker(this.page, {
            pickerIntent: parsedPickerIntent,
            research: false,
            tabId: this.tabId
          }),
          {
            anchorId: 'chat-mode-button',
            resolveAnchorAfterOperation: true,
            postcondition: (r) => r?.confirmed === true,
            authoritativeTerminal: true
          }
        );
        await this.#emitProgress({
          phase: 'picker_confirmed',
          pickerConfirmation: confirmedTwoViewPicker
        });
      } else {
        const modeIntentActivation = await this.#applyModeIntent({ modeIntent, timeoutMs: Math.min(timeoutMs, 20_000) });
        const modeIntentProvenance = buildModeIntentProvenance({ activation: modeIntentActivation, modeIntent, stage: 'before_send' });
        if (modeIntentProvenance) {
          await this.#emitProgress({
            phase: 'mode_intent_confirmed',
            modeIntent: modeIntentProvenance.requestedIntent,
            modeIntentProvenance
          });
        }
        const modelIntentActivation = await this.#applyModelIntent({ modelIntent, timeoutMs: Math.min(timeoutMs, 20_000) });
        const modelIntentProvenance = buildModelIntentProvenance({ activation: modelIntentActivation, modelIntent, stage: 'before_prompt' });
        if (modelIntentProvenance) {
          await this.#emitProgress({
            phase: 'model_intent_confirmed',
            modelIntent: modelIntentProvenance.requestedIntent,
            modelIntentProvenance
          });
        }
      }
      run.step = 'send';
      await this.#attachFiles(attachments);
      // Read before typing because fallback page text can include staged composer text.
      const { snapshot: prePrompt, structuredAssistantBaseline } =
        await this.#readLastAssistantState({ durableObservation });
      await this.#typePrompt(prompt);
      const { sendDebug, sendReceipt } = await this.#clickSend();
      run.step = 'wait';
      const result = await this.#waitForAssistantStable({
        timeoutMs,
        preSendCount: prePrompt?.count || 0,
        preSendText: prePrompt?.lastText || '',
        preSendPageText: prePrompt?.pageText || '',
        preSendStopCount: sendReceipt?.initialStopCount || 0,
        sendReceipt,
        preSendProviderMessageId: prePrompt?.providerMessageId || null,
        imageGeneration,
        durableObservation,
        reconcileGraceMs,
        recoveryTimeoutMs,
        backstopSlackMs,
        structuredAssistantBaseline
      });
      run.step = 'capture';
      if (result && typeof result === 'object') {
        result.meta = {
          ...(result.meta || {}),
          promptDelivery: await this.#readPromptDelivery(prompt),
          ...(sendDebug?.proUsageWarning ? { sendDebug: { proUsageWarning: sendDebug.proUsageWarning } } : {})
        };
      }
      const requestedModeIntent = normalizeChatGptModeIntent(modeIntent, { fallback: null });
      let responseModeEvidence = null;
      let unverifiedReason = 'answer_message_id_missing';
      let modeReadFailures = null;
      if (this.vendorId === 'chatgpt' && !imageGeneration && result?.meta?.providerMessageId) {
        const announceRead = async () => await this.#emitProgress({ phase: 'verifying_response_mode' });
        await announceRead();
        ({ responseModeEvidence, unverifiedReason, modeReadFailures = null } = await this.readAnswerMode({
          conversationUrl: result.meta.conversationUrl,
          providerMessageId: result.meta.providerMessageId,
          onRepeat: announceRead
        }));
      }
      const modeUsed = modeIntentForResponseModeEvidence(responseModeEvidence);
      const degradedFrom = requestedModeIntent && modeUsed && modeUsed !== requestedModeIntent ? { modeIntent: requestedModeIntent } : null;
      const modeVerification = this.vendorId === 'chatgpt' && !imageGeneration ? modeUsed ? 'observed' : 'unverified' : null;
      const pickerVerification = (confirmedTwoViewPicker || responseModeEvidence)
        ? buildChatGptPickerVerification({
            requested: parsedPickerIntent || { model: modelIntent, effort: null, surface: null, fast: null, legacyModeIntent: requestedModeIntent },
            confirmedBeforeSend: confirmedTwoViewPicker || {},
            responseModeEvidence
          })
        : null;
      result.meta = {
        ...result.meta,
        modeUsed,
        actualModeIntent: modeUsed,
        actualModeLabel: modeUsed === 'extended-pro' ? 'Pro' : modeUsed === 'thinking' ? 'Thinking' : modeUsed === 'instant' ? 'Instant' : null,
        actualModeSource: responseModeEvidence ? 'response_metadata' : null,
        modeVerification,
        modeVerificationReason: modeVerification === 'unverified' ? unverifiedReason : null,
        responseModeEvidence,
        degradedFrom,
        ...(pickerVerification ? { pickerVerification } : {}),
        ...(modeReadFailures?.length ? { modeReadFailures } : {})
      };
      await this.#emitProgress({ phase: degradedFrom ? 'mode_intent_mismatch' : modeUsed ? 'response_mode_verified' : 'response_mode_unverified', modeUsed, degradedFrom });
      return result;
    } catch (error) {
      throw stampRunFailure(error, run);
    } finally {
      if (this.currentRun === run) this.currentRun = null;
    }
  }

  async #activateResearchMode(options = {}) {
    return await this.runCompatibilityCapability(
      'research',
      async () => await this.#activateResearchModeImpl(options),
      // Deep Research is an item of the composer's "+" menu, not a button.
      { anchorId: 'composer-menu-button', postcondition: (result) => result?.active === true }
    );
  }

  async #activateResearchModeImpl({ timeoutMs = 20_000, surface = null, modelIntent = null } = {}) {
    if (surface === 'work' || (modelIntent && isChatGptWorkOnlyModelLabel(modelIntent))) {
      throw pickerError('surface_incompatible_with_model', {
        axis: 'surface',
        reason: surface === 'work'
          ? 'research_incompatible_with_work_surface'
          : 'research_incompatible_with_work_model',
        requested: surface || modelIntent
      });
    }
    await this.#emitProgress({ phase: 'activating_research_mode' });
    const menuSel = JSON.stringify(this.selectors.researchModeMenu || '');
    const activeSel = JSON.stringify(this.selectors.researchModeActive || '');
    const promptSel = JSON.stringify(this.selectors.promptTextarea || '');
    const start = Date.now();
    let trigger = await this.#openComposerAction({ intent: 'deep_research', timeoutMs: Math.min(timeoutMs, 10_000) });
    if (trigger?.reason === 'research_option_absent_in_menu') {
      // As of ChatGPT web 2026-12-16, Deep Research is offered in the "+" menu
      // on the Chat model (Instant / gpt-6-2) and hidden on Work models
      // (6.2 Sol Medium/High, 6.3 Astra Light/Medium/Pro). Close the menu,
      // switch the slider to Instant, and retry the "+" menu once.
      await this.#chatPage.sendKey('Escape').catch(() => {});
      await sleep(300);
      const remainingForMode = Math.max(2_000, Math.min(timeoutMs - (Date.now() - start), 12_000));
      const switched = await this.#applyModeIntent({ modeIntent: 'instant', timeoutMs: remainingForMode }).catch(() => null);
      if (switched?.active) {
        if (switched.menuOpen) {
          await this.#chatPage.sendKey('Escape').catch(() => {});
          await sleep(300);
        }
        const remainingForMenu = Math.max(1_000, Math.min(timeoutMs - (Date.now() - start), 10_000));
        trigger = await this.#openComposerAction({ intent: 'deep_research', timeoutMs: remainingForMenu });
      }
    }
    const clickedAt = trigger && ['click_item', 'click_button', 'click_legacy_button'].includes(trigger.action)
      ? Date.now()
      : 0;
    let last = null;
    let lastAction = trigger?.action || 'none';

    while (Date.now() - start < timeoutMs) {
      this.#throwIfStopRequested();
      const snap = await this.#eval(`(() => {
        const clickedAt = ${Math.max(0, clickedAt)};
        ${HOST_DOM_COLLECTION_HELPERS_JS}
        const labelOf = (n) =>
          [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('title') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.textContent || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        const explicitActiveNodes = uniq(queryAll(${activeSel})).filter(visible);
        if (explicitActiveNodes.length) {
          const node = explicitActiveNodes[0];
          const inlinePromptSelection = !!node.matches?.(
            ${JSON.stringify(DEEP_RESEARCH_INLINE_SELECTION_SELECTOR)}
          );
          return {
            active: true,
            action: 'none',
            reason: inlinePromptSelection ? 'inline_research_selection_visible' : 'active_selector_visible',
            label: labelOf(node) || null,
            inlinePromptSelection
          };
        }
        const activeNodes = uniq(Array.from(document.querySelectorAll('[aria-pressed="true"], [aria-checked="true"], [data-state="active"], [data-state="on"], [aria-selected="true"]')))
          .filter((n) => visible(n) && /deep research|research/i.test(labelOf(n)));
        if (activeNodes.length) {
          return { active: true, action: 'none', reason: 'generic_active_research_state', label: labelOf(activeNodes[0]) || 'research' };
        }

        const menuRoots = uniq([
          ...queryAll(${menuSel}),
          ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
        ]).filter(visible);
        const composerNodes = uniq([
          ...queryAll(${promptSel}),
          ...Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'))
        ]).filter(visible);
        const composerRoot =
          composerNodes[0]?.closest('form') ||
          composerNodes[0]?.closest('[data-testid*="composer" i], [data-testid*="prompt" i], [data-testid*="chat-input" i], [aria-label*="message" i], [aria-label*="prompt" i]') ||
          composerNodes[0]?.closest('main') ||
          document.body;
        const insideMenu = (node) => menuRoots.some((root) => root === node || root.contains(node));
        const composerHintNodes = uniq(Array.from((composerRoot || document).querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [aria-label], [title], [data-testid]')))
          .filter((n) => visible(n) && !insideMenu(n));
        const composerHints = composerHintNodes
          .map((n) => labelOf(n))
          .filter(Boolean)
          .filter((label, index, arr) => arr.indexOf(label) === index)
          .slice(0, 12);
        const promptHints = composerNodes
          .map((n) => [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('placeholder') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.getAttribute?.('title') || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase())
          .filter(Boolean)
          .slice(0, 4);
        const composerText = String(composerRoot?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
        const menuText = menuRoots
          .map((root) => String(root?.innerText || '').replace(/\\s+/g, ' ').trim())
          .filter(Boolean)
          .join(' | ')
          .slice(0, 240);
        const dialog = uniq(Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-testid*="modal"], [data-radix-dialog-content]'))).find(visible) || null;
        const dialogText = String(dialog?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
        if (clickedAt > 0 && composerHints.some((label) => /deep research/.test(label))) {
          return {
            active: true,
            action: 'none',
            reason: 'composer_hint_research_state',
            label: composerHints.find((label) => /deep research/.test(label)) || null,
            menuOpen: menuRoots.length > 0,
            menuText,
            dialogText,
            composerText,
            composerHints,
            promptHints
          };
        }
        if (clickedAt > 0 && promptHints.some((label) => /deep research|research/.test(label))) {
          return {
            active: true,
            action: 'none',
            reason: 'prompt_hint_research_state',
            label: promptHints.find((label) => /deep research|research/.test(label)) || null,
            menuOpen: menuRoots.length > 0,
            menuText,
            dialogText,
            composerText,
            composerHints,
            promptHints
          };
        }
        if (clickedAt > 0 && !menuRoots.length && composerNodes.length) {
          return {
            active: true,
            action: 'none',
            reason: 'latched_after_click',
            label: null,
            menuOpen: false,
            menuText,
            dialogText,
            composerText,
            composerHints,
            promptHints
          };
        }
        return {
          active: false,
          action: 'none',
          reason: 'research_activation_pending',
          menuOpen: menuRoots.length > 0,
          menuText,
          dialogText,
          composerText,
          composerHints,
          promptHints
        };
      })()`);
      last = snap;
      if (snap?.active) return snap;
      await sleep(250);
    }

    const err = new Error('research_mode_activation_failed');
    err.data = {
      reason: clipText(
        trigger?.reason === 'research_controls_not_found'
          ? trigger.reason
          : last?.reason || last?.label || trigger?.reason || 'research_activation_timeout',
        160
      ) || 'research_activation_timeout',
      state: last || null,
      trigger: trigger || null,
      lastAction
    };
    throw err;
  }

  #ensureResearchDownloadPromise({ downloadPromise = null, timeoutMs = 15_000, outDir } = {}) {
    if (downloadPromise || typeof this.page?.waitForDownload !== 'function') return downloadPromise || null;
    return this.page.waitForDownload({
      timeoutMs: Math.max(3_000, Math.min(20_000, timeoutMs)),
      outDir
    }).catch(() => null);
  }

  async #awaitImmediateResearchDownload(downloadPromise, { waitMs = 1_000 } = {}) {
    if (!downloadPromise) return null;
    let timer = null;
    try {
      return await Promise.race([
        downloadPromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), Math.max(1, Number(waitMs) || 0));
          timer.unref?.();
        })
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async #exportResearchMarkdown(options = {}) {
    return await this.runCompatibilityCapability(
      'file',
      async () => await this.#exportResearchMarkdownImpl(options),
      {
        // The export control lives inside the report's app frame, out of the
        // page's reach; the reply the report belongs to is the page anchor.
        anchorId: 'assistant-message',
        postcondition: (result) => Array.isArray(result?.files) && result.files.length > 0,
        authoritativeTerminal: true
      }
    );
  }

  async #exportResearchMarkdownImpl({ outDir, timeoutMs = 15_000, maxFiles = 6 } = {}) {
    await this.#emitProgress({ phase: 'exporting_output' });
    const assistantSel = JSON.stringify(this.selectors.assistantMessage);
    const buttonSel = JSON.stringify(this.selectors.researchExportButton || '');
    const menuSel = JSON.stringify(this.selectors.researchExportMenu || '');
    const optionSel = JSON.stringify(this.selectors.researchExportMarkdownOption || '');
    const start = Date.now();
    let last = null;
    let downloadPromise = null;
    let downloadedFile = null;
    let reportOpenedAt = 0;

    while (Date.now() - start < timeoutMs) {
      this.#throwIfStopRequested();
      const snap = await this.#eval(`(() => {
        const reportOpenedAt = ${Math.max(0, reportOpenedAt)};
        ${HOST_DOM_COLLECTION_HELPERS_JS}
        const labelOf = (n) =>
          [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('title') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.getAttribute?.('download') || '',
            n?.textContent || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        const assistantNodes = Array.from(document.querySelectorAll(${assistantSel}));
        const lastAssistant = assistantNodes[assistantNodes.length - 1];
        const markdownLink = Array.from(lastAssistant?.querySelectorAll('a[href], a[download]') || []).find((n) => {
          const label = labelOf(n);
          const href = String(n.getAttribute('href') || n.href || '').toLowerCase();
          const download = String(n.getAttribute('download') || '').trim();
          const testId = String(n.getAttribute('data-testid') || '').trim().toLowerCase();
          const exportHint = !!download || /export|download|attachment|report/.test(label) || /export|download|attachment|report/.test(testId);
          return exportHint && /markdown|\\.md(?:$|[?#])/i.test(label + ' ' + href + ' ' + download + ' ' + testId);
        });
        if (markdownLink) {
          return { ready: true, action: 'none', reason: 'markdown_link_present', label: labelOf(markdownLink) || 'markdown' };
        }

        const rectOf = (n) => {
          const r = n.getBoundingClientRect();
          return { x: r.x, y: r.y, w: r.width, h: r.height };
        };

        const menuRoots = uniq([
          ...queryAll(${menuSel}),
          ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
        ]).filter(visible);
        if (reportOpenedAt > 0 && Date.now() - reportOpenedAt < 1_500) {
          return {
            ready: false,
            action: 'none',
            reason: 'waiting_for_report_open',
            menuOpen: menuRoots.length > 0
          };
        }

        const assistantButtons = Array.from(lastAssistant?.querySelectorAll('button, [role="button"], a[href], a[download]') || []);
        const optionPool = uniq([
          ...queryAll(${optionSel}),
          ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))),
          ...Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))
        ]);
        const markdownOption = optionPool
          .map((n) => {
            const label = labelOf(n);
            let score = -1;
            if (visible(n) && /markdown|\\.md/.test(label) && !/copy|word|pdf/.test(label)) {
              score = /export to markdown/.test(label) ? 150 : /markdown/.test(label) ? 120 : 90;
              if (menuRoots.some((root) => root === n || root.contains(n))) score += 20;
            }
            return { node: n, label, score };
          })
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (markdownOption) {
          return {
            ready: false,
            action: 'pointer_markdown',
            reason: 'clicked_markdown_option',
            label: markdownOption.label || null,
            menuOpen: menuRoots.length > 0,
            rect: rectOf(markdownOption.node)
          };
        }

        const buttonPool = uniq([
          ...queryAll(${buttonSel}),
          ...assistantButtons,
          ...Array.from(document.querySelectorAll('button, [role="button"], a[href], a[download]'))
        ]);
        const exportButton = buttonPool
          .map((n) => {
            const label = labelOf(n);
            let score = -1;
            if (visible(n) && /export|download/.test(label) && !/copy|pdf|word|markdown/.test(label)) {
              score = /export/.test(label) ? 140 : /download/.test(label) ? 120 : 90;
              if (String(n.getAttribute('aria-label') || '').trim().toLowerCase() === 'export') score += 60;
              if (String(n.getAttribute('aria-haspopup') || '').trim().toLowerCase() === 'menu') score += 40;
              if (n.hasAttribute('aria-expanded')) score += 20;
              if (lastAssistant && (lastAssistant === n || lastAssistant.contains(n))) score += 30;
            }
            return { node: n, label, score };
          })
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (exportButton) {
          return {
            ready: false,
            action: 'pointer_export',
            reason: 'clicked_export_trigger',
            label: exportButton.label || null,
            menuOpen: menuRoots.length > 0,
            rect: rectOf(exportButton.node)
          };
        }

        const composerRoots = Array.from(document.querySelectorAll('form'));
        const outsideComposer = (n) => !composerRoots.some((root) => root === n || root.contains(n));
        const reportPool = uniq([
          ...Array.from(document.querySelectorAll('[role="button"], button, [tabindex]')),
          ...assistantButtons
        ]);
        const reportLauncher = reportPool
          .map((n) => {
            const label = labelOf(n);
            let score = -1;
            if (visible(n) && outsideComposer(n)) {
              if (/research completed in/.test(label)) score = 220;
              else if (/\\bdeep research\\b/.test(label)) score = 160;
              else if (/citations|searches/.test(label) && /research/.test(label)) score = 120;
              if (score >= 0) {
                if (String(n.getAttribute('role') || '').trim().toLowerCase() === 'button') score += 20;
                if (String(n.tagName || '').trim().toLowerCase() === 'button') score += 10;
              }
            }
            return { node: n, label, score };
          })
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (reportLauncher) {
          return {
            ready: false,
            action: 'pointer_open_report',
            reason: 'open_research_report',
            label: reportLauncher.label || null,
            menuOpen: menuRoots.length > 0,
            rect: rectOf(reportLauncher.node)
          };
        }

        return { ready: false, action: 'none', reason: 'export_controls_not_found', menuOpen: menuRoots.length > 0 };
      })()`);
      last = snap;
      if (snap?.ready) break;
      if ((snap?.action === 'pointer_markdown' || snap?.action === 'pointer_export' || snap?.action === 'pointer_open_report') && snap?.rect?.w > 0 && snap?.rect?.h > 0) {
        const cx = Math.round(snap.rect.x + Math.max(6, Math.min(snap.rect.w - 6, snap.rect.w / 2)));
        const cy = Math.round(snap.rect.y + Math.max(6, Math.min(snap.rect.h - 6, snap.rect.h / 2)));
        if (snap.action === 'pointer_markdown' && !downloadPromise && typeof this.page?.waitForDownload === 'function') {
          downloadPromise = this.#ensureResearchDownloadPromise({ downloadPromise, timeoutMs, outDir });
        }
        await this.#clickAt(cx, cy);
        if (snap.action === 'pointer_markdown') {
          const immediate = await this.#awaitImmediateResearchDownload(downloadPromise);
          downloadedFile = immediate || downloadedFile;
          if (immediate?.path) break;
        } else if (snap.action === 'pointer_open_report') {
          reportOpenedAt = Date.now();
          await sleep(900);
        } else {
          await sleep(500);
        }
        continue;
      }

      if (snap?.action === 'none') {
        const nested = await this.#evalDeepResearch(`(() => {
          const buttonSel = ${buttonSel};
          const menuSel = ${menuSel};
          const optionSel = ${optionSel};
          const d = document.querySelector('#root')?.contentDocument;
          if (!d) return { ready: false, action: 'none', reason: 'nested_doc_missing' };
          ${NESTED_DOM_COLLECTION_HELPERS_JS}
          const labelOf = (n) =>
            [
              n?.getAttribute?.('aria-label') || '',
              n?.getAttribute?.('title') || '',
              n?.getAttribute?.('data-testid') || '',
              n?.getAttribute?.('download') || '',
              n?.textContent || ''
            ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
          const clickNode = (n) => {
            try {
              n?.click?.();
              return true;
            } catch {
              return false;
            }
          };

          const menuRoots = uniq([
            ...queryAll(menuSel),
            ...Array.from(d.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
          ]).filter(visible);

          const optionPool = uniq([
            ...queryAll(optionSel),
            ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))),
            ...Array.from(d.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))
          ]);
          const markdownOption = optionPool
            .map((n) => {
              const label = labelOf(n);
              let score = -1;
              if (visible(n) && /markdown|\\.md/.test(label) && !/copy|word|pdf/.test(label)) {
                score = /export to markdown/.test(label) ? 150 : /markdown/.test(label) ? 120 : 90;
                if (menuRoots.some((root) => root === n || root.contains(n))) score += 20;
              }
              return { node: n, label, score };
            })
            .filter((item) => item.score >= 0)
            .sort((a, b) => b.score - a.score)[0] || null;
          if (markdownOption) {
            clickNode(markdownOption.node);
            return {
              ready: false,
              action: 'dom_markdown_click',
              reason: 'clicked_markdown_option',
              label: markdownOption.label || null
            };
          }

          const buttonPool = uniq([
            ...queryAll(buttonSel),
            ...Array.from(d.querySelectorAll('button, [role="button"], a[href], a[download]'))
          ]);
          const exportButton = buttonPool
            .map((n) => {
              const label = labelOf(n);
              let score = -1;
              if (visible(n) && /export|download/.test(label) && !/copy|pdf|word|markdown/.test(label)) {
                score = /export/.test(label) ? 140 : /download/.test(label) ? 120 : 90;
                if (String(n.getAttribute('aria-label') || '').trim().toLowerCase() === 'export') score += 60;
                if (String(n.getAttribute('aria-haspopup') || '').trim().toLowerCase() === 'menu') score += 40;
                if (n.hasAttribute('aria-expanded')) score += 20;
              }
              return { node: n, label, score };
            })
            .filter((item) => item.score >= 0)
            .sort((a, b) => b.score - a.score)[0] || null;
          if (exportButton) {
            clickNode(exportButton.node);
            return {
              ready: false,
              action: 'dom_export_click',
              reason: 'clicked_export_trigger',
              label: exportButton.label || null
            };
          }

          return {
            ready: false,
            action: 'none',
            reason: 'nested_export_controls_not_found',
            text: String(d.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200)
          };
        })()`).catch(() => null);
        if (nested?.action === 'dom_markdown_click') {
          last = nested;
          downloadPromise = this.#ensureResearchDownloadPromise({ downloadPromise, timeoutMs, outDir });
          const immediate = await this.#awaitImmediateResearchDownload(downloadPromise);
          downloadedFile = immediate || downloadedFile;
          if (immediate?.path) break;
          await sleep(500);
          continue;
        }
        if (nested?.action === 'dom_export_click') {
          last = nested;
          await sleep(500);
          continue;
        }
        if (nested) last = nested;
      }
      await sleep(300);
    }

    if (!downloadedFile?.path && downloadPromise) {
      let downloadTimer = null;
      try {
        downloadedFile = await Promise.race([
          downloadPromise,
          new Promise((resolve) => {
            downloadTimer = setTimeout(() => resolve(null), Math.max(250, timeoutMs - Math.max(0, Date.now() - start)));
            downloadTimer.unref?.();
          })
        ]);
      } catch {
        downloadedFile = null;
      } finally {
        if (downloadTimer !== null) clearTimeout(downloadTimer);
      }
    }

    const domItems = await this.#getLastAssistantDownloadsImpl({ maxFiles }).catch(() => []);
    const domFiles = await this.#saveDownloadItems({ items: domItems, outDir, linkMode: 'export' }).catch(() => []);
    const files = [];
    const seenPaths = new Set();
    for (const item of [downloadedFile, ...(Array.isArray(domFiles) ? domFiles : [])]) {
      const filePath = String(item?.path || '').trim();
      if (!filePath || seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);
      files.push(item);
    }
    const markdownFile = files.find((item) => /\.md$/i.test(String(item?.name || item?.path || '')) || /markdown/i.test(String(item?.mime || ''))) || null;
    return {
      state: last || null,
      files,
      exportedMarkdownPath: markdownFile?.path || null
    };
  }

  async research({ prompt, attachments = [], timeoutMs = 45 * 60_000, outDir = path.join(this.stateDir, 'downloads'), onProgress = null, recordSubmission = null, surface = null, modelIntent = null } = {}) {
    if (this.recipient.kind === 'dot') throw new Error('recipient_conflict');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('missing_prompt');
    if (prompt.length > 200_000) throw new Error('prompt_too_large');
    const requestedTimeoutMs = Number(timeoutMs);
    const effectiveTimeoutMs = Number.isFinite(requestedTimeoutMs) && requestedTimeoutMs > 0
      ? Math.max(Math.floor(requestedTimeoutMs), 60 * 60_000)
      : 60 * 60_000;
    return await this.mutex.run(async () => {
      const run = createControllerRun({ kind: 'research', step: 'navigate', onProgress, recordSubmission });
      this.currentRun = run;
      let researchMeta = buildResearchMeta();
      try {
        await this.#ensureChat({ timeoutMs: effectiveTimeoutMs });
        run.step = 'mode';
        const researchActivation = await this.#activateResearchMode({ timeoutMs: 30_000, surface, modelIntent });
        researchMeta = buildResearchMeta({
          activated: true,
          conversationUrl: await this.getUrl().catch(() => null)
        });
        await this.#emitProgress({ phase: 'activating_research_mode', researchMeta });
        run.step = 'send';
        await this.#attachFiles(attachments);
        const preSendDeepResearchText = await this.#readDeepResearchText({ maxChars: 200_000 }).catch(() => '');
        const { snapshot: preSend, structuredAssistantBaseline } =
          await this.#readLastAssistantState({ durableObservation: true });
        if (researchActivation?.inlinePromptSelection === true) {
          await this.#typePromptAfterInlineResearchSelection(prompt);
        } else {
          await this.#typePrompt(prompt);
        }
        const { sendReceipt } = await this.#clickSend();
        run.step = 'wait';
        const result = await this.#waitForAssistantStable({
          timeoutMs: effectiveTimeoutMs,
          preSendCount: preSend?.count || 0,
          preSendText: preSend?.lastText || '',
          preSendPageText: preSend?.pageText || '',
          preSendStopCount: sendReceipt?.initialStopCount || 0,
          sendReceipt,
          preSendProviderMessageId: preSend?.providerMessageId || null,
          minimumTimeoutMs: 60 * 60_000,
          minimumStableMs: 60_000,
          durableObservation: true,
          structuredAssistantBaseline,
          deepResearchObservation: true,
          preSendDeepResearchText,
          extraThinkingPattern: '\\bresearching\\b|\\bsearching(?: the web)?\\b|\\breading sources?\\b|\\bclarifying\\b|\\bgathering\\b'
        });
        run.step = 'capture';
        const exported = await this.#exportResearchMarkdown({
          outDir,
          timeoutMs: 30_000,
          maxFiles: 8
        }).catch((error) => ({
          state: { reason: String(error?.message || 'export_failed') },
          files: [],
          exportedMarkdownPath: null
        }));
        return {
          ...result,
          research: {
            files: exported?.files || [],
            exportedMarkdownPath: exported?.exportedMarkdownPath || null,
            exportState: exported?.state || null
          },
          researchMeta
        };
      } catch (error) {
        if (String(error?.message || '') === 'research_mode_activation_failed') {
          researchMeta = buildResearchMeta({
            activated: false,
            error: error?.data?.reason ? String(error.data.reason) : 'research_mode_activation_failed',
            conversationUrl: await this.getUrl().catch(() => null),
            debug: {
              trigger: error?.data?.trigger || null,
              state: error?.data?.state || null,
              lastAction: error?.data?.lastAction || null
            }
          });
          await this.#emitProgress({ phase: 'activating_research_mode', researchMeta });
        }
        throw stampRunFailure(error, run);
      } finally {
        if (this.currentRun === run) this.currentRun = null;
      }
    });
  }

  async send({ text, timeoutMs = 3 * 60_000, stopAfterSend = false, onProgress = null, recordSubmission = null } = {}) {
    if (this.recipient.kind === 'dot') throw new Error('recipient_conflict');
    const prompt = String(text || '');
    if (!prompt.trim()) throw new Error('missing_prompt');
    if (prompt.length > 200_000) throw new Error('prompt_too_large');

    // Like query, send runs inside its caller's runExclusive section; taking the
    // mutex here as well would wait on that section forever.
    const run = createControllerRun({ kind: 'send', step: 'navigate', onProgress, recordSubmission });
    this.currentRun = run;
    try {
      const initialUrl = await this.getUrl().catch(() => '');
      const initialTarget = (() => {
        try { return parseChatGptEntryTarget(initialUrl); } catch { return null; }
      })();
      await this.#ensureChat({ timeoutMs });
      run.step = 'send';
      await this.#typePrompt(prompt);
      await this.#clickSend();

      let materializedConversationUrl = null;
      if (initialTarget?.kind === 'shared-snapshot') {
        const startedAt = Date.now();
        const materializationTimeoutMs = Math.min(Math.max(1_000, timeoutMs), 15_000);
        while (Date.now() - startedAt < materializationTimeoutMs) {
          this.#throwIfStopRequested();
          const candidate = extractConversationUrl(await this.getUrl().catch(() => ''));
          if (candidate) {
            materializedConversationUrl = candidate;
            await this.#emitProgress({ phase: 'conversation_materialized', conversationUrl: candidate });
            break;
          }
          await sleep(120);
        }
        if (!materializedConversationUrl) {
          const error = new Error('shared_chat_materialization_failed');
          error.data = { sourceUrl: initialTarget.chatUrl };
          throw error;
        }
      }

      if (stopAfterSend) {
        const start = Date.now();
        while (Date.now() - start < 2500) {
          this.#throwIfStopRequested();
          const clicked = await this.#clickVisibleStop();
          if (clicked) break;
          await sleep(120);
        }
      }

      return materializedConversationUrl
        ? { ok: true, conversationUrl: materializedConversationUrl }
        : { ok: true };
    } catch (error) {
      throw stampRunFailure(error, run);
    } finally {
      if (this.currentRun === run) this.currentRun = null;
    }
  }

  async getLastAssistantImages(options = {}) {
    return await this.runCompatibilityCapability(
      'image',
      async () => await this.#getLastAssistantImagesImpl(options),
      {
        anchorId: 'assistant-message',
        postcondition: (result) => Array.isArray(result) && result.length > 0
      }
    );
  }

  async #getLastAssistantImagesImpl({ maxImages = 6 } = {}) {
    const assistantSel = JSON.stringify(this.selectors.assistantMessage);
    const out = await this.#eval(`(async () => {
      const nodes = Array.from(document.querySelectorAll(${assistantSel}));
      const last = nodes[nodes.length - 1];
      const main = document.querySelector('main') || document.body;
      const visibleVisuals = (root) => {
        if (!root) return [];
        return Array.from(root.querySelectorAll('img, canvas'))
          .map((el) => ({ el, rect: el.getBoundingClientRect() }))
          .filter(({ el, rect }) => {
            const style = getComputedStyle(el);
            if (style.visibility === 'hidden' || style.display === 'none') return false;
            return rect.width >= 96 && rect.height >= 96;
          })
          .sort((a, b) => (b.rect.y - a.rect.y) || ((b.rect.width * b.rect.height) - (a.rect.width * a.rect.height)))
          .map(({ el }) => el);
      };
      let visuals = visibleVisuals(last);
      if (!visuals.length && main && main !== last) visuals = visibleVisuals(main);
      if (!visuals.length) return [];
      const imgs = visuals.filter((el) => el.tagName === 'IMG');
      const canvases = visuals.filter((el) => el.tagName === 'CANVAS');
      const results = [];
      for (const img of imgs.slice(0, ${maxImages})) {
        const src = img.currentSrc || img.src || '';
        const alt = img.alt || '';
        if (!src) continue;
        if (src.startsWith('blob:') || src.startsWith('https://') || src.startsWith('http://')) {
          try {
            const r = await fetch(src);
            const b = await r.blob();
            if (b.size > 15 * 1024 * 1024) { results.push({ src, alt }); continue; }
            const dataUrl = await new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onerror = () => reject(new Error('file_reader_error'));
              fr.onload = () => resolve(String(fr.result || ''));
              fr.readAsDataURL(b);
            });
            results.push({ src, alt, dataUrl });
            continue;
          } catch {}
        }
        results.push({ src, alt });
      }

      for (let i = 0; i < canvases.length && results.length < ${maxImages}; i++) {
        const c = canvases[i];
        try {
          const dataUrl = c.toDataURL('image/png');
          if (dataUrl && dataUrl.startsWith('data:image/')) {
            results.push({ src: 'canvas:' + (i + 1), alt: 'canvas', dataUrl });
          }
        } catch {}
      }

      // Background-image urls (rare but possible)
      if (results.length < ${maxImages}) {
        const bgRoot = last || main;
        const bgEls = Array.from(bgRoot?.querySelectorAll('*') || []).filter(el => {
          const s = getComputedStyle(el);
          if (!s || !s.backgroundImage || !s.backgroundImage.includes('url(')) return false;
          const r = el.getBoundingClientRect();
          return r.width >= 96 && r.height >= 96;
        }).slice(0, 50);
        for (const el of bgEls) {
          if (results.length >= ${maxImages}) break;
          const s = getComputedStyle(el).backgroundImage || '';
          const m = s.match(/url\\([\"']?([^\"')]+)[\"']?\\)/i);
          const src = m?.[1] || '';
          if (src && (src.startsWith('http://') || src.startsWith('https://'))) results.push({ src, alt: 'background-image' });
        }
      }
      return results;
    })()`);
    return Array.isArray(out) ? out : [];
  }

  async downloadLastAssistantImages({ maxImages = 6, outDir = path.join(this.stateDir, 'downloads') } = {}) {
    const collectedImages = await this.getLastAssistantImages({ maxImages });
    const imgs = [];
    const imageIndexBySource = new Map();
    for (const image of collectedImages) {
      const rawSource = String(image?.src || '').trim();
      let sourceKey = rawSource;
      if (/^https?:\/\//i.test(rawSource)) {
        try {
          const normalizedSource = new URL(rawSource);
          normalizedSource.hash = '';
          sourceKey = normalizedSource.href;
        } catch {}
      }
      if (!sourceKey || !imageIndexBySource.has(sourceKey)) {
        if (sourceKey) imageIndexBySource.set(sourceKey, imgs.length);
        imgs.push(image);
        continue;
      }

      const existingIndex = imageIndexBySource.get(sourceKey);
      const existing = imgs[existingIndex];
      const candidateHasAlt = !!String(image?.alt || '').trim();
      const existingHasAlt = !!String(existing?.alt || '').trim();
      if (candidateHasAlt && !existingHasAlt) {
        imgs[existingIndex] = {
          ...image,
          ...(image.dataUrl || !existing?.dataUrl ? {} : { dataUrl: existing.dataUrl })
        };
      } else if (!existing?.dataUrl && image?.dataUrl) {
        imgs[existingIndex] = { ...existing, dataUrl: image.dataUrl };
      }
    }
    await fs.mkdir(outDir, { recursive: true });
    const saved = [];

    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      let dataUrl = img.dataUrl || null;
      let mime = null;
      let buf = null;

      if (dataUrl && /^data:/i.test(dataUrl)) {
        const m = String(dataUrl).match(/^data:([^;]+);base64,(.+)$/i);
        if (m) {
          mime = m[1];
          buf = Buffer.from(m[2], 'base64');
        }
      }

      if (!buf && img.src && /^https?:\/\//i.test(img.src)) {
        const r = await fetch(img.src);
        if (!r.ok) continue;
        mime = r.headers.get('content-type') || 'application/octet-stream';
        buf = Buffer.from(await r.arrayBuffer());
      }

      if (!buf) continue;

      const ext =
        mime?.includes('png') ? 'png' : mime?.includes('jpeg') || mime?.includes('jpg') ? 'jpg' : mime?.includes('webp') ? 'webp' : 'bin';
      const name = `chatgpt-${Date.now()}-${String(i + 1).padStart(2, '0')}.${ext}`;
      const file = path.join(outDir, name);
      await fs.writeFile(file, buf);
      saved.push({ path: file, alt: img.alt || '', mime: mime || null, source: img.src || null });
    }

    return saved;
  }

  async getLastAssistantDownloads(options = {}) {
    return await this.runCompatibilityCapability(
      'file',
      async () => await this.#getLastAssistantDownloadsImpl(options),
      {
        anchorId: 'assistant-message',
        postcondition: (result) => Array.isArray(result) && result.length > 0,
        authoritativeTerminal: true
      }
    );
  }

  async #getLastAssistantDownloadsImpl({ maxFiles = 6 } = {}) {
    const assistantSel = JSON.stringify(this.selectors.assistantMessage);
    const out = await this.#eval(`(async () => {
      const nodes = Array.from(document.querySelectorAll(${assistantSel}));
      const last = nodes[nodes.length - 1];
      if (!last) return [];
      const anchors = Array.from(last.querySelectorAll('a[href], a[download]'));
      const results = [];
      const seen = new Set();
      for (const a of anchors) {
        if (results.length >= ${maxFiles}) break;
        const href = String(a.href || a.getAttribute('href') || '').trim();
        const download = String(a.getAttribute('download') || '').trim();
        const text = String(a.textContent || '').trim();
        const title = String(a.getAttribute('title') || '').trim();
        const rawName = download || text || title || '';
        if (!href || seen.has(href)) continue;
        if (
          !/^blob:|^data:|^https?:/i.test(href) &&
          !/(download|export|attachment|file|csv|json|zip|pdf|doc|sheet|image)/i.test(rawName)
        ) {
          continue;
        }
        seen.add(href);
        const item = {
          href,
          name: rawName || null,
          label: text || null,
          title: title || null,
          testId: String(a.getAttribute('data-testid') || '').trim() || null,
          downloadAttr: !!download
        };
        if (/^blob:|^data:/i.test(href)) {
          try {
            const r = await fetch(href);
            const b = await r.blob();
            if (b.size <= 25 * 1024 * 1024) {
              const dataUrl = await new Promise((resolve, reject) => {
                const fr = new FileReader();
                fr.onerror = () => reject(new Error('file_reader_error'));
                fr.onload = () => resolve(String(fr.result || ''));
                fr.readAsDataURL(b);
              });
              item.dataUrl = dataUrl;
            }
            item.mime = b.type || null;
            item.size = b.size || null;
          } catch {}
        }
        results.push(item);
      }
      return results;
    })()`);
    return Array.isArray(out) ? out : [];
  }

  async #saveDownloadItems({ items, outDir, linkMode = 'generic' } = {}) {
    const filtered = (Array.isArray(items) ? items : []).filter((item) => {
      if (String(linkMode || 'generic') !== 'export') return true;
      const hintText = [
        item?.name || '',
        item?.label || '',
        item?.title || '',
        item?.testId || ''
      ].join(' ').toLowerCase();
      if (item?.downloadAttr) return true;
      if (/^blob:|^data:/i.test(String(item?.href || ''))) return true;
      return /export|download|attachment|report/.test(hintText);
    });
    await fs.mkdir(outDir, { recursive: true });
    const saved = [];

    for (let i = 0; i < filtered.length; i++) {
      const item = filtered[i];
      let mime = item.mime || null;
      let buf = null;

      if (item.dataUrl && /^data:/i.test(item.dataUrl)) {
        const m = String(item.dataUrl).match(/^data:([^;]+);base64,(.+)$/i);
        if (m) {
          mime = mime || m[1];
          buf = Buffer.from(m[2], 'base64');
        }
      }

      if (!buf && item.href && /^https?:\/\//i.test(item.href)) {
        const r = await fetch(item.href);
        if (!r.ok) continue;
        mime = mime || r.headers.get('content-type') || 'application/octet-stream';
        buf = Buffer.from(await r.arrayBuffer());
      }

      if (!buf) continue;

      const nameHint = String(item.name || '').trim();
      const urlName = (() => {
        try {
          const u = new URL(String(item.href || ''));
          return path.basename(u.pathname || '');
        } catch {
          return '';
        }
      })();
      const extFromMime =
        mime?.includes('json') ? 'json' :
        mime?.includes('csv') ? 'csv' :
        mime?.includes('pdf') ? 'pdf' :
        mime?.includes('zip') ? 'zip' :
        mime?.includes('markdown') ? 'md' :
        mime?.includes('plain') ? 'txt' :
        mime?.includes('png') ? 'png' :
        mime?.includes('jpeg') || mime?.includes('jpg') ? 'jpg' :
        mime?.includes('webp') ? 'webp' :
        'bin';
      const baseName = (nameHint || urlName || `chatgpt-file-${Date.now()}-${String(i + 1).padStart(2, '0')}`).replace(/[\\/:*?"<>|]+/g, '-');
      const nameWithExt = path.extname(baseName) ? baseName : `${baseName}.${extFromMime}`;
      const parsed = path.parse(nameWithExt);
      let finalName = nameWithExt;
      for (let suffix = 1; suffix < 1000; suffix++) {
        try {
          await fs.access(path.join(outDir, finalName));
          finalName = `${parsed.name}-${suffix}${parsed.ext}`;
        } catch {
          break;
        }
      }
      const file = path.join(outDir, finalName);
      await fs.writeFile(file, buf);
      saved.push({ path: file, name: finalName, mime: mime || null, source: item.href || null });
    }

    return saved;
  }

  async #looksLikeResearchReport() {
    const snap = await this.#eval(`(() => {
      const visible = (n) => {
        if (!n) return false;
        const r = n.getBoundingClientRect();
        const style = window.getComputedStyle(n);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const labelOf = (n) =>
        [
          n?.getAttribute?.('aria-label') || '',
          n?.getAttribute?.('title') || '',
          n?.textContent || ''
        ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
      const mainText = String((document.querySelector('main') || document.body)?.innerText || '')
        .replace(/\\s+/g, ' ')
        .trim()
        .toLowerCase();
      const hasResearchSummary = /research completed in/.test(mainText);
      const hasExportButton = Array.from(document.querySelectorAll('button, [role="button"]')).some((n) => {
        if (!visible(n)) return false;
        return /\\bexport\\b/.test(labelOf(n));
      });
      return { hasResearchSummary, hasExportButton };
    })()`).catch(() => null);
    if (snap?.hasResearchSummary && snap?.hasExportButton) return true;
    const nested = await this.#evalDeepResearch(`(() => {
      const d = document.querySelector('#root')?.contentDocument;
      if (!d) return { hasResearchSummary: false, hasExportButton: false };
      const visible = (n) => {
        if (!n) return false;
        const r = n.getBoundingClientRect();
        const style = d.defaultView?.getComputedStyle?.(n);
        return r.width > 0 && r.height > 0 && style && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const labelOf = (n) =>
        [
          n?.getAttribute?.('aria-label') || '',
          n?.getAttribute?.('title') || '',
          n?.textContent || ''
        ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
      const mainText = String(d.body?.innerText || d.documentElement?.innerText || '')
        .replace(/\\s+/g, ' ')
        .trim()
        .toLowerCase();
      const hasResearchSummary = /research completed in/.test(mainText);
      const hasExportButton = Array.from(d.querySelectorAll('button, [role="button"]')).some((n) => {
        if (!visible(n)) return false;
        return /\\bexport\\b/.test(labelOf(n));
      });
      return { hasResearchSummary, hasExportButton };
    })()`).catch(() => null);
    return !!(nested?.hasResearchSummary && nested?.hasExportButton);
  }

  async exportResearchReport({ maxFiles = 6, outDir = path.join(this.stateDir, 'downloads'), timeoutMs = 15_000 } = {}) {
    return await this.#exportResearchMarkdown({ outDir, timeoutMs, maxFiles });
  }

  async downloadLastAssistantFiles({ maxFiles = 6, outDir = path.join(this.stateDir, 'downloads'), linkMode = 'generic' } = {}) {
    const items = await this.getLastAssistantDownloads({ maxFiles });
    const saved = await this.#saveDownloadItems({ items, outDir, linkMode });
    if (saved.length > 0) return saved;

    if (await this.#looksLikeResearchReport()) {
      const exported = await this.exportResearchReport({
        outDir,
        timeoutMs: 15_000,
        maxFiles
      }).catch(() => null);
      if (Array.isArray(exported?.files) && exported.files.length > 0) return exported.files;
    }

    return saved;
  }
}
