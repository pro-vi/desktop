import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import reader from '../ui/history-reader.cjs';

import { offlineCli } from '../scripts/e2e-history-export.mjs';
import { attachment, hash, historyFixture, importZip, record, registerFile, saveRun } from './fixtures/history.mjs';
import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { chatGptProjectIdFromUrl, locationFromConversationUrl } from '../providers/chatgpt/location.mjs';
import { discoverHistory, exportHistory, listProjects, readerPage } from '../history-export.mjs';

const { address, links, readJson, readFile, combine } = reader;

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'local-reader-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  return historyFixture(dir);
}

async function discover(f, ...args) {
  return offlineCli(f.stateDir, { args: ['discover-history', ...args] });
}

async function readPage(result) {
  const { readerPath } = result;
  const html = await fs.readFile(readerPath, 'utf8');
  assert.equal(path.basename(readerPath), hash(html) + '.html');
  assert.equal((await fs.stat(readerPath)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(readerPath))).mode & 0o777, 0o700);
  assert.doesNotMatch(html, /<script[^>]* src=|sentinel|private last turn|never export preview|replay must stay out|older branch|alternate reply/);
  const data = JSON.parse(html.match(/<script id="local" type="application\/json">(.+?)<\/script>/)[1]);
  assert.equal(data.chats.length, result.knownChats);
  assert.equal(data.chats.filter(chat => chat.snapshot).length, result.withSnapshot);
  return data;
}

test('offline discovery lists every eligible local identity without copying prompts or opening a provider', async t => {
  const f = await fixture(t);
  const live = await f.register('both');
  await f.capture(live);
  const broken = await f.capture(await f.register('broken'));
  await fs.unlink(broken.file);
  await f.register('other-profile', 'work');
  const disabled = await f.register('disabled');
  await f.store.setEnabled(disabled.id, false);
  const old = await f.register('dropped');
  await f.store.forget(old.id);
  await importZip(f, [record('both'), record('imported'), record('dropped'), record('disabled'), { title: 'no id' }]);
  await saveRun(f, 'successful', { thread: 'run-only' });
  await saveRun(f, 'archived', { thread: 'archived-chat', archived: true });
  await saveRun(f, 'other-run', { thread: 'different', scope: 'work' });
  await saveRun(f, 'removed', { thread: 'dropped' });
  await saveRun(f, 'mismatch', { thread: 'wrong', receiptId: 'another' });
  const { result, stdout } = await discover(f);
  assert.equal(result.accountCoverage, 'unknown');
  assert.doesNotMatch(stdout, /\bboth\b|run-only|wrong|other-profile/);
  assert.equal(result.withSnapshot, 2);
  assert.equal(result.knownChats, 4);
  assert.equal(result.unreadable, 1);
  assert.equal(result.unassigned, 1);
  const local = await readPage(result);
  assert.deepEqual(local.chats.map(chat => chat.id).sort(), ['both', 'broken', 'imported', 'run-only']);
  assert.equal(local.chats.find(chat => chat.id === 'broken').snapshot, false);
  assert.equal(local.chats.find(chat => chat.id === 'run-only').scopeInferred, true);
  const work = await readPage((await discover(f, '--profile-scope-id', 'work')).result);
  assert.deepEqual(work.chats.map(chat => chat.id).sort(), ['different', 'other-profile']);
  assert.equal(work.profileScopeId, 'work');
  assert.deepEqual((await discover(f)).result, result);
});

test('a tracked Project survives in the reader and labels cannot add markup to the file', async t => {
  const f = await fixture(t);
  const location = locationFromConversationUrl('https://chatgpt.com/g/g-p-sample/c/demo?discard=yes');
  const label = '</script><iframe src="https://example.invalid/"></iframe>';
  await f.store.register({
    identity: identityFromOwnedLocation('profile-main', location), label, key: 'example', tags: [],
    target: { kind: 'owned-conversation', location }
  });
  const { result, code } = await discover(f);
  assert.equal(code, 0);
  const local = await readPage(result);
  assert.equal(local.chats[0].title, label);
  assert.deepEqual(local.chats[0].projectIds, ['g-p-sample']);
  assert.doesNotMatch(await fs.readFile(result.readerPath, 'utf8'), /<iframe|discard=yes/);
});

test('Project commands list compact counts and write only the requested chats to a private list', async t => {
  const f = await fixture(t);
  const project = 'g-p-' + 'a'.repeat(32);
  const source = await f.register('private-chat');
  const file = attachment(source, 0, 3);
  for (const answer of ['original', 'updated']) {
    await f.capture(source, ['prompt', answer], (input, turns) => {
      input.conversationUrl = 'https://chatgpt.com/g/' + project + '-renamed/c/private-chat';
      turns[0].attachments = [file];
    });
  }
  await f.capture(await f.register('standalone'));
  for (const [id, scope] of [['second', 'profile-main'], ['not-here', 'work']]) {
    await f.capture(await f.register(id, scope), ['other'], input => {
      input.conversationUrl = 'https://chatgpt.com/g/g-p-other/c/' + id;
    });
  }
  const run = (...args) => offlineCli(f.stateDir, { args });
  const overview = await run('list-projects');
  assert.equal(overview.code, 0);
  assert.doesNotMatch(overview.stdout, /private-chat|standalone|not-here|readerPath/);
  assert.equal(overview.result.unassignedChats, 1);
  assert.deepEqual(overview.result.projects.map(p => [p.id, p.knownChats, p.withSnapshot, p.fileReferences]).sort(),
    [[project, 1, 1, 1], ['g-p-other', 1, 1, 0]]);
  const { result, stdout, code } = await run('read-project', 'https://chatgpt.com/g/' + project + '-old/project');
  assert.equal(code, 0);
  assert.doesNotMatch(stdout, /private-chat|standalone|not-here|name/);
  assert.equal(result.accountCoverage, 'unknown');
  assert.equal(result.attachmentCoverage, 'unknown');
  assert.equal(result.knownChats, 1);
  assert.equal(result.fileReferences, 1);
  assert.deepEqual((await run('read-project', project)).result, result);
  const json = await fs.readFile(result.projectPath, 'utf8');
  assert.equal(path.basename(result.projectPath), hash(json) + '.json');
  assert.equal((await fs.stat(result.projectPath)).mode & 0o777, 0o600);
  assert.equal((await fs.stat(path.dirname(result.projectPath))).mode & 0o777, 0o700);
  assert.doesNotMatch(json, /standalone|not-here|g-p-other|updated|prompt|providerAssetId|artifacts\/|renamed/);
  const list = JSON.parse(json);
  assert.deepEqual(list.chats.map(c => c.id), ['private-chat']);
  assert.equal(list.chats[0].files.length, 1);
  assert.equal(list.chats[0].files[0].name, file.name);
  assert.equal(list.chats[0].files[0].fileKey, file.fileKey);
  assert.equal(list.chats[0].local, 'snapshot');
  assert.equal(combine(null, [readJson(json)]).chats[0].local, null);
  const work = await run('read-project', 'g-p-other', '--profile-scope-id', 'work');
  assert.deepEqual(JSON.parse(await fs.readFile(work.result.projectPath, 'utf8')).chats.map(c => c.id), ['not-here']);
  const absent = await run('read-project', project, '--profile-scope-id', 'work');
  assert.equal(absent.code, 4);
  assert.equal(absent.result.status, 'empty');
  assert.equal(absent.result.projectPath, undefined);
});

test('an invalid Project selector cannot fall through to the app or reveal another profile', async t => {
  const f = await fixture(t);
  for (const args of [
    ['read-project'], ['read-project', 'g-p-'], ['read-project', 'https://other.invalid/g/g-p-demo/project'],
    ['read-project', '/g/g-p-demo/c/abc'], ['read-project', 'g-p-demo', '--profile-scope-id', 'bad/scope'],
    ['list-projects', 'g-p-demo'], ['read-project', 'g-p-demo/project?bad'],
    ['read-project', 'g-p-demo/c/wrong?bad'], ['read-project', 'g-p-demo/project#bad']
  ]) {
    const { result, code } = await offlineCli(f.stateDir, { args });
    assert.equal(code, 2);
    assert.equal(result.reason, 'invalid_input');
  }
  assert.deepEqual(await fs.readdir(f.stateDir), []);
});

test('one Project scan publishes exactly the individual private lists and rechecks once', async t => {
  const f = await fixture(t);
  for (const id of ['alpha', 'bravo', 'other']) {
    const source = await f.register(id, id === 'other' ? 'work' : 'profile-main');
    await f.capture(source, ['private request'], input => {
      input.conversationUrl = 'https://chatgpt.com/g/g-p-' + id + '/c/' + id;
    });
  }
  const run = (...args) => offlineCli(f.stateDir, { args });
  const summary = await run('list-projects');
  assert.equal(summary.code, 0);
  assert.equal(summary.result.projects.length, 2);
  await assert.rejects(fs.stat(path.join(f.stateDir, 'history-readers')), { code: 'ENOENT' });
  const overview = await run('list-projects', '--save');
  assert.equal(overview.code, 0);
  assert.doesNotMatch(overview.stdout, /private request|private title|g-p-other/);
  assert.equal(overview.result.projects.length, 2);
  for (const { id, projectPath } of overview.result.projects) {
    const single = await run('read-project', id);
    assert.equal(projectPath, single.result.projectPath);
    const page = JSON.parse(await fs.readFile(projectPath, 'utf8'));
    assert.equal(page.chats.length, 1);
    assert.equal(page.projects[0].id, id);
  }
  const other = await run('list-projects', '--save', '--profile-scope-id', 'work');
  assert.deepEqual(other.result.projects.map(p => p.id), ['g-p-other']);
  const output = path.join(f.stateDir, 'history-readers');
  const prior = await fs.readdir(output);
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (name, ...args) => {
    if (name === f.store.statePath) reads++;
    return open(name, ...args);
  });
  const local = await listProjects({ stateDir: f.stateDir, save: true });
  assert.equal(reads, 2);
  assert.deepEqual(local, overview.result);
  assert.deepEqual(await fs.readdir(output), prior);
});

test('a changed source blocks Project publication and an unsafe copy cannot replace a private list', async t => {
  const f = await fixture(t);
  const source = await f.register('first');
  await f.capture(source, ['private'], input => { input.conversationUrl = 'https://chatgpt.com/g/g-p-only/c/first'; });
  const filename = path.join(f.stateDir, 'projects.json');
  await fs.writeFile(filename, '{}');
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (name, ...args) => {
    if (name === filename && ++reads === 2) await fs.writeFile(filename, '{ }');
    return open(name, ...args);
  });
  const publish = () => listProjects({ stateDir: f.stateDir, save: true });
  const failed = await publish();
  assert.equal(failed.reason, 'source_changed');
  assert.deepEqual(await fs.readdir(path.join(f.stateDir, 'history-readers')), []);
  const first = await publish();
  assert.equal(first.status, 'ready');
  const [{ projectPath }] = first.projects;
  await fs.writeFile(projectPath, 'damaged');
  const retry = await publish();
  assert.equal(retry.status, 'failed');
  assert.equal(retry.projects, undefined);
  assert.equal(await fs.readFile(projectPath, 'utf8'), 'damaged');
});

