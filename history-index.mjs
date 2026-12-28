import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:buffer';
import { artifactsIndexPath, tabArtifactsDir } from './artifact-store.mjs';
import { sameConversationIdentity } from './conversation-identity.mjs';
import { parseTranscriptSnapshot, createPrivateLibraryBlobStore } from './library-blob-store.mjs';
import { createTranscriptStore } from './transcript-store.mjs';
import { renderTranscript } from './transcript-contract.mjs';
import { pairedAssistantTurns, turnFilesState } from './transcript-query.mjs';
import { assertNoForbiddenSecrets, checkedHistoryText } from './privacy-projection.mjs';
import { inspectHistoryArchive, readerWriter, sourceFiles } from './history-export.mjs';
import { decodeJson, sha256 } from './history-export-contract.mjs';
import { parseChatGptEntryTarget } from './providers/chatgpt/location.mjs';
import reader from './ui/history-reader.cjs';

function requireMatch(condition) {
  if (!condition) throw Error('archive_invalid');
}

function privateText(bytes) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  return checkedHistoryText(text);
}

// Each occurrence retains its own provenance, order and reply, even when
// repeated snapshots share all the text of a conversation.
function collection() {
  const texts = [], entries = [], byText = new Map();
  let units = 0;
  function add(fields, text) {
    let index = byText.get(text);
    if (index === undefined) {
      units += text.length;
      if (units > constants.MAX_STRING_LENGTH) throw Error('index_too_large');
      index = texts.length;
      byText.set(text, index);
      texts.push(text);
    }
    const entry = { ...fields, text: index };
    entries.push(entry);
    return entry;
  }
  return { texts, entries, add };
}

function addSnapshot(output, chat, source, bytes, assets, latest) {
  const ref = source.snapshot;
  const snapshot = parseTranscriptSnapshot(decodeJson(bytes, { inspect: true }));
  const { snapshotHash, contentHash, capturedAt, identity, origin, turns } = snapshot;
  requireMatch(sameConversationIdentity(identity, chat.identity) && ref.snapshotHash === snapshotHash &&
    ref.contentHash === contentHash && ref.capturedAt === capturedAt && sha256(Buffer.from(renderTranscript(snapshot))) === ref.text.sha256);
  const address = reader.address(origin.conversationUrl);
  requireMatch(!address || address.id === identity.providerConversationId);
  if (source.kind === 'import') {
    requireMatch(origin.kind === 'chatgpt-export' && origin.importId === source.importId &&
      (source.raw.reason ? !source.project :
        origin.rawRecord.hash === source.raw.sha256 && origin.rawRecord.byteLength === source.raw.bytes));
  } else requireMatch(origin.kind === 'live-capture');
  const project = source.kind === 'import' ? source.project : address?.project;
  const base = { chat: identity.providerConversationId, project, kind: 'snapshot',
    version: snapshotHash, capturedAt, ...(latest && { latest: true }) };
  const incomplete = [];
  const hits = new Map();
  for (const turn of turns) {
    const { role, turnId, ordinal } = turn;
    hits.set(turn, output.entries.length);
    const state = snapshot.observation?.filesStateByTurn[turnId];
    if (state === 'enumeration_unverified' || state === 'partial_unavailable') incomplete.push({ turnId, state });
    const filesState = turnFilesState(turn, snapshot.observation?.filesStateByTurn);
    output.add({ ...base, role, turnId, ordinal, filesState }, turn.text);
    for (const file of [...(turn.attachments ?? []), ...(turn.artifacts ?? [])]) {
      const asset = assets.get(file.fileKey);
      requireMatch(asset && asset.turnId === turnId && asset.snapshotHash === snapshotHash);
      if (!asset.file.reason && file.bytes != null) requireMatch(asset.file.bytes === file.bytes);
      assets.delete(file.fileKey);
      output.add({ ...base, turnId, ordinal, role: 'file', fileKey: file.fileKey, ownership: file.ownership,
        member: asset.file }, file.name || '');
    }
  }
  for (const [index, turn] of turns.entries()) {
    if (turn.role !== 'user') continue;
    const replies = pairedAssistantTurns(turns, index).map(reply => hits.get(reply));
    if (replies.length) output.entries[hits.get(turn)].replies = replies;
    for (let j = 1; j < replies.length; j++) output.entries[replies[j - 1]].nextReply = replies[j];
  }
  requireMatch(assets.size === 0 && isDeepStrictEqual(incomplete, ref.incompleteFiles ?? []));
}

