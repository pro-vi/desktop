import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The matcher and the directory walk electron-builder itself packs with (as of
// 26.18.1), so this test and a build read a pattern the same way.
const require = createRequire(import.meta.url);
const builderRequire = createRequire(require.resolve('electron-builder'));
const { getMainFileMatchers } = builderRequire('app-builder-lib/out/fileMatcher.js');
const { walk } = builderRequire('builder-util');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = require('../package.json');

const ENTRY_POINTS = ['main.mjs', 'mcp-server.mjs'];
const LICENCE_FILES = ['LICENSE', 'TRADEMARKS.md'];
// main.mjs names it only to start it as a child process, and a packaged app
// does not run a script named on its command line (Electron 39.8.10).
const NAMED_BUT_NOT_LOADED = new Set(['orchestrator.mjs']);

// What must not ship: private folders, stray files, and source the app never
// loads.
const DECOYS = [
  '.inbox/note.md',
  '.research/x.md',
  '.claude/settings.local.json',
  '.prov/x.json',
  '.loop/x.md',
  '.env',
  'private-workflows/x',
  'logs/x',
  'dist/old.dmg',
  'tests/x.test.mjs',
  'unknown-new-folder/x.mjs',
  'docs/notes.md',
  'brief.md',
  'open.token',
  'scratch.mjs',
  'scratch.json',
  'ui/notes.md',
  'http/notes.md',
  'http/.claude/x.mjs',
  'providers/.env',
  'providers/.claude/x.mjs',
  'providers/chatgpt/notes.md',
  'providers/unnamed-provider/adapter.mjs',
  'http/scratch.mjs',
  'http/routes/scratch.mjs',
  'providers/scratch.mjs',
  'providers/chatgpt/scratch.mjs',
  'providers/gemini/scratch.json',
  'ui/scratch.js',
  'orchestrator.mjs',
  'orchestrator/codex.mjs'
];

const REFERENCES = [
  // import ... from './x', import './x', import('./x'), require('./x')
  /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g,
  // new URL('./x', import.meta.url)
  /\bnew URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url/g,
  // <script src="./x">, <link href="./x">
  /\b(?:src|href)="(\.{1,2}\/[^"]+)"/g
];
// path.join(__dirname, 'ui', 'preload.cjs')
const DIRNAME_PATH = /\bpath\.(?:join|resolve)\(\s*__dirname\s*((?:,\s*['"][^'"]+['"]\s*)+)\)/g;
const BARE_IMPORT = /(?:^\s*(?:import|export)\s[^'";]*?\bfrom\s*|^\s*import\s*|\bimport\(\s*|\brequire\(\s*)['"]([^.'"/][^'"]*)['"]/gm;

async function scan() {
  const files = new Set();
  const packages = new Set();
  const queue = [...ENTRY_POINTS];
  while (queue.length) {
    const file = queue.pop();
    if (files.has(file)) continue;
    files.add(file);
    if (!/\.(mjs|cjs|js|html)$/.test(file)) continue;
    const source = await fs.readFile(path.join(root, file), 'utf8');
    const found = REFERENCES.flatMap((pattern) =>
      [...source.matchAll(pattern)].map((match) => path.join(path.dirname(file), match[1]))
    );
    for (const [, segments] of source.matchAll(DIRNAME_PATH)) {
      const parts = [...segments.matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1]);
      found.push(path.join(path.dirname(file), ...parts));
    }
    for (const next of found) {
      if (next.startsWith('node_modules') || NAMED_BUT_NOT_LOADED.has(next)) continue;
      assert.ok(statSync(path.join(root, next), { throwIfNoEntry: false })?.isFile(), `${file} names ${next}, which is not a file`);
      queue.push(next);
    }
    if (file.endsWith('.html')) continue;
    for (const [, specifier] of source.matchAll(BARE_IMPORT)) {
      const parts = specifier.split('/');
      packages.add(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
    }
  }
  return { files: [...files].sort(), packages: [...packages].sort() };
}

const loadedByTheApp = scan();

async function packedFrom(appDir, platform) {
  const platformPackager = {
    info: {
      config: pkg.build,
      projectDir: appDir,
      buildResourcesDir: 'build',
      isPrepackedAppAsar: false,
      debugLogger: { isEnabled: false }
    }
  };
  const [matcher, ...fileSets] = getMainFileMatchers(
    appDir,
    path.join(appDir, 'packed'),
    (pattern) => pattern,
    pkg.build[platform] || {},
    platformPackager,
    path.join(appDir, pkg.build.directories.output),
    false
  );
  // A { from, to } entry would copy files this walk never sees.
  assert.equal(fileSets.length, 0);
  const packed = await walk(appDir, matcher.createFilter());
  return packed.map((file) => path.relative(appDir, file).split(path.sep).join('/')).sort();
}

test('the installer holds what the app loads and nothing else lying in the folder', async (t) => {
  const { files } = await loadedByTheApp;
  // Guards the scan above: one file for each way the app names a file today.
  for (const expected of [
    'chrome-cdp-backend.mjs',
    'providers/kimi/profile.json',
    'chatgpt-compatibility.json',
    'selectors.json',
    'vendors.json',
    'ui/preload.cjs',
    'ui/control-center.js',
    'ui/control-center.css'
  ]) {
    assert.ok(files.includes(expected), `the scan did not reach ${expected}`);
  }
  const wanted = [...new Set([...files, ...LICENCE_FILES, 'package.json'])].sort();

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'installer-files-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const appDir = path.join(temp, 'app');
  await Promise.all(
    [...wanted, ...DECOYS].map(async (file) => {
      await fs.mkdir(path.dirname(path.join(appDir, file)), { recursive: true });
      await fs.writeFile(path.join(appDir, file), '');
    })
  );

  for (const platform of ['mac', 'win', 'linux']) {
    // A per-platform list is added to the main one, and the last check reads
    // only the main one.
    assert.equal(pkg.build[platform].files, undefined);
    const packed = await packedFrom(appDir, platform);
    assert.deepEqual(packed.filter((file) => !wanted.includes(file)), [], `${platform}: would ship but must not`);
    assert.deepEqual(wanted.filter((file) => !packed.includes(file)), [], `${platform}: left out but the app needs it`);
  }

  // The folder above cannot show a name that outlived its file's last use.
  assert.deepEqual(pkg.build.files.filter((entry) => !wanted.includes(entry)), [], 'named but not loaded');
});

test('every package the app imports is one the installer carries', async () => {
  const { packages } = await loadedByTheApp;
  // Electron is the runtime the app is packaged into.
  const missing = packages.filter((name) => name !== 'electron' && !isBuiltin(name) && !pkg.dependencies[name]);
  assert.deepEqual(missing, []);
});