test('unreadable import records leave Project membership unknown even when a transcript is readable', async t => {
  const f = await fixture(t);
  const id = 'g-p-' + '3'.repeat(32);
  const records = [
    { ...record('damaged'), gizmo_id: id },
    { ...record('withheld'), project_id: id, hidden: 'Bearer ' + 'x'.repeat(20) }
  ];
  const { store } = await importZip(f, records);
  const state = JSON.parse(await fs.readFile(store.statePath));
  await fs.writeFile(f.blobs.pathFor(state.records[0].rawRecord), 'damaged');
  const data = await readPage((await discover(f)).result);
  assert.deepEqual(data.chats.map(c => [c.projectIds, c.snapshot]), [[[], true], [[], true]]);
  assert.equal(data.unreadableProjectRecords, 2);
  for (const args of [['list-projects'], ['read-project', id]]) {
    const { result } = await offlineCli(f.stateDir, { args });
    assert.equal(result.profileGaps.unreadableProjectRecords, 2);
    assert.equal(result.projectPath, undefined);
  }
});

test('overlapping imports share a checked original only for the same chat and reference', async t => {
  const f = await fixture(t);
  const project = 'g-p-' + 'e'.repeat(32);
  const repeated = { ...record('again'), project_id: project };
  await importZip(f, [repeated, record('first')]);
  const { store } = await importZip(f, [repeated, record('second')]);
  const state = JSON.parse(await fs.readFile(store.statePath));
  const copies = state.records.filter(r => r.identity.providerConversationId === 'again');
  assert.equal(copies.length, 2);
  assert.deepEqual(copies[0].rawRecord, copies[1].rawRecord);
  const file = f.blobs.pathFor(copies[0].rawRecord);
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (name, ...args) => {
    if (name === file) reads++;
    return open(name, ...args);
  });
  const scan = () => listProjects({ stateDir: f.stateDir });
  const result = await scan();
  assert.equal(result.knownChats, 3);
  assert.deepEqual(result.projects.map(p => [p.id, p.knownChats]), [[project, 1]]);
  assert.equal(reads, 2);
  state.records.find(r => r.identity.providerConversationId === 'second').rawRecord = copies[0].rawRecord;
  await fs.writeFile(store.statePath, JSON.stringify(state));
  const changed = await scan();
  assert.equal(changed.profileGaps.unreadableProjectRecords, 1);
  assert.equal(changed.projects[0].knownChats, 1);
});

test('bare Project IDs match exactly while a home URL may have a renamed slug', async t => {
  const f = await fixture(t);
  const project = 'g-p-' + 'b'.repeat(32);
  await f.capture(await f.register('thread'), ['question'], input => {
    input.conversationUrl = 'https://chatgpt.com/g/' + project + '-folder/c/thread';
  });
  const read = value => offlineCli(f.stateDir, { args: ['read-project', value] });
  const matching = await read(project);
  const renamed = await read('https://chatgpt.com/g/' + project + '-else/project');
  assert.equal(matching.code, 0);
  assert.deepEqual(renamed.result, matching.result);
  for (const extra of ['a', '-else']) {
    const wrong = await read(project + extra);
    assert.equal(wrong.code, 4);
    assert.equal(wrong.result.projectPath, undefined);
  }
});

test('a Project destination alone stays tentative when a standalone chat has a transcript', async t => {
  const f = await fixture(t);
  const chat = await f.register('independent');
  await f.capture(chat);
  for (const [run, scope] of [['early', 'profile-main'], ['late', undefined]]) {
    await changeRun(f, run, raw => {
      delete raw.completionReceipt;
      raw.status = 'error';
      raw.logicalRequest.profileScopeId = scope;
      raw.conversationUrl = 'https://chatgpt.com/g/g-p-expected/c/independent';
    });
  }
  const local = await readPage((await discover(f)).result);
  const first = combine(local, []);
  assert.equal(first.chats[0].local, 'snapshot');
  assert.deepEqual(first.chats[0].tentativeProjectIds, ['g-p-expected']);
  assert.equal(first.chats[0].chatUrl, 'https://chatgpt.com/c/independent');
  assert.equal(reader.listProjects(first)[0].tentative, 1);
  const restored = combine(null, [readJson(JSON.stringify(first))]);
  assert.deepEqual(restored.chats[0].tentativeProjectIds, ['g-p-expected']);
  const tampered = structuredClone(first);
  tampered.chats[0].tentativeProjectIds = ['g-p-unrelated'];
  assert.throws(() => readJson(JSON.stringify(tampered)), /Invalid chat list/);
  await f.capture(chat, ['new'], input => { input.conversationUrl = 'https://chatgpt.com/g/g-p-expected/c/independent'; });
  const confirmed = await readPage((await discover(f)).result);
  for (const list of [combine(confirmed, [readJson(JSON.stringify(first))]), combine(confirmed, [])]) {
    assert.deepEqual(list.chats[0].tentativeProjectIds, []);
    assert.equal(list.chats[0].chatUrl, 'https://chatgpt.com/g/g-p-expected/c/independent');
  }
});

test('a list without Project evidence cannot promote a destination when reopened', () => {
  const projectIds = ['g-p-unconfirmed'];
  const chat = { id: 'one', projectIds };
  const local = { profileScopeId: 'home', chats: [{ ...chat, snapshot: true, tentativeProjectIds: projectIds }] };
  const direct = links({ text: '/g/g-p-unconfirmed/c/one' });
  for (const status of ['snapshot', 'unverified', null]) {
    const saved = readJson(JSON.stringify({
      kind: 'agentify-chat-list', profileScopeId: 'home', projects: [{ id: projectIds[0] }],
      chats: [{ ...chat, local: status, chatUrl: 'https://chatgpt.com/g/g-p-unconfirmed/c/one' }]
    }));
    for (const seed of [null, local]) {
      const list = combine(seed, [saved]);
      assert.deepEqual(list.chats[0].tentativeProjectIds, projectIds);
      assert.equal(list.chats[0].chatUrl, 'https://chatgpt.com/c/one');
      for (const batches of [[saved, direct], [direct, saved]]) {
        assert.deepEqual(combine(seed, batches).chats[0].tentativeProjectIds, []);
      }
    }
  }
});

test('imported turns without any file observations have uncertain coverage in Project reads', async t => {
  const f = await fixture(t);
  const id = 'g-p-' + 'f'.repeat(32);
  await importZip(f, [{ ...record('archived'), gizmo_id: id }]);
  const { result } = await offlineCli(f.stateDir, { args: ['read-project', id] });
  assert.equal(result.withSnapshot, 1);
  assert.equal(result.partialFileLists, 1);
  const list = JSON.parse(await fs.readFile(result.projectPath));
  assert.equal(list.chats[0].partialFiles, true);
  assert.equal((await exportHistory({ stateDir: f.stateDir })).status, 'saved');
});

test('repeated snapshot references must agree about incomplete file observations', async t => {
  const f = await fixture(t);
  const s = await f.register('repeat');
  await f.capture(s);
  await f.capture(s);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const data = JSON.parse(await fs.readFile(manifestPath));
  const [a, b] = data.chats[0].sources;
  assert.deepEqual(a.snapshot, b.snapshot);
  assert.ok(readJson(JSON.stringify(data)).listed.has('repeat'));
  a.snapshot.incompleteFiles = [{ turnId: 'provider:message-0', state: 'enumeration_unverified' }];
  assert.throws(() => readJson(JSON.stringify(data)), /Invalid archive/);
});

test('distinct chat file references survive repeated snapshots, profile exclusion and conflicting Projects', async t => {
  const f = await fixture(t);
  const source = await f.register('moved');
  const files = [attachment(source, 0, 3), attachment(source, 1, 3)];
  const output = attachment(source, 0, 3, true);
  for (const project of ['one', 'two']) {
    await f.capture(source, ['ask', project], (input, turns) => {
      input.conversationUrl = 'https://chatgpt.com/g/g-p-' + project + '/c/moved';
      turns[0].attachments = project === 'one' ? files : files.slice(1);
      turns[1].artifacts = [output];
    });
  }
  const disabled = await f.register('disabled');
  await f.capture(disabled, ['hidden'], (input, turns) => {
    input.conversationUrl = 'https://chatgpt.com/g/g-p-hidden/c/disabled';
    turns[0].attachments = [attachment(disabled, 0, 3)];
  });
  await f.store.setEnabled(disabled.id, false);
  const page = await readPage((await discover(f)).result);
  const list = combine(page, []);
  assert.deepEqual(list.chats[0].files.map(f => f.fileKey).sort(), [...files, output].map(f => f.fileKey).sort());
  assert.equal(list.chats[0].files.filter(f => f.ownership === 'assistant-artifact').length, 1);
  assert.deepEqual(reader.listProjects(list).map(p => [p.id, p.conflicts, p.fileReferences]).sort(),
    [['g-p-one', 1, 3], ['g-p-two', 1, 3]]);
  assert.equal(reader.projectList(list, 'g-p-two').chats[0].chatUrl, 'https://chatgpt.com/c/moved');
  assert.deepEqual(reader.projectList(list, 'g-p-one').chats[0].projectIds.sort(), ['g-p-one', 'g-p-two']);
  assert.equal(reader.listProjects(reader.projectList(list, 'g-p-one')).length, 1);
});

test('the reader works with an empty profile and refuses invalid scope and unsafe destinations', async t => {
  const f = await fixture(t);
  for (const args of [['--url'], ['--profile-scope-id', '../bad'], ['--profile-scope-id', 'main:acct-1']]) {
    const { code, result } = await discover(f, ...args);
    assert.equal(code, 2);
    assert.equal(result.reason, 'invalid_input');
    assert.equal(result.readerPath, undefined);
  }
  assert.deepEqual(await fs.readdir(f.stateDir), []);
  const { result } = await discover(f);
  assert.deepEqual((await readPage(result)).chats, []);
  const page = await fs.readFile(result.readerPath, 'utf8');
  const script = page.match(/<script>([\s\S]+?)<\/script>/)[1];
  const allowed = Buffer.from(hash(script), 'hex').toString('base64');
  assert.ok(page.includes("script-src 'sha256-" + allowed + "'"));
  const bundled = vm.runInNewContext(script + '\nlinks', { window: { addEventListener() {} }, structuredClone, crypto });
  assert.deepEqual(bundled({ text: '[notes [draft] /c/title](/c/real)' }).chats.map(c => c.id), ['real']);
  await fs.writeFile(result.readerPath, 'broken');
  const conflict = await discover(f);
  assert.equal(conflict.code, 1);
  assert.equal(conflict.result.readerPath, undefined);
  assert.equal(await fs.readFile(result.readerPath, 'utf8'), 'broken');
  const unsafe = await fixture(t);
  await fs.symlink(f.stateDir, path.join(unsafe.stateDir, 'history-readers'));
  assert.equal((await discover(unsafe)).result.reason, 'unsafe_storage');
});

