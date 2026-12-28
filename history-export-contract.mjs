import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';

import { LIBRARY_LOCAL_ID_PATTERN, PROFILE_SCOPE_ID_PATTERN, PROVIDER_CONVERSATION_ID_PATTERN,
  formatConversationIdentity } from './conversation-identity.mjs';
import { canonicalJson } from './library-blob-store.mjs';
import { CATALOG_IMPORT_PROBLEM_REASONS } from './conversation-catalog-contract.mjs';
import { parseArtifactKey } from './conversation-artifact-contract.mjs';
import { assertNoForbiddenSecrets, checkedHistoryText } from './privacy-projection.mjs';
import reader from './ui/history-reader.cjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const encode = value => Buffer.from(canonicalJson(value));
const compareKeys = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// JSON.parse keeps only the last spelling of a repeated key. A repeated key
// could hide either an identity or content from the decoded privacy check.
export function decodeJson(bytes, { inspect = false } = {}) {
  const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const text = utf8.decode(bytes);
  const value = JSON.parse(text);
  let keys = 0;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') keys++;
  }
  // JSON spells a newline as two non-space characters. Check full URLs
  // only in the decoded strings below, where that boundary is visible.
  if (inspect) assertNoForbiddenSecrets(text);
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') {
      if (inspect && !item.isWellFormed()) throw new Error('invalid_string');
      if (inspect) checkedHistoryText(item);
    } else if (item && typeof item === 'object') {
      if (Array.isArray(item)) {
        for (const child of item) pending.push(child);
      } else {
        for (const key of Object.keys(item)) {
          keys--;
          pending.push(key, item[key]);
        }
      }
    } else if (typeof item === 'number' && !Number.isFinite(item)) {
      throw new Error('invalid_number');
    }
  }
  if (keys !== 0) throw new Error('duplicate_key');
  return value;
}

const strict = shape => z.object(shape).strict();
const count = z.number().int().nonnegative().safe();
const digest = z.string().regex(/^[a-f0-9]{64}$/);

export function hasSnapshotEvidence(pin) {
  return pin.hasSnapshotPath || pin.answerId != null ||
    digest.safeParse(pin.snapshotHash).success || digest.safeParse(pin.contentHash).success;
}

const scope = z.string().regex(PROFILE_SCOPE_ID_PATTERN);
const localId = z.string().regex(LIBRARY_LOCAL_ID_PATTERN);
const identity = strict({
  provider: z.literal('chatgpt'), profileScopeId: scope,
  providerConversationId: z.string().regex(PROVIDER_CONVERSATION_ID_PATTERN)
});
const gap = strict({ reason: z.enum(['missing', 'invalid', 'changed', 'withheld', 'unassigned', 'incomplete', 'unsupported']) });
export function memberFor(type, hash, bytes) {
  return { type, sha256: hash, bytes, path: 'members/' + hash + '.' + type };
}
const member = type => strict({
  type: z.literal(type), sha256: digest, bytes: count, path: z.string()
}).refine(file => file.path === memberFor(type, file.sha256, file.bytes).path);
const snapshot = z.union([gap, strict({
  snapshotHash: digest, contentHash: digest, capturedAt: z.string().datetime(),
  incompleteFiles: z.array(strict({
    turnId: z.string().min(1), state: z.enum(['partial_unavailable', 'enumeration_unverified'])
  })).optional(),
  original: member('json'), text: member('txt')
})]);
const fragment = z.union([gap, member('txt')]);
export const runWarnings = strict({
  promptDeliveryIncomplete: z.literal(true).optional(), modeUnverified: z.literal(true).optional(),
  modeDowngraded: z.literal(true).optional(), sourcesIncomplete: z.literal(true).optional()
});

