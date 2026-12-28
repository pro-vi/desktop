#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import child, { spawn, spawnSync } from 'node:child_process';
import dns from 'node:dns';
import { once } from 'node:events';
import fs from 'node:fs';
import files from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const main = process.argv[1] && path.isAbsolute(process.argv[1]) && fs.realpathSync(process.argv[1]) === script;
const root = fileURLToPath(new URL('../', import.meta.url));
const binary = path.join(root, 'bin', 'agentify-desktop.mjs');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Preloaded only in the child running the real launcher. Set up before it
// imports application code. The probe channel is separate from both CLI streams.
function isolate(standInPort) {
  const { env, permission } = process;
  const stateDir = path.resolve(env.AGENTIFY_DESKTOP_STATE_DIR || path.join(os.homedir(), '.agentify-desktop'));
  const outside = path.join(path.dirname(stateDir), 'outside-export-fixture');
  assert.ok(permission && !permission.has('child') && !permission.has('fs.read', outside));
  assert.throws(() => fs.readFileSync(outside), { code: 'ERR_ACCESS_DENIED' });
  assert.throws(() => child.spawnSync(process.execPath, ['--version']), { code: 'ERR_ACCESS_DENIED' });
  const attempts = { network: 0, launch: 0, privateState: 0 };
  const deny = field => () => {
    attempts[field]++;
    throw new Error('offline_' + field);
  };
  const network = deny('network');
  if (!standInPort) http.request = http.get = network;
  https.request = https.get = network;
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!standInPort || options?.host !== '127.0.0.1' || +options.port !== standInPort) return network();
    return connect.apply(this, args);
  };
  dns.lookup = dns.resolve = dns.promises.lookup = dns.promises.resolve = network;
  globalThis.fetch = network;
  for (const method of ['spawn', 'spawnSync', 'fork', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    child[method] = deny('launch');
  }
  const forbidden = ['settings.json', 'token.txt', 'electron-user-data', ...(!standInPort ? ['state.json'] : [])]
    .map(name => path.join(stateDir, name));
  for (const [mod, names] of [[fs, ['open', 'openSync', 'readFileSync', 'readFile', 'createReadStream']], [files, ['open', 'readFile']]]) {
    for (const name of names) {
      const fn = mod[name];
      mod[name] = (file, ...args) => {
        if (typeof file === 'string' && forbidden.some(f => path.resolve(file) === f || path.resolve(file).startsWith(f + path.sep))) {
          deny('privateState')();
        }
        return fn(file, ...args);
      };
    }
  }
  syncBuiltinESMExports();
  assert.throws(() => net.connect(0, '127.0.0.1'), /offline_network/);
  assert.throws(() => spawn(process.execPath, ['--version']), /offline_launch/);
  assert.throws(() => fs.readFileSync(forbidden[0]), /offline_privateState/);
  assert.deepEqual(attempts, { network: 1, launch: 1, privateState: 1 });
  for (const key of Object.keys(attempts)) attempts[key] = 0;
  const report = () => fs.writeSync(3, JSON.stringify({ ...attempts, peakKiB: process.resourceUsage().maxRSS }));
  process.once('exit', report);
  if (env.HISTORY_CHECKPOINT === 'yes') {
    const open = files.open;
    files.open = async (file, flags, ...args) => {
      if (flags === 'wx' && path.basename(file) === 'manifest.json') {
        fs.writeSync(5, 'ready');
        const chunk = await new Promise(resolve => process.stdin.once('data', resolve));
        assert.equal(chunk.toString(), 'continue');
      }
      return open(file, flags, ...args);
    };
  }
  const interrupt = env.HISTORY_INTERRUPT;
  if (interrupt) {
    const rename = files.rename;
    files.rename = async (src, dst) => {
      if (!path.basename(src).startsWith('.stage-')) return rename(src, dst);
      if (interrupt === 'after') await rename(src, dst);
      report();
      process.kill(process.pid, 'SIGKILL');
    };
  }
}

if (!main && process.env.HISTORY_ISOLATE === 'yes') isolate();

function readFlags(stateDir) {
  return [
    '--permission', '--allow-fs-read=' + root, '--allow-fs-read=' + stateDir,
    '--allow-fs-read=' + fs.realpathSync(path.join(root, 'node_modules'))
  ];
}

