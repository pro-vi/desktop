// The start script and the server's own rules: one server for each checkout, what
// a client hears when there is none, and how it is stopped.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { check } from './check.mjs';
import { alive, CONNECTOR, environmentOf, groupOf, LINK, NO_NODE, OPENING, patience, pause, SERVER, START, STOPPED, TOOLS, TOOL_SERVER, until } from './checkout.mjs';

const BROKEN = 'const = 1;\n';
const ALL_TOOLS = /no reason, but \d\d tools/;
// Leaves a stand-in with its client for as long as the check runs.
const STAYS = [START, 'last if time > $born + 3 || !ready_to_read(\\*STDIN, 1);', '1;'];

// A `node` that never says its version. It ends with its checkout.
function silentNode(p) {
  const dir = path.join(p.top, 'nodes');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'node'), '#!/bin/sh\nwhile [ -e "$0" ]; do sleep 1; done\n', { mode: 0o755 });
  return { PATH: [dir, `${dir}/`, `${dir}/.`, `${dir}//`, process.env.PATH].join(':') };
}

// The machine that runs this check may have one there.
const NO_USUAL_NODE = [START, "('/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node')", '($ENV{USUAL_NODE} // ())'];

// Each script that waits for another's start leaves a file.
const WAITING = [START, '    my $woken = within(', '    open(my $waits, \'>\', "$dir/waits-$$");\n    my $woken = within('];
const waiting = (p) => (p.folder ? fs.readdirSync(p.folder).filter((name) => name.startsWith('waits-')).length : 0);

