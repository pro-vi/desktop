import { DOT_SUBMISSION_STATES } from './chatgpt-recipient.mjs';
import { redactForbiddenSecrets } from './privacy-projection.mjs';
import { isFailedRunStatus } from './run-lifecycle.mjs';

// Why a run ended without success, in three parts: the step that failed, a
// registered reason code, and whether the provider received the prompt. The
// app writes it on every run that ends `error`, `stopped` or `interrupted`;
// the MCP server reads it, so this module is imported by both processes.

// The steps a run passes through, in order. A run's live `phase` keeps its
// own finer meaning; RUN_STEP_BY_PHASE says which step each phase is in.
export const RUN_STEPS = Object.freeze(['admission', 'navigate', 'mode', 'send', 'wait', 'capture', 'finalize']);

// The code a failure carries when its own code is not registered; the
// original code rides in the failure's `detail`. It is not an explained
// failure, so counts keep it apart.
export const UNREGISTERED_RUN_FAILURE = 'unregistered_failure';

const code = (step, label, flags = {}) => Object.freeze({ step, label, ...flags });
// A label that says the prompt never reached the provider, which a result may
// show only when its attempt submitted nothing (runFailureText).
const NOTHING_SENT = Object.freeze({ nothingSent: true });

// An error's recorded step takes precedence over its default here. The
// submission record decides whether retrying can duplicate the prompt.
// Gemini and Kimi can raise send_not_triggered before clicking. ChatGPT
// raises it when none of the gestures received an acknowledgement.
export const RUN_FAILURE_CODES = Object.freeze({
  // admission: the request, the tab, the provider slot, the packed context
  recipient_conflict: code('admission', 'Recipient conflict'),
  missing_prompt: code('admission', 'Prompt missing'),
  prompt_too_large: code('admission', 'Prompt too large'),
  model_intent_unsupported: code('admission', 'Model not offered'),
  mode_intent_unsupported: code('admission', 'Mode not offered'),
  picker_intent_conflict: code('admission', 'Picker options conflict'),
  picker_intent_ambiguous: code('admission', 'Picker selection ambiguous'),
  effort_intent_unsupported: code('admission', 'Effort level not offered'),
  surface_incompatible_with_model: code('admission', 'Surface incompatible with model'),
  fast_toggle_unsupported: code('admission', 'Fast toggle unsupported'),
  conversation_scope_mismatch: code('admission', 'Conversation scope mismatch'),
  run_reply_unavailable: code('admission', 'Reply destination unavailable'),
  run_answer_unavailable: code('admission', 'Saved answer unavailable'),
  run_answer_changed: code('admission', 'Saved answer changed'),
  capability_unsupported: code('admission', 'Capability unsupported'),
  retry_submission_uncertain: code('admission', 'Retry blocked until prior send is verified'),
  privacy_projection_forbidden: code('capture', 'Sensitive provider data rejected'),
  // Historical codes kept so saved run records written before the unified
  // ProviderCore cutover parse without counting as unregistered_failure.
  oneshot_location_unsupported: code('admission', 'Location not supported'),
  oneshot_send_unsupported: code('admission', 'Send not supported'),
  oneshot_adapter_invalid: code('admission', 'Site adapter invalid'),
  provider_adapter_invalid: code('admission', 'Provider adapter invalid'),
  provider_adapter_not_registered: code('admission', 'Provider adapter missing'),
  unsupported_provider: code('admission', 'Provider unsupported'),
  site_not_queryable: code('admission', 'Site cannot be queried'),
  tab_quarantined: code('admission', 'Tab quarantined'),
  stale_attempt_ignored: code('wait', 'Stale attempt ignored'),
  image_generation_unsupported: code('admission', 'Image generation unsupported'),
  image_download_unsupported: code('admission', 'Image download unsupported'),
  image_output_dir_missing: code('admission', 'Image folder missing'),
  research_requires_chatgpt: code('admission', 'ChatGPT required'),
  dot_operation_unsupported: code('admission', 'Dot operation unsupported'),
  invalid_dot_request: code('admission', 'Dot request invalid'),
  chatgpt_location_conflict: code('admission', 'Chat location conflict'),
  tab_busy: code('admission', 'Tab busy'),
  tab_not_found: code('admission', 'Tab not found'),
  max_tabs_reached: code('admission', 'Tab limit reached'),
  key_vendor_mismatch: code('admission', 'Key belongs to another site'),
  rate_limited: code('admission', 'Rate limited'),
  provider_slot_cancelled: code('admission', 'Stopped'),
  query_aborted: code('admission', 'Stopped'),
  bundle_not_found: code('admission', 'Bundle not found'),
  missing_context_path: code('admission', 'Context path missing'),
  context_path_is_folder: code('admission', 'Context path is a folder'),
  missing_attachment_path: code('admission', 'Attachment path missing'),
  relative_path_not_allowed: code('admission', 'Relative path refused'),
  compatibility_operation_required: code('admission', 'Internal error'),
  tab_closed: code('admission', 'Tab closed'),
  // navigate: reaching the chat and waiting for its composer
  timeout_waiting_for_navigation: code('navigate', 'Navigation timed out'),
  // The outcome's label names the blocked kind (blockedLabelForKind in
  // http/run-outcomes.mjs); a timeout with no kind gets this one there.
  timeout_waiting_for_prompt: code('navigate', 'Access blocked'),
  navigation_document_not_replaced: code('navigate', 'Page did not reload'),
  navigation_document_epoch_unavailable: code('navigate', 'Page not readable'),
  invalid_chatgpt_url: code('navigate', 'ChatGPT URL invalid'),
  invalid_provider_url: code('navigate', 'Provider URL invalid'),
  project_unavailable: code('navigate', 'Project unavailable'),
  run_location_mismatch: code('navigate', 'Tab left its chat location'),
  'conversation-not-live-bound': code('navigate', 'Conversation not live-bound'),
  not_canonical: code('navigate', 'Not a saved conversation'),
  fresh_chat_unavailable: code('navigate', 'Fresh chat unavailable'),
  dot_binding_unconfirmed: code('navigate', 'Dot not confirmed'),
  dot_binding_mismatch: code('navigate', 'Dot conversation changed'),
  invalid_dot_binding: code('navigate', 'Dot binding invalid'),
  invalid_dot_url: code('navigate', 'Dot URL invalid'),
  saved_dot_binding_invalid: code('navigate', 'Saved Dot binding invalid'),
  // Raised while the page is made ready in Chat, and again at the send
  // gesture, where the controller stamps `send`.
  chat_surface_activation_failed: code('navigate', 'Chat mode required'),
  // mode: the requested mode and model, Deep Research, the image tool
  mode_intent_activation_failed: code('mode', 'ChatGPT mode unavailable'),
  model_intent_activation_failed: code('mode', 'ChatGPT model unavailable'),
  research_mode_activation_failed: code('mode', 'Deep Research unavailable'),
  mode_intent_unavailable: code('mode', 'Mode unavailable'),
  picker_confirmation_failed: code('mode', 'Picker selection not confirmed'),
  account_limited: code('mode', 'ChatGPT account limited'),
  conversation_navigation_changed: code('navigate', 'Conversation navigated away'),
  conversation_changed: code('capture', 'Conversation file changed'),
  image_tool_not_found: code('mode', 'Image tool not found'),
  image_tool_not_confirmed: code('mode', 'Image tool not on'),
  // send: attaching files, typing, the send gesture and its acknowledgement
  attachment_unreadable: code('send', 'Attachment unreadable'),
  attachment_changed: code('send', 'Attachment changed after preparation'),
  attachment_too_large: code('send', 'Attachment too large'),
  attachment_input_missing: code('send', 'Attachment not sent'),
  attachment_input_unavailable: code('send', 'Attachment input unavailable'),
  no_file_input: code('send', 'Attachment input unavailable'),
  attachment_upload_failed: code('send', 'Attachment rejected'),
  attachment_upload_stalled: code('send', 'Attachment stalled'),
  attachment_not_shown: code('send', 'Attachment not shown'),
  missing_prompt_textarea: code('send', 'Composer not found'),
  type_failed: code('send', 'Prompt not typed'),
  prompt_focus_failed: code('send', 'Prompt not sent', NOTHING_SENT),
  prompt_staging_failed: code('send', 'Prompt not sent', NOTHING_SENT),
  missing_staged_prompt: code('send', 'Prompt not staged'),
  research_inline_selection_missing: code('send', 'Deep Research prompt not placed'),
  research_inline_selection_unpositioned: code('send', 'Deep Research prompt not placed'),
  prompt_sent_early: code('send', 'Prompt sent while typing'),
  composer_submit_disabled: code('send', 'Prompt not sent', NOTHING_SENT),
  already_generating: code('send', 'Already generating'),
  click_target_missing: code('send', 'Page control not found'),
  send_failed: code('send', 'Send failed'),
  send_not_triggered: code('send', 'Prompt not sent', NOTHING_SENT),
  send_unconfirmed: code('send', 'Send not confirmed'),
  send_refused: code('send', 'Send refused'),
  shared_chat_materialization_failed: code('send', 'Shared chat not continued'),
  // The run record could not take `unknown` before a gesture that can send,
  // so the gesture was not made (recordSendGesture).
  submission_not_recorded: code('send', 'Run record not saved'),
  dot_draft_conflict: code('send', 'Dot draft in the way'),
  dot_cursor_unavailable: code('send', 'Dot history unreadable'),
  dot_delivery_unconfirmed: code('send', 'Dot delivery unconfirmed'),
  invalid_dot_submission: code('send', 'Dot submission invalid'),
  dot_submission_transition_invalid: code('send', 'Dot submission out of order'),
  invalid_dot_cursor: code('send', 'Dot cursor invalid'),
  dot_message_too_large: code('send', 'Dot message too large'),
  // wait: the answer after an acknowledged send
  timeout_waiting_for_response: code('wait', 'Response timed out'),
  response_reconcile_timeout: code('wait', 'Response reconciliation timed out'),
  response_observation_deadline: code('wait', 'Response observation timed out'),
  provider_response_error: code('wait', 'Provider error'),
  image_not_generated: code('wait', 'No image generated'),
  // capture: reading the finished answer and its files from the page
  answer_capture_failed: code('capture', 'Answer not captured'),
  conversation_capture_timeout: code('capture', 'Capture timed out'),
  conversation_artifacts_unsupported: code('capture', 'Conversation artifacts unsupported'),
  image_download_failed: code('capture', 'Image not saved'),
  file_reader_error: code('capture', 'File not read'),
  // finalize: what http/** checks and writes after the provider answered
  completion_evidence_missing: code('finalize', 'Response not qualified as final'),
  research_output_incomplete: code('finalize', 'Research output incomplete'),
  image_output_missing: code('finalize', 'No image saved'),
  completion_receipt_missing_response: code('finalize', 'Response file missing'),
  completion_receipt_empty_response: code('finalize', 'Response file empty'),
  artifact_save_failed: code('finalize', 'Artifact not saved'),
  // A restart ended the run. Its step is always the one its last phase was
  // in, so the step here is never read.
  interrupted_by_restart: code('admission', 'Interrupted by restart')
});

