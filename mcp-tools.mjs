import crypto from 'node:crypto';
import path from 'node:path';
import { DOT_PAGE_FAILURE_REASONS } from './chatgpt-dot-ui.mjs';
import { objectFromShape } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { z } from 'zod';

import { locationFromConversationUrl } from './provider-location.mjs';
import { detectProviderFromUrl, PROVIDER_DESCRIPTORS, SUPPORTED_PROVIDER_IDS } from './providers/descriptors.mjs';
import { assertNoForbiddenSecrets, detectForbiddenSecret, sanitizeBrowserText } from './privacy-projection.mjs';
import { DOT_OPERATION_SCHEMAS, DOT_SUBMISSION_STATES, parseDotOperationRequest, parseDotMessageBatch, parseDotDelivery, parseDotRunFields } from './chatgpt-recipient.mjs';
import { waitForDotMessages } from './dot-message-waiter.mjs';
import {
  CATALOG_LIST_CURSOR_PATTERN,
  parseCatalogPage,
  parseExportImportOutcome,
  parseImportCounts,
  parseImportCursor,
  parseIsoDateTime,
  parseRouteVerificationOutcome
} from './conversation-catalog-contract.mjs';
import {
  PROVIDER_CONVERSATION_ID_PATTERN,
  LIBRARY_LOCAL_ID_PATTERN,
  PROFILE_SCOPE_ID_PATTERN,
  assertIdentityMatchesLocation,
  formatConversationIdentity,
  parseConversationIdentity,
  parseProfileScopeId,
  sameConversationIdentity
} from './conversation-identity.mjs';
import {
  TRANSCRIPT_CAPTURE_REASONS,
  TRANSCRIPT_TURN_MAX_TEXT_CHARS,
  TRANSCRIPT_TURN_ROLES,
  TRANSCRIPT_PROVIDER_MESSAGE_ID_PATTERN,
  parseTranscriptTurn
} from './transcript-contract.mjs';
import {
  TRANSCRIPT_SOURCE_KEY_MAX_LENGTH,
  TRANSCRIPT_SOURCE_LABEL_MAX_LENGTH,
  TRANSCRIPT_SOURCE_TAG_MAX_LENGTH,
  TRANSCRIPT_SOURCE_TAGS_MAX_COUNT,
  parseTranscriptSourceKey,
  parseTranscriptSourceLabel,
  parseTranscriptSourceTags
} from './transcript-source-contract.mjs';
import { EXPORT_GRANT_ID_PATTERN, parseExportGrantId } from './export-import-grants.mjs';
import { isNoReply, normalizeDesktopStatus } from './mcp-lib.mjs';
import { waitForRun } from './run-waiter.mjs';
import { MODE_CHECK_RUNNING, hiddenWindowNote } from './provider-errors.mjs';
import { LIVE_RUN_STATUSES, RUN_STATUSES, isFailedRunStatus, matchesRunFilters, publishedAnswerId, withoutAnswerPreview } from './run-lifecycle.mjs';
import { RUN_STEPS, runFailureLine } from './run-failure.mjs';
import { isSafeLibraryHttpErrorCode } from './library-http-errors.mjs';
import {
  computeFilterHash, nextTextMatch, parseTranscriptQuery, searchFitsPreview, transcriptSearchPattern, TRANSCRIPT_SEARCH_PREVIEW_CHARS
} from './transcript-query.mjs';
import { parseSavedSearch, SAVED_SEARCH_CURSOR } from './saved-transcript-search.mjs';
import { CONTEXT_LIMIT_CAPS } from './context-packer.mjs';
import { contextSelectionSchema } from './context-selections.mjs';

const QUERYABLE_SITE_IDS = new Intl.ListFormat('en', { type: 'disjunction' }).format(SUPPORTED_PROVIDER_IDS);

// As of MCP SDK 1.32.3 a refused argument shows only each issue's message and path.
// For a missing or mistyped value inside a union, zod 3.25.76 says "Invalid input"
// at the union's own path. List what each alternative refused instead.
const refusal = ({ issues }) => issues.map(({ message, path }) => `${message} at ${path.join('.')}`).join(' and ');
z.setErrorMap((issue, { defaultError }) => ({
  message: issue.code === 'invalid_union' ? issue.unionErrors.map(refusal).join(', or ') : defaultError
}));

function acceptedBy(parser, value) {
  try {
    parser(value);
    return true;
  } catch {
    return false;
  }
}

const transcriptSourceLabelSchema = z.string()
  .min(1).max(TRANSCRIPT_SOURCE_LABEL_MAX_LENGTH)
  .refine((value) => acceptedBy(parseTranscriptSourceLabel, value));
const transcriptSourceKeySchema = z.string()
  .min(1).max(TRANSCRIPT_SOURCE_KEY_MAX_LENGTH)
  .refine((value) => acceptedBy(parseTranscriptSourceKey, value));
const transcriptSourceTagSchema = z.string()
  .min(1).max(TRANSCRIPT_SOURCE_TAG_MAX_LENGTH);
const transcriptSourceTagsSchema = z.array(transcriptSourceTagSchema)
  .max(TRANSCRIPT_SOURCE_TAGS_MAX_COUNT)
  .refine((value) => acceptedBy(parseTranscriptSourceTags, value));

// The folder is read only for a relative path: it can have been deleted.
function inCallerFolder(caller, item) {
  return path.isAbsolute(item) ? item : path.resolve(caller.folder, item);
}

function localPathResolver(caller) {
  return (items) => {
    if (!Array.isArray(items)) return [];
    return items
      .map((item) => String(item || '').trim())
      .filter(Boolean)
      .map((item) => inCallerFolder(caller, item));
  };
}

const contextSelectionsSchema = z.array(contextSelectionSchema).min(1).max(CONTEXT_LIMIT_CAPS.maxContextInlineFiles)
  .describe('Repeat paths for multiple excerpts. Use 1-based inclusive lines, an exact Markdown heading, or Git diff. "head" includes staged and unstaged changes.');

// Earlier MCP servers discard unknown arguments but require a string
// prompt. Keep the text inside the required operation so such a server
// cannot send it to a default chat or without the requested excerpts.
const queryPrompt = z.union([z.string(), z.object({
  text: z.string().min(1),
  replyToRunId: z.string().min(1).optional().describe('Append to the verified chat. Omit key, model, tabId, URLs and liveSourceId.'),
  contextSelections: contextSelectionsSchema.optional()
}).strict().refine(p => p.replyToRunId || p.contextSelections)]);
const researchPrompt = z.union([z.string(), z.object({
  text: z.string().min(1), contextSelections: contextSelectionsSchema
}).strict()]);

function resolveSelections(caller, items) {
  return items?.map(item => ({ ...item, path: path.resolve(inCallerFolder(caller, item.path)) }));
}

function requestPrompt(app, request) {
  const { body, path } = request;
  if (!body.contextSelections && !body.replyToRunId) return app.request(request);
  return app.request({ ...request, path: path + '/compose' });
}

function rethrowComposeError(error) {
  const body = error?.data?.body;
  if (error?.data?.status === 404 && body?.error === 'not_found') {
    throw new Error('Desktop lacks this query route. Check active runs before restarting Desktop and reconnecting MCP.');
  }
  if (body?.error === 'invalid_context_selection') {
    const { reason, index } = body.data || {};
    const field = Number.isSafeInteger(index) ? 'contextSelections[' + index + ']' : 'contextSelections';
    throw new Error(`invalid_context_selection ${field} ${/^[a-z_0-9]+$/.test(reason || '') ? reason : ''}`);
  }
  throw error;
}

function asyncQueryStructuredContent(data = {}) {
  return {
    ok: data.ok !== false,
    async: true,
    tabId: data.tabId || null,
    key: data.key || null,
    queryId: data.queryId || null,
    runId: data.runId || null,
    packedContextSummary: data.packedContextSummary || null
  };
}

// Not every client shows structuredContent to the model, so a file cut to fit
// the budget, or a limit held to its cap, is also stated in a text block.
function packedContextNotice(summary) {
  const lines = [];
  for (const file of summary?.truncatedFiles || []) {
    lines.push(`context_truncated=${file.path} sent_chars=${file.inlinedChars} file_bytes=${file.fileBytes}`);
  }
  for (const [param, limit] of Object.entries(summary?.clampedLimits || {})) {
    lines.push(`context_limit_capped=${param} requested=${limit.requested} applied=${limit.applied}`);
  }
  return lines.join('\n');
}

// ChatGPT has received prompts with a line missing; the answer then rests on
// a partial prompt, which the caller must see without opening the run record.
function promptDeliveryNotice(delivery) {
  if (delivery?.checked !== true || delivery.complete !== false) return '';
  return `prompt_delivery_incomplete missing_lines=${delivery.missingLineCount} first_missing_line=${JSON.stringify(delivery.firstMissingLine || '')}`;
}

function runOutputPath(run = {}, data = {}) {
  return (
    data.outputPath ||
    run?.outputManifest?.responsePath ||
    run?.researchMeta?.outputManifest?.responsePath ||
    run?.researchMeta?.outputManifest?.exportedMarkdownPath ||
    null
  );
}

function runMetadataContent(data) {
  if (data.run?.recipient?.kind !== 'dot') return data;
  const { outputText, ...metadata } = data;
  return metadata;
}

function runStatusText(run = {}, data = {}) {
  if (!run) return 'Run not found.';
  const bits = [
    `runId=${run.id || ''}`,
    `status=${run.status || ''}`,
    run.phase ? `phase=${run.phase}` : null,
    run.kind ? `kind=${run.kind}` : null
  ].filter(Boolean);
  const lines = [bits.join(' ')];
  if (run.recipient?.kind === 'dot') lines.push('recipient=dot delivery_status=message-only');
  // An incomplete delivery rides above label/detail: a caller skimming the
  // first lines must not read the run as clean (the label also carries it).
  const deliveryNotice = promptDeliveryNotice(run.promptDelivery);
  if (deliveryNotice) lines.push(deliveryNotice);
  // Where a failed run failed, and whether its prompt reached the provider,
  // which decides whether sending again can duplicate it. A run written
  // before the record existed, or by an older app, says so.
  if (isFailedRunStatus(run.status)) lines.push(runFailureLine(run.failure));
  if (data.appRevisionNotice) lines.push(data.appRevisionNotice);
  if (run.label) lines.push(`label=${run.label}`);
  if (run.detail) lines.push(`detail=${run.detail}`);
  // Diagnostics ride only non-success results; on success they stay in the
  // persisted run record (and structuredContent.run) instead of the text.
  if (run.responseDebug && run.status !== 'success') lines.push(`responseDebug=${JSON.stringify(run.responseDebug)}`);
  if (run.recovery && run.status !== 'success') lines.push(`recovery=${JSON.stringify(run.recovery)}`);
  if (run.promptStaging) lines.push(`promptStaging=${JSON.stringify(run.promptStaging)}`);
  if (run.sendDebug && run.status !== 'success') lines.push(`sendDebug=${JSON.stringify(run.sendDebug)}`);
  // The durable conversation transcript is a local JSON file; `ready` means
  // it verifiably contains this run's answer turn (turn= names that turn).
  const transcriptBlock = run?.outputManifest?.transcript;
  if (transcriptBlock?.state === 'ready' && transcriptBlock.snapshotPath) {
    lines.push(`transcript=${transcriptBlock.snapshotPath}`);
    const answerId = publishedAnswerId(run);
    if (answerId) lines.push('turn=' + answerId);
  }
  const outputPath = runOutputPath(run, data);
  if (outputPath) lines.push(`outputPath=${outputPath}`);
  if (data.outputError) lines.push(`outputError=${data.outputError}`);
  if (typeof data.outputText === 'string') {
    const truncation = data.outputTruncated ? `\n\n[output truncated at ${data.maxOutputChars} chars]\n` : '\n';
    lines.push(`${truncation}${data.outputText}`);
  }
  return lines.join('\n');
}

// A failure with no complete reply (fetch failed) can leave the run to finish on
// its own. The error carries the run id so the caller can wait on it.
function rethrowQueryTransport(error, { tool, runId, next = 'call agentify_wait_run with this runId' }) {
  if (error?.data) throw error;
  const cause = error?.cause?.code || error?.cause?.message || null;
  throw new Error([
    `${tool} lost its connection to Agentify Desktop (${error?.message || String(error)}${cause ? `: ${cause}` : ''}).`,
    `runId=${runId}`,
    `The run keeps going if Agentify Desktop received it: ${next}.`,
    'If agentify_wait_run reports run_not_found, check agentify_list_runs before sending again: the request may not have arrived, or the running Agentify Desktop is older than this MCP server and named the run itself.'
  ].join('\n'));
}

// A sync call whose run failed reports the run and its failure line; one
// refused before Send also reports where the composer text went wrong, in the
// same lines a run record's status text uses.
function rethrowRunError(error) {
  const body = error?.data?.body;
  if (!body?.failure && !body?.appRevisionNotice && body?.error !== 'prompt_staging_failed') throw error;
  throw new Error([
    error.message,
    body.runId ? `runId=${body.runId}` : null,
    body.retryOf ? `retryOf=${body.retryOf}` : null,
    body.failure ? runFailureLine(body.failure) : null,
    body.appRevisionNotice,
    body.detail ? `detail=${body.detail}` : null,
    body.promptStaging ? `promptStaging=${JSON.stringify(body.promptStaging)}` : null
  ].filter(Boolean).join('\n'));
}

// captureReason keeps the older vocabulary, which callers outside the app
// still read, and which folds four capture reasons into
// conversation_capture_invalid; structuredCaptureReason is the one the capture
// found. Codex shows the model only structuredContent (as of Codex source
// 26ad281fd1, `as_function_call_output_payload`), so the advice also rides
// there as `next`.
const CONVERSATION_READ_ADVICE = new Map([
  // /read-conversation refuses a tab with an Agentify run in progress, so
  // this reply is usually not a run on the tab that was read.
  ['conversation_generation_active', 'ChatGPT was still generating a reply on this conversation when it was read. Wait until it finishes, then read again; if you started an Agentify run on this conversation, agentify_wait_run with that run\'s runId waits for it.'],
  ['conversation_leading_turn_missing', 'The scroll reached the top and ChatGPT never served the opening turn, so reading again returns the same capture. Recover this conversation with agentify_import_selected_chatgpt_export.']
]);

function conversationReadText(data = {}) {
  const incomplete = data.complete === false;
  const structuredReason = data.structuredCaptureReason;
  const lines = [
    structuredReason ? `structuredCaptureReason=${structuredReason}` : null,
    CONVERSATION_READ_ADVICE.get(structuredReason),
    data.transcriptPath ? `transcriptPath=${data.transcriptPath}` : null,
    data.servedUrl ? `servedUrl=${data.servedUrl}` : null,
    Number.isFinite(Number(data.totalChars)) ? `totalChars=${Number(data.totalChars)}` : null,
    Number.isFinite(Number(data.totalBytes)) ? `totalBytes=${Number(data.totalBytes)}` : null,
    data.sha256 ? `sha256=${data.sha256}` : null,
    `complete=${!!data.complete}`,
    data.captureReason ? `captureReason=${data.captureReason}` : null,
    data.previewTruncated && !incomplete ? 'previewTruncated=true' : null
  ].filter(Boolean);
  const diag = data.captureDiagnostics;
  if (diag && typeof diag === 'object') {
    if (Number.isFinite(Number(diag.pageTextChars))) lines.push(`pageTextChars=${Number(diag.pageTextChars)}`);
    if (diag.blocked && typeof diag.blocked === 'object') lines.push(`blockedIndicators=${JSON.stringify(diag.blocked)}`);
    if (diag.selectorCounts && typeof diag.selectorCounts === 'object') lines.push(`selectorCounts=${JSON.stringify(diag.selectorCounts)}`);
  }
  // An incomplete capture can begin mid-conversation, and its result is an
  // error, whose preview Claude Code 2.1.346 cut in the middle under its own
  // "[N characters truncated]" marker, which previewTruncated cannot report.
  // So the result names the saved file and carries no preview. Whether that
  // client cuts results that are not errors was not checked.
  if (incomplete) {
    if (data.transcriptPath) lines.push('The capture saved at transcriptPath is incomplete and can lack turns; read it from that file.');
    return lines.join('\n');
  }
  const preview = String(data.preview ?? data.text ?? '');
  if (preview) lines.push(`preview:\n${preview}`);
  return lines.join('\n');
}

// The full /status payload lists every open tab, each tab's last outcome and
// every compatibility capability, and was the largest result agents read
// back. The summary keeps what a caller acts on: the tab /status checked (the
// named tab, or the default tab when none is named) and whether it can take a
// prompt, how many tabs are open against the limit, the compatibility
// verdict, which runs are in flight, and the notice that the
// checkout is at a commit with other code that a restart would load. `status`
// has been through normalizeDesktopStatus, so `compatibility` is always a
// parsed status.
function desktopStatusSummary(status) {
  const tabs = Array.isArray(status.tabs) ? status.tabs : [];
  const activeQueries = Array.isArray(status.runtime?.activeQueries) ? status.runtime.activeQueries : [];
  const run = status.activeQuery;
  return {
    ok: status.ok === true,
    state: status.blocked ? 'blocked' : status.promptVisible ? 'ready' : 'not_ready',
    blocked: !!status.blocked,
    blockedKind: status.blocked ? status.kind || null : null,
    tab: {
      tabId: status.tabId || null,
      key: (status.tabId && tabs.find((row) => row?.id === status.tabId)?.key) || null,
      url: status.url || null,
      runId: run?.id || null,
      phase: run?.phase || null
    },
    tabCount: tabs.length,
    maxTabs: status.maxTabs ?? null,
    compatibility: status.compatibility.verdict,
    runningRunIds: activeQueries.map((item) => item?.id).filter(Boolean),
    ...(status.appRevision?.notice ? { appRevisionNotice: status.appRevision.notice } : {})
  };
}