const importLocator = { kind: z.literal('import'), importId: localId, recordIndex: count };
const project = z.string().optional();
const source = z.discriminatedUnion('kind', [
  strict({
    kind: z.literal('asset'), snapshotHash: digest, turnId: z.string().min(1),
    fileKey: z.string().refine(key => {
      try { return parseArtifactKey(key, 'fileKey', { allowV1: false }) === key; }
      catch { return false; }
    }),
    file: z.union([member('bin'), gap])
  }),
  strict({
    ...importLocator, raw: z.union([member('json'), gap]), snapshot, project,
    problem: z.enum(CATALOG_IMPORT_PROBLEM_REASONS).nullable()
  }),
  strict({
    kind: z.literal('tracked'), sourceId: localId, attemptId: localId.optional(),
    latest: z.boolean(), snapshot
  }),
  strict({
    kind: z.literal('run'), runId: localId, revision: count, operation: z.enum(['query', 'research']),
    scopeInferred: z.boolean(), request: fragment.optional(), promptPrefix: fragment.optional(), answer: fragment,
    warnings: runWarnings, snapshot: snapshot.optional(), project, capturedAt: z.string().datetime().optional()
  })
]).refine(ref => ref.project === undefined || reader.validArchiveProject(ref), 'invalid_project');

const limits = [
  'Only eligible local records are included. Earlier or alternate turns can be missing.',
  'Standalone media and unscoped Markdown are excluded. Empty file lists do not establish absence.'
];
const coverage = { accountCoverage: 'unknown', attachmentCoverage: 'unknown' };
const coverageShape = { accountCoverage: z.literal('unknown'), attachmentCoverage: z.literal('unknown') };
const counters = {
  knownChats: count, withSnapshot: count, fragmentsOnly: count, noText: count,
  verifiedAnswers: count, rawRecords: count, missingIds: count, filesCopied: count,
  missingFiles: count, excluded: count, gaps: count
};

const manifest = strict({
  ...coverageShape, provider: z.literal('chatgpt'), profileScopeId: scope,
  limitations: z.array(z.string()), excluded: count, unreadable: count, unfinishedImports: count.positive().optional(),
  imports: z.array(strict({
    importId: localId, status: z.enum(['open', 'partial', 'complete']), cursor: count,
    suspension: z.enum(['interrupted', 'scope-reassigned']).nullable(), readOnlyReason: z.literal('legacy-record-limit').nullable()
  })),
  unassigned: z.array(strict({ ...importLocator, reason: z.literal('unassigned') })),
  chats: z.array(strict({ identity, sources: z.array(source).nonempty(), missingTranscript: z.boolean() })),
  counts: strict(counters)
});
const summary = z.discriminatedUnion('status', [
  ...['saved', 'partial'].map(status => strict({
    status: z.literal(status), ...coverageShape, ...counters, manifestPath: z.string().refine(path.isAbsolute)
  })),
  strict({ status: z.literal('empty'), ...coverageShape, ...counters }),
  strict({ status: z.literal('failed'), ...coverageShape, reason: z.enum([
    'invalid_input', 'unavailable', 'unsafe_storage', 'source_changed', 'archive_invalid', 'cancelled', 'io'
  ]) })
]);

export function failure(reason) {
  return summary.parse({ status: 'failed', ...coverage, reason });
}

function sourceKey(item) {
  switch (item.kind) {
    case 'tracked': return [item.kind, item.sourceId, item.attemptId ?? ''];
    case 'run': return [item.kind, item.runId, item.revision];
    case 'import': return [item.kind, item.importId, item.recordIndex];
    case 'asset': return [item.kind, item.snapshotHash, item.turnId, item.fileKey];
    default: throw new Error('invalid_source');
  }
}

function compareSources(left, right) {
  const a = sourceKey(left);
  const b = sourceKey(right);
  for (let i = 0; i < a.length; i++) {
    const difference = typeof a[i] === 'number' ? a[i] - b[i] : compareKeys(a[i], b[i]);
    if (difference) return difference;
  }
  return 0;
}

