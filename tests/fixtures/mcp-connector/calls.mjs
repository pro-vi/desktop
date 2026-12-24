// What a client can count on for its calls, whatever happens to the server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { check } from './check.mjs';
import { alive, CONNECTOR, DIE, LINK, pause, SERVER, START, STOPPED, TOOL_SERVER, until } from './checkout.mjs';

const waiting = (p, count = 1) => until('the wait to start', () => p.events('wait-started').length >= count);

// Places in a server where it can be made to end.
const FRAME_WRITTEN = '    return new Promise((resolve) => socket.write(frame, (error) => resolve(!error)));\n';
const halfFrame = (which) => [LINK, FRAME_WRITTEN,
  `    if (${which} && fs.existsSync('die')) socket.write(frame.subarray(0, frame.length >> 1));\n    if (${which}) ${DIE}\n${FRAME_WRITTEN}`];
const BEFORE_TAKE = [LINK, '  async function takeCall(call, take) {\n', `  async function takeCall(call, take) {\n    ${DIE}\n`];
const AFTER_TAKE = [LINK, '    if (taken && !stopping) transport.onmessage(call);', `    ${DIE}\n    if (taken && !stopping) transport.onmessage(call);`];
const BEFORE_ANSWER = [LINK, 'else if (isAnswer && lastWordsByCall.delete(message.id)) {\n', `else if (isAnswer && lastWordsByCall.delete(message.id)) {\n      ${DIE}\n`];
const ANSWER = '      await sendFrame({ ...printed(asLine(message), failedCall(message.id, REPLY_LOST)), will: will() });\n';
const AFTER_ANSWER = [LINK, ANSWER, `${ANSWER}      ${DIE}\n`];
const BEFORE_REQUEST_ANSWERED = [LINK, '    const answer = await ask(request);\n', `    const answer = await ask(request);\n    ${DIE}\n`];

const TAKEN = '    const taken = await sendFrame({ take, will: will() });\n';
const NOT_WAITING = [LINK, TAKEN, '    void sendFrame({ take, will: will() });\n    const taken = true;\n'];

// Makes the server's replies pile up: every call is taken before the first reply
// is ready, and the client reads none. They are 3.6 MB, more than a socket and
// the pipe behind it hold on any system.
async function fillSocket(p, session) {
  const ids = Array.from({ length: 60 }, () => session.call('big', { size: 60_000, gate: 'fill' }));
  await until('the large calls', () => p.calls('big') === ids.length);
  session.output.pause();
  p.open('fill');
  await until('their replies', () => p.events('big-answered').length === ids.length);
  return ids;
}

// Gives the server the time of a few round trips, in which it would have done
// what it must not do.
async function letServerAct(session) {
  for (let i = 0; i < 5; i += 1) await session.status();
}

