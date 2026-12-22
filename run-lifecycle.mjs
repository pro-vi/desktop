import { TRANSCRIPT_PROVIDER_MESSAGE_ID_PATTERN } from './transcript-contract.mjs';
import { endOffset } from './transcript-query.mjs';

export const LIVE_RUN_STATUSES = Object.freeze(['queued', 'running', 'blocked']);
export const TERMINAL_RUN_STATUSES = Object.freeze(['success', 'error', 'stopped', 'interrupted', 'unverified']);
export const RUN_STATUSES = Object.freeze([...LIVE_RUN_STATUSES, ...TERMINAL_RUN_STATUSES]);
// A run that ends in one of these carries a failure record (run-failure.mjs).
export const FAILED_RUN_STATUSES = Object.freeze(['error', 'stopped', 'interrupted']);

export const TERMINAL_PHASE_BY_STATUS = Object.freeze({
  success: 'completed',
  error: 'failed',
  stopped: 'stopped',
  interrupted: 'interrupted',
  unverified: 'unverified'
});

const COMPLETION_VERIFICATION_REASONS = Object.freeze([
  'missing_completion_receipt',
  'invalid_completion_receipt',
  'completion_receipt_kind_mismatch'
]);

// Older saved runs kept their only answer identifier in responseDebug.
// An explicit null means the final capture could not identify the answer.
export function transcriptAnswerId(run) {
  const transcript = run?.outputManifest?.transcript;
  if (transcript && Object.hasOwn(transcript, 'providerMessageId')) return transcript.providerMessageId;
  const debug = run?.responseDebug;
  return debug?.providerMessageId && debug.providerMessageId !== debug.preSendProviderMessageId
    ? debug.providerMessageId
    : null;
}

// A page poll can identify a draft still present alongside the final reply.
export function publishedAnswerId(run) {
  const transcript = run.outputManifest?.transcript;
  if (transcript?.state !== 'ready' || transcript.providerMessageIdFromPoll) return null;
  const id = transcript.providerMessageId;
  return typeof id === 'string' && TRANSCRIPT_PROVIDER_MESSAGE_ID_PATTERN.test(id) ? id : null;
}

export function isTerminalRunStatus(status) {
  return TERMINAL_RUN_STATUSES.includes(String(status || '').trim().toLowerCase());
}

export function isFailedRunStatus(status) {
  return FAILED_RUN_STATUSES.includes(String(status || '').trim().toLowerCase());
}

// A summary's detail may itself be an answer preview. Until a verified
// read succeeds, carry only progress, completion proof and retry evidence.
export function runProgress({ id, kind, status, revision, phase, completionReceipt, failure }) {
  const run = { id, kind, status, revision, phase: phaseForRunStatus(status, phase) };
  if (status === 'success') run.completionReceipt = completionReceipt;
  if (isFailedRunStatus(status) && failure) {
    const { step, code, submission } = failure;
    run.failure = { step, code, submission };
  }
  return run;
}

// Successful detail is a second preview from the page. It can exceed the
// requested range or differ from the exported report. Keep failure details.
export function withoutAnswerPreview(run) {
  if (run?.status !== 'success' || !['query', 'research'].includes(run.kind) || !Object.hasOwn(run, 'detail')) return run;
  const { detail, ...rest } = run;
  return rest;
}

export function matchesRunFilters(run, { includeArchived, key, vendorId, status, kind }) {
  if (!includeArchived && run.archivedAt) return false;
  if (key && key !== run.key) return false;
  if (vendorId && vendorId !== run.vendorId) return false;
  if (kind && kind !== run.kind) return false;
  if (status === 'active') return LIVE_RUN_STATUSES.includes(run.status);
  if (status === 'failed') return isFailedRunStatus(run.status);
  return !status || status === run.status;
}

