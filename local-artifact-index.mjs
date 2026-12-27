import fs from 'node:fs/promises';
import path from 'node:path';

import { formatConversationIdentity } from './conversation-identity.mjs';
import { atomicWriteFile } from './fs-utils.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';

const INDEX_SCHEMA_VERSION = 1;
const FILE_KEY_PATTERN = /^ca2_[a-f0-9]{64}$/;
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
    : formatConversationIdentity(input.identity);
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
  let cachedEntries = null;
  let cachedStatSig = null;
  let writeEpoch = 0;

  function enqueue(fn) {
    const next = queue.catch(() => {}).then(fn);
    queue = next.catch(() => {});
    return next;
  }

  async function readStatSignature() {
    try {
      const stat = await fs.stat(indexPath, { bigint: true });
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
    } catch (error) {
      if (error?.code === 'ENOENT') return 'missing';
      throw error;
    }
  }

  function parseEntries(parsed) {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
        parsed.schemaVersion !== INDEX_SCHEMA_VERSION || !parsed.entries ||
        typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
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

  async function readInventory(readJson) {
    const raw = await readJson(indexPath, Number.MAX_SAFE_INTEGER);
    return raw === undefined ? {} : parseEntries(raw);
  }

  async function loadEntries() {
    const startEpoch = writeEpoch;
    const preStatSig = await readStatSignature();
    if (cachedEntries !== null && cachedStatSig === preStatSig && startEpoch === writeEpoch) {
      return cachedEntries;
    }
    if (preStatSig === 'missing') {
      const empty = {};
      if (startEpoch === writeEpoch) {
        cachedEntries = empty;
        cachedStatSig = 'missing';
      }
      return empty;
    }
    let raw;
    try {
      raw = await fs.readFile(indexPath, 'utf8');
    } catch (error) {
      cachedEntries = null;
      cachedStatSig = null;
      if (error?.code === 'ENOENT') {
        const empty = {};
        const postMissingSig = await readStatSignature();
        if (startEpoch === writeEpoch && postMissingSig === 'missing') {
          cachedEntries = empty;
          cachedStatSig = 'missing';
        }
        return empty;
      }
      throw error;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      cachedEntries = null;
      cachedStatSig = null;
      throw indexError('local_artifact_index_corrupt');
    }
    let entries;
    try {
      entries = parseEntries(parsed);
    } catch (error) {
      cachedEntries = null;
      cachedStatSig = null;
      throw error;
    }
    const postStatSig = await readStatSignature();
    if (startEpoch === writeEpoch && preStatSig === postStatSig) {
      cachedEntries = entries;
      cachedStatSig = postStatSig;
    } else {
      cachedEntries = null;
      cachedStatSig = null;
    }
    return entries;
  }

  async function saveEntries(entries) {
    await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
    const payload = {
      schemaVersion: INDEX_SCHEMA_VERSION,
      entries
    };
    writeEpoch += 1;
    try {
      await atomicWriteFile(indexPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      writeEpoch += 1;
      cachedEntries = entries;
      cachedStatSig = await readStatSignature();
    } catch (error) {
      writeEpoch += 1;
      cachedEntries = null;
      cachedStatSig = null;
      throw error;
    }
  }

  async function recordDownloads(inputs) {
    if (!Array.isArray(inputs)) {
      throw indexError('invalid_local_artifact_record', { field: 'records' });
    }
    const records = inputs.map((item) => normalizeRecord(item));
    if (records.length === 0) return [];
    return await enqueue(async () => {
      const nextEntries = { ...(await loadEntries()) };
      for (const record of records) {
        nextEntries[record.fileKey] = record;
      }
      await saveEntries(nextEntries);
      return records;
    });
  }

  async function recordDownload(input) {
    const [record] = await recordDownloads([input]);
    return record;
  }

  async function lookupByFileKey(fileKey) {
    if (typeof fileKey !== 'string' || !FILE_KEY_PATTERN.test(fileKey)) return null;
    return await enqueue(async () => {
      const entries = await loadEntries();
      return entries[fileKey] || null;
    });
  }

  async function lookupMany(fileKeys) {
    const validKeys = [];
    for (const key of Array.isArray(fileKeys) ? fileKeys : []) {
      if (typeof key === 'string' && FILE_KEY_PATTERN.test(key)) {
        validKeys.push(key);
      }
    }
    if (validKeys.length === 0) return new Map();
    return await enqueue(async () => {
      const entries = await loadEntries();
      const out = new Map();
      for (const key of validKeys) {
        if (Object.hasOwn(entries, key)) {
          out.set(key, entries[key]);
        }
      }
      return out;
    });
  }

  async function removeByIdentity(identity) {
    const targetKey = typeof identity === 'string' ? identity : formatConversationIdentity(identity);
    return await enqueue(async () => {
      const nextEntries = { ...(await loadEntries()) };
      let removed = 0;
      for (const [key, rec] of Object.entries(nextEntries)) {
        if (rec.identityKey === targetKey) {
          delete nextEntries[key];
          removed += 1;
        }
      }
      if (removed > 0) await saveEntries(nextEntries);
      return removed;
    });
  }

  async function removeByFileKey(fileKey) {
    if (typeof fileKey !== 'string' || !FILE_KEY_PATTERN.test(fileKey)) return false;
    return await enqueue(async () => {
      const nextEntries = { ...(await loadEntries()) };
      if (!Object.hasOwn(nextEntries, fileKey)) return false;
      delete nextEntries[fileKey];
      await saveEntries(nextEntries);
      return true;
    });
  }

  return Object.freeze({
    indexPath,
    recordDownload,
    recordDownloads,
    lookupByFileKey,
    lookupMany,
    readInventory,
    removeByIdentity,
    removeByFileKey
  });
}