function desktopStatusSummaryText(summary) {
  const tabLine = Object.entries(summary.tab)
    .filter(([, value]) => value)
    .map(([name, value]) => `${name}=${value}`)
    .join(' ');
  return [
    [
      `state=${summary.state}`,
      summary.blockedKind ? `blockedKind=${summary.blockedKind}` : null,
      `tabs=${summary.tabCount}`,
      summary.maxTabs != null ? `maxTabs=${summary.maxTabs}` : null,
      `compatibility=${summary.compatibility}`
    ].filter(Boolean).join(' '),
    tabLine,
    `running=${summary.runningRunIds.join(',') || 'none'}`,
    summary.appRevisionNotice
  ].filter(Boolean).join('\n');
}

// Built once, however many clients a process serves. What differs between
// callers reaches a handler in its second argument:
//   folder     where the caller's relative paths start
//   signal     aborts when the caller cancels or leaves
//   connect()  finds or starts the caller's app and returns { request() }
//   run(id)    says which run this call started or waits for, so that the client
//              can be told if the process that serves it ends first
// A description can be a function of the set of tools the caller can use.
// finishAfterCancel keeps a call going when its caller cancels or leaves after
// its first request has gone out: from then on its signal never aborts. Only a
// stop, or the end of this process, ends it.
// limitMs is how long the app may take to answer one request, or a function of
// the arguments that says so. It is null for a tool that sends a prompt, saves
// files or imports them, since how long that takes is not known beforehand, and
// for one that sets a limit itself.
export const MCP_TOOLS = new Map();

// Tabs open one at a time, and the app sets no limit on opening one.
const LIMIT_MS = 5 * 60_000;
// One reading of a long ChatGPT conversation can take 4 minutes for its saved
// pages and then 5.5 minutes in the tab. A query can read the end first and then
// all of it.
const CONVERSATION_LIMIT_MS = 20 * 60_000;
// For a tool that waits as long as its caller asks, or else ownMs.
const afterWait = (ownMs) => ({ timeoutMs }) => (timeoutMs > 0 ? timeoutMs : ownMs) + LIMIT_MS;

function registerTool(name, { description, inputSchema, finishAfterCancel = false, limitMs = LIMIT_MS }, handler) {
  if (MCP_TOOLS.has(name)) throw new Error(`Tool ${name} is already registered`);
  MCP_TOOLS.set(name, {
    description,
    inputSchema: inputSchema instanceof z.ZodType ? inputSchema : objectFromShape(inputSchema),
    finishAfterCancel,
    limitMs: typeof limitMs === 'function' ? limitMs : () => limitMs,
    handler: async (args, caller) => {
      try {
        return await handler(args, caller);
      } catch (error) {
        const msg = String(error?.message || error || 'tool_error');
        if (detectForbiddenSecret(msg).forbidden) {
          const sanitized = new Error(sanitizeBrowserText(msg));
          if (error?.code) sanitized.code = error.code;
          throw sanitized;
        }
        throw error;
      }
    }
  });
}

const TRANSCRIPT_SHA256 = /^[a-f0-9]{64}$/;
const TRANSCRIPT_ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const transcriptIdentitySchema = z.object({
  provider: z.enum(SUPPORTED_PROVIDER_IDS),
  profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN),
  providerConversationId: z.string().regex(PROVIDER_CONVERSATION_ID_PATTERN)
}).strict();

const transcriptSnapshotRefSchema = z.object({
  kind: z.literal('snapshot'),
  algorithm: z.literal('sha256'),
  hash: z.string().regex(TRANSCRIPT_SHA256),
  contentHash: z.string().regex(TRANSCRIPT_SHA256),
  byteLength: z.number().int().positive().safe()
}).strict();

const transcriptOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('complete'),
    snapshot: transcriptSnapshotRefSchema,
    changed: z.boolean()
  }).strict(),
  z.object({
    kind: z.literal('partial'),
    reason: z.enum(TRANSCRIPT_CAPTURE_REASONS)
  }).strict(),
  z.object({
    kind: z.literal('failed'),
    reason: z.enum([
      'login',
      'challenge',
      'tab_closed',
      'navigation_failed',
      'provider_transport',
      'compatibility_drift',
      'capture_failed',
      'snapshot_write_failed'
    ])
  }).strict(),
  z.object({ kind: z.literal('interrupted') }).strict()
]);

const transcriptAttemptSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
  sourceId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
  trigger: z.enum(['manual', 'post-query']),
  startedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
  finishedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME).nullable(),
  outcome: transcriptOutcomeSchema.nullable()
}).strict();

const transcriptLocationSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('standalone-conversation'),
    conversationUrl: z.string().url(),
    sourceUrl: z.string().url().optional(),
    accountIndex: z.number().int().nonnegative().safe().optional(),
    origin: z.string().url().optional()
  }).strict(),
  z.object({
    kind: z.literal('project-conversation'),
    projectUrl: z.string().url(),
    conversationUrl: z.string().url(),
    sourceUrl: z.string().url().optional()
  }).strict()
]);

const transcriptSourceSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
  identity: transcriptIdentitySchema,
  label: transcriptSourceLabelSchema,
  tags: transcriptSourceTagsSchema,
  key: transcriptSourceKeySchema,
  target: z.object({
    kind: z.literal('owned-conversation'),
    location: transcriptLocationSchema
  }).strict(),
  enabled: z.boolean(),
  state: z.enum(['disabled', 'syncing', 'tracked', 'complete', 'partial', 'failed', 'interrupted']),
  latestLiveSnapshot: transcriptSnapshotRefSchema.nullable(),
  lastAttempt: transcriptAttemptSchema.nullable(),
  createdAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
  updatedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME)
}).strict();

const transcriptSyncResultSchema = z.object({
  source: transcriptSourceSchema,
  attempt: transcriptAttemptSchema,
  status: z.enum(['complete', 'partial', 'failed', 'interrupted']),
  outcome: transcriptOutcomeSchema
}).strict();

const transcriptDeletionSchema = z.object({
  sourceId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
  recoverable: z.literal(true),
  recoveryLocation: z.string().refine((value) =>
    value.startsWith('local-trash/') && LIBRARY_LOCAL_ID_PATTERN.test(value.slice('local-trash/'.length))),
  forgottenAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME)
}).strict();

const transcriptCursorSchema = z.object({
  schemaVersion: z.literal(1),
  snapshotHash: z.string().regex(TRANSCRIPT_SHA256),
  afterTurnId: z.string().min(1).max(600).refine((value) => !/[\u0000-\u001f\u007f]/.test(value))
}).strict();

const transcriptTurnIdentitySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('provider'),
    providerMessageId: z.string().regex(TRANSCRIPT_PROVIDER_MESSAGE_ID_PATTERN)
  }).strict(),
  z.object({
    kind: z.literal('snapshot-local'),
    ordinal: z.number().int().nonnegative().safe(),
    turnContentHash: z.string().regex(TRANSCRIPT_SHA256)
  }).strict()
]);

const transcriptTurnSchema = z.object({
  turnId: z.string().min(1).max(600).refine((value) => !/[\u0000-\u001f\u007f]/.test(value)),
  ordinal: z.number().int().nonnegative().safe(),
  identity: transcriptTurnIdentitySchema,
  role: z.enum(['user', 'assistant', 'system', 'tool', 'unknown']),
  rawRole: z.string().min(1).max(64).nullable(),
  text: z.string().min(1).max(1_000_000)
}).strict();

const transcriptCitationSchema = z.object({
  identity: z.string().min(1).max(700),
  snapshotHash: z.string().regex(TRANSCRIPT_SHA256),
  turnId: z.string().min(1).max(600)
}).strict();

const transcriptPageSchema = z.object({
  schemaVersion: z.literal(1),
  identity: transcriptIdentitySchema,
  snapshot: transcriptSnapshotRefSchema,
  normalizationVersion: z.union([z.literal(1), z.literal(2)]),
  capturedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
  startOrdinal: z.number().int().nonnegative().safe(),
  endOrdinal: z.number().int().positive().safe(),
  totalTurns: z.number().int().positive().safe(),
  text: z.string().min(1).max(1_000_000),
  structuredTurns: z.array(transcriptTurnSchema).min(1).max(100),
  citations: z.array(transcriptCitationSchema).min(1).max(100),
  nextCursor: transcriptCursorSchema.nullable(),
  liveSourceId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN).nullable(),
  sourceKey: transcriptSourceKeySchema.nullable(),
  conversationUrl: z.string().url().nullable(),
  paths: z.object({
    snapshot: z.string().min(1).max(4096).refine((value) => path.isAbsolute(value))
  }).strict().optional()
}).strict();

const catalogRawRecordRefSchema = z.object({
  kind: z.literal('raw'),
  algorithm: z.literal('sha256'),
  hash: z.string().regex(TRANSCRIPT_SHA256),
  byteLength: z.number().int().positive().safe()
}).strict();

const catalogImportCursorSchema = z.object({
  schemaVersion: z.literal(1),
  recordIndex: z.number().int().nonnegative().safe()
}).strict();

const catalogCountsSchema = z.object({
  recordsSeen: z.number().int().nonnegative().safe(),
  cataloged: z.number().int().nonnegative().safe(),
  snapshots: z.number().int().nonnegative().safe(),
  problems: z.number().int().nonnegative().safe()
}).strict();

const catalogProblemSchema = z.object({
  recordIndex: z.number().int().nonnegative().safe(),
  reason: z.enum([
    'provider-id-missing',
    'active-branch-ambiguous',
    'message-graph-invalid',
    'unsupported-content'
  ]),
  identity: transcriptIdentitySchema.nullable()
}).strict();

const catalogImportOutcomeSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('complete'),
    importId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
    counts: catalogCountsSchema
  }).strict(),
  z.object({
    status: z.literal('partial'),
    importId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
    counts: catalogCountsSchema,
    problems: z.array(catalogProblemSchema).min(1).max(10_000),
    resume: catalogImportCursorSchema
  }).strict(),
  z.object({
    status: z.literal('rejected'),
    reason: z.enum([
      'not-a-zip',
      'unsupported-export',
      'unsafe-archive',
      'scope-confirmation-required',
      'account-hint-conflict'
    ])
  }).strict()
]);

const exportGrantOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('cancelled') }).strict(),
  z.object({
    status: z.literal('granted'),
    grant: z.object({
      grantId: z.string().regex(EXPORT_GRANT_ID_PATTERN),
      profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN),
      expiresAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME)
    }).strict()
  }).strict()
]);

const catalogImportSummarySchema = z.object({
  schemaVersion: z.literal(1),
  importId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
  profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN),
  status: z.enum(['open', 'complete', 'partial']),
  readOnlyReason: z.literal('legacy-record-limit').nullable(),
  cursor: catalogImportCursorSchema,
  counts: catalogCountsSchema,
  suspension: z.object({
    reason: z.enum(['interrupted', 'scope-reassigned']),
    observedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME)
  }).strict().nullable(),
  createdAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
  updatedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME)
}).strict();

const catalogImportSummaryPageSchema = z.object({
  items: z.array(catalogImportSummarySchema).max(100),
  truncated: z.boolean()
}).strict();

const catalogReassignmentSchema = z.object({
  importId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN),
  changed: z.boolean(),
  previousProfileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN),
  profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN),
  cursor: catalogImportCursorSchema
}).strict();

const catalogRouteSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('unverified'),
    claimedConversationId: z.string().regex(PROVIDER_CONVERSATION_ID_PATTERN)
  }).strict(),
  z.object({
    kind: z.literal('verified'),
    canonicalUrl: z.string().url(),
    verifiedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
    evidence: z.enum(['tracked-tab', 'direct-navigation'])
  }).strict(),
  z.object({
    kind: z.literal('temporarily-unavailable'),
    previousUrl: z.string().url().nullable(),
    observedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
    reason: z.enum(['not-found', 'forbidden', 'foreign-profile', 'challenge']),
    retryable: z.boolean()
  }).strict()
]);

const catalogConversationSchema = z.object({
  schemaVersion: z.literal(1),
  identity: transcriptIdentitySchema,
  title: z.string().min(1).max(512).nullable(),
  route: catalogRouteSchema,
  firstObservedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
  lastObservedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
  latestArchiveRecord: catalogRawRecordRefSchema,
  latestImportedSnapshot: transcriptSnapshotRefSchema.nullable()
}).strict();

const catalogPageSchema = z.object({
  items: z.array(catalogConversationSchema).max(100),
  nextCursor: z.string().regex(CATALOG_LIST_CURSOR_PATTERN).nullable()
}).strict();

const catalogVerificationSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('verified'),
    identity: transcriptIdentitySchema,
    canonicalUrl: z.string().url(),
    evidence: z.literal('direct-navigation')
  }).strict(),
  z.object({
    status: z.literal('unavailable'),
    identity: transcriptIdentitySchema,
    observation: z.object({
      observedAt: z.string().regex(TRANSCRIPT_ISO_DATE_TIME),
      reason: z.enum(['not-found', 'forbidden', 'foreign-profile', 'challenge']),
      retryable: z.boolean()
    }).strict()
  }).strict(),
  z.object({
    status: z.literal('failed'),
    reason: z.enum(['login', 'challenge', 'transport', 'compatibility-drift'])
  }).strict()
]);

function transcriptMcpError(code, cause) {
  const error = new Error(code, { cause });
  error.code = code;
  return error;
}

function safeTranscriptHttpError(error) {
  const body = error?.data?.body;
  if (
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    Object.keys(body).length === 1 &&
    (isSafeLibraryHttpErrorCode(body.error) || body.error === 'unauthorized')
  ) {
    return body.error;
  }
  return 'transcript_mcp_request_failed';
}

async function requestTranscriptJson(caller, request) {
  const app = await caller.connect();
  try {
    return await app.request(request);
  } catch (error) {
    throw transcriptMcpError(safeTranscriptHttpError(error), error);
  }
}

function parseTranscriptResponse(schema, value) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw transcriptMcpError('transcript_mcp_response_invalid');
  return parsed.data;
}

