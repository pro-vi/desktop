import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { atomicWriteFile } from './fs-utils.mjs';
import { LIBRARY_LOCAL_ID_PATTERN, PROFILE_SCOPE_ID_PATTERN } from './conversation-identity.mjs';
import { conversationUrlForLocation, destinationFromUrl } from './provider-location.mjs';
import { assertNoForbiddenSecrets, detectForbiddenSecret } from './privacy-projection.mjs';
import {
  TRANSCRIPT_SEARCH_PREVIEW_CHARS, endOffset, findTextOccurrence, matchFields, passageStart, textMatchExcerpt, transcriptSearchPattern
} from './transcript-query.mjs';
import {
  DOT_SUBMISSION_STATES,
  MODE_READ_LIMIT,
  modeReadFailureDetail,
  parseDotRunFields,
  parseRunRecipient
} from './run-recipient-contract.mjs';
import { countRunFailures, parseRunFailure, restartRunFailure, strongerSubmission } from './run-failure.mjs';
import {
  LIVE_RUN_STATUSES,
  RUN_STATUSES,
  answerWarnings,
  assertRunLifecycle,
  isFailedRunStatus,
  isTerminalRunStatus,
  matchesRunFilters,
  normalizeRunKind,
  normalizeRunStatus,
  phaseForRunStatus,
  publishedAnswerId,
  trimPreview,
  validateCompletionReceipt,
  validateCompletionVerification
} from './run-lifecycle.mjs';

function safeClone(value) {
  return globalThis.structuredClone
    ? globalThis.structuredClone(value)
    : JSON.parse(JSON.stringify(value));
}

function runsDir(stateDir) {
  return path.join(stateDir, 'runs');
}

export function runRecordPath(stateDir, runId) {
  return path.join(runsDir(stateDir), `${runId}.json`);
}

async function defaultWriteFile(filePath, data) {
  await atomicWriteFile(filePath, data, { mode: 0o600 });
}

function normalizeString(value) {
  const text = String(value || '').trim();
  return text || null;
}

function normalizeTime(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function normalizePhaseForStatus({ status, phase, finishedAt }) {
  return phaseForRunStatus(status, phase);
}

function normalizeObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? safeClone(value) : null;
}

export function parseResponseDebug(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return null;
  const numberOrNull = (input) => {
    return typeof input === 'number' && Number.isFinite(input) && input >= 0 ? input : null;
  };
  const booleanOrNull = (input) => typeof input === 'boolean' ? input : null;
  const stringOrNull = (input) => typeof input === 'string' && input ? input : null;
  const stringsOrNull = (input) => Array.isArray(input) && input.length && input.every((item) => stringOrNull(item))
    ? [...input]
    : null;
  return {
    version: 1,
    softDeadlineMs: numberOrNull(value.softDeadlineMs),
    reconcileGraceMs: numberOrNull(value.reconcileGraceMs),
    hardDeadlineMs: numberOrNull(value.hardDeadlineMs),
    elapsedMs: numberOrNull(value.elapsedMs),
    count: numberOrNull(value.count),
    usedFallback: booleanOrNull(value.usedFallback),
    stop: booleanOrNull(value.stop),
    rawStop: booleanOrNull(value.rawStop),
    stopCount: numberOrNull(value.stopCount),
    baselineStopCount: numberOrNull(value.baselineStopCount),
    freshStopCount: numberOrNull(value.freshStopCount),
    sendFound: booleanOrNull(value.sendFound),
    sendEnabled: booleanOrNull(value.sendEnabled),
    thinking: booleanOrNull(value.thinking),
    hasContinue: booleanOrNull(value.hasContinue),
    hasError: booleanOrNull(value.hasError),
    pageTextChanged: booleanOrNull(value.pageTextChanged),
    preSendPageTextChars: numberOrNull(value.preSendPageTextChars),
    pageTextChars: numberOrNull(value.pageTextChars),
    providerMessageId: stringOrNull(value.providerMessageId),
    preSendProviderMessageId: stringOrNull(value.preSendProviderMessageId),
    nodeBasis: stringOrNull(value.nodeBasis),
    renderReloads: numberOrNull(value.renderReloads),
    renderReloadFailure: stringOrNull(value.renderReloadFailure),
    replyMessageIds: stringsOrNull(value.replyMessageIds),
    replacedReplyReload: stringOrNull(value.replacedReplyReload)
  };
}

const REASON_CODE = /^[a-z0-9_:-]{1,160}$/;

export function parseResponseRecovery(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const status = String(value.status || '').trim();
  const reason = String(value.reason || '').trim();
  if (!['complete', 'partial', 'unavailable', 'error'].includes(status)) return null;
  if (reason && !REASON_CODE.test(reason)) return null;
  return {
    status,
    reason: reason || null,
    assistantCount: typeof value.assistantCount === 'number' && Number.isSafeInteger(value.assistantCount) && value.assistantCount >= 0
      ? value.assistantCount
      : null,
    advanced: typeof value.advanced === 'boolean' ? value.advanced : null
  };
}