test('only conversation links identify chats, matching the provider parser on supported addresses', () => {
  const base = 'https://chatgpt.com';
  const project = '/g/g-p-' + 'a'.repeat(32) + '-a-new-slug';
  for (const url of [base + '/c/alpha?x=ignored#fragment', base + project + '/c/alpha/', base + '/g/g-p-other/c/Case_2']) {
    const id = identityFromOwnedLocation('profile-main', locationFromConversationUrl(url));
    assert.equal(address(url).id, id.providerConversationId);
    assert.equal(address(url).project ?? null, chatGptProjectIdFromUrl(url));
  }
  for (const url of [
    'http://chatgpt.com/c/abc', 'https://chatgpt.com.evil.test/c/abc', 'https://chatgpt.com@other.test/c/abc',
    'https://other.test/?next=' + base + '/c/abc', base + ':8080/c/abc', base + '/g/g-other/c/abc',
    base + '/c/local-chatgpt%3A123', base + '/c/a%2Fb', base + '/c/x/y', '/share/abc', '/project', '/c/..'
  ]) assert.equal(address(url), null, url);
  assert.throws(() => links({ text: 'Same name\nSame name' }), /Titles alone/);
  const group = links({ text: '[one](' + base + project + '/c/alpha?x=ignored) <' + base + '/c/alpha>\n/c/Case_2' });
  const uriList = links({ uris: '# browser drag\r\n' + base + project + '/project\r\n' + base + '/c/case_2' });
  const data = combine(null, [group, uriList]);
  assert.deepEqual(Array.from(data.chats, c => c.id), ['alpha', 'Case_2', 'case_2']);
  assert.equal(data.projects.length, 1);
  assert.equal(data.chats[0].projectIds[0], 'g-p-' + 'a'.repeat(32));
  assert.equal(data.chats[1].projectIds.length, 0);
  assert.doesNotMatch(JSON.stringify(data), /ignored|a-new-slug/);
});

test('a saved list restores links and conflicting Project evidence, never an old disk check', () => {
  const first = links({ text: '/g/g-p-one/c/abc /g/g-p-two/c/abc /c/abc /c/def /g/g-p-empty/project' });
  const saved = combine({ profileScopeId: 'work', chats: [{ id: 'def', snapshot: true }] }, [first]);
  assert.equal(saved.chats[1].local, 'snapshot');
  assert.equal(saved.chats[0].local, 'absent');
  assert.equal(saved.chats[0].chatUrl, 'https://chatgpt.com/c/abc');
  const added = readJson(JSON.stringify(saved));
  const reopened = combine(null, [added]);
  assert.equal(reopened.chats.length, 2);
  assert.deepEqual(Array.from(reopened.chats[0].projectIds), ['g-p-one', 'g-p-two']);
  assert.equal(reopened.chats[1].local, null);
  assert.equal(reopened.projects.length, 3);
  assert.throws(() => combine({ profileScopeId: 'home', chats: [] }, [added]), /different profile/);
  assert.throws(() => readJson(JSON.stringify({ ...saved, chats: [{ id: 'abc?secret', projectIds: [] }] })), /Invalid/);
});

test('Project page links stay distinct from explicit routes, across repeated imports and scoped saves', () => {
  const page = reader.projectPage('g-p-one', 'North', [
    { href: '/c/untagged', title: 'Ideas' },
    { href: 'https://chatgpt.com/g/g-p-one/c/known?discard=1', title: 'Plan' },
    { href: '/c/untagged#again', title: 'Repeated' },
    { href: '/g/g-p-two/c/foreign', title: 'Wrong Project' },
    { href: '/c/later' }, { href: '/g/g-p-one/project' },
    { href: 'https://other.invalid/c/fake' }, { href: '/share/unsupported' }
  ], ['notes.txt', 'notes.txt', 'design.pdf', '../wrong.txt', 'https://other.invalid/file', 'wrong?discard=yes']);
  assert.deepEqual(page.chats.map(c => c.id), ['untagged', 'known', 'later']);
  const other = reader.projectPage('g-p-two', 'South', [{ href: '/c/other' }], ['foreign.txt']);
  const local = { profileScopeId: 'home', chats: [
    { id: 'known', snapshot: true, projectIds: ['g-p-one'] },
    { id: 'later', snapshot: false, projectIds: ['g-p-two'] }
  ] };
  const list = combine(local, [page, other, page]);
  const scoped = reader.projectList(list, 'g-p-one');
  assert.deepEqual(scoped.chats.map(c => [c.id, c.local]), [
    ['untagged', 'absent'], ['known', 'snapshot'], ['later', 'record']
  ]);
  assert.deepEqual(scoped.projects[0].pageFileNames, ['notes.txt', 'design.pdf']);
  assert.deepEqual(scoped.chats[0].projectIds, []);
  assert.deepEqual(scoped.chats[0].pageIds, ['g-p-one']);
  assert.equal(scoped.chats[0].chatUrl, 'https://chatgpt.com/c/untagged');
  assert.equal(scoped.chats[2].chatUrl, 'https://chatgpt.com/g/g-p-two/c/later');
  const [project] = reader.listProjects(scoped);
  assert.equal(project.knownChats, 3);
  assert.equal(project.onPage, 3);
  assert.equal(project.pageOnly, 2);
  assert.equal(project.conflicts, 1);
  assert.equal(project.noLocalMatch, 1);
  const json = JSON.stringify(scoped);
  assert.doesNotMatch(json, /discard|wrong|foreign|South|fake|unsupported/);
  const restored = combine(null, [readJson(json)]);
  assert.deepEqual(restored.projects[0].pageFileNames, scoped.projects[0].pageFileNames);
  assert.deepEqual(restored.chats[0].pageIds, ['g-p-one']);
  assert.ok(restored.chats.every(c => !c.local));
  assert.equal(reader.listProjects(restored)[0].noLocalMatch, undefined);
  assert.throws(() => combine({ profileScopeId: 'work', chats: [] }, [readJson(json)]), /different profile/);
  const empty = reader.projectPage('g-p-empty', 'Empty', [], ['readme.txt']);
  const [projectOnly] = reader.listProjects(combine(null, [empty]));
  assert.equal(projectOnly.knownChats, 0);
  assert.equal(projectOnly.pageFileNames, 1);
});

test('Project page evidence rejects malformed identities and file paths in saved lists', () => {
  const saved = combine(null, [links({ text: '/g/g-p-one/c/a' })]);
  for (const update of [
    l => { l.projects[0].pageFileNames = ['../file']; },
    l => { l.projects[0].pageFileNames = ['https://other.invalid/']; },
    l => { l.projects[0].pageFileNames = [null]; },
    l => { l.projects[0].pageFileNames = 'file.txt'; },
    l => { l.chats[0].pageIds = ['g-p-test?unknown']; },
    l => { l.chats[0].pageIds = 'g-p-test'; }
  ]) {
    const changed = structuredClone(saved);
    update(changed);
    assert.throws(() => readJson(JSON.stringify(changed)), /Invalid chat list/);
  }
});

test('a real manifest contributes all chats and separates missing transcript from missing chat', async t => {
  const f = await fixture(t);
  await f.capture(await f.register('saved'));
  await f.register('registered');
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const json = await fs.readFile(manifestPath, 'utf8');
  const manifest = readJson(json);
  const list = combine(null, [links({ text: '/c/new /c/registered' }), manifest]);
  assert.deepEqual(Array.from(list.chats, c => [c.id, c.archive]),
    [['new', 'absent'], ['registered', 'record'], ['saved', 'snapshot']]);
  assert.equal(list.accountCoverage, 'unknown');
  assert.equal(combine(null, [readJson(JSON.stringify(list))]).compared, false);
  for (const change of [
    data => data.chats[0].identity.profileScopeId = 'wrong',
    data => data.chats[0].identity.provider = 'gemini',
    data => data.chats[0].identity.providerConversationId = 'saved',
    data => data.chats[1].missingTranscript = true,
    data => data.counts.knownChats++
  ]) {
    const bad = JSON.parse(json);
    change(bad);
    assert.throws(() => readJson(JSON.stringify(bad)), /Invalid archive/);
  }
});

test('a supplied export contributes identity and title only, skipping ambiguous or unassigned records', async () => {
  const valid = record('twin');
  const more = { ...valid, conversation_id: 'sibling', id: undefined };
  const file = new File([JSON.stringify([valid, more, { ...valid, conversation_id: 'different' }, {}, null])], 'conversations-001.json');
  const batch = await readFile(file);
  assert.equal(batch.skipped, 3);
  assert.equal(batch.chats.length, 2);
  assert.equal(batch.chats[0].title, batch.chats[1].title);
  assert.doesNotMatch(JSON.stringify(batch), /mapping|alternate reply|sentinel/);
  await assert.rejects(readFile(new File([new Uint8Array([255])], 'text.txt')), /UTF-8/);
  await assert.rejects(readFile(new File(['[]'], 'account.zip')), /Unpack/);
  await assert.rejects(readFile({ name: 'big.json', size: 64 * 1024 * 1024 + 1 }), /64 MiB/);
});

test('Project fields in supplied and committed records use only explicit Project IDs', async t => {
  const f = await fixture(t);
  const one = 'g-p-' + '1'.repeat(32);
  const two = 'g-p-' + '2'.repeat(32);
  const records = [
    { ...record('linked'), gizmo_id: one, project_id: two },
    { ...record('plain'), gizmo_id: 'g-custom', project_id: 'not-a-project', mapping: { project_id: one } },
    { ...record('bad'), gizmo_id: [two], project_id: one + '?private' }
  ];
  const unpacked = combine(null, [readJson(JSON.stringify(records), 'conversations.json')]);
  const check = list => {
    const byId = new Map(list.chats.map(c => [c.id, c.projectIds]));
    assert.deepEqual(byId.get('linked').sort(), [one, two]);
    assert.deepEqual(byId.get('plain'), []);
    assert.deepEqual(byId.get('bad'), []);
    assert.doesNotMatch(JSON.stringify(list), /g-custom|mapping|alternate reply|\?private/);
  };
  check(unpacked);
  const source = await f.register('linked');
  await f.capture(source);
  await importZip(f, records);
  check(combine(await readPage((await discover(f)).result), []));
  assert.equal((await readPage((await discover(f, '--profile-scope-id', 'work')).result)).chats.length, 0);
  await f.store.forget(source.id);
  assert.doesNotMatch(JSON.stringify(await readPage((await discover(f)).result)), /g-p-/);
});