function isCanonicalTranscriptDateTime(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

function validateTranscriptAttempt(attempt) {
  if (attempt === null) return;
  if (
    !isCanonicalTranscriptDateTime(attempt.startedAt) ||
    (attempt.finishedAt === null) !== (attempt.outcome === null) ||
    (attempt.finishedAt !== null && !isCanonicalTranscriptDateTime(attempt.finishedAt))
  ) {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
}

function validateTranscriptSource(source) {
  try {
    const identity = parseConversationIdentity(source.identity);
    const expected = source.target.location;
    const observed = locationFromConversationUrl(expected.conversationUrl, {
      sourceUrl: expected.sourceUrl || null
    });
    assertIdentityMatchesLocation(identity, observed);
    if (
      observed.kind !== expected.kind ||
      observed.conversationUrl !== expected.conversationUrl ||
      (observed.projectUrl || null) !== (expected.projectUrl || null) ||
      (observed.sourceUrl || null) !== (expected.sourceUrl || null) ||
      (observed.accountIndex ?? null) !== (expected.accountIndex ?? null) ||
      (observed.origin ?? null) !== (expected.origin ?? null)
    ) {
      throw transcriptMcpError('transcript_mcp_response_invalid');
    }
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  validateTranscriptAttempt(source.lastAttempt);
  const expectedState = !source.enabled
    ? 'disabled'
    : source.lastAttempt?.outcome === null
      ? 'syncing'
      : source.lastAttempt?.outcome?.kind || 'tracked';
  if (
    source.state !== expectedState ||
    (source.lastAttempt !== null && source.lastAttempt.sourceId !== source.id) ||
    !isCanonicalTranscriptDateTime(source.createdAt) ||
    !isCanonicalTranscriptDateTime(source.updatedAt) ||
    (source.lastAttempt === null && source.latestLiveSnapshot !== null) ||
    (
      source.lastAttempt?.outcome?.kind === 'complete' &&
      JSON.stringify(source.lastAttempt.outcome.snapshot) !== JSON.stringify(source.latestLiveSnapshot)
    )
  ) {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  return source;
}

function parseTranscriptSourceResponse(value) {
  return validateTranscriptSource(parseTranscriptResponse(transcriptSourceSchema, value));
}

function safeTranscriptAttempt(attempt) {
  if (attempt === null) return null;
  return {
    schemaVersion: attempt.schemaVersion,
    id: attempt.id,
    sourceId: attempt.sourceId,
    trigger: attempt.trigger,
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt,
    outcome: attempt.outcome
  };
}

function safeTranscriptSource(source) {
  return {
    schemaVersion: source.schemaVersion,
    id: source.id,
    identity: source.identity,
    enabled: source.enabled,
    state: source.state,
    latestLiveSnapshot: source.latestLiveSnapshot,
    lastAttempt: safeTranscriptAttempt(source.lastAttempt),
    createdAt: source.createdAt,
    updatedAt: source.updatedAt
  };
}

function parseTranscriptSyncResponse(value) {
  const result = parseTranscriptResponse(transcriptSyncResultSchema, value);
  validateTranscriptSource(result.source);
  validateTranscriptAttempt(result.attempt);
  if (
    result.status !== result.outcome.kind ||
    result.attempt.outcome === null ||
    result.attempt.outcome.kind !== result.status ||
    JSON.stringify(result.attempt.outcome) !== JSON.stringify(result.outcome) ||
    result.attempt.sourceId !== result.source.id ||
    result.source.lastAttempt?.id !== result.attempt.id ||
    JSON.stringify(result.source.lastAttempt) !== JSON.stringify(result.attempt)
  ) {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  return result;
}

function sameTranscriptSnapshotRef(left, right) {
  return !!left && !!right &&
    left.kind === right.kind &&
    left.algorithm === right.algorithm &&
    left.hash === right.hash &&
    left.contentHash === right.contentHash &&
    left.byteLength === right.byteLength;
}

function expectedTranscriptTurnId(turn) {
  return turn.identity.kind === 'provider'
    ? `provider:${turn.identity.providerMessageId}`
    : `snapshot-local:${turn.ordinal}:${turn.identity.turnContentHash}`;
}

function renderTranscriptPageTurns(turns) {
  const labels = { user: 'User', assistant: 'Assistant', system: 'System', tool: 'Tool', unknown: 'Unknown' };
  return turns.map((turn) => `${labels[turn.role]}\n${turn.text}`).join('\n\n');
}

function validateTranscriptPageTurns(turns, startOrdinal) {
  const providerMessageIds = new Set();
  for (let index = 0; index < turns.length; index += 1) {
    let turn;
    try {
      turn = parseTranscriptTurn(turns[index], startOrdinal + index);
    } catch {
      throw transcriptMcpError('transcript_mcp_response_invalid');
    }
    if (turn.identity.kind === 'provider') {
      if (providerMessageIds.has(turn.identity.providerMessageId)) {
        throw transcriptMcpError('transcript_mcp_response_invalid');
      }
      providerMessageIds.add(turn.identity.providerMessageId);
    }
  }
}

function parseTranscriptPageResponse(value, request) {
  const page = parseTranscriptResponse(transcriptPageSchema, value);
  validateTranscriptPageTurns(page.structuredTurns, page.startOrdinal);
  const identity = parseConversationIdentity(request.identity);
  const identityKey = formatConversationIdentity(identity);
  const hasLiveSource = page.liveSourceId !== null || page.sourceKey !== null || page.conversationUrl !== null;
  if (
    !sameConversationIdentity(page.identity, identity) ||
    !isCanonicalTranscriptDateTime(page.capturedAt) ||
    page.endOrdinal !== page.startOrdinal + page.structuredTurns.length ||
    page.endOrdinal > page.totalTurns ||
    page.structuredTurns.length > (request.limit ?? 20) ||
    page.citations.length !== page.structuredTurns.length ||
    page.text !== renderTranscriptPageTurns(page.structuredTurns) ||
    (request.snapshot !== undefined && !sameTranscriptSnapshotRef(page.snapshot, request.snapshot)) ||
    (request.cursor !== undefined && request.cursor.snapshotHash !== page.snapshot.hash) ||
    (request.cursor === undefined && page.startOrdinal !== 0) ||
    (request.cursor !== undefined && page.startOrdinal === 0) ||
    (request.includePaths === true) !== (page.paths !== undefined) ||
    (hasLiveSource && (page.liveSourceId === null || page.sourceKey === null || page.conversationUrl === null)) ||
    (!hasLiveSource && (page.liveSourceId !== null || page.sourceKey !== null || page.conversationUrl !== null))
  ) {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  for (let index = 0; index < page.structuredTurns.length; index += 1) {
    const turn = page.structuredTurns[index];
    const citation = page.citations[index];
    if (
      turn.ordinal !== page.startOrdinal + index ||
      (turn.identity.kind === 'snapshot-local' && turn.identity.ordinal !== turn.ordinal) ||
      turn.turnId !== expectedTranscriptTurnId(turn) ||
      citation.identity !== identityKey ||
      citation.snapshotHash !== page.snapshot.hash ||
      citation.turnId !== turn.turnId
    ) {
      throw transcriptMcpError('transcript_mcp_response_invalid');
    }
  }
  if (
    page.endOrdinal < page.totalTurns
      ? !page.nextCursor ||
        page.nextCursor.snapshotHash !== page.snapshot.hash ||
        page.nextCursor.afterTurnId !== page.structuredTurns.at(-1).turnId
      : page.nextCursor !== null
  ) {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  if (hasLiveSource) {
    try {
      const observed = locationFromConversationUrl(page.conversationUrl);
      assertIdentityMatchesLocation(identity, observed);
    } catch {
      throw transcriptMcpError('transcript_mcp_response_invalid');
    }
  }
  return page;
}

function parseCatalogImportResponse(value) {
  const shaped = parseTranscriptResponse(catalogImportOutcomeSchema, value);
  try {
    return parseExportImportOutcome(shaped);
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
}

function parseExportGrantResponse(value, expectedProfileScopeId) {
  const shaped = parseTranscriptResponse(exportGrantOutcomeSchema, value);
  if (shaped.status === 'cancelled') return shaped;
  try {
    parseExportGrantId(shaped.grant.grantId);
    const profileScopeId = parseProfileScopeId(shaped.grant.profileScopeId);
    parseIsoDateTime(shaped.grant.expiresAt, 'grant.expiresAt');
    if (profileScopeId !== expectedProfileScopeId) throw new Error('grant_scope_mismatch');
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  return shaped;
}

function parseCatalogImportSummaryPageResponse(value) {
  const shaped = parseTranscriptResponse(catalogImportSummaryPageSchema, value);
  try {
    for (const catalogImport of shaped.items) {
      parseProfileScopeId(catalogImport.profileScopeId);
      parseImportCursor(catalogImport.cursor);
      parseImportCounts(catalogImport.counts);
      parseIsoDateTime(catalogImport.createdAt, 'createdAt');
      parseIsoDateTime(catalogImport.updatedAt, 'updatedAt');
      if (catalogImport.suspension) {
        parseIsoDateTime(catalogImport.suspension.observedAt, 'suspension.observedAt');
        if (catalogImport.status !== 'partial') throw new Error('invalid_suspension_status');
      }
      if (catalogImport.readOnlyReason !== null && catalogImport.status === 'open') {
        throw new Error('invalid_read_only_status');
      }
    }
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  return shaped;
}

function parseCatalogReassignmentResponse(value, { importId, newProfileScopeId }) {
  const shaped = parseTranscriptResponse(catalogReassignmentSchema, value);
  try {
    parseImportCursor(shaped.cursor);
    if (shaped.importId !== importId || shaped.profileScopeId !== newProfileScopeId) {
      throw new Error('reassignment_mismatch');
    }
    if (
      (shaped.changed && shaped.previousProfileScopeId === shaped.profileScopeId) ||
      (!shaped.changed && shaped.previousProfileScopeId !== shaped.profileScopeId)
    ) {
      throw new Error('reassignment_state_mismatch');
    }
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  return shaped;
}

function catalogImportToolResult(outcome) {
  const counts = outcome.status === 'rejected'
    ? ''
    : ` records=${outcome.counts.recordsSeen} snapshots=${outcome.counts.snapshots} problems=${outcome.counts.problems}`;
  const detail = outcome.status === 'rejected' ? ` reason=${outcome.reason}` : ` importId=${outcome.importId}${counts}`;
  return {
    content: [{ type: 'text', text: `status=${outcome.status}${detail}` }],
    structuredContent: outcome,
    isError: outcome.status === 'rejected'
  };
}

function parseCatalogPageResponse(value) {
  const shaped = parseTranscriptResponse(catalogPageSchema, value);
  try {
    return parseCatalogPage(shaped);
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
}

function parseCatalogVerificationResponse(value, expectedIdentity) {
  const shaped = parseTranscriptResponse(catalogVerificationSchema, value);
  let outcome;
  try {
    outcome = parseRouteVerificationOutcome(shaped);
  } catch {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  if (outcome.status !== 'failed' && !sameConversationIdentity(outcome.identity, expectedIdentity)) {
    throw transcriptMcpError('transcript_mcp_response_invalid');
  }
  return outcome;
}

function dotBatchResult(value) {
  const batch = parseDotMessageBatch(value);
  const content = batch.messages.map((message) => ({ type: 'text', text: `messageId=${message.id} sender=dot\n${message.text === null ? '[non-text message]' : message.text}` }));
  if (!content.length) content.push({ type: 'text', text: batch.timedOut ? 'No new Dot messages observed before the wait deadline.' : 'No new Dot messages observed.' });
  return { content, structuredContent: batch };
}

for (const [operation, description] of [
  ['talk', 'Send text to the authenticated account’s personal Dot. Returns native message delivery and a pre-send cursor. Read or wait with that cursor to receive incoming messages; delivery does not mean background work finished. An optional dotUrl must resolve to the same personal Dot.'],
  ['read', 'Read a bounded batch of personal Dot messages. Pass after to continue, or omit it for recent posts. Returns an independent cursor without consuming another reader’s messages. Incoming posts may be proactive or belong to other agents. Increase maxChars if one complete message cannot fit.'],
  ['wait', 'Wait for incoming personal Dot messages after a cursor. Returns the available batch immediately without matching a prompt or waiting for a task result. timeoutMs belongs to this caller; omit it or use 0 to wait indefinitely. Cancellation ends local observation only.']
]) {
  registerTool(`agentify_dot_${operation}`, {
    description,
    inputSchema: DOT_OPERATION_SCHEMAS[operation],
    // talk sends, and wait sets a limit itself.
    limitMs: operation === 'read' ? undefined : null
  }, async (options, caller) => {
    const body = parseDotOperationRequest(options, operation);
    const app = await caller.connect();
    try {
      if (operation === 'wait') return dotBatchResult(await waitForDotMessages({ request: app.request, body: { ...body, source: 'mcp' }, signal: caller.signal }));
      const data = await app.request({ method: 'POST', path: `/dot/${operation}`, body: { ...body, source: 'mcp' } });
      if (operation === 'read') return dotBatchResult(data);
      const delivery = parseDotDelivery(data);
      return { content: [{ type: 'text', text: `Dot message delivered. runId=${delivery.runId} messageId=${delivery.dotSubmission.userMessageId}. Read or wait using the returned dotCursor for incoming messages.` }], structuredContent: delivery };
    } catch (error) {
      const directBindingMismatch = error?.code === 'dot_binding_mismatch';
      const code = directBindingMismatch ? error.code : error?.data?.body?.error;
      const data = directBindingMismatch ? error.data : error?.data?.body?.data;
      const mismatchedFields = code === 'dot_binding_mismatch' && Array.isArray(data?.mismatchedFields)
        ? data.mismatchedFields.filter((field) => ['conversationId', 'roomId', 'peerAeonId', 'accountKey', 'dotUrl'].includes(field))
        : [];
      const bindingFailure = mismatchedFields.length ? ` Binding mismatch: ${mismatchedFields.join(', ')}.` : '';
      const reason = code === 'dot_binding_unconfirmed' && DOT_PAGE_FAILURE_REASONS.includes(data?.reason) ? data.reason : null;
      const readinessFailure = reason ? ` Readiness check: ${reason}.` : '';
      if (code === 'dot_message_too_large' && typeof data?.messageId === 'string' && Number.isSafeInteger(data?.requiredChars) && data.requiredChars > 0) {
        return { content: [{ type: 'text', text: `Dot message ${data.messageId} requires maxChars>=${data.requiredChars}. Increase the budget and reuse the same reading position.` }], structuredContent: { error: code, messageId: data.messageId, requiredChars: data.requiredChars, cursor: body.after || null }, isError: true };
      }
      if (operation !== 'talk' || !data?.runId) {
        if (reason) return { content: [{ type: 'text', text: `Dot operation refused.${readinessFailure}` }], structuredContent: { error: code, reason }, isError: true };
        if (bindingFailure) return { content: [{ type: 'text', text: `Dot operation refused.${bindingFailure}` }], structuredContent: { error: code, mismatchedFields }, isError: true };
        throw error;
      }
      const dot = parseDotRunFields(data);
      const status = dot.dotSubmission.state === 'submitted' ? (code === 'run_status_unconfirmed' ? 'Dot message delivered; final run status unconfirmed.' : `Dot message delivered; operation failed (${code}).`) : dot.dotSubmission.state === 'unknown' ? 'Dot message delivery unconfirmed.' : 'Dot message not submitted.';
      const { appRevisionNotice } = error?.data?.body || {};
      return { content: [{ type: 'text', text: `${status}${bindingFailure}${readinessFailure} runId=${data.runId} state=${dot.dotSubmission.state}. Keep the recorded checkpoint; never resend automatically.${appRevisionNotice ? `\n${appRevisionNotice}` : ''}` }], structuredContent: { runId: data.runId, ...dot, error: code, ...(bindingFailure ? { mismatchedFields } : {}), ...(reason ? { reason } : {}), ...(appRevisionNotice ? { appRevisionNotice } : {}) }, isError: true };
    }
  });
}

registerTool(
  'agentify_query',
  {
    limitMs: null,
    description:
      'Send a new prompt. Returns text and structured metadata with a JSON-transcript path when ready. For long work use fireAndForget then agentify_wait_run. See agentify_provider_options for live model controls.',
    inputSchema: z.object({
      model: z.string().optional().describe(`Site to ask when no tabId is given: ${QUERYABLE_SITE_IDS}. Use modelIntent for the picker.`),
      tabId: z.string().optional(),
      key: z.string().optional().describe('Stable tab key. Created if absent.'),
      chatUrl: z.string().optional().describe('Continue a ChatGPT, Gemini or Kimi chat. ChatGPT also accepts share links. Overrides defaults. Omit projectUrl.'),
      liveSourceId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN).optional().describe('Verify a tracked source. Also pass sourceKey as key and conversationUrl as chatUrl.'),
      projectUrl: z.string().optional().describe('ChatGPT project URL.'),
      modeIntent: z.string().optional().describe('ChatGPT modes include extended-pro, thinking, instant, none. Gemini has fast, thinking, pro, deeper, code. Kimi has instant, k2.8-preview, k3, k3.1-pro.'),
      modelIntent: z.string().optional().describe('Exact UI model label. Refused if unconfirmed.'),
      effort: z.union([z.string(), z.number().int().min(0).max(20)]).optional().describe('Effort label or zero-based slider index. Must fit model.'),
      surface: z.enum(['chat', 'work']).optional().describe('ChatGPT only.'),
      fast: z.boolean().optional().describe('ChatGPT Fast. True requires support. False without a control is unverified.'),
      bundleName: z.string().optional().describe('Saved context bundle.'),
      prompt: queryPrompt,
      promptPrefix: z.string().optional().describe('Before context and prompt.'),
      attachments: z.array(z.string()).optional().describe('Local files to upload.'),
      contextPaths: z.array(z.string()).optional().describe('Files to pack, not folders. May include binary uploads.'),
      maxContextChars: z.number().optional().describe(`Inline budget, cap ${CONTEXT_LIMIT_CAPS.maxContextChars}.`),
      maxContextFiles: z.number().optional().describe(`Files and excerpts packed, cap ${CONTEXT_LIMIT_CAPS.maxContextFiles}.`),
      maxContextFileChars: z.number().optional().describe(`Per file, cap ${CONTEXT_LIMIT_CAPS.maxContextFileChars}. Raises default chunk count to fit.`),
      maxContextChunkChars: z.number().optional().describe(`Cap ${CONTEXT_LIMIT_CAPS.maxContextChunkChars}.`),
      maxContextChunksPerFile: z.number().optional().describe(`Cap ${CONTEXT_LIMIT_CAPS.maxContextChunksPerFile}.`),
      maxContextInlineFiles: z.number().optional().describe(`Cap ${CONTEXT_LIMIT_CAPS.maxContextInlineFiles}.`),
      maxContextAttachments: z.number().optional().describe(`Auto-uploads, cap ${CONTEXT_LIMIT_CAPS.maxContextAttachments}.`),
      timeoutMs: z.number().optional().describe('Soft deadline. Work can continue.'),
      fireAndForget: z.boolean().optional().describe('Return runId immediately.')
    }).strict()
  },
  async ({
    model,
    tabId,
    key,
    chatUrl,
    liveSourceId,
    projectUrl,
    modeIntent,
    modelIntent,
    effort,
    surface,
    fast,
    bundleName,
    prompt: input,
    promptPrefix,
    attachments,
    contextPaths,
    maxContextChars,
    maxContextFiles,
    maxContextFileChars,
    maxContextChunkChars,
    maxContextChunksPerFile,
    maxContextInlineFiles,
    maxContextAttachments,
    timeoutMs,
    fireAndForget
  }, caller) => {
    const { text: prompt, replyToRunId, contextSelections } = typeof input === 'string' ? { text: input } : input;
    const resolveLocalPaths = localPathResolver(caller);
    const resolvedAttachments = resolveLocalPaths(attachments || []);
    const resolvedContextPaths = resolveLocalPaths(contextPaths || []);
    if (replyToRunId !== undefined && (replyToRunId !== replyToRunId.trim() ||
      [key, model, tabId, chatUrl, projectUrl, liveSourceId].some(value => value !== undefined))) throw new Error('selector_conflict');
    const runId = crypto.randomUUID();
    let effectiveKey = key || (fireAndForget && !chatUrl && !replyToRunId ? `async-${runId}` : undefined);
    if (liveSourceId !== undefined) {
      try {
        effectiveKey = parseTranscriptSourceKey(key);
      } catch {
        throw transcriptMcpError('conversation-not-live-bound');
      }
    }
    const app = await caller.connect();
    caller.run(runId);
    const data = await requestPrompt(app, {
      method: 'POST',
      path: '/query',
      body: {
        source: 'mcp',
        runId,
        model,
        tabId,
        key: effectiveKey,
        chatUrl,
        replyToRunId,
        liveSourceId,
        projectUrl,
        modeIntent,
        modelIntent,
        ...(effort !== undefined ? { effort } : {}),
        ...(surface !== undefined ? { surface } : {}),
        ...(fast !== undefined ? { fast } : {}),
        bundleName,
        prompt,
        promptPrefix,
        attachments: resolvedAttachments,
        contextPaths: resolvedContextPaths,
        contextSelections: resolveSelections(caller, contextSelections),
        maxContextChars: maxContextChars || undefined,
        maxContextFiles: maxContextFiles || undefined,
        maxContextFileChars: maxContextFileChars || undefined,
        maxContextChunkChars: maxContextChunkChars || undefined,
        maxContextChunksPerFile: maxContextChunksPerFile || undefined,
        maxContextInlineFiles: maxContextInlineFiles || undefined,
        maxContextAttachments: maxContextAttachments || undefined,
        timeoutMs: timeoutMs || 10 * 60_000,
        fireAndForget: fireAndForget || undefined
      }
    }).catch((error) => rethrowQueryTransport(error, { tool: 'agentify_query', runId }))
      .catch(rethrowRunError).catch(rethrowComposeError);
    if (data.async) {
      const structuredContent = asyncQueryStructuredContent(data);
      const content = [{ type: 'text', text: `Query submitted. runId=${structuredContent.runId || ''}. Next: call agentify_wait_run once with this runId. For a verified excerpt add answerOnly:true.` }];
      const notice = packedContextNotice(structuredContent.packedContextSummary);
      if (notice) content.push({ type: 'text', text: notice });
      return { content, structuredContent };
    }
    // The response text ships exactly once — in the content text block clients
    // ingest. structuredContent stays metadata-only so sync results do not
    // double the payload for clients that read both fields.
    const structuredContent = {
      runId: data.runId || null,
      meta: data.result?.meta || null,
      recovery: data.result?.recovery || null,
      packedContextSummary: data.packedContextSummary || data.packedContext?.summary || null,
      bundle: data.bundle || null
    };
    // The answer rides the first text block; the transcript pointer rides a
    // second compact block — structuredContent alone is not something every
    // client surfaces to the model, and the pointer is the durable way to
    // read this conversation selectively.
    const contentBlocks = [{ type: 'text', text: data.result?.text || '' }];
    if (data.transcript?.state || data.providerMessageId) {
      const pointerLines = [];
      if (data.transcript?.state === 'ready' && data.transcript.snapshotPath) {
        pointerLines.push(`transcript=${data.transcript.snapshotPath}`);
      } else if (data.transcript?.state) {
        pointerLines.push(`transcript_state=${data.transcript.state}`);
      }
      if (data.providerMessageId) pointerLines.push(`turn=${data.providerMessageId}`);
      if (pointerLines.length) contentBlocks.push({ type: 'text', text: pointerLines.join('\n') });
    }
    const contextNotice = packedContextNotice(structuredContent.packedContextSummary);
    if (contextNotice) contentBlocks.push({ type: 'text', text: contextNotice });
    const deliveryNotice = promptDeliveryNotice(data.result?.meta?.promptDelivery);
    if (deliveryNotice) contentBlocks.push({ type: 'text', text: deliveryNotice });
    const { degradedFrom } = data.result?.meta || {};
    const answeredBy = degradedFrom?.model?.afterAnswer;
    if (degradedFrom) contentBlocks.push({ type: 'text', text: `mode_downgraded${answeredBy ? ` answered_by=${answeredBy}` : ''}` });
    return {
      content: contentBlocks,
      structuredContent: {
        tabId: data.tabId || tabId || null,
        ...structuredContent,
        providerMessageId: data.providerMessageId || null,
        ...(data.transcript ? { transcript: data.transcript } : {})
      }
    };
  }
);

registerTool(
  'agentify_research',
  {
    limitMs: null,
    description:
      'Start ChatGPT Deep Research. Pass runId to agentify_wait_run for verified completion.',
    inputSchema: z.object({
      tabId: z.string().optional().describe('ChatGPT tab.'),
      key: z.string().optional().describe('Stable ChatGPT tab key.'),
      projectUrl: z.string().optional().describe('ChatGPT project URL.'),
      bundleName: z.string().optional().describe('Saved context bundle.'),
      prompt: researchPrompt,
      attachments: z.array(z.string()).optional().describe('Local files to upload.'),
      contextPaths: z.array(z.string()).optional().describe('Files to pack, not folders. May include binary uploads.'),
      timeoutMs: z.number().optional().describe('Soft deadline. Work can continue.')
    }).strict()
  },
  async ({ tabId, key, projectUrl, bundleName, prompt: input, attachments, contextPaths, timeoutMs }, caller) => {
    const { text: prompt, contextSelections } = typeof input === 'string' ? { text: input } : input;
    const resolveLocalPaths = localPathResolver(caller);
    const resolvedAttachments = resolveLocalPaths(attachments || []);
    const resolvedContextPaths = resolveLocalPaths(contextPaths || []);
    const app = await caller.connect();
    const data = await requestPrompt(app, {
      method: 'POST',
      path: '/research',
      body: {
        source: 'mcp',
        tabId,
        key,
        projectUrl,
        bundleName,
        prompt,
        attachments: resolvedAttachments,
        contextPaths: resolvedContextPaths,
        contextSelections: resolveSelections(caller, contextSelections),
        timeoutMs: timeoutMs || undefined
      }
    }).catch(rethrowComposeError);
    caller.run(data.runId);
    return {
      content: [{ type: 'text', text: `Research submitted. runId=${data.runId || ''}. Next: call agentify_wait_run once with this runId. For a verified excerpt add answerOnly:true.` }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_read_page',
  {
    description: 'Read text content from the active tab in the local Agentify Desktop window.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      maxChars: z.number().optional().describe('Maximum characters to return. Defaults to 20000; pass a larger value for longer pages. truncated=true means the page was cut at the cap (totalChars holds the full length); null means unknown.')
    }
  },
  async ({ model, tabId, key, maxChars }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/read-page',
      body: { model, tabId, key, maxChars: maxChars || 20_000 }
    });
    // Keep the plain text block for compatibility and forward the complete
    // HTTP read result — including resolved tab identity, servedUrl, and the
    // same bounded text — as structured content so callers can prove which
    // page supplied the text. A structured-only client otherwise sees a
    // totalChars length with no text anywhere, which reads as success.
    return {
      content: [{ type: 'text', text: data.text || '' }],
      structuredContent: {
        ok: data.ok,
        tabId: data.tabId,
        key: data.key,
        servedUrl: data.servedUrl,
        truncated: data.truncated ?? null,
        totalChars: data.totalChars ?? null,
        text: typeof data.text === 'string' ? data.text : ''
      }
    };
  }
);

const LIST_REFUSALS = Object.freeze({
  not_found: 'The running Agentify Desktop app is older than this tool and cannot list chats. Restart the app when no run is active, then call again.',
  tab_not_found: 'No tab is open under this key or tabId. Leave both out: the tool opens a tab of its own.',
  tab_busy: 'Another call is using this tab. Call again in a few seconds.'
});

const LIST_KEPT = Object.freeze({
  other_page: 'its tab shows another page',
  in_use: 'a person may be writing in its tab',
  question: 'its tab asks a person something'
});
const ageText = (seconds) => (seconds < 120 ? `${seconds} s` : seconds < 7200 ? `${Math.round(seconds / 60)} min` : `${Math.round(seconds / 3600)} h`);

function conversationListText({ accountIndex, conversations, loadedCount, matchCount, unreadablePositions, latestMayBeLeftOut, mayBeIncomplete, pageAgeSeconds, keptBecause }) {
  const pin = { true: '[pinned] ', false: '', null: '[pinned?] ' };
  return [
    `Gemini${accountIndex === null ? '' : `, account ${accountIndex}`}: ` + (matchCount === undefined
      ? `${conversations.length} of ${loadedCount} loaded chats.`
      : `${matchCount} of ${loadedCount} loaded titles match, ${conversations.length} shown. Only the loaded part of the sidebar was searched.`),
    `The page was loaded ${ageText(pageAgeSeconds)} ago. A chat started elsewhere since then is missing.${keptBecause ? ` It was not loaded again, because ${LIST_KEPT[keptBecause]}. Closing the tab "Gemini chat list" in the Agentify Control Center gives a new page.` : ''}`,
    mayBeIncomplete ? 'The sidebar loads in parts, so older chats can be missing.' : null,
    unreadablePositions.length ? `Left out, because the page names no link for them or hides them: position ${unreadablePositions.join(', ')}.` : null,
    latestMayBeLeftOut ? 'The latest chat can be missing from this list.' : null,
    conversations.some((chat) => chat.pinned === null) ? 'The page marks no chat as pinned, so [pinned?] is unknown.' : null,
    ...conversations.map((chat) => `${chat.position}. ${pin[chat.pinned]}${chat.title === null ? '(no title shown)' : JSON.stringify(chat.title)} ${chat.chatUrl}${chat.date ? ` ${chat.date}` : ''}`)
  ].filter(Boolean).join('\n');
}

registerTool(
  'agentify_list_conversations',
  {
    description: 'List the chats in Gemini\'s sidebar with title and chatUrl, in its order. The latest is the first that is not pinned. Read one with agentify_read_conversation({chatUrl}). Sends nothing and opens no chat.',
    inputSchema: {
      model: z.string().optional().describe('Only "gemini", the default.'),
      search: z.string().max(200).optional().describe('Text in the title, any case. Covers the loaded chats only.'),
      limit: z.number().int().positive().max(100).optional().describe('Default 20.'),
      key: z.string().optional().describe('Read this open tab as it is, for example for another account. Default: a tab of the tool\'s own.'),
      tabId: z.string().optional()
    }
  },
  async ({ model, search, limit, key, tabId }, caller) => {
    const app = await caller.connect();
    let data;
    try {
      data = await app.request({ method: 'POST', path: '/conversations/list', body: { source: 'mcp', model, search, limit, key, tabId } });
    } catch (error) {
      const body = error?.data?.body;
      const code = String(body?.error || '');
      if (Object.hasOwn(LIST_REFUSALS, code)) throw new Error(`${code}: ${LIST_REFUSALS[code]}`);
      if (!code.startsWith('conversations_')) throw error;
      const { structure } = body.data || {};
      return {
        isError: true,
        content: [{ type: 'text', text: body.message + (structure ? `\nstructure=${JSON.stringify(structure)}` : '') }],
        structuredContent: { error: code, ...body.data }
      };
    }
    assertNoForbiddenSecrets(data, { field: 'mcp.conversationList' });
    return { content: [{ type: 'text', text: conversationListText(data) }], structuredContent: data };
  }
);

registerTool(
  'agentify_provider_options',
  {
    limitMs: afterWait(30_000),
    description:
      'Read-only discovery of live provider UI picker options (models, Older models, effort/thinking levels, Chat vs Work workspace surfaces, Fast toggle, and tools) for ChatGPT, Gemini, or Kimi without modifying active selection or sending a prompt.',
    inputSchema: {
      model: z.string().optional().describe('Target provider/vendor hint ("chatgpt", "gemini", "kimi").'),
      tabId: z.string().optional().describe('Tab/session id to inspect.'),
      key: z.string().optional().describe('Stable tab key to inspect or open.'),
      chatUrl: z.string().optional().describe('Optional conversation URL whose provider tab should be inspected.'),
      createIfMissing: z.boolean().optional().describe('Create the tab if missing (default true).'),
      timeoutMs: z.number().int().positive().max(120_000).optional().describe('Discovery timeout in milliseconds (default 30000).')
    }
  },
  async ({ model, tabId, key, chatUrl, createIfMissing, timeoutMs }, caller) => {
    const app = await caller.connect();
    let data;
    try {
      data = await app.request({
        method: 'POST',
        path: '/provider-options',
        body: {
          source: 'mcp',
          ...(model !== undefined ? { model } : {}),
          ...(tabId !== undefined ? { tabId } : {}),
          ...(key !== undefined ? { key } : {}),
          ...(chatUrl !== undefined ? { chatUrl } : {}),
          ...(createIfMissing !== undefined ? { createIfMissing } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        }
      });
    } catch (error) {
      const body = error?.data?.body;
      const hint = hiddenWindowNote(body?.data);
      if (body?.error !== 'picker_confirmation_failed' || !hint) throw error;
      return {
        isError: true,
        content: [{ type: 'text', text: body.error + '.' + hint }],
        structuredContent: { error: body.error, pageVisibility: 'hidden' }
      };
    }
    assertNoForbiddenSecrets(data, { field: 'mcp.providerOptions' });
    const modelLabels = Array.isArray(data?.models) ? data.models.map((m) => m.label).filter(Boolean).join(', ') : '';
    const effortLabels = Array.isArray(data?.efforts) ? data.efforts.map((e) => e.label).filter(Boolean).join(', ') : '';
    const summary = [
      `provider=${data?.vendorId || model || 'unknown'} tabId=${data?.tabId || ''}`,
      data?.current ? `current=${JSON.stringify(data.current)}` : null,
      modelLabels ? `models=[${modelLabels}]` : null,
      effortLabels ? `efforts=[${effortLabels}]` : null,
      data?.accountLimited ? 'accountLimited=true' : null
    ].filter(Boolean).join('\n');
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: data
    };
  }
);

const transcriptQueryCursorSchema = z.discriminatedUnion('kind', [
  z.object({
    schemaVersion: z.literal(2),
    kind: z.literal('snapshot'),
    identityKey: z.string().min(1),
    snapshotHash: z.string().regex(TRANSCRIPT_SHA256),
    anchorTurnId: z.string().min(1),
    matchStart: z.number().int().nonnegative().optional(),
    direction: z.enum(['forward', 'backward']),
    order: z.enum(['chronological', 'reverse']),
    filterHash: z.string().min(1)
  }).strict(),
  z.object({
    schemaVersion: z.literal(2),
    kind: z.literal('live-window'),
    identityKey: z.string().min(1),
    captureGeneration: z.number().int().nonnegative(),
    windowId: z.string().min(1),
    anchorTurnId: z.string().min(1),
    direction: z.enum(['forward', 'backward']),
    order: z.enum(['chronological', 'reverse']),
    filterHash: z.string().min(1)
  }).strict()
]);

const savedCount = z.number().int().safe().nonnegative();
const flexibleWhitespaceOption = z.boolean().optional().describe('Search only. Treat whitespace runs as one space. Exclusive matchEnd in original UTF-16.');
const matchRange = { matchEnd: savedCount.optional(), matchTruncated: z.literal(true).optional() };

function matchPosition(hit) {
  let position = 'matchStart=' + hit.matchStart;
  if (hit.matchEnd !== undefined) position += ' matchEnd=' + hit.matchEnd;
  if (hit.matchTruncated) position += ' matchTruncated=true';
  return position;
}

function checkExcerpt(search, flexibleWhitespace, width, { firstOnly = false, includeEnd = flexibleWhitespace } = {}) {
  const pattern = transcriptSearchPattern(search, flexibleWhitespace);
  return ({ text, textStart, matchStart, matchEnd, matchTruncated }, size) => {
    if (!Number.isSafeInteger(size) || !Number.isSafeInteger(textStart) || !Number.isSafeInteger(matchStart) ||
      textStart < 0 || matchStart < textStart || !text.isWellFormed() || text.length > width || textStart + text.length > size) return false;
    const at = matchStart - textStart;
    pattern.lastIndex = firstOnly ? 0 : at;
    if (!includeEnd) {
      return matchEnd === undefined && matchTruncated === undefined && pattern.exec(text)?.index === at;
    }
    if (!Number.isSafeInteger(matchEnd) || matchEnd <= matchStart || matchEnd > size) return false;
    if (matchTruncated === undefined) {
      return pattern.exec(text)?.index === at && textStart + pattern.lastIndex === matchEnd;
    }
    // A long indent can push the last word outside the returned text.
    // Check the visible prefix and whether the missing suffix can fit.
    if (!flexibleWhitespace || matchTruncated !== true || at || matchEnd - matchStart <= width || text.length < width - 1) return false;
    const needle = search.replace(/\s+/gu, ' ');
    const seen = text.replace(/\s+/gu, ' ');
    if (seen.length > needle.length || transcriptSearchPattern(seen).exec(needle)?.index !== 0) return false;
    const suffix = needle.slice(seen.length);
    const remaining = matchEnd - matchStart - text.length;
    if (text.length < width && !(suffix.codePointAt(0) > 0xffff)) return false;
    const canExtend = suffix.includes(' ') || (text.length === width && seen.endsWith(' '));
    return remaining === suffix.length || (remaining > suffix.length && canExtend);
  };
}

const savedSearchPage = z.object({
  scope: z.literal('saved'), provider: z.enum(SUPPORTED_PROVIDER_IDS),
  flexibleWhitespace: z.literal(true).optional(),
  profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN),
  coverage: z.object({ checked: savedCount, missing: savedCount, unavailable: savedCount }).strict(),
  total: savedCount, truncatedByBytes: z.boolean(), nextCursor: z.string().regex(SAVED_SEARCH_CURSOR).nullable(),
  turns: z.array(z.object({
    conversation: transcriptIdentitySchema, snapshot: transcriptSnapshotRefSchema,
    turnId: z.string().refine(id => id.startsWith('provider:')
      ? TRANSCRIPT_PROVIDER_MESSAGE_ID_PATTERN.test(id.slice('provider:'.length))
      : /^snapshot-local:\d+:[a-f0-9]{64}$/.test(id)),
    role: z.enum(TRANSCRIPT_TURN_ROLES), text: z.string(), fullTextChars: savedCount.max(TRANSCRIPT_TURN_MAX_TEXT_CHARS),
    matchStart: savedCount, textStart: savedCount, ...matchRange
  }).strict())
}).strict();

async function querySavedChats(caller, request) {
  const { provider, profileScopeId, offset, query } = parseSavedSearch(request);
  const data = parseTranscriptResponse(savedSearchPage, await requestTranscriptJson(caller, {
    method: 'POST', path: '/transcripts/query', body: request
  }));
  const invalid = () => { throw transcriptMcpError('transcript_mcp_response_invalid'); };
  const { coverage, total, turns, nextCursor, truncatedByBytes } = data;
  const end = offset + turns.length;
  if (data.provider !== provider || data.profileScopeId !== profileScopeId ||
    data.flexibleWhitespace !== query.flexibleWhitespace ||
    Buffer.byteLength(JSON.stringify(data)) > query.maxResponseBytes ||
    end > total || (offset && !turns.length) || (total && !turns.length) ||
    (truncatedByBytes ? turns.length >= query.limit || end >= total : turns.length !== Math.min(query.limit, total - offset)) ||
    (end < total ? !nextCursor?.startsWith(end + '.') : nextCursor !== null)) invalid();

  const lines = [
    `scope=saved provider=${provider} profileScopeId=${profileScopeId} checked=${coverage.checked} missing=${coverage.missing} unavailable=${coverage.unavailable} total=${total} shown=${turns.length}`
  ];
  if (data.flexibleWhitespace) lines[0] += ' flexibleWhitespace=true';
  if (nextCursor) lines.push('nextCursor=' + nextCursor);
  const snapshots = new Map();
  const passages = new Set();
  const valid = checkExcerpt(query.search, query.flexibleWhitespace, query.previewChars);
  for (const t of turns) {
    const id = t.conversation.providerConversationId;
    const pin = JSON.stringify(t.snapshot);
    const key = JSON.stringify([id, t.turnId, t.matchStart]);
    if (t.conversation.provider !== provider || t.conversation.profileScopeId !== profileScopeId ||
      (snapshots.has(id) && snapshots.get(id) !== pin) || passages.has(key) ||
      (query.roles && !query.roles.includes(t.role)) || !valid(t, t.fullTextChars)) invalid();
    snapshots.set(id, pin);
    passages.add(key);
    lines.push(`chat=${id} [${t.turnId}] (${t.role} ${matchPosition(t)} ${t.textStart}..${t.textStart + t.text.length}/${t.fullTextChars}) ${JSON.stringify(t.text)}`);
  }
  if (snapshots.size > coverage.checked) invalid();
  assertNoForbiddenSecrets(data, { field: 'mcp.savedSearch' });
  return { content: [{ type: 'text', text: lines.join('\n') }], structuredContent: data };
}

function validSearchPage(data, request) {
  if (data.coverage !== 'complete' || typeof data.hasEarlier !== 'boolean' || typeof data.hasLater !== 'boolean') {
    return false;
  }
  const { turns, nextCursor, prevCursor, hasEarlier, hasLater } = data;
  const query = parseTranscriptQuery(request);
  const { search, roles, direction, order, limit, previewChars, flexibleWhitespace } = query;
  if (data.flexibleWhitespace !== flexibleWhitespace) return false;
  if (!turns.length) {
    return !request.cursor && !hasEarlier && !hasLater && !data.truncatedByBytes && nextCursor == null && prevCursor == null;
  }
  const backward = direction === 'backward';
  if (turns.length > limit || (backward ? hasEarlier : hasLater) !== (nextCursor != null)) return false;
  for (const cursor of [nextCursor, prevCursor]) {
    if (cursor == null) continue;
    if (!transcriptQueryCursorSchema.safeParse(cursor).success || cursor.kind !== 'snapshot' || cursor.order !== order) return false;
    if (cursor === nextCursor ? cursor.direction !== direction : cursor.direction === direction) return false;
    if (flexibleWhitespace && cursor.filterHash !== computeFilterHash({ ...query, direction: cursor.direction })) return false;
    const fromEnd = (cursor.direction === 'forward') === (order === 'chronological');
    const edge = turns.at(fromEnd ? -1 : 0);
    if (cursor.anchorTurnId !== edge?.turnId || cursor.matchStart !== edge?.matchStart) return false;
  }
  const valid = checkExcerpt(search, flexibleWhitespace, previewChars);
  return turns.every(t => {
    if (!t?.turnId || !t.role || (roles && !roles.includes(t.role)) || typeof t.text !== 'string') return false;
    const size = t.fullTextChars ?? t.text.length;
    return size <= TRANSCRIPT_TURN_MAX_TEXT_CHARS && valid(t, size);
  });
}

registerTool(
  'agentify_query_transcript',
  {
    limitMs: CONVERSATION_LIMIT_MS,
    description:
      'Read by chatUrl or identity. Use scope="saved" to search one account offline. Check missing and unavailable.',
    inputSchema: z.object({
      scope: z.literal('saved').optional().describe('Omit chat, tab, capture, tail, order, direction and includeFiles options.'),
      provider: z.enum(SUPPORTED_PROVIDER_IDS).optional().describe('Saved only. Default chatgpt.'),
      identity: transcriptIdentitySchema.optional(),
      chatUrl: z.string().url().optional(),
      profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN).optional().describe('Default profile-main. Saved Gemini needs :acct-N, Kimi :kimi-ai or :kimi-com.'),
      key: z.string().optional().describe('Live tab key.'),
      tabId: z.string().optional(),
      snapshot: transcriptSnapshotRefSchema.optional().describe('Pin an offline read.'),
      turnId: z.union([z.string().min(1), z.number().int().nonnegative()]).optional().describe('Turn ID, provider message ID or complete-history ordinal.'),
      textStart: z.number().int().nonnegative().optional().describe('UTF-16 offset for one turnId without includeReply. Continue at (textStart ?? 0) + text.length only while below fullTextChars.'),
      includeReply: z.boolean().optional().describe('Replies to turnId.'),
      anchorTurnId: z.union([z.string().min(1), z.number().int().nonnegative()]).optional().describe('For nearby turns.'),
      relation: z.enum(['before', 'after', 'around']).optional().describe('Default around uses beforeCount and afterCount (2 each).'),
      beforeCount: z.number().int().min(0).max(100).optional(),
      afterCount: z.number().int().min(0).max(100).optional(),
      includeAnchor: z.boolean().optional().describe('Include the anchor with before or after.'),
      direction: z.enum(['forward', 'backward']).optional(),
      tail: z.number().int().min(1).max(100).optional().describe('Last N turns or matching passages.'),
      order: z.enum(['chronological', 'reverse']).optional(),
      roles: z.array(z.enum(['user', 'assistant', 'system', 'tool'])).min(1).optional().describe('Requires complete history.'),
      search: z.string().min(1).max(TRANSCRIPT_SEARCH_PREVIEW_CHARS).optional().describe(`Case-insensitive literal in complete history. Omit turnId and anchorTurnId. Returns passages with turnId (default ${TRANSCRIPT_SEARCH_PREVIEW_CHARS} chars).`),
      flexibleWhitespace: flexibleWhitespaceOption,
      cursor: z.union([transcriptQueryCursorSchema, z.string().regex(SAVED_SEARCH_CURSOR)]).optional().describe('Repeat search options with nextCursor. Omit tail.'),
      limit: z.number().int().min(1).max(100).optional().describe('Default 20 unless using tail.'),
      previewChars: z.number().int().min(16).max(50_000).optional().describe('Must fit the search after whitespace folding. Longer source matches set matchTruncated.'),
      includeFiles: z.boolean().optional().describe('Return file keys. Off for search, on otherwise.'),
      maxResponseBytes: z.number().int().min(512).max(2 * 1024 * 1024).optional().describe('Default 200000. Increase for oversized passages.'),
      show: z.boolean().optional().describe('Foreground during live capture.'),
      refresh: z.enum(['auto', 'tail', 'full', 'never']).optional().describe('Auto prefers fresh data, tail and full capture live, never stays offline.')
    }).strict()
  },
  async (request, caller) => {
    if (request.scope === 'saved') return await querySavedChats(caller, request);
    if (request.provider !== undefined || typeof request.cursor === 'string' || (request.flexibleWhitespace && !request.search)) {
      throw transcriptMcpError('transcript_query_invalid');
    }
    let data;
    try {
      data = await requestTranscriptJson(caller, { method: 'POST', path: '/transcripts/query', body: request });
    } catch (error) {
      if (error.code !== 'transcript_capture_incomplete' || request.show) throw error;
      const provider = request.identity?.provider ?? detectProviderFromUrl(request.chatUrl);
      if (provider !== 'gemini') throw error;
      const next = 'If Gemini is minimized, retry with refresh="full" and show=true to bring the chat to the front. Use refresh="never" for saved history only.';
      return {
        isError: true,
        content: [{ type: 'text', text: `${error.code}. ${next}` }],
        structuredContent: { error: error.code, next }
      };
    }
    assertNoForbiddenSecrets(data, { field: 'mcp.queryTranscript' });
    const turns = data?.turns;
    if (!Array.isArray(turns) || (request.search && !validSearchPage(data, request))) {
      throw transcriptMcpError('transcript_mcp_response_invalid');
    }
    const count = request.search ? 'passages' : 'turns';
    const header = `coverage=${data?.coverage || 'unknown'} ${count}=${turns.length} hasEarlier=${!!data?.hasEarlier} hasLater=${!!data?.hasLater}${data?.truncatedByBytes ? ' truncatedByBytes=true' : ''}`;
    const lines = [header];
    if (data.flexibleWhitespace) lines[0] += ' flexibleWhitespace=true';
    if (request.search && data.nextCursor) lines.push(`nextCursor=${JSON.stringify(data.nextCursor)}`);
    const rendered = turns.map((turn) => {
      const filesCount = (turn.attachmentCount ?? turn.attachments?.length ?? 0) + (turn.artifactCount ?? turn.artifacts?.length ?? 0);
      const fileTag = filesCount > 0 ? ` [files:${filesCount}]` : '';
      const position = request.search ? ' ' + matchPosition(turn) : '';
      const start = turn.textStart ?? 0;
      const clip = turn.textTruncated ? ` truncated ${start}..${start + turn.text.length}/${turn.fullTextChars}` : '';
      return `[${turn.turnId}] (${turn.role}${fileTag}${position}${clip}) ${turn.text || ''}`;
    });
    return {
      content: [{ type: 'text', text: [...lines, ...rendered].join('\n') }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_read_conversation',
  {
    limitMs: CONVERSATION_LIMIT_MS,
    description:
      'Read a complete ChatGPT, Gemini, or Kimi conversation into Agentify private storage and return its local transcriptPath, integrity metadata, and a bounded inline preview. Pass chatUrl to read a specific conversation; Agentify navigates there read-only and never sends a prompt, so reading cannot add a turn. Without chatUrl the active tab is read. servedUrl is the page the tab served after the capture. When chatUrl names a conversation (not a ChatGPT shared link), the read fails with read_location_mismatch and saves nothing unless the tab is confirmed to have ended on that conversation. complete describes browser capture completeness; previewTruncated describes only the inline preview. On ChatGPT, artifactInventory has its own complete/partial status because file-card coverage is independent from transcript text coverage. An incomplete read (complete=false) is returned as an error with no inline preview: its capture, which can lack turns, is saved at transcriptPath when it holds any text.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection ("chatgpt", "gemini", or "kimi").'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      chatUrl: z.string().optional().describe('ChatGPT, Gemini, or Kimi conversation URL (or ChatGPT shared-chat /share/... URL) to read. Navigates the tab before capturing, without sending anything to the conversation.'),
      maxChars: z.number().optional().describe('Maximum inline preview characters to return for a complete read. Defaults to 20000; an incomplete read returns no preview. The rendered capture remains available at transcriptPath.')
    }
  },
  async ({ model, tabId, key, chatUrl, maxChars }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/read-conversation',
      body: { model, tabId, key, chatUrl, maxChars: maxChars || 20_000 }
    });
    const { text: _text, preview: _preview, ...metadata } = data || {};
    const next = CONVERSATION_READ_ADVICE.get(metadata.structuredCaptureReason);
    return {
      content: [{ type: 'text', text: conversationReadText(data) }],
      structuredContent: next ? { ...metadata, next } : metadata,
      isError: data.complete === false
    };
  }
);

registerTool(
  'agentify_download_conversation_artifacts',
  {
    limitMs: null,
    description:
      'Download selected conversation files/images from ChatGPT (user attachments and assistant files/images) or Gemini (generated assistant images only; Gemini user attachments and all Kimi conversations are unsupported). Pass fileKey/artifactKey values (ca2_ or legacy ChatGPT ca1_) returned by agentify_query_transcript or agentify_read_conversation. Agentify revalidates conversation identity and assetFingerprint against the live page, downloads through the authenticated browser session without opening a native Save dialog, updates the local artifact index without mutating immutable snapshot hashes, and returns one outcome per requested key.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection ("chatgpt" or "gemini").'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      chatUrl: z.string().optional().describe('Canonical conversation URL containing the inventoried files.'),
      profileScopeId: z.string().optional().describe('Optional profile scope id (for example "profile-work:acct-0") for non-default profile downloads.'),
      artifactKeys: z.array(z.string()).describe('Stable fileKey/artifactKey values (ca2_ or ca1_) returned by agentify_query_transcript or agentify_read_conversation.'),
      maxFiles: z.number().optional().describe('Maximum selected files to process. Default 6, maximum 50.'),
      maxBytesPerFile: z.number().optional().describe('Maximum bytes allowed for each file. Default 100 MiB, maximum 1 GiB.'),
      timeoutMs: z.number().optional().describe('Per-file download timeout in milliseconds. Default 20000, maximum 120000.')
    }
  },
  async ({ model, tabId, key, chatUrl, profileScopeId, artifactKeys, maxFiles, maxBytesPerFile, timeoutMs }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/conversation-artifacts/download',
      body: {
        model,
        tabId,
        key,
        chatUrl,
        ...(profileScopeId ? { profileScopeId } : {}),
        artifactKeys,
        maxFiles: maxFiles || 6,
        maxBytesPerFile: maxBytesPerFile || 100 * 1024 * 1024,
        timeoutMs: timeoutMs || 20_000
      }
    });
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          requestedCount: data.requestedCount || 0,
          savedCount: data.savedCount || 0,
          outcomes: data.outcomes || []
        }, null, 2)
      }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_import_selected_chatgpt_export',
  {
    limitMs: null,
    // A client's own time limit can end while the person is still in the file
    // picker. The file they pick is imported all the same.
    finishAfterCancel: true,
    description: 'Open Agentify Desktop\'s native ZIP picker for human selection, then import the selected ChatGPT export without returning its path or one-use grant to the agent.',
    inputSchema: z.object({
      profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN)
        .describe('Stable local ChatGPT profile scope confirmed for this import.')
    }).strict()
  },
  async ({ profileScopeId }, caller) => {
    const grantOutcome = parseExportGrantResponse(await requestTranscriptJson(caller, {
      method: 'POST',
      path: '/catalog/export-grant',
      body: { profileScopeId }
    }), profileScopeId);
    if (grantOutcome.status === 'cancelled') {
      return {
        content: [{ type: 'text', text: 'status=cancelled' }],
        structuredContent: grantOutcome
      };
    }
    const outcome = parseCatalogImportResponse(await requestTranscriptJson(caller, {
      method: 'POST',
      path: '/catalog/import',
      body: { grantId: grantOutcome.grant.grantId, profileScopeId }
    }));
    return catalogImportToolResult(outcome);
  }
);

registerTool(
  'agentify_import_chatgpt_export',
  {
    limitMs: null,
    description: 'Consume an existing one-use ChatGPT export grant. For the normal agent workflow, use agentify_import_selected_chatgpt_export so the human can choose the ZIP in the native picker.',
    inputSchema: z.object({
      grantId: z.string().regex(EXPORT_GRANT_ID_PATTERN)
        .describe('One-use grant id returned by the Agentify Desktop file picker.'),
      profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN)
        .describe('The same local ChatGPT profile scope confirmed in the picker.')
    }).strict()
  },
  async ({ grantId, profileScopeId }, caller) => {
    const outcome = parseCatalogImportResponse(await requestTranscriptJson(caller, {
      method: 'POST',
      path: '/catalog/import',
      body: { grantId, profileScopeId }
    }));
    return catalogImportToolResult(outcome);
  }
);

registerTool(
  'agentify_list_chatgpt_imports',
  {
    description: 'List the latest bounded ChatGPT import and recovery summaries without archive paths, raw records, transcript text, or account hints.',
    inputSchema: z.object({}).strict()
  },
  async (_args, caller) => {
    const page = parseCatalogImportSummaryPageResponse(await requestTranscriptJson(caller, {
      method: 'GET',
      path: '/catalog/imports'
    }));
    const partial = page.items.filter(({ status }) => status === 'partial').length;
    const suspended = page.items.filter(({ suspension }) => suspension !== null).length;
    return {
      content: [{ type: 'text', text: `count=${page.items.length} partial=${partial} suspended=${suspended}${page.truncated ? ' truncated=true' : ''}` }],
      structuredContent: page
    };
  }
);

registerTool(
  'agentify_reassign_chatgpt_import',
  {
    description: 'Reassign one ChatGPT import to a different local profile scope. Confirmation clears imported snapshots and requires selecting the same ZIP again.',
    inputSchema: z.object({
      importId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN).describe('Catalog import id.'),
      newProfileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN).describe('Confirmed replacement local profile scope.'),
      confirm: z.literal(true).describe('Must be true to confirm scope reassignment and snapshot clearing.')
    }).strict()
  },
  async ({ importId, newProfileScopeId, confirm }, caller) => {
    const outcome = parseCatalogReassignmentResponse(await requestTranscriptJson(caller, {
      method: 'POST',
      path: '/catalog/reassign',
      body: { importId, newProfileScopeId, confirm }
    }), { importId, newProfileScopeId });
    return {
      content: [{ type: 'text', text: `importId=${outcome.importId} status=${outcome.changed ? 'reassigned' : 'unchanged'}` }],
      structuredContent: outcome
    };
  }
);

registerTool(
  'agentify_verify_catalog_conversation',
  {
    description: 'Verify one imported ChatGPT conversation by direct exact navigation. A failed observation never means deletion.',
    inputSchema: z.object({
      identity: transcriptIdentitySchema,
      key: transcriptSourceKeySchema.describe('Agentify tab key used for the direct verification navigation.')
    }).strict()
  },
  async ({ identity, key }, caller) => {
    const expectedIdentity = parseConversationIdentity(identity);
    const outcome = parseCatalogVerificationResponse(await requestTranscriptJson(caller, {
      method: 'POST',
      path: '/catalog/verify',
      body: { identity: expectedIdentity, key }
    }), expectedIdentity);
    const detail = outcome.status === 'unavailable'
      ? ` reason=${outcome.observation.reason}`
      : outcome.status === 'failed' ? ` reason=${outcome.reason}` : '';
    return {
      content: [{ type: 'text', text: `status=${outcome.status}${detail}` }],
      structuredContent: outcome,
      isError: outcome.status === 'failed'
    };
  }
);

registerTool(
  'agentify_list_chatgpt_catalog',
  {
    description: 'List bounded ChatGPT catalog metadata. Imported routes remain non-navigable until exact verification.',
    inputSchema: z.object({
      profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN).optional(),
      cursor: z.string().regex(CATALOG_LIST_CURSOR_PATTERN).optional(),
      limit: z.number().int().min(1).max(100).optional()
    }).strict()
  },
  async ({ profileScopeId, cursor, limit }, caller) => {
    const query = new URLSearchParams();
    if (profileScopeId !== undefined) query.set('profileScopeId', profileScopeId);
    if (cursor !== undefined) query.set('cursor', cursor);
    if (limit !== undefined) query.set('limit', String(limit));
    const page = parseCatalogPageResponse(await requestTranscriptJson(caller, {
      method: 'GET',
      path: `/catalog/list${query.size ? `?${query}` : ''}`
    }));
    return {
      content: [{ type: 'text', text: `count=${page.items.length}${page.nextCursor ? ' nextCursor=available' : ''}` }],
      structuredContent: page
    };
  }
);

