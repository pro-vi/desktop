import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { formatConversationIdentity, parseProfileScopeId, sameConversationIdentity } from './conversation-identity.mjs';
import { createPrivateLibraryBlobStore } from './library-blob-store.mjs';
import { privateFileSystem as disk } from './private-filesystem.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { renderTranscript } from './transcript-contract.mjs';
import { createTranscriptStore } from './transcript-store.mjs';
import { buildManifest, decodeJson, encode, failure, memberFor, resultFor, sha256 } from './history-export-contract.mjs';

class ExportError extends Error {}
const fail = reason => { throw new ExportError(reason); };
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

async function hashFile(handle, signal) {
  const hash = createHash('sha256');
  for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk);
  return hash.digest('hex');
}

// Pin failed observations too. A missing payload that appears during the
// export changes the inventory just as much as a replacement does.
function sourceFiles(stateDir, signal) {
  const observations = new Map();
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
    let stamp;
    let result;
    let error;
    try {
      result = await disk.withStoredFile(file, { ...options, boundaryPath: stateDir }, async (handle, stat) => {
        const { digest, value } = await consume(handle, stat);
        stamp = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, digest].join('/');
        return value;
      });
    } catch (cause) {
      if (cause instanceof ExportError) throw cause;
      if (cause.code === 'private_file_changed') rejectChange();
      stamp = 'error/' + cause.code;
      error = cause;
    }
    if (old && old.stamp !== stamp) rejectChange();
    observations.set(file, { stamp, options });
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
  async function recheck() {
    if (changed) rejectChange();
    // The selection indexes come first in the original read, last here.
    for (const [file, { options }] of [...observations].reverse()) {
      signal?.throwIfAborted();
      try {
        await observe(file, options, async handle => ({ digest: await hashFile(handle, signal) }));
      } catch (error) {
        if (error instanceof ExportError) throw error;
        // observe already compared the original error with this one.
      }
    }
  }
  return { read, readJson, recheck };
}

