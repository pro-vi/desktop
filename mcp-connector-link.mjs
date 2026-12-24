import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { deserializeMessage, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js';
import { InitializeRequestSchema } from '@modelcontextprotocol/sdk/types.js';

// The server's side of one connection to a connector (bin/agentify-mcp, whose
// header describes the frames).
//
// The connector keeps every byte of its client until this side takes it, and
// sends what was not taken to the next server. So a tool call is taken first,
// and acted on only when that frame has left this process: a server that dies
// earlier never acted, and one that dies later is never sent the call again. A
// request that can be repeated is taken in the same frame as its answer.

// Options and variables fit in 1 MB on macOS 26, and in 2 MB on Linux 7 with its
// usual stack size.
const HELLO_LIMIT = 4_000_000;
const HELLO_MS = 10_000;
// A longer line goes through a file, because Perl 5.34 never gives the memory of a
// long string back, and a connector lives as long as its session.
const INLINE_BYTES = 65_536;
const CAPABILITIES_LIMIT = 65_536;

const REPLY_LOST = 'The reply to this call was lost: its file could not be opened. The call itself was finished.';

// What a client hears about a call whose server is gone, however it went. It
// names only tools that this client has.
export function lastWords(tools, runId) {
  let next = 'It may have taken effect: check before you repeat it.';
  if (runId && tools.has('agentify_wait_run')) {
    next = `Its run goes on: runId=${runId}. Call agentify_wait_run with this runId.`;
  } else if (tools.has('agentify_list_runs')) {
    next = 'A run it started goes on: find it with agentify_list_runs. Repeat a wait.';
  }
  return `The shared Agentify MCP server stopped during this call. ${next}`;
}

const asLine = (message) => Buffer.from(serializeMessage(message));
const failedCall = (id, text) => asLine({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });
const failedRequest = (id, message) => asLine({ jsonrpc: '2.0', id, error: { code: -32000, message } });

// The hello of the start script: a byte count, a newline, then "name=value"
// fields separated by NUL. Null when the connection ends first. A name this
// server does not know comes from a newer start script.
async function readHello(source) {
  let received = Buffer.alloc(0);
  let size = null;
  while (size === null || received.length < size) {
    const { value, done } = await source.next();
    if (done) return null;
    received = Buffer.concat([received, value]);
    if (size !== null) continue;
    const end = received.indexOf('\n');
    if (end < 0 && received.length <= String(HELLO_LIMIT).length) continue;
    const count = received.toString('latin1', 0, Math.max(end, 0));
    if (!/^\d+$/.test(count) || Number(count) > HELLO_LIMIT) throw Object.assign(new Error('hello_unreadable'), { code: 'hello_unreadable' });
    size = Number(count);
    received = received.subarray(end + 1);
  }
  const hello = { folder: '', argv: [], env: {}, note: '' };
  for (const field of received.toString('utf8', 0, size).split('\0')) {
    const [name, value] = splitPair(field);
    if (name === 'folder' || name === 'note') hello[name] = value;
    else if (name === 'arg') hello.argv.push(value);
    else if (name === 'env') {
      const [variable, content] = splitPair(value);
      hello.env[variable] = content;
    }
  }
  return { ...hello, rest: received.subarray(size) };
}

function splitPair(text) {
  const at = text.indexOf('=');
  return [text.slice(0, at), text.slice(at + 1)];
}

// Whole lines, each with its newline, since the connector counts bytes.
async function* readLines(first, source) {
  let parts = [];
  let chunk = first;
  for (;;) {
    for (let end; (end = chunk.indexOf('\n')) >= 0; chunk = chunk.subarray(end + 1)) {
      const line = Buffer.concat([...parts, chunk.subarray(0, end + 1)]);
      parts = [];
      yield line;
    }
    if (chunk.length) parts.push(chunk);
    const { value, done } = await source.next();
    if (done) return;
    chunk = value;
  }
}

function readMessage(line) {
  try {
    return deserializeMessage(line.toString('utf8'));
  } catch {
    return null;
  }
}

// What the next server must know of this client. The start script writes the
// same fields when it stands in for a server. `tools` identifies the list the
// client received last.
const NOTHING_KNOWN = { folder: '', initialize: null, initialized: false, tools: null };

// A note can come from other code. SDK 1.32.3 gives no answer to an initialize
// whose params are not an object, and waiting for one would hold up the session
// for ever.
function readNote(text) {
  const note = JSON.parse(text || '{}');
  if (note?.initialize) InitializeRequestSchema.parse({ method: 'initialize', params: note.initialize });
  return { ...NOTHING_KNOWN, ...note };
}

// The part of an opening that is worth keeping: an icon or a capability can
// hold megabytes.
function openingFor(note, { capabilities, clientInfo }, protocolVersion) {
  const small = JSON.stringify(capabilities).length <= CAPABILITIES_LIMIT;
  note.initialize = {
    protocolVersion,
    capabilities: small ? capabilities : {},
    clientInfo: { name: clientInfo.name, version: clientInfo.version }
  };
}

// Serves the client behind one socket.
//   folder        where this server may write reply files
//   open(client, onRun)
//                 returns the SDK Server for { folder, argv, env }. It answers
//                 everything but a tool call from what this process holds.
//   log(text)
// Returns { ended, stop() }.
export function serveConnector(socket, { folder, open, log }) {
  const lastWordsByCall = new Map();    // request ID → the line its client gets if this process ends now
  const unfetched = new Set();    // reply files, which a connector that left did not remove
  let known = { ...NOTHING_KNOWN };
  let tools = new Set();
  let asked = null;    // the request that ask() waits for
  let stopping = false;

  // Ends the SDK's hold on this client when the socket closes: the SDK then
  // aborts the client's calls. The stdio transport of SDK 1.32.3 ignores the end of its input.
  const transport = { start: async () => {}, close: async () => { socket.destroy(); }, send };
  const ended = new Promise((resolve) => socket.on('close', resolve)).then(() => {
    transport.onclose?.();
    // A connector that is still there can want its reply after a stop.
    if (!stopping) for (const file of unfetched) fs.rm(file, () => {});
  });
  socket.on('error', () => {});    // it closes as well

  const will = () => Buffer.concat([...lastWordsByCall.values()]);

  // Sends one frame. True once all of it has left this process, false if it never will.
  function sendFrame({ take, ...parts }) {
    if (stopping || socket.destroyed) return Promise.resolve(false);
    const head = take === undefined ? [] : [`take=${take}`];
    const body = [];
    for (const [name, bytes] of Object.entries(parts)) {
      head.push(`${name}=${bytes.length}`);
      body.push(bytes);
    }
    const frame = Buffer.concat([Buffer.from(`${head.join(' ')}\n`), ...body]);
    return new Promise((resolve) => socket.write(frame, (error) => resolve(!error)));
  }

  // The part of a frame that prints a line. `lost` is printed if its file is gone.
  // Once stopping, no frame is sent, so nobody would remove a file.
  function printed(line, lost) {
    if (stopping || line.length <= INLINE_BYTES) return { out: line };
    const file = path.join(folder, `reply-${crypto.randomUUID()}`);
    try {
      fs.writeFileSync(file, line, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      fs.rm(file, () => {});
      log(`a reply file could not be written: ${error.code}`);
      return { out: line };
    }
    unfetched.add(file);
    return { file: Buffer.from(file), else: lost };
  }

  // What the SDK sends: the answer to ask(), to a tool call, or a notification.
  async function send(message) {
    const isAnswer = message.method === undefined;
    if (isAnswer && asked?.id === message.id) {
      const { resolve } = asked;
      asked = null;
      resolve(message);
    } else if (isAnswer && lastWordsByCall.delete(message.id)) {
      await sendFrame({ ...printed(asLine(message), failedCall(message.id, REPLY_LOST)), will: will() });
    } else {
      await sendFrame({ out: asLine(message) });
    }
  }

  // The SDK's answer to a request other than a tool call. Messages are handled
  // in order, so the next one waits for this.
  function ask(request) {
    return new Promise((resolve) => {
      asked = { id: request.id, resolve };
      transport.onmessage(request);
    });
  }

  const listed = ({ result }) => ({
    names: new Set(result.tools.map((tool) => tool.name)),
    id: crypto.createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 16)
  });

  function onRun(requestId, runId) {
    if (!lastWordsByCall.has(requestId)) return;
    lastWordsByCall.set(requestId, failedCall(requestId, lastWords(tools, runId)));
    void sendFrame({ will: will() });
  }

  // Prepares the SDK's server for a client, which can be one that an earlier
  // server knew. Such a client does not repeat its opening.
  async function meet({ folder: here, argv, env, note }) {
    try {
      known = readNote(note);
    } catch {
      log('a note could not be read');
    }
    // The system no longer names a folder that was deleted, even if it was made again.
    known.folder = here || known.folder;
    const server = open({
      // A relative path must never start in this process's own folder.
      get folder() {
        if (!known.folder) throw new Error('The folder this session started in no longer exists. Use a full path.');
        return known.folder;
      },
      argv,
      env
    }, onRun);
    await server.connect(transport);

    const own = listed(await ask({ jsonrpc: '2.0', id: 'own', method: 'tools/list' }));
    tools = own.names;
    if (!known.initialize) return;
    await ask({ jsonrpc: '2.0', id: 'again', method: 'initialize', params: known.initialize });
    if (known.initialized) transport.onmessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    if (known.tools && known.tools !== own.id) {
      await sendFrame({ out: asLine({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) });
    }
  }

  async function takeCall(call, take) {
    lastWordsByCall.set(call.id, failedCall(call.id, lastWords(tools)));
    const taken = await sendFrame({ take, will: will() });
    if (taken && !stopping) transport.onmessage(call);
  }

  async function answerRequest(request, take) {
    const answer = await ask(request);
    if (answer.result && request.method === 'initialize') openingFor(known, request.params, answer.result.protocolVersion);
    if (answer.result && request.method === 'tools/list') known.tools = listed(answer).id;
    await sendFrame({ take, ...printed(asLine(answer), failedRequest(request.id, REPLY_LOST)), note: asLine(known) });
  }

  async function passOn(message, take) {
    if (message.method === 'notifications/cancelled') lastWordsByCall.delete(message.params?.requestId);
    if (message.method === 'notifications/initialized') known.initialized = true;
    transport.onmessage(message);
    await sendFrame({ take, will: will(), note: asLine(known) });
  }

  async function serve(source) {
    const late = setTimeout(() => {
      log('a connection ended: hello_late');
      socket.destroy();
    }, HELLO_MS);
    const hello = await readHello(source).finally(() => clearTimeout(late));
    if (!hello) return;
    await meet(hello);
    for await (const line of readLines(hello.rest, source)) {
      if (stopping) return;
      const message = readMessage(line);
      if (!message) {
        log(`a line of ${line.length} bytes could not be read`);
        await sendFrame({ take: line.length });
      } else if (message.method === undefined || message.id === undefined) {
        await passOn(message, line.length);
      } else if (message.method === 'tools/call') {
        await takeCall(message, line.length);
      } else {
        await answerRequest(message, line.length);
      }
    }
  }

  const source = socket.iterator({ destroyOnReturn: false });
  serve(source).catch((error) => {
    log(`a connection ended: ${error.code ?? error.name}`);
  }).finally(async () => {
    if (!stopping) return socket.destroy();
    // What this process has written still arrives, however slow the client: the
    // connector reads all of it, then closes. What it still sends is thrown away
    // here, because it kept a copy for the next server.
    await source.return();
    socket.resume();
  });

  return {
    ended,
    stop() {
      stopping = true;
      socket.end();
      return ended;
    }
  };
}
