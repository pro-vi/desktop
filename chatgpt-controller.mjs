import path from 'node:path';
import { parseChatGptRecipient } from './chatgpt-recipient.mjs';
import { ProviderCore } from './provider-core.mjs';
import {
  getLastAssistantDownloads,
  getLastAssistantImages,
  saveAssistantImages,
  saveDownloadItems
} from './providers/chatgpt/media.mjs';
import { chatgptAdapter } from './providers/chatgpt/adapter.mjs';
import {
  ChatGPTPage,
  chatGptStepRun,
  freshStopCountScript,
  recordPreSendStopControlsScript,
  wrapPageForTrace
} from './providers/chatgpt/page.mjs';
import {
  detectChallenge,
  ensureReady,
  prepareChatEntry,
  waitForPromptVisible
} from './providers/chatgpt/entry.mjs';
import { describeChatGptModelMenu } from './providers/chatgpt/menu-facts.mjs';
import {
  exportResearchMarkdown,
  looksLikeResearchReport,
  readDeepResearchText
} from './providers/chatgpt/research.mjs';
import {
  chatgptMessageId,
  chatgptMessageRole
} from './providers/chatgpt/message-identity.mjs';
import {
  captureConversation,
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
  readAnswerMode
} from './providers/chatgpt/wait.mjs';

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

function timeoutOrDefault(value, fallback, max) {
  const ms = Math.floor(Number(value));
  return Number.isSafeInteger(ms) && ms >= 1 && ms <= max ? ms : fallback;
}

export class ChatGPTController extends ProviderCore {
  constructor({
    page,
    selectors,
    tabId = null,
    onMutationStart = null,
    onMutationResolved = null,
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
    captureHostTimeoutMs,
    navigationTimeoutMs,
    responseSettlementTimeoutMs,
    submitReadyTimeoutMs,
    modeReadRetryDelayMs = 2_000,
    timings = {}
  }) {
    const traceFile = process.env.AGENTIFY_PAGE_TRACE;
    super({
      page: traceFile ? wrapPageForTrace(page, traceFile) : page,
      adapter: chatgptAdapter,
      tabId,
      vendorId,
      vendorName,
      profileNamespace: typeof profileNamespace === 'string' && profileNamespace.trim() ? profileNamespace.trim() : 'profile-main',
      onBlocked,
      onUnblocked,
      onMutationStart,
      onMutationResolved,
      timings: { ...timings, navigationMs: timeoutOrDefault(navigationTimeoutMs ?? timings.navigationMs, 30_000, 5 * 60_000) }
    });
    this.selectors = selectors;
    const parsedRecipient = parseChatGptRecipient(recipient);
    if (parsedRecipient.kind === 'dot' && vendorId !== 'chatgpt') throw new Error('recipient_conflict');
    Object.defineProperty(this, 'recipient', { value: parsedRecipient, enumerable: true });
    this.uiContract = uiContract;
    this.onCompatibilityObservation =
      typeof onCompatibilityObservation === 'function' ? onCompatibilityObservation : null;
    this.compatibilityBackend = compatibilityBackend === 'chrome-cdp' ? 'chrome-cdp' : 'electron';
    this.captureHostTimeoutMs = timeoutOrDefault(captureHostTimeoutMs, 330_000, 10 * 60_000);
    this.responseSettlementTimeoutMs = timeoutOrDefault(responseSettlementTimeoutMs, 5_000, 30_000);
    this.submitReadyTimeoutMs = timeoutOrDefault(submitReadyTimeoutMs, 180_000, 10 * 60_000);
    this.modeReadRetryDelayMs = modeReadRetryDelayMs;
    this.stateDir = stateDir;
    this.blockedKind = null;
    this.serverId = null;
    this.chatPage = new ChatGPTPage(this, {
      throwIfStopRequested: () => this.throwIfStopRequested()
    });
    this.compatibilityTerminalAttempts = this.chatPage.compatibilityTerminalAttempts;
  }

  async recordCompatibilityObservation(observation) {
    return await this.chatPage.recordCompatibilityObservation(observation);
  }

  async finalizeCompatibilityTerminal(capabilityId, options) {
    return await this.chatPage.finalizeCompatibilityTerminal(capabilityId, options);
  }

  async runCompatibilityCapability(capabilityId, operation, options) {
    return await this.chatPage.runCompatibilityCapability(capabilityId, operation, options);
  }

