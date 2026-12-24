import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, '..');

test('package manifest exposes the desktop bin under its gui and mcp command names', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

  assert.equal(manifest.bin?.['agentify-desktop'], 'bin/agentify-desktop.mjs');
  assert.equal(manifest.bin?.['agentify-desktop-gui'], 'bin/agentify-desktop.mjs');
  assert.equal(manifest.bin?.['agentify-desktop-mcp'], 'bin/agentify-desktop.mjs');
});

test('npm run mcp:stop runs the start script that the connector runs', async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const connector = await fs.readFile(path.join(root, 'bin', 'agentify-mcp'), 'utf8');

  assert.equal(manifest.scripts['mcp:stop'], 'bin/agentify-mcp-start stop');
  assert.ok(connector.includes('exec "$self-start"'));
});

test('desktop bin dispatches gui and mcp modes', async () => {
  const bin = await fs.readFile(path.join(root, 'bin', 'agentify-desktop.mjs'), 'utf8');

  assert.ok(bin.startsWith('#!/usr/bin/env node'));
  assert.ok(bin.includes("first === 'mcp'"));
  assert.ok(bin.includes("first === 'gui'"));
  assert.ok(bin.includes("'mcp-server.mjs'"));
  assert.ok(bin.includes("'electron'"));
});