export async function offlineCli(stateDir, {
  args = ['export-history'], launcher = binary, relative = false, denyWrite = false, interrupt = '',
  input = '', expectLaunch = false, chain = false, beforeRecheck, useHome = false, query
} = {}) {
  if (useHome) assert.equal(path.basename(stateDir), '.agentify-desktop');
  const reader = ['discover-history', 'list-projects', 'read-project'].includes(args[0]);
  const indexed = ['index-history', 'search-history', 'read-history'].includes(args[0]);
  const destination = path.join(stateDir, indexed ? 'history-indexes' : reader ? 'history-readers' : 'history-exports');
  const flags = [
    ...readFlags(stateDir),
    ...(!denyWrite ? ['--allow-fs-write=' + destination, '--allow-fs-write=' + destination + '/*'] : []),
    '--import', import.meta.url
  ];
  const start = performance.now();
  const checkout = launcher === binary;
  const command = checkout ? [process.execPath, ...flags, launcher, ...args] : [path.basename(launcher), ...args];
  // The package bin is started by its shebang. Give it precisely the same restrictions.
  const [program, ...argv] = chain ? ['/bin/sh', '-c', '"$@" && printf saved >&4', 'sh', ...command] : command;
  const cli = spawn(program, argv, {
    cwd: relative ? path.dirname(stateDir) : root, env: {
      PATH: [path.dirname(launcher), path.dirname(process.execPath)].join(path.delimiter),
      ...(!checkout && { NODE_OPTIONS: flags.map(flag => JSON.stringify(flag)).join(' ') }),
      HOME: useHome ? path.dirname(stateDir) : stateDir, HISTORY_ISOLATE: 'yes', HISTORY_INTERRUPT: interrupt,
      HISTORY_CHECKPOINT: beforeRecheck ? 'yes' : 'no',
      ...(!useHome && { AGENTIFY_DESKTOP_STATE_DIR: relative ? path.basename(stateDir) : stateDir })
    }, stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe']
  });
  const streams = ['', '', '', ''];
  cli.stdio.slice(1, 5).forEach((stream, i) => stream.setEncoding('utf8').on('data', s => { streams[i] += s; }));
  let changed = false;
  let error;
  if (beforeRecheck) {
    cli.stdio[5].once('data', async () => {
      try {
        await beforeRecheck(cli);
        changed = true;
      } catch (e) { error = e; }
      cli.stdin.end('continue');
    });
  } else cli.stdin.end(query ?? input);
  const [code, signal] = await once(cli, 'close');
  if (error) throw error;
  if (beforeRecheck) assert.ok(changed, 'launcher never reached the pre-publication check');
  const [stdout, stderr, probe, followed] = streams;
  assert.equal(followed, chain && code === 0 ? 'saved' : '');
  assert.ok(probe, 'launcher did not run the isolation checks: ' + stderr.slice(0, 450));
  const { peakKiB, ...attempts } = JSON.parse(probe);
  assert.deepEqual(attempts, { network: 0, launch: expectLaunch ? 1 : 0, privateState: 0 });
  if (input) assert.match(stderr, /^agentify-desktop MCP server running on stdio \(profiles=.+; tools=\d+\)\n$/);
  else if (!expectLaunch) assert.equal(stderr, '');
  assert.equal(signal, interrupt ? 'SIGKILL' : null);
  const run = { stdout, code, peakKiB, elapsedMs: Math.round(performance.now() - start) };
  const isHelp = arg => arg === '--help' || arg === '-h';
  const help = args[0] === 'export-history' || reader || indexed
    ? args.length === 2 && isHelp(args[1])
    : args[0] === 'help' || args.some(isHelp);
  if (interrupt || help || expectLaunch || input) return run;
  assert.equal(stdout.split('\n').length, 2);
  assert.doesNotMatch(stdout, /sentinel|never export|private title|private last turn|private repeated name/i);
  return { ...run, result: JSON.parse(stdout) };
}

export async function declaredBins(stateDir) {
  const { bin } = JSON.parse(await files.readFile(path.join(root, 'package.json')));
  const dir = path.join(stateDir, 'bin');
  await files.mkdir(dir);
  const names = ['agentify-desktop', 'agentify-desktop-gui', 'agentify-desktop-mcp'];
  for (const name of names) {
    const target = path.resolve(root, bin[name]);
    assert.equal(target, binary);
    await files.access(target, fs.constants.X_OK);
    await files.symlink(target, path.join(dir, name));
  }
  return names.map(name => path.join(dir, name));
}