// Which step each live phase belongs to. Every phase the producers and
// http/** write is here, and `retyping_prompt`, which older builds wrote.
const RUN_STEP_BY_PHASE = Object.freeze({
  queued: 'admission',
  resolving_tab: 'admission',
  preparing_context: 'admission',
  waiting_for_provider_slot: 'admission',
  provider_slot_acquired: 'admission',
  navigating_to_project: 'navigate',
  resuming_conversation: 'navigate',
  opening_shared_chat: 'navigate',
  opening_fresh_chat: 'navigate',
  waiting_for_ready: 'navigate',
  awaiting_user: 'navigate',
  blocked: 'navigate',
  activating_mode_intent: 'mode',
  mode_intent_confirmed: 'mode',
  activating_model_intent: 'mode',
  model_intent_confirmed: 'mode',
  activating_research_mode: 'mode',
  applying_mode: 'mode',
  discovering_options: 'mode',
  applying_picker: 'mode',
  picker_confirmed: 'mode',
  enabling_image_tool: 'mode',
  image_tool_confirmed: 'mode',
  uploading_files: 'send',
  typing_prompt: 'send',
  retyping_prompt: 'send',
  sending_prompt: 'send',
  sending: 'send',
  conversation_materialized: 'send',
  waiting_for_response: 'wait',
  reconciling_response: 'wait',
  waiting_past_deadline: 'wait',
  response_received: 'capture',
  verifying_response_mode: 'capture',
  response_mode_verified: 'capture',
  response_mode_unverified: 'capture',
  mode_intent_mismatch: 'capture',
  exporting_output: 'capture',
  saving_images: 'capture',
  capturing_transcript: 'capture',
  answer_captured: 'capture'
});

