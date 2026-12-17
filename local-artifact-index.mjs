import fs from 'node:fs/promises';
import path from 'node:path';

import { canonicalIdentityKey } from './conversation-identity.mjs';
import { atomicWriteFile } from './fs-utils.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';

const INDEX_SCHEMA_VERSION = 1;
const FILE_KEY_PATTERN = /^ca[12]_[a-f0-9]{64}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function indexError(code, data = {}) {
  const error = new Error(code);
  error.code = code;
  error.data = data;
  return error;
}

function parseIsoDateTime(value) {
  if (typeof value !== 'string' || !Number.isFinite(new Date(value).getTime())) {
    throw indexError('invalid_local_artifact_record', { field: 'savedAt' });
  }
  return new Date(value).toISOString();
}

function normalizeRecord(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw indexError('invalid_local_artifact_record', { field: 'record' });
  }
  if (typeof input.fileKey !== 'string' || !FILE_KEY_PATTERN.test(input.fileKey)) {
    throw indexError('invalid_local_artifact_record', { field: 'fileKey' });
  }
  const identityKey = typeof input.identityKey === 'string' && input.identityKey.trim()
    ? input.identityKey.trim()
    : canonicalIdentityKey(input.identity);
  if (typeof input.localArtifactId !== 'string' || !input.localArtifactId.trim()) {
    throw indexError('invalid_local_artifact_record', { field: 'localArtifactId' });
  }
  if (typeof input.path !== 'string' || !path.isAbsolute(input.path)) {
    throw indexError('invalid_local_artifact_record', { field: 'path' });
  }
  const name = typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 1024) : path.basename(input.path);
  const kind = input.kind === 'image' ? 'image' : 'file';
  const mime = input.mime === null || input.mime === undefined
    ? null
    : typeof input.mime === 'string' && input.mime.trim()
      ? input.mime.trim().slice(0, 256)
      : null;
  const bytes = input.bytes === null || input.bytes === undefined
    ? null
    : Number.isSafeInteger(input.bytes) && input.bytes >= 0
      ? input.bytes
      : null;
  const sha256 = input.sha256 === null || input.sha256 === undefined
    ? null
    : typeof input.sha256 === 'string' && SHA256_PATTERN.test(input.sha256)
      ? input.sha256
      : null;
  const record = Object.freeze({
    fileKey: input.fileKey,
    identityKey,
    localArtifactId: input.localArtifactId.trim(),
    path: input.path,
    name,
    kind,
    mime,
    bytes,
    sha256,
    savedAt: parseIsoDateTime(input.savedAt || new Date().toISOString())
  });
  assertNoForbiddenSecrets(record, { field: 'localArtifactRecord' });
  return record;
}

// Mutable local download registration index stored strictly outside immutable
// transcript snapshot blobs so downloading a file never changes snapshot
// contentHash, snapshotHash, or active query cursors.
export function createLocalArtifactIndex({ stateDir } = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) {
    throw indexError('local_artifact_index_state_dir_required');
  }
  const dirPath = path.join(stateDir, 'transcript-library', 'local-artifacts');
  const indexPath = path.join(dirPath, 'index.json');
  let queue = Promise.resolve();

  function enqueue(fn) {
    const next = queue.catch(() => {}).then(fn);
    queue = next.catch(() => {});
    return next;
  }

  async function loadEntries() {
    let raw;
    try {
      raw = await fs.readFile(indexPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return {};
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw indexError('local_artifact_index_corrupt');
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== INDEX_SCHEMA_VERSION || !parsed.entries || typeof parsed.entries !== 'object') {
      throw indexError('local_artifact_index_corrupt');
    }
    const entries = {};
    for (const [key, value] of Object.entries(parsed.entries)) {
      const normalized = normalizeRecord(value);
      if (normalized.fileKey !== key) throw indexError('local_artifact_index_corrupt');
      entries[key] = normalized;
    }
    return entries;
  }

  async function saveEntries(entries) {
    await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
    const payload = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      entries
    };
    await atomicWriteFile(indexPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }

  async function recordDownload(input) {
    const record = normalizeRecord(input);
    return await enqueue(async () => {
      const entries = await loadEntries();
      entries[record.fileKey] = record;
      await saveEntries(entries);
      return record;
    });
  }

  async function lookupByFileKey(fileKey) {
    if (typeof fileKey !== 'string' || !FILE_KEY_PATTERN.test(fileKey)) return null;
    const entries = await loadEntries();
    return entries[fileKey] || null;
  }

  async function lookupMany(fileKeys) {
    const entries = await loadEntries();
    const out = new Map();
    for (const key of Array.isArray(fileKeys) ? fileKeys : []) {
      if (typeof key === 'string' && Object.hasOwn(entries, key)) {
        out.set(key, entries[key]);
      }
    }
    return out;
  }

  async function removeByIdentity(identity) {
    const targetKey = typeof identity === 'string' ? identity : canonicalIdentityKey(identity);
    return await enqueue(async () => {
      const entries = await loadEntries();
      let removed = 0;
      for (const [key, rec] of Object.entries(entries)) {
        if (rec.identityKey === targetKey) {
          delete entries[key];
          removed += 1;
        }
      }
      if (removed > 0) await saveEntries(entries);
      return removed;
    });
  }

  return Object.freeze({
    indexPath,
    recordDownload,
    lookupByFileKey,
    lookupMany,
    removeByIdentity
  });
}