// Include every input, even unrelated files. Ignore the output directory alone.
export function sourceTree(stateDir) {
  const entries = {};
  function visit(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (dir === stateDir && name === 'history-exports') continue;
      const full = path.join(dir, name);
      const stat = fs.lstatSync(full);
      entries[path.relative(stateDir, full)] = [stat.ino, stat.mode, stat.mtimeMs,
        stat.isFile() ? digest(fs.readFileSync(full)) : stat.isSymbolicLink() ? fs.readlinkSync(full) : null];
      if (stat.isDirectory()) visit(full);
    }
  }
  visit(stateDir);
  return entries;
}

const journeys = [
  { name: 'single', chats: 1, turns: 2 },
  { name: 'long', chats: 4, turns: 132 },
  { name: 'many', chats: 40, turns: 2 },
  { name: 'mixed', chats: 4, turns: 2, mixed: true }
];

async function seed(stateDir, { chats, turns, mixed }) {
  const { historyFixture, record, importZip, saveRun, attachment, registerFile, prompt, answer } =
    await import('../tests/fixtures/history.mjs');
  const f = historyFixture(stateDir);
  const originals = new Map();
  const asset = Buffer.from('synthetic attachment');
  for (let i = 0; i < chats; i++) {
    const id = 'tracked-' + i;
    const source = await f.register(id);
    const texts = Array.from({ length: turns }, (_, j) =>
      (turns > 2 ? 'A long synthetic message 跨页\n'.repeat(32) : 'Hi') + ' ' + i + '/' + j);
    const { file, rawTurns } = await f.capture(source, texts, (_, raw) => {
      if (mixed && i === 0) raw[0].attachments = [attachment(source, 0, asset.length)];
    });
    if (mixed && i === 0) await registerFile(f, source, rawTurns[0].attachments[0], asset);
    originals.set(id, {
      sha256: digest(await files.readFile(file)),
      turns: rawTurns.map(row => [row.role, row.providerMessageId, row.text])
    });
  }
  if (!mixed) return { originals };
  await saveRun(f, 'saved-run', { thread: 'fragment' });
  const { MAX_CATALOG_IMPORT_RECORDS, MAX_CATALOG_IMPORT_PROBLEMS } =
    await import('../conversation-catalog-contract.mjs');
  const total = MAX_CATALOG_IMPORT_RECORDS;
  const problems = MAX_CATALOG_IMPORT_PROBLEMS;
  const complete = total - problems;
  const assigned = total - problems / 2;
  const records = Array.from({ length: total }, (_, index) => {
    if (index >= assigned) return { title: 'private title ' + index };
    const item = record('import-' + index, 'answer ' + index);
    if (index >= complete) item.current_node = null;
    return item;
  });
  // Seeding synthetic blobs is outside the measurement. Keep the actual
  // decoder, canonical writer and catalog commits. Only the disposable
  // fixture skips the library's per-blob crash-durability operations.
  const { createPrivateLibraryBlobStore } = await import('../library-blob-store.mjs');
  const directories = new Set();
  function ensurePrivateDirectory(dir) {
    assert.ok(dir.startsWith(stateDir + path.sep));
    if (!directories.has(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    directories.add(dir);
  }
  const blobs = createPrivateLibraryBlobStore({ stateDir, fileSystem: {
    ensurePrivateDirectory,
    pathKind: file => fs.existsSync(file) ? 'file' : 'missing',
    readPrivateFile: file => fs.readFileSync(file),
    publishImmutable(file, bytes) {
      ensurePrivateDirectory(path.dirname(file));
      fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      return { published: true };
    }
  } });
  const { store, raw, outcome } = await importZip({ ...f, blobs }, records, { method: 'store' });
  assert.equal(outcome.status, 'partial');
  assert.deepEqual(outcome.counts, { recordsSeen: total, cataloged: assigned, snapshots: complete, problems });
  const rows = JSON.parse(await files.readFile(store.statePath)).records;
  const archive = rows.map(({ rawRecord, importedSnapshot, recordIndex }, i) => {
    assert.equal(i, recordIndex);
    assert.equal(digest(raw[i]), rawRecord.hash);
    return {
      raw: rawRecord.hash, original: importedSnapshot && f.blobs.pathFor(importedSnapshot),
      id: records[i].id, text: records[i].mapping?.a.message.content.parts[0]
    };
  });
  return { originals, archive, total, assigned, complete, asset, prompt, answer };
}

const listTool = 'agentify_list_transcripts';
const readTool = 'agentify_get_transcript';

// Only the baseline has a transport. The same server is still listening when
// the offline command runs, so an accidental health check is observable.
async function serve(stateDir) {
  const { writeState } = await import('../state.mjs');
  const { createTranscriptRoutes } = await import('../http/routes/transcripts.mjs');
  const { createTranscriptReadService } = await import('../transcript-read.mjs');
  const { historyFixture } = await import('../tests/fixtures/history.mjs');
  const { blobs, store } = historyFixture(stateDir);
  const routes = createTranscriptRoutes({
    transcriptSync: store, transcriptRead: createTranscriptReadService({ sources: store, blobs })
  });
  const requests = [];
  const serverId = 'local-fixture';
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const key = req.method + ' ' + url.pathname;
    requests.push(key);
    if (key === 'GET /health') return res.end(JSON.stringify({ ok: true, serverId }));
    if (key !== 'GET /transcripts/list' && key !== 'POST /transcripts/get') {
      res.writeHead(404);
      return res.end();
    }
    await routes[key]({ req, res, url });
  });
  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  try {
    await writeState({ serverId, port }, stateDir);
    return { port, requests, close: () => new Promise(resolve => server.close(resolve)) };
  } catch (error) {
    server.close();
    throw error;
  }
}

