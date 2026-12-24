// A throwaway checkout with the shipped connector, start script and server,
// stand-in tools, and a folder of its own for the server. And a client that hides
// nothing: it keeps every line it gets.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const REPO = path.resolve(import.meta.dirname, '../../..');
export const CONNECTOR = 'bin/agentify-mcp';
export const START = 'bin/agentify-mcp-start';
export const LINK = 'mcp-connector-link.mjs';
export const SERVER = 'mcp-shared-server.mjs';
export const TOOL_SERVER = 'mcp-tool-server.mjs';
export const TOOLS = 'mcp-tools.mjs';
const STAND_INS = {
  [TOOLS]: 'tests/fixtures/mcp-connector/stand-in-tools.mjs',
  'mcp-tool-profile.mjs': 'tests/fixtures/mcp-connector/stand-in-profile.mjs'
};

// The shipped time limits, by the file that holds them. A copy gets the second
// value unless its check asks for another. The limits on slowness are long, so
// that a busy machine fails no check that is about something else. WATCH_MS is
// short, so that no check waits for a look. UNUSED_MS keeps its shipped value.
const LIMITS = {
  START_LIMIT: [START, '20', 240],
  NODE_ANSWER_LIMIT: [START, '5', 60],
  NODE_SEARCH_LIMIT: [START, '10', 120],
  STOP_LIMIT: [START, '8', 60],
  WATCH_MS: [SERVER, '5_000', 200],
  UNUSED_MS: [SERVER, '10 * 60_000', 600_000],
  DRAIN_MS: [SERVER, '5_000', 60_000],
  HELLO_MS: [LINK, '10_000', 60_000]
};

function limitPatches(wanted) {
  return Object.entries(LIMITS).map(([name, [file, shipped, usual]]) => {
    const line = (value) => (file === START ? `use constant ${name} => ${value};` : `const ${name} = ${value};`);
    return [file, line(shipped), line(wanted[name] ?? usual)];
  });
}

// How long a check waits for what must happen. It ends a hang; it decides
// nothing on a slow machine. The run of the planted defects shortens it, because
// there most waits are in vain.
export const patience = { ms: 90_000 };

export async function until(what, test, ms = patience.ms) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await test();
    if (value) return value;
    if (Date.now() > end) throw new Error(`waited for ${what}`);
    await sleep(25);
  }
}

// The connector, the start script and every file that `entries` load from the
// repository, with its text. A stand-in takes the place of what it is named for.
function readFiles(entries, standIns = {}) {
  const files = new Map();
  const visit = (file) => {
    if (files.has(file)) return;
    const source = fs.readFileSync(path.join(REPO, standIns[file] ?? file), 'utf8');
    files.set(file, source);
    if (!file.endsWith('.mjs')) return;
    for (const [, name] of source.matchAll(/\b(?:from|import|URL)\s*(?:\(\s*)?['"](\.{1,2}\/[^'"]+)['"]/g)) {
      visit(path.join(path.dirname(file), name));
    }
  };
  for (const file of [CONNECTOR, START, ...entries]) visit(file);
  return files;
}
const FILES = readFiles([SERVER], STAND_INS);
// The shipped tools in place of the stand-ins, and both entries that serve them.
export const shippedFiles = () => readFiles([SERVER, 'mcp-server.mjs']);

// A patch is [file, text, other text]. The text must occur once, so that a check
// or a planted defect says so when the code under it has moved.
export function patched({ patches = [], limits = {} }, files = FILES) {
  const result = new Map(files);
  for (const [file, from, to] of [...limitPatches(limits), ...patches]) {
    const source = result.get(file);
    assert.equal(source.split(from).length - 1, 1, `PATCH: must occur once in ${file}: ${from}`);
    result.set(file, source.replace(from, () => to));
  }
  return result;
}

// Packages come from the repository, but for Electron: nothing here can start the app.
function writeCheckout(root, files) {
  for (const [file, source] of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), source, { mode: file.startsWith('bin/') ? 0o755 : 0o644 });
  }
  const { dependencies } = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  for (const name of Object.keys(dependencies)) {
    const link = path.join(root, 'node_modules', name);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(REPO, 'node_modules', name), link);
  }
}

export class Checkout {
  // `limits` replaces values of LIMITS. `base` is another checkout's, to share it.
  constructor({ patches, limits, base, files } = {}) {
    // Not in os.tmpdir(): on macOS that leaves too little of a socket's address.
    this.top = fs.realpathSync(fs.mkdtempSync('/tmp/agc-'));
    this.root = path.join(this.top, 'co');
    this.base = base ?? path.join(this.top, 'run');
    this.sessions = [];
    this.others = new Set();    // process IDs a check wants ended with it
    const env = Object.entries(process.env).filter(([name]) => !name.startsWith('AGENTIFY_'));
    this.env = { ...Object.fromEntries(env), AGENTIFY_MCP_DIR: this.base };
    writeCheckout(this.root, patched({ patches, limits }, files));
  }