async function fromArchive(options, output) {
  let profileScopeId, gaps, chats;
  const runs = [], snapshots = new Set(), fragments = new Map();
  const withheld = new Set();
  let indexedSnapshots = 0;
  await inspectHistoryArchive(options, data => {
    profileScopeId = data.profileScopeId;
    gaps = data.counts.gaps;
    chats = data.chats.length;
    const inspect = new Map();
    for (const chat of data.chats) {
      const assets = new Map();
      for (const ref of chat.sources) {
        if (ref.kind !== 'asset') continue;
        if (!assets.has(ref.snapshotHash)) assets.set(ref.snapshotHash, new Map());
        const version = assets.get(ref.snapshotHash);
        requireMatch(!version.has(ref.fileKey));
        version.set(ref.fileKey, ref);
      }
      const seen = new Map();
      const latest = chat.sources.find(ref => ref.kind === 'tracked' && ref.latest)?.snapshot?.snapshotHash;
      for (const ref of chat.sources) {
        if (ref.kind === 'run') {
          runs.push({ chat: chat.identity.providerConversationId, ref });
          for (const member of [ref.promptPrefix, ref.request, ref.answer]) {
            if (member?.path) inspect.set(member.path, body => fragments.set(member.path, privateText(body)));
          }
        }
        const snapshot = ref.snapshot;
        if (!snapshot?.original) continue;
        const key = snapshot.original.path;
        if (seen.has(key)) {
          requireMatch(isDeepStrictEqual(seen.get(key), snapshot));
          continue;
        }
        requireMatch(!inspect.has(key) && !snapshots.has(snapshot.snapshotHash));
        seen.set(key, snapshot);
        snapshots.add(snapshot.snapshotHash);
        inspect.set(key, body => {
          addSnapshot(output, chat, ref, body, assets.get(snapshot.snapshotHash) ?? new Map(),
            latest === snapshot.snapshotHash);
          indexedSnapshots++;
        });
      }
    }
    // An older archive can contain a member the current privacy policy
    // withholds. Verify its bytes and omit it before adding any of its text.
    for (const [name, accept] of inspect) {
      inspect.set(name, body => {
        try { accept(body); }
        catch (error) {
          if (error.code !== 'privacy_projection_forbidden') throw error;
          withheld.add(name);
        }
      });
    }
    return inspect;
  });
  let savedRuns = 0;
  for (const { chat, ref } of runs) {
    const base = { chat, project: ref.project, kind: 'run', version: ref.runId, capturedAt: ref.capturedAt,
      scopeInferred: ref.scopeInferred, warnings: ref.warnings };
    const first = output.entries.length;
    if (fragments.has(ref.promptPrefix?.path)) output.add({ ...base, role: 'prefix' }, fragments.get(ref.promptPrefix.path));
    const missingReply = withheld.has(ref.answer.path) ? 'withheld' : ref.answer.reason;
    const request = fragments.has(ref.request?.path) && output.add({ ...base, role: 'user', missingReply },
      fragments.get(ref.request.path));
    if (fragments.has(ref.answer.path)) {
      if (request) request.replies = [output.entries.length];
      output.add({ ...base, role: 'assistant' }, fragments.get(ref.answer.path));
    }
    if (output.entries.length !== first) savedRuns++;
  }
  return { archive: path.basename(path.dirname(options.manifestPath)), profileScopeId, chats, gaps,
    snapshots: indexedSnapshots, runs: savedRuns, withheldMembers: withheld.size, completeness: 'unknown' };
}