// Use the production tool server and SDK. One pinned first page suffices even
// for long conversations, since it names the whole immutable file.
async function measureMcp(port) {
  isolate(port);
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { createToolServer } = await import('../mcp-tool-server.mjs');
  const stateDir = process.env.AGENTIFY_DESKTOP_STATE_DIR;
  const destination = path.join(stateDir, 'baseline');
  const invoked = [];
  const server = createToolServer({
    folder: stateDir, argv: ['--tool-profile', 'library'],
    env: { AGENTIFY_DESKTOP_STATE_DIR: stateDir, AGENTIFY_DESKTOP_TOKEN: 'synthetic-only' }
  }, { onCall(name) { invoked.push(name); } });
  const client = new Client({ name: 'local-fixture', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  const calls = [];
  const originals = [];
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError && result.structuredContent, 'baseline failed on ' + name);
    const text = result.content.map(item => {
      assert.equal(item.type, 'text');
      return item.text;
    }).join('\n');
    calls.push({ args: JSON.stringify(args), text, structured: JSON.stringify(result.structuredContent),
      bytes: Buffer.byteLength(JSON.stringify(result)) });
    return result.structuredContent;
  }
  try {
    const tools = await client.listTools();
    assert.ok(!tools.nextCursor);
    const schemas = tools.tools.filter(({ name }) => name === readTool || name === listTool);
    assert.equal(schemas.length, 2);
    const listed = await call(listTool, {});
    assert.equal(listed.count, listed.sources.length);
    for (const { identity, latestLiveSnapshot: snapshot, enabled } of listed.sources) {
      assert.ok(enabled && snapshot);
      const page = await call(readTool, { identity, snapshot, limit: 1, includePaths: true });
      assert.deepEqual(page.snapshot, snapshot);
      assert.equal(page.structuredTurns.length, 1);
      assert.ok(path.isAbsolute(page.paths.snapshot));
      const sha256 = digest(await files.readFile(page.paths.snapshot));
      const target = path.join(destination, sha256 + '.json');
      try { await files.copyFile(page.paths.snapshot, target, fs.constants.COPYFILE_EXCL); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const bytes = await files.readFile(target);
      assert.equal(digest(bytes), sha256);
      assert.deepEqual(JSON.parse(bytes).identity, identity);
      originals.push({ id: identity.providerConversationId, sha256, bytes: bytes.length });
    }
    assert.deepEqual(invoked, [listTool, ...listed.sources.map(() => readTool)]);
    assert.equal((await files.readdir(destination)).length, originals.length);
    process.stdout.write(JSON.stringify({ calls, originals, schemas: JSON.stringify(schemas) }));
  } finally {
    await client.close();
    await server.close();
  }
}

async function baseline(stateDir, standIn, expected) {
  const output = path.join(stateDir, 'baseline');
  await files.mkdir(output, { recursive: true, mode: 0o700 });
  const start = performance.now();
  const worker = spawn(process.execPath, [
    ...readFlags(stateDir), '--allow-fs-write=' + output, script
  ], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe', 'pipe'], env: {
      HOME: stateDir, AGENTIFY_DESKTOP_STATE_DIR: stateDir, HISTORY_MCP_PORT: String(standIn.port)
    }
  });
  const streams = ['', '', ''];
  worker.stdio.slice(1).forEach((stream, i) => stream.setEncoding('utf8').on('data', s => { streams[i] += s; }));
  const [code] = await once(worker, 'close');
  const elapsedMs = Math.round(performance.now() - start);
  const [stdout, stderr, probe] = streams;
  assert.equal(code, 0, stderr.slice(0, 900));
  assert.equal(stderr, '');
  const { peakKiB, ...attempts } = JSON.parse(probe);
  assert.deepEqual(attempts, { network: 0, launch: 0, privateState: 0 });
  const { calls, originals, schemas } = JSON.parse(stdout);
  assert.deepEqual(standIn.requests.splice(0), [
    'GET /health', 'GET /transcripts/list',
    ...Array.from(expected, () => ['GET /health', 'POST /transcripts/get']).flat()
  ]);
  assert.equal(calls.length, expected.size + 1);
  assert.equal(originals.length, expected.size);
  assert.equal(new Set(originals.map(item => item.id)).size, expected.size);
  for (const item of originals) assert.equal(item.sha256, expected.get(item.id).sha256);
  return { elapsedMs, peakKiB, calls, schemas, diskBytes: originals.reduce((n, item) => n + item.bytes, 0) };
}

