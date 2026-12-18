import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as conversationIdentity from '../conversation-identity.mjs';
import { formatConversationIdentity, parseConversationIdentity } from '../conversation-identity.mjs';
import { chatgptLocation, isValidProfileScopeId } from '../providers/chatgpt/location.mjs';
import { createPrivateLibraryBlobStore } from '../library-blob-store.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { createTranscriptReadService } from '../transcript-read.mjs';
import { createTranscriptStore } from '../transcript-store.mjs';
import { createTranscriptSyncService } from '../transcript-sync.mjs';

function makeCapture({ conversationUrl, userText, assistantText, msgPrefix }) {
  const rawTurns = [
    { ordinal: 0, providerMessageId: `${msgPrefix}-u1`, role: 'user', text: userText },
    { ordinal: 1, providerMessageId: `${msgPrefix}-a1`, role: 'assistant', text: assistantText }
  ];
  return {
    status: 'complete',
    conversationUrl,
    capturedAt: '2026-12-17T07:15:00.000Z',
    rawTurns,
    evidence: {
      topBoundary: true,
      bottomBoundary: true,
      orderedWindowStitching: true,
      scrollPasses: 0,
      windowCount: 1,
      messageCount: rawTurns.length,
      providerIdCount: rawTurns.length,
      byteCount: rawTurns.reduce((sum, turn) =>
        sum + Buffer.byteLength(turn.role) + Buffer.byteLength(turn.text) + Buffer.byteLength(turn.providerMessageId), 0)
    }
  };
}

test('cross-account isolation: Kimi .ai and .com sharing equal conversation id stay isolated across resolve, sync, read, restart, and forget', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-cross-kimi-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true }));

  const locAi = locationFromConversationUrl('https://www.kimi.ai/chat/shared-id-99');
  const locCom = locationFromConversationUrl('https://www.kimi.com/chat/shared-id-99');

  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  const service = createTranscriptSyncService({
    store,
    blobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: {
      async captureOwnedSource(source) {
        if (source.identity.profileScopeId.endsWith(':kimi-ai')) {
          return makeCapture({
            conversationUrl: locAi.conversationUrl,
            userText: 'Prompt on Kimi AI international account',
            assistantText: 'Reply from Kimi AI account',
            msgPrefix: 'ai'
          });
        }
        return makeCapture({
          conversationUrl: locCom.conversationUrl,
          userText: 'Prompt on Kimi COM mainland account',
          assistantText: 'Reply from Kimi COM account',
          msgPrefix: 'com'
        });
      }
    }
  });

  // Resolve both conversations via automatic tracking — they share the exact
  // providerConversationId ("shared-id-99") and MUST become two distinct sources.
  const resAi = await service.resolveSource({ key: 'kimi-ai-key', location: locAi });
  const resCom = await service.resolveSource({ key: 'kimi-com-key', location: locCom });

  assert.equal(resAi.status, 'resolved');
  assert.equal(resAi.created, true);
  assert.equal(resCom.status, 'resolved');
  assert.equal(resCom.created, true);
  assert.notEqual(resAi.source.id, resCom.source.id);
  assert.equal(formatConversationIdentity(resAi.source.identity), 'kimi/profile-main:kimi-ai/shared-id-99');
  assert.equal(formatConversationIdentity(resCom.source.identity), 'kimi/profile-main:kimi-com/shared-id-99');

  // Re-resolving each returns its own source without aliasing.
  const againAi = await service.resolveSource({ key: 'kimi-ai-key', location: locAi });
  const againCom = await service.resolveSource({ key: 'kimi-com-key', location: locCom });
  assert.equal(againAi.source.id, resAi.source.id);
  assert.equal(againCom.source.id, resCom.source.id);

  // Sync both and verify each snapshot holds only its own account's content.
  const syncAi = await service.sync(resAi.source.id);
  const syncCom = await service.sync(resCom.source.id);
  assert.equal(syncAi.status, 'complete');
  assert.equal(syncCom.status, 'complete');
  assert.notEqual(syncAi.outcome.snapshot.contentHash, syncCom.outcome.snapshot.contentHash);

  // Restart with fresh store + read service and verify reads stay isolated.
  const restartedBlobs = createPrivateLibraryBlobStore({ stateDir });
  const restartedStore = createTranscriptStore({ stateDir, blobs: restartedBlobs });
  const reader = createTranscriptReadService({ sources: restartedStore, blobs: restartedBlobs });

  const readAi = await reader.get({ identity: resAi.source.identity });
  const readCom = await reader.get({ identity: resCom.source.identity });
  assert.equal(readAi.structuredTurns[1].text, 'Reply from Kimi AI account');
  assert.equal(readCom.structuredTurns[1].text, 'Reply from Kimi COM account');

  // Forget .ai source and verify .com source remains completely intact across a restart.
  await service.forget(resAi.source.id);
  const afterForgetStore = createTranscriptStore({ stateDir, blobs: restartedBlobs });
  const remaining = await afterForgetStore.list();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, resCom.source.id);
  const afterForgetReader = createTranscriptReadService({ sources: afterForgetStore, blobs: restartedBlobs });
  const stillCom = await afterForgetReader.get({ identity: resCom.source.identity });
  assert.equal(stillCom.structuredTurns[1].text, 'Reply from Kimi COM account');
});

