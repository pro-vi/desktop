import path from 'node:path';
import { runWarnings, sha256 } from './history-export-contract.mjs';
import { privateFileSystem as disk } from './private-filesystem.mjs';
import { assertNoForbiddenSecrets } from './privacy-projection.mjs';
import { endOffset, findTextOccurrence, textMatchExcerpt, transcriptSearchPattern } from './transcript-query.mjs';
import { PROVIDER_CONVERSATION_ID_PATTERN, parseProfileScopeId } from './conversation-identity.mjs';
import reader from './ui/history-reader.cjs';

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const invalid = () => { throw Error('invalid_input'); };

function integer(value, min, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(value) || Number(value) < min || Number(value) > max) invalid();
  return Number(value);
}

function flags(args, allowed) {
  const options = Object.create(null);
  while (args.length) {
    const key = args.shift();
    if (!allowed.includes(key) || Object.hasOwn(options, key)) invalid();
    if (['--reply', '--versions', '--meaning', '--list', '--flexible-whitespace'].includes(key)) options[key] = true;
    else {
      if (!args.length) invalid();
      options[key] = args.shift();
    }
  }
  return options;
}

async function loadIndex(stateDir, file) {
  if (!file || !/^[a-f0-9]{64}\.json$/.test(path.basename(file)) ||
      file !== path.join(stateDir, 'history-indexes', path.basename(file))) invalid();
  const bytes = await disk.readPrivateFile(file, { boundaryPath: stateDir, maxBytes: Number.MAX_SAFE_INTEGER });
  if (sha256(bytes) + '.json' !== path.basename(file)) throw Error('archive_invalid');
  const data = JSON.parse(bytes.toString('utf8'));
  if (data.kind !== 'agentify-history-index' || !Array.isArray(data.entries) || !Array.isArray(data.texts)) {
    throw Error('archive_invalid');
  }
  if (data.info.profileScopeId !== null) parseProfileScopeId(data.info.profileScopeId, { provider: 'chatgpt' });
  return data;
}

async function readQuery(stdin, signal) {
  if (stdin.isTTY) invalid();
  const chunks = [];
  let bytes = 0;
  const stop = () => stdin.destroy();
  signal?.throwIfAborted();
  signal?.addEventListener('abort', stop, { once: true });
  try {
    for await (const chunk of stdin) {
      bytes += chunk.length;
      if (bytes > 4096) invalid();
      chunks.push(chunk);
    }
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  let query;
  try { query = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)).replace(/\r?\n$/, ''); }
  catch { invalid(); }
  if (!query.trim() || query.includes('\0')) invalid();
  return query;
}

function checkedWarnings(entry) {
  const { warnings } = entry;
  if (entry.kind === 'run' ? !runWarnings.safeParse(warnings).success : warnings !== undefined) {
    throw Error('archive_invalid');
  }
  return warnings;
}

function summary(entry, hit) {
  return {
    hit, chat: entry.chat, project: entry.project, kind: entry.kind, role: entry.role,
    ...(entry.scopeInferred && { scopeInferred: true }),
    ...(entry.member && { fileState: entry.member.reason || 'copied' })
  };
}

// Several versions can repeat a question verbatim with different replies.
// Prefer the live library's choice at export time, then the newer capture.
function prefer(entry, previous) {
  if (entry.latest !== previous.latest) return entry.latest;
  const current = entry.capturedAt ?? entry.savedAt ?? '';
  const prior = previous.capturedAt ?? previous.savedAt ?? '';
  if (current !== prior) return current > prior;
  return entry.replies?.length && !previous.replies?.length;
}

