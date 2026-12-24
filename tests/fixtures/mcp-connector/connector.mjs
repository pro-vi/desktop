// The connector itself: replies that come in files, its memory, what it does when
// something it needs fails, and how it ends.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { check } from './check.mjs';
import { alive, CONNECTOR, footprint, LINK, NO_NODE, pause, START, STOPPED, until } from './checkout.mjs';

// A reply that is in its file, with its frame on the way to a paused connector.
async function replyInFile(p, s, args = {}) {
  const other = await p.connect();
  const id = s.call('big', { size: 100_000, gate: 'reply', ...args });
  await until('the call', () => p.calls('big') === 1);
  await pause(s.child.pid);
  p.open('reply');
  const [file] = await until('the reply file', () => p.replyFiles.length && p.replyFiles);
  await other.status();    // so the frame that names the file has left as well
  return { id, other, file: path.join(p.folder, file) };
}

// The line that keeps the connector's Perl quiet.
export const SILENT = 'BEGIN { $SIG{__WARN__} = sub {} }';

// The start script's first line.
const DROPS_SETTINGS = '#!/usr/bin/env -S -u PERL5LIB -u PERL5OPT -u PERLLIB -u PERL_UNICODE PERL_BADLANG=0 /usr/bin/perl\n';

// A copy whose start script has had its sixty seconds when the check says so.
const LIMIT = 'if ($script && !length $out && time > $until)';
const LIMIT_ON_REQUEST = [CONNECTOR, LIMIT, `$until = 0 if unlink "$self-start.late";\n  ${LIMIT}`];
const endLimit = (p) => fs.writeFileSync(p.path(`${START}.late`), '');

// While macOS 26 is short of pipe memory, a new pipe holds 512 bytes, select calls
// it writable although it is full, and a write to it is refused, or waits. A check
// cannot cause that shortage without taking the memory from every other program. So
// in these copies select's "no" about stderr counts as "yes", and a write to the
// client is refused as long as a condition holds.
const REFUSED = process.platform === 'linux' ? 11 : 35;
const WRITE = 'syswrite STDOUT, $out, 65536;';
const refusedWhile = (condition) => [CONNECTOR, WRITE, `(${condition}) ? do { $! = ${REFUSED}; undef } : syswrite(STDOUT, $out, 65536);`];
const MESSAGE = 'if select(undef, $w, undef, 0) > 0;';
const STDERR_LOOKS_WRITABLE = [CONNECTOR, MESSAGE, MESSAGE.replace('> 0', '>= 0')];
const COMPLAINT = 'unless select(undef, $can_write, undef, 0) > 0;';
const ALARM = "  $SIG{ALRM} = 'DEFAULT'; alarm 1;";