// Every failed read of an answer's mode that a run made, in order: a reason
// code and the browser's bounded error text for each, at most MODE_READ_LIMIT
// of them. A malformed entry is dropped, and a value with no usable entry is
// null. The list explains a run; it is never evidence of the mode.
export function parseModeReadFailures(value) {
  if (!Array.isArray(value)) return null;
  const failures = value
    .filter((entry) => typeof entry?.reason === 'string' && REASON_CODE.test(entry.reason))
    .slice(0, MODE_READ_LIMIT)
    .map((entry) => ({ reason: entry.reason, detail: modeReadFailureDetail(entry.detail) }));
  return failures.length ? failures : null;
}

function normalizeRun(input = {}) {
  const now = Date.now();
  const startedAt = normalizeTime(input.startedAt) || now;
  const updatedAt = normalizeTime(input.updatedAt) || startedAt;
  const inputFinishedAt = normalizeTime(input.finishedAt);
  const archivedAt = normalizeTime(input.archivedAt);
  const status = normalizeRunStatus(input.status);
  const hasDotData = Object.hasOwn(input, 'dotBinding') || Object.hasOwn(input, 'dotSubmission') || Object.hasOwn(input, 'dotCursor') || input.logicalRequest?.recipient?.kind === 'dot' || input.logicalRequest?.operation === 'dot-talk';
  if (hasDotData && input.recipient?.kind !== 'dot') throw new Error('invalid_dot_run');
  const recipient = input.recipient === undefined ? null : parseRunRecipient(input.recipient);
  const recipientFields = recipient?.kind === 'dot' ? parseDotRunFields(input) : {};
  if (recipient?.kind === 'dot' && status === 'success' && (
    input.kind !== 'send' || !recipientFields.dotBinding || !recipientFields.dotCursor || recipientFields.dotSubmission.state !== 'submitted'
  )) throw new Error('invalid_dot_run');
  const finishedAt = isTerminalRunStatus(status) ? (inputFinishedAt || updatedAt) : null;
  const phase = normalizePhaseForStatus({ status, phase: input.phase, finishedAt });
  return {
    id: normalizeString(input.id),
    kind: normalizeRunKind(input.kind),
    source: normalizeString(input.source) || 'http',
    status,
    phase,
    label: normalizeString(input.label),
    detail: normalizeString(input.detail),
    tabId: normalizeString(input.tabId),
    key: normalizeString(input.key),
    vendorId: normalizeString(input.vendorId),
    vendorName: normalizeString(input.vendorName),
    ...recipientFields,
    // Where the run's prompt was to go, set when the run is created. Null means the
    // record does not say. `conversationUrl` is a different fact: it is updated with
    // the page's address during the run, and a failure usually clears it.
    destination: destinationFromUrl(input.destination?.url),
    location: normalizeObject(input.location),
    sourceChatUrl: normalizeString(input.sourceChatUrl),
    projectUrl: normalizeString(input.projectUrl),
    conversationUrl: normalizeString(input.conversationUrl),
    modeIntent: normalizeString(input.modeIntent),
    modelIntent: normalizeString(input.modelIntent),
    modeUsed: normalizeString(input.modeUsed),
    modelUsed: normalizeString(input.modelUsed),
    degradedFrom: normalizeObject(input.degradedFrom),
    promptPreview: normalizeString(input.promptPreview),
    blocked: !!input.blocked,
    blockedKind: normalizeString(input.blockedKind),
    blockedTitle: normalizeString(input.blockedTitle),
    stopRequested: !!input.stopRequested,
    stopRequestedAt: normalizeTime(input.stopRequestedAt),
    startedAt,
    updatedAt,
    finishedAt,
    durationMs: normalizeTime(input.durationMs) || (finishedAt ? Math.max(0, finishedAt - startedAt) : null),
    retryOf: normalizeString(input.retryOf),
    archivedAt,
    logicalRequest: normalizeObject(input.logicalRequest),
    materializedReplay: normalizeObject(input.materializedReplay),
    packedContextSummary: normalizeObject(input.packedContextSummary),
    packedContextBudget: normalizeObject(input.packedContextBudget),
    providerSlot: normalizeObject(input.providerSlot),
    responseDebug: parseResponseDebug(input.responseDebug),
    recovery: parseResponseRecovery(input.recovery),
    modeIntentProvenance: normalizeObject(input.modeIntentProvenance),
    modelIntentProvenance: normalizeObject(input.modelIntentProvenance),
    outputManifest: normalizeObject(input.outputManifest),
    researchMeta: normalizeObject(input.researchMeta),
    completionReceipt: validateCompletionReceipt(input.completionReceipt),
    completionVerification: validateCompletionVerification(input.completionVerification),
    promptDelivery: normalizeObject(input.promptDelivery),
    promptStaging: normalizeObject(input.promptStaging),
    // A send never acknowledged: the last send route tried (`stage`), and what
    // the page showed (composer length, Send and stop controls, notices).
    sendDebug: normalizeObject(input.sendDebug),
    attachmentDebug: normalizeObject(input.attachmentDebug),
    // What a one-shot image run's page showed when it saved no image: the
    // answer's text, or why the full-size download failed.
    imageDebug: normalizeObject(input.imageDebug),
    // Where a run failed: before_send, at_send (clicked, not yet acknowledged)
    // or after_send; a one-shot image run also enable or before_typing. A
    // ChatGPT run sets it only when its mode or model could not be selected
    // (before_send). It is the finer one-shot and mode-pin stage;
    // `failure.step` is the closed list of steps every failed run names.
    failureStage: normalizeString(input.failureStage),
    // Why a run that ended error, stopped or interrupted failed: its step,
    // its code and whether the provider received the prompt (run-failure.mjs).
    // Null on records written before it existed.
    failure: parseRunFailure(input.failure),
    // Whether the provider received the prompt, as the attempt's producer
    // saved it: `unknown` before its first gesture that can send, `submitted`
    // once the page acknowledged one. A run is created at `not-submitted`, so
    // null means a record written before the field existed. A Dot run's
    // evidence is its own checkpoint, `dotSubmission`.
    submission: recipient?.kind !== 'dot' && DOT_SUBMISSION_STATES.includes(input.submission) ? input.submission : null,
    revision: Math.max(0, Number(input.revision) || 0)
  };
}

