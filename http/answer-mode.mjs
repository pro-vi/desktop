import {
  fallbackModelForEvidence,
  modeIntentForResponseModeEvidence,
  modeShortfall,
  responseModeEvidenceForMessage
} from '../chatgpt-response-mode.mjs';
import { normalizeChatGptModeIntent } from '../chatgpt-mode-intent.mjs';
import { trimOrNull } from './request-fields.mjs';
import { parseModeReadFailures } from '../run-store.mjs';

// Compares the mode and model an answer used with the ones the run asked for.

export const assertConfirmedModelIntent = ({ modelIntent, activeQuery }) => {
  const targetIntent = trimOrNull(modelIntent);
  if (!targetIntent) return;
  if (activeQuery?.pickerConfirmation?.confirmed === true) return;
  const provenance = activeQuery?.modelIntentProvenance || null;
  const provenanceIntent = trimOrNull(
    provenance?.requestedIntent || provenance?.targetIntent || provenance?.activeIntent
  );
  if (provenance?.confirmed === true && provenanceIntent && provenanceIntent.toLowerCase() === targetIntent.toLowerCase()) return;
  const err = new Error('model_intent_activation_failed');
  err.data = {
    reason: 'model_intent_unconfirmed_after_query',
    targetIntent,
    state: {
      phase: activeQuery?.phase || null,
      modelIntentProvenance: provenance
    }
  };
  throw err;
};

export const queryUsageForResult = ({ result, conversationUrl, modeIntent = null, modelIntent = null, activeQuery = null } = {}) => {
  const resultMeta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
  const modelProvenance = activeQuery?.modelIntentProvenance || null;
  const responseModeEvidence = responseModeEvidenceForMessage(resultMeta.responseModeEvidence, { conversationUrl, providerMessageId: resultMeta.providerMessageId });
  const modeUsed = modeIntentForResponseModeEvidence(responseModeEvidence);
  const modelUsed = trimOrNull(
    fallbackModelForEvidence(responseModeEvidence) ||
      resultMeta.modelUsed ||
      resultMeta.actualModelIntent ||
      resultMeta.confirmedPicker?.model ||
      activeQuery?.pickerConfirmation?.model ||
      modelProvenance?.activeIntent ||
      (modelIntent ? modelProvenance?.requestedIntent || modelIntent : null)
  );
  const targetIntent = normalizeChatGptModeIntent(modeIntent, { fallback: null });
  const degradedFrom = modeShortfall(targetIntent, responseModeEvidence);
  const modeVerification = responseModeEvidence && modeUsed ? 'observed' : resultMeta.modeVerification != null || resultMeta.responseModeEvidence != null ? 'unverified' : null;
  return {
    modeIntent: normalizeChatGptModeIntent(modeIntent, { fallback: null }),
    modelIntent: trimOrNull(modelIntent),
    modeUsed,
    modelUsed,
    degradedFrom,
    responseModeEvidence,
    modeVerification,
    // Only the evidence check against the served conversation URL is added
    // here; every other reason comes from the controller, and a result
    // carrying none gets `response_metadata_unavailable`.
    modeVerificationReason: modeVerification !== 'unverified'
      ? null
      : !responseModeEvidence && resultMeta.responseModeEvidence != null
        ? 'evidence_identity_mismatch'
        : resultMeta.modeVerificationReason ?? 'response_metadata_unavailable',
    modeReadFailures: parseModeReadFailures(resultMeta.modeReadFailures)
  };
};

// The fields a read of an answer's mode decides. metadata.json, the run's
// outputManifest, the query result and a recheck's update all take them from
// here, so a field added once reaches every one of them.
export const modeFieldsFromUsage = (usage) => ({
  modeUsed: usage.modeUsed || null,
  degradedFrom: usage.degradedFrom || null,
  responseModeEvidence: usage.responseModeEvidence,
  modeVerification: usage.modeVerification,
  modeVerificationReason: usage.modeVerificationReason,
  ...(usage.modeReadFailures ? { modeReadFailures: usage.modeReadFailures } : {})
});

export const assertNoModeDowngrade = ({ modeIntent, result, conversationUrl, outputManifest } = {}) => {
  const targetIntent = normalizeChatGptModeIntent(modeIntent, { fallback: null });
  if (!targetIntent) return;
  const meta = result?.meta && typeof result.meta === 'object' ? result.meta : {};
  const evidence = responseModeEvidenceForMessage(meta.responseModeEvidence, { conversationUrl, providerMessageId: meta.providerMessageId });
  const modeUsed = modeIntentForResponseModeEvidence(evidence);
  if (!modeUsed || modeUsed === targetIntent) return;
  const err = new Error('mode_intent_activation_failed');
  err.data = {
    reason: 'mode_intent_downgrade_detected',
    targetIntent,
    conversationUrl,
    outputManifest,
    state: {
      activeIntent: modeUsed,
      actualMode: {
        intent: modeUsed,
        label: meta.actualModeLabel || null,
        source: 'response_metadata',
        modelSlug: evidence.resolvedModelSlug || evidence.modelSlug,
        ...(evidence.thinkingEffort ? { thinkingEffort: evidence.thinkingEffort } : {})
      }
    }
  };
  throw err;
};
