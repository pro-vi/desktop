import { normalizeChatGptModeIntent } from '../chatgpt-mode-intent.mjs';
import { parseResponseDebug, parseResponseRecovery } from '../run-store.mjs';
import {
  runFailureFor,
  runFailureLabel,
  runFailureText,
  savedRunSubmission,
  stampRunFailure,
  strongerSubmission
} from '../run-failure.mjs';
import { hiddenWindowNote, PROVIDER_ERRORS } from '../provider-errors.mjs';
import { redactForbiddenSecrets, sanitizeErrorPayload } from '../privacy-projection.mjs';
import { answerWarnings, trimPreview } from '../run-lifecycle.mjs';
import { trimOrNull } from './request-fields.mjs';

// Turns a run's result or error into the outcome its record and tab show.

// The tools that send a new prompt to a chat, for sentences that tell a caller to use one.
export const RUN_TOOLS = 'agentify_query, agentify_research or agentify_image_gen';

// A reconcile timeout with a changed page means the answer likely rendered but
// was not recognised; an unchanged page means nothing new arrived. The detail
// string is the only line most callers read, so it carries that distinction.
export function reconcileTimeoutDetail(debug) {
  const base = 'No complete new assistant turn was available before the service hard deadline.';
  if (!debug || debug.pageTextChanged !== true) return base;
  const before = Number.isFinite(debug.preSendPageTextChars) ? debug.preSendPageTextChars : null;
  const now = Number.isFinite(debug.pageTextChars) ? debug.pageTextChars : null;
  const growth = before !== null && now !== null ? ` from ${before} to ${now} chars` : '';
  const count = Number.isFinite(debug.count) ? debug.count : 'unknown';
  return `The page text changed after send${growth} but no complete assistant turn was recognised before the service hard deadline (assistant nodes: ${count}).`;
}

function stagingMismatchDetail(firstDifference) {
  const base = 'The composer text did not match the requested prompt';
  if (!firstDifference) return `${base}. No prompt was sent.`;
  const where = firstDifference.expected
    ? `${firstDifference.line ? `on line ${firstDifference.line}, ` : ''}starting at ${JSON.stringify(firstDifference.expected)}`
    : 'because the composer held extra text after it';
  return `${base} ${where}. No prompt was sent.`;
}

// promptStaging keeps counts and positions only; `detail` quotes the prompt where the texts differ.
export function stagingFailureFields(data, failure = null) {
  const diff = data?.firstDifference;
  const detail = stagingMismatchDetail(diff);
  return {
    detail: failure ? runFailureText(failure, { detail }).detail : detail,
    promptStaging: data
      ? { expectedChars: data.expectedChars, stagedChars: data.stagedChars, firstDifference: diff ? { at: diff.at, line: diff.line } : null }
      : null
  };
}

export const blockedLabelForKind = (kind) => {
  if (kind === 'login') return 'Needs sign-in';
  if (kind === 'captcha') return 'Needs CAPTCHA';
  if (kind === 'blocked') return 'Access blocked';
  if (kind === 'ui') return 'Needs page ready';
  return 'Needs attention';
};

// The provider call returned, so its send was acknowledged; whatever fails
// after this fails while the HTTP service finalizes the run.
export const noteProviderReturned = (op) => stampRunFailure(op, { step: 'finalize', submission: 'submitted' });

