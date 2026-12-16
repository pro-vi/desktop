import crypto from 'node:crypto';
import { evaluateChatGptAnchor } from './chatgpt-compatibility-resolver.mjs';
import { freshRunAttempt } from './run-failure.mjs';

export const EVALUATION_TERMINATION_TIMEOUT_MS = 5_000;

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function jitter(minMs, maxMs) {
  const min = Math.max(0, Number(minMs) || 0);
  const max = Math.max(min, Number(maxMs) || 0);
  return Math.floor(min + Math.random() * (max - min + 1));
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

// Builds one controller run attempt with progress emission, stop checks, and
// submission evidence tracking from run-failure.mjs.
export function createControllerRun({ kind, step = 'navigate', onProgress = null, recordSubmission = null } = {}) {
  const run = {
    kind,
    requested: false,
    requestedAt: null,
    reason: null,
    onProgress,
    ...freshRunAttempt(step, recordSubmission),
    async progress(patch) {
      if (!run.onProgress || !patch || typeof patch !== 'object') return;
      try {
        await run.onProgress({ ...patch });
      } catch {}
    },
    throwIfStopRequested() {
      if (!run.requested) return;
      const err = new Error('query_aborted');
      err.data = {
        reason: run.reason || 'user_stop',
        requestedAt: run.requestedAt || null
      };
      throw err;
    }
  };
  return run;
}

// Live view over a controller's currentRun when it is absent or a plain
// object without progress/stop methods. Reads and writes step and submission
// fields directly on the underlying run so send gestures never record onto a
// copy.
export function createLiveRunView(getRun, { progress, throwIfStopRequested }) {
  let fallbackStep = null;
  let fallbackSubmission = 'not-submitted';
  let fallbackRecordedSubmission;
  return {
    get step() {
      const current = getRun();
      return current ? (current.step ?? null) : fallbackStep;
    },
    set step(value) {
      const current = getRun();
      if (current) current.step = value;
      else fallbackStep = value;
    },
    get submission() {
      const current = getRun();
      return current ? (current.submission ?? 'not-submitted') : fallbackSubmission;
    },
    set submission(value) {
      const current = getRun();
      if (current) current.submission = value;
      else fallbackSubmission = value;
    },
    get recordSubmission() {
      return getRun()?.recordSubmission;
    },
    get recordedSubmission() {
      const current = getRun();
      return current ? current.recordedSubmission : fallbackRecordedSubmission;
    },
    set recordedSubmission(value) {
      const current = getRun();
      if (current) current.recordedSubmission = value;
      else fallbackRecordedSubmission = value;
    },
    progress,
    throwIfStopRequested
  };
}

// Wraps the browser page driven by one ChatGPT controller: script evaluation,
// pointer and keyboard gestures, deadline guards, and compatibility checks.
export class ChatGPTPage {
  #getPage;
  #getSelectors;
  #getVendorId;
  #getRecipient;
  #getUiContract;
  #getOnCompatibilityObservation;
  #getObservationReceiver;
  #getCompatibilityBackend;
  #getCaptureHostTimeoutMs;
  #getNavigationTimeoutMs;
  #getResponseSettlementTimeoutMs;
  #quarantineExclusiveUntil;
  #throwIfStopRequested;

  constructor({
    page,
    getPage = null,
    selectors,
    getSelectors = null,
    vendorId = null,
    getVendorId = null,
    recipient,
    getRecipient = null,
    uiContract = null,
    getUiContract = null,
    onCompatibilityObservation = null,
    getOnCompatibilityObservation = null,
    getObservationReceiver = null,
    compatibilityBackend = 'electron',
    getCompatibilityBackend = null,
    captureHostTimeoutMs = 330_000,
    getCaptureHostTimeoutMs = null,
    navigationTimeoutMs = 30_000,
    getNavigationTimeoutMs = null,
    responseSettlementTimeoutMs = 5_000,
    getResponseSettlementTimeoutMs = null,
    quarantineExclusiveUntil = () => {},
    throwIfStopRequested = () => {}
  }) {
    this.#getPage = typeof getPage === 'function' ? getPage : () => page;
    this.#getSelectors = typeof getSelectors === 'function' ? getSelectors : () => selectors;
    this.#getVendorId = typeof getVendorId === 'function' ? getVendorId : () => vendorId;
    this.#getRecipient = typeof getRecipient === 'function' ? getRecipient : () => recipient;
    this.#getUiContract = typeof getUiContract === 'function' ? getUiContract : () => uiContract;
    const staticObserver = typeof onCompatibilityObservation === 'function' ? onCompatibilityObservation : null;
    this.#getOnCompatibilityObservation = typeof getOnCompatibilityObservation === 'function'
      ? getOnCompatibilityObservation
      : () => staticObserver;
    this.#getObservationReceiver = typeof getObservationReceiver === 'function'
      ? getObservationReceiver
      : () => this;
    this.#getCompatibilityBackend = typeof getCompatibilityBackend === 'function'
      ? getCompatibilityBackend
      : () => compatibilityBackend;
    this.#getCaptureHostTimeoutMs = typeof getCaptureHostTimeoutMs === 'function'
      ? getCaptureHostTimeoutMs
      : () => captureHostTimeoutMs;
    this.#getNavigationTimeoutMs = typeof getNavigationTimeoutMs === 'function'
      ? getNavigationTimeoutMs
      : () => navigationTimeoutMs;
    this.#getResponseSettlementTimeoutMs = typeof getResponseSettlementTimeoutMs === 'function'
      ? getResponseSettlementTimeoutMs
      : () => responseSettlementTimeoutMs;
    this.#quarantineExclusiveUntil = quarantineExclusiveUntil;
    this.#throwIfStopRequested = throwIfStopRequested;
    this.mouse = { x: 30, y: 30 };
    this.compatibilityTerminalAttempts = new Map();
  }

  get selectors() {
    return this.#getSelectors();
  }

  get vendorId() {
    return this.#getVendorId();
  }

  get recipient() {
    return this.#getRecipient();
  }

  get uiContract() {
    return this.#getUiContract();
  }

  get onCompatibilityObservation() {
    const fn = this.#getOnCompatibilityObservation();
    return typeof fn === 'function' ? fn : null;
  }

  get compatibilityBackend() {
    return this.#getCompatibilityBackend();
  }

  get captureHostTimeoutMs() {
    return this.#getCaptureHostTimeoutMs();
  }

  get navigationTimeoutMs() {
    return this.#getNavigationTimeoutMs();
  }

  get responseSettlementTimeoutMs() {
    return this.#getResponseSettlementTimeoutMs();
  }

  get raw() {
    return this.#getPage();
  }

  async eval(js, options) {
    const page = this.#getPage();
    return options !== undefined
      ? await page.evaluate(js, options)
      : await page.evaluate(js);
  }

  async evalCapture(js) {
    return await this.#getPage().evaluate(js);
  }

  async evalDeepResearch(js) {
    const page = this.#getPage();
    if (typeof page?.evaluateDeepResearch !== 'function') return null;
    return await page.evaluateDeepResearch(js);
  }

  async getUrl() {
    return await this.#getPage().getUrl();
  }

  async navigate(url) {
    const page = this.#getPage();
    const navigation = Promise.resolve().then(async () => await page.navigate(url));
    let timer = null;
    const timeoutError = new Error('timeout_waiting_for_navigation');
    timeoutError.data = { timeoutMs: this.navigationTimeoutMs };
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError), this.navigationTimeoutMs);
    });
    try {
      await Promise.race([navigation, deadline]);
    } catch (error) {
      if (error === timeoutError) this.#quarantineExclusiveUntil(navigation);
      throw error;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async sendKey(key, { modifiers = [] } = {}) {
    await this.#getPage().sendKey(key, { modifiers });
  }

  async trySendKey(key) {
    await this.#getPage()?.sendKey?.(key).catch(() => {});
  }

  async insertText(text) {
    await this.#getPage().insertText(text);
  }

  async moveMouse(x, y) {
    await this.#getPage().moveMouse(x, y);
  }

  async mouseDown(x, y, options) {
    await this.#getPage().mouseDown(x, y, options);
  }

  async mouseUp(x, y, options) {
    await this.#getPage().mouseUp(x, y, options);
  }

  async setFileInputFiles(files) {
    await this.#getPage().setFileInputFiles(files);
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
      await this.#getPage().moveMouse(nx, ny);
      await sleep(jitter(6, 18));
      this.mouse = { x: nx, y: ny };
    }
  }

  async clickAt(x, y, beforeInput = null, { throwIfStopRequested = null } = {}) {
    await this.moveMouseTo(x, y, { throwIfStopRequested });
    if (beforeInput) await beforeInput();
    await this.#getPage().mouseDown(x, y, { button: 'left', clickCount: 1 });
    try {
      await sleep(jitter(20, 60));
      if (beforeInput) await beforeInput();
    } catch (error) {
      // Release outside the viewport to cancel the pressed send button.
      await this.#getPage().moveMouse(-1, -1);
      this.mouse = { x: -1, y: -1 };
      await this.#getPage().mouseUp(-1, -1, { button: 'left', clickCount: 1 });
      throw error;
    }
    await this.#getPage().mouseUp(x, y, { button: 'left', clickCount: 1 });
  }

  async #settleCaptureTermination() {
    const page = this.#getPage();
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
        this.#quarantineExclusiveUntil(running);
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
        this.#quarantineExclusiveUntil(running);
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
      await Promise.race([
        running.catch(() => {}),
        sleep(this.responseSettlementTimeoutMs)
      ]);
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
      const result = await observer.call(this.#getObservationReceiver(), observation);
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
      page: this.#getPage(),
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
