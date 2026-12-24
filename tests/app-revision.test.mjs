import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { readLoadedFiles, revisionNotice, trackAppRevision } from '../app-revision.mjs';
import { startHttpApi } from '../http-api.mjs';
import { createProviderTabOperationLeases } from '../provider-tab-operation-leases.mjs';
import { createRunStore } from '../run-store.mjs';
import { writeState, writeToken } from '../state.mjs';

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function tempDir(t, name) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `agentify-${name}-`)));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

// Fails by name instead of keeping the file running after its test timed out.
async function until(what, check) {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline;) {
    const value = check();
    if (value) return value;
    await sleep(10);
  }
  throw new Error(`waited 20 s for ${what}`);
}

const decide = (changedFiles) => revisionNotice({
  loadedCommit: 'a'.repeat(40),
  checkoutCommit: 'b'.repeat(40),
  changedFiles,
  loadedFiles: new Map([['main.mjs', 'main-1'], ['http/router.mjs', 'router-1'], ['selectors.json', 'selectors-1']])
});

test('a notice names both commits, what differs and what to do', () => {
  assert.equal(
    decide([{ file: 'http/router.mjs', committed: 'router-2', onDisk: 'router-2' }]),
    'Agentify Desktop still runs the code it loaded at commit aaaaaaaaaa. Its checkout is now at commit bbbbbbbbbb, where http/router.mjs differs. Restart Agentify Desktop when no run is active.'
  );
  assert.match(
    decide([
      { file: 'http/router.mjs', committed: 'router-2', onDisk: 'half done' },
      { file: 'docs/x.md', committed: 'x', onDisk: 'x' },
      { file: 'main.mjs', committed: '0'.repeat(40), onDisk: null }
    ]),
    /, where 2 files it loads differ, including http\/router\.mjs\./
  );
});

test('there is no notice for files the app does not load, or while the commit or the disk holds what it loaded', () => {
  assert.equal(decide(['tests/a.test.mjs', 'docs/x.md', 'mcp-server.mjs'].map((file) => ({ file, committed: 'new', onDisk: 'new' }))), null);
  // Loaded as an edit and committed afterwards; another edit has begun.
  assert.equal(decide([{ file: 'main.mjs', committed: 'main-1', onDisk: 'half done' }]), null);
  // Loaded with edits that the commit holds only in part.
  assert.equal(decide([{ file: 'main.mjs', committed: 'part', onDisk: 'main-1' }]), null);
});

test('the loaded files are the modules Node resolves from the entry, and every file main.mjs and its window open', async () => {
  const loaded = await readLoadedFiles(repoDir);
  // Outside Electron main.mjs fails to link, after Node 24 has loaded every
  // module it imports. The browser backends are imported when one is chosen.
  const script = `
    import { registerHooks } from 'node:module';
    const seen = [];
    registerHooks({ load: (url, context, next) => { seen.push(url); return next(url, context); } });
    for (const entry of ['main.mjs', 'chrome-cdp-backend.mjs', 'electron-browser-backend.mjs']) {
      await import(new URL(entry, ${JSON.stringify(`${pathToFileURL(repoDir)}/`)})).catch(() => {});
    }
    process.stdout.write(JSON.stringify(seen), () => process.exit(0));`;
  const urls = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000 }));
  const modules = urls.filter((url) => url.startsWith('file:') && !url.includes('/node_modules/'))
    .map((url) => path.relative(repoDir, fileURLToPath(url)).split(path.sep).join('/'));
  assert.ok(modules.includes('providers/chatgpt/adapter.mjs'));
  assert.deepEqual([...loaded.keys()].filter((file) => file.endsWith('.mjs')).sort(), modules.sort());

  const main = await fs.readFile(path.join(repoDir, 'main.mjs'), 'utf8');
  const opened = [...main.matchAll(/path\.join\(__dirname, ([^)]+)\)/g)]
    .map(([, names]) => names.split(',').map((name) => name.trim().slice(1, -1)).join('/'))
    // Started as its own process, which reads its code when it starts.
    .filter((file) => file !== 'orchestrator.mjs');
  const page = await fs.readFile(path.join(repoDir, 'ui/control-center.html'), 'utf8');
  const linked = [...page.matchAll(/(?:src|href)="\.\/([^"]+)"/g)].map(([, name]) => `ui/${name}`);
  assert.ok(opened.length >= 4 && linked.length >= 2);
  for (const file of [...opened, ...linked, 'chatgpt-compatibility.json', 'providers/gemini/profile.json']) {
    assert.ok(loaded.has(file), `${file} is opened by the app and not counted as loaded`);
  }
  assert.equal(loaded.get('main.mjs'), execFileSync('git', ['hash-object', 'main.mjs'], { cwd: repoDir, encoding: 'utf8' }).trim());
});

