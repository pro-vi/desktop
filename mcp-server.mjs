#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { resolveMcpToolProfile } from './mcp-tool-profile.mjs';
import { createToolServer } from './mcp-tool-server.mjs';

const argv = process.argv.slice(2);
const { profiles, tools } = resolveMcpToolProfile({ argv });
const server = createToolServer({
  // Read when a relative path needs it: a session can start in a folder that
  // has been deleted, and its other calls work.
  get folder() { return process.cwd(); },
  argv,
  env: process.env
});

async function main() {
  // Past its limit (10 MiB by default in SDK 1.32.3) the transport closes and ends
  // this server. No limit is needed: the peer started this process, and the app
  // refuses large bodies.
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: Infinity });
  await server.connect(transport);
  console.error(`agentify-desktop MCP server running on stdio (profiles=${profiles.join(',')}; tools=${tools.length})`);
}

main().catch((e) => {
  console.error('agentify-desktop MCP fatal:', e);
  process.exit(1);
});