registerTool(
  'agentify_track_transcript',
  {
    description: 'Track the exact owned ChatGPT, Gemini, or Kimi conversation already open on an existing keyed tab.',
    inputSchema: z.object({
      label: transcriptSourceLabelSchema.describe('Local display label. It is never returned through MCP.'),
      tags: transcriptSourceTagsSchema.describe('Local tags. They are never returned through MCP.'),
      key: transcriptSourceKeySchema.describe('Existing Agentify tab key for the open owned conversation.'),
      profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN).describe('Stable local provider profile scope id.')
    }).strict()
  },
  async ({ label, tags, key, profileScopeId }, caller) => {
    const source = parseTranscriptSourceResponse(
      await requestTranscriptJson(caller, {
        method: 'POST',
        path: '/transcripts/track',
        body: { label, tags, key, profileScopeId }
      })
    );
    if (source.state !== 'tracked') throw transcriptMcpError('transcript_mcp_response_invalid');
    const structuredContent = safeTranscriptSource(source);
    return {
      content: [{ type: 'text', text: `sourceId=${source.id} status=${source.state}` }],
      structuredContent
    };
  }
);

registerTool(
  'agentify_sync_transcript',
  {
    limitMs: CONVERSATION_LIMIT_MS,
    description: 'Manually capture and publish the newest complete snapshot for a tracked source.',
    inputSchema: z.object({
      sourceId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN).describe('Tracked transcript source id.')
    }).strict()
  },
  async ({ sourceId }, caller) => {
    const result = parseTranscriptSyncResponse(await requestTranscriptJson(caller, {
      method: 'POST',
      path: '/transcripts/sync',
      body: { sourceId }
    }));
    if (result.source.id !== sourceId) throw transcriptMcpError('transcript_mcp_response_invalid');
    const structuredContent = {
      source: safeTranscriptSource(result.source),
      attempt: safeTranscriptAttempt(result.attempt),
      status: result.status,
      outcome: result.outcome
    };
    const changed = result.status === 'complete' ? ` changed=${result.outcome.changed}` : '';
    return {
      content: [{ type: 'text', text: `sourceId=${result.source.id} status=${result.status}${changed}` }],
      structuredContent
    };
  }
);

