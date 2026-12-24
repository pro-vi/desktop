import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFileSync } from 'node:child_process';

import { prepareQueryContext } from '../context-packer.mjs';

test('whole-file inputs cannot include another name for a selected file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-same-file-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const alias = path.join(dir, 'other.md');
  const folder = path.join(dir, '.git');
  const link = path.join(dir, 'linked');
  await fs.writeFile(file, 'included\nnot requested\n');
  await fs.link(file, alias);
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'config'), 'private');
  await fs.symlink(folder, link, 'dir');
  const pack = (p, extra) => prepareQueryContext({
    prompt: 'Check', contextSelections: [{ path: p, startLine: 1 }], ...extra
  });
  assert.match((await pack(file)).prompt, /included/);
  for (const extra of [{ contextPaths: [alias] }, { attachments: [alias] }]) {
    await assert.rejects(pack(file, extra), e => e.data.reason === 'also_included_whole');
  }
  await assert.rejects(pack(path.join(link, 'config')), e => e.data.reason === 'private_path');
});

test('a split before a supplementary character keeps both halves in the next chunk', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-chunk-unicode-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'symbols.txt');
  await fs.writeFile(file, 'abc🦉fg');
  for (const args of [{ contextPaths: [file] }, { contextSelections: [{ path: file, startLine: 1 }] }]) {
    const packed = await prepareQueryContext({ prompt: 'Read', maxChunkChars: 4, ...args });
    assert.equal(packed.context.inlineFiles[0].inlinedChars, 7);
    assert.equal(packed.context.inlineFiles[0].truncated, false);
    assert.ok(packed.prompt.isWellFormed());
    assert.match(packed.prompt, /🦉fg/);
  }
});

test('a Setext section does not start at the link definitions above it', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-setext-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes.md');
  await fs.writeFile(file, '# Other\n[link]: /omitted\nPublic\n===\nselected\n# After\nalso private\n');
  const { prompt } = await prepareQueryContext({ prompt: 'Read', contextSelections: [{ path: file, section: 'Public' }] });
  assert.match(prompt, /Public\n===\nselected/);
  assert.doesNotMatch(prompt, /Other|omitted|private|After/);
});

test('Git selections cannot run named filters, including names that look like attribute states', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-git-filters-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  const file = path.join(dir, 'sample.txt');
  await fs.writeFile(file, 'first\n');
  git('add', '--', 'sample.txt');
  await fs.writeFile(file, 'second line\n');
  const select = () => prepareQueryContext({ prompt: 'Read', contextSelections: [{ path: file, diff: 'unstaged' }] });
  assert.match((await select()).prompt, /\+second line/);
  for (const filter of ['normal', 'unset', 'unspecified']) {
    git('config', 'filter.' + filter + '.clean', 'echo ran >> filter-ran && cat');
    await fs.writeFile(path.join(dir, '.gitattributes'), 'sample.txt filter=' + filter + '\n');
    await assert.rejects(select(), e => e.data.reason === 'git_filter');
    await assert.rejects(fs.stat(path.join(dir, 'filter-ran')), { code: 'ENOENT' });
  }
});

test('different selections from one Markdown file read its contents once per query', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-headings-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'notes.md');
  await fs.writeFile(file, '# First\ninitial\n# Second\nnext\n# Third\nunrelated');
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (p, ...args) => {
    const handle = await open(p, ...args);
    if (p === file) {
      const read = handle.readFile.bind(handle);
      handle.readFile = (...params) => { reads++; return read(...params); };
    }
    return handle;
  });
  const pack = () => prepareQueryContext({
    prompt: 'Review',
    contextSelections: ['Second', 'First'].map(section => ({ path: file, section }))
  });
  const first = await pack();
  assert.match(first.prompt, /# Second\nnext[\s\S]*# First\ninitial/);
  assert.doesNotMatch(first.prompt, /unrelated/);
  assert.equal(reads, 1);
  await fs.writeFile(file, '# First\nrevised\n# Second\nnext');
  assert.match((await pack()).prompt, /revised/);
  assert.equal(reads, 2);
});