const errorOutcome = (error, op, failure) => {
  const message = String(error?.message || 'error');
  const detail = sanitizeErrorPayload(error).data ?? null;
  const safeAttachmentDebug = error?.attachmentDebug
    ? (sanitizeErrorPayload({ code: 'attachment_debug', data: { state: error.attachmentDebug } }).data?.state ?? null)
    : null;
  const base = {
    source: op?.source || 'http',
    kind: op?.kind || 'query',
    finishedAt: Date.now(),
    durationMs: Math.max(0, Date.now() - Number(op?.startedAt || Date.now())),
    failure,
    // The code's registered label; a branch below that names its own wins.
    label: runFailureLabel(failure),
    ...(safeAttachmentDebug ? { attachmentDebug: safeAttachmentDebug } : {})
  };
  if (message === 'query_aborted') {
    return {
      ...base,
      status: 'stopped',
      detail: 'Break-glass stop requested.'
    };
  }
  if (message === 'provider_slot_cancelled') {
    return {
      ...base,
      status: 'stopped',
      detail: 'Queued run was stopped before a provider slot opened.'
    };
  }
  if (message === 'timeout_waiting_for_navigation') {
    return {
      ...base,
      status: 'error',
      detail: 'The provider tab did not finish navigation before its deadline.'
    };
  }
  if (message === 'project_unavailable') {
    return {
      ...base,
      status: 'error',
      detail: `ChatGPT refused the project (HTTP ${detail?.status}) for the signed-in account. No prompt was sent. Send the prompt in a new request with another projectUrl, or change defaultProjectUrl first if the project came from there.`
    };
  }
  // The other cause of a scope mismatch before Send is an account name without its
  // number or site, which another place does not repair.
  if (message === 'run_location_mismatch' || (message === 'conversation_scope_mismatch' &&
    failure.submission === 'not-submitted' && !/^(missing|foreign)_/.test(detail?.reason || ''))) {
    return {
      ...base,
      status: 'error',
      detail: `When the prompt was due, the tab was not on the requested chat, project or new-chat page, or not in the requested account. No prompt was sent. If the chat or project is gone, send the prompt somewhere else in a new request (${RUN_TOOLS}).`
    };
  }
  if (message === 'timeout_waiting_for_prompt') {
    const kind = String(detail?.kind || '').trim() || 'blocked';
    return {
      ...base,
      status: 'blocked',
      label: blockedLabelForKind(kind),
      detail: kind === 'login'
        ? 'Timed out waiting for sign-in in the provider window; the run ended. Sign in, then retry.'
        : kind === 'captcha'
          ? 'Timed out waiting for CAPTCHA or human verification; the run ended. Complete it, then retry.'
          : 'Timed out waiting for the page to become ready; the run ended. Check the provider tab, then retry.',
      blocked: true,
      blockedKind: kind
    };
  }
  if (message === 'timeout_waiting_for_response') {
    return {
      ...base,
      status: 'error',
      detail: 'The provider did not finish responding in time.',
      conversationUrl: detail?.conversationUrl || null
    };
  }
  if (message === 'response_reconcile_timeout') {
    return {
      ...base,
      status: 'error',
      detail: reconcileTimeoutDetail(parseResponseDebug(detail?.responseDebug)),
      conversationUrl: detail?.conversationUrl || null,
      responseDebug: parseResponseDebug(detail?.responseDebug),
      recovery: parseResponseRecovery(detail?.recovery)
    };
  }
  if (message === 'attachment_upload_failed') {
    return {
      ...base,
      status: 'error',
      label: detail?.reason === 'renderer_exception' ? 'Attachment failed' : 'Attachment rejected',
      detail: detail?.reason === 'renderer_exception'
        ? 'The attachment could not be prepared in the browser before send.'
        : detail?.detail ? `The provider rejected the attachment: ${detail.detail}` : 'The provider rejected the attachment before send.',
      attachmentDebug: safeAttachmentDebug || detail || null
    };
  }
  if (message === 'attachment_upload_stalled') {
    return {
      ...base,
      status: 'error',
      detail: detail?.pendingText ? `Attachment never finished uploading: ${detail.pendingText}` : 'Attachment never finished uploading.',
      attachmentDebug: safeAttachmentDebug || detail || null
    };
  }
  if (Object.hasOwn(PROVIDER_ERRORS, message)) {
    const known = PROVIDER_ERRORS[message];
    return {
      ...base,
      status: 'error',
      detail: known.detail(detail),
      ...(detail?.stage ? { failureStage: detail.stage } : {}),
      ...(detail?.conversationUrl ? { conversationUrl: detail.conversationUrl } : {}),
      ...(known.attachment ? { attachmentDebug: detail || null } : {}),
      // The answer's text, or why the full-size download failed.
      ...(known.imageDebug ? { imageDebug: detail || null } : {})
    };
  }
  if (message === 'missing_staged_prompt') {
    return {
      ...base,
      status: 'error',
      detail: 'The prompt never appeared in the active composer.'
    };
  }
  if (message === 'prompt_focus_failed') {
    return {
      ...base,
      status: 'error',
      detail: 'The composer could not receive typing input. No prompt was sent.'
    };
  }
  if (message === 'prompt_staging_failed') {
    return {
      ...base,
      status: 'error',
      ...stagingFailureFields(detail)
    };
  }
  if (message === 'send_not_triggered') {
    return {
      ...base,
      status: 'error',
      detail: failure.submission === 'not-submitted'
        ? 'The send action was never issued. No prompt was sent.'
        : 'The send action was issued, and the provider UI never acknowledged it. The prompt may have reached the provider: check the conversation before sending again.',
      sendDebug: detail?.sendDebug || null
    };
  }
  if (message === 'composer_submit_disabled') {
    return {
      ...base,
      status: 'error',
      detail: 'Send stayed disabled, usually because an attachment never finished uploading. No prompt was sent.'
    };
  }
  if (message === 'submission_not_recorded') {
    return {
      ...base,
      status: 'error',
      detail: `The run record could not be saved before the send${detail?.reason ? ` (${detail.reason})` : ''}, so the send action was not issued. No prompt was sent.`
    };
  }
  if (message === 'rate_limited') {
    return {
      ...base,
      status: 'error',
      detail: detail?.reason ? `Governor blocked this run (${detail.reason}).` : 'Governor blocked this run.'
    };
  }
  if (message === 'tab_busy') {
    return {
      ...base,
      status: 'error',
      detail: 'Another run is already active on this tab.'
    };
  }
  if (message === 'research_requires_chatgpt') {
    return {
      ...base,
      status: 'error',
      detail: 'Research runs only support ChatGPT in this build.'
    };
  }
  if (message === 'research_mode_activation_failed') {
    const triggerAction = detail?.trigger?.action ? String(detail.trigger.action) : null;
    const triggerLabel = detail?.trigger?.label ? trimPreview(detail.trigger.label, 60) : null;
    const stateMenuOpen = typeof detail?.state?.menuOpen === 'boolean' ? detail.state.menuOpen : null;
    const stateDialog = detail?.state?.dialogText ? trimPreview(detail.state.dialogText, 80) : null;
    const stateComposerHint = Array.isArray(detail?.state?.composerHints) && detail.state.composerHints.length
      ? trimPreview(detail.state.composerHints.join(' | '), 100)
      : null;
    const debugSuffix = [triggerAction, triggerLabel, stateMenuOpen === null ? null : `menuOpen=${stateMenuOpen}`, stateDialog, stateComposerHint]
      .filter(Boolean)
      .join('; ');
    return {
      ...base,
      status: 'error',
      detail: detail?.reason
        ? `ChatGPT Deep Research could not be activated: ${detail.reason}${debugSuffix ? ` (${debugSuffix})` : ''}`
        : 'ChatGPT Deep Research could not be activated on this tab.'
    };
  }
  if (message === 'chat_surface_activation_failed') {
    // Name why a ChatGPT surface (Chat or unified Work under ChatGPT mode) was
    // not confirmed and what the page showed, so a changed page can be told
    // apart from a Codex or legacy Composer-mode Work page.
    const why = [
      detail?.reason || 'chat_surface_unconfirmed',
      detail?.state?.mode ? `mode=${trimPreview(detail.state.mode, 40)}` : null,
      detail?.state?.composerLabel ? `composer=${trimPreview(detail.state.composerLabel, 80)}` : null,
      Array.isArray(detail?.attempts) && detail.attempts.length
        ? `attempts=${trimPreview(detail.attempts.map((item) => `${item.action}:${item.label || ''}`).join(' | '), 200)}`
        : null
    ].filter(Boolean).join('; ');
    return {
      ...base,
      status: 'error',
      detail: `Agentify sends only on a ChatGPT surface (Chat or unified Work under ChatGPT mode, not Codex or legacy Composer-mode Work). Use a ChatGPT conversation or start a new one. (${why})`
    };
  }
  if (message === 'mode_intent_activation_failed') {
    const targetIntent = detail?.targetIntent ? String(detail.targetIntent) : null;
    const activeIntent = detail?.state?.activeIntent ? String(detail.state.activeIntent) : null;
    if (detail?.reason === 'mode_intent_downgrade_detected') {
      const savedAnswer = detail.outputManifest?.responsePath ? ' The answer was saved.' : '';
      return {
        ...base,
        status: 'error',
        label: 'ChatGPT mode downgraded',
        detail: targetIntent && activeIntent
          ? `ChatGPT mode intent requested ${targetIntent}, but the completed response used ${activeIntent}.${savedAnswer}`
          : `ChatGPT completed the response in a different mode than requested.${savedAnswer}`,
        conversationUrl: detail.conversationUrl || null,
        modeUsed: activeIntent,
        degradedFrom: { modeIntent: targetIntent },
        outputManifest: detail.outputManifest || null
      };
    }
    const label = detail?.state?.label ? trimPreview(detail.state.label, 60) : null;
    const stateMenuOpen = typeof detail?.state?.menuOpen === 'boolean' ? detail.state.menuOpen : null;
    const stateMenuText = detail?.state?.menuText ? trimPreview(detail.state.menuText, 80) : null;
    const attempts = Array.isArray(detail?.attempts) && detail.attempts.length
      ? `attempts=${trimPreview(detail.attempts.map((item) => `${item.action}:${item.label || ''}`).join(' | '), 500)}`
      : null;
    const composerHints = Array.isArray(detail?.state?.composerHints) && detail.state.composerHints.length
      ? trimPreview(detail.state.composerHints.join(' | '), 100)
      : null;
    const debugSuffix = [targetIntent ? `target=${targetIntent}` : null, activeIntent ? `active=${activeIntent}` : null, label, stateMenuOpen === null ? null : `menuOpen=${stateMenuOpen}`, stateMenuText, attempts, composerHints]
      .filter(Boolean)
      .join('; ');
    return {
      ...base,
      status: 'error',
      ...(detail?.stage ? { failureStage: detail.stage } : {}),
      ...(detail?.modeIntentProvenance ? { modeIntentProvenance: detail.modeIntentProvenance } : {}),
      detail: detail?.reason
        ? `ChatGPT mode intent could not be confirmed before send: ${detail.reason}${debugSuffix ? ` (${debugSuffix})` : ''}`
        : 'ChatGPT mode intent could not be confirmed before send.'
    };
  }
  if (message === 'model_intent_activation_failed') {
    const targetIntent = detail?.targetIntent ? String(detail.targetIntent) : null;
    const activeIntent = detail?.state?.activeIntent ? String(detail.state.activeIntent) : null;
    const label = detail?.state?.label ? trimPreview(detail.state.label, 60) : null;
    const stateMenuOpen = typeof detail?.state?.menuOpen === 'boolean' ? detail.state.menuOpen : null;
    const stateMenuText = detail?.state?.menuText ? trimPreview(detail.state.menuText, 180) : null;
    const optionHints = Array.isArray(detail?.state?.optionHints) && detail.state.optionHints.length
      ? `options=${trimPreview(detail.state.optionHints.join(' | '), 160)}`
      : null;
    const configureHints = Array.isArray(detail?.state?.configureHints) && detail.state.configureHints.length
      ? `configure=${trimPreview(detail.state.configureHints.join(' | '), 160)}`
      : null;
    const versionDropdownHints = Array.isArray(detail?.state?.versionDropdownHints) && detail.state.versionDropdownHints.length
      ? `version=${trimPreview(detail.state.versionDropdownHints.join(' | '), 180)}`
      : null;
    const attempts = Array.isArray(detail?.attempts) && detail.attempts.length
      ? `attempts=${trimPreview(detail.attempts.map((item) => `${item.action}:${item.label || ''}`).join(' | '), 500)}`
      : null;
    const composerHints = Array.isArray(detail?.state?.composerHints) && detail.state.composerHints.length
      ? trimPreview(detail.state.composerHints.join(' | '), 100)
      : null;
    const debugSuffix = [targetIntent ? `target=${targetIntent}` : null, activeIntent ? `active=${activeIntent}` : null, label, stateMenuOpen === null ? null : `menuOpen=${stateMenuOpen}`, stateMenuText, optionHints, configureHints, versionDropdownHints, attempts, composerHints]
      .filter(Boolean)
      .join('; ');
    return {
      ...base,
      status: 'error',
      // The check after an answer arrives (assertConfirmedModelIntent) also
      // throws this, with no stage: its prompt was sent.
      ...(detail?.stage ? { failureStage: detail.stage } : {}),
      ...(detail?.modelIntentProvenance ? { modelIntentProvenance: detail.modelIntentProvenance } : {}),
      detail: detail?.reason
        ? `ChatGPT model intent could not be confirmed before send: ${detail.reason}${debugSuffix ? ` (${debugSuffix})` : ''}`
        : 'ChatGPT model intent could not be confirmed before send.'
    };
  }
  if (message === 'research_output_incomplete') {
    return {
      ...base,
      status: 'error',
      detail: detail?.reason === 'completion_evidence_missing'
        ? 'Deep Research never showed its native completion marker, so the captured surface stayed progress and was not saved as the report.'
        : detail?.preview
          ? `Deep Research finished, but the captured output still looked like placeholder UI text: ${detail.preview}`
          : 'Deep Research finished, but the final report could not be captured cleanly.',
      conversationUrl: detail?.conversationUrl || null
    };
  }
  if (message === 'image_output_missing') {
    return {
      ...base,
      status: 'error',
      detail: 'The image answer finished, but no image file was saved, so the run has no output.'
    };
  }
  if (message === 'completion_evidence_missing') {
    return {
      ...base,
      status: 'error',
      detail: detail?.preview
        ? `The captured surface was never qualified as final output, so nothing was saved: ${detail.preview}`
        : 'The captured surface was never qualified as final output, so nothing was saved.'
    };
  }
  if (
    message === 'picker_confirmation_failed' ||
    message === 'model_intent_unsupported' ||
    message === 'effort_intent_unsupported' ||
    message === 'picker_intent_ambiguous' ||
    message === 'surface_incompatible_with_model' ||
    message === 'fast_toggle_unsupported'
  ) {
    const parts = [
      detail?.axis ? `axis=${detail.axis}` : null,
      detail?.reason ? `reason=${detail.reason}` : null,
      detail?.requested !== undefined && detail?.requested !== null ? `requested=${detail.requested}` : null,
      detail?.expected !== undefined && detail?.expected !== null ? `expected=${detail.expected}` : null,
      detail?.observed !== undefined && detail?.observed !== null ? `observed=${detail.observed}` : null,
      detail?.model ? `model=${detail.model}` : null
    ].filter(Boolean);
    const summary = parts.length ? `${message} (${parts.join(', ')})` : message;
    const hint = hiddenWindowNote(detail);
    return {
      ...base,
      status: 'error',
      detail: hint ? summary + '.' + hint : summary
    };
  }
  return {
    ...base,
    status: 'error',
    detail: message
  };
};