test('the project manifest comparison matches file keys within one chat and forgets old checks', async t => {
  const f = await fixture(t);
  const source = await f.register('one');
  const a = attachment(source, 0, 3);
  const b = attachment(source, 1, 3);
  const capture = (text, files) => f.capture(source, ['ask', text], (input, turns) => {
    input.conversationUrl = 'https://chatgpt.com/g/g-p-files/c/one';
    turns[0].attachments = files;
  });
  await capture('earlier', [a]);
  const first = await fs.readFile((await exportHistory({ stateDir: f.stateDir })).manifestPath, 'utf8');
  await capture('later', [a, b]);
  await registerFile(f, source, a, Buffer.from('abc'));
  await f.capture(await f.register('two'));
  const second = await fs.readFile((await exportHistory({ stateDir: f.stateDir })).manifestPath, 'utf8');
  const local = await readPage((await discover(f)).result);
  const compared = combine(local, [readJson(second), readJson(first)]);
  const status = list => list.chats.find(c => c.id === 'one').files.map(f => f.archive);
  assert.deepEqual(status(compared), ['listed', 'missing']);
  assert.deepEqual(status(combine(local, [readJson(first)])), ['missing', 'absent']);
  assert.deepEqual(status(combine(local, [readJson(JSON.stringify(compared))])), [null, null]);
  assert.equal(combine(null, [readJson(JSON.stringify(compared))]).chats[0].files.length, 0);
  const [summary] = reader.listProjects(compared);
  assert.equal(summary.fileReferences, 2);
  assert.equal(summary.fileGaps, 1);
  assert.equal(summary.archiveGaps, 0);
  for (const mutate of [
    (data, asset) => { asset.fileKey = 'wrong'; },
    (data, asset) => { asset.snapshotHash = '0'.repeat(64); },
    (data, asset) => { asset.file = { reason: 'missing' }; },
    data => { data.counts.filesCopied++; },
    data => { data.counts.missingFiles--; },
    (data, asset, chat) => { chat.sources.push({ ...asset, file: { reason: 'changed' } }); }
  ]) {
    const data = JSON.parse(second);
    const chat = data.chats.find(c => c.identity.providerConversationId === 'one');
    mutate(data, chat.sources.find(s => s.kind === 'asset' && s.file.path), chat);
    assert.throws(() => readJson(JSON.stringify(data)), /Invalid archive/);
  }
});

test('Project summary keeps manifest-only file gaps separate from a partial file list', async t => {
  const f = await fixture(t);
  const source = await f.register('files');
  await f.capture(source, ['request', 'response'], (input, turns) => {
    input.conversationUrl = 'https://chatgpt.com/g/g-p-research/c/files';
    input.filesStateByTurn = { 'provider:message-1': 'enumeration_unverified' };
    turns[0].attachments = [attachment(source, 0, 4)];
  });
  const local = await readPage((await discover(f)).result);
  const latest = combine(local, []);
  assert.equal(latest.chats[0].partialFiles, true);
  assert.equal(reader.listProjects(latest)[0].partialFileLists, 1);
  const raw = await fs.readFile((await exportHistory({ stateDir: f.stateDir })).manifestPath, 'utf8');
  const archive = readJson(raw);
  const list = combine(null, [links({ text: '/g/g-p-research/c/files' }), archive]);
  assert.equal(list.chats[0].files[0].archive, 'missing');
  assert.equal(list.chats[0].files[0].name, '');
  assert.equal(list.chats[0].local, null);
  const [summary] = reader.listProjects(list);
  assert.equal(summary.fileReferences, 1);
  assert.equal(summary.fileGaps, 1);
  assert.equal(summary.partialFileLists, 1);
  const restored = combine(null, [readJson(JSON.stringify(list))]);
  assert.equal(restored.chats[0].files.length, 0);
  assert.ok(!restored.chats[0].partialFiles);
  const invalid = JSON.parse(raw);
  invalid.chats[0].sources.find(s => s.snapshot).snapshot.incompleteFiles[0].state = 'complete';
  assert.throws(() => readJson(JSON.stringify(invalid)), /Invalid archive/);
});

test('a large list can be merged twice without truncation or loss of the last identity', () => {
  const batch = links({ text: Array.from({ length: 20_000 }, (_, n) => '/c/thread-' + n).join('\n') });
  const view = combine(null, [batch, batch]);
  assert.equal(view.chats.length, 20_000);
  assert.equal(view.chats.at(-1).id, 'thread-19999');
});

test('a verified catalog route contributes its Project only within the assigned profile', async t => {
  const f = await fixture(t);
  const { store } = await importZip(f, [record('shared')]);
  const identity = { provider: 'chatgpt', profileScopeId: 'profile-main', providerConversationId: 'shared' };
  await store.verifyRoute(identity, {
    canonicalUrl: 'https://chatgpt.com/g/g-p-import/c/shared', verifiedAt: '2026-12-20T00:00:01.000Z', evidence: 'direct-navigation'
  });
  await f.register('shared', 'other');
  const page = await readPage((await discover(f)).result);
  assert.deepEqual(page.chats[0].projectIds, ['g-p-import']);
  const other = await readPage((await discover(f, '--profile-scope-id', 'other')).result);
  assert.deepEqual(other.chats[0].projectIds, []);
  await f.store.forget((await f.register('shared')).id);
  assert.deepEqual((await readPage((await discover(f)).result)).chats, []);
});

test('every retained origin contributes its Project even if a newer snapshot is readable', async t => {
  const f = await fixture(t);
  const source = await f.register('moved');
  for (const project of ['alpha', 'beta']) {
    await f.capture(source, ['ask', project], input => {
      input.conversationUrl = 'https://chatgpt.com/g/g-p-' + project + '/c/moved';
    });
  }
  const { chats } = await readPage((await discover(f)).result);
  assert.deepEqual(chats[0].projectIds.sort(), ['g-p-alpha', 'g-p-beta']);
  assert.equal(chats[0].snapshot, true);
});

test('a Markdown label cannot supply an identity', () => {
  const batch = links({ text: '[/g/g-p-one/c/real](https://chatgpt.com/g/g-p-two/c/real) [notes /c/title](https://other.invalid/c/notmine)' });
  const list = combine(null, [batch]);
  assert.equal(list.chats.length, 1);
  assert.deepEqual(Array.from(list.chats[0].projectIds), ['g-p-two']);
});

test('a drag with one URI and multiple text destinations keeps all of them', () => {
  const batch = links({ uris: 'https://chatgpt.com/c/first', text: 'https://chatgpt.com/c/first\nhttps://chatgpt.com/c/second' });
  assert.deepEqual(Array.from(combine(null, [batch]).chats, c => c.id), ['first', 'second']);
});

test('two spellings of one JSON key cannot choose an identity or profile', () => {
  assert.throws(() => readJson('[{"id":"first","\\u0069d":"second","mapping":{}}]', 'conversations.json'), /duplicate/i);
  assert.throws(() => readJson('{"kind":"agentify-chat-list","profileScopeId":"work","profileScopeId":"personal","projects":[],"chats":[]}'), /duplicate/i);
});

test('a conversation shard can identify chats when the message graph is missing', async () => {
  const file = new File(['[{"id":"first"},{"conversation_id":"second","mapping":null}]'], 'conversations-003.json');
  assert.deepEqual(Array.from((await readFile(file)).chats, c => c.id), ['first', 'second']);
  await assert.rejects(readFile(new File(['[{"id":"first"}]'], 'misc.json')));
});

test('titles lose sensitive fields even after normalization and keep benign embedded links', () => {
  const secret = 'cf_clearance=' + 'x'.repeat(12);
  const first = { ...record('first'), title: secret };
  const second = { ...record('second'), title: 'See https://example.invalid' };
  const saved = combine(null, [readJson(JSON.stringify([first, second]), 'conversations.json')]);
  assert.ok(!JSON.stringify(saved).includes(secret), 'cookie assignment persisted');
  assert.equal(readJson(JSON.stringify(saved)).chats[1].title, second.title);
});

test('a manifest entry cannot claim a transcript with damaged file references', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const original = await fs.readFile(manifestPath, 'utf8');
  for (const field of ['bytes', 'sha256', 'path']) {
    for (const part of ['original', 'text']) {
      const copy = JSON.parse(original);
      delete copy.chats[0].sources[0].snapshot[part][field];
      assert.throws(() => readJson(JSON.stringify(copy)), /Invalid archive/);
    }
  }
});

test('only Markdown destinations and plain URLs can supply identities in a mixed selection', () => {
  for (const text of [
    '[one [tag] /c/phantom](/c/actual)',
    '[one\n/c/phantom](/c/actual)',
    '[one](/c/actual "see /c/phantom")',
    '[one /c/phantom][ref]\n\n[ref]: /c/actual',
    '[a /c/phantom](https://example.invalid/other) /c/actual',
    '![image /c/phantom](/c/picture) /c/actual'
  ]) {
    const batch = links({ uris: 'https://chatgpt.com/c/first', text: text + '\n/c/keep_these_underscores' });
    assert.deepEqual(batch.chats.map(c => c.id).sort(), ['actual', 'first', 'keep_these_underscores'], text);
  }
});

test('signed URL fields cannot survive a label round trip across spaces or control characters', () => {
  for (const field of ['&token=', '&sig=', '\u2066?sig=', '\t?sig=', '\n&sig=', '&amp;sig=']) {
    const title = 'See https://example.invalid/docs' + field + 'x'.repeat(12);
    const batch = readJson(JSON.stringify([{ id: 'example', title }]), 'conversations.json');
    const saved = JSON.stringify(combine(null, [batch]));
    assert.ok(!saved.includes('x'.repeat(12)), 'signed query must be withheld');
  }
});

test('a contradictory or incomplete snapshot cannot count as archive coverage', async t => {
  const f = await fixture(t);
  const source = await f.register();
  await f.capture(source);
  await f.capture(source);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const original = await fs.readFile(manifestPath, 'utf8');
  assert.equal(readJson(original).listed.get('thread'), true);
  for (const change of [
    ref => { ref.original.bytes++; }, ref => { ref.text.bytes++; },
    ref => { ref.reason = 'invalid'; }, ref => { ref.original.reason = 'missing'; },
    ref => { ref.text.reason = 'invalid'; }, ref => { delete ref.capturedAt; }
  ]) {
    const copy = JSON.parse(original);
    const [a, b] = copy.chats[0].sources;
    assert.deepEqual(a.snapshot, b.snapshot);
    change(a.snapshot);
    assert.throws(() => readJson(JSON.stringify(copy)), /Invalid archive/);
  }
});

test('a malformed run pin leaves the healthy tracked snapshot readable', async t => {
  const f = await fixture(t);
  const source = await f.register();
  const live = await f.capture(source);
  await saveRun(f, 'broken-pin', { transcript: {
    state: 'ready', liveSourceId: source.id, snapshotPath: live.file,
    snapshotHash: { toString: null }, contentHash: live.ref.contentHash, providerMessageId: 'message-1'
  } });
  const { result } = await discover(f);
  assert.equal(result.status, 'ready');
  const page = await readPage(result);
  assert.equal(page.chats.length, 1);
  assert.equal(page.chats[0].snapshot, true);
  assert.equal(page.unavailable, 1);
});

