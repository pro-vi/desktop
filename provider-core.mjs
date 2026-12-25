import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  formatConversationIdentity,
  identityFromOwnedLocation
} from './conversation-identity.mjs';
import {
  captureAnswer,
  focusComposer,
  injectFiles,
  pageScript,
  readAttachments,
  readComposer,
  readLastUserText,
  readPageState,
  readPageText,
  readSendButton,
  readTurns
} from './page-script.mjs';
import {
  createPickerVerification,
  createProviderOptionsSnapshot,
  degradedFromPickerVerification,
  hasExplicitPickerRequest,
  mergeResolvedLegacyAliases,
  parsePickerRequest
} from './picker-contract.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import {
  assertLocationMatchesScope,
  locationFromConversationUrl,
  sameConversationDocumentUrl
} from './provider-location.mjs';
import { TabMutex } from './provider-tab-operation-leases.mjs';
import { assertQueryableSite, getProviderDescriptor, isSupportedProviderId } from './providers/descriptors.mjs';
import {
  SUBMISSION_STAGES,
  createSubmissionAttempt,
  isRetrySafeToResend,
  stampRunFailure
} from './run-failure.mjs';
import { deriveWindowComplete } from './transcript-contract.mjs';

export const PROVIDER_CAPABILITIES = Object.freeze([
  'compatibility',
  'responseMetadata',
  'research',
  'dot',
  'imageGen',
  'backendTranscript',
  'conversationArtifacts',
  'conversationList'
]);

const DEFAULT_TIMINGS = Object.freeze({
  pollMs: 500,
  stableMs: 3_000,
  sendAckMs: 8_000,
  sendEnableMs: 60_000,
  uploadMs: 120_000,
  navigationMs: 30_000,
  promptDeliveryMs: 2_000,
  uiCheckMs: 5_000,
  menuMs: 3_000,
  controlMs: 10_000,
  hardResponseMs: 2 * 60 * 60_000,
  idleSettleMs: 30_000,
  imageDownloadMs: 120_000,
  conversationListMs: 30_000,
  conversationReadMs: 10_000,
  conversationCallMs: 90_000
});

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MIME_BY_EXTENSION = Object.freeze({
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
});

const TYPE_WORDS = new Set(Object.keys(MIME_BY_EXTENSION).map((ext) => ext.slice(1)));
const NAME_CHAR = 'a-z0-9_.\\-';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Reads until accept() holds or timeoutMs passes; returns the last reading.
// Cleanup passes stoppable: false so a stopped run still closes its menus.
export async function waitFor(ctx, read, accept, options = {}) {
  const opts = typeof options === 'number' ? { timeoutMs: options } : (options || {});
  const timeoutMs = opts.timeoutMs ?? ctx.timings.menuMs;
  const stoppable = opts.stoppable ?? true;
  const start = Date.now();
  let value = await read();
  while (!accept(value) && Date.now() - start < timeoutMs) {
    if (stoppable) ctx.throwIfStopRequested();
    await ctx.sleep(Math.min(250, ctx.timings.pollMs));
    value = await read();
  }
  return value;
}

function namedError(code, data = null) {
  const err = new Error(code);
  err.code = code;
  if (data) err.data = data;
  return err;
}

function letterCore(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function clipText(value, max = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compareStagedPrompt(expected, staged, { usesValue = false } = {}) {
  const normalize = usesValue
    ? (text) => String(text || '').replace(/\r\n?/g, '\n')
    : (text) => String(text || '').replace(/\s+/gu, ' ').trim();
  const want = normalize(expected);
  const got = normalize(staged);
  if (got === want) return null;
  let at = 0;
  while (at < want.length && want[at] === got[at]) at += 1;
  let line = 1;
  if (usesValue) {
    line = want.slice(0, at + 1).split('\n').length;
  } else {
    let start = 0;
    const lines = String(expected || '').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const part = normalize(lines[i]);
      if (!part) continue;
      line = i + 1;
      if (at < start + part.length) break;
      start += part.length + 1;
    }
  }
  return {
    expectedChars: String(expected || '').length,
    stagedChars: String(staged || '').length,
    firstDifference: { at, line, expected: want.slice(at, at + 60) },
    trailingExtra: got.startsWith(want) ? got.length - want.length : 0
  };
}

export function promptDeliveryFor(prompt, recorded) {
  if (typeof recorded !== 'string') return { checked: false };
  const core = letterCore(recorded);
  const missing = String(prompt || '')
    .split('\n')
    .map((text, index) => ({ text, lineNumber: index + 1 }))
    .filter(({ text }) => letterCore(text) && !core.includes(letterCore(text)));
  return {
    checked: true,
    complete: missing.length === 0,
    missingLineCount: missing.length,
    firstMissingLine: missing.length ? clipText(missing[0].text) : null,
    firstMissingLineNumber: missing[0]?.lineNumber ?? null,
    lastMissingLineNumber: missing.at(-1)?.lineNumber ?? null,
    missingLines: missing.slice(0, 10).map(({ text }) => clipText(text))
  };
}

export function imagePixelSize(b) {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = b.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') return { mime: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const [b0, b1, b2, b3] = [b[21], b[22], b[23], b[24]];
      return { mime: 'image/webp', width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    let at = 2;
    while (at + 3 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
      if (startOfFrame.has(marker)) {
        if (at + 8 >= b.length) return null;
        return { mime: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      }
      at += 2 + b.readUInt16BE(at + 2);
    }
  }
  return null;
}

export function appendSourcesSection(markdown, sources) {
  const listed = (sources || []).filter((source) => source.kinds.includes('citation') || source.kinds.includes('panel'));
  if (!listed.length) return markdown;
  const lines = listed.map((source) => (source.url
    ? `${source.index}. [${source.title || source.url}](${source.url})`
    : `${source.index}. ${source.title || source.file} (attached file)`));
  return `${markdown}\n\n## Sources\n\n${lines.join('\n')}`;
}

export function normalizeToolUse(read) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : null);
  if (read?.state === 'none') return { state: 'none', reason: null, steps: [] };
  if (read?.state !== 'shown') return { state: 'unread', reason: text(read?.reason) || 'tool_use_unread', steps: null };
  const steps = (Array.isArray(read.steps) ? read.steps : []).map((step) => ({
    tool: text(step?.tool) || 'unknown',
    title: text(step?.title),
    kind: text(step?.kind),
    count: Number.isFinite(step?.count) ? step.count : null,
    pages: (Array.isArray(step?.pages) ? step.pages : [])
      .filter((page) => text(page?.url))
      .map((page) => ({ url: text(page.url), title: text(page.title), site: text(page.site) }))
  }));
  if (!steps.length) return { state: 'unread', reason: 'tool_use_shown_without_steps', steps: null };
  return { state: 'shown', reason: null, steps };
}

export function toolUseCounts({ state, reason, steps }) {
  if (!steps) return { state, reason, stepCount: null, searchCount: null, pageCount: null };
  return {
    state,
    reason,
    stepCount: steps.length,
    searchCount: steps.filter((step) => step.kind === 'search').length,
    pageCount: steps.reduce((sum, step) => sum + step.pages.length, 0)
  };
}