test('selected lines reach past the ordinary file prefix and Markdown sections stop at their next sibling', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-slices-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const code = path.join(dir, 'source.ts');
  const notes = path.join(dir, 'notes.md');
  await fs.writeFile(code, 'unrelated\n'.repeat(9000) + 'const day = "水🦉";\r\nreturn day;\r\nprivate end');
  await fs.writeFile(notes, [
    'Before', '======', 'private start', '~~~', '## Records', '~~~', '> ## Records', '## **Records**',
    'names', '### Nested', 'with value', '```js', '# still code', '```', 'End', '---', 'private end'
  ].join('\r\n'));
  const image = path.join(dir, 'map.png');
  await fs.writeFile(image, Buffer.from([0, 0, 0]));
  const result = await prepareQueryContext({
    prompt: 'Check this.', promptPrefix: 'Review', attachments: [image],
    contextSelections: [{ path: code, startLine: 9001, endLine: 9002 }, { path: notes, section: 'Records' }]
  });
  assert.match(result.prompt, /source\.ts.*9001.*9002/);
  assert.match(result.prompt, /const day = "水🦉";\r?\nreturn day;/);
  assert.match(result.prompt, /## \*\*Records\*\*[\s\S]+### Nested[\s\S]+# still code/);
  assert.doesNotMatch(result.prompt, /private|unrelated|^> ##|^End$|agentify-slices-/m);
  assert.ok(result.prompt.startsWith('Review') && result.prompt.endsWith('Check this.'));
  assert.deepEqual(result.attachments, [image]);
  assert.equal(result.context.summary.filesScanned, 2);
  assert.equal(result.context.summary.inlineFileCount, 2);
  assert.equal(result.context.summary.truncatedCount, 0);
  assert.doesNotMatch(JSON.stringify(result.context), /const day|still code/);
  const full = await prepareQueryContext({ prompt: 'Compare', contextSelections: [{ path: notes, section: 'End' }] });
  assert.match(full.prompt, /private end/);
  assert.doesNotMatch(full.prompt, /private start/);
});

test('selections reject missing, ambiguous, unsafe and over-budget input without falling back to a whole file', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-required-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'source.md');
  const link = path.join(dir, 'link.md');
  await fs.writeFile(file, '# Title\nfirst\n# Title\nsecond\n');
  await fs.symlink(file, link);
  for (const [suffix, bytes] of [
    ['binary', Buffer.from([65, 0, 66])], ['bad-utf8', Buffer.from([65, 255, 66])],
    ['private', 'https://oaiusercontent.com/file-fixture'], ['.env', 'fixture']
  ]) await fs.writeFile(path.join(dir, suffix), bytes);
  const line = { path: file, startLine: 2, endLine: 2 };
  const pack = (selection, extra = {}) => prepareQueryContext({ prompt: 'Check', contextSelections: [selection], ...extra });
  for (const invalid of [
    { path: file }, { ...line, endLine: 1 }, { ...line, startLine: 1.5 }, { ...line, startLine: 0 },
    { ...line, section: 'Title' }, { ...line, typo: 1 }, { path: file, section: 'Title' },
    { path: file, section: 'Missing' }, { ...line, endLine: 5 }, { ...line, path: link }, { ...line, path: dir },
    ...['binary', 'bad-utf8', 'private', '.env', 'absent'].map(s => ({ path: path.join(dir, s), startLine: 1, endLine: 1 }))
  ]) await assert.rejects(pack(invalid), /context_selection/);
  for (const extra of [
    { maxContextChars: 4 }, { maxFileChars: 3 }, { maxChunkChars: 2, maxChunksPerFile: 2 },
    { maxFiles: 1, contextSelections: [line, { ...line, startLine: 4, endLine: 4 }] },
    { attachments: [file] }, { contextPaths: [file] }
  ]) await assert.rejects(pack(line, extra), /context_selection/);
  assert.match((await pack(line)).prompt, /first/);
});

