import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

import { callChecks } from './fixtures/mcp-connector/calls.mjs';
import { runCheck } from './fixtures/mcp-connector/check.mjs';
import { CONNECTOR, patched, START } from './fixtures/mcp-connector/checkout.mjs';
import { connectorChecks, SILENT } from './fixtures/mcp-connector/connector.mjs';
import { startChecks } from './fixtures/mcp-connector/start.mjs';

// Each check runs in a throwaway checkout with a server of its own. `npm run
// test:mcp-defects` plants, for each one, the defects that must make it fail.
describe('the connector and its shared server', { concurrency: 4, skip: process.platform === 'win32' }, () => {
  for (const check of [...callChecks, ...connectorChecks]) {
    it(check.name, { skip: check.skip }, () => runCheck(check));
  }
});

it('both Perl files can be run, and compile without a warning', { skip: process.platform === 'win32' }, () => {
  const source = (file) => path.join(import.meta.dirname, '..', file);
  const connector = fs.readFileSync(source(CONNECTOR), 'utf8');
  for (const file of [CONNECTOR, START]) {
    fs.accessSync(source(file), fs.constants.X_OK);
    // Without the line that would hide the connector's warnings from this too.
    const text = fs.readFileSync(source(file), 'utf8').replace(SILENT, '');
    const { stderr, status } = spawnSync('/usr/bin/perl', ['-wc'], { input: text, encoding: 'utf8' });
    assert.deepEqual([stderr, status], ['- syntax OK\n', 0], file);
  }
  assert.ok(connector.includes(SILENT));
  // Any other module would more than double the memory of every session's connector.
  assert.deepEqual(connector.match(/^\s*(use|require)\b.*$/gm), ['use strict;']);
});

// The stand-in names a version that the client then uses with the next server.
it('the stand-in agrees only to protocol versions that servers know', () => {
  const source = fs.readFileSync(path.join(import.meta.dirname, '..', START), 'utf8');
  const versions = /=~ \/\^\((\d{4}[\d|-]+)\)\\z\//.exec(source)[1].split('|');
  assert.ok(versions.length > 2);
  assert.deepEqual(versions.filter((version) => !SUPPORTED_PROTOCOL_VERSIONS.includes(version)), []);
});

it('each check has a planted defect, and each defect still fits the code', () => {
  for (const { name, options, defects } of [...callChecks, ...connectorChecks, ...startChecks]) {
    assert.ok(defects.length, name);
    for (const [, patches] of defects) patched({ ...options, patches: [...(options.patches ?? []), ...patches] });
  }
});
