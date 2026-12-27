import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import {
  LIBRARY_LOCAL_ID_PATTERN, formatConversationIdentity, identityFromOwnedLocation, parseProfileScopeId, sameConversationIdentity
} from './conversation-identity.mjs';
import { locationFromConversationUrl } from './provider-location.mjs';
import { artifactsRoot } from './artifact-store.mjs';
import { createLocalArtifactIndex } from './local-artifact-index.mjs';
import { assertWithin } from './path-containment.mjs';
import { savedRunEvidence, storedRunFiles } from './run-store.mjs';
import { verifiedAnswer } from './http/saved-runs.mjs';
import { createConversationCatalogStore } from './conversation-catalog-store.mjs';
import { archiveRecordIdentity } from './chatgpt-export-reader.mjs';
import { createPrivateLibraryBlobStore } from './library-blob-store.mjs';
import { privateFileSystem as disk } from './private-filesystem.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { renderTranscript } from './transcript-contract.mjs';
import { canIssueSourceId, createTranscriptStore } from './transcript-store.mjs';
import {
  buildManifest, decodeJson, encode, failure, hasSnapshotEvidence, memberFor, resultFor, sha256
} from './history-export-contract.mjs';

class ExportError extends Error {}
const fail = reason => { throw new ExportError(reason); };
const fileStamp = stat => [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, stat.mode, stat.nlink].join('/');

async function hashFile(handle, signal, output) {
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
    hash.update(chunk);
    if (output) {
      try { await output.writeFile(chunk, { signal }); }
      catch { fail('io'); }
    }
  }
  return hash.digest('hex');
}