// Check independently against the fixture, including what the command left out.
function checkOutput(stateDir, input, result, before) {
  const { originals, archive, assigned = 0, complete = 0, total = 0 } = input;
  const { manifestPath, ...summary } = result;
  const extras = archive ? 1 : 0;
  assert.deepEqual(summary, {
    status: archive ? 'partial' : 'saved', accountCoverage: 'unknown', attachmentCoverage: 'unknown',
    knownChats: originals.size + assigned + extras, withSnapshot: originals.size + complete,
    fragmentsOnly: extras, noText: assigned - complete, verifiedAnswers: extras,
    rawRecords: assigned, missingIds: total - assigned, filesCopied: extras, missingFiles: 0,
    excluded: 0, gaps: total - assigned + 2 * (assigned - complete) + 2 * extras
  });
  const scope = digest(JSON.stringify(['chatgpt', 'profile-main']));
  const dir = path.dirname(manifestPath);
  assert.equal(manifestPath, path.join(stateDir, 'history-exports', scope, path.basename(dir), 'manifest.json'));
  assert.match(path.basename(dir), /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readdirSync(path.dirname(dir)), [path.basename(dir)]);
  const body = fs.readFileSync(manifestPath);
  assert.equal(digest(body), path.basename(dir));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['manifest.json', 'members']);
  const data = JSON.parse(body);
  assert.equal(data.unassigned.length, total - assigned);
  const indices = new Set(data.unassigned.map(row => row.recordIndex));
  for (let i = assigned; i < total; i++) assert.ok(indices.has(i));
  const seen = new Set();
  const chats = new Set();
  let diskBytes = body.length;
  let verified = 0;
  function read(member) {
    const filename = member.sha256 + '.' + member.type;
    assert.match(filename, /^[0-9a-f]{64}\.(json|txt|bin)$/);
    assert.equal(member.path, 'members/' + filename);
    const bytes = fs.readFileSync(path.join(dir, member.path));
    assert.equal(bytes.length, member.bytes);
    assert.equal(digest(bytes), member.sha256);
    if (!seen.has(filename)) diskBytes += bytes.length;
    seen.add(filename);
    return bytes;
  }
  function checkSnapshot(snapshot, sha256, turns) {
    const bytes = read(snapshot.original);
    assert.equal(digest(bytes), sha256);
    assert.deepEqual(JSON.parse(bytes).turns.map(t => [t.role, t.identity.providerMessageId, t.text]), turns);
    const text = turns.map(([role, , message]) => (role === 'user' ? 'User\n' : 'Assistant\n') + message).join('\n\n');
    assert.equal(read(snapshot.text).toString(), text);
  }
  for (const { identity, sources } of data.chats) {
    const id = identity.providerConversationId;
    assert.ok(!chats.has(id));
    chats.add(id);
    if (originals.has(id)) {
      const { sha256, turns } = originals.get(id);
      checkSnapshot(sources.find(r => r.kind === 'tracked').snapshot, sha256, turns);
      if (archive && id === 'tracked-0') assert.deepEqual(read(sources.find(r => r.kind === 'asset').file), input.asset);
      verified++;
    } else if (id === 'fragment') {
      assert.equal(read(sources[0].request).toString(), input.prompt);
      assert.equal(read(sources[0].answer).toString(), input.answer);
    } else {
      const [source] = sources;
      const { recordIndex } = source;
      assert.ok(recordIndex < assigned && !indices.has(recordIndex));
      indices.add(recordIndex);
      const expected = archive[recordIndex];
      assert.equal(id, expected.id);
      assert.equal(digest(read(source.raw)), expected.raw);
      if (recordIndex < complete) {
        const sha256 = before[path.relative(stateDir, expected.original)][3];
        checkSnapshot(source.snapshot, sha256, [['user', 'u', input.prompt], ['assistant', 'a', expected.text]]);
      } else {
        assert.equal(source.problem, 'active-branch-ambiguous');
        assert.equal(source.snapshot.reason, 'unsupported');
      }
    }
  }
  assert.equal(indices.size, total);
  assert.equal(verified, originals.size);
  assert.equal(chats.size, summary.knownChats);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'members')).sort(), [...seen].sort());
  return diskBytes;
}