export function matchAttachments(expected, after) {
  const items = (Array.isArray(after?.items) ? after.items : []).map((item) => ({ ...item, text: String(item.text || '').toLowerCase() }));
  const used = new Set();
  const parts = (name) => {
    const lower = name.toLowerCase();
    const dot = lower.lastIndexOf('.');
    return dot > 0 ? { stem: lower.slice(0, dot), ext: lower.slice(dot + 1) } : { stem: lower, ext: '' };
  };
  const whole = (needle) => new RegExp(`(^|[^${NAME_CHAR}])${escapeRegExp(needle)}($|[^${NAME_CHAR}])`);
  const report = expected.map((file) => ({ ...file, matchedBy: null, pending: false }));
  const longestFirst = [...report].sort((a, b) => b.name.length - a.name.length);
  const claim = (entry, accept, how) => {
    if (entry.matchedBy) return;
    const index = items.findIndex((item, i) => !used.has(i) && accept(item.text));
    if (index === -1) return;
    used.add(index);
    entry.matchedBy = how;
    entry.pending = !!items[index].pending;
  };
  for (const entry of longestFirst) {
    const name = whole(entry.name.toLowerCase());
    claim(entry, (text) => name.test(text), 'name');
  }
  for (const entry of longestFirst) {
    const { stem, ext } = parts(entry.name);
    if (stem.length < 4 || !/^[a-z0-9]+$/.test(ext)) continue;
    const stemWord = whole(stem);
    claim(entry, (text) => stemWord.test(text) && text.split(/\s+/).includes(ext), 'stem-and-extension');
  }
  for (const entry of longestFirst) {
    const { stem } = parts(entry.name);
    if (stem.length < 4 || report.some((other) => other !== entry && parts(other.name).stem === stem)) continue;
    const stemWord = whole(stem);
    claim(entry, (text) => stemWord.test(text), 'stem');
  }
  const shortenedFits = (text, entry) => {
    const { stem, ext } = parts(entry.name);
    const tokens = text.split(/\s+/).filter(Boolean);
    return tokens.some((token, i) => {
      const cut = /^(.+?)(?:\.\.\.|…)(.+)$/.exec(token);
      if (!cut) return false;
      const [, head, tail] = cut;
      if (head.length + tail.length < 6 || !stem.startsWith(head) || !stem.endsWith(tail)) return false;
      if (tokens.some((other, j) => j !== i && TYPE_WORDS.has(other) && other !== ext)) return false;
      return !report.some((other) => other !== entry && parts(other.name).stem.startsWith(head) && parts(other.name).stem.endsWith(tail));
    });
  };
  for (const entry of longestFirst) claim(entry, (text) => shortenedFits(text, entry), 'shortened-name');
  const unexpected = items.filter((item, i) => !used.has(i)).map((item) => item.text);
  return {
    done: report.every((entry) => entry.matchedBy && !entry.pending) && !unexpected.length,
    report,
    unexpected,
    anyPending: items.some((item) => item.pending)
  };
}

export function validateProviderAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw namedError('provider_adapter_invalid', { reason: 'expected_object' });
  }
  if (!isSupportedProviderId(adapter.id)) {
    throw namedError('provider_adapter_invalid', { reason: 'unsupported_id', id: adapter.id ?? null });
  }
  if (!adapter.location || typeof adapter.location.freshChatUrl !== 'function') {
    throw namedError('provider_adapter_invalid', { id: adapter.id, missing: 'location.freshChatUrl' });
  }
  if (!adapter.entry || typeof adapter.entry.detectPageState !== 'function') {
    throw namedError('provider_adapter_invalid', { id: adapter.id, missing: 'entry.detectPageState' });
  }
  if (!adapter.picker || typeof adapter.picker.listOptions !== 'function' || typeof adapter.picker.applySelection !== 'function') {
    throw namedError('provider_adapter_invalid', { id: adapter.id, missing: 'picker' });
  }
  if (!adapter.composer || typeof adapter.composer.clickSend !== 'function') {
    throw namedError('provider_adapter_invalid', { id: adapter.id, missing: 'composer.clickSend' });
  }
  if (
    !adapter.wait ||
    typeof adapter.wait.readBaseline !== 'function' ||
    typeof adapter.wait.pollTurnState !== 'function' ||
    typeof adapter.wait.isNewAssistantTurn !== 'function' ||
    typeof adapter.wait.qualifyCompletion !== 'function'
  ) {
    throw namedError('provider_adapter_invalid', { id: adapter.id, missing: 'wait' });
  }
  if (!adapter.capture || typeof adapter.capture.captureConversation !== 'function') {
    throw namedError('provider_adapter_invalid', { id: adapter.id, missing: 'capture.captureConversation' });
  }
  return adapter;
}

export function verifyRetryAllowed(previousAttemptOrStage) {
  if (isRetrySafeToResend(previousAttemptOrStage)) return true;
  const stage = typeof previousAttemptOrStage === 'string'
    ? previousAttemptOrStage
    : previousAttemptOrStage?.stage ?? previousAttemptOrStage?.submission ?? 'unknown';
  throw namedError('retry_submission_uncertain', {
    previousStage: stage,
    reason: 'prior_attempt_may_have_submitted'
  });
}

export class ProviderCore {
  constructor({
    page,
    adapter,
    tabId = null,
    vendorId = null,
    vendorName = null,
    profileNamespace = 'profile-main',
    onBlocked = null,
    onUnblocked = null,
    onMutationStart = null,
    onMutationResolved = null,
    timings = {}
  } = {}) {
    validateProviderAdapter(adapter);
    this.page = page;
    this.adapter = adapter;
    this.tabId = tabId;
    this.vendorId = vendorId || adapter.id;
    this.vendorName = vendorName || adapter.name || this.vendorId;
    this.profileNamespace = profileNamespace;
    this.onBlocked = onBlocked;
    this.onUnblocked = onUnblocked;
    this.onMutationStart = typeof onMutationStart === 'function' ? onMutationStart : null;
    this.onMutationResolved = typeof onMutationResolved === 'function' ? onMutationResolved : null;
    this.timings = Object.freeze({ ...DEFAULT_TIMINGS, ...(adapter.timings || {}), ...timings });
    this.mutex = new TabMutex();
    this.exclusiveStorage = new AsyncLocalStorage();
    this.exclusiveToken = null;
    this.pendingSettlements = new Map();
    this.blocked = false;
    this.manualQuarantine = null;
    this.currentRun = null;
    this.activeAttemptId = null;
    this.lastSubmissionAttempt = null;
  }

  hasCapability(name) {
    return Boolean(this.adapter.capabilities && this.adapter.capabilities[name]);
  }

  requireCapability(name, errorCode = null) {
    const cap = this.adapter.capabilities?.[name];
    if (cap) return cap;
    const defaultCodes = {
      research: 'research_requires_chatgpt',
      dot: 'dot_operation_unsupported',
      imageGen: 'image_generation_unsupported',
      conversationArtifacts: 'conversation_artifacts_unsupported'
    };
    throw namedError(errorCode || defaultCodes[name] || 'capability_unsupported', {
      vendorId: this.vendorId,
      capability: name
    });
  }