async function search({ stateDir, indexPath, data, stdin, args, signal }) {
  const opts = flags(args, [
    '--chat', '--role', '--project', '--limit', '--preview', '--offset', '--versions', '--meaning', '--list',
    '--occurrence', '--flexible-whitespace'
  ]);
  const chat = opts['--chat'], role = opts['--role'], project = opts['--project'];
  if (chat !== undefined && !PROVIDER_CONVERSATION_ID_PATTERN.test(chat)) invalid();
  if (role !== undefined && !['user', 'assistant', 'file', 'system', 'tool', 'unknown', 'prefix'].includes(role)) invalid();
  if (project !== undefined && !reader.validProject(project)) invalid();
  const limit = integer(opts['--limit'] ?? '5', 1, 100);
  const preview = integer(opts['--preview'] ?? '0', 0, 1000);
  const offset = integer(opts['--offset'] ?? '0', 0);
  if (opts['--list'] && opts['--meaning']) invalid();
  const selectMatch = opts['--occurrence'] !== undefined || opts['--flexible-whitespace'];
  if (selectMatch && (opts['--list'] || opts['--meaning'])) invalid();
  const wanted = opts['--occurrence'] === 'last' ? 'last' : integer(opts['--occurrence'] ?? '1', 1);
  const query = opts['--list'] ? null : await readQuery(stdin, signal);
  let candidates;
  if (opts['--meaning']) {
    const { meaningMatches } = await import('./history-meaning.mjs');
    candidates = await meaningMatches({ stateDir, indexPath, data, query, signal });
  }
  const pattern = query && transcriptSearchPattern(query, opts['--flexible-whitespace']);
  const matches = new Map(), groups = new Map();
  for (const [hit, entry] of data.entries.entries()) {
    if ((chat && entry.chat !== chat) || (role && entry.role !== role) || (project && entry.project !== project)) continue;
    if (pattern && !matches.has(entry.text)) {
      matches.set(entry.text, findTextOccurrence(data.texts[entry.text], pattern, wanted));
    }
    const start = pattern ? matches.get(entry.text)?.matchStart ?? -1 : 0;
    const candidate = candidates?.get(entry.text);
    if (start < 0 && !candidate) continue;
    const key = opts['--list'] || opts['--versions'] || entry.member ? hit :
      JSON.stringify([entry.chat, entry.project, entry.role, entry.text]);
    if (groups.has(key)) {
      const group = groups.get(key);
      group.occurrences++;
      if (prefer(entry, data.entries[group.hit])) group.hit = hit;
      continue;
    }
    groups.set(key, { hit, start, occurrences: 1, candidate });
  }
  const ordered = [...groups.values()];
  if (candidates) ordered.sort((a, b) => Number(b.start >= 0) - Number(a.start >= 0) ||
    (b.candidate?.similarity ?? -1) - (a.candidate?.similarity ?? -1));
  const hits = ordered.slice(offset, offset + limit).map(({ hit, start, occurrences, candidate }) => {
    const entry = data.entries[hit];
    const result = { ...summary(entry, hit), start, occurrences };
    const warnings = preview && checkedWarnings(entry);
    if (warnings && Object.keys(warnings).length) result.warnings = warnings;
    if (!pattern) {
      const text = data.texts[entry.text];
      if (preview) result.preview = text.slice(0, endOffset(text, preview));
    } else if (start < 0) {
      const text = data.texts[entry.text];
      result.match = 'candidate';
      result.start = candidate.start;
      result.end = candidate.end;
      if (preview) result.preview = text.slice(candidate.start, endOffset(text, Math.min(candidate.end, candidate.start + preview)));
    } else if (preview || selectMatch) {
      const text = data.texts[entry.text];
      const match = matches.get(entry.text);
      const excerpt = match.excerpt ??= textMatchExcerpt(text, pattern, match, preview);
      if (selectMatch) {
        result.matchNumber = excerpt.occurrence;
        result.end = excerpt.matchEnd;
        if (excerpt.nextMatchStart !== undefined) result.nextMatchStart = excerpt.nextMatchStart;
        if (preview && excerpt.matchTruncated) result.matchTruncated = true;
      }
      if (preview) {
        result.preview = text.length <= preview ? text : excerpt.text;
        result.previewStart = text.length <= preview ? 0 : excerpt.textStart;
      }
    }
    return result;
  });
  return { hits, ...(candidates ? { ranked: groups.size } : { total: groups.size }),
    ...(offset + hits.length < groups.size && { next: offset + hits.length }) };
}

