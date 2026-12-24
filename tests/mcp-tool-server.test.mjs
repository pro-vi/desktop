import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';

import { MCP_TOOL_PROFILE_NAMES } from '../mcp-tool-profile.mjs';

const serverPath = fileURLToPath(new URL('../mcp-server.mjs', import.meta.url));
const recordedLists = new URL('./fixtures/mcp-tools-list.json', import.meta.url);

async function connectClient(t, transport) {
  const client = new Client({ name: 'tool-server-test', version: '1.0.0' }, { capabilities: {} });
  t.after(() => client.close());
  await client.connect(transport);
  return client;
}

// ResultSchema keeps every field, where client.listTools() drops unknown ones.
const listTools = async (client) => (await client.request({ method: 'tools/list' }, ResultSchema)).tools;

// Every tool once, as the full profile lists it. A profile's list then names
// its tools, and holds a whole definition only where it differs from that.
function compactLists(lists) {
  const definitions = Object.fromEntries(lists.full.map((tool) => [tool.name, tool]));
  return {
    definitions,
    lists: Object.fromEntries(Object.entries(lists).map(([profile, tools]) => [
      profile,
      tools.map((tool) => (isDeepStrictEqual(tool, definitions[tool.name]) ? tool.name : tool))
    ]))
  };
}

function oneEntryPerLine(object) {
  const lines = Object.entries(object).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  return `{\n${lines.join(',\n')}\n}`;
}

// A change to a tool's description or arguments changes what every agent
// reads. When it is meant, record the lists again and review their diff:
// RECORD_MCP_TOOLS_LIST=1 node --test tests/mcp-tool-server.test.mjs
test('mcp-server.mjs lists the recorded tools for each profile and for mixed ones', async (t) => {
  const profiles = [...MCP_TOOL_PROFILE_NAMES, 'core,library', 'operations,library'];
  const compact = compactLists(Object.fromEntries(await Promise.all(profiles.map(async (profile) => {
    const client = await connectClient(t, new StdioClientTransport({
      command: process.execPath, args: [serverPath, '--tool-profile', profile], stderr: 'ignore'
    }));
    return [profile, await listTools(client)];
  }))));
  if (process.env.RECORD_MCP_TOOLS_LIST) {
    await fs.writeFile(recordedLists, `{"definitions": ${oneEntryPerLine(compact.definitions)},\n"lists": ${oneEntryPerLine(compact.lists)}}\n`);
  }
  assert.deepEqual(compact, JSON.parse(await fs.readFile(recordedLists, 'utf8')));
});