export function stepForRunPhase(phase) {
  const key = String(phase || '').trim();
  return Object.hasOwn(RUN_STEP_BY_PHASE, key) ? RUN_STEP_BY_PHASE[key] : null;
}

export function runFailureCode(value) {
  const key = String(value || '');
  return Object.hasOwn(RUN_FAILURE_CODES, key) ? RUN_FAILURE_CODES[key] : null;
}

// The strongest of the given submission states: not-submitted < unknown <
// submitted. Evidence only ever moves up, so a stop, an exception or a
// finalize never turns a seen acknowledgement back into `unknown`.
export function strongerSubmission(...states) {
  let best = 0;
  for (const state of states) best = Math.max(best, DOT_SUBMISSION_STATES.indexOf(state));
  return DOT_SUBMISSION_STATES[best];
}

// Monotonic 5-stage submission lifecycle owned by ProviderCore.
// Once an attempt reaches `dispatch_possible` synchronously before the send
// gesture, no error, stop, navigation, crash, or timeout may ever move it back
// to `not_submitted`.
export const SUBMISSION_STAGES = Object.freeze([
  'not_submitted',
  'dispatch_possible',
  'submission_observed',
  'answer_identified',
  'answer_qualified'
]);

export function strongerSubmissionStage(...stages) {
  let best = 0;
  for (const stage of stages) {
    const idx = SUBMISSION_STAGES.indexOf(stage);
    if (idx > best) best = idx;
  }
  return SUBMISSION_STAGES[best];
}