async function filePath(stateDir, info, member, signal) {
  if (member.reason) return undefined;
  if (!hash(info.archive) || !hash(member.sha256) || member.type !== 'bin') throw Error('archive_invalid');
  const scope = sha256(JSON.stringify(['chatgpt', info.profileScopeId]));
  const file = path.join(stateDir, 'history-exports', scope, info.archive, 'members', member.sha256 + '.bin');
  const { hashFile } = await import('./history-export.mjs');
  await disk.withStoredFile(file, { boundaryPath: stateDir, maxBytes: member.bytes }, async (handle, stat) => {
    if (stat.size !== member.bytes || await hashFile(handle, signal) !== member.sha256) throw Error('archive_invalid');
  });
  return file;
}

async function read(stateDir, data, args, signal) {
  let hit = integer(args.shift(), 0);
  const opts = flags(args, ['--start', '--chars', '--reply']);
  const start = integer(opts['--start'] ?? '0', 0);
  const length = integer(opts['--chars'] ?? '1000', 2, 50000);
  let entry = data.entries[hit];
  if (!entry) invalid();
  if (opts['--reply']) {
    if (entry.role !== 'user') invalid();
    if (!entry.replies?.length) return { missingReply: true, reason: entry.missingReply };
    hit = entry.replies[0];
    const reply = data.entries[hit];
    if (reply?.role !== 'assistant' || reply.version !== entry.version || reply.chat !== entry.chat) throw Error('archive_invalid');
    entry = reply;
  }
  const text = data.texts[entry.text];
  if (start > text.length || endOffset(text, start) !== start) invalid();
  const end = endOffset(text, Math.min(text.length, start + length));
  return {
    ...summary(entry, hit), version: entry.version, turnId: entry.turnId, ordinal: entry.ordinal,
    replies: entry.replies?.slice(0, 1), replyCount: entry.role === 'user' ? (entry.replies?.length ?? 0) : undefined,
    moreReplies: entry.nextReply == null ? undefined : [entry.nextReply],
    capturedAt: entry.capturedAt, savedAt: entry.savedAt,
    latest: entry.latest, filesState: entry.filesState,
    scopeInferred: entry.scopeInferred, warnings: checkedWarnings(entry), sha256: entry.sha256,
    ...(entry.member
      ? { fileKey: entry.fileKey, ownership: entry.ownership, filePath: await filePath(stateDir, data.info, entry.member, signal) }
      : { text: text.slice(start, end), start, chars: text.length, ...(end < text.length && { next: end }) })
  };
}

export async function historyLookup({ mode, args, stateDir, signal, stdin = process.stdin }) {
  const file = args.shift();
  if (!file) invalid();
  if (mode === 'index-history') {
    if (args.length || (file !== '--reads' && !path.isAbsolute(file))) invalid();
    const { indexHistory } = await import('./history-index.mjs');
    return indexHistory({ stateDir, signal, source: file });
  }
  const data = await loadIndex(stateDir, file);
  if (mode === 'embed-history') {
    const { embedHistory } = await import('./history-meaning.mjs');
    const reuse = flags(args, ['--reuse'])['--reuse'];
    const previous = reuse && { indexPath: reuse, data: await loadIndex(stateDir, reuse) };
    return embedHistory({ stateDir, indexPath: file, data, previous, signal });
  }
  const value = mode === 'read-history' ? await read(stateDir, data, args, signal) :
    await search({ stateDir, indexPath: file, data, stdin, args, signal });
  signal?.throwIfAborted();
  const result = { status: 'ready', profileScopeId: data.info.profileScopeId, completeness: data.info.completeness, ...value };
  assertNoForbiddenSecrets(result, { maxDepth: Infinity });
  return result;
}
