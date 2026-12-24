import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

for (const preloadFile of ['preload.cjs', 'preload.mjs']) {
  test(`preload surface: ${preloadFile} exposes the tab and state APIs`, async () => {
    const src = await fs.readFile(path.join(__dirname, '..', 'ui', preloadFile), 'utf8');
    assert.ok(src.includes('createTab:'), 'expected desktop tab API');
    assert.ok(src.includes("ipcRenderer.invoke('agentify:getState')"), 'expected compatibility-bearing state IPC');
  });
}

test('preload surface: preload.cjs and preload.mjs expose the same desktop API keys', async () => {
  const cjs = await fs.readFile(path.join(__dirname, '..', 'ui', 'preload.cjs'), 'utf8');
  const mjs = await fs.readFile(path.join(__dirname, '..', 'ui', 'preload.mjs'), 'utf8');

  const extractKeys = (src) =>
    Array.from(src.matchAll(/^\s{2}([a-zA-Z0-9_]+):/gm))
      .map((match) => match[1])
      .sort();

  assert.deepEqual(extractKeys(mjs), extractKeys(cjs));
});

test('preload surface: the channels each preload script invokes are the ones main.mjs handles', async () => {
  const channels = async (file, call) => {
    const source = await fs.readFile(path.join(__dirname, '..', file), 'utf8');
    return [...source.matchAll(call)].map(([, channel]) => channel).sort();
  };
  const handled = await channels('main.mjs', /^\s*ipcMain\.handle\(\s*'([^']+)'/gm);
  for (const preloadFile of ['preload.cjs', 'preload.mjs']) {
    assert.deepEqual(await channels(`ui/${preloadFile}`, /\bipcRenderer\.invoke\(\s*'([^']+)'/g), handled, preloadFile);
  }
});