// Pin failed observations too. A missing payload that appears during the
// export changes the inventory just as much as a replacement does.
function sourceFiles(stateDir, signal) {
  const observations = new Map();
  let runs;
  // Blob readers translate filesystem errors. Keep a change fatal even when
  // the store maps it to an ordinary unavailable member.
  let changed = false;
  function rejectChange() {
    changed = true;
    fail('source_changed');
  }
  async function observe(file, options, consume) {
    signal?.throwIfAborted();
    const old = observations.get(file);
    let revision;
    let fingerprint;
    let result;
    let error;
    try {
      result = await disk.withStoredFile(file, { ...options, boundaryPath: stateDir }, async (handle, stat) => {
        const { digest, value } = await consume(handle, stat);
        revision = fileStamp(stat);
        fingerprint = digest;
        return value;
      });
    } catch (cause) {
      if (cause instanceof ExportError) throw cause;
      if (cause.code === 'private_file_changed') rejectChange();
      revision = undefined;
      fingerprint = 'error/' + cause.code;
      error = cause;
    }
    if (old && (old.revision !== revision || old.fingerprint !== fingerprint)) rejectChange();
    if (!old) observations.set(file, { revision, fingerprint, options });
    if (error) throw error;
    return result;
  }

  const read = (file, options = {}) => observe(file, options, async (handle, stat) => {
    const value = await handle.readFile({ signal });
    if (value.length !== stat.size) rejectChange();
    return { digest: sha256(value), value };
  });
  const readJson = async (file, maxBytes) => {
    try {
      return decodeJson(await read(file, { maxBytes }));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
  async function compareContents(file, options) {
    try {
      await observe(file, options, async handle => ({ digest: await hashFile(handle, signal) }));
    } catch (error) {
      if (error instanceof ExportError) throw error;
      // observe already compared the original error with this one.
    }
  }
  async function recheck() {
    if (changed) rejectChange();
    const selected = [...observations].reverse();
    for (const [file, { options }] of selected) await compareContents(file, options);

    // The last digest marks the cutoff. An earlier file may have changed
    // while we hashed a later one. Confirm all revisions across that point.
    for (const [file, { options, revision }] of selected) {
      signal?.throwIfAborted();
      if (revision === undefined) await compareContents(file, options);
      else {
        const stat = await disk.statStoredFile(file, { ...options, boundaryPath: stateDir }).catch(rejectChange);
        if (fileStamp(stat) !== revision) rejectChange();
      }
    }
    if (runs) {
      const current = await storedRunFiles(stateDir).catch(rejectChange);
      if (JSON.stringify(runs) !== JSON.stringify(current)) rejectChange();
    }
    signal?.throwIfAborted();
  }
  async function stream(file, member, output) {
    return observe(file, { privateMode: false, maxBytes: member.bytes }, async (handle, stat) => {
      const digest = await hashFile(handle, signal, output);
      return { digest, value: digest === member.sha256 && stat.size === member.bytes };
    });
  }
  return { read, readJson, recheck, stream, listRuns: async () => runs = await storedRunFiles(stateDir) };
}

function problem(error) {
  if (error instanceof ExportError) throw error;
  if (error.message === 'run_answer_changed') return { reason: 'changed' };
  if (error.code === 'privacy_projection_forbidden') return { reason: 'withheld' };
  if (error.code === 'ENOENT' || error.code === 'library_blob_not_found') return { reason: 'missing' };
  if (error.code === 'library_blob_schema_unsupported') return { reason: 'unsupported' };
  return { reason: 'invalid' };
}

async function directory(directoryPath, { create = false, privateMode = true } = {}) {
  if (create) {
    try { await fs.mkdir(directoryPath, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  const stat = await fs.lstat(directoryPath);
  if (!stat.isDirectory() || (privateMode && ((stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.()))) {
    fail('unsafe_storage');
  }
  return stat;
}

async function checkNames(root, members) {
  const entries = await fs.readdir(root);
  if (entries.length !== 2 || !entries.includes('manifest.json') || !entries.includes('members')) fail('archive_invalid');
  const names = await fs.readdir(path.join(root, 'members'));
  if (names.length !== members.size || names.some(name => !members.has('members/' + name))) fail('archive_invalid');
}

async function checkRevisions(root, revisions, signal) {
  for (const [name, expected] of revisions) {
    signal?.throwIfAborted();
    const stat = await fs.lstat(path.join(root, name)).catch(() => fail('archive_invalid'));
    if (fileStamp(stat) !== expected) fail('archive_invalid');
  }
}

async function checkTree(root, stateDir, manifest, signal, written) {
  await directory(root);
  await directory(path.join(root, 'members'));
  const revisions = written ?? new Map();
  const read = (name, maxBytes, consume) => disk.withStoredFile(path.join(root, name), {
    boundaryPath: stateDir, maxBytes
  }, (handle, stat) => {
    const revision = fileStamp(stat);
    if (written && written.get(name) !== revision) fail('archive_invalid');
    if (!written) revisions.set(name, revision);
    return consume(handle, stat);
  });

  const bytes = await read('manifest.json', manifest.bytes.length, handle => handle.readFile({ signal }));
  if (!bytes.equals(manifest.bytes)) fail('archive_invalid');
  for (const [name, member] of manifest.members) {
    signal?.throwIfAborted();
    const hash = await read(name, member.bytes, (handle, stat) => stat.size === member.bytes && hashFile(handle, signal));
    if (hash !== member.sha256) fail('archive_invalid');
  }
  const result = resultFor(bytes, path.join(root, 'manifest.json'));
  // Staging has a later revision check, after the sources are rechecked.
  if (!written) await checkRevisions(root, revisions, signal);
  await checkNames(root, manifest.members);
  signal?.throwIfAborted();
  return result;
}

async function stageCopy(stateDir, profileScopeId, signal) {
  const exportsDir = path.join(stateDir, 'history-exports');
  const parent = path.join(exportsDir, sha256(encode(['chatgpt', profileScopeId])));
  const root = await directory(stateDir, { privateMode: false });
  for (const dir of [exportsDir, parent]) {
    if ((await directory(dir, { create: true })).dev !== root.dev) fail('unsafe_storage');
    await disk.syncDirectory(path.dirname(dir), { required: true });
  }
  const staging = await fs.mkdtemp(path.join(parent, '.stage-'));
  const own = await directory(staging);
  const files = path.join(staging, 'members');
  const members = await directory(files, { create: true });
  const written = new Map();

  async function checkStage() {
    for (const [dir, original] of [[staging, own], [files, members]]) {
      const current = await directory(dir);
      if (current.dev !== original.dev || current.ino !== original.ino) fail('unsafe_storage');
    }
  }

  async function stageFile(name, writeContents) {
    await checkStage();
    const handle = await fs.open(path.join(staging, name), 'wx', 0o600);
    try {
      const gap = await writeContents(handle);
      if (!gap) await handle.sync();
      return gap;
    } finally {
      try { written.set(name, fileStamp(await handle.stat())); }
      finally { await handle.close(); }
    }
  }

  async function removeOwnFile(name) {
    const file = path.join(staging, name);
    const stat = await fs.lstat(file);
    if (fileStamp(stat) !== written.get(name)) return;
    await fs.unlink(file);
    written.delete(name);
  }

  async function writeBinary(inputs, file, member) {
    async function transfer(output) {
      try {
        if (!await inputs.stream(file, member, output)) return { reason: 'changed' };
      } catch (error) {
        return error.code === 'private_file_size_limit' ? { reason: 'changed' } : problem(error);
      }
    }
    if (written.has(member.path)) return await transfer() ?? member;
    const gap = await stageFile(member.path, transfer);
    if (gap) {
      await checkStage();
      await removeOwnFile(member.path);
    } else {
      const target = path.join(staging, member.path);
      const digest = await disk.withStoredFile(target, { boundaryPath: stateDir, maxBytes: member.bytes },
        handle => hashFile(handle, signal));
      if (digest !== member.sha256) fail('archive_invalid');
    }
    return gap ?? member;
  }

  async function write(type, bytes) {
    signal?.throwIfAborted();
    const member = memberFor(type, sha256(bytes), bytes.length);
    if (!written.has(member.path)) {
      const file = path.join(staging, member.path);
      await stageFile(member.path, handle => handle.writeFile(bytes, { signal }));
      const actual = await disk.readPrivateFile(file, { boundaryPath: stateDir, maxBytes: bytes.length });
      if (!bytes.equals(actual)) fail('archive_invalid');
    }
    return member;
  }

  async function publish(manifest, recheck) {
    const target = path.join(parent, sha256(manifest.bytes));
    await checkStage();
    await disk.syncDirectory(files, { required: true });
    await stageFile('manifest.json', handle => handle.writeFile(manifest.bytes, { signal }));
    await disk.syncDirectory(staging, { required: true });
    await checkTree(staging, stateDir, manifest, signal, written);
    await recheck();
    await checkStage();
    await checkRevisions(staging, written, signal);
    await checkNames(staging, manifest.members);
    signal?.throwIfAborted();
    const kind = await disk.pathKind(target, { boundaryPath: stateDir });
    if (kind === 'missing') {
      signal?.throwIfAborted();
      try {
        await fs.rename(staging, target);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    } else if (kind !== 'directory') {
      fail('archive_invalid');
    }
    // A prior writer can lose its acknowledgement between rename and sync.
    await disk.syncDirectory(parent, { required: true });
    try {
      return await checkTree(target, stateDir, manifest, signal);
    } catch {
      fail('archive_invalid');
    }
  }

  async function discard() {
    if (await disk.pathKind(files, { boundaryPath: stateDir }) !== 'directory') return;
    await checkStage();
    for (const name of written.keys()) await removeOwnFile(name);
    await fs.rmdir(files);
    await fs.rmdir(staging);
  }
  return { write, writeBinary, publish, discard };
}

async function copyAsset(ctx, chat, descriptor) {
  const registration = ctx.downloads[descriptor.fileKey];
  if (!registration) return { reason: 'missing' };
  const key = formatConversationIdentity(chat.identity);
  if (registration.identityKey !== key || registration.kind !== descriptor.kind) return { reason: 'invalid' };
  // Registrations have no lifetime. A stale entry can survive a failed
  // cleanup and match exactly the same turn when tracking starts again.
  if (ctx.forgotten.has(key) || registration.bytes === null || !registration.sha256) return { reason: 'incomplete' };
  if (descriptor.bytes !== null && registration.bytes !== descriptor.bytes) return { reason: 'changed' };
  if (ctx.copiedFiles.has(registration)) return ctx.copiedFiles.get(registration);
  let file;
  try { file = artifactPath(ctx.stateDir, registration.path); }
  catch { return { reason: 'invalid' }; }
  const member = memberFor('bin', registration.sha256, registration.bytes);
  const result = await (await ctx.getStage()).writeBinary(ctx.inputs, file, member);
  ctx.copiedFiles.set(registration, result);
  return result;
}

async function copyFiles(ctx, chat, snapshot) {
  const { snapshotHash, turns, observation } = snapshot;
  const incomplete = [];
  for (const turn of turns) {
    const { turnId } = turn;
    const state = observation?.filesStateByTurn[turnId];
    if (state === 'enumeration_unverified' || state === 'partial_unavailable') incomplete.push({ turnId, state });
    for (const descriptor of [...(turn.attachments ?? []), ...(turn.artifacts ?? [])]) {
      const fileKey = descriptor.fileKey;
      const locator = snapshotHash + '/' + turnId + '/' + fileKey;
      if (ctx.seenAssets.has(locator)) continue;
      ctx.seenAssets.add(locator);
      const file = await copyAsset(ctx, chat, descriptor);
      chat.sources.push({ kind: 'asset', snapshotHash, turnId, fileKey, file });
    }
  }
  return incomplete;
}

async function copySnapshot(ctx, chat, read, check) {
  let file;
  try {
    file = await read();
    if (!sameConversationIdentity(file.snapshot.identity, chat.identity) || !check(file.snapshot)) {
      return { reason: 'invalid' };
    }
    // Canonical JSON can still contain escaped, unpaired UTF-16 surrogates.
    // Inspect decoded values before UTF-8 rendering can replace them.
    decodeJson(file.bytes, { inspect: true });
  } catch (error) {
    return problem(error);
  }
  const { snapshotHash, contentHash, capturedAt } = file.snapshot;
  const stage = await ctx.getStage();
  const incompleteFiles = await copyFiles(ctx, chat, file.snapshot);
  return {
    snapshotHash, contentHash, capturedAt,
    ...(incompleteFiles.length && { incompleteFiles }),
    original: await stage.write('json', file.bytes),
    text: await stage.write('txt', Buffer.from(renderTranscript(file.snapshot)))
  };
}

async function copyTracked(ctx) {
  for (const [key, source] of ctx.live) {
    if (!source.enabled) continue;
    const chat = { identity: source.identity, sources: [] };
    ctx.chats.set(key, chat);
    const pinned = [];
    if (source.historyBaseSnapshot) pinned.push({ ref: source.historyBaseSnapshot });
    for (const attempt of source.attempts) {
      if (attempt.outcome?.kind === 'complete') pinned.push({ ref: attempt.outcome.snapshot, attemptId: attempt.id });
    }
    if (!source.latestLiveSnapshot) pinned.push({ ref: null });
    const snapshots = new Map();
    for (const [index, { ref, attemptId }] of pinned.entries()) {
      const revision = ref && [ref.hash, ref.contentHash, ref.byteLength].join('/');
      if (ref && !snapshots.has(revision)) {
        snapshots.set(revision, await copySnapshot(ctx, chat, () => ctx.blobs.readSnapshotFile(ref),
          value => value.origin.kind === 'live-capture'));
      }
      const snapshot = ref ? snapshots.get(revision) : { reason: 'missing' };
      chat.sources.push({
        kind: 'tracked', sourceId: source.id, ...(attemptId && { attemptId }),
        latest: index === pinned.length - 1, snapshot
      });
    }
    const last = source.attempts.at(-1);
    if (last && last.outcome?.kind !== 'complete') {
      chat.sources.push({
        kind: 'tracked', sourceId: source.id, attemptId: last.id,
        latest: false, snapshot: { reason: 'incomplete' }
      });
    }
  }
}

function artifactPath(stateDir, file) {
  if (!path.isAbsolute(file) || path.resolve(file) !== file) throw new Error('invalid_artifact_path');
  assertWithin({ filePath: file, allowedRoots: [artifactsRoot(stateDir)] });
  return file;
}

function group(ctx, identity) {
  const key = formatConversationIdentity(identity);
  if (!ctx.chats.has(key)) ctx.chats.set(key, { identity, sources: [] });
  return ctx.chats.get(key);
}

async function copyAnswer(ctx, run) {
  let answer;
  try {
    answer = await verifiedAnswer(run, file => ctx.inputs.read(artifactPath(ctx.stateDir, file), {
      privateMode: false, maxBytes: Number.MAX_SAFE_INTEGER
    }));
  } catch (error) {
    return problem(error);
  }
  return (await ctx.getStage()).write('txt', answer.bytes);
}

function ownedIdentity(profileScopeId, url) {
  const location = locationFromConversationUrl(url, { provider: 'chatgpt' });
  return identityFromOwnedLocation(profileScopeId, location);
}

function acceptRunReferences(ctx, key, source, run) {
  if (source?.enabled === false) return false;
  const validId = id => typeof id === 'string' && LIBRARY_LOCAL_ID_PATTERN.test(id);
  const requestId = run.liveSourceId;
  const requestBound = source && requestId === source.id;
  // An independently bound request survives a malformed optional pin.
  // A different, well-formed source ID still conflicts with it.
  const pinId = requestBound && !validId(run.pin?.sourceId) ? null : run.pin?.sourceId;
  const ids = [requestId, pinId].filter(id => id != null);
  if (ctx.forgotten.has(key)) return !!source && ids.length > 0 && ids.every(id => id === source.id);
  if (ids.some(id => !validId(id) || (ctx.boundSources.has(id) && id !== source?.id))) {
    ctx.unreadable++;
    return false;
  }

  // A new library can lack both the original source and its tombstone.
  // Even a damaged pin can still name a source the store issued.
  if (requestId != null && !requestBound) fail('unavailable');
  if (run.pin && !ctx.boundSources.has(pinId)) {
    if (pinId != null && (!ctx.hasTranscriptState || source || canIssueSourceId(pinId))) fail('unavailable');
    if (!requestBound && hasSnapshotEvidence(run.pin)) fail('unavailable');
  }
  return true;
}

async function copyRuns(ctx) {
  const unverified = [];
  for (const file of ctx.runFiles) {
    let run;
    let identity;
    try {
      const raw = decodeJson(await ctx.inputs.read(file, { privateMode: false, maxBytes: Number.MAX_SAFE_INTEGER }));
      run = savedRunEvidence(raw, file);
      if (!run) continue;
      const scope = run.profileScopeId === undefined ? 'profile-main' : parseProfileScopeId(run.profileScopeId, { provider: 'chatgpt' });
      if (scope !== ctx.profileScopeId) continue;
      if (!run.conversationUrl && run.status !== 'success') continue;
      identity = ownedIdentity(scope, run.conversationUrl);
    } catch (error) {
      if (error instanceof ExportError) throw error;
      ctx.unreadable++;
      continue;
    }
    const key = formatConversationIdentity(identity);
    const source = ctx.live.get(key);
    if (!acceptRunReferences(ctx, key, source, run)) continue;
    const entry = {
      kind: 'run', runId: run.id, revision: run.revision, operation: run.kind,
      scopeInferred: run.profileScopeId === undefined, warnings: run.warnings
    };
    let matches = false;
    if (run.status === 'success') {
      try {
        matches = sameConversationIdentity(identity, ownedIdentity(ctx.profileScopeId, run.completionReceipt.conversationUrl));
      } catch {}
    }
    if (!matches) {
      unverified.push({ key, entry, mismatch: run.status === 'success' });
      continue;
    }
    const chat = group(ctx, identity);
    for (const field of ['promptPrefix', 'request']) {
      const value = run[field];
      if (field === 'promptPrefix' && !value) continue;
      entry[field] = typeof value === 'string'
        ? await (await ctx.getStage()).write('txt', Buffer.from(value))
        : value ?? { reason: 'missing' };
    }
    entry.answer = await copyAnswer(ctx, run);
    if (run.pin) {
      entry.snapshot = source && run.pin.sourceId === source.id && run.pin.answerId
        ? await copySnapshot(ctx, chat, () => ctx.blobs.readPinnedSnapshot(run.pin),
          snap => snap.origin.kind === 'live-capture' && snap.turns.some(turn =>
            turn.role === 'assistant' && turn.identity.providerMessageId === run.pin.answerId))
        : { reason: 'invalid' };
    }
    chat.sources.push(entry);
  }
  for (const { key, entry, mismatch } of unverified) {
    const chat = ctx.chats.get(key);
    if (chat) chat.sources.push({ ...entry, answer: { reason: mismatch ? 'invalid' : 'incomplete' } });
    else if (mismatch) ctx.unreadable++;
  }
}

async function copyRawRecord(ctx, row) {
  let bytes;
  try {
    bytes = await ctx.blobs.readRawFile(row.rawRecord);
    const record = decodeJson(bytes, { inspect: true });
    const identity = archiveRecordIdentity(record, ctx.profileScopeId);
    if (!identity || !sameConversationIdentity(identity, row.identity)) return { reason: 'invalid' };
  } catch (error) {
    return problem(error);
  }
  return (await ctx.getStage()).write('json', bytes);
}

async function copyImports(ctx) {
  const { records, imports } = ctx.catalog;
  const hidden = new Set();
  const visible = new Set();
  for (const row of records) {
    const { importId, recordIndex, identity } = row;
    const locator = { kind: 'import', importId, recordIndex };
    if (identity) {
      const key = formatConversationIdentity(identity);
      if (identity.provider !== 'chatgpt') fail('unavailable');
      if (ctx.forgotten.has(key) || ctx.live.get(key)?.enabled === false) {
        hidden.add(importId);
        continue;
      }
    }
    visible.add(importId);
    if (!identity) {
      ctx.unassigned.push({ ...locator, reason: 'unassigned' });
      continue;
    }
    const chat = group(ctx, identity);
    const raw = await copyRawRecord(ctx, row);
    const snapshot = row.importedSnapshot
      ? await copySnapshot(ctx, chat, () => ctx.blobs.readSnapshotFile(row.importedSnapshot), value =>
        value.origin.kind === 'chatgpt-export' && value.origin.importId === importId &&
        value.origin.rawRecord.hash === row.rawRecord.hash && value.origin.rawRecord.byteLength === row.rawRecord.byteLength &&
        value.capturedAt === row.observedAt)
      : { reason: row.problem ? 'unsupported' : 'incomplete' };
    chat.sources.push({ ...locator, raw, snapshot, problem: row.problem });
  }
  ctx.imports = imports.filter(item => {
    if (!hidden.has(item.importId) || visible.has(item.importId)) return true;
    // The committed prefix tells us nothing about unseen rows. Keep the
    // gap anonymous when all the known records are excluded.
    if (item.status === 'open' || item.suspension || (item.status === 'partial' && item.readOnlyReason)) {
      ctx.unfinishedImports++;
    }
    return false;
  });
}

async function selectSources(stateDir, profileScopeId, inputs) {
  const blobs = createPrivateLibraryBlobStore({
    stateDir, fileSystem: { readPrivateFile: inputs.read }, maxCacheEntries: 0
  });
  const store = createTranscriptStore({ stateDir, blobs });
  const { sources, deleted, hasState } = await store.readInventory(inputs.readJson);
  const catalog = await createConversationCatalogStore({ stateDir, blobs }).readInventory(profileScopeId, inputs.readJson);
  const downloads = await createLocalArtifactIndex({ stateDir }).readInventory(inputs.readJson);
  const selected = id => id.provider === 'chatgpt' && id.profileScopeId === profileScopeId;
  const live = new Map(sources.filter(s => selected(s.identity)).map(s => [formatConversationIdentity(s.identity), s]));
  const forgotten = new Set(deleted.filter(s => selected(s.identity)).map(s => formatConversationIdentity(s.identity)));
  const boundSources = new Set([...sources, ...deleted].map(s => s.id));
  const excluded = new Set(forgotten);
  for (const [key, source] of live) if (!source.enabled) excluded.add(key);
  const runFiles = await inputs.listRuns();
  return {
    stateDir, inputs, runFiles, blobs, live, forgotten, boundSources, profileScopeId, catalog, unassigned: [],
    hasTranscriptState: hasState, downloads, seenAssets: new Set(), copiedFiles: new Map(),
    excluded: excluded.size, unreadable: 0, unfinishedImports: 0, chats: new Map()
  };
}

export async function exportHistory({ stateDir, profileScopeId = 'profile-main', signal } = {}) {
  try {
    parseProfileScopeId(profileScopeId, { provider: 'chatgpt' });
    assertNoForbiddenSecrets(profileScopeId);
    if (!path.isAbsolute(stateDir)) return failure('invalid_input');
  } catch {
    return failure('invalid_input');
  }
  let stage;
  try {
    signal?.throwIfAborted();
    await directory(stateDir, { privateMode: false });
    const inputs = sourceFiles(stateDir, signal);
    let ctx;
    try {
      ctx = await selectSources(stateDir, profileScopeId, inputs);
    } catch (error) {
      if (error instanceof ExportError) throw error;
      fail('unavailable');
    }
    ctx.getStage = async () => stage ??= await stageCopy(stateDir, profileScopeId, signal);
    await copyTracked(ctx);
    await copyImports(ctx);
    await copyRuns(ctx);
    const manifest = buildManifest(ctx);
    if (!manifest.counts.knownChats && !manifest.counts.gaps) {
      await inputs.recheck();
      return resultFor(manifest.bytes);
    }
    const output = await ctx.getStage();
    return await output.publish(manifest, inputs.recheck);
  } catch (error) {
    if (signal?.aborted) return failure('cancelled');
    if (error instanceof ExportError) return failure(error.message);
    if (error.code === 'ENOENT') return failure('unavailable');
    if (error.code?.startsWith('private_')) return failure('unsafe_storage');
    return failure('io');
  } finally {
    // Cancellation after rename leaves the published copy intact.
    if (stage) await stage.discard().catch(() => {});
  }
}