registerTool(
  'agentify_list_transcripts',
  {
    description: 'List tracked transcript source metadata without transcript text, labels, or routes.',
    inputSchema: z.object({}).strict()
  },
  async (_args, caller) => {
    const sources = parseTranscriptResponse(
      z.array(transcriptSourceSchema),
      await requestTranscriptJson(caller, { method: 'GET', path: '/transcripts/list' })
    );
    for (const source of sources) validateTranscriptSource(source);
    if (new Set(sources.map(({ id }) => id)).size !== sources.length) {
      throw transcriptMcpError('transcript_mcp_response_invalid');
    }
    const structuredContent = {
      count: sources.length,
      sources: sources.map(safeTranscriptSource)
    };
    return {
      content: [{ type: 'text', text: `count=${sources.length}` }],
      structuredContent
    };
  }
);

registerTool(
  'agentify_get_transcript',
  {
    description: 'Retrieve one bounded page of immutable structured transcript turns with exact citations.',
    inputSchema: z.object({
      identity: transcriptIdentitySchema,
      snapshot: transcriptSnapshotRefSchema.optional().describe('Explicit immutable snapshot returned by an earlier page.'),
      cursor: transcriptCursorSchema.optional().describe('Cursor returned by the same immutable snapshot.'),
      limit: z.number().int().min(1).max(100).optional().describe('Maximum whole turns to return. Defaults to 20.'),
      includePaths: z.boolean().optional().describe('Include the private local snapshot path. Defaults to false.')
    }).strict()
  },
  async (request, caller) => {
    const page = parseTranscriptPageResponse(
      await requestTranscriptJson(caller, { method: 'POST', path: '/transcripts/get', body: request }),
      request
    );
    return {
      content: [{ type: 'text', text: page.text }],
      structuredContent: page
    };
  }
);