  async prepareChatEntry(options = {}) {
    return await this.runExclusive(() => prepareChatEntry(this.chatPage, this.#stepRun(), this, {
      ...options,
      ensureReady: (readyOptions) => this.ensureReady(readyOptions)
    }));
  }

  async readAnswerMode(options = {}) {
    return await readAnswerMode(this.chatPage, this.#stepRun(), {
      ...options,
      modeReadRetryDelayMs: this.modeReadRetryDelayMs
    });
  }

  #stepRun() {
    return chatGptStepRun(this.adapterContext());
  }

  async describeModelMenu(options) {
    return await this.runExclusive(() => describeChatGptModelMenu(this.page, options));
  }

  async inspectDotBinding() {
    return await this.adapter.capabilities.dot.inspectBinding(this.adapterContext());
  }

  async prepareDotEntry(options) {
    return await this.adapter.capabilities.dot.prepareEntry(this.adapterContext(), options);
  }

  async readDotMessages(options) {
    return await this.adapter.capabilities.dot.readMessages(this.adapterContext(), options);
  }

  async talkDot(options) {
    return await this.runExclusive(() => this.adapter.capabilities.dot.talk(this.adapterContext(), options));
  }

  async inspectConversationRoute() {
    return await inspectConversationRoute(this.chatPage, { waitMs: this.timings.servedTurnsWaitMs });
  }

  async readPageText(options = {}) {
    return await readPageText(this.chatPage, {
      ...options,
      readDeepResearchText: (readOptions) => readDeepResearchText(this.chatPage, readOptions)
    });
  }

  async captureConversation(options = {}) {
    if (options?.v2 || options?.preferBackend) {
      return await super.captureConversation(options);
    }
    return await captureConversation(this.chatPage, options);
  }

  async readConversationText(options = {}) {
    return await readConversationText(this.chatPage, options);
  }

  async detectChallenge() {
    return await detectChallenge(this.chatPage);
  }

  async waitForPromptVisible(options = {}) {
    return await waitForPromptVisible(this.chatPage, this.#stepRun(), this, options);
  }

  async ensureReady(options = {}) {
    return await ensureReady(this.chatPage, this.#stepRun(), this, options);
  }

  async query(options = {}) {
    const recipient = parseChatGptRecipient(options.recipient);
    if (recipient.kind !== this.recipient.kind) throw new Error('recipient_conflict');
    if (recipient.kind === 'dot') throw new Error('dot_binding_unconfirmed');
    return await super.query(options);
  }

  async research({ prompt, attachments = [], timeoutMs, outDir = path.join(this.stateDir, 'downloads'), ...options } = {}) {
    if (this.recipient.kind === 'dot') throw new Error('recipient_conflict');
    const requestedMs = Math.floor(Number(timeoutMs));
    return await super.query({
      ...options,
      prompt,
      attachments,
      timeoutMs: Math.max(Number.isFinite(requestedMs) ? requestedMs : 0, 60 * 60_000),
      outDir,
      research: true,
      durableObservation: true
    });
  }

  async send({ text, timeoutMs = 3 * 60_000, ...options } = {}) {
    if (this.recipient.kind === 'dot') throw new Error('recipient_conflict');
    return await super.send({ ...options, text: String(text || ''), timeoutMs });
  }

  async getLastAssistantImages(options) {
    return await getLastAssistantImages(this.chatPage, options);
  }

  async downloadLastAssistantImages({ maxImages = 6, outDir = path.join(this.stateDir, 'downloads') } = {}) {
    const images = await this.getLastAssistantImages({ maxImages });
    return await saveAssistantImages(images, outDir);
  }

  async getLastAssistantDownloads(options) {
    return await getLastAssistantDownloads(this.chatPage, options);
  }

  async exportResearchReport({ maxFiles = 6, outDir = path.join(this.stateDir, 'downloads'), timeoutMs = 15_000 } = {}) {
    return await exportResearchMarkdown(this.chatPage, this.#stepRun(), { outDir, timeoutMs, maxFiles });
  }

  async downloadLastAssistantFiles({ maxFiles = 6, outDir = path.join(this.stateDir, 'downloads'), linkMode = 'generic' } = {}) {
    const items = await this.getLastAssistantDownloads({ maxFiles });
    const saved = await saveDownloadItems({ items, outDir, linkMode });
    if (saved.length > 0) return saved;

    if (await looksLikeResearchReport(this.chatPage)) {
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