export const callChecks = [
  // --- a tool call reaches at most one server, and is always answered ---
  check('a killed call is reported once and reaches one server, however its method is spelled', {
    defects: [['the server takes a call only with its answer',
      [[LINK, TAKEN, '    const taken = true;\n    setTimeout(() => sendFrame({ take, will: will() }), 60_000);\n']], /4 !== 2/]]
  }, async (p) => {
    const s = await p.connect();
    const spelled = (id, method) => `{"jsonrpc":"2.0","id":${id},"method":"${method}","params":{"name":"wait","arguments":{"gate":"never"}}}\n`;
    await s.send(spelled(50, 'tools\\/call') + spelled(51, '\\u0074ools/call'));
    await waiting(p, 2);
    await p.kill();
    await s.status();
    assert.equal(p.calls('wait'), 2);
    for (const id of [50, 51]) {
      assert.match(await s.result(id), STOPPED);
      assert.equal(s.answers(id).length, 1);
    }
    assert.equal(p.boots, 2);
  }),

  check('a call that no server took goes to the next one', {
    patches: [BEFORE_TAKE],
    defects: [['the connector forgets its queue when a connection ends',
      [[CONNECTOR, "$in = '';\n  $out .= $will;", "$in = ''; $queue = '';\n  $out .= $will;"]], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    p.dieThere();
    assert.equal(await s.result(s.call('length', { text: 'x'.repeat(100_000) })), '100000');
    assert.deepEqual([p.calls('length'), p.boots], [1, 2]);
  }),

  check('a call whose take was cut off goes to the next server', {
    patches: [halfFrame('take !== undefined && parts.will')],
    defects: [['the connector acts on a take before all of its frame is there',
      [[CONNECTOR, 'return 0 if length $in < $need;', "return 0 if length $in < $need && $pieces[0][0] ne 'take';"]], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    p.dieThere();
    assert.equal(await s.result(s.call('length', { text: 'abc' })), '3');
    assert.deepEqual([p.calls('length'), p.boots], [1, 2]);
  }),

  check('a call taken but not yet run is reported, not repeated', {
    patches: [AFTER_TAKE],
    defects: [['the connector sends taken bytes again',
      [[CONNECTOR, "substr $queue, 0, $n, '';\n      $sent -= $n;", '$sent -= $n;']], /./]]
  }, async (p) => {
    const s = await p.connect();
    p.dieThere();
    assert.match(await s.result(s.call('length', { text: 'abc' })), STOPPED);
    await s.status();
    assert.equal(p.calls('length'), 0);
  }),

  check('a call run but not answered is reported, not repeated', {
    patches: [BEFORE_ANSWER],
    defects: [['the server runs a call before it takes it',
      [[LINK, TAKEN, '    transport.onmessage(call);\n    await new Promise((resolve) => setTimeout(resolve, 1_000));\n    await sendFrame({ take, will: will() });\n    const taken = false;\n']],
      /did not match .*'3'/s]]
  }, async (p) => {
    const s = await p.connect();
    p.dieThere();
    assert.match(await s.result(s.call('length', { text: 'abc' })), STOPPED);
    await s.status();
    assert.equal(p.calls('length'), 1);
  }),

  check('nothing runs before its take has left the server', {
    defects: [['the server does not wait until the take has left', [NOT_WAITING], /1 !== 0/]]
  }, async (p) => {
    const s = await p.connect();
    const other = await p.connect();
    const large = await fillSocket(p, s);
    const late = s.call('length', { text: 'abc' });
    await letServerAct(other);
    assert.equal(p.calls('length'), 0);
    await p.kill();
    s.output.resume();
    assert.equal(await s.result(late), '3');
    assert.equal(p.calls('length'), 1);
    for (const id of large) {
      await s.reply(id);
      assert.equal(s.answers(id).length, 1);
    }
    assert.equal(p.calls('big'), large.length);
  }),

  check('an answered call hears nothing more when the server dies', {
    patches: [AFTER_ANSWER],
    defects: [['the answer and the shorter last words go in two frames',
      [[LINK, ANSWER, `      await sendFrame(printed(asLine(message), Buffer.alloc(0)));\n      ${DIE}\n      await sendFrame({ will: will() });\n`]], /2 !== 1/]]
  }, async (p) => {
    const s = await p.connect();
    const pid = p.server;
    p.dieThere();
    const id = s.call('length', { text: 'abc' });
    assert.equal(await s.result(id), '3');
    await until('the server to die', () => !alive(pid));
    await s.status();
    assert.equal(s.answers(id).length, 1);
  }),

  check('half an answer is never printed', {
    patches: [halfFrame('parts.out && parts.will')],
    defects: [['the connector prints a reply as it arrives',
      [[CONNECTOR, 'return 0 if length $in < $need;\n', "if (length $in < $need) { my $p = $pieces[0]; return 0 if !length $in || $p->[0] ne 'out' || !$p->[1]; my $m = length $in < $p->[1] ? length $in : $p->[1]; $out .= substr $in, 0, $m, ''; $p->[1] -= $m; $need -= $m; return 1 }\n"]],
      /waited for the reply|deep-equal/]]
  }, async (p) => {
    const s = await p.connect();
    p.dieThere();
    const id = s.call('big', { size: 60_000 });
    assert.match(await s.result(id), STOPPED);
    await s.status();
    assert.deepEqual(s.broken, []);
    assert.equal(s.answers(id).length, 1);
  }),

  check('frames that arrived before a failed write still count', {
    patches: [BEFORE_ANSWER],
    defects: [['the connector ends the connection when a write fails',
      [[CONNECTOR, 'if (!$n) { $deaf = 1 unless later() }', 'if (!$n) { gone() unless later() }']], /did not match|3 !== 2/]]
  }, async (p) => {
    const s = await p.connect();
    const server = p.server;
    await pause(server);
    const first = s.call('length', { text: 'abc' });
    const second = s.nextId++;
    // Once the connector has read all of this, it has sent the first call on, and
    // the paused server's socket is full.
    await s.send(`${JSON.stringify({ jsonrpc: '2.0', id: second, method: 'tools/call', params: { name: 'length', arguments: { text: 'y'.repeat(8_000_000) } } })}\n`);
    await pause(s.child.pid);
    p.dieThere();
    process.kill(server, 'SIGCONT');
    await until('the server to die', () => !alive(server));
    s.child.kill('SIGCONT');
    assert.match(await s.result(first), STOPPED);
    assert.equal(await s.result(second), '8000000');
    assert.equal(p.calls('length'), 2);
  }),

  // --- the last words of an interrupted call ---
  check('last words name the run once it is known', {
    defects: [['the server does not replace the last words', [[LINK, '    void sendFrame({ will: will() });\n', '']], /did not match/]]
  }, async (p) => {
    const s = await p.connect();
    const id = s.call('wait', { gate: 'never', run: 'run-77' });
    await waiting(p);
    await p.kill();
    assert.match(await s.result(id), /stopped during this call\. Its run goes on: runId=run-77\. Call agentify_wait_run with this runId\.$/);
  }),

  check('last words name only tools the client has', {
    defects: [['they are the same for every client', [[LINK, "runId && tools.has('agentify_wait_run')", 'runId']], /did not match/]]
  }, async (p) => {
    const s = await p.connect({ args: ['without-runs'] });
    const id = s.call('wait', { gate: 'never', run: 'run-77' });
    await waiting(p);
    await p.kill();
    assert.match(await s.result(id), /stopped during this call\. It may have taken effect: check before you repeat it\.$/);
  }),

  check('a cancelled call hears nothing when the server ends, and another call does', {
    defects: [['the server keeps the last words of a cancelled call',
      [[LINK, "    if (message.method === 'notifications/cancelled') lastWordsByCall.delete(message.params?.requestId);\n", '']], /1 !== 0/]]
  }, async (p) => {
    const s = await p.connect();
    const cancelled = s.call('wait', { gate: 'a' });
    const kept = s.call('wait', { gate: 'b' });
    await waiting(p, 2);
    await s.notify('notifications/cancelled', { requestId: cancelled });
    await until('the cancel to arrive', () => p.events('wait-aborted').length);
    await s.status();
    assert.deepEqual(p.events('wait-aborted').map((row) => row.gate), ['a']);
    await p.kill();
    assert.match(await s.result(kept), STOPPED);
    await s.status();
    assert.equal(s.answers(cancelled).length, 0);
  }),

  check('the log says that a call was cancelled, and not in the client\'s words', {
    defects: [
      ['the log names what the tool threw', [[TOOL_SERVER, "caller?.signal.aborted && !stop?.aborted ? { name: 'cancelled' } : error", 'error']], /did not match/],
      ['the reason is logged', [[TOOL_SERVER, "? { name: 'cancelled' }", '? { name: signal.reason }']], /did not match/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const id = s.call('wait', { gate: 'a' });
    await waiting(p);
    await s.notify('notifications/cancelled', { requestId: id, reason: 'private' });
    const line = await until('the call to end', () => /^\S+ wait \d+ ms.*$/m.exec(p.text('server.log'))?.[0]);
    assert.match(line, / ms cancelled$/);
  }),

  check('request IDs of every form come back once', {
    defects: [['the server writes the ID as the client spelled it',
      [[LINK, '    lastWordsByCall.set(call.id, failedCall(call.id, lastWords(tools)));\n', '    lastWordsByCall.set(JSON.stringify(call.id), failedCall(call.id, lastWords(tools)));\n']], /deep-equal/]]
  }, async (p) => {
    const s = await p.connect();
    await s.send([
      '{"jsonrpc":"2.0","id":"\\u0061\\"b","method":"tools/call","params":{"name":"agentify_status"}}',
      '{"method":"tools/call","params":{"arguments":{"id":7,"method":"x","text":"{\\"id\\":8}\\n"},"name":"length"},"id":1e2,"jsonrpc":"2.0"}',
      'not json', '[]', '',
      '{"jsonrpc":"2.0","id":"last","method":"ping"}\n'
    ].join('\n'));
    for (const id of ['last', 'a"b', 100]) await s.reply(id);
    await p.kill();
    await s.status();
    assert.deepEqual([s.answers('a"b').length, s.answers(100).length, s.answers('last').length], [1, 1, 1]);
  }),

  check('a client that leaves ends its own calls only', {
    defects: [['the server does not tell the SDK that the client left', [[LINK, '    transport.onclose?.();\n', '']], /waited for the call to end/]]
  }, async (p) => {
    const a = await p.connect();
    const b = await p.connect();
    a.call('wait', { gate: 'a' });
    const kept = b.call('wait', { gate: 'b' });
    await waiting(p, 2);
    a.child.stdin.end();
    assert.equal(await a.gone, 0);
    await until('the call to end', () => p.events('wait-aborted').length);
    p.open('b');
    assert.equal(await b.result(kept), 'waited for b');
    assert.deepEqual(p.events('wait-aborted').map((row) => row.gate), ['a']);
  }),

  // --- what a new server learns of a client ---
  check('initialize and tools/list survive a dying server', {
    patches: [BEFORE_REQUEST_ANSWERED],
    defects: [['the server takes a request before it answers it',
      [[LINK, '  async function answerRequest(request, take) {\n', '  async function answerRequest(request, take) {\n    await sendFrame({ take });\n'],
        [LINK, '    await sendFrame({ take, ...printed(asLine(answer)', '    await sendFrame({ ...printed(asLine(answer)']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    p.dieThere();
    assert.ok((await s.tools()).length > 5);
    p.dieThere();
    const t = await p.connect();
    await t.status();
    assert.equal(p.boots, 3);
  }),

  check('a new server knows the client, and announces its tools only if they changed', {
    patches: [[TOOL_SERVER, '  return server;\n', "  server.oninitialized = () => event('initialized', { client: server.getClientVersion()?.name });\n  return server;\n"],
      [TOOL_SERVER, "import { MCP_TOOLS } from './mcp-tools.mjs';", "import { event, MCP_TOOLS } from './mcp-tools.mjs';"]],
    defects: [
      ['the connector drops the note', [[CONNECTOR, "elsif ($name eq 'note')  { $note = $bytes }", '']], /1 !== 2|undefined/],
      ['the server announces its tools after every restart', [[LINK, 'known.tools !== own.id', 'true']], /1 !== 0/]
    ]
  }, async (p) => {
    const changed = 'notifications/tools/list_changed';
    const s = await p.connect();
    await s.tools();
    await p.kill();
    await s.status();
    assert.equal(p.events('initialized').length, 2);
    assert.equal(p.events('initialized').at(-1).client, 'check');
    assert.equal(s.notices(changed), 0);
    fs.writeFileSync(path.join(p.base, 'new-tool'), '');
    await p.kill('SIGTERM');
    await s.status();
    assert.equal(s.notices(changed), 1);
    assert.equal(await s.result(s.call('new_tool')), 'new tool answered');
    for (const own of ['own', 'again']) assert.equal(s.answers(own).length, 0);
  }),

  check('each caller keeps its own folder, options and variables', {
    defects: [['the server gives every caller its own folder', [[LINK, '        return known.folder;\n', '        return process.cwd();\n']], /strictly equal/]]
  }, async (p) => {
    const odd = path.join(p.top, '资料 "a"\\');
    fs.mkdirSync(odd);
    const [a, b] = await Promise.all([
      p.connect({ args: ['--tool-profile', 'small'], env: { AGENTIFY_X: 'one' } }),
      p.connect({ cwd: odd, args: ['--show-tabs', 'a\nb'], env: { AGENTIFY_Y: 'two' } })
    ]);
    const [x, y] = await Promise.all([a.status(), b.status()]);
    assert.equal(x.folder, p.top);
    assert.equal(y.folder, odd);
    const opened = (option) => p.events('opened').find((row) => row.argv[0] === option);
    assert.deepEqual(opened('--tool-profile').argv, ['--tool-profile', 'small']);
    assert.deepEqual(opened('--show-tabs').argv, ['--show-tabs', 'a\nb']);
    assert.deepEqual(opened('--tool-profile').env.sort(), ['AGENTIFY_DESKTOP_STATE_DIR', 'AGENTIFY_MCP_DIR', 'AGENTIFY_X']);
    assert.deepEqual(opened('--show-tabs').env.sort(), ['AGENTIFY_DESKTOP_STATE_DIR', 'AGENTIFY_MCP_DIR', 'AGENTIFY_Y']);
    assert.equal(p.boots, 1);
  }),

  ...[
    ['is not JSON', '{half', /JSON|closed the connection 3 times/, ["    } catch {\n      log('a note could not be read');", "    } catch (error) {\n      log('a note could not be read');\n      throw error;"], 'the server insists on it'],
    ['has another shape', '{"initialize":"moved","tools":7}', /waited for the reply/, ['  if (note?.initialize) InitializeRequestSchema', '  if (false) InitializeRequestSchema'], 'the server believes any JSON']
  ].map(([shape, note, why, [from, to], defect]) => check(`a note that ${shape} costs only the note`, {
    patches: [[LINK, '    const head = take === undefined ? []', `    if (parts.note) parts = { ...parts, note: Buffer.from(${JSON.stringify(note)}) };\n    const head = take === undefined ? []`]],
    defects: [[defect, [[LINK, from, to]], why]]
  }, async (p) => {
    const s = await p.connect();
    await p.kill();
    await s.status();
    assert.match(p.text('server.log'), /a note could not be read/);
    assert.equal(p.boots, 2);
  })),

  check('a client whose opening holds 10 MB comes back after a restart', {
    defects: [['the note holds the whole opening',
      [[LINK, '    capabilities: small ? capabilities : {},\n    clientInfo: { name: clientInfo.name, version: clientInfo.version }\n', '    capabilities,\n    clientInfo\n']],
      /not valid JSON|3 times|waited/]]
  }, async (p) => {
    const s = p.session();
    await s.open({
      protocolVersion: '2025-06-18',
      capabilities: { experimental: { a: { b: 'A'.repeat(5_000_000) } } },
      clientInfo: { name: 'check', version: '0', icons: [{ src: `data:image/png;base64,${'A'.repeat(5_000_000)}` }] }
    });
    await s.status();
    await p.kill();
    await s.status();
    assert.equal(p.boots, 2);
  }),

  check('a connector that says more in its opening line is served', {
    patches: [[CONNECTOR, '"closed=$closed refused=$refused note="', '"closed=$closed gzip=1 refused=$refused later_2=7 note="']],
    defects: [['the start script insists on the line it knows', [[START, 'defined $said{note} or die', '$opening =~ /^closed=\\d+ refused=\\d+ note=\\d+\\z/ or die']], /the connector ended with/]]
  }, async (p) => {
    await (await p.connect()).status();
  }),

  check('a session whose folder was deleted and made again keeps it, whatever PWD says', {
    defects: [
      ['the folder is only asked of the system', [[LINK, 'here || known.folder', 'here']], /not valid JSON|strictly equal/],
      ['the server keeps the start script\'s file mode', [[START, '  umask $client_umask;\n', '']], /63 !== /]
    ]
  }, async (p) => {
    const cwd = path.join(p.top, 'made-again');
    fs.mkdirSync(cwd);
    const s = await p.connect({ cwd, env: { PWD: p.top } });
    fs.rmdirSync(cwd);
    fs.mkdirSync(cwd);
    await p.kill();
    const { folder, umask } = await s.status();
    assert.equal(folder, cwd);
    assert.equal(umask, process.umask());
  }),

  check('a relative path fails when nobody knows the session\'s folder', {
    defects: [['the server takes its own folder instead', [[LINK, "        if (!known.folder) throw new Error('The folder this session started in no longer exists. Use a full path.');\n        return known.folder;", '        return known.folder || process.cwd();']], /did not match/]]
  }, async (p) => {
    const cwd = path.join(p.top, 'gone');
    fs.mkdirSync(cwd);
    const s = await p.connect({ cwd, command: '/bin/sh', args: ['-c', 'rmdir "$0" && exec "$@"', cwd, p.path(CONNECTOR)] });
    assert.equal(await s.result(s.call('length', { text: 'abc' })), '3');
    assert.match(await s.result(s.call('agentify_status')), /folder this session started in no longer exists/);
  }),

  // --- traffic ---
  check('large messages cross without a deadlock', {
    defects: [['the connector blocks on its output', [[CONNECTOR, 'nonblocking(\\*STDOUT);\n', '']], /waited for the client to finish writing/]]
  }, async (p) => {
    const s = await p.connect({ fifo: path.join(p.top, 'fifo') });
    s.output.pause();
    // The read under way takes the first reply. The second stays in the pipe, so
    // that the 64 KB a pipe holds do not fit exactly.
    await s.reply(s.call('length', { text: 'a' }));
    s.call('length', { text: 'b' });
    const large = s.call('big', { size: 3_000_000 });
    await until('the connector to have the large reply', () => p.events('big-answered').length && !p.replyFiles.length);
    let written = false;
    const id = s.nextId++;
    void s.send(`${JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'length', arguments: { text: 'y'.repeat(12_000_000) } } })}\n`)
      .then(() => { written = true; });
    await until('the client to finish writing while it reads nothing', () => written);
    s.output.resume();
    assert.equal((await s.result(large)).length, 3_000_000);
    assert.equal(await s.result(id), '12000000');
  }),

  check('a client that reads nothing holds up nobody, and its replies do not stay in the server', {
    defects: [['replies stay in frames, and the server does not wait for the take',
      [[LINK, '    if (stopping || line.length <= INLINE_BYTES) return { out: line };\n', '    if (line) return { out: line };\n'], NOT_WAITING], /the server holds/]]
  }, async (p) => {
    const slow = await p.connect();
    const other = await p.connect();
    const held = async () => Number(await other.result(other.call('memory')));
    const before = await held();
    slow.output.pause();
    const ids = Array.from({ length: 20 }, () => slow.call('big', { size: 2_000_000 }));
    await until('the large replies', () => p.events('big-answered').length === ids.length);
    const more = await held() - before;
    assert.ok(more < 20e6, `the server holds ${more} bytes more, of 40 MB of replies`);
    slow.output.resume();
    for (const id of ids) assert.equal((await slow.result(id)).length, 2_000_000);
  }),

  check('interrupted reads and writes, and a passing lack of buffer space, lose nothing', {
    // Signals without a handler interrupt nothing on macOS 26, so every third call
    // here is made to report an interruption, or that there is no buffer space.
    patches: [
      'syswrite STDOUT, $out, 65536;', 'sysread STDIN, $queue, 65536, length $queue;', 'sysread $conn, $in, 65536, length $in;',
      'syswrite $conn, $queue, 65536, $sent;', 'sysread $file, $out, 65536;'
    ].map((call) => [CONNECTOR, call, `(++$main::turn % 3 ? ${call.slice(0, -1)} : do { $! = $main::turn % 2 ? 4 : $^O eq 'linux' ? 105 : 55; undef });`]),
    defects: [
      ['the connector takes an interruption for the end', [[CONNECTOR, 'return 1 if $why == 4 ||', 'return 1 if']], /ended with|waited|must occur once/],
      ['the connector takes a lack of buffer space for the end', [[CONNECTOR, 'return 0 unless $why == 12 || $why == 55 || $why == 105;', 'return 0;']], /ended with|waited|!==/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const wait = s.call('wait', { gate: 'a' });
    const large = s.call('big', { size: 3_000_000 });
    for (let i = 0; i < 20; i += 1) {
      s.child.kill('SIGSTOP');
      s.child.kill('SIGCONT');
      s.child.kill('SIGWINCH');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    p.open('a');
    assert.equal(await s.result(wait), 'waited for a');
    assert.equal((await s.result(large)).length, 3_000_000);
    assert.equal(p.boots, 1);
  }),

  // --- a stop ---
  check('a stopping server says so in its lock, and ends although a client never reads', {
    limits: { DRAIN_MS: 3_000 },
    defects: [
      ['a stop has no limit', [[SERVER, '  setTimeout(() => process.exit(0), DRAIN_MS);\n', '']], /waited for the server to end/],
      ['the lock does not say that the server is stopping', [[SERVER, "    sayInLock(`stopping ${process.pid}`);\n", '']], /strictly equal/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const ids = await fillSocket(p, s);
    const pid = await p.kill('SIGTERM');
    assert.equal(p.text('lock'), `stopping ${pid}`);
    s.output.resume();
    const texts = await Promise.all(ids.map((id) => s.result(id)));
    assert.ok(texts.some((text) => STOPPED.test(text)), 'nothing was left to wait for, so this check shows nothing');
  }),

  check('a stop ends the server also when its lock file cannot be written', {
    patches: [[SERVER, '  fs.writeSync(LOCK, text);\n', "  if (text.startsWith('stopping')) throw Object.assign(new Error('full'), { code: 'ENOSPC' });\n  fs.writeSync(LOCK, text);\n"]],
    defects: [['the failed write ends the stop before it has a limit', [[SERVER, '  setTimeout(() => process.exit(0), DRAIN_MS);\n', ''], [SERVER, '    log(`its lock file could not be written: ${error.code}`);\n', '    throw error;\n']], /waited for the server to end/]]
  }, async (p) => {
    const s = await p.connect();
    await p.kill('SIGTERM');
    assert.match(p.text('server.log'), /its lock file could not be written: ENOSPC/);
    await s.status();
    assert.equal(p.boots, 2);
  }),

  check('a large reply that gets ready during a stop leaves no file', {
    defects: [['it is written all the same', [[LINK, 'if (stopping || line.length <= INLINE_BYTES)', 'if (line.length <= INLINE_BYTES)']], /deep-equal/]]
  }, async (p) => {
    const s = await p.connect();
    const id = s.call('big', { size: 100_000, gate: 'late' });
    await until('the call', () => p.calls('big') === 1);
    // The server waits for a connector that is paused, so the reply is in time.
    await pause(s.child.pid);
    const pid = p.server;
    process.kill(pid, 'SIGTERM');
    await until('the lock to say so', () => p.text('lock') === `stopping ${pid}`);
    p.open('late');
    await until('the call to end', () => /^\S+ big \d+ ms$/m.test(p.text('server.log')));
    assert.ok(alive(pid), 'the server did not wait, so this check shows nothing');
    s.child.kill('SIGCONT');
    assert.match(await s.result(id), STOPPED);
    await until('the server to end', () => !alive(pid));
    assert.deepEqual(p.replyFiles, []);
  }),

  check('a server that is stopping runs nothing more', {
    defects: [['it runs the call it just took', [[LINK, 'if (taken && !stopping)', 'if (taken)']], /1 !== 0/]]
  }, async (p) => {
    const s = await p.connect();
    const other = await p.connect();
    await fillSocket(p, s);
    s.call('length', { text: 'abc' });    // its take waits behind the replies
    await letServerAct(other);
    const pid = p.server;
    process.kill(pid, 'SIGTERM');
    await until('the lock to say so', () => p.text('lock') === `stopping ${pid}`);
    s.output.resume();
    await until('the server to end', () => !alive(pid));
    assert.equal(p.events('call').filter((row) => row.pid === pid && row.tool === 'length').length, 0);
  }),

  check('a stop lets replies on their way finish, also for a slow client', {
    defects: [['the server exits at once', [[SERVER, '  await Promise.all(ended);\n', '']], /replies were lost/]]
  }, async (p) => {
    const s = await p.connect();
    const larger = s.call('big', { size: 3_000_000, gate: 'fill' });
    await until('the call', () => p.calls('big') === 1);
    const ids = Array.from({ length: 60 }, () => s.call('big', { size: 60_000, gate: 'fill' }));
    await until('the calls', () => p.calls('big') === 61);
    s.output.pause();
    p.open('fill');
    await until('the replies', () => p.events('big-answered').length === 61);
    const pid = p.server;
    process.kill(pid, 'SIGTERM');
    await until('the lock to say so', () => p.text('lock') === `stopping ${pid}`);
    s.output.resume();
    const sizes = await Promise.all([larger, ...ids].map(async (id) => (await s.result(id)).length));
    const lost = sizes.filter((size, i) => size !== (i ? 60_000 : 3_000_000)).length;
    assert.equal(lost, 0, `${lost} replies were lost`);
    await until('the server to end', () => !alive(pid));
  }),

  check('a stop does not wait for a client that has more to say', {
    limits: { DRAIN_MS: 3_600_000 },
    // Each call takes the server a moment, so that it does not read far ahead.
    patches: [[LINK, '  async function takeCall(call, take) {\n', '  async function takeCall(call, take) {\n    await new Promise((resolve) => setTimeout(resolve, 20));\n']],
    defects: [['the server leaves the rest of its input unread', [[LINK, '    socket.resume();\n', '']], /waited for the server to end/]]
  }, async (p) => {
    const s = await p.connect();
    const pid = p.server;
    s.call('stops_server');
    const ids = Array.from({ length: 100 }, () => s.call('length', { text: 'y'.repeat(30_000) }));
    await until('the server to end', () => !alive(pid));
    assert.equal(await s.result(ids.at(-1)), '30000');
  }),

  check('a rejection that nobody handles ends no call', {
    defects: [['it ends the server', [[SERVER, "process.on('unhandledRejection', (error) => log(`a rejection was not handled\\n${describe(error)}`));\n", '']], /did not match|strictly equal/]]
  }, async (p) => {
    const [s, other] = await Promise.all([p.connect(), p.connect()]);
    const id = s.call('wait', { gate: 'a' });
    await until('the call', () => p.calls('wait') === 1);
    await other.result(other.call('rejects'));
    await other.status();
    p.open('a');
    assert.equal(await s.result(id), 'waited for a');
    assert.match(p.text('server.log'), /a rejection was not handled\nTypeError/);
    assert.doesNotMatch(p.text('server.log'), /private words/);
  }),

  check('an exception ends the server, and the log does not quote it', {
    defects: [
      ['the server goes on', [[SERVER, 'ending after an exception\\n${describe(error)}`);\n  process.exit(1);', 'ending after an exception\\n${describe(error)}`);']], /waited for the reply/],
      ['the log quotes the message', [[SERVER, 'if (!listening) return', 'if (true) return']], /private words/]
    ]
  }, async (p) => {
    const s = await p.connect();
    assert.match(await s.result(s.call('throws', { text: 'private words\n    at private words' })), STOPPED);
    await s.status();
    assert.match(p.text('server.log'), /^TypeError .*\n\s+at .*mcp-tools\.mjs/m);
    assert.doesNotMatch(p.text('server.log'), /private words/);
  })
];