export function legacySubmissionFromStage(stage) {
  const idx = SUBMISSION_STAGES.indexOf(stage);
  if (idx <= 0) return 'not-submitted';
  if (idx === 1) return 'unknown';
  return 'submitted';
}

export function isRetrySafeToResend(attemptOrStage) {
  const stage = typeof attemptOrStage === 'string'
    ? attemptOrStage
    : attemptOrStage?.stage ?? null;
  if (stage !== null) return stage === 'not_submitted';
  const legacy = typeof attemptOrStage === 'object' ? attemptOrStage?.submission : null;
  return legacy === 'not-submitted';
}

export function createSubmissionAttempt({
  attemptId,
  scopedIdentity = null,
  documentUrl = null,
  preSendBaseline = null,
  confirmedPicker = null,
  preSendStopToken = null,
  step = 'navigate',
  recordSubmission = null,
  onStageChange = null
} = {}) {
  const attempt = {
    attemptId: String(attemptId || ''),
    scopedIdentity,
    documentUrl,
    preSendBaseline,
    confirmedPicker,
    preSendStopToken,
    sendReceipt: null,
    answerProof: null,
    completionEvidence: null,
    stage: 'not_submitted',
    step,
    submission: 'not-submitted',
    ...(typeof recordSubmission === 'function' ? { recordSubmission, recordedSubmission: 'not-submitted' } : {}),
    transitionTo(nextStage, details = null) {
      const next = strongerSubmissionStage(attempt.stage, nextStage);
      if (next !== attempt.stage) {
        attempt.stage = next;
        attempt.submission = strongerSubmission(attempt.submission, legacySubmissionFromStage(next));
        try { onStageChange?.(next, details, attempt); } catch {}
      }
      return attempt.stage;
    },
    async recordDispatchPossible(details = null) {
      await recordSendGesture(attempt);
      attempt.transitionTo('dispatch_possible', details);
      return attempt.stage;
    },
    recordSubmissionObserved(receipt = null) {
      if (receipt !== null) attempt.sendReceipt = receipt;
      recordSendAcknowledged(attempt);
      return attempt.transitionTo('submission_observed', receipt);
    },
    recordAnswerIdentified(turnProof = null) {
      if (turnProof !== null) attempt.answerProof = turnProof;
      recordSendAcknowledged(attempt);
      return attempt.transitionTo('answer_identified', turnProof);
    },
    recordAnswerQualified(evidence = null) {
      if (SUBMISSION_STAGES.indexOf(attempt.stage) < SUBMISSION_STAGES.indexOf('answer_identified')) {
        const err = new Error('completion_evidence_missing');
        err.code = 'completion_evidence_missing';
        err.data = { reason: 'answer_not_identified', stage: attempt.stage, attemptId: attempt.attemptId };
        throw stampRunFailure(err, attempt);
      }
      if (evidence !== null) attempt.completionEvidence = evidence;
      return attempt.transitionTo('answer_qualified', evidence);
    }
  };
  return attempt;
}

