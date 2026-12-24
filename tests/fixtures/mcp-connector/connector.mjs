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

// A pipe that nobody reads, filled to the last byte.
function fullPipe(p) {
  const pipe = path.join(p.top, 'full');
  execFileSync('mkfifo', [pipe]);
  const fill = fs.openSync(pipe, fs.constants.O_RDWR | fs.constants.O_NONBLOCK);
  assert.throws(() => { for (;;) fs.writeSync(fill, 'x'); }, { code: 'EAGAIN' });
  return fs.openSync(pipe, 'r+');
}

export const connectorChecks = [
  // --- replies in files ---
  check('a reply in a file arrives although the server died and another started', {
    defects: [
      ['a start removes every reply file', [[START, '$name =~ /^reply-/ && -M "$dir/$name" > 1', '$name =~ /^reply-/']], /strictly equal/],
      ['the limit counts characters, not bytes', [[LINK, "    if (line.length <= INLINE_BYTES)", "    if (line.toString('utf8').length <= INLINE_BYTES)"]], /waited for the reply file/]
    ]
  }, async (p) => {
    const s = await p.connect();
    const wait = s.call('wait', { gate: 'never' });
    const { id, other } = await replyInFile(p, s, { size: 40_000, of: '资' });
    await p.kill();
    await other.status();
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
    defects: [['any failure to open means that the file is gone', [[CONNECTOR, 'return 0 if $! + 0 == 2;', 'return 0;']], /strictly equal/]]
  }, async (p) => {
    const s = await p.connect();
    assert.equal((await s.result(s.call('big', { size: 100_000 }))).length, 100_000);
  }),

  check('a client that leaves leaves no reply file', {
    defects: [['the server does not remove them', [[LINK, '    if (!stopping) for (const file of unfetched) fs.rmSync(file, { force: true });\n', '']], /waited for the file to go/]]
  }, async (p) => {
    const s = await p.connect();
    await replyInFile(p, s);
    s.child.kill('SIGKILL');
    await until('the file to go', () => !p.replyFiles.length);
  }),

  check('the connector is within 1.5 MB of its first size after a reply of 10 MB', {
    defects: [['large replies go in frames',
      [[LINK, '    if (line.length <= INLINE_BYTES) return { out: line };\n', '    if (line) return { out: line };\n']], /waited for the connector to shrink/]]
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
    patches: [[CONNECTOR, '= ($pid, time + 60);', '= ($pid, time + 5);'], [CONNECTOR, '  $until = time + 60;\n', '  $until = time + 5;\n']],
    defects: [['the connector waits for it for ever', [[CONNECTOR, 'if ($script && !length $out && time > $until)', 'if (0)']], /waited for the reply/]]
  }, async (p) => {
    const repair = p.replace(START, `#!/bin/sh\ntouch ${p.top}/ran\nwhile [ -e "$0" ]; do sleep 1; done\n`);
    const s = p.session();
    const id = s.ask('ping');
    await until('the script to run', () => fs.existsSync(`${p.top}/ran`));
    repair();
    assert.ok((await s.reply(id)).result);
  }),

  check('a start script that answered while the connector was paused is not signalled', {
    patches: [[CONNECTOR, '= ($pid, time + 60);', '= ($pid, time + 10);'], [CONNECTOR, 'kill 9, $script;', "kill(9, $script); syswrite STDERR, 'signalled';"]],
    defects: [['the connector looks only at the clock', [[CONNECTOR, 'if (!select $v, undef, undef, 0)', 'if (1)']], /signalled/]]
  }, async (p) => {
    const s = p.session();
    const id = s.ask('ping');
    const script = Number(await until('the start script', () => p.folder && p.text('starting')));
    await pause(s.child.pid);
    await until('the script to end', () => /^\d+$/.test(p.text('lock')) && !alive(script));
    await sleep(11_000);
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
      ['the start script keeps the settings', [[START, '  if (@set) {\n', '  if (0) {\n']], /the connector ended with|waited/],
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
      ['the connector prints before it ends', [[CONNECTOR, 'if select(undef, $w, undef, 0) > 0;', ';']], /waited for the connector to end/],
      ['the connector has warnings on', [[CONNECTOR, '#!/usr/bin/perl\n', '#!/usr/bin/perl -w\n']], /waited for the connector to end/]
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

  check('a warning in the start script does not hold it up when nobody reads stderr', {
    patches: [[START, 'setpgrp(0, 0);\n', "setpgrp(0, 0);\nwarn 'planted';\n"]],
    defects: [['it goes to stderr like any other', [[START, "$SIG{__WARN__} = sub { complain($_[0]) };\n", '']], /waited for the reply/]]
  }, async (p) => {
    const s = await p.connect({ stdio: ['pipe', 'pipe', fullPipe(p)] });
    await s.status();
  })
];