// The run's submission evidence after a write: it only rises, so a late or
// repeated write never lowers it, and a write that does not name it keeps
// what the record holds.
function risenSubmission(current, next) {
  return DOT_SUBMISSION_STATES.includes(next) ? strongerSubmission(current, next) : current;
}

function normalizeLoadedRun(raw) {
  const record = normalizeRun(raw);
  if (
    record.status !== 'success' ||
    !['query', 'research'].includes(record.kind)
  ) {
    return record;
  }
  const receipt = validateCompletionReceipt(raw?.completionReceipt);
  const expectedKind = record.kind === 'query' ? 'assistant-response' : 'research-report';
  let reason = null;
  if (!receipt) {
    reason = raw?.completionReceipt == null
      ? 'missing_completion_receipt'
      : 'invalid_completion_receipt';
  } else if (receipt.kind !== expectedKind) {
    reason = 'completion_receipt_kind_mismatch';
  }
  if (!reason) return record;
  return normalizeRun({
    ...record,
    status: 'unverified',
    phase: 'unverified',
    label: record.label || 'Legacy output unverified',
    completionReceipt: null,
    completionVerification: {
      status: 'legacy-unverified',
      legacyStatus: 'success',
      reason
    }
  });
}

function assertRunId(runId) {
  const id = normalizeString(runId);
  if (!id) throw new Error('missing_run_id');
  return id;
}

function parseStoredRun(raw) {
  const record = normalizeLoadedRun(raw);
  assertRunId(record.id);
  assertRunLifecycle(record, { requireCompletionReceipt: true });
  return record;
}

export async function storedRunFiles(stateDir) {
  const dir = runsDir(stateDir);
  const before = await fs.lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!before) return [];
  if (!before.isDirectory()) throw new Error('invalid_runs_directory');
  const names = await fs.readdir(dir);
  const after = await fs.lstat(dir);
  if (after.dev !== before.dev || after.ino !== before.ino) throw new Error('invalid_runs_directory');
  return names.filter(name => name.endsWith('.json')).sort().map(name => path.join(dir, name));
}

// Discovery needs addresses even when a run cannot supply any text.
// Only the archive receives authored content and its completion proof.
export function savedRunEvidence(raw, file, { discovery = false } = {}) {
  const run = parseStoredRun(raw);
  if (run.recipient?.kind === 'dot' || run.archivedAt || run.vendorId !== 'chatgpt' ||
      (!['query', 'research'].includes(run.kind) && !(discovery && run.kind === 'send'))) return null;
  const linksOnly = discovery && (run.status !== 'success' || run.kind === 'send');
  // Normalization tolerates absent fields and stringifies inputs for the
  // ordinary run list. A copy needs explicit provenance in the saved record.
  if (raw.id !== run.id || !LIBRARY_LOCAL_ID_PATTERN.test(run.id) || path.basename(file) !== run.id + '.json' ||
      raw.kind !== run.kind || raw.vendorId !== run.vendorId ||
      (raw.revision !== run.revision && !(linksOnly && !Object.hasOwn(raw, 'revision'))) ||
      !Number.isSafeInteger(run.revision) || (raw.archivedAt != null && !run.archivedAt) ||
      (raw.conversationUrl != null && raw.conversationUrl !== run.conversationUrl) ||
      (raw.logicalRequest != null && !run.logicalRequest)) throw new Error('invalid_run_record');
  const transcript = run.outputManifest?.transcript;
  const pin = transcript?.state === 'ready' ? transcript : null;
  const profileScopeId = run.logicalRequest?.profileScopeId;
  const liveSourceId = run.logicalRequest?.liveSourceId;
  // Normalization supplies the current time when the original date is missing.
  const startedAt = raw.startedAt === run.startedAt ? run.startedAt : null;
  function recordedLinks() {
    // An unverified run cannot establish its source lifetime. A completed
    // run's binding is checked against the final chat before using any links.
    if (linksOnly && (liveSourceId != null || pin)) return [];
    const urls = [
      conversationUrlForLocation(run.location), run.destination?.url,
      raw.sourceChatUrl, run.logicalRequest?.chatUrl
    ];
    if (linksOnly) urls.unshift(run.conversationUrl);
    return [...new Set(urls.filter(url => typeof url === 'string' && url))];
  }
  if (linksOnly) {
    // Some older runs have no revision or receipt. A failed send can also
    // clear its final URL while retaining the intended destination. Neither
    // case proves that a message was sent.
    if (!isTerminalRunStatus(run.status) || raw.completionReceipt != null ||
        (run.completionVerification && run.completionVerification.reason !== 'missing_completion_receipt')) return null;
    return { profileScopeId, linksOnly, links: recordedLinks(), startedAt };
  }
  if (run.status === 'success') {
    const receipt = raw.completionReceipt;
    if (raw.status !== run.status || receipt.kind !== run.completionReceipt.kind ||
        receipt.responsePath !== run.completionReceipt.responsePath ||
        receipt.conversationUrl !== run.completionReceipt.conversationUrl ||
        typeof receipt.responseSha256 !== 'string') throw new Error('invalid_run_record');
  }
  function authoredPart(value) {
    if (value == null || value === '') return null;
    if (typeof value !== 'string') return { reason: 'invalid' };
    return canQuoteRequest(run, value) ? value : { reason: 'withheld' };
  }
  const binding = {
    profileScopeId, liveSourceId, status: run.status, conversationUrl: run.conversationUrl,
    pin: pin ? {
      sourceId: pin.liveSourceId, snapshotHash: pin.snapshotHash,
      contentHash: pin.contentHash, answerId: publishedAnswerId(run),
      hasSnapshotPath: typeof pin.snapshotPath === 'string' && path.isAbsolute(pin.snapshotPath)
    } : null
  };
  if (discovery) return {
    ...binding, links: recordedLinks(), startedAt, completionReceipt: { conversationUrl: run.completionReceipt.conversationUrl }
  };
  return {
    ...binding, id: run.id, revision: run.revision, kind: run.kind, completionReceipt: run.completionReceipt,
    request: authoredPart(run.logicalRequest?.prompt),
    promptPrefix: run.kind === 'query' ? authoredPart(run.logicalRequest?.promptPrefix) : null,
    warnings: answerWarnings(run)
  };
}