  quarantine(reason = 'operation_quarantined') {
    const token = Symbol();
    this.manualQuarantine = { token, reason: String(reason || 'operation_quarantined') };
    this.activeAttemptId = null;
    return token;
  }

  clearQuarantine(token = null) {
    if (token === null || this.manualQuarantine?.token === token) this.manualQuarantine = null;
  }

  get quarantineReason() {
    return this.manualQuarantine?.reason ?? this.pendingSettlements.values().next().value ?? null;
  }

  isQuarantined() {
    return this.manualQuarantine !== null || this.pendingSettlements.size > 0;
  }

  // A timed-out page read holds the tab until the browser settles it.
  // Once settled, the same attempt may still recover via a fresh capture.
  quarantineExclusiveUntil(operation, reason = 'operation_quarantined') {
    const pending = Promise.resolve(operation);
    this.pendingSettlements.set(pending, reason);
    const settle = () => this.pendingSettlements.delete(pending);
    void pending.then(settle, settle);
  }

  #assertNotQuarantined() {
    if (this.isQuarantined()) {
      throw namedError(this.adapter.quarantineError || 'tab_quarantined', {
        vendorId: this.vendorId,
        reason: this.quarantineReason
      });
    }
  }

  async runExclusive(fn) {
    // A deferred callback inherits the context of its creator. Only the
    // current acquisition can reenter, even on the same tab.
    if (this.exclusiveToken && this.exclusiveStorage.getStore() === this.exclusiveToken) {
      this.#assertNotQuarantined();
      return await fn();
    }
    return await this.mutex.run(async () => {
      this.#assertNotQuarantined();
      this.exclusiveToken = Symbol();
      try {
        return await this.exclusiveStorage.run(this.exclusiveToken, fn);
      } finally {
        this.exclusiveToken = null;
      }
    });
  }

  async evalScript(fn, args = {}) {
    return await this.page.evaluate(pageScript(fn, args));
  }

  async clickRect(rect, beforeInput = null) {
    if (!rect || !(rect.w > 0) || !(rect.h > 0)) {
      throw namedError('click_target_missing');
    }
    const x = Math.round(rect.x + rect.w / 2);
    const y = Math.round(rect.y + rect.h / 2);
    await this.page.moveMouse(x, y);
    if (beforeInput) await beforeInput();
    await this.page.mouseDown(x, y, { button: 'left', clickCount: 1 });
    try {
      if (beforeInput) await beforeInput();
    } catch (error) {
      // A release over the button would still trigger its action.
      await this.page.mouseUp(-1, -1, { button: 'left', clickCount: 1 });
      throw error;
    }
    await this.page.mouseUp(x, y, { button: 'left', clickCount: 1 });
  }

  async navigate(url) {
    this.#assertNotQuarantined();
    let timer = null;
    let timedOut = false;
    const navPromise = Promise.resolve().then(() => this.page.navigate(url));
    // Prevent an unhandled rejection if navigation rejects after timing out.
    navPromise.catch(() => {});
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(namedError('timeout_waiting_for_navigation', { timeoutMs: this.timings.navigationMs }));
      }, this.timings.navigationMs);
    });
    try {
      await Promise.race([navPromise, deadline]);
    } catch (error) {
      if (timedOut) {
        this.quarantineExclusiveUntil(navPromise, 'timeout_waiting_for_navigation');
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async getUrl() {
    return await this.page.getUrl();
  }

  async readPageText({ maxChars = 200_000 } = {}) {
    if (typeof this.adapter.capture.readPageText === 'function') {
      return await this.adapter.capture.readPageText(this.adapterContext(), { maxChars });
    }
    const cap = Math.max(0, Math.floor(Number(maxChars) || 0));
    const result = await this.evalScript(readPageText, { maxChars: cap });
    const text = String(result?.text || '');
    const totalChars = Number.isFinite(Number(result?.totalChars)) ? Number(result.totalChars) : text.length;
    return { text, truncated: totalChars > cap, totalChars };
  }

  async detectChallenge() {
    const ctx = this.adapterContext();
    const state = await this.adapter.entry.detectPageState(ctx);
    const blockedUrls = this.adapter.entry.blockedUrls || [];
    const blockedUrl = blockedUrls.some((pattern) => pattern.test(String(state?.url || '')));
    const kind = state?.kind ?? (
      state?.captcha || state?.verifyText || blockedUrl
        ? 'captcha'
        : state?.signedOut || state?.authInput
          ? 'login'
          : state?.termsGate
            ? 'ui'
            : null
    );
    return {
      url: String(state?.url || ''),
      readyState: String(state?.readyState || ''),
      visibility: String(state?.visibility || ''),
      blocked: Boolean(kind),
      promptVisible: Boolean((state?.composerVisible ?? state?.promptVisible) && !kind),
      kind,
      turns: state?.turns || { user: Number(state?.userTurns || 0), assistant: Number(state?.assistantTurns || 0) },
      indicators: state?.indicators || {
        captcha: Boolean(state?.captcha),
        verifyText: Boolean(state?.verifyText),
        blockedUrl,
        signedOut: Boolean(state?.signedOut),
        authInput: Boolean(state?.authInput),
        termsGate: Boolean(state?.termsGate),
        rawPromptVisible: Boolean(state?.composerVisible)
      }
    };
  }

  async ensureReady({ timeoutMs = 10 * 60_000 } = {}) {
    await this.emitProgress({ phase: 'waiting_for_ready', blocked: false, blockedKind: null, blockedTitle: null });
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      this.throwIfStopRequested();
      last = await this.detectChallenge().catch(() => null);
      if (last?.promptVisible) {
        await this.#exitBlockedStateIfNeeded();
        return last;
      }
      if (last?.blocked) {
        await this.#enterBlockedState(last);
      } else if (!this.blocked && Date.now() - start > this.timings.uiCheckMs && last?.readyState === 'complete') {
        await this.#enterBlockedState({ ...last, blocked: true, kind: 'ui' });
      }
      await sleep(this.timings.pollMs);
    }
    throw namedError('timeout_waiting_for_prompt', last);
  }

  async requestStop({ reason = 'user_stop' } = {}) {
    if (this.currentRun) {
      this.currentRun.requested = true;
      this.currentRun.requestedAt = Date.now();
      this.currentRun.reason = reason || 'user_stop';
    }
    let clicked = false;
    if (typeof this.adapter.composer.clickStop === 'function') {
      clicked = Boolean(await this.adapter.composer.clickStop(this.adapterContext()).catch(() => false));
    }
    return { ok: true, requested: Boolean(this.currentRun) || clicked, clicked };
  }

  // Read-only conditionally aware picker discovery executed strictly under
  // runExclusive. Never sends a prompt and restores only overlays it opened.
  async listProviderOptions({ timeoutMs = 30_000 } = {}) {
    return await this.runExclusive(async () => {
      const ctx = this.adapterContext();
      const ready = await this.ensureReady({ timeoutMs });
      const raw = await this.adapter.picker.listOptions(ctx, { ready });
      return createProviderOptionsSnapshot({
        ...raw,
        vendorId: this.vendorId,
        tabId: this.tabId,
        url: raw?.url || ready.url || (await this.getUrl().catch(() => '')),
        discoveredAt: raw?.discoveredAt || new Date().toISOString()
      });
    });
  }

  async captureConversation(options = {}) {
    return await this.runExclusive(async () => {
      const mode = options.mode === 'tail' ? 'tail' : 'full';
      const expandHistoricalInteractive = options.expandHistoricalInteractive === true;
      const ctx = this.adapterContext();
      const captured = await this.adapter.capture.captureConversation(ctx, {
        ...options,
        mode,
        expandHistoricalInteractive
      });
      assertNoForbiddenSecrets(captured, { field: 'captureConversation' });
      const derivedComplete = captured?.completeness
        ? deriveWindowComplete(captured.completeness)
        : Boolean(captured?.complete);
      return {
        ...captured,
        mode,
        complete: derivedComplete
      };
    });
  }

  async prepareChatEntry({ chatUrl = null, projectUrl = null, timeoutMs = 30_000 } = {}) {
    return await this.runExclusive(async () => {
      const ctx = this.adapterContext();
      if (typeof this.adapter.entry.prepareEntry === 'function') {
        await this.adapter.entry.prepareEntry(ctx, { chatUrl, projectUrl, timeoutMs });
      } else {
        const currentUrl = await this.getUrl().catch(() => '');
        const url = chatUrl || projectUrl || this.adapter.location.freshChatUrl(currentUrl);
        if (url && currentUrl !== url) await this.navigate(url);
      }
      const ready = await this.ensureReady({ timeoutMs });
      return {
        url: ready.url || (await this.getUrl().catch(() => '')),
        ready
      };
    });
  }

  async readConversationText({ maxChars = 200_000, includeTranscriptText = false, timeoutMs = 30_000 } = {}) {
    return await this.runExclusive(async () => {
      const cap = Math.max(0, Math.floor(Number(maxChars) || 0));
      const captured = await this.captureConversation({ mode: 'full', timeoutMs });
      const turns = Array.isArray(captured?.turns) ? captured.turns : [];
      const transcriptText = turns
        .map((turn) => {
          const heading = turn?.role === 'user' ? 'User' : 'Assistant';
          const body = String(turn?.text || '').trim();
          return body ? `${heading}:\n${body}` : `${heading}:`;
        })
        .join('\n\n');
      const truncated = cap > 0 && transcriptText.length > cap;
      const text = truncated ? transcriptText.slice(0, cap) : transcriptText;
      const projection = {
        text,
        truncated,
        totalChars: transcriptText.length,
        turnCount: turns.length,
        complete: Boolean(captured?.complete),
        ...(includeTranscriptText ? { transcriptText } : {})
      };
      assertNoForbiddenSecrets(projection, { field: 'readConversationText' });
      return projection;
    });
  }

  // Every query, research, image and send passes here. (Dot messages do not,
  // and only a ChatGPT tab can hold a Dot recipient.) The routes refuse first;
  // this stops a prompt they let through.
  async #runAttempt(options) {
    assertQueryableSite(this);
    return await this.runExclusive(() => this.#executeAttempt(options));
  }

  async #executeAttempt({
    kind,
    onProgress = null,
    recordSubmission = null,
    onStageChange = null,
    expectedProfileScopeId = null,
    options,
    execute
  }) {
    if (this.currentRun) throw namedError('tab_busy');
    const attemptId = crypto.randomUUID();
    this.activeAttemptId = attemptId;
    const submission = createSubmissionAttempt({
      attemptId,
      step: 'navigate',
      recordSubmission,
      onStageChange
    });
    const run = {
      attemptId,
      kind,
      requested: false,
      requestedAt: null,
      reason: null,
      onProgress,
      submission
    };
    this.currentRun = run;
    this.lastSubmissionAttempt = submission;

    const profileScope = expectedProfileScopeId || this.profileNamespace;
    let mutationStarted = false;
    const startMutation = async (documentUrl) => {
      if (mutationStarted) return;
      if (!submission.scopedIdentity) {
        // New chats and shared snapshots only acquire an owned identity
        // when the provider materializes the first sent turn.
        const location = this.#ownedLocation(documentUrl);
        if (!location) return;
        submission.scopedIdentity = identityFromOwnedLocation(profileScope, location);
      }
      const identity = submission.scopedIdentity;
      mutationStarted = true;
      await this.onMutationStart?.({ identity, identityKey: formatConversationIdentity(identity), documentUrl, attemptId });
    };
    const resolveMutation = async (state) => {
      if (!mutationStarted) return;
      const identity = submission.scopedIdentity;
      await this.onMutationResolved?.({ identity, identityKey: formatConversationIdentity(identity), state, attemptId });
      mutationStarted = false;
    };
    const recordDispatch = submission.recordDispatchPossible;
    submission.recordDispatchPossible = async (details = null) => {
      this.throwIfStopRequested();
      assertAttemptActive();
      if (options.expectedConversationUrl) await ctx.assertPageScope();
      const first = submission.stage === 'not_submitted';
      const stage = await recordDispatch(details);
      if (first) await startMutation(details?.documentUrl || submission.documentUrl);
      if (options.expectedConversationUrl) await ctx.assertPageScope();
      this.throwIfStopRequested();
      assertAttemptActive();
      return stage;
    };
    const assertAttemptActive = () => {
      if (this.activeAttemptId !== attemptId || this.isQuarantined()) {
        throw namedError('stale_attempt_ignored', { attemptId, activeAttemptId: this.activeAttemptId });
      }
    };

    let ctx;
    try {
      ctx = this.adapterContext({ attemptId, submission, assertAttemptActive, kind, options });
      ctx.emitProgress = async (patch) => {
        if (patch?.conversationUrl && submission.stage !== 'not_submitted' && !mutationStarted) {
          assertAttemptActive();
          await startMutation(patch.conversationUrl);
        }
        await this.emitProgress(patch);
      };
      const result = await execute(ctx);
      // A page can leave the conversation and return while the adapter
      // reads the answer. A final URL by itself cannot detect that.
      if (options.expectedConversationUrl) await ctx.assertPageScope(await this.getUrl());
      if (!mutationStarted && submission.stage !== 'not_submitted') {
        const url = result.meta?.conversationUrl || result.conversationUrl ||
          (kind === 'send' && !this.isQuarantined() && await this.getUrl().catch(() => null));
        if (url) await startMutation(url);
        if (result.meta) result.meta.scopedIdentity = submission.scopedIdentity;
      }
      await resolveMutation(submission.submission === 'submitted' ? 'idle' : 'submission_uncertain');
      return result;
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attemptId = attemptId;
        error.submissionStage = submission.stage;
        stampRunFailure(error, submission);
      }
      const nextMutationState = submission.stage === 'not_submitted' ? 'idle' : 'submission_uncertain';
      try {
        await resolveMutation(nextMutationState);
      } catch {}
      throw error;
    } finally {
      await ctx?.inputGuard?.dispose().catch(() => {});
      if (this.currentRun === run) this.currentRun = null;
      if (this.activeAttemptId === attemptId) this.activeAttemptId = null;
    }
  }

  #ownedLocation(url) {
    if (!url) return null;
    try {
      return locationFromConversationUrl(url, { provider: this.vendorId });
    } catch {
      return null;
    }
  }

  // Everything a query does before attachments and the prompt: opens the target,
  // waits for the page and confirms the picker. It takes no prompt and makes no
  // gesture that can send, so a caller that stops here has sent nothing.
  async #enterAndSelect(ctx, {
    timeoutMs,
    chatUrl = null,
    projectUrl = null,
    expectedProfileScopeId = null,
    reuseOwnedCurrentUrl = false,
    pickerIntent,
    applyPicker = false,
    research = false,
    imageGeneration = false
  }) {
    const { submission } = ctx;
    const profileScope = expectedProfileScopeId || this.profileNamespace;
    // Only resuming the current chat or choosing a fallback navigation
    // target needs a separate URL read. An adapter can prepare its own entry.
    const currentUrlBefore = reuseOwnedCurrentUrl || !this.adapter.entry.prepareEntry
      ? await this.getUrl().catch(() => '')
      : null;
    ctx.entryUrl = currentUrlBefore;
    let targetUrl = chatUrl || null;
    if (reuseOwnedCurrentUrl && !targetUrl && !projectUrl && this.#ownedLocation(currentUrlBefore)) targetUrl = currentUrlBefore;
    if (targetUrl) {
      const loc = locationFromConversationUrl(targetUrl, { provider: this.vendorId });
      if (expectedProfileScopeId) {
        assertLocationMatchesScope(loc, expectedProfileScopeId, { expectedProvider: this.vendorId });
      }
      submission.scopedIdentity = identityFromOwnedLocation(profileScope, loc);
    } else if (!reuseOwnedCurrentUrl && projectUrl) {
      targetUrl = projectUrl;
    }

    if (typeof this.adapter.entry.prepareEntry === 'function') {
      await this.adapter.entry.prepareEntry(ctx, { chatUrl: targetUrl, projectUrl, timeoutMs });
    } else if (reuseOwnedCurrentUrl) {
      const dest = targetUrl || projectUrl || this.adapter.location.freshChatUrl(currentUrlBefore);
      if (dest && currentUrlBefore !== dest) await this.navigate(dest);
    } else {
      const url = targetUrl || this.adapter.location.freshChatUrl(currentUrlBefore);
      await this.navigate(url);
    }

    const ready = await this.ensureReady({ timeoutMs });
    submission.documentUrl = ready.url || (await this.getUrl().catch(() => null));
    // A fresh chat can identify its account before it has a conversation id.
    const pageScope = this.adapter.location.profileScopeForPage?.(submission.documentUrl, profileScope);
    ctx.inputScope = expectedProfileScopeId || pageScope;
    await ctx.assertPageScope(submission.documentUrl);
    if (pageScope && imageGeneration && submission.recordSubmission) {
      const record = submission.recordSubmission;
      submission.recordSubmission = (state) => record(state, pageScope);
    }
    const replyUrl = ctx.options.expectedConversationUrl;
    if ((pageScope || replyUrl) && typeof this.page.beginNavigationGuard === 'function') {
      ctx.inputGuard = await this.page.beginNavigationGuard((url) => {
        if (pageScope) this.adapter.location.assertPageScope(url, pageScope);
        return !replyUrl || !!url && sameConversationDocumentUrl(replyUrl, url);
      });
      await ctx.assertPageScope();
    }
    const location = this.#ownedLocation(submission.documentUrl);
    if (location && !submission.scopedIdentity) {
      submission.scopedIdentity = identityFromOwnedLocation(profileScope, location);
    }

    // 2. Surface, picker confirmation, and mode capabilities (fail-closed before composer work)
    submission.step = 'mode';
    if (typeof this.adapter.entry.ensureSurface === 'function') {
      await this.adapter.entry.ensureSurface(ctx, {
        ready,
        timeoutMs,
        surface: pickerIntent.surface,
        pickerIntent,
        research,
        imageGeneration
      });
    }
    let confirmedPicker = null;
    if (applyPicker && hasExplicitPickerRequest(pickerIntent) && !pickerIntent.optOut) {
      await this.emitProgress({ phase: 'applying_picker' });
      confirmedPicker = await this.adapter.picker.applySelection(ctx, pickerIntent, {
        timeoutMs: Math.min(timeoutMs, 20_000),
        research,
        imageGeneration
      });
      if (!confirmedPicker?.confirmed) {
        throw namedError('picker_confirmation_failed', {
          vendorId: this.vendorId,
          requested: pickerIntent,
          availableOptions: confirmedPicker?.availableOptions || null
        });
      }
      await this.emitProgress({ phase: 'picker_confirmed', pickerConfirmation: confirmedPicker });
      await this.adapter.picker.reportSelection?.(ctx, pickerIntent, confirmedPicker);
    }
    submission.confirmedPicker = confirmedPicker;
    return confirmedPicker;
  }

  async #prepareAndDispatch(ctx, { prompt, attachments = [], ...entry }) {
    const { submission, assertAttemptActive } = ctx;
    const { pickerIntent, research = false, imageGeneration = false } = entry;
    const replyUrl = ctx.options.expectedConversationUrl;
    const confirmedPicker = await this.#enterAndSelect(ctx, entry);

    let imageTool = null;
    if (imageGeneration && this.adapter.capabilities.imageGen.enableTool) {
      imageTool = await this.adapter.capabilities.imageGen.enableTool(ctx, { pickerIntent, confirmedPicker });
    }
    if (research) {
      ctx.research = await this.adapter.capabilities.research.enableMode(ctx, { pickerIntent, confirmedPicker });
    }

    // 3. Attachments + pre-send baseline + prompt staging
    submission.step = 'send';
    const attachmentReport = attachments.length ? await this.#attachFiles(ctx, attachments) : [];
    if (replyUrl) await ctx.assertPageScope();
    const baseline = await this.adapter.wait.readBaseline(ctx);
    submission.preSendBaseline = baseline?.submissionEvidence ?? baseline;

    if (replyUrl) await ctx.assertPageScope();
    const typing = typeof this.adapter.composer.stagePrompt === 'function'
      ? await this.adapter.composer.stagePrompt(ctx, { prompt, baseline })
      : await this.stagePrompt(ctx, { prompt, baseline });

    // 4. Wait for Send readiness, then re-confirm picker once right before dispatch
    if (typeof this.adapter.composer.awaitSendReady === 'function') {
      await this.adapter.composer.awaitSendReady(ctx, {
        prompt,
        baseline,
        confirmedPicker,
        attachmentReport,
        imageTool
      });
    }
    if (confirmedPicker && typeof this.adapter.picker.readConfirmationLabel === 'function') {
      const reconfirmed = await this.adapter.picker.readConfirmationLabel(ctx, {
        requested: pickerIntent,
        confirmedPicker
      });
      if (reconfirmed?.ok === false) {
        throw namedError('picker_confirmation_failed', {
          vendorId: this.vendorId,
          reason: reconfirmed.reason || 'picker_drifted_before_send',
          availableOptions: reconfirmed.availableOptions || null
        });
      }
    }
    this.throwIfStopRequested();
    assertAttemptActive();
    if (replyUrl) await ctx.assertPageScope();

    // Multi-gesture composers checkpoint each possible submission, including
    // scripts that check the surface and submit in one browser evaluation.
    if (!this.adapter.composer.recordsDispatchPerGesture) {
      await submission.recordDispatchPossible({ documentUrl: submission.documentUrl });
    }

    const sendReceipt = await this.adapter.composer.clickSend(ctx, {
      prompt,
      baseline,
      confirmedPicker,
      attachmentReport,
      imageTool
    });
    if (submission.stage === 'not_submitted') {
      throw namedError('submission_not_recorded', { reason: 'missing_dispatch_evidence' });
    }
    assertAttemptActive();
    if (sendReceipt?.acknowledged) {
      submission.recordSubmissionObserved(sendReceipt);
    }

    return { baseline, typing, confirmedPicker, attachmentReport, imageTool, sendReceipt };
  }

  async send(options = {}) {
    const {
      text = '',
      prompt = text,
      timeoutMs = 60_000,
      stopAfterSend = false,
      onProgress = null,
      recordSubmission = null,
      onStageChange = null,
      chatUrl = null,
      projectUrl = null,
      expectedProfileScopeId = null
    } = options;
    const body = String(prompt ?? '');
    if (!body.trim()) throw namedError('missing_prompt');
    if (body.length > 200_000) throw namedError('prompt_too_large');
    this.#assertNotQuarantined();

    return await this.#runAttempt({
      kind: 'send',
      onProgress,
      recordSubmission,
      onStageChange,
      expectedProfileScopeId,
      options,
      execute: async (ctx) => {
        const { attemptId, submission } = ctx;
        const { typing, sendReceipt } = await this.#prepareAndDispatch(ctx, {
          prompt: body,
          timeoutMs,
          chatUrl,
          projectUrl,
          expectedProfileScopeId,
          reuseOwnedCurrentUrl: true,
          pickerIntent: parsePickerRequest({}),
          applyPicker: false
        });

        let stopped = null;
        if (this.adapter.composer.finishSend) {
          const result = await this.adapter.composer.finishSend(ctx, { stopAfterSend, timeoutMs });
          assertNoForbiddenSecrets(result, { field: 'sendResult' });
          return result;
        }
        if (stopAfterSend) {
          stopped = await this.requestStop({ reason: 'stop_after_send' });
        }
        const conversationUrl = await this.getUrl().catch(() => submission.documentUrl);
        const sendResult = {
          ok: true,
          sent: true,
          vendorId: this.vendorId,
          attemptId,
          submissionStage: submission.stage,
          conversationUrl,
          sendReceipt,
          typing,
          ...(stopped ? { stopped } : {})
        };
        assertNoForbiddenSecrets(sendResult, { field: 'sendResult' });
        return sendResult;
      }
    });
  }

  async downloadConversationArtifacts(options = {}) {
    const cap = this.requireCapability('conversationArtifacts');
    return await this.runExclusive(async () => {
      const ctx = this.adapterContext();
      const result = await cap.download(ctx, options);
      assertNoForbiddenSecrets(result, { field: 'downloadConversationArtifacts' });
      return result;
    });
  }

  // Lists the chats the page shows beside a conversation. Sends nothing and opens none.
  async listConversations(options = {}) {
    const { list } = this.requireCapability('conversationList');
    return await this.runExclusive(async () => {
      const result = await list(this.adapterContext(), options);
      assertNoForbiddenSecrets(result, { field: 'listConversations' });
      return result;
    });
  }

  // Parses the unified picker request (preserving effort: 0 and fast: false).
  #pickerIntentFor(options) {
    const parsedPicker = parsePickerRequest(options);
    const aliasPatch = typeof this.adapter.picker.resolveLegacyAliases === 'function'
      ? this.adapter.picker.resolveLegacyAliases(parsedPicker, options)
      : null;
    return mergeResolvedLegacyAliases(parsedPicker, aliasPatch);
  }

  // Selects a mode, model or level on the page the tab shows, as a query does,
  // and returns the picker's confirmation. The page keeps the selection. On Kimi
  // the surface check removes files left in the composer, as before a query.
  async selectMode({ timeoutMs = 30_000, onProgress = null, ...request } = {}) {
    const pickerIntent = this.#pickerIntentFor(request);
    return await this.#runAttempt({
      kind: 'select',
      onProgress,
      options: {},
      execute: (ctx) => this.#enterAndSelect(ctx, { timeoutMs, pickerIntent, applyPicker: true })
    });
  }

  async query(options = {}) {
    const {
      prompt,
      attachments = [],
      timeoutMs = 10 * 60_000,
      onProgress = null,
      recordSubmission = null,
      onStageChange = null,
      chatUrl = null,
      projectUrl = null,
      research = false,
      imageGeneration = false,
      imageOutDir = null,
      maxImages = 6,
      recipient = undefined,
      previousAttempt = null,
      expectedProfileScopeId = null
    } = options;

    if (recipient?.kind && recipient.kind !== 'chat') {
      this.requireCapability('dot', 'recipient_conflict');
    }
    if (typeof prompt !== 'string' || !prompt.trim()) throw namedError('missing_prompt');
    if (prompt.length > 200_000) throw namedError('prompt_too_large');
    if (research) this.requireCapability('research');
    if (imageGeneration) {
      const imageGen = this.requireCapability('imageGen');
      if (imageGen.enableTool && !String(imageOutDir || '').trim()) throw namedError('image_output_dir_missing');
    }
    if (previousAttempt) verifyRetryAllowed(previousAttempt);

    const pickerIntent = this.#pickerIntentFor(options);

    this.#assertNotQuarantined();

    return await this.#runAttempt({
      kind: research ? 'research' : 'query',
      onProgress,
      recordSubmission,
      onStageChange,
      expectedProfileScopeId,
      options,
      execute: async (ctx) => {
        const { attemptId, submission } = ctx;
        const { baseline, typing, confirmedPicker, attachmentReport, sendReceipt } = await this.#prepareAndDispatch(ctx, {
          prompt,
          timeoutMs,
          chatUrl,
          projectUrl,
          expectedProfileScopeId,
          reuseOwnedCurrentUrl: false,
          pickerIntent,
          applyPicker: true,
          research,
          imageGeneration,
          attachments
        });

        // 6. Wait for provider-specific new assistant turn + qualification evidence
        submission.step = 'wait';
        await this.emitProgress({ phase: 'waiting_for_response', blocked: false, blockedKind: null, blockedTitle: null });
        const waited = await this.#waitForQualification(ctx, {
          baseline,
          timeoutMs,
          imageGeneration,
          attemptId,
          submission
        });

        // 7. Capture answer + prompt delivery + post-answer per-axis picker verification
        submission.step = 'capture';
        if (options.expectedConversationUrl) await ctx.assertPageScope();
        let captured;
        if (typeof this.adapter.capture.captureAnswer === 'function') {
          captured = await this.adapter.capture.captureAnswer(ctx, {
            baseline,
            waited,
            imageGeneration,
            imageOutDir,
            maxImages
          });
        } else {
          captured = await this.evalScript(captureAnswer, this.adapter.selectors || {});
        }
        const conversationUrl = Object.hasOwn(captured?.meta || {}, 'conversationUrl')
          ? captured.meta.conversationUrl
          : await this.getUrl().catch(() => submission.documentUrl);
        if (options.expectedConversationUrl) await ctx.assertPageScope(conversationUrl);
        const lastUserText = !research && typeof this.adapter.composer.readLastUserText === 'function'
          ? await this.adapter.composer.readLastUserText(ctx).catch(() => null)
          : null;
        const promptDelivery = promptDeliveryFor(prompt, lastUserText);

        const responseMeta = !research && this.adapter.capabilities?.responseMetadata?.read
          ? await this.adapter.capabilities.responseMetadata.read(ctx, { pickerIntent, captured, conversationUrl })
          : null;
        let pickerVerification = null;
        if (!research && typeof this.adapter.picker.readAfterAnswer === 'function') {
          const rawVerif = await this.adapter.picker.readAfterAnswer(ctx, {
            requested: pickerIntent,
            confirmedBeforeSend: confirmedPicker,
            answerProof: submission.answerProof,
            responseMeta,
            conversationUrl
          });
          pickerVerification = rawVerif ? createPickerVerification(rawVerif) : null;
        }
        const degradedFrom = degradedFromPickerVerification(pickerVerification);

        const text = captured?.markdown ?? captured?.text ?? '';
        const result = {
          ...captured?.output,
          text: captured?.sources ? appendSourcesSection(text, captured.sources) : text,
          meta: {
            vendorId: this.vendorId,
            attemptId,
            submissionStage: submission.stage,
            conversationUrl,
            scopedIdentity: submission.scopedIdentity,
            completionEvidence: submission.completionEvidence,
            answerProof: submission.answerProof,
            pickerIntent,
            confirmedPicker,
            pickerVerification,
            ...(degradedFrom ? { degradedFrom } : {}),
            attachments: attachmentReport,
            promptDelivery,
            typing,
            sendReceipt,
            ...(captured?.meta || {}),
            ...responseMeta
          }
        };
        assertNoForbiddenSecrets(result, { field: 'queryResult' });
        await this.emitProgress({ phase: 'answer_captured' });
        return result;
      }
    });
  }

  async #waitForQualification(ctx, { baseline, timeoutMs, imageGeneration, attemptId, submission }) {
    const start = Date.now();
    const hardMs = Math.max(timeoutMs, this.timings.hardResponseMs);
    let lastState = null;
    while (Date.now() - start < hardMs) {
      this.throwIfStopRequested();
      ctx.assertAttemptActive();
      const state = await this.adapter.wait.pollTurnState(ctx, baseline, { imageGeneration, timeoutMs });
      ctx.assertAttemptActive();
      lastState = state;

      if (state?.submissionObserved && SUBMISSION_STAGES.indexOf(submission.stage) < SUBMISSION_STAGES.indexOf('submission_observed')) {
        submission.recordSubmissionObserved(state.submissionReceipt || { observedBy: 'poll' });
      }

      if (state?.terminalError) return { state, turnProof: null, evidence: null };
      if (state?.refusalNotice) {
        throw namedError('send_refused', { notice: state.refusalNotice, stage: 'after_send', attemptId });
      }
      if (state?.providerError) {
        throw namedError('provider_response_error', { detail: state.providerError, attemptId });
      }

      const newTurn = this.adapter.wait.isNewAssistantTurn(state, baseline);
      if (newTurn?.isNew) {
        submission.recordAnswerIdentified(newTurn.proof || { turnId: newTurn.turnId || null });
        const qualified = await this.adapter.wait.qualifyCompletion(state, baseline, ctx, {
          attemptId,
          imageGeneration,
          turnProof: newTurn.proof || null
        });
        ctx.assertAttemptActive();
        if (qualified?.qualified) {
          submission.recordAnswerQualified(qualified.evidence || { kind: 'adapter-qualified' });
          return { state, turnProof: newTurn.proof || null, evidence: qualified.evidence || null };
        }
      }

      if (Date.now() - start >= timeoutMs && !state?.generating && !state?.stopVisible) {
        throw namedError('timeout_waiting_for_response', { timeoutMs, attemptId, lastState });
      }
      await sleep(this.timings.pollMs);
    }
    throw namedError('timeout_waiting_for_response', { timeoutMs: hardMs, attemptId, lastState });
  }

  async #attachFiles(ctx, files) {
    if (!Array.isArray(files) || !files.length) return [];
    await this.emitProgress({ phase: 'uploading_files' });
    if (ctx.options.expectedConversationUrl) await ctx.assertPageScope();
    if (typeof this.adapter.composer.attachFiles === 'function') {
      return await this.adapter.composer.attachFiles(ctx, files);
    }
    const filePaths = files.map((file) => path.resolve(String(file)));
    let totalBytes = 0;
    for (const filePath of filePaths) {
      const stat = await fs.stat(filePath).catch((error) => {
        throw namedError('attachment_unreadable', { file: path.basename(filePath), code: error?.code || null });
      });
      totalBytes += stat.size;
    }
    if (totalBytes > MAX_ATTACHMENT_BYTES) {
      throw namedError('attachment_too_large', { maxBytes: MAX_ATTACHMENT_BYTES, totalBytes });
    }
    const prepared = [];
    for (const filePath of filePaths) {
      const bytes = await fs.readFile(filePath).catch((error) => {
        throw namedError('attachment_unreadable', { file: path.basename(filePath), code: error?.code || null });
      });
      const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
      if (ctx.options.expectedAttachmentHashes && ctx.options.expectedAttachmentHashes[prepared.length] !== sha256) {
        throw namedError('attachment_changed');
      }
      prepared.push({
        name: path.basename(filePath),
        mime: MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        data: bytes.toString('base64'),
        bytes: bytes.length,
        sha256
      });
    }
    const expected = prepared.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }));
    const revealed = typeof this.adapter.composer.revealFileInput === 'function'
      ? await this.adapter.composer.revealFileInput(ctx)
      : null;
    const selectors = this.adapter.selectors || {};
    const inject = async (batch) => {
      const current = ctx.inputScope || ctx.options.expectedConversationUrl ? await this.getUrl() : null;
      await ctx.assertPageScope(current);
      const url = current ? new URL(current) : null;
      const result = await this.evalScript(injectFiles, {
        ...selectors,
        ...(url ? { expectedPage: url.origin + url.pathname } : {}),
        files: batch.map(({ name, mime, data }) => ({ name, mime, data }))
      });
      if (result?.reason === 'conversation_scope_mismatch') throw namedError(result.reason);
      return result;
    };
    let injected;
    try {
      injected = await inject(prepared);
      if (!injected?.ok && injected?.reason === 'file_input_single') {
        for (const file of prepared) {
          injected = await inject([file]);
          if (!injected?.ok) break;
        }
      }
    } finally {
      await revealed?.close?.();
    }
    if (!injected?.ok) {
      throw namedError('attachment_input_missing', { reason: injected?.reason || 'file_input_not_found' });
    }
    const start = Date.now();
    let after = null;
    let match = null;
    while (Date.now() - start < this.timings.uploadMs) {
      this.throwIfStopRequested();
      await sleep(this.timings.pollMs);
      after = typeof this.adapter.composer.readAttachmentChips === 'function'
        ? await this.adapter.composer.readAttachmentChips(ctx)
        : await this.evalScript(readAttachments, selectors);
      const providerErrors = [
        ...(after?.errorTexts || []),
        ...(after?.items || []).filter((item) => item.error).map((item) => item.text)
      ].filter(Boolean);
      if (providerErrors.length) {
        throw namedError('attachment_upload_failed', { reason: 'provider_error', detail: clipText(providerErrors[0], 200) });
      }
      match = matchAttachments(expected, after);
      if (match.done) {
        return match.report.map(({ name, bytes, sha256, matchedBy }) => ({ name, bytes, sha256, matchedBy }));
      }
    }
    if (match?.anyPending) throw namedError('attachment_upload_stalled');
    throw namedError('attachment_not_shown', { expected: expected.map((i) => i.name) });
  }

  async stagePrompt(ctx, { prompt, baseline }) {
    const selectors = this.adapter.selectors || {};
    this.throwIfStopRequested();
    await this.emitProgress({ phase: 'typing_prompt' });
    await ctx.assertPageScope();
    const composer = await this.evalScript(readComposer, selectors);
    if (!composer?.found) throw namedError('prompt_focus_failed', { reason: 'composer_not_found' });
    await this.clickRect(composer.rect, ctx.assertPageScope);
    const focus = await this.evalScript(focusComposer, selectors);
    if (!focus?.found) throw namedError('prompt_focus_failed', { reason: 'composer_not_found' });
    let mismatch = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await ctx.assertPageScope();
      await this.page.sendKey('A', { modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      await this.evalScript((a, h) => {
        const node = h.first(a.composer);
        if (!node) return;
        if (node.matches?.('textarea, input')) node.select?.();
        else window.getSelection?.()?.selectAllChildren(node);
      }, selectors).catch(() => {});
      await ctx.assertPageScope();
      await this.page.sendKey('Backspace');
      const lines = prompt.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        this.throwIfStopRequested();
        if (lines[i]) {
          await ctx.assertPageScope();
          await this.page.insertText(lines[i]);
        }
        if (i < lines.length - 1) {
          await ctx.submission.recordDispatchPossible({ reason: 'shift_enter_newline' });
          this.throwIfStopRequested();
          await ctx.assertPageScope();
          await this.page.sendKey('Enter', { modifiers: ['shift'] });
        }
      }
      const afterTyping = await this.evalScript(readTurns, selectors);
      if (afterTyping.userTurns > Number(baseline?.userTurns || 0)) {
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
        const latestUser = typeof this.adapter.composer.readLastUserText === 'function'
          ? await this.adapter.composer.readLastUserText(ctx).catch(() => null)
          : null;
        const promptOneLine = norm(prompt);
        const latestOneLine = norm(latestUser);
        const matchesPrompt = !latestOneLine || promptOneLine.includes(latestOneLine) || latestOneLine.includes(promptOneLine);
        if (matchesPrompt) {
          ctx.submission.recordSubmissionObserved({ observedBy: 'early_user_turn' });
          throw namedError('prompt_sent_early', { userTurns: afterTyping.userTurns });
        }
      }
      const staged = await this.evalScript(readComposer, selectors);
      if (!staged?.found) throw namedError('missing_staged_prompt', { reason: 'composer_not_found' });
      mismatch = compareStagedPrompt(prompt, staged.text, { usesValue: staged.usesValue });
      if (!mismatch) return { attempts: attempt };
      if (mismatch.trailingExtra > 0) {
        const trimmed = mismatch.trailingExtra;
        for (let i = 0; i < trimmed; i += 1) {
          await ctx.assertPageScope();
          await this.page.sendKey('Backspace');
        }
        const retrimmed = await this.evalScript(readComposer, selectors);
        mismatch = compareStagedPrompt(prompt, retrimmed?.text, { usesValue: retrimmed?.usesValue });
        if (!mismatch) return { attempts: attempt, trimmedTrailingChars: trimmed };
      }
    }
    throw namedError('prompt_staging_failed', mismatch);
  }

  adapterContext({ attemptId = null, submission = null, assertAttemptActive = null, kind = null, options = {} } = {}) {
    const ctx = {
      core: this,
      kind,
      options,
      tabId: this.tabId,
      page: this.page,
      vendorId: this.vendorId,
      vendorName: this.vendorName,
      profileNamespace: this.profileNamespace,
      timings: this.timings,
      attemptId,
      submission,
      assertAttemptActive: assertAttemptActive || (() => this.#assertNotQuarantined()),
      isAttemptCurrent: (id) => Boolean(id && id === this.activeAttemptId && !this.isQuarantined()),
      assertPageScope: async (url) => {
        if (ctx.inputGuard && !ctx.inputGuard.isStable()) throw namedError('conversation_scope_mismatch');
        if (!url && ctx.inputGuard) return;
        const expected = options?.expectedConversationUrl;
        if (!ctx.inputScope && !expected) return;
        const current = url ?? await this.getUrl();
        if (expected && (!current || !sameConversationDocumentUrl(expected, current))) throw namedError('conversation_scope_mismatch');
        if (ctx.inputScope) getProviderDescriptor(this.adapter.id).location.assertPageScope(current, ctx.inputScope);
      },
      evalScript: (fn, args = {}) => this.evalScript(fn, args),
      clickRect: (rect, beforeInput) => this.clickRect(rect,
        beforeInput ?? (options?.expectedConversationUrl ? ctx.assertPageScope : null)),
      emitProgress: (patch) => this.emitProgress(patch),
      throwIfStopRequested: () => {
        this.throwIfStopRequested();
        if (options?.expectedConversationUrl && ctx.inputGuard && !ctx.inputGuard.isStable()) {
          throw namedError('conversation_scope_mismatch');
        }
      },
      sleep
    };
    ctx.waitFor = (read, accept, options) => waitFor(ctx, read, accept, options);
    return ctx;
  }

  throwIfStopRequested() {
    if (this.currentRun?.requested) {
      throw namedError('query_aborted', {
        reason: this.currentRun.reason || 'user_stop',
        requestedAt: this.currentRun.requestedAt || null
      });
    }
  }

  async emitProgress(patch) {
    if (!this.currentRun?.onProgress) return;
    try {
      await this.currentRun.onProgress(patch);
    } catch {}
  }

  async #enterBlockedState(info) {
    if (this.blocked) return;
    this.blocked = true;
    await this.emitProgress({ phase: 'blocked', blocked: true, blockedKind: info?.kind || 'ui' });
    try { await this.onBlocked?.(info); } catch {}
  }

  async #exitBlockedStateIfNeeded() {
    if (!this.blocked) return;
    this.blocked = false;
    await this.emitProgress({ blocked: false, blockedKind: null, blockedTitle: null });
    try { await this.onUnblocked?.(); } catch {}
  }
}

export { readPageState, readComposer, readSendButton, readTurns, readLastUserText, readAttachments };