// A pipe that nobody reads: its end for a client's stderr, and what fills it.
function unreadPipe(p) {
  const pipe = fs.mkdtempSync(path.join(p.top, 'full-')) + '/pipe';
  execFileSync('mkfifo', [pipe]);
  const own = fs.openSync(pipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  const fill = () => {
    for (const size of [4096, 512, 1]) {
      assert.throws(() => { for (;;) fs.writeSync(own, Buffer.alloc(size)); }, { code: 'EAGAIN' });
    }
  };
  return { own, fill, end: fs.openSync(pipe, 'r+') };
}

// The same, filled but for `room` bytes.
function fullPipe(p, room = 0) {
  const { own, fill, end } = unreadPipe(p);
  fill();
  if (room) assert.equal(fs.readSync(own, Buffer.alloc(room)), room);
  return end;
}

export const connectorChecks = [
  // --- replies in files ---
  check('a reply in a file arrives although the server died and another started', {
    defects: [
      ['two servers can choose one name', [[LINK, '`reply-${crypto.randomUUID()}`', "'reply-1'"]], /strictly equal|waited for/],
      ['a start removes every reply file', [[START, '$name =~ /^reply-/ && -M "$dir/$name" > 1', '$name =~ /^reply-/']], /strictly equal/],
      ['the limit counts characters, not bytes', [[LINK, 'if (stopping || line.length <= INLINE_BYTES)', "if (line.toString('utf8').length <= INLINE_BYTES)"]], /waited for the reply file/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const wait = s.call('wait', { gate: 'never' });
    const { id, other } = await replyInFile(p, s, { size: 40_000, of: '资' });
    await p.kill();
    // The next server writes a file as well.
    assert.equal((await other.result(other.call('big', { size: 100_000 }))).length, 100_000);
    s.child.kill('SIGCONT');
    assert.equal(await s.result(id), '资'.repeat(40_000));
    assert.match(await s.result(wait), STOPPED);
  }),

  check('a reply whose file is gone is said to be lost, and other calls go on', {
    defects: [['the connector says nothing', [[CONNECTOR, 'else { undef $file; $missing = 1 }', 'else { undef $file }']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    const wait = s.call('wait', { gate: 'a' });
    const { id, file } = await replyInFile(p, s);
    fs.rmSync(file);
    s.child.kill('SIGCONT');
    assert.match(await s.result(id), /reply to this call was lost/);
    p.open('a');
    assert.equal(await s.result(wait), 'waited for a');
  }),

  check('a reply that breaks off ends the connector', {
    defects: [['the connector takes a read error for the end of the file',
      [[CONNECTOR, 'quit("a reply could not be read to its end: $!") if !defined $n && !later();\n    next if !defined $n;    # the rest of this reply comes before anything else\n', '']], /waited for the connector to end/]]
  }, async (p) => {
    const s = await p.connect();
    const { file } = await replyInFile(p, s);
    fs.rmSync(file);
    fs.mkdirSync(file);    // opens, and cannot be read
    s.child.kill('SIGCONT');
    await until('the connector to end', () => s.code !== undefined);
    assert.notEqual(s.code, 0);
    assert.match(s.stderr, /could not be read to its end/);
  }),

  check('a reply file that can never be opened is given up on', {
    skip: process.getuid?.() === 0 ? 'every file opens for this user' : false,
    patches: [[LINK, 'mode: 0o600', 'mode: 0o000']],
    defects: [['the connector tries for ever', [[CONNECTOR, 'for (1 .. 100) {', 'while (1) {']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    assert.match(await s.result(s.call('big', { size: 100_000 })), /reply to this call was lost/);
    await s.status();
  }),

  check('a reply whose reading fails once goes on by itself, whole', {
    patches: [[CONNECTOR, 'sysread $file, $out, 65536;', '(++$main::reads == 2 ? do { $! = 12; undef } : sysread($file, $out, 65536));']],
    defects: [['it waits until someone else speaks',
      [[CONNECTOR, 'next if !defined $n;    # the rest', '# the rest'], [CONNECTOR, 'undef $file if !$n;', 'undef $file if defined $n && !$n;']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect();
    assert.equal((await s.result(s.call('big', { size: 300_000 }))).length, 300_000);
    assert.deepEqual(s.broken, []);
  }),

  check('a reply file that cannot be opened just then is not lost', {
    patches: [[CONNECTOR, "open $file, '<', $_[0];", "$main::opens++ ? open($file, '<', $_[0]) : do { $! = 23; 0 };"]],
    defects: [['any failure to open means that the file is gone', [[CONNECTOR, 'return 0 if failure() == 2;', 'return 0;']], /strictly equal/]]
  }, async (p) => {
    const s = await p.connect();
    assert.equal((await s.result(s.call('big', { size: 100_000 }))).length, 100_000);
  }),

  check('a client that leaves leaves no reply file', {
    defects: [['the server does not remove them', [[LINK, '    if (!stopping) for (const file of unfetched) fs.rm(file, () => {});\n', '']], /waited for the file to go/]]
  }, async (p) => {
    const s = await p.connect();
    await replyInFile(p, s);
    s.child.kill('SIGKILL');
    await until('the file to go', () => !p.replyFiles.length);
  }),

  check('the connector is within 1.5 MB of its first size after a reply of 10 MB', {
    defects: [['large replies go in frames',
      [[LINK, '    if (stopping || line.length <= INLINE_BYTES) return { out: line };\n', '    if (line) return { out: line };\n']], /waited for the connector to shrink/]]
  }, async (p) => {
    const s = await p.connect();
    await s.status();
    const before = footprint(s.child.pid);
    for (const size of [2_000_000, 10_000_000, 300_000]) await s.reply(s.call('big', { size }));
    await until('the connector to shrink', () => footprint(s.child.pid) - before < 1_500);
  }),

  // --- frames ---
  check('a frame name the connector does not know is skipped, also in a line of 400 bytes', {
    patches: [[LINK, '    const body = [];\n', "    const body = [Buffer.from('abc\\nd')];\n    head.push('Later_2=5', ...Array.from({ length: 40 }, (_, i) => `more-${i}=0`));\n"]],
    defects: [['the connector does not skip',
      [[CONNECTOR, "$_->[0] eq 'take' or", '$_->[0] =~ /^(take|Later_2)$/ or'], [CONNECTOR, "my $bytes = substr $in, 0, $n, '';", "next if $name eq 'Later_2'; my $bytes = substr $in, 0, $n, '';"]], /cannot read|waited/]]
  }, async (p) => {
    const s = await p.connect();
    await s.status();
    assert.deepEqual(s.broken, []);
  }),

  check('a server that takes more than it was sent ends the connector, which says so', {
    patches: [[LINK, '[`take=${take}`]', '[`take=${take + 1}`]']],
    defects: [['the connector believes it', [[CONNECTOR, "quit('the server took more than it was sent') if $n > $sent;", '']], /did not match/]]
  }, async (p) => {
    const s = p.session();
    s.ask('ping');
    await until('the connector to end', () => s.code !== undefined);
    await s.closed;
    assert.match(s.stderr, /took more than it was sent/);
  }),

  check('a line the connector cannot read ends it, and it says so', {
    patches: [[LINK, "    const frame = Buffer.concat([Buffer.from(`${head", "    const frame = Buffer.concat([Buffer.from(`What?\\n${head"]],
    defects: [['the connector goes on', [[CONNECTOR, "or quit('the server sent something this helper cannot read');", 'or return 1;']], /waited for the connector to end/]]
  }, async (p) => {
    const s = p.session();
    s.ask('initialize');
    await until('the connector to end', () => s.code !== undefined);
    assert.notEqual(s.code, 0);
    assert.match(s.stderr, /cannot read/);
    assert.deepEqual(s.got, []);
  }),

  // macOS 26 writes a long string to a Unix socket in pieces of 64 KB and, when a
  // later piece finds no buffer space, reports only that error. That shortage
  // cannot be caused here, so this copy's first long write meets it.
  check('a long hello is sent once although buffer space runs out in the middle', {
    patches: [
      [CONNECTOR, 'length $head ? syswrite $conn, $head, 65536 :', 'length $head ? short_of_space($head, 65536) :'],
      [CONNECTOR, '# Whether a failed read or write will do later.', `sub short_of_space {
  my ($bytes, $size) = @_;
  $size //= length $bytes;
  return syswrite $conn, $bytes, $size if length $bytes < 100_000 || $main::shortages++;
  syswrite $conn, $bytes, 65536 if $size > 65536;
  $! = $^O eq 'linux' ? 105 : 55;
  return undef;
}
# Whether a failed read or write will do later.`]
    ],
    defects: [['it is written whole', [[CONNECTOR, 'short_of_space($head, 65536)', 'short_of_space($head)']], /took more than it was sent|waited for the reply/]]
  }, async (p) => {
    const env = Object.fromEntries(['A', 'B', 'C'].map((name) => [`AGENTIFY_${name}`, name.repeat(100_000)]));
    const s = await p.connect({ env });
    await s.status();
    assert.deepEqual(p.events('opened').map((row) => row.env.sort()), [['AGENTIFY_A', 'AGENTIFY_B', 'AGENTIFY_C', 'AGENTIFY_DESKTOP_STATE_DIR', 'AGENTIFY_MCP_DIR']]);
  }),

  // --- what it needs from the system ---
  check('a failed fork, socket or socket pair is tried again without a word from the client', {
    patches: [
      [CONNECTOR, 'my $pid = fork;', 'my $pid = $main::forks++ ? fork : undef;'],
      [CONNECTOR, 'socketpair($conn, my $far, 1, 1, 0) or', 'my $far; ($main::pairs++ && socketpair($conn, $far, 1, 1, 0)) or'],
      [CONNECTOR, 'socket($conn, 1, 1, 0) or', '($main::sockets++ && socket($conn, 1, 1, 0)) or']
    ],
    defects: [
      ['one failed socket pair ends the connector', [[CONNECTOR, 'or do { undef $conn; return };    # as useless', "or quit('socketpair');    # as useless"]], /ended with/],
      ['the connector waits for its client after a failed fork', [[CONNECTOR, '{ reach(); next if !$conn }', '{ reach() }']], /waited for the reply/]
    ]
  }, async (p) => {
    await (await p.connect()).status();
  }),

  check('a start script that hangs is given up on', {
    patches: [LIMIT_ON_REQUEST],
    defects: [
      ['the connector waits for it for ever', [[CONNECTOR, LIMIT, 'if (0)']], /waited for the reply/],
      ['the script is left running', [[CONNECTOR, 'kill 9, $script unless waitpid $script, 1;', '']], /waited for the script to end/]
    ]
  }, async (p) => {
    const ran = path.join(p.top, 'ran');
    const repair = p.replace(START, `#!/bin/sh\necho $$ > ${ran}\nwhile [ -e "$0" ]; do sleep 1; done\n`);
    const s = p.session();
    const id = s.ask('ping');
    const script = Number(await until('the script to run', () => fs.existsSync(ran) && fs.readFileSync(ran, 'utf8')));
    repair();
    endLimit(p);
    assert.ok((await s.reply(id)).result);
    await until('the script to end', () => !alive(script));
  }),

  check('the limit of a start script does not count for a server', {
    patches: [LIMIT_ON_REQUEST],
    defects: [['the connector still counts after the script has answered', [[CONNECTOR, '  undef $script;\n', ''], [CONNECTOR, LIMIT, 'if (!length $out && time > $until)'], [CONNECTOR, '$script ? 1 : undef', '1']], /the connector ended with/]]
  }, async (p) => {
    const s = await p.connect();
    const id = s.call('wait', { gate: 'a' });
    await until('the call', () => p.calls('wait') === 1);
    endLimit(p);
    await sleep(2_500);    // a connector that counts looks once a second
    p.open('a');
    assert.equal(await s.result(id), 'waited for a');
  }),

  check('restarts between calls never add up to a server that ends too soon', {
    defects: [['a take does not start the count again', [[CONNECTOR, '$closed = $refused = $useless = 0 if $n;', '$refused = $useless = 0 if $n;']], /closed the connection 3 times/]]
  }, async (p) => {
    const s = await p.connect();
    for (let i = 0; i < 4; i += 1) {
      await p.kill();
      assert.match(await s.result(s.call('agentify_status')), /^\{/);
    }
  }),

  check('a link to the connector finds the start script beside the real file', {
    defects: [['it looks beside the link', [[CONNECTOR, 'while (defined(my $to = readlink $self))', 'while (0 && defined(my $to = readlink $self))']], /ended with/]]
  }, async (p) => {
    const [near, far] = ['near', 'far'].map((name) => path.join(p.top, name));
    fs.symlinkSync(path.join('co', CONNECTOR), near);
    fs.symlinkSync(near, far);
    await p.connect({ command: far });
    assert.equal(p.boots, 1);
  }),

  // A process ID that is no longer the script's can belong to another program.
  check('a start script that has ended is not signalled while something else holds its socket', {
    patches: [LIMIT_ON_REQUEST, [CONNECTOR, 'kill 9, $script', "syswrite(STDERR, 'signalled'), kill 9, $script"]],
    defects: [['the connector does not ask whether it has ended', [[CONNECTOR, ' unless waitpid $script, 1;', ';']], /signalled/]]
  }, async (p) => {
    const ran = path.join(p.top, 'ran');
    // The program it leaves behind keeps its stdout, the connector's socket.
    const repair = p.replace(START, `#!/bin/sh\nwhile [ -e "$0" ]; do sleep 1; done &\necho $$ > ${ran}\n`);
    const s = p.session();
    const id = s.ask('ping');
    const script = Number(await until('the script to run', () => fs.existsSync(ran) && fs.readFileSync(ran, 'utf8')));
    await until('the script to end', () => !alive(script));
    repair();
    endLimit(p);
    assert.ok((await s.reply(id)).result);
    assert.doesNotMatch(s.stderr, /signalled/);
  }),

  check('a start script that answered while the connector was paused is not signalled', {
    patches: [LIMIT_ON_REQUEST, [CONNECTOR, 'kill 9, $script', "syswrite(STDERR, 'signalled'), kill 9, $script"]],
    defects: [['the connector looks only at the clock', [[CONNECTOR, 'if (!select $v, undef, undef, 0)', 'if (1)'], [CONNECTOR, ' unless waitpid $script, 1;', ';']], /signalled/]]
  }, async (p) => {
    const s = p.session();
    const id = s.ask('ping');
    const script = Number(await until('the start script', () => p.folder && p.text('starting')));
    await pause(s.child.pid);
    await until('the script to end', () => /^\d+$/.test(p.text('lock')) && !alive(script));
    endLimit(p);
    s.child.kill('SIGCONT');
    assert.ok((await s.reply(id)).result);
    assert.doesNotMatch(s.stderr, /signalled/);
  }),

  check('without its start script the connector ends, and says so', {
    defects: [['the connector tries for ever',
      [[CONNECTOR, 'if $useless >= 8;', 'if 0;'], [CONNECTOR, '$useless < 5 ? 0.05 * 2**$useless : 1 if $useless;', '0.05 if $useless;']], /waited for the connector to end/]]
  }, async (p) => {
    const s = await p.connect();
    fs.rmSync(p.path(START));
    await p.kill();
    s.call('agentify_status');
    await until('the connector to end', () => s.code !== undefined);
    assert.notEqual(s.code, 0);
    assert.match(s.stderr, /agentify-mcp-start did not do its work/);
  }),

  // --- the client's surroundings ---
  check('the client\'s Perl settings change nothing, also with non-ASCII text', {
    defects: [
      ['the connector leaves its sockets as text streams',
        [[CONNECTOR, 'binmode $conn;    # PERL_UNICODE', '# PERL_UNICODE'], [CONNECTOR, '  binmode $conn;\n  my $pid', '  my $pid']], /the connector ended with/],
      ['the start script keeps the settings', [[START, DROPS_SETTINGS, '#!/usr/bin/perl\n']], /the connector ended with|waited/],
      ['the connector\'s last message goes to a text stream', [[CONNECTOR, '*STDIN, *STDOUT, *STDERR;', '*STDIN, *STDOUT;']], /did not match/]
    ]
  }, async (p) => {
    const lib = path.join(p.top, 'lib');
    fs.mkdirSync(lib);
    fs.writeFileSync(path.join(lib, 'Cwd.pm'), 'die "built for another Perl\\n";');
    for (const env of [{ PERL_UNICODE: 'SDA' }, { PERL5OPT: '-CSDA' }, { PERL5LIB: lib }]) {
      const s = await p.connect({ env });
      assert.equal(await s.result(s.call('length', { text: '资料'.repeat(50) })), '100', JSON.stringify(env));
      await p.kill();
      await s.status();
    }
    const s = await p.connect({ env: { PERL_UNICODE: 'SDA' } });
    await p.kill();
    fs.rmSync(p.path(START));
    s.call('agentify_status');
    await until('the connector to end', () => s.code !== undefined);
    assert.match(s.stderr, /did not do its work/);
  }),

  check('a client that never reads its stderr gets the reason, and an end', {
    defects: [
      ['the start script prints the reason first', [[START, '  stand_in($why);\n', '  print STDERR "$why\\n";\n  stand_in($why);\n']], /waited for the reply/],
      ['the connector prints before it ends', [[CONNECTOR, MESSAGE, ';'], [CONNECTOR, ALARM, '']], /waited for the connector to end/],
      ['the connector has warnings on', [[CONNECTOR, '#!/usr/bin/perl\n', '#!/usr/bin/perl -w\n'], [CONNECTOR, SILENT, '']], /waited for the connector to end/]
    ]
  }, async (p) => {
    const s = p.session({ stdio: ['pipe', 'pipe', fullPipe(p)], env: NO_NODE });
    assert.match(await s.result(s.call('length')), /no Node\.js/);
    fs.rmSync(p.path(START));
    // The first start script leaves only when its client has been quiet.
    await until('the connector to end', async () => {
      await sleep(1_500);
      s.call('length');
      return s.code !== undefined;
    });
    assert.notEqual(s.code, 0);
  }),

  check('warnings that the client\'s PERL5OPT asks for do not hold the connector up when nobody reads stderr', {
    defects: [['the connector prints them', [[CONNECTOR, SILENT, '']], /waited for the connector to end/]]
  }, async (p) => {
    fs.rmSync(p.path(START));
    await Promise.all(['-w', '-W', '-Mwarnings'].map(async (option) => {
      const s = p.session({ stdio: ['pipe', 'pipe', fullPipe(p)], env: { PERL5OPT: option } });
      s.ask('ping');
      await until('the connector to end', () => s.code !== undefined);
      assert.equal(s.code, 1, option);
    }));
  }),

  check('the connector\'s last message is at most 512 bytes, which most pipes that select calls writable have room for', {
    defects: [['it is written whole', [[CONNECTOR, '"agentify-mcp: $_[0]\\n", 512 if', '"agentify-mcp: $_[0]\\n" if']], /strictly equal|waited for the connector to end/]]
  }, async (p) => {
    fs.rmSync(p.path(START));
    // The message names the start script by its path, which is long here.
    const deep = path.join(p.top, ...Array.from({ length: 3 }, () => 'd'.repeat(200)));
    fs.mkdirSync(deep, { recursive: true });
    fs.symlinkSync(p.root, path.join(deep, 'co'));
    const command = path.join(deep, 'co', CONNECTOR);
    const s = p.session({ command });
    s.ask('ping');
    await until('the connector to end', () => s.code !== undefined);
    await s.closed;
    assert.equal(s.stderr.length, 512);
    assert.match(s.stderr, /^agentify-mcp: /);
    // As of macOS 26, select calls a pipe with 520 bytes left writable, and a
    // longer write then waits. Linux 7 wants a whole free page.
    const t = p.session({ command, stdio: ['pipe', 'pipe', fullPipe(p, 520)] });
    t.ask('ping');
    await until('the connector to end', () => t.code !== undefined);
    assert.equal(t.code, 1);    // the write did not wait
  }),

  // --- a pipe that select calls writable and that has no room ---
  check('a client that cannot be written to although select says so is tried again at most once in a millisecond', {
    patches: [refusedWhile('!-e "$self-start.room" && ++$main::refused'), [CONNECTOR, "if ($n) { substr $out, 0, $n, '' }", "if ($n) { substr $out, 0, $n, ''; syswrite STDERR, \"$main::refused\\n\" }"]],
    defects: [['it is tried again at once', [[CONNECTOR, 'else { select undef, undef, undef, 0.001 }', '']], /tries in/]]
  }, async (p) => {
    const s = p.session();
    const began = performance.now();
    const id = s.ask('ping');
    await until('the server', () => p.boots === 1);
    await sleep(2_000);
    fs.writeFileSync(p.path(`${START}.room`), '');
    assert.ok((await s.reply(id)).result);
    const tries = Number(await until('the count', () => /^(\d+)\n/.exec(s.stderr)?.[1]));
    const ms = Math.round(performance.now() - began);
    assert.ok(tries > 0 && tries <= ms, `${tries} tries in ${ms} ms`);
  }),

  // The defect costs 3 KB each time, and only where the client's locale is not C.
  check('20,000 refused writes cost the connector no memory', {
    skip: process.platform === 'darwin' ? false : 'only macOS\'s Perl 5.34 is known to lose memory here',
    patches: [refusedWhile('$main::refused++ < 20_000'), [CONNECTOR, 'undef, 0.001 }', 'undef, 0 }']],
    defects: [['each look at the error number changes the locale', [[CONNECTOR, 'BEGIN { $^H |= 4 } ', '']], /KB after/]]
  }, async (p) => {
    for (const env of [{ LC_ALL: undefined, LANG: 'en_US.UTF-8' }, { LC_ALL: 'de_DE.UTF-8' }]) {
      const s = await p.connect({ env });
      const size = footprint(s.child.pid);
      assert.ok(size < 10_000, `${size} KB after 20,000 refused writes`);
    }
  }),

  check('the connector ends although the pipe for its last message has no room and select says so', {
    patches: [STDERR_LOOKS_WRITABLE],
    defects: [
      ['nothing ends a write that waits', [[CONNECTOR, ALARM, '']], /waited for the connector to end/],
      ['the client\'s way with SIGALRM counts', [[CONNECTOR, "$SIG{ALRM} = 'DEFAULT'; ", '']], /waited for the connector to end/]
    ]
  }, async (p) => {
    fs.rmSync(p.path(START));
    const ignoring = { command: '/bin/sh', args: ['-c', 'trap "" ALRM; exec "$0"', p.path(CONNECTOR)] };
    await Promise.all([{}, ignoring].map(async (command) => {
      const s = p.session({ ...command, stdio: ['pipe', 'pipe', fullPipe(p)] });
      s.ask('ping');
      await until('the connector to end', () => s.code !== undefined);
      assert.equal(s.code, 'SIGALRM');
    }));
  }),

  check('a complaint of the start script does not hold it up although select calls a full pipe writable', {
    patches: [[START, 'setpgrp(0, 0);\n', "setpgrp(0, 0);\nwarn 'planted';\n"], [START, COMPLAINT, COMPLAINT.replace('> 0', '>= 0')]],
    defects: [['nothing ends a write that waits', [[START, 'within(1, sub { syswrite STDERR, "agentify-mcp: $text\\n", 512 });', 'syswrite STDERR, "agentify-mcp: $text\\n", 512;']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect({ stdio: ['pipe', 'pipe', fullPipe(p)] });
    await s.status();
  }),

  // Perl prints one of its own before the script's first line, because the
  // connector ignores SIGCHLD.
  check('warnings that the client\'s PERL5OPT asks for do not hold the start script up when nobody reads stderr', {
    defects: [['Perl prints them', [[START, DROPS_SETTINGS, '#!/usr/bin/perl\n']], /waited for the reply/]]
  }, async (p) => {
    await Promise.all(['-w', '-W', '-Mwarnings'].map(async (option) => {
      const s = await p.connect({ stdio: ['pipe', 'pipe', fullPipe(p)], env: { PERL5OPT: option } });
      await s.status();
    }));
  }),

  check('a locale that the system lacks does not hold the start script up when nobody reads stderr', {
    defects: [['Perl complains of it', [[START, ' PERL_BADLANG=0 /usr/bin/perl', ' /usr/bin/perl']], /waited for the reply/]]
  }, async (p) => {
    const { fill, end } = unreadPipe(p);
    // The connector's own Perl complains as well, once, before the pipe is full.
    const s = await p.connect({ stdio: ['pipe', 'pipe', end], env: { LC_ALL: 'xx_XX.UTF-8' } });
    fill();
    await p.kill();
    await s.status();
  }),

  check('a warning in the start script does not hold it up when nobody reads stderr', {
    patches: [[START, 'setpgrp(0, 0);\n', "setpgrp(0, 0);\nwarn 'planted';\n"]],
    defects: [['it goes to stderr like any other', [[START, "$SIG{__WARN__} = sub { complain($_[0]) };", '']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect({ stdio: ['pipe', 'pipe', fullPipe(p)] });
    await s.status();
  })
];