// A PATH whose first node is this script. The one that runs this check comes after it.
function nodeThat(p, name, script) {
  const dir = path.join(p.top, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return [dir, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':');
}

// A process that holds one of the two lock files. `code` runs in Perl once it does.
async function holdLock(p, name, how, code, ...args) {
  const holder = spawn('/usr/bin/perl', ['-e', `my $f = shift; open my $l, $ARGV[0] ? "+>>" : "<", $f; flock $l, ${how} or die; $| = 1; ${code}`, path.join(p.folder, name), ...args]);
  p.others.add(holder.pid);
  await once(holder.stdout, 'data');
}

function sleeper(p) {
  const child = spawn('/bin/sleep', ['600']);
  p.others.add(child.pid);
  return child.pid;
}

export const startChecks = [
  // --- one server for each checkout ---
  check('forty sessions at once start one server', {
    defects: [['the start script takes no lock',
      [[START, 'if (flock $starting, LOCK_EX | LOCK_NB) {', 'if (1) {'], [START, 'until (flock $lock, LOCK_EX | LOCK_NB) {', 'until (1) {']], /strictly equal|waited|JSON|ended/]]
  }, async (p) => {
    const sessions = await Promise.all(Array.from({ length: 40 }, () => p.connect()));
    const seen = await Promise.all(sessions.map((s) => s.status()));
    assert.equal(new Set(seen.map((status) => status.boot)).size, 1);
    assert.deepEqual([p.boots, p.attempts], [1, 1]);
  }),

  check('a server started by hand refuses', {
    defects: [['it does not look at file 3', [[SERVER, 'if (!folder || !holdsLock()) {', 'if (!folder) {']], /strictly equal/]]
  }, async (p) => {
    const s = await p.connect();
    const another = fs.openSync(path.join(p.top, 'another-file'), 'w');
    const byHand = spawnSync(process.execPath, [p.path(SERVER), p.folder], {
      cwd: p.top, encoding: 'utf8', timeout: patience.ms, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe', another]
    });
    assert.equal(byHand.status, 1);
    assert.match(byHand.stderr, /through bin\/agentify-mcp/);
    await s.status();
  }),

  check('a server whose folder was deleted ends within its next look', {
    defects: [['it does not look', [[SERVER, "  if (!holdsLock()) void stop('its folder was replaced');\n  else if", '  if']], /waited for the old server to end/]]
  }, async (p) => {
    const a = await p.connect();
    const old = p.server;
    const wait = a.call('wait', { gate: 'never' });
    await until('the wait to start', () => p.events('wait-started').length);
    fs.rmSync(p.folder, { recursive: true });
    const b = await p.connect();
    const { boot } = await b.status();
    await until('the old server to end', () => !alive(old));
    assert.match(await a.result(wait), STOPPED);
    assert.equal((await a.status()).boot, boot);
  }),

  check('a program the server started does not keep the lock', {
    defects: [['the lock is passed on', [[TOOLS, "stdio: ['ignore', 'ignore', 'ignore']", "stdio: ['ignore', 'ignore', 'ignore', 3]"]], /waited for the reply|not valid JSON/]],
    limits: { START_LIMIT: 20 }
  }, async (p) => {
    const s = await p.connect();
    const program = Number(await s.result(s.call('starts_program')));
    p.others.add(program);
    await p.kill();
    await s.status();
    assert.ok(alive(program));
    assert.equal(p.boots, 2);
  }),

  check('the server keeps none of its first client\'s files or variables', {
    defects: [
      ['the files are left open', [[START, '  POSIX::close($_) for $first_unused .. 1023;\n', '']], /waited for the client's own files to close/],
      ['the variables are passed on', [[START, '  delete @ENV{grep { /^(AGENTIFY_|NODE_|ELECTRON_)/ } keys %ENV};\n', '']], /did not match|was expected to not match|ended with|refused|waited/],
      ['only those of Electron are passed on', [[START, '(AGENTIFY_|NODE_|ELECTRON_)', '(AGENTIFY_|NODE_)']], /was expected to not match/]
    ]
  }, async (p) => {
    const s = p.session({ stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'], env: { AGENTIFY_X: '1', NODE_NO_WARNINGS: '1', ELECTRON_RUN_AS_NODE: '1' } });
    let closed = 0;
    for (const number of [3, 4, 5]) s.child.stdio[number].on('close', () => { closed += 1; }).resume();
    await s.open();
    const variables = environmentOf(p.server);
    assert.match(variables, /HOME=/);
    assert.doesNotMatch(variables, /AGENTIFY_X=|NODE_NO_WARNINGS=|ELECTRON_RUN_AS_NODE=/);
    s.child.stdin.end();
    await s.gone;
    await until('the client\'s own files to close', () => closed === 3);
    assert.ok(alive(p.server));
  }),

  check('the server is no part of its first client\'s terminal session', {
    defects: [['it stays in the process group of the script that started it', [[START, '  POSIX::setsid();\n', '']], /strictly equal/]]
  }, async (p) => {
    await p.connect();
    assert.equal(groupOf(p.server), String(p.server));
  }),

  // A server outlives an update of the checkout. The start script of the update
  // finds it by these names.
  check('the folder and the names in it are the ones a running server has', {
    defects: [['the folder is named in another way', [[START, 'substr($name, 0, 30)', 'substr($name, 0, 1)']], /strictly equal/]]
  }, async (p) => {
    await p.connect();
    // FNV-1a, 64 bits, of the path
    const hash = [...Buffer.from(p.root)].reduce((h, byte) => BigInt.asUintN(64, (h ^ BigInt(byte)) * 0x100000001b3n), 0xcbf29ce484222325n);
    const [folder] = fs.readdirSync(p.base);
    assert.equal(folder, `co-${hash.toString(16).padStart(16, '0')}`);
    const pid = fs.readFileSync(path.join(p.base, folder, 'lock'), 'utf8');
    assert.match(pid, /^\d+$/);
    assert.ok(fs.statSync(path.join(p.base, folder, `${pid}.sock`)).isSocket());
  }),

  check('a start removes reply files that are more than a day old', {
    defects: [['they stay', [[START, 'if $name =~ /\\.sock\\z/ || $old_reply;', 'if $name =~ /\\.sock\\z/;']], /deep-equal/]]
  }, async (p) => {
    const s = await p.connect();
    for (const [name, hours] of [['reply-old', 25], ['reply-new', 23]]) {
      const then = new Date(Date.now() - hours * 3_600_000);
      fs.writeFileSync(path.join(p.folder, name), '');
      fs.utimesSync(path.join(p.folder, name), then, then);
    }
    await p.kill();
    await s.status();
    assert.deepEqual(p.replyFiles, ['reply-new']);
  }),

  check('two checkouts of one name have two servers', {
    defects: [['the folder does not depend on the checkout', [[START, "return sprintf '%016x', $hash;", "return '0123456789abcdef';"]], /deep-equal|strictly/]]
  }, async (p, more) => {
    const q = more({ base: p.base });
    const [a, b] = await Promise.all([p.connect(), q.connect()]);
    const [x, y] = await Promise.all([a.status(), b.status()]);
    assert.deepEqual([x.checkout, y.checkout], [p.root, q.root]);
    assert.notEqual(x.boot, y.boot);
  }),

  check('one checkout spelled in two ways has one server', {
    skip: fs.existsSync(import.meta.filename.toUpperCase()) ? false : 'this disk tells upper from lower case',
    defects: [['the path is taken as spelled', [[START, "return $path unless $^O eq 'darwin';", 'return $path;']], /strictly equal/]]
  }, async (p) => {
    const a = await p.connect();
    const b = await p.connect({ command: path.join(p.top, 'CO', 'bin/agentify-mcp') });
    assert.equal((await b.status()).boot, (await a.status()).boot);
  }),

  check('an unused server ends, and one with a client does not', {
    limits: { UNUSED_MS: 1_000 },
    defects: [
      ['it never ends', [[SERVER, 'else if (Date.now() - unusedSince > UNUSED_MS)', 'else if (false)']], /waited for the server to end/],
      ['it ends while a session is open', [[SERVER, 'connections.size || callsRunning', 'callsRunning']], /the server left its client/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const pid = p.server;
    await sleep(3_000);
    assert.ok(alive(pid), 'the server left its client');
    s.child.stdin.end();
    await until('the server to end', () => !alive(pid));
  }),

  check('an unused server first finishes work for a client that left', {
    limits: { UNUSED_MS: 1_000 },
    defects: [
      ['it counts only its clients', [[SERVER, 'connections.size || callsRunning', 'connections.size']], /the server left its work/],
      ['a call is not counted', [[TOOL_SERVER, '      ended = onCall?.(name);\n', '']], /the server left its work/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const pid = p.server;
    s.call('finishes', { gate: 'work' });
    await until('the work to start', () => p.events('work-started').length);
    s.child.stdin.end();
    await s.gone;
    await sleep(3_000);
    assert.ok(alive(pid), 'the server left its work');
    p.open('work');
    await until('the server to end', () => !alive(pid));
    assert.equal(p.events('work-finished').length, 1);
  }),

  check('a hello that is too long, or not a count, is turned away', {
    defects: [['the hello has no limit', [[LINK, ' || Number(count) > HELLO_LIMIT) throw', ') throw']], /waited for the stranger to be turned away/]]
  }, async (p) => {
    const s = await p.connect();
    await Promise.all(['99999999\n', 'x\n', 'no newline at all'].map((hello) => strangerGone(p, hello)));
    assert.equal(p.text('server.log').match(/hello_unreadable$/gm).length, 3);
    await s.status();
  }),

  check('a hello that is never finished is given up on', {
    limits: { HELLO_MS: 1_000 },
    defects: [['there is no time limit', [[LINK, '      socket.destroy();\n    }, HELLO_MS);', '    }, HELLO_MS);']], /waited for the stranger to be turned away/]]
  }, async (p) => {
    const s = await p.connect();
    await Promise.all(['', '50\nshort'].map((hello) => strangerGone(p, hello)));
    assert.equal(p.text('server.log').match(/hello_late$/gm).length, 2);
    await s.status();
  }),

  check('a reply arrives although its file can be neither written nor removed', {
    patches: [[LINK, '      fs.writeFileSync(file, line, {', '      fs.mkdirSync(file);\n      fs.writeFileSync(file, line, {']],
    defects: [['the failed removal is an error', [[LINK, 'fs.rm(file, () => {});\n      log(', 'fs.rmSync(file);\n      log(']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    assert.equal((await s.result(s.call('big', { size: 100_000 }))).length, 100_000);
  }),

  check('a server whose log and reply files cannot be written goes on', {
    defects: [
      ['a failed log line is an error', [[SERVER, "  try { fs.writeSync(2, `${new Date().toISOString()} ${text}\\n`); } catch {}\n", "  fs.writeSync(2, `${new Date().toISOString()} ${text}\\n`);\n"]], /strictly equal|waited|not valid JSON|refused/],
      ['a failed reply file is an error', [[LINK, "      fs.rm(file, () => {});\n      log(`a reply file could not be written: ${error.code}`);\n      return { out: line };\n", '      throw error;\n']], /waited for the reply/]
    ]
  }, async (p) => {
    // No file may grow past a limit, and the log is almost there. Shells differ
    // in the unit of that limit.
    const probe = path.join(p.top, 'probe');
    spawnSync('/bin/sh', ['-c', 'ulimit -f 64; head -c 1000000 /dev/zero > "$0"', probe]);
    const limit = fs.statSync(probe).size;
    const first = await p.connect();
    await p.kill();
    first.child.kill('SIGKILL');
    fs.writeFileSync(path.join(p.folder, 'server.log'), `${'x'.repeat(limit - 60)}\n`);
    fs.rmSync(path.join(p.folder, 'events.jsonl'));
    const s = await p.connect({ command: '/bin/sh', args: ['-c', 'ulimit -f 64 && exec "$0"', p.path('bin/agentify-mcp')] });
    assert.equal((await s.result(s.call('big', { size: 200_000 }))).length, 200_000);
    await until('what was written of the reply file to go', () => !p.replyFiles.length);
    assert.equal(await s.result(s.call('length', { text: 'abc' })), '3');
    assert.equal(p.text('server.log').length, limit);
  }),

  // --- when there is no server to be had ---
  check('thirty sessions learn why a server cannot start from one attempt, and the first gets its tools after the repair', {
    patches: [WAITING],
    defects: [['the failure is not shared', [[START, 'refuse($failed =~ s/^\\S* //r) if $failed ne $failed_before;', '']], /strictly equal|waited/]]
  }, async (p) => {
    const repair = p.replace(SERVER, `import fs from 'node:fs';\nwhile (!fs.existsSync('may-fail')) await new Promise((resolve) => setTimeout(resolve, 20));\nJSON.parse('{');\n`);
    const sessions = Array.from({ length: 30 }, () => p.session());
    const opened = sessions.map((s) => s.reply(s.ask('initialize', OPENING)));
    await until('29 scripts to wait', () => waiting(p) >= 29);
    fs.writeFileSync(path.join(p.folder, 'may-fail'), '');
    await Promise.all(opened);
    assert.equal(p.attempts, 1);
    for (const reason of await Promise.all(sessions.map((s) => s.reason()))) {
      assert.match(reason, /did not start: it ended with exit code 1 while starting\. It said: SyntaxError/);
    }
    repair();
    const [first] = sessions;
    await first.recovered();
    await until('the real tools to be announced', () => first.notices('notifications/tools/list_changed') === 1);
    await assert.rejects(first.reason(), ALL_TOOLS);
    assert.deepEqual(sessions.flatMap((s) => s.broken), []);
  }),

  check('the reason is that of the latest start', {
    defects: [['the first error in the log counts', [[START, '      undef $error;\n', '']], /waited for the later reason/]]
  }, async (p) => {
    p.replace(SERVER, BROKEN);
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /SyntaxError/);
    p.replace(SERVER, "throw new RangeError('another fault');\n");
    await until('the later reason', async () => (await sleep(1_100), /RangeError: another fault/.test(await s.reason())));
  }),

  check('those who wait for a start that hangs hear so', {
    limits: { START_LIMIT: 8 },
    defects: [['they wait for ever', [[START, 'within($until - time, ', 'within(3_600, ']], /waited for the reply/]]
  }, async (p) => {
    p.replace(SERVER, 'setInterval(() => {}, 1000);\n');
    const first = p.session();
    first.ask('ping');
    await pause(Number(await until('the start script', () => p.folder && /^starting \d+$/.test(p.text('lock')) && p.text('starting'))));
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /has been starting it for 8 seconds/);
  }),

  check('a lock on a start that is never let go is given up on', {
    limits: { START_LIMIT: 2 },
    defects: [['only a sleep that is too long counts', [[START, 'if ($woken && time > $until) {', 'if (0) {']], /waited for the reply/]]
  }, async (p) => {
    await p.stop();    // which makes the folder
    // As a script does that was woken, then suspended.
    await holdLock(p, 'starting', 1, 'print "held\\n"; sleep 600', 'make the file');
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /something holds \/.*\/starting\. This command finds it: lsof/);
  }),

  check('a script that talks to its client holds up nobody', {
    patches: [STAYS],
    limits: { START_LIMIT: 20 },
    defects: [['it keeps the lock while it talks',
      [[START, '    close $starting;    # the next', '    # the next'], [START, '  for my $held ($lock, $starting) {\n    close $held if $held;\n  }\n', '']], /did not match|waited/]]
  }, async (p) => {
    p.replace(SERVER, BROKEN);
    const [a, b] = [p.session(), p.session()];
    for (const s of [a, b]) {
      await s.open();
      assert.match(await s.reason(), /SyntaxError/);
    }
  }),

  check('without Node.js the client gets that reason', {
    defects: [['a missing one is not noticed', [[START, '  my $node = find_node();\n', "  my $node = find_node() || '/nowhere/node';\n"]], /did not match/]]
  }, async (p) => {
    const s = p.session({ env: NO_NODE });
    await s.open();
    assert.match(await s.reason(), /no Node\.js 20 or later was found/);
    assert.match(await s.result(s.call('agentify_status')), /no Node\.js 20 or later was found/);
  }),

  check('Node.js is found again for a client whose PATH lacks it', {
    defects: [['the last good one is not remembered', [[START, '(@on_path, @last, @usual, nvm_nodes(), @failed)', '(@on_path, @usual, nvm_nodes(), @failed)']], /another node was used/]]
  }, async (p) => {
    const dir = path.join(p.top, 'nodes');
    const used = path.join(p.top, 'used');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'node'), `#!/bin/sh\necho used >> ${used}\nexec ${process.execPath} "$@"\n`, { mode: 0o755 });
    const a = await p.connect({ env: { PATH: `${dir}:/usr/bin:/bin` } });
    await a.status();
    await p.kill();
    const before = fs.readFileSync(used, 'utf8').length;
    const b = p.session({ env: { PATH: '/nowhere', HOME: '/nowhere' } });
    await b.open();
    assert.ok(fs.readFileSync(used, 'utf8').length > before, 'another node was used');
  }),

  check('a node that is too old is passed over', {
    defects: [['any version will do', [[START, 'use constant OLDEST_NODE => 20;', 'use constant OLDEST_NODE => 1;']], /is not valid JSON/]]
  }, async (p) => {
    const PATH = nodeThat(p, 'old', 'echo v19.9.0');
    const s = p.session({ env: { PATH } });
    await s.open();
    await s.status();
  }),

  check('of the nodes that nvm installed the newest is taken', {
    patches: [NO_USUAL_NODE],
    defects: [['they are sorted as text', [[START, 'version->parse($b) <=> version->parse($a)', '$b cmp $a']], /strictly equal/]]
  }, async (p) => {
    for (const version of ['v9.11.2', 'v24.2.0', 'v24.14.0', 'system']) {
      const bin = path.join(p.top, '.nvm/versions/node', version, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho ${version} >> ${p.top}/used\nexec ${process.execPath} "$@"\n`, { mode: 0o755 });
    }
    await p.connect({ env: { HOME: p.top, PATH: '/nowhere' } });
    assert.equal(fs.readFileSync(path.join(p.top, 'used'), 'utf8').split('\n')[0], 'v24.14.0');
  }),

  check('a server that is killed while it starts does not make its node forgotten', {
    patches: [NO_USUAL_NODE],
    defects: [['only its path is known to this client, and it is dropped', [[START, 'syswrite $file, "$node 0 0";', '1;']], /waited for the session to recover/]]
  }, async (p) => {
    const PATH = nodeThat(p, 'nodes', `exec ${process.execPath} "$@"`);
    await p.connect({ env: { PATH } });
    await p.kill();
    const repair = p.replace(SERVER, "process.kill(process.pid, 'SIGKILL');\n");
    const s = p.session({ env: { PATH: '/nowhere', HOME: '/nowhere' } });
    await s.open();
    assert.match(await s.reason(), /ended with signal 9/);
    repair();
    await s.recovered();
  }),

  check('a remembered node that ended a start is tried after the others', {
    patches: [NO_USUAL_NODE],
    defects: [['it is tried before them', [[START, '(@on_path, @last, @usual, nvm_nodes(), @failed)', '(@on_path, @last, @failed, @usual, nvm_nodes())']], /is not valid JSON/]]
  }, async (p) => {
    // It says its version, but can run no program.
    const PATH = nodeThat(p, 'bad', '[ "$1" = --version ] && echo v24.0.0 && exit\nkill -ABRT $$');
    const first = p.session({ env: { PATH } });
    await first.open();
    assert.match(await first.reason(), /ended with signal/);
    const s = p.session({ env: { PATH: '/nowhere', HOME: '/nowhere', USUAL_NODE: process.execPath } });
    await s.open();
    await s.status();
  }),

  check('a script that stood still past the limit takes the server that is there by then', {
    // The clock of this copy runs on when the check says so.
    patches: [
      WAITING,
      [SERVER, 'const connections = new Set();\n', "while (!fs.existsSync('may-start')) await new Promise((resolve) => setTimeout(resolve, 20));\nconst connections = new Set();\n"],
      [START, 'if ($woken && time > $until) {', 'if ($woken && (time > $until || -e "$dir/late")) {']
    ],
    defects: [['it looks at the clock first', [[START, '    # The clock can have run on while this script stood still.\n    $address = running_server();\n    return $address if $address;\n', '']], /a stand-in answered it/]]
  }, async (p) => {
    const sessions = [p.session(), p.session()];
    const opened = sessions.map((s) => s.reply(s.ask('initialize', OPENING)));
    await until('one script to wait', () => waiting(p) === 1);
    fs.writeFileSync(path.join(p.folder, 'late'), '');
    fs.writeFileSync(path.join(p.folder, 'may-start'), '');
    for (const { result } of await Promise.all(opened)) assert.equal(result.serverInfo.version, '0.1.0', 'a stand-in answered it');
  }),

  check('a remembered node that no longer runs is asked again', {
    defects: [['it is chosen for ever', [[START, 'if ($signal || $code > 125) {', 'if (0) {']], /waited for the session to recover/]]
  }, async (p) => {
    // An update of a library can break a program whose own file stays the same.
    const PATH = nodeThat(p, 'broken', `[ -e ${p.top}/break ] && kill -ABRT $$\nexec ${process.execPath} "$@"`);
    const s = await p.connect({ env: { PATH } });
    fs.writeFileSync(path.join(p.top, 'break'), '');
    await p.kill();
    assert.match(await s.result(s.call('agentify_status')), /ended with signal/);
    await s.recovered();
  }),

  check('a node that never answers holds up nobody else', {
    // The first client's search outlasts the check.
    limits: { NODE_ANSWER_LIMIT: 3_600, NODE_SEARCH_LIMIT: 3_600 },
    defects: [['the search holds the lock',
      [[START, '  my $node = find_node();\n', '  open(my $held, \'>>\', "$dir/starting"); flock $held, LOCK_EX; my $node = find_node(); close $held;\n']], /waited for the reply/]]
  }, async (p) => {
    const a = p.session({ env: silentNode(p) });
    a.ask('ping');
    await until('the folder', () => p.folder);
    await sleep(500);
    await (await p.connect()).status();
    assert.deepEqual(a.got, []);
  }),

  check('four entries of a PATH with a node that never answers hold up their own client for a limited time', {
    limits: { NODE_ANSWER_LIMIT: 2, NODE_SEARCH_LIMIT: 4 },
    defects: [['one is given for ever', [[START, 'within(NODE_ANSWER_LIMIT, ', 'within(3_600, ']], /waited for the reply/]]
  }, async (p) => {
    const s = p.session({ env: silentNode(p) });
    await s.open();
    // By then its limit is used up, or the node behind the four was asked in time.
    await s.reason().then((reason) => assert.match(reason, /no Node\.js/), (error) => assert.match(error.message, ALL_TOOLS));
  }),

  check('a client without a usable node does not make others fail', {
    // The server waits, so that the client without one arrives while it starts.
    patches: [[SERVER, 'const connections = new Set();\n', "while (!fs.existsSync('may-start')) await new Promise((resolve) => setTimeout(resolve, 50));\nconst connections = new Set();\n"]],
    defects: [['its reason is shared',
      [[START, '  if (!$node) {\n', '  if (!$node) {\n    if (open my $f, \'>\', "$dir/failed") { syswrite $f, "$$-0 no Node.js" }\n']], /did not match|not valid JSON/]]
  }, async (p) => {
    const others = [p.session(), p.session()];
    const answers = others.map((s) => s.ask('tools/list'));
    await until('the start', () => p.folder && /^starting \d+$/.test(p.text('lock')));
    const s = p.session({ env: NO_NODE });
    await s.open();
    assert.match(await s.reason(), /no Node\.js 20 or later was found/);
    fs.writeFileSync(path.join(p.folder, 'may-start'), '');
    for (const [i, other] of others.entries()) {
      const { result } = await other.reply(answers[i]);
      assert.match(`${result.tools.length} tools: ${result.tools[0].description}`, /^\d\d tools/);
    }
  }),

  check('a folder others can enter, or a link, is refused', {
    defects: [['the folder is not looked at', [[START, ' if !$private;', ' if 0;']], /did not match|no reason/]]
  }, async (p) => {
    fs.mkdirSync(p.base, { mode: 0o755 });
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /not a folder that only you can enter/);
    fs.rmdirSync(p.base);
    fs.mkdirSync(`${p.base}-real`, { mode: 0o700 });
    fs.symlinkSync(`${p.base}-real`, p.base);
    const t = p.session();
    await t.open();
    assert.match(await t.reason(), /not a folder that only you can enter/);
    fs.unlinkSync(p.base);
    await s.recovered();
    for (const name of ['lock', 'server.log', `${p.server}.sock`]) {
      assert.equal(fs.statSync(path.join(p.folder, name)).mode & 0o077, 0, name);
    }
  }),

  check('a folder whose path is too long for a socket is a reason', {
    defects: [['it is not looked at', [[START, 'if length $own > LONGEST_FOLDER;', 'if 0;']], /did not match|waited/]]
  }, async (p) => {
    const s = p.session({ env: { AGENTIFY_MCP_DIR: path.join(p.top, 'x'.repeat(80)) } });
    await s.open();
    assert.match(await s.reason(), /is too long for a socket/);
  }),

  check('a server folder that is not a full path is a reason', {
    defects: [['it is not looked at', [[START, 'unless $base =~ m{^/};', 'if 0;']], /did not match/]]
  }, async (p) => {
    const s = p.session({ env: { AGENTIFY_MCP_DIR: 'run' } });
    await s.open();
    assert.match(await s.reason(), /AGENTIFY_MCP_DIR is run, which is not a full path/);
    assert.deepEqual(fs.readdirSync(p.top), ['co']);
  }),

  check('a log that cannot be opened is a reason', {
    defects: [['it is not looked at',
      [[START, "open(my $log, '>>', $path) or start_failed(\"$path could not be opened: $!.\");", "my $log;\n  open($log, '>>', $path) or open($log, '>', '/dev/null');"]], /did not match|not valid JSON/]]
  }, async (p) => {
    const s = await p.connect();
    await p.kill();
    const log = path.join(p.folder, 'server.log');
    fs.rmSync(log);
    fs.mkdirSync(log);
    assert.match(await s.result(s.call('agentify_status')), /server\.log could not be opened: Is a directory/);
    fs.rmdirSync(log);
    await s.recovered();
  }),

  check('a server that closes before it takes a message is given up on', {
    patches: [[LINK, '  async function serve(source) {\n', '  async function serve(source) {\n    return;\n']],
    defects: [['closed is not looked at', [[START, 'if ($closed >= CLOSED_LIMIT) {', 'if (0) {']], /ended with|waited/]]
  }, async (p) => {
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /closed the connection 3 times before it took a message/);
  }),

  // More clients at once than the system lets wait for a socket.
  check('a server that accepts others is not given up on by a client that is refused', {
    patches: [[CONNECTOR, 'if (connect($conn, $address))', 'if (!($ENV{REFUSED}-- > 0) && connect($conn, $address))']],
    defects: [
      ['refusals alone count', [[START, ' && abs(time - $accepted) > ACCEPT_LIMIT', '']], /a stand-in answered it/],
      ['the server does not say when it accepted a client', [[SERVER, '    fs.futimesSync(LOCK, now, now);\n', '']], /a stand-in answered it/]
    ]
  }, async (p) => {
    const s = await p.connect({ env: { REFUSED: '0' } });
    // The time that the start of this server left in the file is long ago.
    const long_ago = new Date(Date.now() - 3_600_000);
    fs.utimesSync(path.join(p.folder, 'lock'), long_ago, long_ago);
    await p.connect({ env: { REFUSED: '0' } });
    const late = p.session({ env: { REFUSED: '12' } });
    const { serverInfo } = await late.open();
    assert.equal(serverInfo.version, '0.1.0', 'a stand-in answered it');
    await s.status();
    assert.equal(p.boots, 1);
  }),

  check('a server that lost its socket file is reported, and keeps the clients it has', {
    limits: { ACCEPT_LIMIT: 1 },
    defects: [
      ['refused is not looked at', [[START, 'if ($refused >= REFUSED_LIMIT && ', 'if (0 && ']], /waited for the reply/],
      ['a time that lies ahead counts as recent', [[START, 'abs(time - $accepted)', '(time - $accepted)']], /waited for the reply/]
    ]
  }, async (p) => {
    const s = await p.connect();
    fs.rmSync(path.join(p.folder, `${p.server}.sock`));
    const late = p.session();
    await late.open();
    assert.match(await late.reason(), /accepts no connection\. Run npm run mcp:stop/);
    // The same after the clock was set back.
    const ahead = new Date(Date.now() + 3_600_000);
    fs.utimesSync(path.join(p.folder, 'lock'), ahead, ahead);
    const later = p.session();
    await later.open();
    assert.match(await later.reason(), /accepts no connection/);
    await s.status();
  }),

  check('a server that never gets ready is given up on', {
    limits: { START_LIMIT: 2 },
    defects: [['a start has no limit', [[START, "    if (time > $until) {\n      start_failed('it is still", "    if (0) {\n      start_failed('it is still"]], /waited for the reply/]]
  }, async (p) => {
    p.replace(SERVER, 'setInterval(() => {}, 1000);\n');
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /still starting after 2 seconds|is not ready \(starting \d+\)\. Run npm run mcp:stop/);
  }),

  check('a client that keeps calling reaches the repaired server', {
    // Its calls are 0.3 s apart, which must count as talking on a slow machine too.
    patches: [[START, '!ready_to_read(\\*STDIN, 1)', '!ready_to_read(\\*STDIN, 60)']],
    defects: [['the stand-in stays as long as its client talks', [[START, 'time > $born + 3 || ', '']], /waited for a call to reach the server/]]
  }, async (p) => {
    const repair = p.replace(SERVER, BROKEN);
    const s = p.session();
    await s.open();
    assert.match(await s.reason(), /SyntaxError/);
    repair();
    const ids = [];
    await until('a call to reach the server', async () => {
      ids.push(s.call('length', { text: 'abc' }));
      await sleep(300);
      return ids.some((id) => s.answers(id)[0]?.result.content[0].text === '3');
    });
  }),

  check('the stand-in answers odd requests, and agrees on a version servers know', {
    defects: [
      ['half an emoji is left in', [[START, "$1 \\/\\/ '\\\\ufffd'/ge;", '$&/ge;']], /waited for the reply to half/],
      ['the library\'s limit on depth holds', [[START, '->max_depth(10_000)', '']], /waited for the reply to deep/]
    ]
  }, async (p) => {
    const s = p.session({ env: NO_NODE });
    const call = (id, args) => `{"jsonrpc":"2.0","id":"${id}","method":"tools/call","params":{"name":"x","arguments":${args}}}\n`;
    await s.send(call('half', '{"text":"whole \\ud83d\\ude00, no \\\\ud83d, cut \\ud83d"}'));
    await s.send('{"jsonrpc":"2.0","id":"list","method":"initialize","params":[]}\n');
    await s.send('{"jsonrpc":"2.0","id":"future","method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"n","version":"0"}}}\n');
    await s.send(Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":"bytes","method":"tools/call","params":{"name":"'), Buffer.from([0xff, 0xc3]), Buffer.from('"}}\n')]));
    await s.send(call('deep', `{"a":${'['.repeat(600)}${']'.repeat(600)}}`));
    for (const id of ['half', 'bytes', 'deep']) assert.match(await s.result(id), /no Node\.js/);
    await s.reply('list');
    assert.equal((await s.reply('future')).result.protocolVersion, '2025-06-18');
    assert.equal(s.code, undefined);
  }),

  check('the stand-in answers a very long call from its ID alone', {
    defects: [['it decodes every line whole', [[START, 'if (length $line > 200_000) {', 'if (0) {']], /waited for the reply/]]
  }, async (p) => {
    const s = p.session({ env: NO_NODE });
    // Decoding 12 MB took a minute at worst. A line that cannot be decoded shows
    // on a machine of any speed whether that is tried.
    const long = 'y'.repeat(12_000_000);
    const undecodable = `${'y'.repeat(300_000)}\\q`;
    await s.send(`{"jsonrpc":"2.0","id":"a","method":"tools/call","params":{"name":"x","arguments":{"id":7,"text":"${undecodable}"}}}\n`);
    await s.send(`{"method":"tools/call","params":{"name":"x","arguments":{"text":"${undecodable}","id":8}},"jsonrpc":"2.0","id":9}\n`);
    await s.send(`{"jsonrpc":"2.0","id":"b","method":"tools/call","params":{"name":"x","arguments":{"text":"${long}"}}}\n`);
    for (const id of ['a', 9, 'b']) assert.match(await s.result(id), /no Node\.js/);
    assert.equal(s.got.length, 3);
  }),

  check('the stand-in accepts a client with a very long opening', {
    defects: [['it takes any long line for a call', [[START, '^\\{"method":"tools\\/call",.*"jsonrpc"', '"jsonrpc"']], /strictly equal/]]
  }, async (p) => {
    const s = p.session({ env: NO_NODE });
    const clientInfo = { name: 'check', version: '0', icons: [{ src: 'y'.repeat(300_000) }] };
    const params = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo };
    // The order of the fields is that of the client in the SDK.
    await s.send(`${JSON.stringify({ method: 'initialize', params, jsonrpc: '2.0', id: 1 })}\n`);
    assert.equal((await s.reply(1)).result?.protocolVersion, '2025-06-18');
  }),

  check('a client without HOME gets the server folder of its user', {
    // The user's real home folder is not touched here.
    patches: [[START, '(getpwuid($>))[7]', '$ENV{HOME_OF_USER}']],
    defects: [['the folder is looked for at the top of the disk', [[START, ' // $ENV{HOME_OF_USER}', '']], /waited|No such file|did not start/]]
  }, async (p) => {
    const home = path.join(p.top, 'home');
    fs.mkdirSync(home);
    const s = await p.connect({ env: { HOME: undefined, AGENTIFY_MCP_DIR: undefined, HOME_OF_USER: home } });
    assert.equal((await s.tools()).length > 1, true, 'the shared server did not start');
    assert.equal(fs.readdirSync(path.join(home, '.agentify-mcp')).length, 1);
  }),

  check('a Perl without JSON::PP leaves the reason on stderr, and says what is missing', {
    patches: [[START, 'require JSON::PP;', 'require JSON::PP::NotInstalled;']],
    defects: [['it does not say it', [[START, ' This Perl has no JSON::PP, so its client cannot be told. Install the full perl package.', '']], /did not match/]]
  }, async (p) => {
    const s = p.session({ env: NO_NODE });
    s.ask('ping');
    await until('the connector to end', () => s.code !== undefined);
    assert.match(s.stderr, /no Node\.js 20 or later was found.* This Perl has no JSON::PP.*Install the full perl package/);
  }),

  check('a log over 1 MB is set aside at the next start', {
    defects: [['it only grows', [[START, 'if (-s $path || 0) > LONGEST_LOG;', 'if 0;']], /falsy/]]
  }, async (p) => {
    const s = await p.connect();
    await p.kill();
    fs.appendFileSync(path.join(p.folder, 'server.log'), 'x'.repeat(1_100_000));
    await s.status();
    assert.ok(p.text('server.log').length < 10_000);
    assert.ok(p.text('server.log.old').length > 1_000_000);
  }),

  // --- stopping ---
  check('stop ends a server that never got ready', {
    limits: { STOP_LIMIT: 3 },
    defects: [['the lock names no process while it starts', [[START, '    syswrite $lock, "starting $$";\n', '']], /waited for the server process|did not match/]]
  }, async (p) => {
    const deaf = path.join(p.top, 'deaf');
    const repair = p.replace(SERVER, `import fs from 'node:fs';\nprocess.on('SIGTERM', () => {});\nfs.writeFileSync('${deaf}', '');\nsetInterval(() => {}, 1000);\n`);
    const s = p.session();
    s.ask('ping');
    await until('the server process', () => fs.existsSync(deaf) && /^starting \d+$/.test(p.text('lock')));
    repair();
    assert.match(await p.stop(), /SIGKILL/);
    await (await p.connect()).status();
  }),

  check('stop ends a start that hangs, and a paused terminal does not cause one', {
    limits: { STOP_LIMIT: 3 },
    defects: [
      ['stop looks only for a server', [[START, "end_holder('starting'), end_holder('lock'));", "end_holder('lock'));"]], /did not match/],
      ['the start script stays in the client\'s process group', [[START, 'setpgrp(0, 0);\n', '']], /process group/]
    ]
  }, async (p) => {
    const repair = p.replace(SERVER, 'setInterval(() => {}, 1000);\n');
    const s = p.session();
    const id = s.ask('ping');
    const script = Number(await until('the start script', () => p.folder && /^starting \d+$/.test(p.text('lock')) && p.text('starting')));
    await pause(script);
    assert.notEqual(groupOf(script), groupOf(s.child.pid), 'the script is in the client\'s process group');
    repair();
    assert.match(await p.stop(), new RegExp(`process ${script} with SIG(TERM|KILL)`));
    assert.ok((await s.reply(id)).result);
  }),

  check('stop leaves alone a server that starts while it waits', {
    limits: { STOP_LIMIT: 3 },
    defects: [['it reads the process ID again before SIGKILL', [[START, '$pid //= $now;', '$pid = $now;']], /did not match|strictly equal|did not end/]]
  }, async (p) => {
    await p.connect();
    await p.kill();
    const [old, next] = [sleeper(p), sleeper(p)];
    await holdLock(p, 'lock', 6, `my ($old, $next) = @ARGV; $SIG{TERM} = "IGNORE"; truncate $l, 0; syswrite $l, $old; print "held\\n";
      select undef, undef, undef, 0.1 while kill 0, $old; truncate $l, 0; syswrite $l, $next; sleep 600`, String(old), String(next));
    assert.match(await p.stop(), new RegExp(`process ${old} with SIGTERM\\)`));
    assert.ok(alive(next));
  }),

  check('stop signals nobody when no server holds the lock', {
    defects: [['it asks for the lock as a server would',
      [[START, '|| flock $look, LOCK_SH', '|| flock $look, LOCK_EX']], /did not match/]]
  }, async (p) => {
    await p.connect();
    await p.kill();
    const stranger = sleeper(p);
    fs.writeFileSync(path.join(p.folder, 'lock'), String(stranger));
    await holdLock(p, 'lock', 1, 'print "held\\n"; sleep 600');    // a look, as every session takes one
    assert.match(await p.stop(), /No shared Agentify MCP server is running/);
    assert.ok(alive(stranger));
  }),

  check('stop waits for a server that is ending and no longer names itself', {
    limits: { STOP_LIMIT: 3 },
    defects: [['it looks at the lock only after a signal', [[START, 'if ($replaced || flock $look', 'if ($sent && flock $look']], /did not match/]]
  }, async (p) => {
    await p.connect();
    await p.kill();
    const end = path.join(p.top, 'end');
    await holdLock(p, 'lock', 6, 'truncate $l, 0; print "held\\n"; select undef, undef, undef, 0.1 until -e $ARGV[0]', end);
    const said = p.stop();
    await sleep(1_000);    // so that stop finds the lock held
    fs.writeFileSync(end, '');
    assert.match(await said, /No shared Agentify MCP server is running/);
  }),

  check('stop ends a server, also without a socket file', {
    defects: [['it says nothing about where it looked', [[START, 'is running for $checkout in $dir.', 'is running.']], /did not match/]]
  }, async (p) => {
    const s = await p.connect();
    assert.match(await p.stop(), /SIGTERM/);
    assert.match(await p.stop(), new RegExp(`No shared Agentify MCP server is running for ${p.root} in ${p.folder}`));
    await s.status();
    fs.rmSync(path.join(p.folder, `${p.server}.sock`));
    assert.match(await p.stop(), /SIGTERM/);
    await s.status();
  }),

  check('stop ends a server that hangs', {
    limits: { STOP_LIMIT: 3 },
    defects: [['there is no SIGKILL', [[START, "for my $signal ('TERM', 'KILL') {", "for my $signal ('TERM') {"]], /did not match/]]
  }, async (p) => {
    const s = await p.connect();
    await pause(p.server);
    assert.match(await p.stop(), /SIGKILL/);
    await s.status();
  })
];

// A connection that does not come from a start script. Resolves when the server closes it.
async function strangerGone(p, hello) {
  const socket = net.connect(path.join(p.folder, `${p.server}.sock`), () => socket.write(hello));
  let gone = false;
  socket.on('error', () => {}).on('close', () => { gone = true; }).resume();
  await until('the stranger to be turned away', () => gone).finally(() => socket.destroy());
}
