import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createTranscriptStore } from '../../transcript-store.mjs';
import { createRunStore, runRecordPath } from '../../run-store.mjs';
import { createConversationCatalogStore } from '../../conversation-catalog-store.mjs';
import { createConversationCatalogService } from '../../conversation-catalog-sync.mjs';
import { createChatGptExportReader } from '../../chatgpt-export-reader.mjs';
import { createElectronExportImportGrants } from '../../export-import-grants.mjs';
import { buildZip } from './zip-archive.mjs';
import { createTurnFileDescriptor } from '../../conversation-artifact-contract.mjs';
import { createLocalArtifactIndex } from '../../local-artifact-index.mjs';
import { createPrivateLibraryBlobStore, makeTranscriptSnapshotV2 } from '../../library-blob-store.mjs';
import { normalizeLiveCaptureV2 } from '../../transcript-contract.mjs';
import { locationFromConversationUrl } from '../../providers/chatgpt/location.mjs';
import { identityFromOwnedLocation } from '../../conversation-identity.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const url = id => 'https://chatgpt.com/c/' + id;
export const prompt = 'private sentinel\nfirst line 🦊';
export const answer = '保留换行\nprivate last turn';

export function historyFixture(stateDir, options = {}) {
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const store = createTranscriptStore({ stateDir, blobs, ...options });
  async function register(id = 'thread', scope = 'profile-main') {
    const location = locationFromConversationUrl(url(id));
    return store.register({
      identity: identityFromOwnedLocation(scope, location), label: 'private title', tags: [],
      key: scope + '-' + id, target: { kind: 'owned-conversation', location }
    });
  }
  async function capture(source, texts = [prompt, answer], prepare = () => {}) {
    const rawTurns = texts.map((text, index) => ({
      text, role: index % 2 ? 'assistant' : 'user', providerMessageId: 'message-' + index
    }));
    const { identity } = source;
    const input = {
      identity, capturedAt: '2026-12-20T00:00:00.000Z',
      origin: {
        kind: 'live-capture', conversationUrl: url(identity.providerConversationId),
        captureEvidence: {
          topBoundary: true, bottomBoundary: true, orderedWindowStitching: true,
          scrollPasses: 1, windowCount: 1, messageCount: texts.length, providerIdCount: texts.length,
          byteCount: rawTurns.reduce((sum, turn) => sum + Buffer.byteLength(turn.text + turn.role + turn.providerMessageId), 0)
        }
      }
    };
    prepare(input, rawTurns);
    const normalizedTranscript = normalizeLiveCaptureV2({ identity, rawTurns });
    const snapshot = makeTranscriptSnapshotV2({ ...input, normalizedTranscript });
    const attempt = await store.beginAttempt(source.id);
    const ref = await blobs.putSnapshot(snapshot);
    await store.commitComplete(attempt.id, ref, ref.contentHash);
    return { ref, file: blobs.pathFor(ref), rawTurns, snapshot };
  }
  return { stateDir, store, blobs, register, capture };
}

export async function saveRun(f, id, {
  thread = 'thread', receiptId = thread, kind = 'query', text = answer, request = prompt,
  scope, transcript, archived = false, warnings = false
} = {}) {
  const store = createRunStore(f.stateDir);
  await store.load();
  const responsePath = path.join(f.stateDir, 'artifacts', id + '.md');
  await fs.mkdir(path.dirname(responsePath), { recursive: true });
  await fs.writeFile(responsePath, text);
  await store.create({
    id, kind, status: 'running', vendorId: 'chatgpt',
    logicalRequest: { prompt: request, ...(scope !== undefined && { profileScopeId: scope }) },
    materializedReplay: { prompt: 'replay must stay out' }, promptPreview: 'never export preview'
  });
  await store.finalize(id, {
    status: 'success', conversationUrl: url(thread),
    completionReceipt: {
      version: 1, kind: kind === 'query' ? 'assistant-response' : 'research-report',
      responsePath, responseSha256: hash(text), capturedAt: 42, conversationUrl: url(receiptId)
    },
    outputManifest: { transcript, ...(warnings && { modeVerification: 'unverified', captureNotes: { sourcesComplete: false } }) }
  });
  if (archived) await store.archive(id);
  return { store, responsePath, file: runRecordPath(f.stateDir, id) };
}

export function record(id, text = 'older branch') {
  const node = (key, role, content, parent, children) => ({
    id: key, parent, children, message: {
      id: key, author: { role }, content: { content_type: 'text', parts: [content] }
    }
  });
  return {
    id, title: 'private title', current_node: 'a', create_time: 1,
    mapping: {
      u: node('u', 'user', prompt, null, ['a', 'b']),
      a: node('a', 'assistant', text, 'u', []),
      b: node('b', 'assistant', 'alternate reply kept only in raw', 'u', [])
    }
  };
}

export async function importZip(f, records, { numbered = false, profileScopeId = 'profile-main', method = 'deflate' } = {}) {
  const raw = records.map(item => JSON.stringify(item, null, 2));
  const bytes = buildZip(numbered
    ? raw.map((data, index) => ({
        name: 'personal/conversations/conversations-' + String(index).padStart(3, '0') + '.json',
        data: '[' + data + ']', method
      })).reverse()
    : [{ name: 'conversations.json', data: '[' + raw.join(',\n') + ']', method }]);
  const archive = path.join(f.stateDir, hash(bytes) + '.zip');
  await fs.writeFile(archive, bytes, { mode: 0o600 });
  const grants = createElectronExportImportGrants({ dialog: {
    showOpenDialog: async () => ({ canceled: false, filePaths: [archive] })
  } });
  const store = createConversationCatalogStore({ stateDir: f.stateDir, blobs: f.blobs });
  const service = createConversationCatalogService({
    store, blobs: f.blobs, grants, exportReader: createChatGptExportReader(),
    routeVerifier: { verify: async () => assert.fail('unexpected route verification') }
  });
  try {
    const { grant } = await grants.request({ profileScopeId });
    const outcome = await service.importExport({ profileScopeId, grantId: grant.grantId });
    assert.ok(['partial', 'complete'].includes(outcome.status), outcome.reason);
    return { store, outcome, raw: raw.map(text => Buffer.from(text)), archive, bytes };
  } finally {
    await grants.closeAll();
  }
}

export function attachment(source, index, bytes, image = false) {
  return createTurnFileDescriptor({
    identity: source.identity, turnId: 'provider:message-' + (image ? 1 : 0),
    ownership: image ? 'assistant-artifact' : 'user-attachment', occurrenceWithinMessage: index,
    kind: image ? 'image' : 'file', name: 'private repeated name', bytes
  });
}

export async function registerFile(f, s, descriptor, bytes, changes = {}) {
  const index = createLocalArtifactIndex({ stateDir: f.stateDir });
  const file = path.join(f.stateDir, 'artifacts', descriptor.fileKey);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
  await index.recordDownload({
    fileKey: descriptor.fileKey, identity: s.identity, path: file,
    localArtifactId: 'asset-local', name: descriptor.name, kind: descriptor.kind,
    bytes: bytes.length, sha256: hash(bytes), ...changes
  });
  return { index, file };
}
