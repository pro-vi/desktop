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
  locationFromConversationUrl
} from './provider-location.mjs';
import { isSupportedProviderId } from './providers/descriptors.mjs';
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
  'conversationArtifacts'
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
  imageDownloadMs: 120_000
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
    this.exclusiveTail = Promise.resolve();
    this.exclusiveStorage = new AsyncLocalStorage();
    this.exclusiveToken = Symbol('ProviderCore.exclusive');
    this.blocked = false;
    this.quarantined = false;
    this.quarantineReason = null;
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
    this.quarantined = true;
    this.quarantineReason = String(reason || 'operation_quarantined');
    // Revoke active attempt token so late callbacks from a timed-out or failed
    // operation can never advance or qualify a subsequent run.
    this.activeAttemptId = null;
  }

  clearQuarantine() {
    this.quarantined = false;
    this.quarantineReason = null;
  }

  isQuarantined() {
    return this.quarantined;
  }

  #assertNotQuarantined() {
    if (this.quarantined) {
      throw namedError('tab_quarantined', { vendorId: this.vendorId, reason: this.quarantineReason });
    }
  }

  // FIFO exclusive execution lock for this tab. Reentrant calls from the same
  // async execution context run inline so nested controller operations cannot
  // deadlock, while concurrent callers stay strictly serialized.
  runExclusive(fn) {
    if (this.exclusiveStorage.getStore() === this.exclusiveToken) {
      return Promise.resolve().then(fn);
    }
    const run = this.exclusiveTail.then(() => this.exclusiveStorage.run(this.exclusiveToken, fn));
    this.exclusiveTail = run.catch(() => {});
    return run;
  }

  async evalScript(fn, args = {}) {
    return await this.page.evaluate(pageScript(fn, args));
  }

  async clickRect(rect) {
    if (!rect || !(rect.w > 0) || !(rect.h > 0)) {
      throw namedError('click_target_missing');
    }
    const x = Math.round(rect.x + rect.w / 2);
    const y = Math.round(rect.y + rect.h / 2);
    await this.page.moveMouse(x, y);
    await this.page.mouseDown(x, y, { button: 'left', clickCount: 1 });
    await this.page.mouseUp(x, y, { button: 'left', clickCount: 1 });
  }

  async navigate(url) {
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(namedError('timeout_waiting_for_navigation', { timeoutMs: this.timings.navigationMs })),
        this.timings.navigationMs
      );
    });
    try {
      await Promise.race([Promise.resolve().then(() => this.page.navigate(url)), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async getUrl() {
    return await this.page.getUrl();
  }

  async readPageText({ maxChars = 200_000 } = {}) {
    if (typeof this.adapter.capture.readPageText === 'function') {
      return await this.adapter.capture.readPageText(this.#adapterContext(), { maxChars });
    }
    const cap = Math.max(0, Math.floor(Number(maxChars) || 0));
    const result = await this.evalScript(readPageText, { maxChars: cap });
    const text = String(result?.text || '');
    const totalChars = Number.isFinite(Number(result?.totalChars)) ? Number(result.totalChars) : text.length;
    return { text, truncated: totalChars > cap, totalChars };
  }

  async detectChallenge() {
    const ctx = this.#adapterContext();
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
    await this.#emitProgress({ phase: 'waiting_for_ready', blocked: false, blockedKind: null, blockedTitle: null });
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      this.#throwIfStopRequested();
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
      clicked = Boolean(await this.adapter.composer.clickStop(this.#adapterContext()).catch(() => false));
    }
    return { ok: true, requested: Boolean(this.currentRun) || clicked, clicked };
  }

  // Read-only conditionally aware picker discovery executed strictly under
  // runExclusive. Never sends a prompt and restores only overlays it opened.
  async listProviderOptions({ timeoutMs = 30_000 } = {}) {
    return await this.runExclusive(async () => {
      this.#assertNotQuarantined();
      const ctx = this.#adapterContext();
      const ready = await this.ensureReady({ timeoutMs });
      const raw = await this.adapter.picker.listOptions(ctx, { ready });
      return createProviderOptionsSnapshot({
        vendorId: this.vendorId,
        tabId: this.tabId,
        url: raw?.url || ready.url || (await this.getUrl().catch(() => '')),
        discoveredAt: raw?.discoveredAt || new Date().toISOString(),
        current: raw?.current || {},
        models: raw?.models || [],
        efforts: raw?.efforts || [],
        surfaces: raw?.surfaces || [],
        tools: raw?.tools || []
      });
    });
  }

  async captureConversation(options = {}) {
    const execute = async () => {
      this.#assertNotQuarantined();
      const mode = options.mode === 'tail' ? 'tail' : 'full';
      const expandHistoricalInteractive = options.expandHistoricalInteractive === true;
      const ctx = this.#adapterContext();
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
    };
    return options.alreadyExclusive ? await execute() : await this.runExclusive(execute);
  }

  async prepareChatEntry({ chatUrl = null, projectUrl = null, timeoutMs = 30_000 } = {}) {
    return await this.runExclusive(async () => {
      this.#assertNotQuarantined();
      const ctx = this.#adapterContext();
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
      kind: 'send',
      requested: false,
      requestedAt: null,
      reason: null,
      onProgress,
      sendClicked: false,
      pageNotices: [],
      submission
    };
    this.currentRun = run;
    this.lastSubmissionAttempt = submission;

    let scopedIdentity = null;
    let mutationStarted = false;
    const activeProfileScope = expectedProfileScopeId || this.profileNamespace;
    const baseRecordDispatchPossible = submission.recordDispatchPossible;
    submission.recordDispatchPossible = async (details = null) => {
      const prevStage = submission.stage;
      const nextStage = await baseRecordDispatchPossible(details);
      if (prevStage === 'not_submitted' && nextStage !== 'not_submitted' && !mutationStarted) {
        if (!scopedIdentity) {
          const candidateUrl = details?.documentUrl || submission.documentUrl || (await this.getUrl().catch(() => null));
          if (candidateUrl) {
            try {
              const liveLoc = locationFromConversationUrl(candidateUrl, { provider: this.vendorId });
              scopedIdentity = identityFromOwnedLocation(activeProfileScope, liveLoc);
              submission.scopedIdentity = scopedIdentity;
            } catch {}
          }
        }
        if (scopedIdentity) {
          mutationStarted = true;
          await this.onMutationStart?.({
            identity: scopedIdentity,
            identityKey: formatConversationIdentity(scopedIdentity),
            documentUrl: details?.documentUrl || submission.documentUrl || null,
            attemptId
          });
        }
      }
      return nextStage;
    };
    const assertAttemptActive = () => {
      if (this.activeAttemptId !== attemptId || this.quarantined) {
        throw namedError('stale_attempt_ignored', { attemptId, activeAttemptId: this.activeAttemptId });
      }
    };

    try {
      const ctx = this.#adapterContext({ attemptId, submission, assertAttemptActive });
      const currentUrlBefore = await this.getUrl().catch(() => '');
      let targetUrl = chatUrl || null;
      if (!targetUrl && !projectUrl && currentUrlBefore) {
        try {
          const liveLoc = locationFromConversationUrl(currentUrlBefore, { provider: this.vendorId });
          if (liveLoc) targetUrl = currentUrlBefore;
        } catch {}
      }
      if (targetUrl) {
        const loc = locationFromConversationUrl(targetUrl, { provider: this.vendorId });
        if (expectedProfileScopeId) {
          assertLocationMatchesScope(loc, expectedProfileScopeId, { expectedProvider: this.vendorId });
        }
        scopedIdentity = identityFromOwnedLocation(activeProfileScope, loc);
      }

      if (typeof this.adapter.entry.prepareEntry === 'function') {
        await this.adapter.entry.prepareEntry(ctx, { chatUrl: targetUrl, projectUrl, timeoutMs });
      } else {
        const dest = targetUrl || projectUrl || this.adapter.location.freshChatUrl(currentUrlBefore);
        if (dest && currentUrlBefore !== dest) await this.navigate(dest);
      }
      const ready = await this.ensureReady({ timeoutMs });
      submission.documentUrl = ready.url || (await this.getUrl().catch(() => null));
      if (!scopedIdentity && submission.documentUrl) {
        try {
          const liveLoc = locationFromConversationUrl(submission.documentUrl, { provider: this.vendorId });
          scopedIdentity = identityFromOwnedLocation(activeProfileScope, liveLoc);
        } catch {}
      }
      submission.scopedIdentity = scopedIdentity;

      submission.step = 'mode';
      if (typeof this.adapter.entry.ensureSurface === 'function') {
        await this.adapter.entry.ensureSurface(ctx, {
          surface: null,
          pickerIntent: parsePickerRequest({}),
          research: false,
          imageGeneration: false
        });
      }

      submission.step = 'send';
      const baseline = await this.adapter.wait.readBaseline(ctx);
      submission.preSendBaseline = baseline;
      const typing = typeof this.adapter.composer.stagePrompt === 'function'
        ? await this.adapter.composer.stagePrompt(ctx, { prompt: body, baseline })
        : await this.#defaultStagePrompt(ctx, { prompt: body, baseline });

      if (typeof this.adapter.composer.awaitSendReady === 'function') {
        await this.adapter.composer.awaitSendReady(ctx, {
          prompt: body,
          baseline,
          confirmedPicker: null,
          attachmentReport: [],
          imageTool: null
        });
      }
      this.#throwIfStopRequested();
      assertAttemptActive();

      await submission.recordDispatchPossible({ documentUrl: submission.documentUrl });
      this.#throwIfStopRequested();
      assertAttemptActive();

      const sendReceipt = await this.adapter.composer.clickSend(ctx, {
        prompt: body,
        baseline,
        confirmedPicker: null,
        attachmentReport: [],
        imageTool: null
      });
      run.sendClicked = true;
      assertAttemptActive();
      if (sendReceipt?.acknowledged) {
        submission.recordSubmissionObserved(sendReceipt);
      }

      let stopped = null;
      if (stopAfterSend) {
        stopped = await this.requestStop({ reason: 'stop_after_send' });
      }
      const conversationUrl = await this.getUrl().catch(() => submission.documentUrl);
      if (scopedIdentity && mutationStarted) {
        await this.onMutationResolved?.({
          identity: scopedIdentity,
          identityKey: formatConversationIdentity(scopedIdentity),
          state: sendReceipt?.acknowledged ? 'idle' : 'submission_uncertain',
          attemptId
        });
      }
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
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attemptId = attemptId;
        error.submissionStage = submission.stage;
        stampRunFailure(error, submission);
      }
      if (scopedIdentity && mutationStarted) {
        const nextMutationState = submission.stage === 'not_submitted' ? 'idle' : 'submission_uncertain';
        try {
          await this.onMutationResolved?.({
            identity: scopedIdentity,
            identityKey: formatConversationIdentity(scopedIdentity),
            state: nextMutationState,
            attemptId
          });
        } catch {}
      }
      throw error;
    } finally {
      if (this.currentRun === run) this.currentRun = null;
      if (this.activeAttemptId === attemptId) this.activeAttemptId = null;
    }
  }

  async downloadConversationArtifacts(options = {}) {
    const cap = this.requireCapability('conversationArtifacts');
    return await this.runExclusive(async () => {
      this.#assertNotQuarantined();
      const ctx = this.#adapterContext();
      const result = await cap.download(ctx, options);
      assertNoForbiddenSecrets(result, { field: 'downloadConversationArtifacts' });
      return result;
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
      this.requireCapability('imageGen');
      if (!String(imageOutDir || '').trim()) throw namedError('image_output_dir_missing');
    }
    if (previousAttempt) verifyRetryAllowed(previousAttempt);

    // Parse unified picker request (preserving effort: 0 and fast: false).
    const parsedPicker = parsePickerRequest(options);
    const aliasPatch = typeof this.adapter.picker.resolveLegacyAliases === 'function'
      ? this.adapter.picker.resolveLegacyAliases(parsedPicker, options)
      : null;
    const pickerIntent = mergeResolvedLegacyAliases(parsedPicker, aliasPatch);

    this.#assertNotQuarantined();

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
      kind: 'query',
      requested: false,
      requestedAt: null,
      reason: null,
      onProgress,
      sendClicked: false,
      pageNotices: [],
      submission
    };
    this.currentRun = run;
    this.lastSubmissionAttempt = submission;

    let scopedIdentity = null;
    let mutationStarted = false;
    const activeProfileScope = expectedProfileScopeId || this.profileNamespace;
    const baseRecordDispatchPossible = submission.recordDispatchPossible;
    submission.recordDispatchPossible = async (details = null) => {
      const prevStage = submission.stage;
      const nextStage = await baseRecordDispatchPossible(details);
      if (prevStage === 'not_submitted' && nextStage !== 'not_submitted' && !mutationStarted) {
        if (!scopedIdentity) {
          const candidateUrl = details?.documentUrl || submission.documentUrl || (await this.getUrl().catch(() => null));
          if (candidateUrl) {
            try {
              const liveLoc = locationFromConversationUrl(candidateUrl, { provider: this.vendorId });
              scopedIdentity = identityFromOwnedLocation(activeProfileScope, liveLoc);
              submission.scopedIdentity = scopedIdentity;
            } catch {}
          }
        }
        if (scopedIdentity) {
          mutationStarted = true;
          await this.onMutationStart?.({
            identity: scopedIdentity,
            identityKey: formatConversationIdentity(scopedIdentity),
            documentUrl: details?.documentUrl || submission.documentUrl || null,
            attemptId
          });
        }
      }
      return nextStage;
    };

    const assertAttemptActive = () => {
      if (this.activeAttemptId !== attemptId || this.quarantined) {
        throw namedError('stale_attempt_ignored', { attemptId, activeAttemptId: this.activeAttemptId });
      }
    };

    try {
      const ctx = this.#adapterContext({ attemptId, submission, assertAttemptActive });

      // 1. Entry & scope verification
      let targetUrl = null;
      if (chatUrl) {
        const loc = locationFromConversationUrl(chatUrl, { provider: this.vendorId });
        if (expectedProfileScopeId) {
          assertLocationMatchesScope(loc, expectedProfileScopeId, { expectedProvider: this.vendorId });
        }
        scopedIdentity = identityFromOwnedLocation(activeProfileScope, loc);
        targetUrl = chatUrl;
      } else if (projectUrl) {
        targetUrl = projectUrl;
      }

      if (typeof this.adapter.entry.prepareEntry === 'function') {
        await this.adapter.entry.prepareEntry(ctx, { chatUrl: targetUrl, projectUrl, timeoutMs });
      } else {
        const currentUrl = await this.getUrl().catch(() => '');
        const url = targetUrl || this.adapter.location.freshChatUrl(currentUrl);
        await this.navigate(url);
      }

      const ready = await this.ensureReady({ timeoutMs });
      run.pageVisibility = ready.visibility;
      submission.documentUrl = ready.url || (await this.getUrl().catch(() => null));
      if (!scopedIdentity && submission.documentUrl) {
        try {
          const liveLoc = locationFromConversationUrl(submission.documentUrl, { provider: this.vendorId });
          scopedIdentity = identityFromOwnedLocation(activeProfileScope, liveLoc);
        } catch {}
      }
      submission.scopedIdentity = scopedIdentity;

      // 2. Surface & picker confirmation (fail-closed before composer work)
      submission.step = 'mode';
      if (typeof this.adapter.entry.ensureSurface === 'function') {
        await this.adapter.entry.ensureSurface(ctx, {
          surface: pickerIntent.surface,
          pickerIntent,
          research,
          imageGeneration
        });
      }
      let confirmedPicker = null;
      if (hasExplicitPickerRequest(pickerIntent) && !pickerIntent.optOut) {
        await this.#emitProgress({ phase: 'applying_picker' });
        confirmedPicker = await this.adapter.picker.applySelection(ctx, pickerIntent, {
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
        await this.#emitProgress({ phase: 'picker_confirmed' });
      }
      submission.confirmedPicker = confirmedPicker;

      let imageTool = null;
      if (imageGeneration) {
        imageTool = await this.adapter.capabilities.imageGen.enableTool(ctx, { pickerIntent, confirmedPicker });
      }
      if (research) {
        await this.adapter.capabilities.research.enableMode(ctx, { pickerIntent, confirmedPicker });
      }

      // 3. Attachments + pre-send baseline + prompt staging
      submission.step = 'send';
      const attachmentReport = await this.#attachFiles(ctx, attachments);
      const baseline = await this.adapter.wait.readBaseline(ctx);
      submission.preSendBaseline = baseline;

      let typing = null;
      if (typeof this.adapter.composer.stagePrompt === 'function') {
        typing = await this.adapter.composer.stagePrompt(ctx, { prompt, baseline });
      } else {
        typing = await this.#defaultStagePrompt(ctx, { prompt, baseline });
      }

      // 4. Final pre-send re-read confirmation of picker / surface / attachments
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
      if (typeof this.adapter.composer.awaitSendReady === 'function') {
        await this.adapter.composer.awaitSendReady(ctx, {
          prompt,
          baseline,
          confirmedPicker,
          attachmentReport,
          imageTool
        });
      }
      this.#throwIfStopRequested();
      assertAttemptActive();

      // 5. Monotonic dispatch gate: record dispatch_possible & mutation start BEFORE clickSend.
      await submission.recordDispatchPossible({ documentUrl: submission.documentUrl });
      this.#throwIfStopRequested();
      assertAttemptActive();

      const sendReceipt = await this.adapter.composer.clickSend(ctx, {
        prompt,
        baseline,
        confirmedPicker,
        attachmentReport,
        imageTool
      });
      run.sendClicked = true;
      assertAttemptActive();
      if (sendReceipt?.acknowledged) {
        submission.recordSubmissionObserved(sendReceipt);
      }

      // 6. Wait for provider-specific new assistant turn + qualification evidence
      submission.step = 'wait';
      await this.#emitProgress({ phase: 'waiting_for_response' });
      const waited = await this.#waitForQualification(ctx, {
        baseline,
        timeoutMs,
        imageGeneration,
        attemptId,
        submission
      });

      // 7. Capture answer + prompt delivery + post-answer per-axis picker verification
      submission.step = 'capture';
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
      const conversationUrl = await this.getUrl().catch(() => submission.documentUrl);
      const lastUserText = typeof this.adapter.composer.readLastUserText === 'function'
        ? await this.adapter.composer.readLastUserText(ctx).catch(() => null)
        : null;
      const promptDelivery = promptDeliveryFor(prompt, lastUserText);

      let pickerVerification = null;
      if (typeof this.adapter.picker.readAfterAnswer === 'function') {
        const rawVerif = await this.adapter.picker.readAfterAnswer(ctx, {
          requested: pickerIntent,
          confirmedBeforeSend: confirmedPicker,
          answerProof: submission.answerProof,
          conversationUrl
        });
        pickerVerification = rawVerif ? createPickerVerification(rawVerif) : null;
      }
      const degradedFrom = degradedFromPickerVerification(pickerVerification);

      if (scopedIdentity && mutationStarted) {
        await this.onMutationResolved?.({
          identity: scopedIdentity,
          identityKey: formatConversationIdentity(scopedIdentity),
          state: 'idle',
          attemptId
        });
      }

      await this.#emitProgress({ phase: 'answer_captured' });
      const text = captured?.markdown ?? captured?.text ?? '';
      const result = {
        text: captured?.sources ? appendSourcesSection(text, captured.sources) : text,
        meta: {
          vendorId: this.vendorId,
          attemptId,
          submissionStage: submission.stage,
          conversationUrl,
          scopedIdentity,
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
          ...(run.pageNotices?.length && !captured?.meta?.pageNotices ? { pageNotices: [...run.pageNotices] } : {}),
          ...(captured?.meta || {})
        }
      };
      assertNoForbiddenSecrets(result, { field: 'queryResult' });
      return result;
    } catch (error) {
      if (error && typeof error === 'object') {
        error.attemptId = attemptId;
        error.submissionStage = submission.stage;
        stampRunFailure(error, submission);
      }
      if (scopedIdentity && mutationStarted) {
        const nextMutationState = submission.stage === 'not_submitted' ? 'idle' : 'submission_uncertain';
        try {
          await this.onMutationResolved?.({
            identity: scopedIdentity,
            identityKey: formatConversationIdentity(scopedIdentity),
            state: nextMutationState,
            attemptId
          });
        } catch {}
      }
      throw error;
    } finally {
      if (this.currentRun === run) this.currentRun = null;
      if (this.activeAttemptId === attemptId) this.activeAttemptId = null;
    }
  }

  async #waitForQualification(ctx, { baseline, timeoutMs, imageGeneration, attemptId, submission }) {
    const start = Date.now();
    const hardMs = Math.max(timeoutMs, this.timings.hardResponseMs);
    let lastState = null;
    while (Date.now() - start < hardMs) {
      this.#throwIfStopRequested();
      ctx.assertAttemptActive();
      const state = await this.adapter.wait.pollTurnState(ctx, baseline, { imageGeneration });
      ctx.assertAttemptActive();
      lastState = state;

      if (state?.submissionObserved && SUBMISSION_STAGES.indexOf(submission.stage) < SUBMISSION_STAGES.indexOf('submission_observed')) {
        submission.recordSubmissionObserved(state.submissionReceipt || { observedBy: 'poll' });
      }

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
    await this.#emitProgress({ phase: 'uploading_files' });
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
      prepared.push({
        name: path.basename(filePath),
        mime: MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        data: bytes.toString('base64'),
        bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex')
      });
    }
    const expected = prepared.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }));
    const revealed = typeof this.adapter.composer.revealFileInput === 'function'
      ? await this.adapter.composer.revealFileInput(ctx)
      : null;
    const selectors = this.adapter.selectors || {};
    let injected = await this.evalScript(injectFiles, {
      ...selectors,
      files: prepared.map(({ name, mime, data }) => ({ name, mime, data }))
    });
    if (!injected?.ok && injected?.reason === 'file_input_single') {
      for (const file of prepared) {
        injected = await this.evalScript(injectFiles, {
          ...selectors,
          files: [{ name: file.name, mime: file.mime, data: file.data }]
        });
        if (!injected?.ok) break;
      }
    }
    await revealed?.close?.();
    if (!injected?.ok) {
      throw namedError('attachment_input_missing', { reason: injected?.reason || 'file_input_not_found' });
    }
    const start = Date.now();
    let after = null;
    let match = null;
    while (Date.now() - start < this.timings.uploadMs) {
      this.#throwIfStopRequested();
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

  async #defaultStagePrompt(ctx, { prompt, baseline }) {
    const selectors = this.adapter.selectors || {};
    this.#throwIfStopRequested();
    await this.#emitProgress({ phase: 'typing_prompt' });
    const composer = await this.evalScript(readComposer, selectors);
    if (!composer?.found) throw namedError('prompt_focus_failed', { reason: 'composer_not_found' });
    await this.clickRect(composer.rect);
    const focus = await this.evalScript(focusComposer, selectors);
    if (!focus?.found) throw namedError('prompt_focus_failed', { reason: 'composer_not_found' });
    let mismatch = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await this.page.sendKey('A', { modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      await this.evalScript((a, h) => {
        const node = h.first(a.composer);
        if (!node) return;
        if (node.matches?.('textarea, input')) node.select?.();
        else window.getSelection?.()?.selectAllChildren(node);
      }, selectors).catch(() => {});
      await this.page.sendKey('Backspace');
      const lines = prompt.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        this.#throwIfStopRequested();
        if (lines[i]) await this.page.insertText(lines[i]);
        if (i < lines.length - 1) {
          await ctx.submission.recordDispatchPossible({ reason: 'shift_enter_newline' });
          this.#throwIfStopRequested();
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
        for (let i = 0; i < trimmed; i += 1) await this.page.sendKey('Backspace');
        const retrimmed = await this.evalScript(readComposer, selectors);
        mismatch = compareStagedPrompt(prompt, retrimmed?.text, { usesValue: retrimmed?.usesValue });
        if (!mismatch) return { attempts: attempt, trimmedTrailingChars: trimmed };
      }
    }
    throw namedError('prompt_staging_failed', mismatch);
  }

  #adapterContext({ attemptId = null, submission = null, assertAttemptActive = null } = {}) {
    return {
      core: this,
      page: this.page,
      vendorId: this.vendorId,
      vendorName: this.vendorName,
      profileNamespace: this.profileNamespace,
      timings: this.timings,
      attemptId,
      submission,
      assertAttemptActive: assertAttemptActive || (() => this.#assertNotQuarantined()),
      isAttemptCurrent: (id) => Boolean(id && id === this.activeAttemptId && !this.quarantined),
      evalScript: (fn, args = {}) => this.evalScript(fn, args),
      clickRect: (rect) => this.clickRect(rect),
      emitProgress: (patch) => this.#emitProgress(patch),
      throwIfStopRequested: () => this.#throwIfStopRequested(),
      sleep
    };
  }

  #throwIfStopRequested() {
    if (this.currentRun?.requested) {
      throw namedError('query_aborted', { reason: this.currentRun.reason || 'user_stop' });
    }
  }

  async #emitProgress(patch) {
    if (!this.currentRun?.onProgress) return;
    try {
      await this.currentRun.onProgress(patch);
    } catch {}
  }

  async #enterBlockedState(info) {
    if (this.blocked) return;
    this.blocked = true;
    await this.#emitProgress({ phase: 'blocked', blocked: true, blockedKind: info?.kind || 'ui' });
    try { await this.onBlocked?.(info); } catch {}
  }

  async #exitBlockedStateIfNeeded() {
    if (!this.blocked) return;
    this.blocked = false;
    await this.#emitProgress({ blocked: false, blockedKind: null, blockedTitle: null });
    try { await this.onUnblocked?.(); } catch {}
  }
}

export { readPageState, readComposer, readSendButton, readTurns, readLastUserText, readAttachments };