// A rendered transcript has no reliable turn framing, scope or deletion
// lifetime. Never attach one to a profile, even on an exact chat ID match.
async function fromReads({ stateDir, inputs, signal }, output) {
  const blobs = createPrivateLibraryBlobStore({ stateDir });
  const state = await createTranscriptStore({ stateDir, blobs }).readInventory(inputs.readJson);
  if (!state.hasState) throw Error('unavailable');
  const blocked = new Set([...state.deleted, ...state.sources.filter(s => !s.enabled)]
    .filter(s => s.identity.provider === 'chatgpt').map(s => s.identity.providerConversationId));
  const ledger = await inputs.read(artifactsIndexPath(stateDir), { privateMode: false, maxBytes: Number.MAX_SAFE_INTEGER });
  const lines = new TextDecoder('utf-8', { fatal: true }).decode(ledger).split('\n');
  const records = [], ids = new Set(), paths = new Set(), conflicts = new Set();
  const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
  const artifactId = new RegExp('^' + uuid + '$');
  const artifactName = new RegExp('^conversation-transcript-' + uuid + '\\.md$');
  let skipped = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    const row = decodeJson(Buffer.from(line));
    for (const [set, key] of [[ids, row.id], [paths, row.path]]) {
      if (set.has(key)) conflicts.add(key);
      set.add(key);
    }
    if (row.source === 'agentify_read_conversation' && row.kind === 'transcript' && row.vendorId === 'chatgpt') {
      records.push(row);
    }
  }
  const chats = new Set();
  // Registration resolves the path. Resolve the state root only, then
  // check each directory below it without following links.
  const canonical = await realpath(stateDir);
  for (const row of records) {
    signal?.throwIfAborted();
    const { id, meta, path: file, name, tabId, tabKey, vendorId } = row;
    const route = reader.address(meta?.servedUrl);
    let text;
    try {
      requireMatch(route?.id && !blocked.has(route.id) && !conflicts.has(id) && !conflicts.has(file) &&
        parseChatGptEntryTarget(meta.servedUrl)?.kind === 'canonical-conversation' &&
        typeof id === 'string' && artifactId.test(id) && typeof tabId === 'string' && tabId &&
        (tabKey === null || typeof tabKey === 'string') && typeof name === 'string' &&
        artifactName.test(name) &&
        row.mime === 'text/markdown' && meta.role === 'conversation_transcript' &&
        typeof meta.sha256 === 'string' && /^[a-f0-9]{64}$/.test(meta.sha256) &&
        typeof row.savedAt === 'string' && new Date(row.savedAt).toISOString() === row.savedAt &&
        file === path.join(tabArtifactsDir({ stateDir: canonical, tabId, tabKey, vendorId }), name));
      const local = path.join(tabArtifactsDir({ stateDir, tabId, tabKey, vendorId }), name);
      const bytes = await inputs.read(local, { privateMode: false, ownerOnly: true, maxBytes: Number.MAX_SAFE_INTEGER });
      requireMatch(bytes.length && sha256(bytes) === meta.sha256);
      text = privateText(bytes);
    } catch (error) {
      if (error.message === 'source_changed') throw error;
      signal?.throwIfAborted();
      skipped++;
      continue;
    }
    output.add({ chat: route.id, project: route.project, kind: 'rendered', version: id,
      sha256: meta.sha256, savedAt: row.savedAt }, text);
    chats.add(route.id);
  }
  return { profileScopeId: null, chats: chats.size, reads: output.entries.length, skipped, completeness: 'unknown' };
}

export async function indexHistory({ stateDir, signal, source }) {
  const inputs = sourceFiles(stateDir, signal);
  const output = collection();
  const info = source === '--reads'
    ? await fromReads({ inputs, stateDir, signal }, output)
    : await fromArchive({ stateDir, signal, manifestPath: source }, output);
  const { texts, entries } = output;
  const data = { kind: 'agentify-history-index', info, texts, entries };
  assertNoForbiddenSecrets(data, { maxDepth: Infinity });
  let bytes;
  try { bytes = Buffer.from(JSON.stringify(data)); }
  catch (error) {
    if (error instanceof RangeError) throw Error('index_too_large');
    throw error;
  }
  const publish = await readerWriter({ stateDir, inputs }, signal, 'history-indexes');
  const indexPath = await publish(bytes, 'json');
  return { status: 'ready', indexPath, ...info, entries: entries.length, texts: texts.length };
}