async function changeRun(f, id, update) {
  const { file } = await saveRun(f, id, { thread: id });
  const raw = JSON.parse(await fs.readFile(file, 'utf8'));
  update(raw);
  await fs.writeFile(file, JSON.stringify(raw));
}

test('oldest eligible run or tracking date orders local chats without confirming old links', async t => {
  const f = await fixture(t);
  const source = await f.register('tracked');
  const when = iso => Date.parse(iso + 'T23:59:59.999Z');
  await changeRun(f, 'later', raw => { raw.startedAt = when('2025-05-01'); });
  await changeRun(f, 'early', raw => {
    delete raw.completionReceipt;
    delete raw.revision;
    raw.startedAt = when('2024-02-29');
    raw.sourceChatUrl = 'https://chatgpt.com/c/also-early';
  });
  await changeRun(f, 'repeat', raw => {
    delete raw.completionReceipt;
    raw.logicalRequest.profileScopeId = 'profile-main';
    raw.conversationUrl = 'https://chatgpt.com/c/later';
    raw.startedAt = when('2024-03-01');
  });
  for (const [id, field] of [['hidden', 'archive'], ['foreign', 'profile'], ['contradiction', 'mismatch']]) {
    await changeRun(f, id, raw => {
      raw.startedAt = when('2022-01-01');
      raw.conversationUrl = 'https://chatgpt.com/c/later';
      if (field !== 'mismatch') raw.completionReceipt.conversationUrl = raw.conversationUrl;
      if (field === 'archive') raw.archivedAt = raw.finishedAt;
      if (field === 'profile') raw.logicalRequest.profileScopeId = 'work';
    });
  }
  const local = await readPage((await discover(f)).result);
  const rows = combine(local, []).chats;
  assert.deepEqual(rows.map(c => [c.id, c.recordDate]), [
    ['early', '2024-02-29'], ['also-early', '2024-02-29'], ['later', '2024-03-01'],
    ['tracked', source.createdAt.slice(0, 10)]
  ]);
  assert.equal(rows[0].local, 'unverified');
  assert.equal(rows[2].local, 'record');
  assert.doesNotMatch(JSON.stringify(local), /23:59:59|2022-01-01/);
});

test('an earlier unscoped link cannot change an independent local record claimed by another profile', async t => {
  const f = await fixture(t);
  const registered = await f.register('local');
  for (const [run, thread, scope] of [
    ['a-foreign', 'early', 'work'], ['b-claim', 'early', 'profile-main'],
    ['b-record', 'late', 'profile-main'], ['z-foreign', 'late', 'work'],
    ['z-claim', 'local', 'work']
  ]) {
    await changeRun(f, run, raw => {
      raw.logicalRequest.profileScopeId = scope;
      raw.startedAt = Date.UTC(2025, 0, 1);
      raw.conversationUrl = raw.completionReceipt.conversationUrl = 'https://chatgpt.com/c/' + thread;
    });
  }
  for (const id of ['early', 'late', 'local', 'control']) {
    await changeRun(f, 'm-' + id, raw => {
      delete raw.completionReceipt;
      raw.conversationUrl = 'https://chatgpt.com/g/g-p-unscoped/c/' + id;
      raw.startedAt = Date.UTC(2023, 4, 4);
    });
  }
  const local = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  const byId = new Map(local.chats.map(chat => [chat.id, chat]));
  assert.equal(byId.size, 4);
  assert.deepEqual(byId.get('control').projectIds, ['g-p-unscoped']);
  assert.equal(byId.get('control').recordDate, '2023-05-04');
  for (const id of ['early', 'late', 'local']) {
    const chat = byId.get(id);
    assert.equal(chat.recordDate, id === 'local' ? registered.createdAt.slice(0, 10) : '2025-01-01');
    assert.deepEqual(chat.projectIds, []);
    assert.equal(chat.scopeInferred, undefined);
    assert.equal(chat.unverified, undefined);
  }
});

test('an update to an old run cannot turn its load time into a saved start date', async t => {
  const f = await fixture(t);
  await changeRun(f, 'absent', raw => { delete raw.startedAt; });
  await changeRun(f, 'string', raw => { raw.startedAt = '1000'; });
  await changeRun(f, 'real', raw => { raw.startedAt = Date.UTC(2024, 8, 20); });
  const earlier = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  const { createRunStore } = await import('../run-store.mjs');
  const store = createRunStore(f.stateDir);
  for (const state of ['pending', 'failed']) {
    await store.load();
    for (const id of ['absent', 'string', 'real']) await store.attachTranscript(id, { state });
    const later = await readPage(await discoverHistory({ stateDir: f.stateDir }));
    assert.equal(later.chats.length, 3);
    assert.deepEqual(later.chats, earlier.chats);
  }
});

test('a tracking clock outside the supported date range cannot spoil a saved list', async t => {
  const base = await fixture(t);
  const f = historyFixture(base.stateDir, { clock: () => '1969-12-31T23:59:59.999Z' });
  await f.register('skewed');
  const local = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  const list = combine(local, []);
  assert.equal(list.chats[0].id, 'skewed');
  assert.equal(list.chats[0].recordDate, undefined);
  assert.equal(readJson(JSON.stringify(list)).chats.length, 1);
});

test('missing and invalid run dates stay undated instead of using the scan time', async t => {
  const f = await fixture(t);
  for (const [id, time] of [['missing', undefined], ['out-of-range', 9e15], ['invalid', '1000']]) {
    await changeRun(f, id, raw => { raw.startedAt = time; });
  }
  await changeRun(f, 'recent', raw => { raw.startedAt = Date.UTC(2025, 3, 7); });
  const page = await readPage((await discover(f)).result);
  assert.equal(page.chats.length, 4);
  const rows = combine(page, []).chats;
  assert.equal(rows[0].id, 'recent');
  assert.equal(rows[0].recordDate, '2025-04-07');
  assert.ok(rows.slice(1).every(row => !row.recordDate));
});

test('a supplied browser history finds older visits without keeping browsing data or claiming local access', async () => {
  const body = { 'Browser History': [
    { url: 'https://chatgpt.com/g/g-p-work/c/moved?discard=true', title: 'do not keep', time_usec: Date.UTC(2025, 5, 1) * 1000 },
    { url: 'https://chat.openai.com/c/moved#private', time_usec: Date.UTC(2023, 6, 4) * 1000 },
    { url: 'https://chatgpt.com/c/newer', time_usec: Date.UTC(2024, 11, 15) * 1000 },
    { url: 'https://chatgpt.com/c/undated', time_usec: 'not a date' },
    { url: '/c/unrelated' }, { url: 'http://chatgpt.com/c/insecure' },
    { url: 'https://other.invalid/?next=https://chatgpt.com/c/redirected' },
    { url: 'https://chat.openai.com.invalid/c/lookalike' },
    { url: 'https://chat.openai.com@other.invalid/c/misleading' },
    { url: 'https://chatgpt.com/share/public' }, { url: 'https://chatgpt.com/g/g-p-unused/project' },
    { url: 'https://chatgpt.com/c/local-chatgpt%3Atemporary' }, { title: 'https://chatgpt.com/c/label' }, null
  ] };
  const batch = await readFile(new File([JSON.stringify(body)], 'BrowserHistory.json'));
  const local = { profileScopeId: 'home', chats: [
    { id: 'moved', title: 'From local data', recordDate: '2025-01-01', unverified: true },
    { id: 'oldest-local', recordDate: '2022-01-01', snapshot: true }
  ] };
  const combined = combine(local, [batch]);
  assert.deepEqual(combined.chats.map(c => [c.id, c.recordDate ?? null, c.local]), [
    ['moved', '2023-07-04', 'unverified'], ['newer', '2024-12-15', 'absent'],
    ['undated', null, 'absent'], ['oldest-local', '2022-01-01', 'snapshot']
  ]);
  assert.equal(combined.chats[0].title, 'From local data');
  assert.equal(combined.chats[0].chatUrl, 'https://chatgpt.com/g/g-p-work/c/moved');
  assert.doesNotMatch(JSON.stringify([batch, combined]), /time_usec|private|do not keep|discard|unused|openai\.com|other\.invalid/);
  const restored = combine(null, [readJson(JSON.stringify(combined))]);
  assert.equal(restored.chats.find(c => c.id === 'moved').recordDate, '2023-07-04');
  assert.ok(restored.chats.every(c => !c.local));
  assert.throws(() => readJson('{"Browser History":[{"url":"https://chatgpt.com/c/a","url":"https://chatgpt.com/c/b"}]}'), /duplicate/);
  assert.throws(() => readJson('{"Browser History":[{"url":"https://other.invalid/c/test"}]}'), /No ChatGPT/);
  assert.throws(() => readJson(JSON.stringify({ ...combined, 'Browser History': body['Browser History'] })), /Invalid/);
  combined.chats[0].recordDate = '2025-02-29';
  assert.throws(() => readJson(JSON.stringify(combined)), /Invalid/);
});

test('a standalone page embeds a saved list as data without exposing markup', async () => {
  const list = combine(null, [readJson(JSON.stringify([
    { id: 'copied', title: '</script><img src=x>', create_time: '2024-06-05T09:00:00Z' }
  ]), 'conversations.json')]);
  const html = (await readerPage(list)).toString();
  const data = html.match(/<script id="local" type="application\/json">(.+?)<\/script>/)[1];
  assert.doesNotMatch(data, /</);
  const [chat] = readJson(data).chats;
  assert.equal(chat.title, '</script><img src=x>');
  assert.equal(chat.createdAt, '2024-06-05T09:00:00.000Z');
});

test('chat times survive a saved Project list without becoming visit dates or proof of a transcript', () => {
  const project = 'g-p-' + '4'.repeat(32);
  const data = [
    { id: 'earlier', gizmo_id: project, create_time: Date.UTC(2024, 1, 29, 20) / 1000 + 0.125,
      update_time: '2025-02-04T17:25:41.000019-08:00', mapping: { private: 'discard' } },
    { id: 'elsewhere', create_time: '2022-03-19T10:02:00Z' }
  ];
  const visit = readJson(JSON.stringify({ 'Browser History': [
    { url: 'https://chatgpt.com/c/earlier', time_usec: Date.UTC(2024, 4, 1) * 1000 }
  ] }));
  const list = combine(null, [readJson(JSON.stringify(data), 'conversations-010.json'), visit]);
  const saved = JSON.stringify(reader.projectList(list, project));
  assert.doesNotMatch(saved, /elsewhere|mapping|discard/);
  const [chat] = combine(null, [readJson(saved)]).chats;
  assert.equal(chat.createdAt, '2024-02-29T20:00:00.125Z');
  assert.equal(chat.updatedAt, '2025-02-05T01:25:41.000Z');
  assert.equal(chat.recordDate, '2024-05-01');
  assert.equal(chat.local, null);
  assert.equal(chat.archive, null);
});