test('Git selections are literal single-file patches and distinguish index, working tree and HEAD', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-git-selection-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  const name = 'src/-test[1].txt';
  const file = path.join(dir, name);
  const decoy = path.join(dir, 'src/-test1.txt');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, 'original\n');
  await fs.writeFile(decoy, 'original\n');
  git('add', '--', 'src');
  // Build the fixture commit without using the configured identity.
  const tree = git('write-tree').toString().trim();
  const stamp = 'Fixture <> 1600000000 +0000';
  const commit = execFileSync('git', ['hash-object', '-t', 'commit', '-w', '--stdin'], {
    cwd: dir, input: `tree ${tree}\nauthor ${stamp}\ncommitter ${stamp}\n\nfixture\n`
  }).toString().trim();
  git('update-ref', 'HEAD', commit);
  const select = (diff, selected = file, options = {}) => prepareQueryContext({
    prompt: 'Review', contextSelections: [{ path: selected, diff }], ...options
  });
  await assert.rejects(select('unstaged'), /context_selection/);
  await fs.writeFile(file, 'in index\n');
  await fs.writeFile(decoy, 'unrelated\n');
  git('add', '--', 'src');
  await fs.writeFile(file, 'in work tree\n');
  await fs.writeFile(decoy, 'private\n');
  git('config', 'diff.external', 'exit 15');
  for (const [diff, removed, added] of [
    ['staged', 'original', 'in index'], ['unstaged', 'in index', 'in work tree'], ['head', 'original', 'in work tree']
  ]) {
    const { prompt, attachments } = await select(diff);
    assert.ok(prompt.includes('-' + removed + '\n+' + added), diff);
    assert.doesNotMatch(prompt, /unrelated|private/);
    assert.deepEqual(attachments, []);
  }
  await assert.rejects(select('staged', dir), /context_selection/);
  await assert.rejects(select('staged', file, { maxFileChars: 8 }), /context_selection/);
  await assert.rejects(select('unstaged', path.join(dir, 'src', '*')), /context_selection/);
  await fs.writeFile(file, Buffer.from([0, 1]));
  await assert.rejects(select('unstaged'), /context_selection/);
  await fs.unlink(file);
  assert.match((await select('unstaged')).prompt, /-in index/);
  await fs.unlink(decoy);
  await fs.rmdir(path.dirname(file));
  assert.match((await select('unstaged')).prompt, /-in index/);
});

test('context-packer: packs text files and auto-attaches binary files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-'));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'src', 'index.js'), 'export function sprite(){ return "ok"; }\n', 'utf8');
  await fs.writeFile(path.join(dir, 'sprite.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  const packed = await prepareQueryContext({
    prompt: 'Use this repo context.',
    promptPrefix: 'Be concise.',
    contextPaths: [path.join(dir, 'sprite.png'), path.join(dir, 'src', 'index.js')]
  });

  assert.match(packed.prompt, /Be concise\./);
  assert.match(packed.prompt, /Packed Context Summary/);
  assert.match(packed.prompt, /src\/index\.js/);
  assert.match(packed.prompt, /Use this repo context\./);
  assert.ok(packed.attachments.some((p) => p.endsWith('sprite.png')));
  assert.equal(packed.context.filesScanned >= 2, true);
  assert.equal(packed.context.summary.inlineFileCount >= 1, true);
  assert.equal(packed.context.summary.autoAttachmentCount, 1);
  assert.equal(Array.isArray(packed.context.summary.autoAttachments), true);
});

test('context-packer: chunks large files within budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-big-'));
  const large = Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n');
  await fs.writeFile(path.join(dir, 'big.ts'), large, 'utf8');

  const packed = await prepareQueryContext({
    prompt: 'Summarize.',
    contextPaths: [path.join(dir, 'big.ts')],
    maxContextChars: 5000,
    maxChunkChars: 1000,
    maxChunksPerFile: 2,
    maxInlineFiles: 1
  });

  assert.match(packed.prompt, /chunk 1\/2/);
  assert.match(packed.prompt, /big\.ts/);
  assert.ok(packed.prompt.length <= 7000);
  assert.equal(packed.context.summary.inlineChunkCount >= 1, true);
});

test('context-packer: ignores blank explicit attachments instead of resolving cwd', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-attach-'));
  const target = path.join(dir, 'note.txt');
  await fs.writeFile(target, 'hello\n', 'utf8');

  const packed = await prepareQueryContext({
    prompt: 'Use attachment only.',
    attachments: ['   ', target, ''],
    cwd: dir
  });

  assert.deepEqual(packed.attachments, [target]);
  assert.equal(packed.context.summary.explicitAttachmentCount, 1);
});

test('context-packer: rejects missing explicit attachments early', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-missing-attach-'));
  const missing = path.join(dir, 'missing.png');

  await assert.rejects(
    async () =>
      await prepareQueryContext({
        prompt: 'Use attachment only.',
        attachments: [missing],
        cwd: dir
      }),
    /missing_attachment_path/
  );
});

test('context-packer: skips a symlinked file named in context paths', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-symlink-'));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-outside-'));
  const outsideFile = path.join(outsideDir, 'secret.txt');
  await fs.writeFile(outsideFile, 'outside-secret\n', 'utf8');
  const insideFile = path.join(dir, 'inside.txt');
  await fs.writeFile(insideFile, 'inside\n', 'utf8');
  await fs.symlink(outsideFile, path.join(dir, 'secret-link.txt'));

  const packed = await prepareQueryContext({
    prompt: 'Summarize.',
    contextPaths: [insideFile, path.join(dir, 'secret-link.txt')]
  });

  assert.deepEqual(packed.context.summary.inlineFiles, ['inside.txt']);
  assert.doesNotMatch(packed.prompt, /outside-secret/);
  assert.equal(packed.attachments.some((p) => p.includes('secret-link.txt')), false);
  assert.equal(packed.context.filesScanned, 1);
  assert.equal(packed.context.summary.omittedCount, 0);
});