const { PATH } = process.env;

function repository(dir) {
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, PATH, GIT_CONFIG_GLOBAL: os.devNull }
  }).trim();
  const write = async (files) => {
    for (const [file, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
      await fs.writeFile(path.join(dir, file), text);
    }
  };
  const commit = async (files) => {
    await write(files);
    git('add', '--', ...Object.keys(files));
    git('commit', '-q', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  return { git, write, commit };
}

async function appRepository(t) {
  const dir = await tempDir(t, 'app-revision');
  const repo = repository(dir);
  repo.git('init', '-q');
  repo.git('config', 'user.email', 'test@example.com');
  repo.git('config', 'user.name', 'Test');
  await repo.commit({
    'main.mjs': "import './http/a.mjs';\n", 'http/a.mjs': 'export const a = 1;\n',
    'mcp-server.mjs': '1\n', 'docs/x.md': '1\n'
  });
  return { dir, ...repo };
}

for (const kind of ['main checkout', 'linked worktree']) {
  test(`in a ${kind}, the notice follows commits and checkouts, and a restart clears it`, { timeout: 60_000 }, async (t) => {
    const origin = await appRepository(t);
    let dir = origin.dir;
    if (kind === 'linked worktree') {
      dir = path.join(await tempDir(t, 'app-revision-worktree'), 'tree');
      origin.git('worktree', 'add', '-q', '-b', 'work', dir);
    }
    const { git, write, commit } = repository(dir);
    const first = git('rev-parse', 'HEAD');

    // The app starts on an uncommitted edit, which is then committed as it was.
    await write({ 'http/a.mjs': 'export const a = 2;\n' });
    const running = trackAppRevision({ root: dir, pollMs: 20 });
    await until('the first commit', () => running.commit);
    assert.deepEqual(running, { commit: first, notice: null });
    await commit({ 'http/a.mjs': 'export const a = 2;\n', 'mcp-server.mjs': '2\n', 'docs/x.md': '2\n' });
    await write({ 'http/a.mjs': 'half done' });
    const second = await commit({ 'main.mjs': "import './http/a.mjs';\n// 2\n" });
    await until('a notice', () => running.notice);
    assert.match(running.notice, new RegExp(`at commit ${first.slice(0, 10)}\\. .* at commit ${second.slice(0, 10)}, where main\\.mjs differs\\.`));
    git('checkout', '-q', '--', 'http/a.mjs');

    const restarted = trackAppRevision({ root: dir, pollMs: 20 });
    await until('the second commit', () => restarted.commit);
    assert.deepEqual(restarted, { commit: second, notice: null });

    git('checkout', '-q', '--detach', first);
    await until('the notice to clear', () => !running.notice);
    // The restarted app now runs newer code than its checkout.
    assert.match(await until('a notice', () => restarted.notice), new RegExp(`at commit ${second.slice(0, 10)}\\. .* at commit ${first.slice(0, 10)}, where 2 files`));
  });
}

test('an app without its own .git records no commit, even inside another repository', { timeout: 60_000 }, async (t) => {
  const outer = await appRepository(t);
  await outer.commit({ 'installed/main.mjs': '1\n' });
  const installed = trackAppRevision({ root: path.join(outer.dir, 'installed'), pollMs: 20 });
  const checkout = trackAppRevision({ root: outer.dir, pollMs: 20 });
  await until('the outer commit', () => checkout.commit);
  await outer.commit({ 'installed/main.mjs': '2\n', 'main.mjs': '2\n' });
  await until('the outer notice', () => checkout.notice);
  assert.deepEqual(installed, { commit: null, notice: null });
});

// Puts a `git` first on PATH that counts its finished calls, fails while `failures`
// holds a number above 0, and runs `during` once, just before it returns.
async function watchedGit(t) {
  const dir = await tempDir(t, 'app-revision-git');
  const file = (name) => path.join(dir, name);
  await fs.writeFile(file('calls'), '');
  await fs.writeFile(file('git'), `#!/bin/sh
PATH='${PATH}'
trap "echo call >> '${file('calls')}'" EXIT
left=$(cat '${file('failures')}' 2>/dev/null || echo 0)
during() { if [ -e '${file('during')}' ]; then mv '${file('during')}' '${file('ran')}'; sh '${file('ran')}' >&2; fi; }
if [ "$left" -gt 0 ]; then echo $((left - 1)) > '${file('failures')}'; during; exit 1; fi
git "$@" || exit 1
during
`, { mode: 0o755 });
  process.env.PATH = `${dir}${path.delimiter}${PATH}`;
  t.after(() => { process.env.PATH = PATH; });
  return {
    calls: () => readFileSync(file('calls'), 'utf8').split('\n').length - 1,
    fail: (times) => fs.writeFile(file('failures'), String(times)),
    during: (script) => fs.writeFile(file('during'), script)
  };
}

test('git runs only when HEAD moves; a failure is tried three times, then the app cannot tell until the next move', { timeout: 60_000 }, async (t) => {
  const { dir, git, write, commit } = await appRepository(t);
  const second = await commit({ 'main.mjs': "import './http/a.mjs';\n// 2\n" });
  const watched = await watchedGit(t);
  const running = trackAppRevision({ root: dir, pollMs: 20 });
  // One call reads the commit; the first poll makes one more.
  await until('the first comparison', () => watched.calls() === 2);
  await write({ 'main.mjs': 'half done' });
  git('status');
  await sleep(200);
  assert.equal(watched.calls(), 2);
  assert.deepEqual(running, { commit: second, notice: null });

  // main.mjs goes back in the commit and stays on disk as the app loaded it.
  await write({ 'main.mjs': "import './http/a.mjs';\n// 2\n" });
  git('reset', '-q', 'HEAD~1');
  await until('the reset to be compared', () => watched.calls() === 4);
  await watched.fail(2);
  await commit({ 'http/a.mjs': 'export const a = 3;\n' });
  assert.match(await until('a notice after two failures', () => running.notice), /, where http\/a\.mjs differs\./);
  assert.equal(watched.calls(), 8);

  await watched.fail(1_000);
  await commit({ 'http/a.mjs': 'export const a = 4;\n' });
  await until('the app to give up', () => !running.commit);
  assert.deepEqual(running, { commit: null, notice: null });
  await sleep(200);
  assert.equal(watched.calls(), 11);

  await watched.fail(0);
  await commit({ 'http/a.mjs': 'export const a = 5;\n' });
  await until('the next move to be compared', () => running.notice);
  assert.equal(running.commit, second);

  // What is on disk decides what a restart loads, with no move of HEAD.
  await write({ 'http/a.mjs': 'export const a = 1;\n' });
  await until('the notice to clear', () => !running.notice);
  await write({ 'http/a.mjs': 'export const a = 5;\n', 'main.mjs': "import './http/a.mjs';\n" });
  await until('a notice for both files', () => /, where 2 files it loads differ/.test(running.notice));
  assert.equal(watched.calls(), 13);

  // The checkout goes away for one look and comes back unchanged: the notice
  // stays, and the next failures are counted from the start.
  await watched.during('mv .git/logs/away .git/logs/HEAD');
  await watched.fail(1);
  await fs.rename(path.join(dir, '.git/logs/HEAD'), path.join(dir, '.git/logs/away'));
  await until('the failed look', () => watched.calls() === 14);
  await sleep(200);
  assert.match(running.notice, /, where 2 files it loads differ/);
  await watched.fail(2);
  const last = await commit({ 'http/a.mjs': 'export const a = 6;\n' });
  await until('a notice that names the last commit', () => running.notice?.includes(last.slice(0, 10)));
  assert.equal(watched.calls(), 18);
});

test('a checkout whose HEAD log is missing records no commit', { timeout: 60_000 }, async (t) => {
  const { dir } = await appRepository(t);
  await fs.rm(path.join(dir, '.git/logs/HEAD'));
  const watched = await watchedGit(t);
  const running = trackAppRevision({ root: dir, pollMs: 20 });
  await until('git to answer', () => watched.calls() === 1);
  await sleep(300);
  assert.deepEqual(running, { commit: null, notice: null });
});

test('a commit made while the app starts is noticed', { timeout: 60_000 }, async (t) => {
  const { dir } = await appRepository(t);
  const watched = await watchedGit(t);
  // The commit lands after git has read HEAD. The wait lets the app read its files first.
  await watched.during("sleep 1; echo '// 2' >> main.mjs; git commit -q -m change -- main.mjs");
  const running = trackAppRevision({ root: dir, pollMs: 20 });
  assert.match(await until('a notice', () => running.notice), /, where main\.mjs differs\./);
});

test('status and the text of a failed run carry the notice until it clears, and an earlier process\'s run never does', { timeout: 60_000 }, async (t) => {
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-app-revision-http-'));
  const token = 'app-revision-token';
  const failed = { kind: 'query', status: 'error', failure: { step: 'send', code: 'send_not_triggered', submission: 'unknown' } };
  const earlierRuns = createRunStore(stateDir);
  await earlierRuns.create({ ...failed, id: 'earlier', startedAt: Date.now() - 60_000, finishedAt: Date.now() - 50_000 });
  await earlierRuns.create({ id: 'succeeded', kind: 'send', status: 'success', startedAt: Date.now() + 60_000, finishedAt: Date.now() + 70_000 });

  const appRevision = { commit: 'a'.repeat(40), notice: null };
  const tab = { id: 't0', key: 'work', vendorId: 'chatgpt', vendorName: 'ChatGPT' };
  const api = await startHttpApi({
    port: 0, token, stateDir, serverId: 'app-revision-server', defaultTabId: 't0', appRevision,
    providerTabOperations: createProviderTabOperationLeases(),
    tabs: {
      listTabs: () => [tab], ensureTab: async () => 't0', createTab: async () => 't0', closeTab: async () => true,
      getControllerById: () => ({
        getUrl: async () => 'https://chatgpt.com/',
        query: async () => { throw new Error('send_not_triggered'); },
        prepareDotEntry: async () => { throw new Error('dot_binding_unconfirmed'); }
      })
    },
    getSettings: async () => ({ maxInflightQueries: 2, maxQueriesPerMinute: 100, minTabGapMs: 0, minGlobalGapMs: 0 }),
    getStatus: async ({ tabId }) => ({ ok: true, tabId, url: 'https://chatgpt.com/', promptVisible: true, tabs: [tab] })
  });
  await writeToken(token, stateDir);
  await writeState({ ok: true, port: api.address().port, serverId: 'app-revision-server' }, stateDir);
  const client = new Client({ name: 'app-revision-test', version: '1.0.0' }, { capabilities: {} });
  t.after(async () => {
    await client.close().catch(() => {});
    api.closeAllConnections();
    await new Promise((resolve) => api.close(resolve));
    // The flush writes to the folder, so the folder goes last.
    await api.flushToolUsage();
    await fs.rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(repoDir, 'mcp-server.mjs'), '--tool-profile', 'full'],
    env: { ...process.env, AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: token },
    stderr: 'ignore'
  }));
  const call = (name, args = {}) => client.callTool({ name: `agentify_${name}`, arguments: args });
  const text = (result) => result.content.map((block) => block.text).join('\n');
  const notice = decide([{ file: 'main.mjs', committed: 'main-2', onDisk: 'main-2' }]);

  assert.doesNotMatch(text(await call('status')), /Restart Agentify Desktop/);
  assert.equal((await call('status', { detail: true })).structuredContent.appRevision.commit, appRevision.commit);

  appRevision.notice = notice;
  const status = await call('status');
  assert.equal(text(status).split('\n').at(-1), notice);
  assert.equal(status.structuredContent.appRevisionNotice, notice);

  const refused = await call('query', { key: 'work', prompt: 'probe' });
  assert.equal(refused.isError, true);
  const lines = text(refused).split('\n');
  assert.equal(lines[lines.findIndex((line) => line.startsWith('failure=')) + 1], notice);
  const runId = lines.find((line) => line.startsWith('runId=')).slice('runId='.length);

  const dot = await call('dot_talk', { text: 'probe' });
  assert.equal(text(dot).split('\n').at(-1), notice);
  assert.equal(dot.structuredContent.appRevisionNotice, notice);
  const retried = await call('retry_run', { runId: dot.structuredContent.runId });
  assert.equal(text(retried), `dot_binding_unconfirmed\n${notice}`);

  const replies = {
    get: ['get_run', { runId }], full: ['get_run', { runId, full: true }],
    wait: ['wait_run', { runId }], answerOnly: ['wait_run', { runId, answerOnly: true }]
  };
  for (const [name, [tool, args]] of Object.entries(replies)) {
    const reply = await call(tool, args);
    assert.ok(text(reply).split('\n').includes(notice), `${name} text`);
    assert.equal(reply.structuredContent.appRevisionNotice, notice, `${name} structuredContent`);
    const earlier = await call(tool, { ...args, runId: 'earlier' });
    assert.match(text(earlier), /send_not_triggered/);
    assert.doesNotMatch(JSON.stringify(earlier), /Restart Agentify Desktop/, `${name} of an earlier run`);
  }

  // MCP servers from before the notice refuse a list with a field they do not know.
  for (const reply of [await call('get_run', { runId: 'succeeded' }), await call('list_runs')]) {
    assert.match(text(reply), /succeeded/);
    assert.doesNotMatch(JSON.stringify(reply), /Restart Agentify Desktop/);
  }

  appRevision.notice = null;
  assert.doesNotMatch(JSON.stringify([await call('status'), await call('get_run', { runId })]), /Restart Agentify Desktop/);
});