function summarizeResearchMeta(researchMeta) {
  const meta = normalizeObject(researchMeta);
  if (!meta) return null;
  const activation = normalizeObject(meta.activation) || {};
  const outputManifest = normalizeObject(meta.outputManifest) || {};
  const out = {
    activation: {
      requested: activation.requested !== false,
      activated: !!activation.activated,
      error: normalizeString(activation.error),
      tabId: normalizeString(activation.tabId),
      conversationUrl: normalizeString(activation.conversationUrl)
    },
    outputManifest: {
      dir: normalizeString(outputManifest.dir),
      responsePath: normalizeString(outputManifest.responsePath),
      exportedMarkdownPath: normalizeString(outputManifest.exportedMarkdownPath),
      files: Array.isArray(outputManifest.files)
        ? outputManifest.files
          .filter((item) => item && typeof item === 'object')
          .map((item) => safeClone(item))
        : []
    }
  };
  if (
    !out.activation.requested &&
    !out.activation.activated &&
    !out.activation.error &&
    !out.activation.tabId &&
    !out.activation.conversationUrl &&
    !out.outputManifest.dir &&
    !out.outputManifest.responsePath &&
    !out.outputManifest.exportedMarkdownPath &&
    !out.outputManifest.files.length
  ) {
    return null;
  }
  return out;
}

export function summarizeRun(run, { includeResearchMeta = false } = {}) {
  const record = normalizeRun(run);
  const researchMeta = includeResearchMeta ? summarizeResearchMeta(record.researchMeta) : null;
  delete record.logicalRequest;
  delete record.materializedReplay;
  delete record.researchMeta;
  // Evidence for restart recovery and finalize; a failed run shows it as
  // `failure.submission`.
  delete record.submission;
  if (!record.failure) delete record.failure;
  if (researchMeta) record.researchMeta = researchMeta;
  return record;
}

function requestText(run) {
  if (run.recipient?.kind === 'dot') return null;
  const text = run.kind === 'send' ? run.logicalRequest?.text : run.logicalRequest?.prompt;
  return typeof text === 'string' && text.length ? text : null;
}

// Older retries could build their preview from packed replay text, which
// includes local file paths. Rebuild those and any split character from
// the authored request.
function requestPreview(run) {
  if (run.recipient?.kind === 'dot') return null;
  if (!run.retryOf && (!run.promptPreview || run.promptPreview.isWellFormed())) return run.promptPreview;
  const text = requestText(run);
  return text?.isWellFormed() ? trimPreview(text) || null : null;
}

// A different phrase can search the same record. Reuse only the decision
// about the full source, never an excerpt or the caller's search text.
const checkedRequests = new WeakMap();
function canQuoteRequest(run, text) {
  const previous = checkedRequests.get(run);
  if (previous?.text === text) return previous.safe;
  const safe = text.isWellFormed() && !detectForbiddenSecret(text).forbidden;
  checkedRequests.set(run, { text, safe });
  return safe;
}

function requestExcerpt(run, pattern, target, width) {
  const original = requestText(run);
  const text = original ?? requestPreview(run);
  if (!text || !canQuoteRequest(run, text)) throw new Error('run_cursor_mismatch');
  const excerpt = textMatchExcerpt(text, pattern, target, width);
  if (!excerpt) throw new Error('run_cursor_mismatch');
  return { origin: original ? 'original' : 'preview', fullTextChars: text.length, ...excerpt };
}

