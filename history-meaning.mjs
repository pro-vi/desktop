import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { privateFileSystem as disk } from './private-filesystem.mjs';
import { endOffset } from './transcript-query.mjs';

const encoder = fileURLToPath(new URL('./scripts/history-meaning.py', import.meta.url));
const dimensions = 384;
const recordSize = 12 + dimensions * 4;
const invalid = () => { throw Error('archive_invalid'); };

// Only the two explicit meaning commands start this helper. Keep offline
// inference separate from any installation of the model or its packages.
async function encode(pairs, mode, signal) {
  if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('model_unavailable');
  const input = JSON.stringify(pairs);
  const child = spawn('/usr/bin/sandbox-exec', [
    '-p', '(version 1)(allow default)(deny network*)', '/usr/bin/env',
    'uv', 'run', '--offline', '--no-config', '--no-project', '--with', 'mlx==0.33.0',
    '--with', 'tokenizers==0.22.2', '--', 'python', '-I', encoder, mode
  ], {
    signal, stdio: ['pipe', 'pipe', 'ignore'],
    env: { HOME: os.homedir(), PATH: process.env.PATH, TOKENIZERS_PARALLELISM: 'false' }
  });
  const chunks = [];
  const exit = once(child, 'close');
  child.stdout.on('data', chunk => chunks.push(chunk));
  // A failed model load may close the pipe before consuming all of the input.
  let writeFailed = false;
  child.stdin.on('error', () => { writeFailed = true; });
  child.stdin.end(input);
  const [code] = await exit.catch(() => { throw Error('model_unavailable'); });
  signal?.throwIfAborted();
  if (mode === 'query' && code === 2) throw Error('invalid_input');
  if (code !== 0 || writeFailed) throw Error('model_unavailable');
  return Buffer.concat(chunks);
}

function checksum(index, payload) {
  // Bind passage offsets to this exact index, including its ordering.
  return createHash('sha256').update('multilingual-e5-small/614241f/254/63/').update(index).update(payload).digest();
}

function* records(payload, texts) {
  if (payload.length % recordSize) invalid();
  let previous = -1;
  for (let i = 0; i < payload.length; i += recordSize) {
    const number = payload.readUInt32LE(i);
    const start = payload.readUInt32LE(i + 4);
    const end = payload.readUInt32LE(i + 8);
    if (number < previous || number >= texts.length || start >= end ||
        endOffset(texts[number], start) !== start || endOffset(texts[number], end) !== end) invalid();
    previous = number;
    yield { number, start, end, offset: i };
  }
}

async function load(stateDir, indexPath) {
  const bytes = await disk.readPrivateFile(indexPath + '.e5', { boundaryPath: stateDir, maxBytes: Number.MAX_SAFE_INTEGER });
  const payload = bytes.subarray(32);
  if (!checksum(indexPath, payload).equals(bytes.subarray(0, 32))) invalid();
  return payload;
}

export async function embedHistory({ stateDir, indexPath, data, previous, signal }) {
  signal?.throwIfAborted();
  if (previous && previous.data.info.profileScopeId !== data.info.profileScopeId) throw Error('invalid_input');
  let saved;
  try { saved = await load(stateDir, indexPath); }
  catch (e) {
    if (e.code === 'private_file_link_count') {
      await disk.settleImmutable(indexPath + '.e5', { boundaryPath: stateDir });
      saved = await load(stateDir, indexPath);
    } else if (e.code !== 'ENOENT') throw e;
  }
  if (saved) {
    signal?.throwIfAborted();
    const numbers = new Set();
    for (const { number } of records(saved, data.texts)) numbers.add(number);
    return { status: 'ready', passages: saved.length / recordSize, embedded: 0, reused: numbers.size };
  }

  // Identical text can move to a different position after an export. Reuse
  // embeddings by exact text only, and never across profile boundaries.
  const reused = new Map();
  if (previous) {
    const prior = await load(stateDir, previous.indexPath);
    const numbers = new Map(data.texts.map((text, n) => [text, n]));
    for (const { number, offset } of records(prior, previous.data.texts)) {
      const n = numbers.get(previous.data.texts[number]);
      if (n === undefined) continue;
      const chunk = prior.subarray(offset, offset + recordSize);
      chunk.writeUInt32LE(n);
      if (!reused.has(n)) reused.set(n, []);
      reused.get(n).push(chunk);
    }
  }

  const pairs = [];
  for (const [n, text] of data.texts.entries()) {
    if (!reused.has(n) && text.trim()) pairs.push([n, text]);
  }
  const fresh = pairs.length ? await encode(pairs, 'passage', signal) : Buffer.alloc(0);
  const sections = new Map(reused);
  for (const { number, offset } of records(fresh, data.texts)) {
    if (reused.has(number)) invalid();
    if (!sections.has(number)) sections.set(number, []);
    sections.get(number).push(fresh.subarray(offset, offset + recordSize));
  }
  for (const [number] of pairs) if (!sections.has(number)) invalid();
  const payload = Buffer.concat(data.texts.flatMap((_, n) => sections.get(n) ?? []));
  const bytes = Buffer.concat([checksum(indexPath, payload), payload]);
  signal?.throwIfAborted();
  const { published } = await disk.publishImmutable(indexPath + '.e5', bytes, { boundaryPath: stateDir });
  if (!published) await disk.settleImmutable(indexPath + '.e5', { boundaryPath: stateDir });
  const stored = await load(stateDir, indexPath);
  signal?.throwIfAborted();
  if (!stored.equals(payload)) invalid();
  return { status: 'ready', passages: stored.length / recordSize, embedded: pairs.length, reused: reused.size };
}

export function nearestPassages(payload, encodedQuery, texts) {
  if (encodedQuery.length !== recordSize || payload.length % recordSize ||
      payload.byteOffset % 4 || encodedQuery.byteOffset % 4) invalid();
  const query = new Float32Array(encodedQuery.buffer, encodedQuery.byteOffset + 12, dimensions);
  const values = new Float32Array(payload.buffer, payload.byteOffset, payload.byteLength / 4);
  const best = new Map();
  for (const { number, start, end, offset } of records(payload, texts)) {
    const base = offset / 4 + 3;
    let similarity = 0;
    for (let i = 0; i < dimensions; i++) similarity += query[i] * values[base + i];
    if (!Number.isFinite(similarity)) invalid();
    if (!best.has(number) || similarity > best.get(number).similarity) best.set(number, { start, end, similarity });
  }
  return best;
}

export async function meaningMatches({ stateDir, indexPath, data, query, signal }) {
  const payload = await load(stateDir, indexPath).catch(e => {
    if (e.code === 'ENOENT') throw Error('embeddings_missing');
    throw e;
  });
  const vector = await encode([[0, query]], 'query', signal);
  return nearestPassages(payload, vector, data.texts);
}