registerTool(
  'agentify_forget_transcript',
  {
    description: 'Forget one local transcript source. This does not delete the provider conversation.',
    inputSchema: z.object({
      sourceId: z.string().regex(LIBRARY_LOCAL_ID_PATTERN).describe('Tracked transcript source id.'),
      confirm: z.literal(true).describe('Must be true to confirm local forgetting.')
    }).strict()
  },
  async ({ sourceId, confirm }, caller) => {
    const deletion = parseTranscriptResponse(
      transcriptDeletionSchema,
      await requestTranscriptJson(caller, {
        method: 'POST',
        path: '/transcripts/forget',
        body: { sourceId, confirm }
      })
    );
    if (deletion.sourceId !== sourceId) throw transcriptMcpError('transcript_mcp_response_invalid');
    return {
      content: [{ type: 'text', text: `sourceId=${deletion.sourceId} status=forgotten` }],
      structuredContent: deletion
    };
  }
);

registerTool(
  'agentify_navigate',
  {
    description: 'Navigate the Agentify Desktop browser window to a URL (local UI automation).',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      url: z.string().describe('URL to navigate to.')
    }
  },
  async ({ model, tabId, key, url }, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'POST', path: '/navigate', body: { model, tabId, key, url } });
    return { content: [{ type: 'text', text: data.url || 'ok' }], structuredContent: data };
  }
);

registerTool(
  'agentify_ensure_ready',
  {
    limitMs: afterWait(10 * 60_000),
    description:
      'Wait until ChatGPT is ready for input (e.g., after login/CAPTCHA). Triggers local user handoff if needed and resumes when the prompt textarea is visible.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      timeoutMs: z.number().optional().describe('Maximum time to wait for readiness.')
    }
  },
  async ({ model, tabId, key, timeoutMs }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/ensure-ready',
      body: { model, tabId, key, timeoutMs: timeoutMs || 10 * 60_000 }
    });
    return { content: [{ type: 'text', text: JSON.stringify(data.state || {}, null, 2) }], structuredContent: data };
  }
);

registerTool(
  'agentify_show',
  { description: 'Bring the Agentify Desktop window to the front.', inputSchema: { model: z.string().optional(), tabId: z.string().optional(), key: z.string().optional() } },
  async ({ model, tabId, key }, caller) => {
    const app = await caller.connect();
    await app.request({ method: 'POST', path: '/show', body: { model, tabId, key } });
    return { content: [{ type: 'text', text: 'ok' }] };
  }
);

registerTool(
  'agentify_hide',
  { description: 'Minimize the Agentify Desktop window.', inputSchema: { model: z.string().optional(), tabId: z.string().optional(), key: z.string().optional() } },
  async ({ model, tabId, key }, caller) => {
    const app = await caller.connect();
    await app.request({ method: 'POST', path: '/hide', body: { model, tabId, key } });
    return { content: [{ type: 'text', text: 'ok' }] };
  }
);

registerTool(
  'agentify_status',
  {
    limitMs: null,
    description: 'Get the checked tab\'s state (ready, blocked or not_ready) with its id, key, URL and running run, plus the open tab count and tab limit, the ChatGPT compatibility verdict, the ids of running runs, and a notice when the checkout is at a commit with other code that a restart would load. The checked tab is the one named by tabId, key, vendorId or model, or the default tab when none is named; state describes that tab, not the whole app. detail: true returns the full status payload instead.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to inspect.'),
      key: z.string().optional().describe('Stable tab key to inspect.'),
      vendorId: z.string().optional().describe('Target vendor id to inspect.'),
      detail: z.boolean().optional().describe('Return the full status payload: every open tab, the last outcome of each, active queries, provider slots and compatibility health.')
    }
  },
  async ({ model, tabId, key, vendorId, detail }, caller) => {
    const app = await caller.connect();
    const qs = new URLSearchParams();
    if (tabId) qs.set('tabId', tabId);
    if (key) qs.set('key', key);
    if (vendorId) qs.set('vendorId', vendorId);
    if (model) qs.set('model', model);
    const path = qs.size ? `/status?${qs.toString()}` : '/status';
    // The app reads the checked tab's page for this, and a hung page never answers.
    const limit = AbortSignal.timeout(30_000);
    const data = await app.request({ method: 'GET', path, signal: limit }).catch((error) => {
      throw limit.aborted ? new Error('Agentify Desktop did not report its status within 30 s. The checked tab may be hung.') : error;
    });
    const status = normalizeDesktopStatus(data);
    if (detail) return { content: [{ type: 'text', text: JSON.stringify(status, null, 2) }], structuredContent: status };
    const summary = desktopStatusSummary(status);
    return { content: [{ type: 'text', text: desktopStatusSummaryText(summary) }], structuredContent: summary };
  }
);

registerTool(
  'agentify_stop_query',
  {
    description: 'Break-glass stop for a running query/send on a tab. Best-effort: requests cancellation and clicks the provider stop button if visible. With runId, stops only that run and ignores the tab fields; a run that has ended gives requested: false and its runStatus.',
    inputSchema: z.object({
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "gemini"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to stop.'),
      runId: z.string().optional().describe('Durable run id to stop, including queued runs waiting for provider capacity.'),
      key: z.string().optional().describe('Stable tab key to stop.'),
      vendorId: z.string().optional().describe('Target vendor id to stop.')
    }).strict()
  },
  async ({ model, tabId, runId, key, vendorId }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/query/stop',
      body: { model, tabId, runId, key, vendorId }
    });
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
  }
);

const answerWarningsSchema = {
  promptDeliveryIncomplete: z.literal(true).optional(), modeUnverified: z.literal(true).optional(),
  modeDowngraded: z.literal(true).optional(), sourcesIncomplete: z.literal(true).optional()
};
const runCount = z.number().int().nonnegative();
const matchSelector = {
  matchStart: savedCount.optional(), occurrence: z.union([savedCount.min(1), z.literal('last')]).optional()
};
const textMatchFields = {
  text: z.string().min(1), textStart: savedCount, matchStart: savedCount, matchEnd: savedCount,
  nextMatchStart: savedCount.optional(), occurrence: savedCount.positive().optional(), matchTruncated: z.literal(true).optional()
};
const runListIdentity = z.object({
  id: z.string().min(1), status: z.enum(RUN_STATUSES), kind: z.string(),
  vendorId: z.string().nullable(), key: z.string().nullable(),
  updatedAt: z.number(), conversationUrl: z.string().nullable(),
  requestMatch: z.object({
    origin: z.enum(['original', 'preview']), fullTextChars: savedCount, ...textMatchFields
  }).strict().optional(),
  answerMatch: z.object({
    textStart: runCount, matchStart: runCount, outputChars: runCount, ...matchRange,
    text: z.string().min(1).max(TRANSCRIPT_SEARCH_PREVIEW_CHARS)
  }).strict().optional()
});
const briefRunSchema = runListIdentity.extend({
  promptPreview: z.string().optional(),
  profileScopeId: z.string().regex(PROFILE_SCOPE_ID_PATTERN).optional(),
  turnId: z.string().refine(value => value.startsWith('provider:') && TRANSCRIPT_PROVIDER_MESSAGE_ID_PATTERN.test(value.slice('provider:'.length))).optional(),
  phase: z.string().nullable().optional(), stopRequested: z.literal(true).optional(),
  archivedAt: z.number().optional(), retryOf: z.string().optional(),
  failure: z.object({
    step: z.enum(RUN_STEPS).nullable(), code: z.string(), submission: z.enum(DOT_SUBMISSION_STATES)
  }).strict().optional(),
  recipient: z.object({ kind: z.literal('dot') }).strict().optional(),
  dotSubmission: z.object({ state: z.enum(DOT_SUBMISSION_STATES) }).strict().optional(),
  ...answerWarningsSchema,
  terminalStatusUnconfirmed: z.literal(true).optional(), label: z.literal('Run status unconfirmed').optional()
}).strict();
const runPageSchema = z.object({
  ok: z.literal(true), total: runCount, activeCount: runCount,
  flexibleWhitespace: z.literal(true).optional(),
  requestMatch: z.literal(true).optional(),
  unreadableCount: runCount.optional(),
  nextCursor: z.string().regex(/^[1-9]\d*\.[\w-]{43}$/).nullable(),
  searchCoverage: z.object({ original: runCount, previewOnly: runCount, unavailable: runCount }).strict().optional(),
  answerCoverage: z.object({ verified: runCount, unavailable: runCount }).strict().optional(),
  runs: z.array(briefRunSchema)
}).strict();
const detailedRunPageSchema = runPageSchema.extend({ runs: z.array(runListIdentity.passthrough()) });

function checkTextMatch({ search, flexibleWhitespace, matchStart, occurrence }, previewChars = TRANSCRIPT_SEARCH_PREVIEW_CHARS) {
  const firstOnly = matchStart === undefined && (occurrence === undefined || occurrence === 1);
  const valid = checkExcerpt(search, flexibleWhitespace, previewChars, { firstOnly, includeEnd: true });
  const pattern = transcriptSearchPattern(search, flexibleWhitespace);
  const needle = flexibleWhitespace ? search.replace(/\s+/gu, ' ') : search;
  // If two matches overlap, the end of the first must also match the
  // beginning of the second. Keep the search's Unicode case rules.
  const overlaps = (gap, right) => {
    pattern.lastIndex = 0;
    return pattern.test(needle.slice(0, gap) + right.slice(0, needle.length - gap));
  };
  const minimumGap = right => {
    for (let gap = 1; gap < needle.length; gap++) if (overlaps(gap, right)) return gap;
    return needle.length;
  };
  return (hit, fullTextChars) => {
    if (!valid(hit, fullTextChars) || (matchStart !== undefined && hit.matchStart !== matchStart)) return false;
    if (occurrence === 'last' ? (!hit.occurrence || hit.nextMatchStart !== undefined) : hit.occurrence !== occurrence) return false;
    const { text, textStart, nextMatchStart } = hit;
    const at = hit.matchStart - textStart;
    const remaining = fullTextChars - textStart - text.length;
    const cutPair = remaining > 0 && text.length < previewChars;
    if (cutPair && (text.length !== previewChars - 1 || remaining < 2)) return false;
    if (hit.occurrence && !firstOnly) {
      let visible = 1;
      pattern.lastIndex = 0;
      for (let prev = pattern.exec(text); prev && prev.index < at; prev = nextTextMatch(text, pattern, prev.index)) {
        if (++visible > hit.occurrence) return false;
      }
      const hidden = hit.occurrence - visible;
      if (hidden > textStart) return false;
      if (hidden * needle.length > textStart) {
        // The last hidden hit can overlap the excerpt. Earlier hits can
        // overlap each other by a different amount.
        const prefix = hit.matchTruncated ? needle : flexibleWhitespace ? text.replace(/\s+/gu, ' ') : text;
        const earlier = hidden > 1 ? (hidden - 1) * minimumGap(needle) : 0;
        if (earlier + minimumGap(prefix) > textStart) return false;
      }
    }
    const next = nextTextMatch(text, pattern, at);
    if (next) return nextMatchStart === textStart + next.index;
    if (nextMatchStart === undefined) return true;
    if (nextMatchStart <= hit.matchStart || nextMatchStart + needle.length > fullTextChars) return false;
    const start = nextMatchStart - textStart;
    // Even when two hits touch, an overlap can force an earlier start.
    if (nextMatchStart === hit.matchEnd && nextTextMatch(needle + needle, pattern, 0)?.index !== needle.length) return false;
    if (hit.matchTruncated && nextMatchStart < hit.matchEnd) {
      // A clipped match has flexible spacing. Only its separators can
      // consume extra units on either side of the proposed next start.
      const seen = text.slice(0, start).replace(/\s+/gu, ' ');
      const before = Math.max(0, start - text.length);
      const after = hit.matchEnd - nextMatchStart;
      const fits = (part, size, extend = false) => part.length === size ||
        (part.length < size && (extend || part.includes(' ')));
      let possible = false;
      // The second hit needs at least gap more units after the first.
      const maxGap = Math.min(needle.length - 1, seen.length + before, fullTextChars - hit.matchEnd);
      for (let gap = seen.length; gap <= maxGap; gap++) {
        if (!fits(needle.slice(seen.length, gap), before, !cutPair && seen.endsWith(' ')) ||
          !fits(needle.slice(gap), after) || !overlaps(gap, needle)) continue;
        if (nextTextMatch(needle.slice(0, gap) + needle, pattern, 0)?.index !== gap) continue;
        possible = true;
        break;
      }
      if (!possible) return false;
    }
    // A short, nonfinal excerpt stopped just before a surrogate pair.
    if (start > text.length) return !cutPair || start !== text.length + 1;
    if (flexibleWhitespace && needle.startsWith(' ') && /\s/u.test(text[start - 1])) return false;
    const tail = text.slice(start);
    const prefix = flexibleWhitespace ? tail.replace(/\s+/gu, ' ') : tail;
    if (cutPair && !(needle.codePointAt(prefix.length) > 0xffff)) return false;
    if (!prefix) return true;
    return prefix.length < needle.length && transcriptSearchPattern(prefix).exec(needle)?.index === 0 &&
      needle.length - prefix.length <= remaining;
  };
}