// Project straight from the normalized record. Listing candidates should
// never copy replay inputs, provider diagnostics or output manifests.
function briefRun(run, view) {
  const { id, kind, status, vendorId, key, updatedAt, conversationUrl } = run;
  const row = { id, kind, status, vendorId, key, updatedAt, conversationUrl };
  if (LIVE_RUN_STATUSES.includes(status)) {
    row.phase = run.phase;
    if (run.stopRequested) row.stopRequested = true;
  }
  if (run.archivedAt) row.archivedAt = run.archivedAt;
  if (run.retryOf) row.retryOf = run.retryOf;
  if (run.failure) {
    const { step, code, submission } = run.failure;
    row.failure = { step, code, submission };
  }
  Object.assign(row, answerWarnings(run));
  if (run.recipient?.kind === 'dot') {
    row.conversationUrl = null;
    row.recipient = { kind: 'dot' };
    row.dotSubmission = { state: run.dotSubmission.state };
    return row;
  }
  const preview = view === 'preview' && requestPreview(run);
  if (preview) row.promptPreview = preview;
  if (conversationUrl) {
    const scope = run.logicalRequest?.profileScopeId;
    if (typeof scope === 'string' && PROFILE_SCOPE_ID_PATTERN.test(scope)) row.profileScopeId = scope;
    const answerId = publishedAnswerId(run);
    if (status === 'success' && answerId && (scope == null || row.profileScopeId)) row.turnId = 'provider:' + answerId;
  }
  return row;
}

function mergeResearchMeta(current, patchData) {
  const currentMeta = normalizeObject(current?.researchMeta);
  const nextMeta = normalizeObject(patchData?.researchMeta);
  if (!nextMeta) return currentMeta;
  return {
    ...(currentMeta || {}),
    ...nextMeta,
    activation: {
      ...((currentMeta && currentMeta.activation) || {}),
      ...((nextMeta && nextMeta.activation) || {})
    },
    outputManifest: {
      ...((currentMeta && currentMeta.outputManifest) || {}),
      ...((nextMeta && nextMeta.outputManifest) || {})
    }
  };
}