export function trimPreview(value, max = 140) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, endOffset(text, max - 1))}…` : text;
}

// A successful capture can still carry qualifications about the answer.
// Keep the same notices on the outcome label, run list and answer excerpt.
export function answerWarnings({
  promptDelivery, degradedFrom, outputManifest,
  modeVerification = outputManifest?.modeVerification,
  captureNotes = outputManifest?.captureNotes
}) {
  const warnings = {};
  if (promptDelivery?.checked === true && promptDelivery.complete === false) warnings.promptDeliveryIncomplete = true;
  if (modeVerification === 'unverified') warnings.modeUnverified = true;
  if (degradedFrom) warnings.modeDowngraded = true;
  if (captureNotes?.sourcesComplete === false) warnings.sourcesIncomplete = true;
  return warnings;
}

export function normalizeRunStatus(value, { fallback = 'queued' } = {}) {
  const status = String(value || '').trim().toLowerCase();
  if (RUN_STATUSES.includes(status)) return status;
  if (value == null || value === '') return fallback;
  throw new Error(`invalid_run_status:${status}`);
}

export function normalizeRunKind(value, { fallback = 'query' } = {}) {
  const kind = String(value || '').trim().toLowerCase();
  return kind || fallback;
}

export function phaseForRunStatus(status, phase = null) {
  const normalizedStatus = normalizeRunStatus(status);
  if (normalizedStatus === 'blocked') return String(phase || '').trim() || 'blocked';
  return TERMINAL_PHASE_BY_STATUS[normalizedStatus] || String(phase || '').trim() || null;
}

export function validateCompletionReceipt(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kind = String(value.kind || '').trim();
  const responsePath = String(value.responsePath || '').trim();
  const responseSha256 = String(value.responseSha256 || '').trim().toLowerCase();
  const capturedAt = Number(value.capturedAt);
  if (Number(value.version) !== 1) return null;
  if (!['assistant-response', 'research-report'].includes(kind)) return null;
  if (!responsePath || !/^[a-f0-9]{64}$/.test(responseSha256)) return null;
  if (!Number.isFinite(capturedAt) || capturedAt <= 0) return null;
  return {
    version: 1,
    kind,
    responsePath,
    metadataPath: String(value.metadataPath || '').trim() || null,
    artifactIds: Array.isArray(value.artifactIds)
      ? value.artifactIds.map((item) => String(item || '').trim()).filter(Boolean)
      : [],
    responseSha256,
    conversationUrl: String(value.conversationUrl || '').trim() || null,
    capturedAt
  };
}

export function validateCompletionVerification(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== 3 || keys[0] !== 'legacyStatus' || keys[1] !== 'reason' || keys[2] !== 'status') return null;
  if (value.status !== 'legacy-unverified' || value.legacyStatus !== 'success') return null;
  if (!COMPLETION_VERIFICATION_REASONS.includes(value.reason)) return null;
  return {
    status: 'legacy-unverified',
    legacyStatus: 'success',
    reason: value.reason
  };
}

export function assertRunLifecycle(run, { requireCompletionReceipt = false } = {}) {
  const status = normalizeRunStatus(run?.status);
  const kind = normalizeRunKind(run?.kind);
  const terminal = isTerminalRunStatus(status);
  if (terminal !== !!run?.finishedAt) throw new Error('invalid_run_finished_at');
  if (terminal && phaseForRunStatus(status, run?.phase) !== run?.phase) throw new Error('invalid_run_terminal_phase');
  if (run?.phase === 'reconciling_response' && (status !== 'running' || run?.finishedAt)) {
    throw new Error('invalid_run_reconciling_state');
  }
  const receipt = validateCompletionReceipt(run?.completionReceipt);
  const completionVerification = validateCompletionVerification(run?.completionVerification);
  if (run?.completionReceipt && !receipt) throw new Error('invalid_completion_receipt');
  if (run?.completionVerification && !completionVerification) throw new Error('invalid_completion_verification');
  if (requireCompletionReceipt && status === 'success' && ['query', 'research'].includes(kind) && !receipt) {
    throw new Error('missing_completion_receipt');
  }
  const expectedReceiptKind = kind === 'query'
    ? 'assistant-response'
    : kind === 'research'
      ? 'research-report'
      : null;
  if (receipt && expectedReceiptKind && receipt.kind !== expectedReceiptKind) {
    throw new Error('completion_receipt_kind_mismatch');
  }
  if (receipt && status !== 'success') throw new Error('completion_receipt_requires_success');
  if (status === 'unverified' && !['query', 'research'].includes(kind)) {
    throw new Error('invalid_unverified_run_kind');
  }
  if (status === 'unverified' && !completionVerification) throw new Error('missing_completion_verification');
  if (completionVerification && status !== 'unverified') {
    throw new Error('completion_verification_requires_unverified');
  }
  return run;
}
