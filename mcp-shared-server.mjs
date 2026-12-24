// The shared MCP server: one process that serves the tools to every agent
// session of this checkout. bin/agentify-mcp-start starts it, with the open lock
// file as file 3, this checkout's server folder as its argument and server.log as
// its output.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import { serveConnector } from './mcp-connector-link.mjs';
import { createToolServer, errorResult, newServer } from './mcp-tool-server.mjs';

const LOCK = 3;
const WATCH_MS = 5_000;
// Servers of finished worktrees must not add up.
const UNUSED_MS = 10 * 60_000;
// How long replies that are on their way may take to arrive after a stop.
const DRAIN_MS = 5_000;

const folder = process.argv[2];

// The log holds nothing of a client's, no option, path, token or reply: the
// start script can show a line of it to any other. A log that cannot be written
// must not end the server.
function log(text) {
  try { fs.writeSync(2, `${new Date().toISOString()} ${text}\n`); } catch {}
}

// The lock is what makes this the only server. Without it, or once the folder
// was deleted or replaced, this process is not the server of this checkout.
function holdsLock() {
  try {
    const [held, named] = [fs.fstatSync(LOCK), fs.statSync(path.join(folder, 'lock'))];
    return held.ino === named.ino && held.dev === named.dev;
  } catch {
    return false;
  }
}

if (!folder || !holdsLock()) {
  console.error('Error: start this server through bin/agentify-mcp. Its start script hands over the lock that keeps it the only one.');
  process.exit(1);
}

// The start script opened the file for appending. It finds the server by this
// text: the bare process ID means that the socket of that name listens.
function sayInLock(text) {
  fs.ftruncateSync(LOCK, 0);
  fs.writeSync(LOCK, text);
}

// Once clients are connected, an error's message can quote what one of them
// sent. Then only its kind and its place go into the log.
let listening = false;
function describe(error) {
  if (!listening) return String(error?.stack ?? error);
  const place = String(error?.stack).split(String(error?.message)).pop();
  const lines = place.split('\n').filter((line) => /^\s+at /.test(line));
  return [`${error?.name} ${error?.code ?? ''}`, ...lines].join('\n');
}
process.on('unhandledRejection', (error) => log(`a rejection was not handled\n${describe(error)}`));
process.on('uncaughtException', (error) => {
  log(`ending after an exception\n${describe(error)}`);
  process.exit(1);
});

let callsRunning = 0;    // some go on after their client has left
function onCall(tool) {
  const started = performance.now();
  callsRunning += 1;
  return (error) => {
    callsRunning -= 1;
    log(`${tool} ${Math.round(performance.now() - started)} ms${error ? ` ${codeOf(error)}` : ''}`);
  };
}

// The app names its errors with a code, which arrives beside the message.
function codeOf(error) {
  const known = error instanceof DOMException ? null : error?.code;    // that of an ended call is a bare 20
  const code = String(known ?? error?.data?.body?.error ?? error?.name);
  return /^[\w.-]{1,60}$/.test(code) ? code : 'error';
}

// Start options that no server accepts stay wrong for the whole session.
// mcp-server.mjs prints the reason and ends. A connector would only try again, so
// its client gets the reason in the way a server that cannot start gives it.
function serverThatRefuses(reason) {
  const server = newServer();
  const text = `Agentify has no tools for this session: ${reason}. Correct the options of its MCP server and start a new session.`;
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{ name: 'agentify_status', description: text, inputSchema: { type: 'object' } }]
  }));
  server.setRequestHandler(CallToolRequestSchema, () => errorResult(text));
  return server;
}

const stopped = new AbortController();
function open(client, onRun) {
  try {
    return createToolServer(client, { stop: stopped.signal, onRun, onCall });
  } catch (error) {
    return serverThatRefuses(error.message);
  }
}

// The start script gives up on a server that refuses its client only when the
// time of the lock file says that it accepted nobody lately.
function acceptedNow() {
  const now = new Date();
  try {
    fs.futimesSync(LOCK, now, now);
  } catch {}
}

const connections = new Set();
const listener = net.createServer((socket) => {
  acceptedNow();
  const connection = serveConnector(socket, { folder, open, log });
  connections.add(connection);
  void connection.ended.then(() => connections.delete(connection));
});

let stopping = false;
async function stop(why) {
  if (stopping) return;
  stopping = true;
  log(`stopping: ${why}, ${connections.size} connections`);
  setTimeout(() => process.exit(0), DRAIN_MS);
  listener.close();
  // So that nobody is sent here any more. A full disk must not keep the server from ending.
  try {
    sayInLock(`stopping ${process.pid}`);
  } catch (error) {
    log(`its lock file could not be written: ${error.code}`);
  }
  // In this order: once a connection sends nothing more, its connector reports
  // the calls that are open, and none of them may then reach the app.
  const ended = [...connections].map((connection) => connection.stop());
  stopped.abort();
  await Promise.all(ended);
  process.exit(0);
}
process.on('SIGTERM', () => { void stop('told to'); });

let unusedSince = Date.now();
setInterval(() => {
  if (connections.size || callsRunning) unusedSince = Date.now();
  if (!holdsLock()) void stop('its folder was replaced');
  else if (Date.now() - unusedSince > UNUSED_MS) void stop('unused');
}, WATCH_MS);

const address = path.join(folder, `${process.pid}.sock`);
listener.listen(address, () => {
  fs.chmodSync(address, 0o600);
  listening = true;
  sayInLock(String(process.pid));
  log('listening');
});
