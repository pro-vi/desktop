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

export function assertPublicPath(file, index) {
  if (file.split(path.sep).some(part => /^\.env(?:\.|$)|^\.git$/i.test(part))) {
    throw selectionError('private_path', index);
  }
}

export function parseContextSelections(raw, maxCount) {
  const parsed = z.array(contextSelectionSchema).min(1).max(maxCount).safeParse(raw);
  if (!parsed.success) throw selectionError('expected_path_and_one_selector', parsed.error.issues[0]?.path[0]);
  return parsed.data.map((item, index) => {
    if (!path.isAbsolute(item.path)) throw selectionError('absolute_path_required', index);
    const file = path.resolve(item.path);
    assertPublicPath(file, index);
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
async function readSections(file, titles, maxChars) {
  const { Parser } = await import('commonmark');
  const text = decode(await file.readFile());
  if (text.includes('\0')) throw selectionError('not_text');
  const doc = new Parser().parse(text);
  const lines = text.split(/\r\n?|\n/);
  const found = new Map();
  const open = [];
  for (let node = doc.firstChild; node; node = node.next) {
    if (node.type !== 'heading') continue;
    let start = node.sourcepos[0][0] - 1;
    while (open.length && node.level <= open.at(-1).level) open.pop().end = start;
    const title = headingText(node);
    if (!titles.has(title)) continue;
    if (found.has(title)) throw selectionError('section_ambiguous');
    const last = node.sourcepos[1][0];
    if (last - start > 2) {
      // CommonMark 0.31.2 keeps leading link definitions in a Setext
      // heading's source span. Its paragraph range excludes them.
      const paragraph = new Parser().parse(lines.slice(start, last - 1).join('\n')).lastChild;
      if (paragraph?.type !== 'paragraph') throw selectionError('section_ambiguous');
      start += paragraph.sourcepos[0][0] - 1;
    }
    const section = { level: node.level, start };
    open.push(section);
    found.set(title, section);
  }
  const excerpts = new Map();
  for (const [title, { start, end }] of found) {
    const excerpt = lines.slice(start, end).join('\n');
    if (excerpt.length > maxChars) throw selectionError('over_budget');
    excerpts.set(title, excerpt);
  }
  return excerpts;
}

async function gitPatch(cwd, name, diff, maxChars) {
  const git = async args => {
    const { stdout } = await exec('git', [
      '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args, '--', name
    ], {
      cwd, encoding: 'buffer', timeout: 30_000, windowsHide: true,
      maxBuffer: 4 * maxChars + 4096,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1'
      }
    });
    return decode(stdout);
  };
  // Git 2.50.1 prints the same value for an absent filter and a driver
  // named "unspecified". List assigned attributes before reading the tree.
  const attrs = (await git(['check-attr', '-z', '--all'])).split('\0');
  if (attrs.some((value, i) => i % 3 === 1 && value === 'filter')) {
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

export async function readContextSelection(item, { maxChars, maxSourceBytes, index, sections }) {
  const { path: filePath, startLine, endLine = startLine, section, diff } = item;
  try {
    // A tracked deletion may also have removed the containing directory.
    let dir = path.dirname(filePath);
    let cwd;
    for (;;) {
      try { cwd = await fs.realpath(dir); break; } catch (error) {
        if (!diff || error.code !== 'ENOENT' || path.dirname(dir) === dir) throw error;
        dir = path.dirname(dir);
      }
    }
    const relative = path.relative(dir, filePath);
    assertPublicPath(path.resolve(cwd, relative), index);
    const stat = await fs.lstat(filePath).catch(error => {
      if (diff && error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && !stat.isFile()) throw selectionError('not_regular_file');
    let text;
    if (diff) {
      text = await gitPatch(cwd, relative.split(path.sep).join('/'), diff, maxChars);
    } else if (section && sections.excerpts) {
      text = sections.excerpts.get(section);
    } else {
      const file = await fs.open(path.resolve(cwd, relative), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const opened = await file.stat();
        if (opened.dev !== stat.dev || opened.ino !== stat.ino) throw selectionError('file_changed');
        if (section && opened.size > maxSourceBytes) throw selectionError('section_source_too_large');
        if (section) {
          sections.excerpts = await readSections(file, sections.titles, maxChars);
          text = sections.excerpts.get(section);
        } else {
          text = await readLines(file, item, maxChars);
        }
      } finally {
        await file.close();
      }
    }
    if (text === undefined) throw selectionError('section_not_found');
    if (text.length > maxChars) throw selectionError('over_budget');
    if (!text.trim()) throw selectionError('empty_selection');
    if (detectForbiddenSecret(text).forbidden) throw selectionError('sensitive_text');
    const label = diff ? diff + ' diff' : section ? 'section ' + section : 'lines ' + startLine + '-' + endLine;
    return { text, label, stat };
  } catch (error) {
    if (error.message === 'invalid_context_selection') throw selectionError(error.data.reason, index);
    throw selectionError(error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'over_budget' :
      diff ? 'git_diff_unavailable' : 'file_unavailable_or_invalid_utf8', index);
  }
}