test('merging the same chat keeps the earliest reported creation and latest update in either input order', () => {
  const input = (create_time, update_time) => readJson(
    JSON.stringify([{ id: 'same', create_time, update_time }]), 'conversations.json');
  const older = input('2024-02-29T23:30:00Z', '2024-04-01T01:00:00Z');
  const newer = input('2024-03-01T09:30:00+08:00', Date.UTC(2025, 6, 1) / 1000);
  for (const batches of [[older, newer], [newer, older]]) {
    const { chats } = combine(null, batches);
    assert.equal(chats.length, 1);
    assert.equal(chats[0].createdAt, '2024-02-29T23:30:00.000Z');
    assert.equal(chats[0].updatedAt, '2025-07-01T00:00:00.000Z');
    assert.equal(chats[0].recordDate, undefined);
  }
});

test('bad chat times cannot fabricate a day or carry untrusted text through a saved list', () => {
  const invalid = [null, 0, -1, 1e18, true, {}, '2024-03-01', '2025-02-29T11:22:33Z',
    '2024-01-01T12:30:00', '2025-01-01T12:00:00Z extra'];
  const rows = invalid.map((create_time, i) => ({ id: 'a' + i, create_time, update_time: '2025-10-11T10:00:00Z' }));
  const saved = combine(null, [readJson(JSON.stringify(rows), 'conversations.json')]);
  assert.equal(saved.chats.length, rows.length);
  for (const chat of saved.chats) {
    assert.equal(chat.createdAt, undefined);
    assert.equal(chat.updatedAt, '2025-10-11T10:00:00.000Z');
  }
  for (const value of [...invalid, 1700000000]) {
    const chat = { ...saved.chats[0], createdAt: value };
    assert.throws(() => readJson(JSON.stringify({ ...saved, chats: [chat] })), /Invalid chat list/);
  }
  const chat = { ...saved.chats[0], createdAt: '2026-01-01T00:00:00.000Z' };
  assert.throws(() => readJson(JSON.stringify({ ...saved, chats: [chat] })), /Invalid chat list/);
  const different = readJson('[{"id":"a0","create_time":"2026-01-01T00:00:00Z"}]', 'conversations.json');
  const combined = combine(null, [different, readJson(JSON.stringify(saved))]);
  const first = readJson(JSON.stringify(combined)).chats.find(c => c.id === 'a0');
  assert.equal(first.createdAt, undefined);
  assert.equal(first.updatedAt, undefined);
});

test('repeated visits occupy one undo row with all Projects and the earliest valid day', () => {
  const visits = Array.from({ length: 1000 }, (_, i) => ({
    url: 'https://chatgpt.com/g/g-p-' + i % 3 + '/c/revisited?visit=' + i,
    time_usec: i ? Date.UTC(i === 999 ? 2024 : 2025, 0, 1) * 1000 : null
  }));
  const batch = readJson(JSON.stringify({ 'Browser History': visits }));
  assert.equal(batch.chats.length, 1);
  assert.equal(batch.chats[0].recordDate, '2024-01-01');
  assert.deepEqual(batch.chats[0].projectIds, ['g-p-0', 'g-p-1', 'g-p-2']);
  assert.deepEqual(combine(null, [batch]).chats[0].chatUrl, 'https://chatgpt.com/c/revisited');
});

test('irrelevant visits leave no URL in the last regular expression match', () => {
  const unrelated = { url: 'https://other.invalid/page?drop=private' };
  const chat = { url: 'https://chatgpt.com/c/first' };
  for (const visits of [[chat, unrelated], [unrelated]]) {
    let accepted = true;
    try { readJson(JSON.stringify({ 'Browser History': visits })); }
    catch { accepted = false; }
    assert.equal(accepted, visits.length === 2);
    assert.equal(RegExp.input.includes('drop=private'), false);
  }
});

test('historical conversation addresses in copied bookmarks resolve to local list links only', () => {
  const input = links({ text: 'https://chat.openai.com/c/past?next=/c/wrong https://chatgpt.com/c/past#again' });
  const rows = combine(null, [input]).chats;
  assert.deepEqual(rows.map(c => c.chatUrl), ['https://chatgpt.com/c/past']);
  assert.equal(rows[0].local, null);
  assert.equal(address('https://chat.openai.com/share/old'), null);
  assert.equal(address('https://chat.openai.com/g/g-p-test/c/old'), null);
  assert.equal(address('https://chat.openai.com/c/past')?.id, 'past');
});

test('past links without receipts identify possible chats without changing the archive', async t => {
  const f = await fixture(t);
  const before = await f.register('tracked');
  await f.capture(before);
  await saveRun(f, 'confirmed');
  await changeRun(f, 'older', raw => {
    delete raw.completionReceipt;
    delete raw.revision;
    raw.conversationUrl = 'https://chatgpt.com/g/g-p-test/c/older?remove=yes';
  });
  await changeRun(f, 'failed', raw => {
    delete raw.completionReceipt;
    raw.status = 'error';
  });
  await changeRun(f, 'destinations', raw => {
    delete raw.completionReceipt;
    raw.status = 'stopped';
    raw.conversationUrl = null;
    raw.location = locationFromConversationUrl('https://chatgpt.com/c/located');
    raw.destination = { kind: 'conversation', url: 'https://chatgpt.com/c/intended' };
    raw.sourceChatUrl = 'https://chatgpt.com/c/source';
    raw.logicalRequest.chatUrl = 'https://chatgpt.com/c/source';
  });
  await changeRun(f, 'send', raw => {
    delete raw.completionReceipt;
    raw.kind = 'send';
  });
  await changeRun(f, 'overlap', raw => {
    delete raw.completionReceipt;
    raw.conversationUrl = 'https://chatgpt.com/c/thread';
  });
  const copy = await exportHistory({stateDir: f.stateDir});
  const local = await readPage((await discover(f)).result);
  assert.deepEqual(local.chats.filter(c => c.unverified).map(c => c.id).sort(),
    ['failed', 'intended', 'located', 'older', 'send', 'source']);
  assert.equal(local.unverified, 6);
  assert.equal(local.chats.length, 8);
  assert.equal(local.chats.find(c => c.id === 'older').projectIds[0], 'g-p-test');
  assert.ok(local.chats.filter(c => c.unverified).every(c => c.scopeInferred && !c.snapshot && !c.title));
  assert.equal(combine(local, []).chats.find(c => c.id === 'older').local, 'unverified');
  assert.equal(copy.knownChats, 2);
  assert.equal(copy.withSnapshot, 1);
  assert.deepEqual(await exportHistory({stateDir: f.stateDir}), copy);
});

test('an old destination must respect exclusions, source lifetimes and profile scope', async t => {
  const f = await fixture(t);
  const forgotten = await f.register('forgotten');
  await f.store.forget(forgotten.id);
  await f.store.setEnabled((await f.register('disabled')).id, false);
  for (const id of ['forgotten', 'disabled', 'elsewhere', 'stale', 'invalid', 'foreign', 'shared', 'archived']) {
    await changeRun(f, id, raw => {
      delete raw.completionReceipt;
      delete raw.revision;
      if (id === 'elsewhere') raw.logicalRequest.profileScopeId = 'work';
      if (id === 'stale') raw.logicalRequest.liveSourceId = forgotten.id;
      if (id === 'invalid') raw.completionReceipt = {};
      if (id === 'foreign') raw.conversationUrl = 'https://example.invalid/c/foreign';
      if (id === 'shared') raw.conversationUrl = 'https://chatgpt.com/share/public';
      if (id === 'archived') raw.archivedAt = raw.finishedAt;
    });
  }
  const local = await readPage((await discover(f)).result);
  assert.deepEqual(local.chats, []);
  const work = await readPage((await discover(f, '--profile-scope-id', 'work')).result);
  assert.deepEqual(work.chats.map(c => c.id), ['elsewhere']);
  assert.equal(work.chats[0].unverified, true);
  assert.equal(work.chats[0].scopeInferred, undefined);
});

test('a late change to a rechecked run prevents publishing the reader', async t => {
  const f = await fixture(t);
  await f.register('tracked');
  const { store } = await saveRun(f, 'z', { thread: 'late' });
  for (const id of ['a', 'b', 'c', 'd', 'e']) await saveRun(f, id);
  const open = fs.open;
  let checks = 0;
  t.mock.method(fs, 'open', async (file, ...args) => {
    if (file === f.store.statePath && ++checks === 2) await store.archive('z');
    return open(file, ...args);
  });
  const stopped = await discoverHistory({ stateDir: f.stateDir });
  assert.equal(checks, 2);
  assert.equal(stopped.reason, 'source_changed');
  assert.deepEqual(await fs.readdir(path.join(f.stateDir, 'history-readers')), []);
  const next = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  assert.deepEqual(next.chats.map(c => c.id).sort(), ['thread', 'tracked']);
});

test('the initial chat address remains a link when a completed run ended elsewhere', async t => {
  const f = await fixture(t);
  const route = id => locationFromConversationUrl('https://chatgpt.com/g/g-p-origin/c/' + id);
  await changeRun(f, 'final', raw => { raw.location = route('initial'); });
  await changeRun(f, 'mismatch', raw => {
    raw.location = route('wrong');
    raw.completionReceipt.conversationUrl = 'https://chatgpt.com/c/elsewhere';
  });
  const hidden = await f.register('hidden');
  await f.store.forget(hidden.id);
  await changeRun(f, 'other', raw => { raw.location = route('hidden'); });
  const { result } = await discover(f);
  const data = await readPage(result);
  assert.deepEqual(data.chats.map(c => c.id).sort(), ['final', 'initial', 'other']);
  const initial = data.chats.find(c => c.id === 'initial');
  assert.deepEqual(initial.projectIds, ['g-p-origin']);
  assert.equal(initial.unverified, true);
  assert.equal(data.chats.find(c => c.id === 'final').unverified, undefined);
  assert.equal(result.unverified, 1);
  const archive = await exportHistory({ stateDir: f.stateDir });
  assert.equal(archive.knownChats, 2);
});

test('plain URLs keep their exact boundaries when mixed with Markdown', () => {
  for (const url of [
    '/c/id-_x_', '/c/id-_x_?x=*/c/fake*', 'https://chatgpt.com/c/id-_x_#**/c/fake**',
    'https://chatgpt.com/c/id-_x_?next=_app_/c/fake'
  ]) {
    const text = '[a](/c/real) ' + url + ' https://other.invalid/_docs_/c/phantom\n\n    /c/indented';
    assert.deepEqual(links({ text }).chats.map(c => c.id).sort(), ['id-_x_', 'indented', 'real']);
  }
});