export function createRunStore(stateDir, { writeFile = defaultWriteFile } = {}) {
  const records = new Map();
  const missingStarts = new Set();
  let unreadableCount = 0;
  let lastSelection = null;
  const answerPages = new Map();
  const writeQueues = new Map();
  const listeners = new Set();

  function remember(record) {
    records.set(record.id, record);
    lastSelection = null;
    answerPages.clear();
  }

  function enqueueRunOp(runId, fn) {
    const id = assertRunId(runId);
    const previous = writeQueues.get(id) || Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    const settled = next.finally(() => {
      if (writeQueues.get(id) === settled) writeQueues.delete(id);
    });
    writeQueues.set(id, settled);
    return settled;
  }

  async function writeRecord(record) {
    const previous = records.get(record?.id);
    const next = normalizeRun({
      ...record,
      // A later write cannot change the destination.
      ...(previous ? { destination: previous.destination } : {}),
      revision: Math.max(Number(previous?.revision) || 0, Number(record?.revision) || 0) + 1
    });
    if (!next.id) throw new Error('missing_run_id');
    assertRunLifecycle(next, { requireCompletionReceipt: true });
    // Loading an undated run gives it a working clock for lifecycle math.
    // Attaching a transcript later must not persist that as its start.
    const saved = missingStarts.has(next.id) ? { ...next, startedAt: null } : next;
    await writeFile(runRecordPath(stateDir, next.id), `${JSON.stringify(saved, null, 2)}\n`);
    remember(next);
    for (const listener of listeners) listener(safeClone(next));
    return safeClone(next);
  }

  async function load() {
    records.clear();
    missingStarts.clear();
    lastSelection = null;
    answerPages.clear();
    unreadableCount = 0;
    let names = [];
    try {
      names = await fs.readdir(runsDir(stateDir));
    } catch (error) {
      if (error && error.code === 'ENOENT') return;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const raw = JSON.parse(await fs.readFile(path.join(runsDir(stateDir), name), 'utf8'));
        const run = parseStoredRun(raw);
        if (raw.startedAt !== run.startedAt) missingStarts.add(run.id);
        else missingStarts.delete(run.id);
        remember(run);
      } catch {
        unreadableCount++;
      }
    }
  }

  async function create(record) {
    // A new run has made no attempt to send yet, whatever the caller passed.
    const next = normalizeRun({ ...record, submission: 'not-submitted' });
    if (!next.id) throw new Error('missing_run_id');
    return await enqueueRunOp(next.id, async () => {
      if (records.has(next.id)) return safeClone(records.get(next.id));
      return await writeRecord(next);
    });
  }

  async function patch(runId, patchData = {}) {
    const id = assertRunId(runId);
    return await enqueueRunOp(id, async () => {
      const current = records.get(id);
      if (!current) throw new Error('run_not_found');
      if (current.finishedAt) return safeClone(current);
      const next = normalizeRun({
        ...current,
        ...(patchData || {}),
        researchMeta: mergeResearchMeta(current, patchData),
        submission: risenSubmission(current.submission, patchData?.submission),
        id,
        startedAt: current.startedAt,
        updatedAt: Date.now()
      });
      return await writeRecord(next);
    });
  }

  // Permitted on finalized runs, like archive and recordModeRecheck: the
  // transcript block inside outputManifest, written by post-query
  // transcript publication. A ready attachment is fixed — later snapshots of
  // the same conversation attach to their own runs, never re-point this one.
  async function attachTranscript(runId, transcript = null) {
    const id = assertRunId(runId);
    if (!transcript || typeof transcript !== 'object' || typeof transcript.state !== 'string') {
      throw new Error('transcript_state_required');
    }
    return await enqueueRunOp(id, async () => {
      const current = records.get(id);
      if (!current) throw new Error('run_not_found');
      if (current.outputManifest?.transcript?.state === 'ready') return safeClone(current);
      const next = normalizeRun({
        ...current,
        outputManifest: { ...(current.outputManifest || {}), transcript },
        id,
        startedAt: current.startedAt,
        updatedAt: Date.now()
      });
      return await writeRecord(next);
    });
  }

  // Also permitted on finalized runs: a later read of the answer's model
  // metadata records the mode of an answer whose reads failed
  // at completion. It moves only `unverified` to `observed`; an observed mode
  // is fixed, so a second recheck never rewrites it.
  async function recordModeRecheck(runId, { modeFields, label } = {}) {
    const id = assertRunId(runId);
    if (modeFields?.modeVerification !== 'observed' || !modeFields.modeUsed || !modeFields.responseModeEvidence || !modeFields.modeRecheck) {
      throw new Error('mode_recheck_evidence_required');
    }
    return await enqueueRunOp(id, async () => {
      const current = records.get(id);
      if (!current) throw new Error('run_not_found');
      if (!current.finishedAt || current.outputManifest?.modeVerification !== 'unverified') return safeClone(current);
      const next = normalizeRun({
        ...current,
        label,
        modeUsed: modeFields.modeUsed,
        degradedFrom: modeFields.degradedFrom ?? null,
        outputManifest: { ...current.outputManifest, ...modeFields },
        id,
        startedAt: current.startedAt,
        updatedAt: Date.now()
      });
      return await writeRecord(next);
    });
  }

  async function finalize(runId, patchData = {}) {
    const id = assertRunId(runId);
    return await enqueueRunOp(id, async () => {
      const current = records.get(id);
      if (!current) throw new Error('run_not_found');
      if (current.finishedAt) return safeClone(current);
      const status = normalizeRunStatus(patchData?.status, { fallback: null });
      if (!isTerminalRunStatus(status)) throw new Error('finalize_requires_terminal_status');
      const finishedAt = Date.now();
      const next = normalizeRun({
        ...current,
        ...(patchData || {}),
        researchMeta: mergeResearchMeta(current, patchData),
        id,
        finishedAt,
        updatedAt: finishedAt,
        durationMs: Math.max(0, finishedAt - current.startedAt)
      });
      // Finishing is the one write that must carry the failure record:
      // present exactly when the run ends error, stopped or interrupted.
      // Records written before it existed are read and archived without it.
      if (isFailedRunStatus(next.status) && !next.failure) throw new Error('missing_run_failure');
      if (!isFailedRunStatus(next.status) && next.failure) throw new Error('run_failure_requires_failed_status');
      return await writeRecord(next);
    });
  }

  async function archive(runId) {
    const id = assertRunId(runId);
    return await enqueueRunOp(id, async () => {
      const current = records.get(id);
      if (!current) throw new Error('run_not_found');
      if (current.archivedAt) return safeClone(current);
      return await writeRecord(normalizeRun({
        ...current,
        id,
        startedAt: current.startedAt,
        archivedAt: Date.now(),
        updatedAt: Date.now()
      }));
    });
  }

  function get(runId) {
    const id = assertRunId(runId);
    const current = records.get(id);
    return current ? safeClone(current) : null;
  }

  function getSummary(runId, options = {}) {
    const id = assertRunId(runId);
    const current = records.get(id);
    return current ? summarizeRun(current, options) : null;
  }

  function list({ includeArchived = false, limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    return Array.from(records.values())
      .filter((item) => includeArchived || !item.archivedAt)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, cap)
      .map((item) => summarizeRun(item));
  }

  // Opening a match between pages must not replace the ordered run list.
  // A different list query or any record change discards it.
  function selectRuns(filters, search) {
    const filterHash = createHash('sha256').update(JSON.stringify([filters, search])).digest('hex');
    if (lastSelection?.filterHash === filterHash) return lastSelection;
    const pattern = search && transcriptSearchPattern(search, filters.flexibleWhitespace);
    const searchCoverage = { original: 0, previewOnly: 0, unavailable: 0 };
    const matches = [];
    let activeCount = 0;
    let target = { matchStart: filters.matchStart };
    const candidates = filters.runId ? [records.get(filters.runId)] : records.values();
    for (const run of candidates) {
      if (!run || !matchesRunFilters(run, filters)) continue;
      if (pattern) {
        // Search only authored requests. Packed context can mention the
        // phrase in an attached file, and Dot messages are private.
        if (run.recipient?.kind === 'dot') continue;
        const original = requestText(run);
        const text = original ?? requestPreview(run);
        // Clipping first can hide the identifying part of a private URL.
        if (!text || (filters.requestMatch && !canQuoteRequest(run, text))) {
          searchCoverage.unavailable++;
          continue;
        }
        if (original) searchCoverage.original++;
        else searchCoverage.previewOnly++;
        if (filters.occurrence !== undefined) {
          target = findTextOccurrence(text, pattern, filters.occurrence);
          if (!target) continue;
        } else if (filters.matchStart === undefined) {
          if (text.search(pattern) === -1) continue;
        } else {
          pattern.lastIndex = filters.matchStart;
          if (pattern.exec(text)?.index !== filters.matchStart) continue;
        }
      }
      matches.push(run);
      if (LIVE_RUN_STATUSES.includes(run.status)) activeCount++;
    }
    matches.sort((a, b) => b.updatedAt - a.updatedAt);
    const hash = createHash('sha256').update(filterHash).update(JSON.stringify(matches.map(r => r.id)));
    const selection = { filterHash, hash, matches, activeCount, searchCoverage, target };
    if (!filters.runId) lastSelection = selection;
    return selection;
  }

  function preparePage({
    view = 'brief', includeArchived = false, limit = view === 'summary' ? 100 : 20,
    key, vendorId, status, kind, search, answerSearch, flexibleWhitespace = false, cursor,
    runId, matchStart, occurrence, previewChars
  } = {}) {
    const requestMatch = view === 'match';
    const targeted = runId !== undefined || matchStart !== undefined || occurrence !== undefined || previewChars !== undefined;
    if (
      !['brief', 'preview', 'summary', 'match'].includes(view) || typeof includeArchived !== 'boolean' ||
      (requestMatch && !search) ||
      (targeted && (!requestMatch || cursor !== undefined || typeof runId !== 'string' || !runId || runId.trim() !== runId ||
        (matchStart === undefined) === (occurrence === undefined))) ||
      (matchStart !== undefined && (!Number.isSafeInteger(matchStart) || matchStart < 0)) ||
      (occurrence !== undefined && occurrence !== 'last' && (!Number.isSafeInteger(occurrence) || occurrence < 1)) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 500 ||
      typeof flexibleWhitespace !== 'boolean' || (flexibleWhitespace && !search && !answerSearch) ||
      [key, vendorId, kind, search, answerSearch].some(value => value !== undefined && (typeof value !== 'string' || !value.trim() || !value.isWellFormed())) ||
      search?.length > TRANSCRIPT_SEARCH_PREVIEW_CHARS || answerSearch?.length > TRANSCRIPT_SEARCH_PREVIEW_CHARS ||
      (status !== undefined && !['active', 'failed', ...RUN_STATUSES].includes(status))
    ) throw new Error('invalid_run_filter');
    if (previewChars !== undefined && (!Number.isSafeInteger(previewChars) || previewChars < 16 || previewChars > 1_000_000 ||
      previewChars < (flexibleWhitespace ? search.replace(/\s+/gu, ' ') : search).length)) throw new Error('invalid_run_filter');

    if (cursor !== undefined && (typeof cursor !== 'string' || !/^[1-9]\d*\.[\w-]{43}$/.test(cursor))) throw new Error('run_cursor_mismatch');
    const filters = { includeArchived, key, vendorId, status, kind };
    if (flexibleWhitespace) filters.flexibleWhitespace = true;
    if (requestMatch) Object.assign(filters, { requestMatch, runId, matchStart, occurrence });
    const selection = selectRuns(filters, search);
    const offset = cursor === undefined ? 0 : Number(cursor.split('.')[0]);
    return { selection, view, limit, cursor, offset, search, answerSearch, flexibleWhitespace, target: selection.target, previewChars };
  }

  function projectPage({ selection, view, limit, cursor, offset, search, flexibleWhitespace,
    target, previewChars = TRANSCRIPT_SEARCH_PREVIEW_CHARS }) {
    // A run can move while the caller pages. Reject an offset if the
    // selection or its order changed, rather than silently skipping a run.
    const { matches, activeCount, searchCoverage, hash } = selection;
    const end = Math.min(matches.length, offset + limit);
    const result = { total: matches.length, activeCount, nextCursor: null };
    if (cursor !== undefined || end < matches.length) {
      const position = index => `${index}.${hash.copy().update(String(index)).digest('base64url')}`;
      if (cursor !== undefined && (!Number.isSafeInteger(offset) || offset < 1 || offset >= matches.length || cursor !== position(offset))) {
        throw new Error('run_cursor_mismatch');
      }
      if (end < matches.length) result.nextCursor = position(end);
    }
    if (unreadableCount) result.unreadableCount = unreadableCount;
    if (flexibleWhitespace) result.flexibleWhitespace = true;
    if (search) result.searchCoverage = { ...searchCoverage };
    const pattern = view === 'match' && transcriptSearchPattern(search, flexibleWhitespace);
    if (pattern) result.requestMatch = true;
    result.runs = matches.slice(offset, end).map(run => {
      if (pattern) return { ...briefRun(run, view), requestMatch: requestExcerpt(run, pattern, target, previewChars) };
      if (view !== 'summary') return briefRun(run, view);
      const summary = summarizeRun(run);
      summary.promptPreview = requestPreview(run);
      return summary;
    });
    return result;
  }

  function listPage(options) {
    if (options?.answerSearch !== undefined) throw new Error('invalid_run_filter');
    const result = projectPage(preparePage(options));
    assertNoForbiddenSecrets(result, { field: 'runList' });
    return result;
  }

  async function listAnswerPage(options, readAnswer, signal) {
    const page = preparePage(options);
    const { selection, answerSearch, offset, limit } = page;
    if (!answerSearch) throw new Error('invalid_run_filter');
    const pattern = transcriptSearchPattern(answerSearch, page.flexibleWhitespace);
    const digest = selection.hash.copy().update(JSON.stringify(['answer', answerSearch]));
    const key = digest.copy().digest('hex');
    const excerpts = new Map();
    const match = async run => {
      try {
        const text = await readAnswer(run);
        pattern.lastIndex = 0;
        const hit = pattern.exec(text);
        if (!hit) return false;
        const width = TRANSCRIPT_SEARCH_PREVIEW_CHARS;
        const textStart = passageStart(text, hit.index, width, hit[0].length);
        return {
          textStart, outputChars: text.length,
          ...matchFields(hit.index, pattern.lastIndex, width, page.flexibleWhitespace),
          // A string slice can keep the entire decoded answer alive.
          text: Buffer.from(text.slice(textStart, endOffset(text, textStart + width))).toString('utf8')
        };
      } catch (error) {
        if (error.code === 'privacy_projection_forbidden' ||
          ['run_answer_unavailable', 'run_answer_changed', 'run_status_unconfirmed'].includes(error.message)) return null;
        throw error;
      }
    };
    // Bound concurrent open files and full answer buffers, even for a
    // search that visits every saved run.
    const scan = async (runs, visit) => {
      const batchSize = 4;
      for (let i = 0; i < runs.length; i += batchSize) {
        signal?.throwIfAborted();
        const batch = runs.slice(i, i + batchSize);
        const hits = await Promise.all(batch.map(match));
        for (const [j, hit] of hits.entries()) visit(batch[j], hit);
      }
      signal?.throwIfAborted();
    };
    // A cursor continues the first page's scan. Keep only record references
    // and coverage, never answer text. Recheck every file we return and
    // always start a fresh scan without a cursor, even for the same phrase.
    let answers = page.cursor && answerPages.get(key);
    if (!answers) {
      const candidates = selection.matches.filter(run => run.recipient?.kind !== 'dot' &&
        ['query', 'research'].includes(run.kind) && ['success', 'unverified'].includes(run.status));
      const matches = [];
      const coverage = { verified: 0, unavailable: 0 };
      await scan(candidates, (run, hit) => {
        if (hit === null) coverage.unavailable++;
        else coverage.verified++;
        if (!hit) return;
        if (matches.length >= offset && matches.length < offset + limit) excerpts.set(run.id, hit);
        matches.push(run);
      });
      const hash = digest.update(JSON.stringify(matches.map(r => [r.id, r.completionReceipt.responseSha256])));
      answers = { matches, hash, activeCount: 0, coverage, searchCoverage: selection.searchCoverage };
    }
    const result = projectPage({ ...page, selection: answers });
    if (!excerpts.size && result.runs.length) {
      await scan(answers.matches.slice(offset, offset + limit), (run, hit) => {
        if (!hit) throw new Error('run_cursor_mismatch');
        excerpts.set(run.id, hit);
      });
    }
    // A record could have been archived while the files were being read.
    if (result.runs.some((r, i) => records.get(r.id) !== answers.matches[offset + i])) throw new Error('run_cursor_mismatch');
    result.answerCoverage = { ...answers.coverage };
    for (const row of result.runs) row.answerMatch = excerpts.get(row.id);
    assertNoForbiddenSecrets(result, { field: 'runList' });
    // Two clients can page different answers without evicting each other.
    // Each entry holds at most one reference per record. A cache miss only
    // requires another verified scan, never a different cursor format.
    answerPages.delete(key);
    if (result.nextCursor && answers.matches.every(r => records.get(r.id) === r)) {
      answerPages.set(key, answers);
      if (answerPages.size > 2) answerPages.delete(answerPages.keys().next().value);
    }
    return result;
  }

  // Pending publications can be older than the recent runs shown in the UI.
  function pendingTranscriptRuns() {
    const pending = [];
    for (const run of records.values()) {
      if (!run.archivedAt && run.status === 'success' && run.outputManifest?.transcript?.state === 'pending') {
        pending.push(safeClone(run));
      }
    }
    return pending;
  }

  // Every failed run, archived or not, by how well its failure is explained.
  function countFailures() {
    return countRunFailures(records.values());
  }

  async function finalizeStaleRunning({ status = 'stopped', detail = 'Interrupted by desktop restart.' } = {}) {
    const recoveryStatus = normalizeRunStatus(status, { fallback: null });
    const stale = Array.from(records.values()).filter((item) =>
      !item.finishedAt && LIVE_RUN_STATUSES.includes(String(item.status || '').trim().toLowerCase())
    );
    const finalized = [];
    for (const item of stale) {
      const forceStopEvidence = recoveryStatus === 'stopped';
      finalized.push(await finalize(item.id, {
        status: recoveryStatus,
        detail,
        // Read from the live phase before finalize overwrites it.
        failure: isFailedRunStatus(recoveryStatus) ? restartRunFailure(item) : null,
        blocked: false,
        blockedKind: null,
        blockedTitle: null,
        stopRequested: forceStopEvidence ? true : item.stopRequested,
        stopRequestedAt: forceStopEvidence
          ? (item.stopRequestedAt || Date.now())
          : item.stopRequestedAt
      }));
    }
    return finalized;
  }

  return {
    load,
    create,
    patch,
    attachTranscript,
    recordModeRecheck,
    finalize,
    finalizeStaleRunning,
    archive,
    get,
    getSummary,
    list,
    listPage,
    listAnswerPage,
    pendingTranscriptRuns,
    countFailures,
    subscribe(listener) {
      if (typeof listener !== 'function') throw new Error('listener_required');
      listeners.add(listener);
      return () => listeners.delete(listener);
    }
  };
}