// One attempt's evidence, kept by the code that runs it: the step it is in,
// and what it knows about its prompt reaching the provider. A caller that
// keeps a run record passes `recordSubmission`, an async function that saves
// a submission state in that record, and the evidence is then saved there
// too (recordSendGesture, recordSendAcknowledged); `recordedSubmission` is
// the strongest state the attempt has sent to it.
export function freshRunAttempt(step = 'navigate', recordSubmission = null) {
  return {
    step,
    submission: 'not-submitted',
    ...(typeof recordSubmission === 'function' ? { recordSubmission, recordedSubmission: 'not-submitted' } : {})
  };
}

// `unknown` just before a gesture that can send, `submitted` once the page
// acknowledged one. It only moves up.
export function noteRunSubmission(attempt, state) {
  if (attempt) attempt.submission = strongerSubmission(attempt.submission, state);
}

// Called before every gesture that can send the prompt (a click, a submit, a
// key press). The run record must hold `unknown` before the first one, so a
// run cut off by a restart is never read as `not-submitted` after its prompt
// may have gone out. The write is awaited; if it fails this throws
// `submission_not_recorded` and the caller must not make the gesture. Once
// `unknown` is saved, later gestures of the attempt write nothing.
export async function recordSendGesture(attempt) {
  if (!attempt) return;
  if (typeof attempt.recordSubmission === 'function' && attempt.recordedSubmission === 'not-submitted') {
    try {
      await attempt.recordSubmission('unknown');
    } catch (cause) {
      const error = new Error('submission_not_recorded', { cause });
      error.data = { reason: originalCode(cause?.message || cause) || 'write_failed' };
      throw stampRunFailure(error, { step: 'send' });
    }
    attempt.recordedSubmission = 'unknown';
  }
  noteRunSubmission(attempt, 'unknown');
}

// Called once the page acknowledged a send. The write is not awaited and its
// failure is ignored: the prompt has reached the provider, the in-memory
// `submitted` reaches the run's finalize, and the run's write queue keeps the
// write ahead of that finalize. If it fails, a restart before that finalize
// finds the `unknown` saved before the gesture.
export function recordSendAcknowledged(attempt) {
  if (!attempt) return;
  noteRunSubmission(attempt, 'submitted');
  if (typeof attempt.recordSubmission !== 'function' || attempt.recordedSubmission === 'submitted') return;
  attempt.recordedSubmission = 'submitted';
  attempt.recordSubmission('submitted').catch(() => {});
}

// Marks an error (or an HTTP run) with the step it failed in and the
// submission evidence held when it failed; pass the attempt itself. The first
// step stamped stays, because the innermost code that ran the step stamps
// first.
export function stampRunFailure(target, { step = null, submission = null } = {}) {
  if (!target || typeof target !== 'object') return target;
  if (step && !target.failureStep) target.failureStep = step;
  if (submission) target.failureSubmission = strongerSubmission(target.failureSubmission, submission);
  return target;
}

function originalCode(value) {
  const text = redactForbiddenSecrets(String(value ?? '')).replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 160) : null;
}

// The failure record for one code. Its step is the one stamped where the code
// was raised, else the code's registered step; a code the registry does not
// know, raised where nothing stamped a step, has none.
export function runFailureFor({ code: value, step = null, submission = null } = {}) {
  const registered = runFailureCode(value);
  const stamped = RUN_STEPS.includes(step) ? step : null;
  const state = strongerSubmission(submission);
  if (registered) return { step: stamped || registered.step, code: String(value), submission: state };
  return {
    step: stamped,
    code: UNREGISTERED_RUN_FAILURE,
    submission: state,
    detail: originalCode(value)
  };
}