function problem(error) {
  if (error instanceof ExportError) throw error;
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

async function checkTree(root, stateDir, manifest, signal) {
  await directory(root);
  const files = path.join(root, 'members');
  await directory(files);
  const entries = await fs.readdir(root);
  if (entries.length !== 2 || !entries.includes('manifest.json') || !entries.includes('members')) fail('archive_invalid');
  const manifestPath = path.join(root, 'manifest.json');
  const bytes = await disk.readPrivateFile(manifestPath, { boundaryPath: stateDir, maxBytes: manifest.bytes.length });
  if (!bytes.equals(manifest.bytes)) fail('archive_invalid');
  const names = await fs.readdir(files);
  if (names.length !== manifest.members.size) fail('archive_invalid');
  for (const name of names) {
    signal?.throwIfAborted();
    const member = manifest.members.get('members/' + name);
    if (!member) fail('archive_invalid');
    const hash = await disk.withStoredFile(path.join(files, name), {
      boundaryPath: stateDir, maxBytes: member.bytes
    }, (handle, stat) => stat.size === member.bytes && hashFile(handle, signal));
    if (hash !== member.sha256) fail('archive_invalid');
  }
  return resultFor(bytes, manifestPath);
}

async function stageCopy(stateDir, profileScopeId, signal) {
  const exportsDir = path.join(stateDir, 'history-exports');
  const parent = path.join(exportsDir, sha256(encode(['chatgpt', profileScopeId])));
  const root = await directory(stateDir, { privateMode: false });
  for (const dir of [exportsDir, parent]) {
    if ((await directory(dir, { create: true })).dev !== root.dev) fail('unsafe_storage');
  }
  const staging = await fs.mkdtemp(path.join(parent, '.stage-'));
  const own = await directory(staging);
  const files = path.join(staging, 'members');
  const written = new Set();

  async function write(type, bytes) {
    signal?.throwIfAborted();
    const member = memberFor(type, sha256(bytes), bytes.length);
    if (!written.has(member.path)) {
      await directory(files, { create: true });
      const file = path.join(staging, member.path);
      const handle = await fs.open(file, 'wx', 0o600);
      written.add(member.path);
      try {
        await handle.writeFile(bytes, { signal });
        await handle.sync();
      } finally {
        await handle.close();
      }
      const actual = await disk.readPrivateFile(file, { boundaryPath: stateDir, maxBytes: bytes.length });
      if (!bytes.equals(actual)) fail('archive_invalid');
    }
    return member;
  }

  async function publish(manifest, recheck) {
    const target = path.join(parent, sha256(manifest.bytes));
    await directory(files, { create: true });
    await disk.syncDirectory(files);
    const manifestPath = path.join(staging, 'manifest.json');
    const handle = await fs.open(manifestPath, 'wx', 0o600);
    written.add('manifest.json');
    try {
      await handle.writeFile(manifest.bytes, { signal });
      await handle.sync();
    } finally {
      await handle.close();
    }
    await disk.syncDirectory(staging);
    await checkTree(staging, stateDir, manifest, signal);
    await recheck();
    signal?.throwIfAborted();
    const kind = await disk.pathKind(target, { boundaryPath: stateDir });
    if (kind === 'missing') {
      signal?.throwIfAborted();
      try {
        await fs.rename(staging, target);
        await disk.syncDirectory(parent);
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      }
    } else if (kind !== 'directory') {
      fail('archive_invalid');
    }
    try {
      return await checkTree(target, stateDir, manifest, signal);
    } catch {
      fail('archive_invalid');
    }
  }

  async function discard() {
    const stat = await directory(staging);
    if (stat.dev !== own.dev || stat.ino !== own.ino) return;
    if (await disk.pathKind(files, { boundaryPath: stateDir }) === 'directory') {
      await directory(files);
      for (const name of written) {
        if (name !== 'manifest.json') await fs.unlink(path.join(staging, name));
      }
      await fs.rmdir(files);
    }
    if (written.has('manifest.json')) await fs.unlink(path.join(staging, 'manifest.json'));
    await fs.rmdir(staging);
  }
  return { write, publish, discard };
}

async function copySnapshot(ctx, chat, ref, check) {
  let file;
  try {
    file = await ctx.blobs.readSnapshotFile(ref);
    if (!sameConversationIdentity(file.snapshot.identity, chat.identity) || !check(file.snapshot)) {
      return { reason: 'invalid' };
    }
    assertNoForbiddenSecrets(utf8.decode(file.bytes));
    assertNoForbiddenSecrets(file.snapshot, { maxDepth: Infinity });
  } catch (error) {
    return problem(error);
  }
  const { snapshotHash, contentHash, capturedAt } = file.snapshot;
  const stage = await ctx.getStage();
  return {
    snapshotHash, contentHash, capturedAt,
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
    for (const [index, { ref, attemptId }] of pinned.entries()) {
      const snapshot = ref
        ? await copySnapshot(ctx, chat, ref, value => value.origin.kind === 'live-capture')
        : { reason: 'missing' };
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

async function selectSources(stateDir, profileScopeId, inputs) {
  const blobs = createPrivateLibraryBlobStore({
    stateDir, fileSystem: { readPrivateFile: inputs.read }, maxCacheEntries: 0
  });
  const store = createTranscriptStore({ stateDir, blobs });
  const { sources, deleted } = await store.readInventory(inputs.readJson);
  const selected = id => id.provider === 'chatgpt' && id.profileScopeId === profileScopeId;
  const live = new Map(sources.filter(s => selected(s.identity)).map(s => [formatConversationIdentity(s.identity), s]));
  const forgotten = new Set(deleted.filter(selected).map(formatConversationIdentity));
  const excluded = new Set(forgotten);
  for (const [key, source] of live) if (!source.enabled) excluded.add(key);
  return { blobs, live, forgotten, profileScopeId, excluded: excluded.size, unreadable: 0, chats: new Map() };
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
    // An interrupted attempt can leave only its own private staging directory.
    if (stage) await stage.discard().catch(() => {});
  }
}