  path(...parts) { return path.join(this.root, ...parts); }

  // --- the server's folder ---
  get folder() {
    const names = fs.existsSync(this.base) ? fs.readdirSync(this.base) : [];
    // Two checkouts can share a base: only the first has one of its own.
    const name = names.find((entry) => /^co-[0-9a-f]{16}$/.test(entry));
    return name && path.join(this.base, name);
  }
  text(name) {
    try { return fs.readFileSync(path.join(this.folder, name), 'utf8'); } catch { return ''; }
  }
  events(name) {
    const rows = this.text('events.jsonl').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return rows.filter((row) => row.event === name);
  }
  calls(tool) { return this.events('call').filter((row) => row.tool === tool).length; }
  get boots() { return this.events('boot').length; }
  get attempts() { return this.text('server.log').match(/ starting$/gm)?.length ?? 0; }
  get replyFiles() { return fs.readdirSync(this.folder).filter((name) => name.startsWith('reply-')); }
  open(gate) { fs.writeFileSync(path.join(this.folder, `gate-${gate}`), ''); }

  // --- the server ---
  get server() { return Number(this.text('lock')); }
  async kill(signal = 'SIGKILL') {
    const pid = this.server;
    process.kill(pid, signal);
    await until('the server to end', () => !alive(pid));
    return pid;
  }
  // The next server that reaches the place a check has patched with DIE ends there.
  dieThere() { fs.writeFileSync(path.join(this.folder, 'die'), ''); }
  stop() {
    return new Promise((resolve) => {
      const script = spawn(this.path(START), ['stop'], { env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let said = '';
      for (const stream of [script.stdout, script.stderr]) stream.on('data', (data) => { said += data; });
      script.on('close', () => resolve(said));
    });
  }
  // Puts code that cannot do the server's work in its place, and returns what undoes it.
  replace(file, source) {
    const good = fs.readFileSync(this.path(file));
    fs.writeFileSync(this.path(file), source);
    return () => fs.writeFileSync(this.path(file), good);
  }

  // --- clients ---
  session(options) {
    const session = new Session(this, options);
    this.sessions.push(session);
    return session;
  }
  async connect(options) {
    const session = this.session(options);
    await session.open();
    await session.reply(session.ask('ping'));
    return session;
  }

  // Ends everything that runs from this checkout, and nothing else: each process
  // is one whose command names this checkout's own temporary folder.
  end() {
    for (const { child } of this.sessions) child.kill('SIGKILL');
    for (const pid of [...processesNaming(this.top), ...this.others]) {
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(this.top, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

// The client of an interrupted call hears this. And a client that has no Node.js.
export const STOPPED = /server stopped during this call/;
export const NO_NODE = { AGENTIFY_MCP_NODE: '/nowhere/node' };

export const DIE = "if (fs.existsSync('die')) { fs.rmSync('die'); process.kill(process.pid, 'SIGKILL'); for (;;); }";

export class Session {
  // `fifo` gives the connector a real pipe for its output, where Node gives a socket.
  constructor(checkout, { command = checkout.path(CONNECTOR), args = [], cwd = checkout.top, env = {}, stdio = ['pipe', 'pipe', 'pipe'], fifo } = {}) {
    this.got = [];
    this.broken = [];
    this.stderr = '';
    this.nextId = 1;
    this.code = undefined;
    let pipe;
    if (fifo) {
      execFileSync('mkfifo', [fifo]);
      const both = fs.openSync(fifo, 'r+');    // so that neither end waits for the other
      stdio = ['pipe', fs.openSync(fifo, 'w'), 'pipe'];
      pipe = fs.openSync(fifo, 'r');
      fs.closeSync(both);
    }
    this.child = spawn(command, args, { cwd, env: { ...checkout.env, ...env }, stdio });
    if (fifo) fs.closeSync(stdio[1]);
    this.gone = once(this.child, 'exit').then(([code, signal]) => {
      this.code = code ?? signal;
      return this.code;
    });
    this.closed = once(this.child, 'close');    // after its last output was read
    this.output = fifo ? new PipeReader(pipe) : this.child.stdout;
    let parts = [];
    this.output.on('data', (data) => {
      let rest = data;
      for (let end; (end = rest.indexOf(10)) >= 0; rest = rest.subarray(end + 1)) {
        const line = Buffer.concat([...parts, rest.subarray(0, end)]).toString('utf8');
        parts = [];
        try { this.got.push(JSON.parse(line)); } catch { this.broken.push(line.slice(0, 200)); }
      }
      if (rest.length) parts.push(rest);
    });
    this.child.stderr?.on('data', (data) => { this.stderr += data; });
    this.child.stdin.on('error', () => {});
  }

  // Resolves when the connector has read it, but for what a pipe holds.
  send(text) { return new Promise((resolve) => this.child.stdin.write(text, resolve)); }
  notify(method, params = {}) { return this.send(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`); }
  ask(method, params = {}) {
    const id = this.nextId++;
    void this.send(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return id;
  }
  call(name, args = {}) { return this.ask('tools/call', { name, arguments: args }); }

  answers(id) { return this.got.filter((message) => message.id === id && !message.method); }
  notices(method) { return this.got.filter((message) => message.method === method).length; }
  reply(id) {
    return until(`the reply to ${id}`, () => {
      const [answer] = this.answers(id);
      if (!answer && this.code !== undefined) throw new Error(`the connector ended with ${this.code}: ${this.stderr.slice(0, 300)}`);
      return answer;
    });
  }
  async result(id) {
    const { result, error } = await this.reply(id);
    return result?.content?.[0]?.text ?? error?.message;
  }
  async open(params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'check', version: '0' } }) {
    const answer = await this.reply(this.ask('initialize', params));
    assert.ok(answer.result, 'the opening was refused');
    await this.notify('notifications/initialized');
    return answer.result;
  }
  // What the stand-in status tool says. Everything sent earlier was dealt with before it.
  async status() { return JSON.parse(await this.result(this.call('agentify_status'))); }
  async tools() { return (await this.reply(this.ask('tools/list'))).result.tools; }
  // Why there is no server: the description of the one tool a client then has.
  async reason() {
    const tools = await this.tools();
    assert.equal(tools.length, 1, `no reason, but ${tools.length} tools`);
    return tools[0].description;
  }
  // A repaired server is found by the first message after the start script has left.
  recovered() {
    return until('the session to recover', async () => {
      const said = await this.result(this.call('agentify_status'));
      if (said.startsWith('{')) return JSON.parse(said);
      await sleep(1_100);
    });
  }
}

// Reads a pipe only while it is not paused. A Node stream reads ahead, which
// hides a writer that blocks. One read is always under way.
class PipeReader {
  #resume = Promise.withResolvers();
  constructor(fd) {
    this.fd = fd;
    this.#resume.resolve();
  }
  on(_event, onData) {
    const buffer = Buffer.alloc(65_536);
    const read = () => new Promise((resolve) => {
      fs.read(this.fd, buffer, 0, buffer.length, null, (error, count) => resolve(error ? 0 : count));
    });
    void (async () => {
      for (;;) {
        await this.#resume.promise;
        const count = await read();
        if (!count) return fs.closeSync(this.fd);
        onData(Buffer.from(buffer.subarray(0, count)));
      }
    })();
  }
  pause() { this.#resume = Promise.withResolvers(); }
  resume() { this.#resume.resolve(); }
}

// --- processes ---

const ps = (...args) => {
  try { return execFileSync('ps', args, { encoding: 'utf8', maxBuffer: 64e6 }); } catch { return ''; }
};

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function pause(pid) {
  process.kill(pid, 'SIGSTOP');
  await until('the process to stop', () => ps('-o', 'state=', '-p', String(pid)).startsWith('T'));
}

export const groupOf = (pid) => ps('-o', 'pgid=', '-p', String(pid)).trim();

function processesNaming(folder) {
  return ps('-axww', '-o', 'pid=,command=').split('\n')
    .filter((line) => line.includes(folder))
    .map((line) => Number.parseInt(line, 10));
}

export function environmentOf(pid) {
  return process.platform === 'linux'
    ? fs.readFileSync(`/proc/${pid}/environ`, 'utf8')
    : ps('-Eww', '-o', 'command=', '-p', String(pid));
}

// The memory a process does not share, in KB.
export function footprint(pid) {
  if (process.platform === 'linux') {
    return Number(/Private_Dirty:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8'))[1]);
  }
  const [, size, unit] = /Footprint:\s*([\d.]+) (\w+)/.exec(execFileSync('footprint', [String(pid)], { encoding: 'utf8' }));
  return Number(size) * { B: 1 / 1024, KB: 1, MB: 1024, GB: 1024 * 1024 }[unit];
}