test('query fields are withheld before embedding either tracked or imported titles', async t => {
  const f = await fixture(t);
  const title = 'See https://example.invalid/docs ?sig=' + 'x'.repeat(16);
  const location = locationFromConversationUrl('https://chatgpt.com/c/first');
  await f.store.register({
    identity: identityFromOwnedLocation('profile-main', location), label: title, key: 'first', tags: [],
    target: { kind: 'owned-conversation', location }
  });
  await importZip(f, [{ ...record('second'), title: title.replace(' ?', '\t?') }]);
  const { result } = await discover(f);
  const data = await readPage(result);
  assert.equal(data.knownChats, 2);
  assert.ok(data.chats.every(c => !c.title));
  assert.ok(!(await fs.readFile(result.readerPath, 'utf8')).includes('x'.repeat(16)));
});

test('a snapshot belongs to one chat and agrees with every reference to its files', async t => {
  const f = await fixture(t);
  const source = await f.register('a');
  const live = await f.capture(source);
  await f.capture(source);
  await f.capture(await f.register('b'));
  const { renderTranscript } = await import('../transcript-contract.mjs');
  await saveRun(f, 'answer', { thread: 'a', text: renderTranscript(live.snapshot) });
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const text = await fs.readFile(manifestPath, 'utf8');
  assert.equal(readJson(text).listed.size, 2);
  for (const change of [
    (first, second) => { second.sources[0].snapshot = first; },
    (first, second) => { second.sources[0].snapshot.original = first.original; },
    (first, second, answer) => { answer.bytes++; },
    first => { first.capturedAt = '2026-02-29T00:00:00.000Z'; },
    first => { first.contentHash = 'a'.repeat(64); }
  ]) {
    const data = JSON.parse(text);
    const [a, b] = data.chats;
    const first = a.sources.find(s => s.kind === 'tracked').snapshot;
    const answer = a.sources.find(s => s.kind === 'run').answer;
    assert.deepEqual(first.text, answer);
    change(first, b, answer);
    assert.throws(() => readJson(JSON.stringify(data)), /Invalid archive/);
  }
});

test('attaching a final transcript cannot remove the initial link', async t => {
  const f = await fixture(t);
  const source = await f.register('final');
  const live = await f.capture(source);
  await changeRun(f, 'final', raw => {
    raw.location = locationFromConversationUrl('https://chatgpt.com/g/g-p-previous/c/initial');
  });
  const earlier = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  assert.equal(earlier.unverified, 1);
  const { createRunStore } = await import('../run-store.mjs');
  const store = createRunStore(f.stateDir);
  await store.load();
  await store.attachTranscript('final', {
    state: 'ready', liveSourceId: source.id, snapshotPath: live.file, snapshotHash: live.ref.hash,
    contentHash: live.ref.contentHash, providerMessageId: 'message-1'
  });
  const later = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  assert.deepEqual(later.chats, earlier.chats);
});

test('one Markdown destination cannot contribute a different URL from inside it', () => {
  const cases = [
    ['[one](/c/chat?x=(one)(/c/wrong))', ['chat']],
    ['[one](<https://chatgpt.com/c/chat?read /c/fake now>)', ['chat']],
    ['[one](<https://example.invalid/with /c/fake in url>)', []],
    ['[one](#(/c/wrong))', []],
    ['[one](/share/c(/c/wrong))', []],
    ['[one](/c/wrong.)', []],
    ['[one](/c/id\\_z)', ['id_z']],
    ['[one](/c/id&#95;z)', ['id_z']],
    ['[see /c/wrong?tags[]=topic plus /c/fake](/c/real)', ['real']],
    ['**https://chatgpt.com/c/other**', ['other']],
    ['/c/real?tag=[one](/c/wrong)', ['real']]
  ];
  const wrong = [];
  for (const [sample, expected] of cases) {
    const { chats } = links({ text: '[control](/c/control) ' + sample });
    if (chats.map(c => c.id).join(',') !== ['control', ...expected].join(',')) wrong.push(sample);
  }
  assert.deepEqual(wrong, []);
});

test('inline Markdown cannot turn a bare query into another destination', () => {
  const cases = [
    ['/c/real?tag=&#32;/c/wrong', ['real']],
    ['/c/real?tag=&quot;/c/wrong&quot;', ['real']],
    ['https://other.invalid/?q=&Tab;/c/fake', []],
    ['https://other.invalid/#`/c/fake`', []],
    ['/c/real?x=[a](/c/wrong)&y=[b](/c/second)', ['real']],
    ['**/c/real?tag=[one](/c/wrong)**', ['real']],
    ['"/c/real?tag=x"[next](/c/good)', ['real', 'good']],
    ['(/c/left),(/c/right)', ['left', 'right']],
    ['(/c/real): follow-up', ['real']]
  ];
  const failed = cases.filter(([sample, expected]) => {
    const result = links({ text: '[control](/c/control) ' + sample });
    return result.chats.map(c => c.id).join(',') !== ['control', ...expected].join(',');
  });
  assert.deepEqual(failed, []);
});

test('URL boundaries preserve code and adjacent links while excluding hidden text', () => {
  const cases = [
    ['https://other.invalid/a(b)?x=(/c/wrong)', []],
    ['https://other.invalid/a(b)?x=[one](/c/wrong)', []],
    ["https://other.invalid/?ref='/c/wrong'", []],
    ['[one](/c/a?x=1),(/c/b)', ['a', 'b']],
    ['[one](https://example.invalid/?x=1),(/c/b)', ['b']],
    ['https://other.invalid/path)(/c/wrong)', []],
    ['/c/real?x=[a](/c/wrong "title /c/fake")', ['real']],
    ['/c/real?tag=[a\n/c/fake](/c/wrong)', ['real']],
    ['<!-- /c/wrong -->', []],
    ['<i title="/c/ignored">https://chatgpt.com/c/b</i>', ['b']],
    ['`https://chatgpt.com/c/id-_x_`', ['id-_x_']],
    ['``/c/a /c/b``', ['a', 'b']],
    ['(/c/a?ref=x),(/c/b)', ['a', 'b']],
    ['(/c/a#x),(/c/b)', ['a', 'b']],
    ['(/c/a?next=(/c/wrong)),(/c/b)', ['a', 'b']]
  ];
  const failures = [];
  for (const prefix of ['', '[first](/c/control) ']) {
    const failed = cases.filter(([sample, expected]) => {
      const rows = links({ text: prefix + sample, uris: '/c/control' }).chats;
      return rows.map(c => c.id).join(',') !== ['control', ...expected].join(',');
    });
    failures.push(...failed.map(([sample]) => prefix + sample));
  }
  assert.deepEqual(failures, []);
});

test('unscoped shortcuts identify only unclaimed chats and never authorize an export', async t => {
  const f = await fixture(t);
  const u = id => 'https://chatgpt.com/c/' + id;
  const shortcut = id => ({ location: locationFromConversationUrl(u(id)), conversationUrl: u(id) });
  await f.store.forget((await f.register('forgotten')).id);
  await f.store.setEnabled((await f.register('disabled')).id, false);
  await f.register('elsewhere', 'work');
  await importZip(f, [record('other-import')], { profileScopeId: 'work' });
  await saveRun(f, 'work-run', { thread: 'other-run', scope: 'work' });
  await saveRun(f, 'prior', { thread: 'retained', archived: true });
  await saveRun(f, 'archived', { thread: 'hidden', archived: true });
  const items = {
    'private sentinel': { location: locationFromConversationUrl('https://chatgpt.com/g/g-p-notes/c/found?drop=yes') },
    another: shortcut('found'),
    other: { conversationUrl: u('link-only') },
    retained: shortcut('retained'),
    archivedElsewhere: { ...shortcut('hidden-label'), profileScopeId: 'work' },
    foreign: { ...shortcut('wrong-provider'), vendorId: 'gemini' },
    shared: { conversationUrl: 'https://chatgpt.com/share/shared' },
    conflict: { ...shortcut('conflicting'), conversationUrl: u('different') },
    dot: { ...shortcut('dot'), recipient: { kind: 'dot' } },
    invalid: { location: { kind: 'home' }, conversationUrl: u('stale') }
  };
  for (const id of ['forgotten', 'disabled', 'elsewhere', 'other-import', 'other-run']) items[id] = shortcut(id);
  await fs.writeFile(path.join(f.stateDir, 'projects.json'), JSON.stringify(items), { mode: 0o644 });
  const data = await readPage((await discover(f)).result);
  assert.deepEqual(data.chats.map(c => c.id).sort(), ['found', 'link-only', 'retained']);
  assert.equal(data.unverified, 3);
  assert.ok(data.chats.every(c => c.scopeInferred && c.unverified && !c.snapshot && !c.title));
  assert.deepEqual(data.chats.find(c => c.id === 'found').projectIds, ['g-p-notes']);
  const other = await readPage((await discover(f, '--profile-scope-id', 'work')).result);
  assert.deepEqual(other.chats.map(c => c.id).sort(), ['elsewhere', 'other-import', 'other-run']);
  assert.equal((await exportHistory({ stateDir: f.stateDir })).knownChats, 0);
});

test('shortcut changes before publication block a stale reader', async t => {
  const f = await fixture(t);
  const file = path.join(f.stateDir, 'projects.json');
  const save = () => fs.writeFile(file, JSON.stringify({ item: { conversationUrl: 'https://chatgpt.com/c/candidate' } }));
  await save();
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (name, ...args) => {
    if (name === file && ++reads === 2) await fs.writeFile(file, '{}');
    return open(name, ...args);
  });
  const result = await discoverHistory({ stateDir: f.stateDir });
  assert.equal(result.reason, 'source_changed');
  assert.deepEqual(await fs.readdir(path.join(f.stateDir, 'history-readers')), []);
  await save();
  assert.equal((await discoverHistory({ stateDir: f.stateDir })).unverified, 1);
});

test('a linked shortcut file cannot introduce a chat', async t => {
  const f = await fixture(t);
  const source = path.join(f.stateDir, 'elsewhere.json');
  await fs.writeFile(source, JSON.stringify({ item: { conversationUrl: 'https://chatgpt.com/c/candidate' } }));
  await fs.symlink(source, path.join(f.stateDir, 'projects.json'));
  assert.equal((await discover(f)).result.status, 'failed');
  assert.equal((await exportHistory({ stateDir: f.stateDir })).status, 'empty');
});

test('visible links after block markup in a text list are still discoverable', () => {
  const samples = [
    '<p title="/c/wrong"> https://chatgpt.com/c/a </p>',
    '<hr>\nhttps://chatgpt.com/c/a',
    '<!-- /c/wrong --> /c/a',
    '<div>\n[chat](/c/a)\n</div>',
    '<script> /c/wrong </script>\n/c/a',
    '<style> /c/wrong </style>\n/c/a'
  ];
  const failed = samples.filter(text => {
    const found = links({ text, uris: '/c/control' }).chats;
    return found.map(c => c.id).join(',') !== 'control,a';
  });
  assert.deepEqual(failed, []);
});

