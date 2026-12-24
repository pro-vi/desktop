import crypto from 'node:crypto';
import {
  assertSameDotBinding,
  derivedDotKey,
  dotConversationScope,
  initialDotSubmission,
  parseChatGptRecipient,
  parseDotBinding,
  parseDotCursor,
  parseDotMessageBatch,
  parseDotRunFields,
  parseDotSubmission,
  sameDotBinding
} from '../chatgpt-recipient.mjs';
import { positiveIntOr, requestSourceForBody } from './request-fields.mjs';
import { getTabMeta, runExclusive } from './tab-targets.mjs';
import { noteProviderReturned } from './run-outcomes.mjs';

// Sends and reads Dot messages on the tab bound to a Dot conversation.

export function createDotMessages({
  tabs, runStore, projectsReady, persistKeyMeta, getPersistedKeyMeta, unconfirmedRunTerminals,
  createRunRecord, patchRunRecord, outcomeFromError, durableRunFinalizeFromOutcome, setActiveQuery,
  scopesForListedTab, reserveOperationScopes, releaseOperationScopes, assertTabNotBusy, setLastOutcome,
  clearActiveQuery, assertProviderSendAllowed, withProviderSlot, getRunRecordOrThrow, hasPersistedKeyMeta,
  currentRevisionNotice
}) {
  const withDotTarget = async (body, operation, callback, { expectedBinding = null } = {}) => {
    await projectsReady;
    const recipient = parseChatGptRecipient({ kind: 'dot', ...(body.dotUrl ? { dotUrl: body.dotUrl } : {}) });
    const key = body.key || derivedDotKey(recipient.dotUrl);
    const saved = getPersistedKeyMeta(key);
    if (hasPersistedKeyMeta(key) && saved?.recipient?.kind !== 'dot') throw new Error('recipient_conflict');
    const cursor = body.after ? parseDotCursor(body.after) : null;
    if (expectedBinding) expectedBinding = parseDotBinding(expectedBinding);
    if (expectedBinding && saved?.dotBinding) assertSameDotBinding(expectedBinding, saved.dotBinding);
    if (expectedBinding && cursor) assertSameDotBinding(expectedBinding, cursor.binding);
    if (cursor && saved?.dotBinding) assertSameDotBinding(cursor.binding, saved.dotBinding);
    const op = { id: crypto.randomUUID(), kind: operation, source: requestSourceForBody(body), key, tabId: null, startedAt: Date.now(), phase: 'resolving_tab' };
    const heldScopes = new Set();
    reserveOperationScopes({ heldScopes, scopes: [`key:${key}`], operation: op });
    let tabId = null;
    let runCreated = false;
    try {
      tabId = await tabs.ensureTab({ key, vendorId: 'chatgpt', vendorName: 'ChatGPT', recipient, url: recipient.dotUrl || 'https://chatgpt.com/', show: false });
      op.tabId = tabId;
      assertTabNotBusy(tabId);
      reserveOperationScopes({ heldScopes, scopes: scopesForListedTab(tabId), operation: op, tabId });
      const controller = tabs.getControllerById(tabId);
      if (operation === 'send') {
        await createRunRecord({ ...op, status: 'running', vendorId: 'chatgpt', recipient, dotBinding: expectedBinding || saved?.dotBinding || null, dotSubmission: initialDotSubmission(), dotCursor: null, logicalRequest: { operation: 'dot-talk', ...body }, materializedReplay: { text: body.text } });
        runCreated = true;
        setActiveQuery(tabId, { ...op, recipient, vendorId: 'chatgpt' });
      }
      return await runExclusive(controller, async () => {
        if (operation === 'send') assertProviderSendAllowed(op.id);
        const binding = parseDotBinding(await controller.prepareDotEntry({ recipient, dotBinding: expectedBinding || saved?.dotBinding || cursor?.binding || null, timeoutMs: Math.min(body.timeoutMs || 30_000, 30_000) }));
        for (const expected of [expectedBinding, saved?.dotBinding, cursor?.binding]) {
          if (expected) assertSameDotBinding(expected, binding);
        }
        if (operation === 'send') {
          reserveOperationScopes({ heldScopes, scopes: [dotConversationScope(binding)], operation: op, tabId });
          await patchRunRecord(op.id, { dotBinding: binding });
        }
        await persistKeyMeta(key, { recipient: { kind: 'dot', dotUrl: binding.dotUrl }, dotBinding: binding });
        return await callback({ controller, binding, op, tabId, key, recipient });
      });
    } catch (error) {
      if (runCreated) {
        const submission = getRunRecordOrThrow(op.id).dotSubmission;
        const outcome = outcomeFromError(error, op);
        if (submission.state === 'submitted') {
          outcome.label = 'Dot message delivered';
          outcome.detail = 'The accepted message checkpoint is retained. Local observation ended without resubmission.';
        } else if (submission.state === 'unknown') {
          outcome.label = 'Dot delivery unconfirmed';
          outcome.detail = 'The recorded delivery checkpoint is retained. Do not resend automatically.';
        }
        try { await durableRunFinalizeFromOutcome(op.id, outcome); }
        catch {
          unconfirmedRunTerminals.add(op.id);
          error = new Error('run_status_unconfirmed');
          outcome.label = submission.state === 'submitted' ? 'Dot message delivered; run status unconfirmed' : 'Dot run status unconfirmed';
          outcome.detail = 'The last durable delivery checkpoint is retained.';
        }
        setLastOutcome(tabId, outcome);
        error.data = { ...(error.data || {}), runId: op.id, ...parseDotRunFields(runStore.get(op.id)) };
        error.runFailure = currentRevisionNotice();
      }
      throw error;
    } finally {
      if (runCreated && tabId) clearActiveQuery(tabId, op.id);
      releaseOperationScopes(heldScopes, op.id);
    }
  };

  const talkDotAction = async (body, expectedBinding = null) => await withDotTarget(body, 'send', async ({ controller, binding, op, tabId, key }) => {
    const recordDotSubmission = async (value) => {
      assertProviderSendAllowed(op.id);
      const next = parseDotSubmission(value);
      const current = parseDotSubmission(getRunRecordOrThrow(op.id).dotSubmission);
      if (!((current.state === 'not-submitted' && next.state === 'unknown') || (current.state === 'unknown' && next.state === 'submitted' && current.requestId === next.requestId))) throw new Error('dot_submission_transition_invalid');
      await patchRunRecord(op.id, { dotSubmission: next });
      assertProviderSendAllowed(op.id);
    };
    const recordDotCursor = async (cursor) => {
      assertSameDotBinding(binding, parseDotCursor(cursor).binding);
      await patchRunRecord(op.id, { dotCursor: cursor });
      assertProviderSendAllowed(op.id);
    };
    const tabMeta = getTabMeta(tabs, tabId);
    await withProviderSlot({ op, tabId, tabMeta, key, vendorId: 'chatgpt', mode: 'fail-fast' }, async () => {
      await controller.talkDot({ text: body.text, binding, timeoutMs: positiveIntOr(body.timeoutMs, 30_000, 30 * 60_000), recordDotSubmission, recordDotCursor });
      noteProviderReturned(op);
    });
    const observed = parseDotBinding(await controller.inspectDotBinding());
    const record = getRunRecordOrThrow(op.id);
    if (!sameDotBinding(observed, binding) || record.dotSubmission.state !== 'submitted' || !record.dotCursor) throw new Error('dot_delivery_unconfirmed');
    const outcome = { status: 'success', label: 'Dot message delivered', detail: 'The native outgoing message was accepted. Incoming messages are read separately.', conversationUrl: binding.dotUrl, kind: 'send', source: op.source, finishedAt: Date.now() };
    await durableRunFinalizeFromOutcome(op.id, outcome);
    setLastOutcome(tabId, outcome);
    return { ok: true, runId: op.id, tabId, key, ...parseDotRunFields(getRunRecordOrThrow(op.id)) };
  }, { expectedBinding });

  const readDotAction = async (body) => await withDotTarget(body, 'dot-read', async ({ controller, binding }) => parseDotMessageBatch(await controller.readDotMessages({ binding, after: body.after, limit: body.limit || 32, maxChars: body.maxChars || 20_000 })));

  return { withDotTarget, talkDotAction, readDotAction };
}