// Delivery and mode checks report on a saved answer, never fail
// it; the label is the one line every read path shows, so it carries each
// notice. Another mode than the requested one reaches a success only through a
// later mode recheck; a fallback model marks one when it completes.
export const successLabel = (answer) => {
  const warnings = answerWarnings(answer);
  const notices = [];
  if (warnings.promptDeliveryIncomplete) notices.push('prompt incomplete');
  if (warnings.modeUnverified) notices.push('mode unverified');
  if (warnings.modeDowngraded) notices.push('mode downgraded');
  if (warnings.sourcesIncomplete) notices.push('sources incomplete');
  return `Response received${notices.length ? ` (${notices.join('; ')})` : ''}`;
};

export const successOutcomeForResult = ({ result, op, conversationUrl, outputManifest = null, completionReceipt = null }) => {
  const now = Date.now();
  const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
  const modeUsage = Object.hasOwn(outputManifest || {}, 'modeUsed') ? outputManifest : meta;
  return {
    status: 'success',
    label: successLabel({ promptDelivery: meta.promptDelivery, modeVerification: modeUsage.modeVerification, degradedFrom: modeUsage.degradedFrom, captureNotes: meta.captureNotes }),
    detail: result?.text ? trimPreview(result.text, 180) : 'The provider returned a response.',
    conversationUrl: conversationUrl || null,
    source: op?.source || 'http',
    kind: op?.kind || 'query',
    finishedAt: now,
    durationMs: Math.max(0, now - Number(op?.startedAt || now)),
    modeUsed: normalizeChatGptModeIntent(modeUsage.modeUsed || modeUsage.actualModeIntent, { fallback: null }),
    modelUsed: outputManifest?.modelUsed || trimOrNull(meta.modelUsed || meta.actualModelIntent || meta.confirmedPicker?.model),
    degradedFrom: modeUsage.degradedFrom && typeof modeUsage.degradedFrom === 'object' ? modeUsage.degradedFrom : null,
    recovery: parseResponseRecovery(result?.recovery),
    outputManifest: outputManifest || null,
    completionReceipt,
    promptDelivery: meta.promptDelivery && typeof meta.promptDelivery === 'object' ? meta.promptDelivery : null,
    ...(meta.sendDebug?.proUsageWarning ? { sendDebug: { proUsageWarning: meta.sendDebug.proUsageWarning } } : {})
  };
};

export function createRunOutcomes({ runRecordForId }) {
  // The failure record of a run that ends on this error. Its step is the one
  // stamped where the error was raised (by the controller or engine step that
  // ran, or `finalize` once the provider answered), else the code's
  // registered step. Its submission is the strongest evidence the attempt
  // holds, in memory or saved in its run record.
  const runFailureForError = (error, op) => runFailureFor({
    code: String(error?.message || 'error'),
    step: error?.failureStep || op?.failureStep || null,
    submission: strongerSubmission(error?.failureSubmission, op?.failureSubmission, savedRunSubmission(runRecordForId(op?.id)))
  });

  const outcomeFromError = (error, op) => {
    const failure = runFailureForError(error, op);
    const outcome = errorOutcome(error, op, failure);
    const text = runFailureText(failure, outcome);
    return {
      ...outcome,
      ...text,
      detail: typeof text.detail === 'string' ? redactForbiddenSecrets(text.detail) : text.detail
    };
  };

  return { outcomeFromError };
}