// The send evidence a run record saved: a Dot run's checkpoint, else the
// attempt's `submission`. Null when the record holds none.
export function savedRunSubmission(record) {
  const saved = record?.dotSubmission ? record.dotSubmission.state : record?.submission;
  return DOT_SUBMISSION_STATES.includes(saved) ? saved : null;
}

// The failure of a run that a restart found live. Its step is the one its
// last phase was in. Its submission is what its record saved: `not-submitted`
// until the first gesture that can send, `unknown` from just before it,
// `submitted` once the page acknowledged the send. A record with no saved
// evidence was written before the field existed, and records `unknown`, the
// state that makes no claim.
export function restartRunFailure(record = {}) {
  const phase = record?.phase ?? null;
  const step = stepForRunPhase(phase);
  const submission = savedRunSubmission(record) || 'unknown';
  if (!step) {
    return {
      step: null,
      code: UNREGISTERED_RUN_FAILURE,
      submission,
      detail: originalCode(`interrupted_by_restart phase=${phase ?? ''}`)
    };
  }
  return { step, code: 'interrupted_by_restart', submission };
}

// Reads a stored failure without throwing. A record whose step or code this
// build does not know reads as unregistered_failure, with what it held in
// `detail`; a submission state it does not know reads as `unknown`, the one
// state that makes no claim. Absent stays null: the reason was not recorded.
export function parseRunFailure(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const submission = DOT_SUBMISSION_STATES.includes(value.submission) ? value.submission : 'unknown';
  const step = RUN_STEPS.includes(value.step) ? value.step : null;
  if (step && runFailureCode(value.code)) return { step, code: value.code, submission };
  const unknownStep = value.step != null && !step;
  const held = value.code === UNREGISTERED_RUN_FAILURE
    ? originalCode(value.detail)
    : originalCode(unknownStep ? `${value.code ?? ''} step=${value.step}` : value.code);
  return { step, code: UNREGISTERED_RUN_FAILURE, submission, ...(held ? { detail: held } : {}) };
}

// A sentence saying nothing reached the provider, as outcome details write it.
const NOTHING_SENT_SENTENCE = /\s*(?:No prompt was sent|Nothing was sent)\./g;

// The one owner of what a failed run's outcome may claim about its prompt: a
// label flagged `nothingSent`, or a sentence saying nothing was sent, stays
// only when the attempt submitted nothing.
export function runFailureText(failure, { label, detail = null } = {}) {
  const registered = runFailureCode(failure?.code);
  const shown = label ?? (registered ? registered.label : 'Run failed');
  if (failure?.submission === 'not-submitted') return { label: shown, detail };
  return {
    label: registered?.nothingSent ? (failure?.submission === 'submitted' ? 'Failed after send' : 'Send not confirmed') : shown,
    detail: typeof detail === 'string' ? detail.replace(NOTHING_SENT_SENTENCE, '') : detail
  };
}

export function runFailureLabel(failure) {
  return runFailureText(failure).label;
}

// The one line an agent reads: `failure=<step>/<code> submission=<state>`.
export function runFailureLine(failure) {
  const parsed = parseRunFailure(failure);
  if (!parsed) return 'failure: not recorded (older run; its label may say no prompt was sent when one was)';
  const where = parsed.step ? `${parsed.step}/${parsed.code}` : parsed.code;
  return `failure=${where} submission=${parsed.submission}`;
}

// Failed runs by how well their failure is explained. `unregistered` is kept
// apart from `explained`; `notRecorded` are runs written before the record.
export function countRunFailures(runs = []) {
  const counts = { explained: 0, unregistered: 0, notRecorded: 0 };
  for (const run of runs) {
    if (!isFailedRunStatus(run?.status)) continue;
    const failure = parseRunFailure(run.failure);
    if (!failure) counts.notRecorded += 1;
    else if (failure.code === UNREGISTERED_RUN_FAILURE) counts.unregistered += 1;
    else counts.explained += 1;
  }
  return counts;
}
