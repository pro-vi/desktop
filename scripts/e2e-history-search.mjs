// Uses a synthetic library. The semantic comparison needs the local model
// and the offline token counter described in docs/token-cost-paths.md.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTranscriptQueryService } from '../transcript-query-service.mjs';
import { hash, historyFixture } from '../tests/fixtures/history.mjs';
import { countTokens, offlineCli } from './e2e-history-export.mjs';

const input = await fs.readFile(new URL('../tests/fixtures/history-search.json', import.meta.url));
assert.equal(hash(input), '68352e5f0440e82a6535eee5b217c4f7cf99144fd045237cfca322a8f2aefd21');
const { passages, queries } = JSON.parse(input);
const byText = new Map(passages.map(item => [item.text, item.id]));
assert.equal(byText.size, 40);
assert.equal(queries.length, 32);
const launcher = fileURLToPath(new URL('../bin/agentify-desktop.mjs', import.meta.url));
const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'history-questions-'));

function model(args, text = '') {
  const result = spawnSync(process.execPath, [launcher, ...args], {
    env: { HOME: os.homedir(), PATH: process.env.PATH, AGENTIFY_DESKTOP_STATE_DIR: stateDir },
    input: text, encoding: 'utf8', timeout: 120_000
  });
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function score(rows) {
  const tokens = countTokens(rows.map(r => r.json));
  assert.ok(Math.max(...tokens) <= 512);
  const stats = {};
  for (const { mode, question, ids } of rows) {
    const group = stats[mode] ??= { tokens: 0, maximum: 0 };
    const count = tokens.shift();
    group.tokens += count;
    group.maximum = Math.max(group.maximum, count);
    const key = question.language + '-' + question.kind;
    const s = group[key] ??= { questions: 0, returned: 0, first: 0, top3: 0 };
    s.questions++;
    if (ids.length) s.returned++;
    if (question.expected && ids[0] === question.expected) s.first++;
    if (ids.includes(question.expected)) s.top3++;
  }
  return stats;
}

try {
  const f = historyFixture(stateDir);
  await f.capture(await f.register(), passages.map(p => p.text));
  const service = createTranscriptQueryService(f);
  const copy = await offlineCli(stateDir);
  assert.equal(copy.code, 0);
  const made = await offlineCli(stateDir, { args: ['index-history', copy.result.manifestPath] });
  assert.equal(made.code, 0);
  const { indexPath } = made.result;
  const build = model(['embed-history', indexPath]);
  assert.equal(build.embedded, 40);
  const repeated = model(['embed-history', indexPath]);
  assert.equal(repeated.embedded, 0);
  const rows = [];
  for (const question of queries) {
    // Literal cases supply a quoted phrase. Give every method that phrase.
    const search = question.kind === 'literal' ? /“(.+?)”/.exec(question.text)[1] : question.text;
    const result = await service.query({ scope: 'saved', search, limit: 3, previewChars: 160 });
    assert.equal(result.coverage.checked, 1);
    const ids = result.turns.map(t => byText.get(t.text));
    assert.ok(ids.every(Boolean));
    rows.push({ question, mode: 'saved', ids, json: JSON.stringify(result) });
    const args = ['search-history', indexPath, '--limit', '3', '--preview', '160'];
    const exact = await offlineCli(stateDir, { args, query: search, denyWrite: true });
    assert.equal(exact.code, 0);
    const ranked = model([...args, '--meaning'], search);
    for (const [mode, response] of [['exact', exact.result], ['meaning', ranked]]) {
      const hits = response.hits.map(hit => {
        const id = byText.get(hit.preview);
        assert.ok(id);
        assert.equal(hit.match === 'candidate', !hit.preview.toLowerCase().includes(search.toLowerCase()));
        return id;
      });
      if (mode === 'exact') assert.deepEqual(hits, ids);
      if (question.kind === 'literal') assert.equal(hits[0], question.expected);
      rows.push({ question, mode, ids: hits, json: JSON.stringify(response) });
    }
  }
  // Insert a long text ahead of the original passages. All their text
  // numbers change. A reused vector must still lead to the same passage.
  const long = '星空🔭 '.repeat(600) + 'A blue umbrella.';
  await f.capture(await f.register('earlier'), [long]);
  const updated = await offlineCli(stateDir);
  assert.equal(updated.code, 0);
  const fresh = await offlineCli(stateDir, { args: ['index-history', updated.result.manifestPath] });
  assert.equal(fresh.code, 0);
  const next = fresh.result.indexPath;
  const reused = model(['embed-history', next, '--reuse', indexPath]);
  assert.equal(reused.reused, 40);
  assert.equal(reused.embedded, 1);
  assert.ok(reused.passages > build.passages + 1);
  const original = rows.find(r => r.mode === 'meaning' && r.question.kind === 'paraphrase');
  const found = model(['search-history', next, '--meaning', '--chat', 'thread', '--limit', '3', '--preview', '160'],
    original.question.text);
  assert.deepEqual(found.hits.map(h => byText.get(h.preview)), original.ids);
  const tail = model(['search-history', next, '--meaning', '--chat', 'earlier'], 'rain gear in a shade of blue');
  const [hit] = tail.hits;
  assert.equal(hit.match, 'candidate');
  assert.ok(hit.start > 0 && hit.end === long.length);
  const passage = await offlineCli(stateDir, {
    args: ['read-history', next, String(hit.hit), '--start', String(hit.start)], denyWrite: true
  });
  assert.equal(passage.code, 0);
  assert.equal(passage.result.text, long.slice(hit.start));
  console.log(JSON.stringify({ build, repeated, reused, scores: score(rows) }, null, 2));
} finally {
  await fs.rm(stateDir, { recursive: true, force: true });
}