const tokenizer = String.raw`
import json, socket, sys, tiktoken
def deny(*args, **kwargs):
    raise RuntimeError("Cache o200k_base before running the offline benchmark")
socket.socket.connect = socket.create_connection = socket.getaddrinfo = deny
assert tiktoken.__version__ == "0.14.0"
encoder = tiktoken.get_encoding("o200k_base")
print(json.dumps([len(encoder.encode_ordinary(s)) for s in json.load(sys.stdin)]))
`;

export function countTokens(texts) {
  const { status, stdout } = spawnSync('uv', [
    'run', '--offline', '--no-project', '--with', 'tiktoken==0.14.0', '--', 'python', '-I', '-c', tokenizer
  ], {
    input: JSON.stringify(texts), encoding: 'utf8'
  });
  assert.equal(status, 0, 'requires uv with tiktoken 0.14.0 and the cached o200k_base vocabulary');
  return JSON.parse(stdout);
}

function measure({ calls, schemas = '', elapsedMs, peakKiB, diskBytes }) {
  const [schemaTokens, ...tokens] = countTokens([schemas, ...calls.flatMap(c => [c.args, c.text, c.structured])]);
  assert.equal(tokens.length, calls.length * 3);
  const total = column => calls.reduce((sum, _, i) => sum + tokens[3 * i + column], 0);
  return {
    calls: calls.length,
    argumentBytes: calls.reduce((n, call) => n + Buffer.byteLength(call.args), 0),
    resultBytes: calls.reduce((n, call) => n + call.bytes, 0),
    textTokens: total(0) + total(1), structuredTokens: total(0) + total(2),
    schemaBytes: Buffer.byteLength(schemas), schemaTokens, elapsedMs, peakKiB, diskBytes
  };
}

async function compare(journey) {
  const stateDir = await files.realpath(await files.mkdtemp(path.join(os.tmpdir(), 'history-cost-')));
  let server;
  try {
    const [launcher] = await declaredBins(stateDir);
    const input = await seed(stateDir, journey);
    server = await serve(stateDir);
    let first;
    for (const pass of ['cold', 'repeat']) {
      const mcp = measure(await baseline(stateDir, server, input.originals));
      const before = sourceTree(stateDir);
      const direct = pass === 'cold';
      const command = direct ? 'node bin/agentify-desktop.mjs export-history' : 'agentify-desktop export-history';
      const run = await offlineCli(stateDir, direct ? {} : { launcher });
      assert.deepEqual(server.requests, []);
      assert.deepEqual(sourceTree(stateDir), before);
      assert.equal(run.code, journey.mixed ? 3 : 0, run.stdout);
      assert.equal(run.stdout, JSON.stringify(run.result) + '\n');
      if (first) assert.equal(run.stdout, first);
      first = run.stdout;
      const diskBytes = checkOutput(stateDir, input, run.result, before);
      const { stdout, elapsedMs, peakKiB } = run;
      const cli = measure({
        elapsedMs, peakKiB, diskBytes,
        calls: [{ args: command, text: stdout, structured: stdout, bytes: Buffer.byteLength(stdout) }]
      });
      assert.equal(cli.calls, 1);
      if (journey.chats > 1) {
        assert.ok(cli.textTokens < mcp.textTokens && cli.structuredTokens < mcp.structuredTokens);
      }
      const { manifestPath, ...coverage } = run.result;
      console.log(JSON.stringify({ fixture: journey.name, pass, originals: input.originals.size, mcp, cli, coverage }));
    }
  } finally {
    await server?.close();
    await files.rm(stateDir, { recursive: true, force: true });
  }
}

if (main) {
  if (process.env.HISTORY_MCP_PORT) await measureMcp(Number(process.env.HISTORY_MCP_PORT));
  else for (const journey of journeys) await compare(journey);
}