test('cross-account isolation: Gemini /app/ and /u/1/app/ sharing equal conversation id stay isolated and reject cross-slot captures', async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-cross-gemini-'));
  t.after(async () => await fs.rm(stateDir, { recursive: true, force: true }));

  const loc0 = locationFromConversationUrl('https://gemini.google.com/app/0123456789abcdef');
  const loc1 = locationFromConversationUrl('https://gemini.google.com/u/1/app/0123456789abcdef');

  let corruptSlotOnCapture = false;
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs });
  const service = createTranscriptSyncService({
    store,
    blobs,
    providerTabOperations: createProviderTabOperationLeases(),
    capture: {
      async captureOwnedSource(source) {
        if (corruptSlotOnCapture) {
          // Return slot 1's URL while syncing slot 0 — must be rejected as snapshot/identity mismatch!
          return makeCapture({
            conversationUrl: loc1.conversationUrl,
            userText: 'Wrong account prompt',
            assistantText: 'Wrong account reply',
            msgPrefix: 'wrong'
          });
        }
        const isSlot1 = source.identity.profileScopeId.endsWith(':acct-1');
        return makeCapture({
          conversationUrl: isSlot1 ? loc1.conversationUrl : loc0.conversationUrl,
          userText: isSlot1 ? 'Gemini slot 1 prompt' : 'Gemini slot 0 prompt',
          assistantText: isSlot1 ? 'Gemini slot 1 reply' : 'Gemini slot 0 reply',
          msgPrefix: isSlot1 ? 'g1' : 'g0'
        });
      }
    }
  });

  const res0 = await service.resolveSource({ key: 'gem-0', location: loc0 });
  const res1 = await service.resolveSource({ key: 'gem-1', location: loc1 });
  assert.notEqual(res0.source.id, res1.source.id);
  assert.equal(formatConversationIdentity(res0.source.identity), 'gemini/profile-main:acct-0/0123456789abcdef');
  assert.equal(formatConversationIdentity(res1.source.identity), 'gemini/profile-main:acct-1/0123456789abcdef');

  const sync0 = await service.sync(res0.source.id);
  const sync1 = await service.sync(res1.source.id);
  assert.equal(sync0.status, 'complete');
  assert.equal(sync1.status, 'complete');

  const reader = createTranscriptReadService({ sources: store, blobs });
  assert.equal((await reader.get({ identity: res0.source.identity })).structuredTurns[1].text, 'Gemini slot 0 reply');
  assert.equal((await reader.get({ identity: res1.source.identity })).structuredTurns[1].text, 'Gemini slot 1 reply');

  // If a browser capture returns another account slot's URL, publication fails closed.
  corruptSlotOnCapture = true;
  const badSync = await service.sync(res0.source.id);
  assert.equal(badSync.status, 'failed');
  assert.equal(badSync.source.latestLiveSnapshot.hash, sync0.outcome.snapshot.hash);
});

test('cross-account isolation: ChatGPT rejects foreign scope suffixes and conversation-identity exposes canonical names only', () => {
  assert.equal(typeof isValidProfileScopeId, 'function');
  assert.equal(chatgptLocation.isValidProfileScopeId, isValidProfileScopeId);

  assert.equal(isValidProfileScopeId('profile-main'), true);
  assert.equal(isValidProfileScopeId('personal'), true);
  for (const foreignScope of [
    'profile-main:acct-0',
    'profile-main:acct-1',
    'profile-main:kimi-ai',
    'profile-main:kimi-com'
  ]) {
    assert.equal(isValidProfileScopeId(foreignScope), false, `ChatGPT must reject foreign scope ${foreignScope}`);
    assert.throws(
      () => parseConversationIdentity({
        provider: 'chatgpt',
        profileScopeId: foreignScope,
        providerConversationId: 'thread-1'
      }),
      /invalid_profile_scope_id/
    );
  }

  const validChatGpt = parseConversationIdentity({
    provider: 'chatgpt',
    profileScopeId: 'work-profile',
    providerConversationId: 'thread-1'
  });
  assert.equal(formatConversationIdentity(validChatGpt), 'chatgpt/work-profile/thread-1');

  for (const removedAlias of [
    'CHATGPT_CONVERSATION_ID_PATTERN',
    'parseChatGptConversationId',
    'canonicalIdentityKey',
    'identitiesEqual'
  ]) {
    assert.equal(
      Object.hasOwn(conversationIdentity, removedAlias),
      false,
      `duplicate alias ${removedAlias} should not be exported from conversation-identity.mjs`
    );
  }
});