test('context-packer: prioritizes source files over dotfiles and workflow metadata', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-priority-'));
  await fs.mkdir(path.join(dir, '.github', 'workflows'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, '.gitignore'), 'node_modules/\n', 'utf8');
  await fs.writeFile(path.join(dir, '.github', 'workflows', 'ci.yml'), 'name: CI\n', 'utf8');
  await fs.writeFile(path.join(dir, 'src', 'main.js'), 'export const run = () => 42;\n', 'utf8');

  const packed = await prepareQueryContext({
    prompt: 'Summarize.',
    contextPaths: ['.gitignore', '.github/workflows/ci.yml', 'src/main.js'].map((name) => path.join(dir, name)),
    maxInlineFiles: 1,
    maxContextChars: 10000
  });

  assert.match(packed.prompt, /src\/main\.js/);
  assert.equal(packed.context.summary.inlineFiles.length, 1);
  assert.match(packed.context.summary.inlineFiles[0], /src\/main\.js$/);
  assert.equal(packed.context.summary.omittedByReason.inline_limit, 2);
});

test('context-packer: reports a file cut at the read sample, not only one cut by chunking', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-truncated-'));
  await fs.writeFile(path.join(dir, 'big.md'), 'x'.repeat(30_000), 'utf8');
  await fs.writeFile(path.join(dir, 'small.md'), 'whole file\n', 'utf8');

  // The default budget reads 18,000 chars and chunks them into exactly 3 x 6,000,
  // so chunking alone never sees the missing 12,000.
  const packed = await prepareQueryContext({
    prompt: 'Count the x characters.',
    contextPaths: [path.join(dir, 'big.md'), path.join(dir, 'small.md')],
    maxFileChars: 18_000,
    maxChunkChars: 6_000,
    maxChunksPerFile: 3
  });

  assert.match(packed.prompt, /### File: big\.md \(chunk 3\/3\+\)/);
  assert.equal(packed.context.summary.truncatedCount, 1);
  assert.deepEqual(packed.context.summary.truncatedFiles, [{ path: 'big.md', inlinedChars: 18_000, fileBytes: 30_000 }]);
  assert.equal(packed.context.summary.inlineFiles.length, 2);
  assert.equal(packed.context.summary.omittedCount, 0);
});

test('context-packer: reports a file whose later chunks did not fit the context budget', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-budget-cut-'));
  await fs.writeFile(path.join(dir, 'doc.md'), 'y'.repeat(9_000), 'utf8');

  const packed = await prepareQueryContext({
    prompt: 'Read it.',
    contextPaths: [path.join(dir, 'doc.md')],
    maxContextChars: 4_000,
    maxFileChars: 9_000,
    maxChunkChars: 3_000,
    maxChunksPerFile: 3
  });

  assert.equal(packed.context.summary.truncatedCount, 1);
  assert.deepEqual(packed.context.summary.truncatedFiles, [{ path: 'doc.md', inlinedChars: 3_000, fileBytes: 9_000 }]);
});

test('context-packer: refuses a folder in context paths, named directly or through a link', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-context-folder-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const project = path.join(dir, 'project');
  const file = path.join(dir, 'notes.md');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, '.env'), 'fixture\n');
  await fs.writeFile(file, 'notes\n');
  await fs.symlink(project, path.join(dir, 'project-link'), 'dir');
  await fs.symlink(path.join(dir, 'gone'), path.join(dir, 'dangling-link'));

  for (const input of [project, 'project', 'project/', 'project-link', '.']) {
    await assert.rejects(
      prepareQueryContext({ prompt: 'Read', contextPaths: [file, input], cwd: dir }),
      (error) => error.message === 'context_path_is_folder' && error.data.input === input &&
        error.data.path === path.resolve(dir, input) && /contextSelections.*attachments/.test(error.data.detail),
      input
    );
  }
  // A folder past the file limit is refused too, not dropped with the rest.
  await assert.rejects(prepareQueryContext({ prompt: 'Read', contextPaths: [file, project], maxFiles: 1 }), /context_path_is_folder/);
  // A link that names no folder stays unpacked and unrefused.
  const packed = await prepareQueryContext({ prompt: 'Read', contextPaths: [file, path.join(dir, 'dangling-link')] });
  assert.deepEqual(packed.context.summary.inlineFiles, ['notes.md']);
});