test('saved tab destinations respect untracked profile evidence', async t => {
  const f = await fixture(t);
  const address = id => 'https://chatgpt.com/c/' + id;
  const shortcuts = { control: { conversationUrl: address('control') } };
  for (const [id, scope] of [['local', 'profile-main'], ['other', 'work']]) {
    const conversationUrl = address(id);
    const identity = identityFromOwnedLocation(scope, locationFromConversationUrl(conversationUrl));
    await f.store.recordMutationStart(identity, { expectedDocumentUrl: conversationUrl });
    await f.store.resolveMutationState(identity);
    shortcuts[id] = { conversationUrl };
  }
  await fs.writeFile(path.join(f.stateDir, 'projects.json'), JSON.stringify(shortcuts));
  const data = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  assert.deepEqual(data.chats.map(c => c.id).sort(), ['control', 'local']);
  assert.equal(data.unverified, 2);
  assert.equal((await exportHistory({ stateDir: f.stateDir })).status, 'empty');
});

test('comments spanning a blank line cannot contribute chat IDs', () => {
  const text = '<div><!-- /c/wrong\n\n--> /c/real</div>';
  assert.deepEqual(links({ text }).chats.map(c => c.id), ['real']);
});

test('unscoped links respect saved file ownership and untracked sends in other profiles', async t => {
  const f = await fixture(t);
  const url = id => 'https://chatgpt.com/c/' + id;
  const identity = id => identityFromOwnedLocation('work', locationFromConversationUrl(url(id)));
  const source = { identity: identity('saved-file') };
  const bytes = Buffer.from('test');
  await registerFile(f, source, attachment(source, 0, bytes.length), bytes);
  await f.store.recordMutationStart(identity('sent'), { expectedDocumentUrl: url('sent') });
  await f.store.resolveMutationState(identity('sent'));
  for (const id of ['sent', 'control']) {
    await changeRun(f, id, raw => {
      raw.kind = 'send';
      raw.logicalRequest.kind = 'send';
      delete raw.completionReceipt;
    });
  }
  await fs.writeFile(path.join(f.stateDir, 'projects.json'), JSON.stringify({ saved: { conversationUrl: url('saved-file') } }));
  const page = await readPage(await discoverHistory({ stateDir: f.stateDir }));
  assert.deepEqual(page.chats.map(c => c.id), ['control']);
});

test('a comment opener in literal code cannot hide later chat links', () => {
  const cases = [
    ['[Why /c/wrong and `<!--`?](https://chatgpt.com/c/real)\n\nhttps://chatgpt.com/c/other', ['real', 'other']],
    ['Use `<!--` to comment out a link.\n\n[good](/c/good)', ['good']],
    ['Use `<!--`.\n\n[good](/c/good)\n\nEnd with `-->`.', ['good']],
    ['```\n<!--\n```\n/c/visible', ['visible']],
    ['<div><!-- /c/wrong\n\n/c/hidden\n\n--> /c/real</div>', ['real']],
    ['<!-- /c/ignored\n\n /c/hidden -->\n/c/visible', ['visible']]
  ];
  const failed = cases.filter(([text, expected]) => {
    const ids = links({ text, uris: '/c/control' }).chats.slice(1).map(c => c.id);
    return ids.join(',') !== expected.join(',');
  });
  assert.deepEqual(failed, []);
});

test('reference definitions and indentation inside HTML comments cannot change other links', () => {
  const cases = [
    ['[Meeting][notes]\n\n<div><!-- archived\n\n[notes]: /c/old\n\n--></div>\n\n[notes]: /c/current', ['current']],
    ['[first](/c/first) <!--\n\n[id]: /c/hidden\n\n-->\n\n[second][id]\n\n[id]: /c/real', ['first', 'real']],
    ['First <!--\n\n    -->\n\n/c/good', ['good']],
    ['<div><!-- /c/hidden\n\n    -->\nhttps://chatgpt.com/c/good</div>', ['good']],
    ['<div><!-- <script>\n\n/c/hidden\n\n--> /c/real</div>', ['real']],
    ['[first](/c/first) <!--\n\n    -->\n\n[good](/c/good)', ['first', 'good']]
  ];
  const failed = cases.filter(([text, expected]) => {
    const ids = links({ text, uris: '/c/control' }).chats.slice(1).map(c => c.id);
    return ids.join(',') !== expected.join(',');
  });
  assert.deepEqual(failed, []);
});

test('literal openers and leading spaces cannot turn a link label into an address', () => {
  const cases = [
    ['[Why /c/wrong <!-- syntax](/c/real)', ['real']],
    ['~~~html\n<!--\n~~~\n\n[good](/c/good)', ['good']],
    ['    <!--\n\nhttps://chatgpt.com/c/good', ['good']],
    ['  <!-- done --> [title /c/wrong and notes](/c/real)', ['real']],
    ['  <!-- done --> [title /c/wrong and notes][link]\n\n[link]: /c/real', ['real']],
    ['~~~html\n<!--\n~~~\n\n[good](/c/good)\n\n<!-- /c/hidden -->', ['good']],
    ['    <!--\n\n[visible](/c/good)\n\n<!-- /c/hidden -->', ['good']],
    ['[first](/c/good)\n\n<!-- /c/hidden', ['good']]
  ];
  const failed = cases.filter(([text, expected]) => {
    const ids = links({ text, uris: '/c/control' }).chats.slice(1).map(c => c.id);
    return ids.join(',') !== expected.join(',');
  });
  assert.deepEqual(failed, []);
});

test('an HTML comment beside a wrapped label cannot supply a destination', () => {
  const cases = [
    ['<!-- a --> [title /c/wrong and\nnotes](/c/real)', ['real']],
    ['<!-- a --> [title /c/wrong and\nnotes][ref]\n\n[ref]: /c/real', ['real']],
    ['<p title="<!-- syntax"> /c/real </p>\n<!-- /c/hidden -->', ['real']],
    ['<div title="<!--"> /c/real </div>\n\n<!-- /c/hidden -->', ['real']],
    ['[good](/c/real)\n\n<div><!-- /c/hidden', ['real']],
    ['/c/one<!-- removed -->/c/two', ['one', 'two']]
  ];
  const failed = cases.filter(([text, expected]) => {
    const ids = links({ text, uris: '/c/control' }).chats.slice(1).map(c => c.id);
    return ids.join(',') !== expected.join(',');
  });
  assert.deepEqual(failed, []);
});

test('a standalone comment keeps the next reference definition separate', () => {
  const label = '[Notes https://chatgpt.com/c/wrong about meetings][meeting]';
  const ref = '[meeting]: https://chatgpt.com/c/real';
  const examples = [
    [label, '', '<!-- references -->', ref],
    ['  <!-- references -->  ', ref, '', label],
    ['- ' + label, '', '<!-- first --> <!-- second -->', ref]
  ];
  const failed = [];
  for (const lines of examples) {
    for (const newline of ['\n', '\r\n']) {
      const text = lines.join(newline);
      const ids = links({ text }).chats.map(c => c.id);
      if (ids.join(',') !== 'real') failed.push(text);
    }
  }
  assert.deepEqual(failed, []);
});

test('a comment after a list marker cannot indent its link into a code block', () => {
  for (const marker of ['- ', '1. ', '  - ', '> - ']) {
    const text = marker + '<!-- note -->   [title /c/wrong and notes](/c/real)';
    assert.deepEqual(links({ text }).chats.map(c => c.id), ['real']);
  }
});

test('archive Project links survive a detached list without promoting a destination', async t => {
  const f = await fixture(t);
  const project = 'g-p-' + 'a'.repeat(32);
  const other = 'g-p-' + 'b'.repeat(32);
  await importZip(f, [{ ...record('imported'), project_id: project }]);
  for (const [id, value] of [['one', project], ['two', project], ['three', other]]) {
    const { file } = await saveRun(f, id, { thread: 'moved' });
    const row = JSON.parse(await fs.readFile(file));
    row.completionReceipt.conversationUrl = 'https://chatgpt.com/g/' + value + '-name/c/moved';
    await fs.writeFile(file, JSON.stringify(row));
  }
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const manifest = readJson(await fs.readFile(manifestPath, 'utf8'));
  const list = combine(null, [manifest]);
  assert.deepEqual(reader.listProjects(list).map(p => [p.id, p.knownChats, p.tentative, p.conflicts]),
    [[project, 2, 2, 1], [other, 1, 1, 1]]);
  assert.ok(list.chats.every(c => c.chatUrl === 'https://chatgpt.com/c/' + c.id));
  const saved = reader.projectList(list, project);
  const restored = combine(null, [readJson(JSON.stringify(saved))]);
  assert.equal(reader.listProjects(restored).find(p => p.id === project).tentative, 2);
  assert.equal(restored.compared, false);
  const link = links({ text: '/g/' + project + '/c/imported' });
  for (const batches of [[manifest, link], [link, manifest]]) {
    const supported = combine(null, batches);
    const chat = supported.chats.find(c => c.id === 'imported');
    assert.deepEqual(chat.tentativeProjectIds, []);
    assert.equal(chat.chatUrl, 'https://chatgpt.com/g/' + project + '/c/imported');
    assert.equal(reader.listProjects(supported).find(p => p.id === project).tentative, 1);
  }
  assert.throws(() => combine({ profileScopeId: 'work', chats: [] }, [manifest]), /different profile/);
});

test('archive Project links reject malformed IDs and unsupported source kinds', async t => {
  const f = await fixture(t);
  await f.capture(await f.register());
  await saveRun(f, 'one');
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const data = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const byKind = kind => data.chats[0].sources.find(source => source.kind === kind);
  assert.deepEqual(combine(null, [readJson(JSON.stringify(data))]).projects, []);
  for (const value of [null, ['g-p-fake'], 'g-custom', 'g-p-test?query', 'g-p-test/c/elsewhere']) {
    byKind('run').project = value;
    assert.throws(() => readJson(JSON.stringify(data)), /Invalid archive/);
  }
  delete byKind('run').project;
  byKind('tracked').project = 'g-p-test';
  assert.throws(() => readJson(JSON.stringify(data)), /Invalid archive/);
});

test('archive Project links on imports require a raw record and a provider Project ID', async t => {
  const { encode, parseManifest } = await import('../history-export-contract.mjs');
  const f = await fixture(t);
  const project = 'g-p-' + 'e'.repeat(32);
  await importZip(f, [{ ...record('linked'), project_id: project }]);
  const { manifestPath } = await exportHistory({ stateDir: f.stateDir });
  const data = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const source = data.chats[0].sources.find(s => s.kind === 'import');
  assert.equal(source.project, project);
  const rejects = () => {
    assert.throws(() => readJson(JSON.stringify(data)), /Invalid archive/);
    assert.throws(() => parseManifest(encode(data)), /invalid_project/);
  };
  source.project = 'g-p-unknown';
  rejects();
  delete source.project;
  source.raw = { reason: 'withheld' };
  data.counts.rawRecords--;
  data.counts.gaps++;
  assert.ok(parseManifest(encode(data)));
  assert.deepEqual(combine(null, [readJson(JSON.stringify(data))]).projects, []);
  source.project = project;
  rejects();
});