// Older apps ignore filters and send the entire summary array. In particular
// an empty first page from one must never be read as "nothing was sent".
function checkRunPage(data, options) {
  const detail = options.view === 'summary';
  const schema = detail ? detailedRunPageSchema : runPageSchema;
  const invalid = () => { throw new Error('run_list_response_invalid'); };
  if (data?.ok && Array.isArray(data.runs) && data.total === undefined) {
    throw new Error('Desktop did not apply run filters. Check Control Center before resending. Wait for active runs to finish before restarting Desktop and reconnecting MCP.');
  }
  if (!schema.safeParse(data).success) invalid();
  if (data.flexibleWhitespace !== (options.flexibleWhitespace || undefined)) invalid();
  if (!!data.requestMatch !== (options.view === 'match')) invalid();
  const offset = options.cursor ? Number(options.cursor.split('.')[0]) : 0;
  const end = Math.min(data.total, offset + options.limit);
  if (data.runs.length !== end - offset || (options.cursor && offset >= data.total)) invalid();
  if (end < data.total ? !data.nextCursor?.startsWith(end + '.') : data.nextCursor !== null) invalid();
  if (!!options.search !== !!data.searchCoverage) invalid();
  if (data.searchCoverage && data.searchCoverage.original + data.searchCoverage.previewOnly < data.total) invalid();
  if (!!options.answerSearch !== !!data.answerCoverage) invalid();
  if (data.answerCoverage && (data.activeCount || data.answerCoverage.verified < data.total)) invalid();
  const valid = options.answerSearch && checkExcerpt(options.answerSearch, options.flexibleWhitespace, TRANSCRIPT_SEARCH_PREVIEW_CHARS, { firstOnly: true });
  const validRequest = data.requestMatch && checkTextMatch(options, options.previewChars);
  const remaining = { ...data.searchCoverage };
  if (validRequest) {
    const searched = remaining.original + remaining.previewOnly;
    if (options.runId && searched + remaining.unavailable > 1) invalid();
    if (data.answerCoverage && data.answerCoverage.verified + data.answerCoverage.unavailable > searched) invalid();
  }
  if (new Set(data.runs.map(run => run.id)).size !== data.runs.length) invalid();
  const otherActive = data.activeCount - data.runs.filter(r => LIVE_RUN_STATUSES.includes(r.status)).length;
  if (otherActive < 0 || otherActive > data.total - data.runs.length) invalid();
  if (options.status) {
    const active = options.status === 'active' || LIVE_RUN_STATUSES.includes(options.status);
    if (data.activeCount !== (active ? data.total : 0)) invalid();
  }
  for (const run of data.runs) {
    if (!matchesRunFilters(run, options) || (options.search && run.recipient?.kind === 'dot')) invalid();
    if (options.runId && run.id !== options.runId) invalid();
    const request = run.requestMatch;
    if (!!request !== !!validRequest) invalid();
    if (request) {
      const preview = request.origin === 'preview';
      if ((preview && run.retryOf !== undefined) || !validRequest(request, request.fullTextChars)) invalid();
      if (--remaining[preview ? 'previewOnly' : 'original'] < 0) invalid();
    }
    const hit = run.answerMatch;
    if (!!valid !== !!hit) invalid();
    if (hit && (run.status !== 'success' || !['query', 'research'].includes(run.kind) || run.recipient?.kind === 'dot' ||
      run.terminalStatusUnconfirmed || !valid(hit, hit.outputChars))) invalid();
    if (detail) {
      if ('logicalRequest' in run || 'materializedReplay' in run) invalid();
      continue;
    }
    if (run.promptPreview !== undefined && options.view !== 'preview') invalid();
    if (!!run.recipient !== !!run.dotSubmission || (run.recipient && (run.conversationUrl || run.promptPreview))) invalid();
    if (run.turnId && (run.status !== 'success' || !run.conversationUrl)) invalid();
  }
  assertNoForbiddenSecrets(data, { field: 'runList' });
}

function answerWarningText(run) {
  return [
    run.promptDeliveryIncomplete && 'prompt_delivery_incomplete', run.modeUnverified && 'mode_unverified',
    run.modeDowngraded && 'mode_downgraded', run.sourcesIncomplete && 'sources_incomplete'
  ].filter(Boolean).join(' ');
}

function matchDetails(hit) {
  return [
    hit.occurrence && 'occurrence=' + hit.occurrence, matchPosition(hit),
    hit.nextMatchStart !== undefined && 'nextMatchStart=' + hit.nextMatchStart
  ].filter(Boolean).join(' ');
}

function requestMatchLine(hit) {
  const end = hit.textStart + hit.text.length;
  return `request=${hit.origin} ${matchDetails(hit)} ${hit.textStart}..${end}/${hit.fullTextChars} ${JSON.stringify(hit.text)}`;
}

function runListLine(run) {
  const field = value => /^[\w.:/-]+$/.test(value) ? value : JSON.stringify(value);
  const hit = run.answerMatch;
  return [
    'runId=' + field(run.id), run.status, field(run.kind), run.vendorId && field(run.vendorId),
    run.key && 'key=' + field(run.key), 'updatedAt=' + run.updatedAt,
    run.terminalStatusUnconfirmed && 'terminalStatusUnconfirmed', run.stopRequested && 'stopRequested',
    run.phase && 'phase=' + field(run.phase), answerWarningText(run),
    isFailedRunStatus(run.status) && runFailureLine(run.failure),
    run.recipient && 'recipient=dot submission=' + run.dotSubmission.state,
    run.retryOf && 'retryOf=' + field(run.retryOf), run.archivedAt && 'archivedAt=' + run.archivedAt,
    run.conversationUrl && field(run.conversationUrl), run.profileScopeId && 'profileScopeId=' + run.profileScopeId,
    run.turnId && 'turnId=' + run.turnId, run.promptPreview && JSON.stringify(run.promptPreview),
    run.requestMatch && requestMatchLine(run.requestMatch),
    hit?.matchEnd !== undefined && matchPosition(hit),
    hit && `answer=${hit.textStart}..${hit.textStart + hit.text.length}/${hit.outputChars} ${JSON.stringify(hit.text)}`
  ].filter(Boolean).join(' ');
}

registerTool(
  'agentify_list_runs',
  {
    description: (enabledTools) => [
      'Newest first. Totals cover all matches. Repeat filters with cursor=nextCursor. Use detail for summaries.',
      enabledTools.has('agentify_get_run') && 'Read with agentify_get_run({runId,answerOnly:true}).',
      enabledTools.has('agentify_query') && 'Follow up with agentify_query({prompt:{text,replyToRunId:runId}}).',
      enabledTools.has('agentify_query_transcript') && 'Get context with agentify_query_transcript({chatUrl,profileScopeId}).'
    ].filter(Boolean).join(' '),
    inputSchema: z.object({
      key: z.string().min(1).optional(), vendorId: z.string().min(1).optional(),
      kind: z.string().min(1).optional(), status: z.enum(['active', 'failed', ...RUN_STATUSES]).optional(),
      search: z.string().min(1).max(TRANSCRIPT_SEARCH_PREVIEW_CHARS).optional().describe('Case-insensitive literal in prompts or old previews. Excludes Dot, packed files and replies.'),
      requestMatch: z.union([z.boolean(), z.object({
        runId: z.string().min(1).refine(id => id.trim() === id),
        ...matchSelector,
        previewChars: savedCount.min(16).max(1_000_000).optional()
      }).strict().refine(p => (p.matchStart === undefined) !== (p.occurrence === undefined))]).optional().describe(
        'Set true with search to quote the first hit per run. Omit detail and includePreview. For one run omit cursor and give runId with occurrence (1-based or "last") or matchStart. Increase previewChars on matchTruncated.'
      ),
      answerSearch: z.string().min(1).max(TRANSCRIPT_SEARCH_PREVIEW_CHARS).optional().describe('Case-insensitive literal in verified replies. First excerpt per run. Combines with search.'),
      flexibleWhitespace: flexibleWhitespaceOption,
      includeArchived: z.boolean().optional(), cursor: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(500).optional().describe('Default 20, 100 with detail.'),
      includePreview: z.boolean().optional().describe('Show prompt previews.'),
      detail: z.boolean().optional()
    }).strict()
  },
  async ({ detail, includePreview, requestMatch, limit = detail ? 100 : 20, ...filters }, caller) => {
    if (filters.flexibleWhitespace && !filters.search && !filters.answerSearch) throw new Error('invalid_run_filter');
    const target = typeof requestMatch === 'object' ? requestMatch : undefined;
    if (requestMatch && (!filters.search || includePreview || detail || (target && filters.cursor))) throw new Error('invalid_run_filter');
    const app = await caller.connect();
    const body = { ...filters, ...target, limit, view: requestMatch ? 'match' : detail ? 'summary' : includePreview ? 'preview' : 'brief' };
    const data = await app.request({ method: 'POST', path: '/runs/list', body }).catch(error => {
      const code = error?.data?.body?.error;
      if (code === 'run_cursor_mismatch') throw new Error('run_cursor_mismatch. Restart the list without cursor.');
      if (['invalid_run_filter', 'privacy_projection_forbidden', 'unauthorized'].includes(code)) throw new Error(code);
      throw new Error('run_list_unavailable', { cause: error });
    });
    checkRunPage(data, body);
    const coverage = data.searchCoverage;
    const answers = data.answerCoverage;
    const header = [
      'total=' + data.total, 'active=' + data.activeCount, 'shown=' + data.runs.length,
      data.unreadableCount && 'unreadable=' + data.unreadableCount,
      data.flexibleWhitespace && 'flexibleWhitespace=true',
      coverage && `searched=${coverage.original} previewOnly=${coverage.previewOnly} unavailable=${coverage.unavailable}`,
      answers && `verifiedAnswers=${answers.verified} unavailableAnswers=${answers.unavailable}`,
      data.nextCursor && 'nextCursor=' + data.nextCursor
    ].filter(Boolean).join(' ');
    const content = detail
      ? [{ type: 'text', text: JSON.stringify(data.runs, null, 2) }, { type: 'text', text: header }]
      : [{ type: 'text', text: [header, ...data.runs.map(runListLine)].join('\n') }];
    return { content, structuredContent: data };
  }
);

const verifiedAnswer = z.object({
  ok: z.literal(true), answerVerified: z.literal(true),
  run: z.object({
    id: z.string(), kind: z.enum(['query', 'research']), status: z.literal('success'), ...answerWarningsSchema
  }).strict(),
  outputChars: savedCount.positive()
}).strict();
const verifiedAnswerSchema = verifiedAnswer.extend({
  textStart: savedCount, outputText: z.string(), outputTruncated: z.boolean()
});
const verifiedMatchSchema = verifiedAnswer.extend({
  flexibleWhitespace: z.literal(true).optional(), answerMatch: z.object(textMatchFields).strict().nullable()
});

const answerRangeFields = {
  // Nesting search here lets boolean-only schemas reject it.
  answerOnly: z.union([z.boolean(), z.object({
    search: z.string().min(1).max(TRANSCRIPT_SEARCH_PREVIEW_CHARS), ...matchSelector, flexibleWhitespace: z.boolean().optional()
  }).strict()]).optional().describe(
    'Verified answer with warnings. True for a range or {search} for a case-insensitive literal. First hit by default. Use occurrence (1-based or "last") or matchStart. flexibleWhitespace treats whitespace runs as one space. Default 384 UTF-16 units.'
  ),
  textStart: z.number().int().nonnegative().optional().describe('Only with answerOnly=true. Continue at the end offset while below outputChars.')
};

function checkAnswerRange({ runId, answerOnly, textStart, maxOutputChars, includeOutputText, full }) {
  if (textStart !== undefined && (!answerOnly || !Number.isSafeInteger(textStart))) throw new Error('invalid_answer_range');
  if (!answerOnly) return;
  if (full || includeOutputText === false) throw new Error('invalid_answer_range');
  if (maxOutputChars !== undefined && (!Number.isSafeInteger(maxOutputChars) || maxOutputChars < 2 || maxOutputChars > 1_000_000)) {
    throw new Error('invalid_answer_range');
  }
  if (typeof answerOnly === 'object') {
    const { search, flexibleWhitespace, matchStart, occurrence } = answerOnly;
    if (!runId || runId.trim() !== runId || textStart !== undefined || (matchStart !== undefined && occurrence !== undefined) ||
      !searchFitsPreview(search, flexibleWhitespace, maxOutputChars ?? TRANSCRIPT_SEARCH_PREVIEW_CHARS)) {
      throw new Error('invalid_answer_range');
    }
  }
}

function answerReadError(error) {
  const { error: code, message } = error?.data?.body ?? {};
  if (message === `run_not_found: ${MODE_CHECK_RUNNING}`) return new Error(message, { cause: error });
  return new Error([
    'invalid_answer_range', 'run_not_found', 'run_status_unconfirmed', 'run_wait_unsupported',
    'run_answer_unavailable', 'run_answer_changed', 'privacy_projection_forbidden', 'unauthorized'
  ].includes(code) ? code : 'run_answer_unavailable', { cause: error });
}

async function getVerifiedAnswer(app, { runId, answerOnly, textStart = 0, maxOutputChars = TRANSCRIPT_SEARCH_PREVIEW_CHARS }, signal, expectedKind) {
  const selector = typeof answerOnly === 'object' ? answerOnly : null;
  const data = await app.request({
    method: 'POST', path: '/runs/get', signal,
    body: { runId, compact: true, maxOutputChars, ...(selector ? { view: 'answer-match', ...selector } : { view: 'answer', textStart }) }
  }).catch(error => { throw isNoReply(error) ? error : answerReadError(error); });
  const schema = selector ? verifiedMatchSchema : verifiedAnswerSchema;
  if (!schema.safeParse(data).success || data.run.id !== runId || (expectedKind && data.run.kind !== expectedKind)) {
    throw new Error('run_answer_response_invalid');
  }
  assertNoForbiddenSecrets(data, { field: 'run.answer' });
  const warnings = answerWarningText(data.run);
  if (selector) {
    const hit = data.answerMatch;
    const occurrence = selector.matchStart === undefined ? selector.occurrence ?? 1 : undefined;
    if (data.flexibleWhitespace !== (selector.flexibleWhitespace || undefined) ||
      (hit && !checkTextMatch({ ...selector, occurrence }, maxOutputChars)(hit, data.outputChars))) {
      throw new Error('run_answer_response_invalid');
    }
    const header = [
      hit ? 'verified=' + hit.textStart + '..' + (hit.textStart + hit.text.length) + '/' + data.outputChars : 'verified=' + data.outputChars,
      hit ? matchDetails(hit) : 'answerMatch=null', warnings
    ].filter(Boolean).join(' ');
    return { content: [{ type: 'text', text: hit ? header + '\n' + hit.text : header }], structuredContent: data };
  }
  const end = textStart + data.outputText.length;
  if (data.textStart !== textStart || !data.outputText.isWellFormed() ||
    data.outputText.length > maxOutputChars || end > data.outputChars ||
    data.outputTruncated !== (end < data.outputChars) || (data.outputTruncated && !data.outputText)) {
    throw new Error('run_answer_response_invalid');
  }
  const header = [`verified=${textStart}..${end}/${data.outputChars}`, warnings].filter(Boolean).join(' ');
  return { content: [{ type: 'text', text: header + '\n' + data.outputText }], structuredContent: data };
}

registerTool(
  'agentify_get_run',
  {
    description: 'Read one run with answer and JSON-transcript paths. Do not poll this to await completion. Use agentify_wait_run.',
    inputSchema: z.object({
      runId: z.string(),
      ...answerRangeFields,
      full: z.boolean().optional().describe('Replay and debug record.'),
      includeOutputText: z.boolean().optional().describe('Include saved Markdown with run metadata.'),
      maxOutputChars: z.number().optional().describe('UTF-16 units. Range 2–1000000 for answerOnly. Default 200000 for includeOutputText.')
    }).strict()
  },
  async (args, caller) => {
    checkAnswerRange(args);
    const { runId, full, includeOutputText, maxOutputChars, answerOnly } = args;
    const app = await caller.connect();
    if (answerOnly) return await getVerifiedAnswer(app, args);
    const data = await app.request({
      method: 'POST',
      path: '/runs/get',
      body: {
        runId,
        view: full ? 'full' : 'summary',
        includeOutputText: !!includeOutputText,
        maxOutputChars: maxOutputChars || undefined
      }
    });
    if (!full) data.run = withoutAnswerPreview(data.run);
    if (full && !includeOutputText) {
      return {
        content: [
          { type: 'text', text: JSON.stringify(data.run || null, null, 2) },
          ...(data.appRevisionNotice ? [{ type: 'text', text: data.appRevisionNotice }] : [])
        ],
        structuredContent: runMetadataContent(data)
      };
    }
    return {
      content: [{ type: 'text', text: runStatusText(data.run || null, data) }],
      structuredContent: runMetadataContent(data)
    };
  }
);

registerTool(
  'agentify_wait_run',
  {
    description: 'Wait once for a query or research run. Returns a preview with answer and JSON-transcript paths when available. Use answerOnly for a verified excerpt. Cancellation ends only the wait. Check submission before resending.',
    inputSchema: z.object({
      runId: z.string().min(1).refine(id => !!id.trim()),
      ...answerRangeFields,
      timeoutMs: z.number().int().nonnegative().max(2_147_483_647).optional().describe('Omit for one continuous wait. A caller deadline leaves the run alone.'),
      includeOutputText: z.boolean().optional().describe('False omits outputText. Conflicts with answerOnly.'),
      maxOutputChars: z.number().optional().describe('Preview defaults to 2000. With answerOnly use 2–1000000.')
    }).strict()
  },
  async (input, caller) => {
    checkAnswerRange(input);
    const args = { ...input, runId: input.runId.trim() };
    const { runId, timeoutMs, includeOutputText, maxOutputChars, answerOnly } = args;
    caller.run(runId);
    // One deadline covers connection, progress and the verified read.
    const deadline = answerOnly && timeoutMs ? AbortSignal.timeout(timeoutMs) : null;
    const signal = deadline ? AbortSignal.any([deadline, caller.signal]) : caller.signal;
    let app, data;
    try {
      app = await caller.connect({ signal });
      // A cancelled call must stop polling; with no deadline it would not.
      data = await waitForRun({
        request: app.request,
        runId,
        progressOnly: !!answerOnly,
        timeoutMs: answerOnly ? 0 : timeoutMs,
        includeOutputText: includeOutputText !== false,
        maxOutputChars: maxOutputChars || 2_000,
        signal
      });
      if (answerOnly && data.run.status === 'success') {
        return await getVerifiedAnswer(app, args, signal, data.run.kind);
      }
    } catch (error) {
      if (isNoReply(error)) {
        throw new Error(`Agentify Desktop stopped during this call. runId=${runId}. Call agentify_wait_run with this runId.`);
      }
      if (answerOnly) {
        if (!deadline?.aborted) throw error?.data?.status ? answerReadError(error) : error;
        return {
          content: [{ type: 'text', text: `waitTimedOut=true runId=${runId}. Resume waiting with this runId.` }],
          structuredContent: { waitTimedOut: true, runId },
          isError: true
        };
      }
      if (error?.message !== 'run_wait_timeout') throw error;
      const fallbackData = error?.data?.run ? error.data : null;
      // The caller's deadline has passed, so an app that hangs gets only a moment.
      data = await app.request({
        method: 'POST', path: '/runs/get', signal: AbortSignal.timeout(10_000),
        body: { runId, view: 'summary', includeOutputText: false }
      }).catch(() => fallbackData);
      if (!data?.run) throw error;
      data.run = withoutAnswerPreview(data.run);
      return {
        content: [{ type: 'text', text: `waitTimedOut=true\n${runStatusText(data.run || null, data)}` }],
        structuredContent: { ...runMetadataContent(data), waitTimedOut: true },
        isError: true
      };
    }
    // The reason can quote the page's text, which is no verified answer.
    const next = answerOnly && isFailedRunStatus(data.run?.status)
      ? 'For the reason, call agentify_get_run with this runId.' : null;
    return {
      content: [{ type: 'text', text: [runStatusText(data.run || null, data), next].filter(Boolean).join('\n') }],
      structuredContent: { ...runMetadataContent(data), ...(next ? { next } : {}) },
      isError: data.run?.status !== 'success'
    };
  }
);