function account(data) {
  const counts = {
    knownChats: data.chats.length, withSnapshot: 0, fragmentsOnly: 0, noText: 0,
    verifiedAnswers: 0, rawRecords: 0, missingIds: 0, filesCopied: 0, missingFiles: 0,
    excluded: data.excluded, gaps: data.unreadable + (data.unfinishedImports ?? 0)
  };
  const members = new Map();
  const imports = new Map();
  for (const item of data.imports) {
    if (imports.has(item.importId)) throw new Error('duplicate_import');
    imports.set(item.importId, new Set());
    if (item.status !== 'complete') counts.gaps++;
  }
  function checkRecord(ref) {
    const indices = imports.get(ref.importId);
    if (!indices || indices.has(ref.recordIndex)) throw new Error('invalid_import_reference');
    indices.add(ref.recordIndex);
  }
  for (const ref of data.unassigned) {
    checkRecord(ref);
    counts.missingIds++;
    counts.gaps++;
  }
  function collect(file) {
    if (members.has(file.path) && members.get(file.path).bytes !== file.bytes) throw new Error('member_conflict');
    members.set(file.path, file);
  }
  let previous;
  for (const chat of data.chats) {
    const key = formatConversationIdentity(chat.identity);
    if (chat.identity.profileScopeId !== data.profileScopeId || (previous && compareKeys(previous, key) >= 0)) {
      throw new Error('invalid_group');
    }
    previous = key;
    let prior;
    let hasSnapshot = false;
    let hasFragment = false;
    const files = new Map();
    const versions = new Set();
    const incomplete = new Set();
    for (const ref of chat.sources) {
      if (prior && compareSources(prior, ref) >= 0) throw new Error('invalid_reference_order');
      prior = ref;
      switch (ref.kind) {
        case 'tracked': break;
        case 'asset': {
          const value = canonicalJson(ref.file);
          if (files.has(ref.fileKey)) {
            if (files.get(ref.fileKey) !== value) throw new Error('conflicting_asset');
            break;
          }
          files.set(ref.fileKey, value);
          if (ref.file.reason) {
            counts.missingFiles++;
            counts.gaps++;
          } else {
            counts.filesCopied++;
            collect(ref.file);
          }
          break;
        }
        case 'import':
          checkRecord(ref);
          if (ref.raw.reason) counts.gaps++;
          else {
            counts.rawRecords++;
            collect(ref.raw);
          }
          break;
        case 'run':
          for (const part of [ref.promptPrefix, ref.request, ref.answer]) {
            if (!part) continue;
            if (part.reason) counts.gaps++;
            else {
              hasFragment = true;
              collect(part);
            }
          }
          if (ref.answer.path) counts.verifiedAnswers++;
          break;
        default: throw new Error('invalid_source');
      }
      if (!ref.snapshot) continue;
      if (ref.snapshot.reason) {
        counts.gaps++;
      } else {
        hasSnapshot = true;
        versions.add(ref.snapshot.snapshotHash);
        for (const { turnId } of ref.snapshot.incompleteFiles || []) {
          incomplete.add(ref.snapshot.snapshotHash + '/' + turnId);
        }
        collect(ref.snapshot.original);
        collect(ref.snapshot.text);
      }
    }
    if (chat.sources.some(s => s.kind === 'asset' && !versions.has(s.snapshotHash))) throw new Error('unbound_asset');
    counts.gaps += incomplete.size;
    if (chat.missingTranscript === hasSnapshot) throw new Error('invalid_coverage');
    if (hasSnapshot) counts.withSnapshot++;
    else {
      if (hasFragment) counts.fragmentsOnly++;
      else counts.noText++;
      counts.gaps++;
    }
  }
  return { counts, members };
}

export function buildManifest({ profileScopeId, chats, excluded, unreadable, unfinishedImports, imports, unassigned }) {
  const data = {
    ...coverage, provider: 'chatgpt', profileScopeId, limitations: limits, excluded, unreadable,
    ...(unfinishedImports && { unfinishedImports }),
    imports: imports.sort((a, b) => compareKeys(a.importId, b.importId)),
    unassigned: unassigned.sort(compareSources),
    chats: [...chats.keys()].sort(compareKeys).map(key => {
      const { identity, sources } = chats.get(key);
      return { identity, sources: sources.sort(compareSources), missingTranscript: !sources.some(s => s.snapshot?.original) };
    })
  };
  const { counts, members } = account(data);
  const parsed = manifest.parse({ ...data, counts });
  assertNoForbiddenSecrets(parsed, { maxDepth: Infinity });
  return { bytes: encode(parsed), members, counts };
}

export function parseManifest(bytes) {
  const data = manifest.parse(JSON.parse(bytes.toString('utf8')));
  const { counts, members } = account(data);
  if (!encode({ ...data, counts, limitations: limits }).equals(bytes)) throw new Error('invalid_manifest');
  return { data, counts, members, bytes };
}

export function resultFor(bytes, manifestPath) {
  const { counts } = parseManifest(bytes);
  if (!counts.knownChats && !counts.gaps) return summary.parse({ status: 'empty', ...coverage, ...counts });
  return summary.parse({ status: counts.gaps ? 'partial' : 'saved', ...coverage, ...counts, manifestPath });
}
