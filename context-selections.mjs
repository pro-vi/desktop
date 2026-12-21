import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

import { detectForbiddenSecret } from './privacy-projection.mjs';

const exec = promisify(execFile);
const lineNumber = z.number().int().positive().safe();
const name = z.string().min(1).refine(s => s.trim() === s && s.isWellFormed() && !/[\x00-\x1f]/.test(s));
export const contextSelectionSchema = z.object({
  path: name,
  startLine: lineNumber.optional(),
  endLine: lineNumber.optional(),
  section: name.optional(),
  diff: z.enum(['unstaged', 'staged', 'head']).optional()
}).strict().refine(s => [s.startLine, s.section, s.diff].filter(Boolean).length === 1 &&
  (s.endLine === undefined || s.endLine >= s.startLine));

export function selectionError(reason, index) {
  const error = new Error('invalid_context_selection');
  error.data = { field: 'contextSelections', reason, index };
  return error;
}

export function parseContextSelections(raw, maxCount) {
  const parsed = z.array(contextSelectionSchema).min(1).max(maxCount).safeParse(raw);
  if (!parsed.success) throw selectionError('expected_path_and_one_selector', parsed.error.issues[0]?.path[0]);
  return parsed.data.map((item, index) => {
    if (!path.isAbsolute(item.path)) throw selectionError('absolute_path_required', index);
    const file = path.resolve(item.path);
    if (file.split(path.sep).some(part => /^\.env(?:\.|$)|^\.git$/i.test(part))) {
      throw selectionError('private_path', index);
    }
    return { ...item, path: file };
  });
}

function decode(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

// Discard unselected lines as we read, including a very long first line.
// Only lines ending in LF (including CRLF) or the last nonempty line count.
async function readLines(file, { startLine, endLine = startLine }, maxChars) {
  let line = 1;
  let length = 0;
  const pieces = [];
  for await (const chunk of file.createReadStream({ autoClose: false })) {
    if (chunk.includes(0)) throw selectionError('not_text');
    let i = 0;
    while (i < chunk.length) {
      const newline = chunk.indexOf(10, i);
      const end = newline < 0 ? chunk.length : newline + 1;
      if (line >= startLine) {
        length += end - i;
        if (length > 4 * maxChars) throw selectionError('over_budget');
        pieces.push(chunk.subarray(i, end));
      }
      if (newline < 0) break;
      if (line++ === endLine) return decode(Buffer.concat(pieces));
      i = end;
    }
  }
  if (line !== endLine || !pieces.length || pieces.at(-1).at(-1) === 10) throw selectionError('line_out_of_range');
  return decode(Buffer.concat(pieces));
}

function headingText(heading) {
  const walker = heading.walker();
  let text = '';
  for (let event; (event = walker.next());) {
    if (event.entering) text += event.node.literal || (event.node.type.endsWith('break') ? ' ' : '');
  }
  return text;
}

// Only document headings delimit sections. A quoted heading or a heading
// inside a code example must not change which lines leave the machine.
async function readSection(file, section) {
  const { Parser } = await import('commonmark');
  const text = decode(await file.readFile());
  if (text.includes('\0')) throw selectionError('not_text');
  const doc = new Parser().parse(text);
  let match;
  for (let node = doc.firstChild; node; node = node.next) {
    if (node.type !== 'heading') continue;
    if (match && !match.end && node.level <= match.level) match.end = node.sourcepos[0][0] - 1;
    if (headingText(node) !== section) continue;
    if (match) throw selectionError('section_ambiguous');
    match = { level: node.level, start: node.sourcepos[0][0] - 1 };
  }
  if (!match) throw selectionError('section_not_found');
  return text.split(/\r\n?|\n/).slice(match.start, match.end).join('\n');
}

async function gitPatch(file, diff, maxChars) {
  const name = path.basename(file);
  const git = async args => {
    const { stdout } = await exec('git', [
      '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args, '--', name
    ], {
      cwd: path.dirname(file), encoding: 'buffer', timeout: 30_000, windowsHide: true,
      maxBuffer: 4 * maxChars + 4096,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1'
      }
    });
    return decode(stdout);
  };
  // Git can run a repository's clean filter just to read working tree bytes.
  const attr = await git(['check-attr', '-z', 'filter']);
  if (!['unspecified', 'unset'].some(value => attr === name + '\0filter\0' + value + '\0')) {
    throw selectionError('git_filter');
  }
  const result = await git([
    'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=all',
    '--relative', '--raw', '-z', '--patch', '--unified=3',
    ...(diff === 'staged' ? ['--cached'] : diff === 'head' ? ['HEAD'] : [])
  ]);
  if (!result) throw selectionError('no_changes');
  // A pathspec can still name a directory. Require exactly one ordinary file
  // in the NUL-delimited raw record before accepting the following patch.
  const [modes, changed, separator, patch, extra] = result.split('\0');
  if (!/^:(?:100[0-7]{3}|000000) (?:100[0-7]{3}|000000) /.test(modes) ||
      changed !== name || separator !== '' || extra !== undefined || !patch?.includes('\n@@ ')) {
    throw selectionError('expected_one_text_diff');
  }
  return patch;
}

export async function readContextSelection(item, { maxChars, maxSourceBytes, index }) {
  const { path: filePath, startLine, endLine = startLine, section, diff } = item;
  try {
    const stat = await fs.lstat(filePath).catch(error => {
      if (diff && error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && !stat.isFile()) throw selectionError('not_regular_file');
    let text;
    if (diff) {
      text = await gitPatch(filePath, diff, maxChars);
    } else {
      const file = await fs.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = await file.stat();
        if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw selectionError('file_changed');
        if (section && opened.size > maxSourceBytes) throw selectionError('section_source_too_large');
        text = section ? await readSection(file, section) : await readLines(file, item, maxChars);
      } finally {
        await file.close();
      }
    }
    if (text.length > maxChars) throw selectionError('over_budget');
    if (!text.trim()) throw selectionError('empty_selection');
    if (detectForbiddenSecret(text).forbidden) throw selectionError('sensitive_text');
    const label = diff ? diff + ' diff' : section ? 'section ' + section : 'lines ' + startLine + '-' + endLine;
    return { text, label, fileBytes: stat?.size ?? 0 };
  } catch (error) {
    if (error.message === 'invalid_context_selection') throw selectionError(error.data.reason, index);
    throw selectionError(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'over_budget' :
      diff ? 'git_diff_unavailable' : 'file_unavailable_or_invalid_utf8', index);
  }
}