registerTool(
  'agentify_open_run',
  {
    limitMs: afterWait(30_000),
    description: 'Open a durable run in the desktop UI, preferring its saved conversation URL and project context.',
    inputSchema: {
      runId: z.string().describe('Durable run id.'),
      timeoutMs: z.number().optional().describe('Maximum time to wait while reopening the run context.'),
      show: z.boolean().optional().describe('Show the tab window after reopening the run context.')
    }
  },
  async ({ runId, timeoutMs, show }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/runs/open',
      body: {
        runId,
        timeoutMs: timeoutMs || 30_000,
        show: typeof show === 'boolean' ? show : undefined
      }
    });
    return {
      content: [{ type: 'text', text: data.tabId || 'ok' }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_retry_run',
  {
    limitMs: null,
    description: 'Retry a durable run by replaying its stored packed prompt and resolved attachments, optionally at another mode, for example after the run failed before Send with "Picker selection not confirmed". The prompt goes where the original was to go: into the same chat, or into a new one if the original was to start one. Read the original\'s submission first: if submitted, a retry sends the prompt again (never a Dot message); if unknown, it is refused.',
    inputSchema: {
      runId: z.string().describe('Durable run id.'),
      timeoutMs: z.number().optional().describe('Maximum time to wait for the retried run.'),
      fireAndForget: z.boolean().optional().describe('Queue the retry and return immediately.'),
      show: z.boolean().optional().describe('Show the tab window before retrying.'),
      modeIntent: z.string().optional().describe('Mode for this retry. ChatGPT: extended-pro, thinking, instant, or none to skip selection; a value naming no ChatGPT mode is refused with mode_intent_unsupported and nothing is sent. Gemini and Kimi take the mode names their queries take. Omit to replay the recorded picker intent, including modeIntent: "none" opt-out (only legacy runs recorded before pickerIntent fall back to the key\'s saved mode).')
    }
  },
  async ({ runId, timeoutMs, fireAndForget, show, modeIntent }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/runs/retry',
      body: {
        runId,
        timeoutMs: timeoutMs || undefined,
        fireAndForget: !!fireAndForget,
        show: !!show,
        modeIntent,
        source: 'mcp'
      }
    }).catch(rethrowRunError);
    if (data.run?.recipient?.kind === 'dot') {
      return {
        content: [{ type: 'text', text: runStatusText(data.run, data) }],
        structuredContent: runMetadataContent(data)
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_recheck_run_mode',
  {
    limitMs: afterWait(30_000),
    description: 'Read again which ChatGPT mode answered a finished query whose mode is "unverified". A query reads the mode up to three times before it reports "unverified"; this call repeats a failed read the same way, so a failing recheck takes longer than one read. Reloads the run\'s saved conversation and reads its answer\'s model metadata; nothing is sent. On success the run record and metadata.json record `modeUsed` with `modeVerification: "observed"` and `modeRecheck`; `updatedPaths` names the files to read again. Check `modeUsed` itself: a mode other than the requested one, or a fallback model answering a requested mode, sets `degradedFrom` and the run stays success. If every read fails it returns `changed: false` with the last read\'s `reason` and changes nothing.',
    inputSchema: {
      runId: z.string().describe('Durable run id of a finished query.'),
      timeoutMs: z.number().optional().describe('Milliseconds to reopen the run\'s conversation (default 30000); each metadata read after it has its own limit.')
    }
  },
  async ({ runId, timeoutMs }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/runs/recheck-mode',
      body: { runId, timeoutMs: timeoutMs || undefined }
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_archive_run',
  {
    description: 'Archive a durable run so it disappears from the default inbox view.',
    inputSchema: {
      runId: z.string().describe('Durable run id.')
    }
  },
  async ({ runId }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/runs/archive',
      body: { runId }
    });
    return {
      content: [{ type: 'text', text: JSON.stringify({ runId: data.runId || runId, archivedAt: data.archivedAt || null }, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_image_gen',
  {
    limitMs: null,
    // The images have cost quota by the time they are saved, in a second request.
    finishAfterCancel: true,
    description:
      'Generate images. Supported vendors: ChatGPT and Gemini. Kimi refuses image requests (`image_generation_unsupported`); other sites take no prompts (`site_not_queryable`). ChatGPT (default): sends the prompt, then downloads the images of the latest assistant message (best-effort) and returns their paths; use a dedicated key/projectUrl if your normal ChatGPT project is pinned to a Pro model that cannot create images. Gemini (model "gemini"): opens a fresh chat, turns on and confirms the "Create image" tool, sends the prompt, waits for the generated image, and saves each full-size image through the page\'s own download into the run\'s artifacts; `files` lists each saved image with its pixel width and height read from the file, and a run that saved no image is an error (`image_not_generated` keeps the text Gemini answered with). Reference images go in `attachments` on either vendor.',
    inputSchema: {
      model: z.string().optional().describe('Vendor to generate with: "chatgpt" (default) or "gemini". Also selects the tab; does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      projectUrl: z.string().optional().describe('ChatGPT only: Project URL (e.g., https://chatgpt.com/g/g-p-{id}/project). Useful for routing image requests to a separate Instant/Thinking project. Gemini refuses it.'),
      modeIntent: z.string().optional().describe('ChatGPT: mode intent for image creation, defaulting to the configured image intent. Gemini: one of its mode intents (fast, thinking, pro, deeper, code), or omit to keep the page\'s selection.'),
      prompt: z.string().describe('Prompt that describes the image.'),
      attachments: z.array(z.string()).optional().describe('Local file paths to upload before sending the prompt, such as reference images.'),
      timeoutMs: z.number().optional().describe('Maximum time to wait for completion.'),
      maxImages: z.number().optional().describe('Maximum images to download.')
    }
  },
  async ({ model, tabId, key, projectUrl, modeIntent, prompt, attachments, timeoutMs, maxImages }, caller) => {
    const resolveLocalPaths = localPathResolver(caller);
    const resolvedAttachments = resolveLocalPaths(attachments || []);
    const app = await caller.connect();
    const runId = crypto.randomUUID();
    caller.run(runId);
    const q = await app.request({
      method: 'POST',
      path: '/query',
      body: {
        source: 'mcp',
        runId,
        model,
        tabId,
        key,
        projectUrl,
        modeIntent,
        imageGeneration: true,
        prompt,
        attachments: resolvedAttachments,
        timeoutMs: timeoutMs || 10 * 60_000,
        ...(maxImages ? { maxImages } : {})
      }
    }).catch((error) => rethrowQueryTransport(error, {
      tool: 'agentify_image_gen',
      runId,
      next: 'call agentify_wait_run with this runId; on Gemini its outputManifest.images lists the saved images, on ChatGPT then call agentify_download_images on the same tab or key'
    })).catch(rethrowRunError);
    // Providers that save full-size images inline during the run (e.g. Gemini)
    // list them in outputManifest.images and have no latest-image download afterwards.
    const inlineVendor = String(q.result?.meta?.vendorId || model || '').trim().toLowerCase();
    const manifest = q.result?.meta?.outputManifest || {};
    if (
      (Object.hasOwn(PROVIDER_DESCRIPTORS, inlineVendor) && PROVIDER_DESCRIPTORS[inlineVendor].savesRunImagesInline) ||
      Array.isArray(manifest.images)
    ) {
      const structuredContent = {
        runId: q.runId || runId,
        text: q.result?.text || '',
        files: Array.isArray(manifest.images) ? manifest.images : [],
        dir: manifest.dir || null,
        answerSettings: manifest.answerSettings || null
      };
      return imageGenResult(q.tabId || tabId || null, structuredContent);
    }
    const d = await app.request({
      method: 'POST',
      path: '/artifacts/save',
      body: { model, tabId: q.tabId || tabId, key, mode: 'images', maxImages: maxImages || 6 }
    });
    return imageGenResult(q.tabId || tabId || null, { text: q.result?.text || '', files: d.artifacts || [], dir: d.dir || null });
  }
);

function imageGenResult(tabId, structuredContent) {
  return {
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent: { tabId, ...structuredContent }
  };
}

registerTool(
  'agentify_download_images',
  {
    limitMs: null,
    description:
      'Download images from the latest assistant message (best-effort). Supported vendor: ChatGPT; sites that take no prompts are tried, untested. Useful if you generated images manually in the UI or via agentify_query. Gemini and Kimi tabs refuse it (`image_download_unsupported`): a Gemini image run from agentify_image_gen saves its full-size images itself and lists them in the run\'s outputManifest.images.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      maxImages: z.number().optional().describe('Maximum images to download.')
    }
  },
  async ({ model, tabId, key, maxImages }, caller) => {
    const app = await caller.connect();
    const d = await app.request({
      method: 'POST',
      path: '/artifacts/save',
      body: { model, tabId, key, mode: 'images', maxImages: maxImages || 6 }
    });
    const structuredContent = { files: d.artifacts || [], dir: d.dir || null };
    return {
      content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
      structuredContent: { tabId: d.tabId || tabId || null, ...structuredContent }
    };
  }
);

registerTool(
  'agentify_list_watch_folders',
  {
    description: 'List local watch/ingest folders that Agentify indexes into artifacts automatically.',
    inputSchema: {}
  },
  async (_args, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'GET', path: '/watch-folders/list' });
    return {
      content: [{ type: 'text', text: JSON.stringify(data.folders || [], null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_add_watch_folder',
  {
    description: 'Add a local folder to Agentify watch/ingest folders.',
    inputSchema: {
      name: z.string().optional().describe('Friendly folder name. If omitted, Agentify derives one from the path.'),
      folderPath: z.string().describe('Local folder path to watch. Relative paths resolve from the MCP client working directory.')
    }
  },
  async ({ name, folderPath }, caller) => {
    const rawPath = String(folderPath || '').trim();
    if (!rawPath) throw new Error('missing_watch_folder_path');
    const resolvedPath = inCallerFolder(caller, rawPath);
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/watch-folders/add',
      body: { name: name || '', path: resolvedPath }
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(data.folder || null, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_remove_watch_folder',
  {
    description: 'Remove a configured watch/ingest folder by name.',
    inputSchema: {
      name: z.string().describe('Configured watch folder name.')
    }
  },
  async ({ name }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/watch-folders/delete',
      body: { name }
    });
    return {
      content: [{ type: 'text', text: data.deleted ? 'deleted' : 'not_found' }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_open_watch_folder',
  {
    description: 'Open the local watch/ingest folder in Finder/Explorer so you can drop files there for automatic indexing.',
    inputSchema: {
      name: z.string().optional().describe('Watch folder name. Defaults to inbox.')
    }
  },
  async ({ name }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/watch-folders/open',
      body: { name: name || 'inbox' }
    });
    return {
      content: [{ type: 'text', text: data.folder?.path || 'ok' }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_scan_watch_folder',
  {
    limitMs: null,
    description: 'Force an immediate scan of the watch/ingest folder and index any newly dropped files as artifacts.',
    inputSchema: {}
  },
  async (_args, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'POST', path: '/watch-folders/scan', body: {} });
    return {
      content: [{ type: 'text', text: JSON.stringify({ folders: data.folders || [], ingested: data.ingested || [] }, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_save_bundle',
  {
    description:
      'Save a named reusable bundle of prompt prefix, attachments, and context paths. Useful for recurring project workflows.',
    inputSchema: {
      name: z.string().describe('Stable bundle name, e.g. repo-review.'),
      promptPrefix: z.string().optional().describe('Reusable instruction prefix.'),
      attachments: z.array(z.string()).optional().describe('Local files to always attach with this bundle.'),
      contextPaths: z.array(z.string()).optional().describe('Local files to pack when this bundle is used. Folders are refused then.')
    }
  },
  async ({ name, promptPrefix, attachments, contextPaths }, caller) => {
    const resolveLocalPaths = localPathResolver(caller);
    const resolvedAttachments = resolveLocalPaths(attachments || []);
    const resolvedContextPaths = resolveLocalPaths(contextPaths || []);
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/bundles/save',
      body: { name, promptPrefix, attachments: resolvedAttachments, contextPaths: resolvedContextPaths }
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(data.bundle || {}, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_list_bundles',
  {
    description: 'List saved context bundles.',
    inputSchema: {}
  },
  async (_args, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'GET', path: '/bundles/list' });
    return {
      content: [{ type: 'text', text: JSON.stringify(data.bundles || [], null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_get_bundle',
  {
    description: 'Fetch a saved context bundle by name.',
    inputSchema: {
      name: z.string().describe('Bundle name.')
    }
  },
  async ({ name }, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'POST', path: '/bundles/get', body: { name } });
    return {
      content: [{ type: 'text', text: JSON.stringify(data.bundle || null, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_delete_bundle',
  {
    description: 'Delete a saved context bundle by name.',
    inputSchema: {
      name: z.string().describe('Bundle name.')
    }
  },
  async ({ name }, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'POST', path: '/bundles/delete', body: { name } });
    return {
      content: [{ type: 'text', text: data.deleted ? 'deleted' : 'not_found' }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_save_artifacts',
  {
    limitMs: null,
    description:
      'Save the latest assistant-generated images/files from a tab to the local artifacts folder. Returns local paths you can reuse as attachments in the next prompt. Gemini and Kimi tabs refuse `mode` "images" and "all" (`image_download_unsupported`); a Gemini image run saves its images itself.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to use.'),
      key: z.string().optional().describe('Stable tab key; creates a tab if missing.'),
      mode: z.enum(['images', 'files', 'all']).optional().describe('What to save from the latest assistant response.'),
      maxImages: z.number().optional().describe('Maximum images to save when mode includes images.'),
      maxFiles: z.number().optional().describe('Maximum files/links to save when mode includes files.')
    }
  },
  async ({ model, tabId, key, mode, maxImages, maxFiles }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/artifacts/save',
      body: { model, tabId, key, mode: mode || 'all', maxImages: maxImages || 6, maxFiles: maxFiles || 6 }
    });
    return {
      content: [{ type: 'text', text: JSON.stringify({ dir: data.dir || null, artifacts: data.artifacts || [] }, null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_list_artifacts',
  {
    description: 'List locally saved artifacts for a tab/session so you can reuse their paths in later prompts.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id to inspect.'),
      key: z.string().optional().describe('Stable tab key to inspect.'),
      limit: z.number().optional().describe('Maximum number of artifacts to return.')
    }
  },
  async ({ model, tabId, key, limit }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/artifacts/list',
      body: { model, tabId, key, limit: limit || 50 }
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(data.artifacts || [], null, 2) }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_open_artifacts_folder',
  {
    description: 'Open the local artifacts folder in Finder/Explorer for the whole app or for a specific tab/session.',
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      tabId: z.string().optional().describe('Tab/session id whose artifacts folder should open.'),
      key: z.string().optional().describe('Stable tab key whose artifacts folder should open.')
    }
  },
  async ({ model, tabId, key }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/artifacts/open-folder',
      body: { model, tabId, key }
    });
    return {
      content: [{ type: 'text', text: data.folderPath || 'ok' }],
      structuredContent: data
    };
  }
);

registerTool(
  'agentify_tabs',
  { description: 'List current tabs/sessions (for parallel jobs).', inputSchema: {} },
  async (_args, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'GET', path: '/tabs' });
    return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
  }
);

registerTool(
  'agentify_tab_create',
  {
    description: `Create (or ensure) a tab/session for a given key. Prompts go only to ${QUERYABLE_SITE_IDS}; a tab on another site can be read. Later calls to a tab not on chatgpt need tabId, or key and model.`,
    inputSchema: {
      model: z.string().optional().describe('Target vendor hint for tab selection (e.g., "chatgpt" or "claude"); does not switch the provider UI model picker.'),
      key: z.string().optional(),
      name: z.string().optional(),
      projectUrl: z.string().optional().describe('ChatGPT Project URL. Routes conversations on this tab into the project.'),
      modeIntent: z.string().optional().describe('ChatGPT mode intent to associate with this tab. Supported intents, levels on the model menu Power slider: extended-pro (Pro, its top level), thinking (Medium), instant (Instant, its lowest).'),
      show: z.boolean().optional().describe('Show the tab window immediately.')
    }
  },
  async ({ model, key, name, projectUrl, modeIntent, show }, caller) => {
    const app = await caller.connect();
    const data = await app.request({
      method: 'POST',
      path: '/tabs/create',
      body: { model, key, name, projectUrl, modeIntent, show: typeof show === 'boolean' ? show : undefined }
    });
    return { content: [{ type: 'text', text: data.tabId || '' }], structuredContent: data };
  }
);

registerTool(
  'agentify_tab_close',
  { description: 'Close a tab/session by tabId.', inputSchema: { tabId: z.string().describe('Tab id to close.') } },
  async ({ tabId }, caller) => {
    const app = await caller.connect();
    const data = await app.request({ method: 'POST', path: '/tabs/close', body: { tabId } });
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: data };
  }
);

registerTool('agentify_shutdown', { description: 'Gracefully shut down the Agentify Desktop app.', inputSchema: {} }, async (_args, caller) => {
  const app = await caller.connect();
  await app.request({ method: 'POST', path: '/shutdown', body: { scope: 'app' } });
  return { content: [{ type: 'text', text: 'ok' }] };
});

registerTool(
  'agentify_rotate_token',
  { description: 'Rotate the local HTTP API bearer token (requires reconnect on subsequent calls).', inputSchema: {} },
  async (_args, caller) => {
    const app = await caller.connect();
    await app.request({ method: 'POST', path: '/rotate-token' });
    return { content: [{ type: 'text', text: 'ok' }] };
  }
);
