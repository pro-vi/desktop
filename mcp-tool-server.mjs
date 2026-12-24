import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { getParseErrorMessage, safeParseAsync } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import { ensureDesktopRunning, requestJson } from './mcp-lib.mjs';
import { resolveMcpToolProfile } from './mcp-tool-profile.mjs';
import { MCP_TOOLS } from './mcp-tools.mjs';
import { defaultStateDir } from './state.mjs';

// Converting the argument schemas is the slow part of a client's start, so each
// distinct set of tools is converted once per process.
const listReplies = new Map();

function toolList(enabledTools) {
  const names = [...MCP_TOOLS.keys()].filter((name) => enabledTools.has(name));
  const key = names.join();
  if (!listReplies.has(key)) {
    listReplies.set(key, {
      tools: names.map((name) => {
        const { description, inputSchema } = MCP_TOOLS.get(name);
        return {
          name,
          description: typeof description === 'function' ? description(enabledTools) : description,
          inputSchema: toJsonSchemaCompat(inputSchema, { strictUnions: true, pipeStrategy: 'input' }),
          execution: { taskSupport: 'forbidden' }
        };
      })
    });
  }
  return listReplies.get(key);
}

const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true });

// One client's view of the tools. client = { folder, argv, env }: where its
// relative paths start, its start options and its environment. One process can
// serve clients that differ in all three, so nothing behind this function may
// read the process's own.
//
// The SDK's McpServer keeps its own copy of every tool, so this uses the Server
// underneath it, and answers as McpServer does in SDK 1.32.3.
export function createToolServer(client) {
  const { argv, env } = client;
  const enabledTools = new Set(resolveMcpToolProfile({ argv, env }).tools);
  const server = new Server(
    { name: 'agentify-desktop', version: '0.1.0' },
    { capabilities: { tools: { listChanged: true } } }
  );

  function callerFor(signal) {
    // Every request ends with the call. It can have a limit of its own as well.
    const within = (limit) => (limit ? AbortSignal.any([signal, limit]) : signal);
    return {
      get folder() { return client.folder; },
      signal,
      async connect({ signal: limit } = {}) {
        const stateDir = defaultStateDir(env);
        const conn = await ensureDesktopRunning({
          stateDir: path.isAbsolute(stateDir) ? stateDir : path.resolve(client.folder, stateDir),
          env,
          showTabs: argv.includes('--show-tabs'),
          signal: within(limit)
        });
        return {
          request: ({ signal: requestLimit, ...request }) =>
            requestJson({ ...conn, ...request, signal: within(requestLimit) })
        };
      }
    };
  }

  server.setRequestHandler(ListToolsRequestSchema, () => toolList(enabledTools));

  server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: given } }, { signal }) => {
    try {
      const tool = enabledTools.has(name) && MCP_TOOLS.get(name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
      const input = await safeParseAsync(tool.inputSchema, given ?? {});
      if (!input.success) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Input validation error: Invalid arguments for tool ${name}: ${getParseErrorMessage(input.error)}`
        );
      }
      return await tool.handler(input.data, callerFor(signal));
    } catch (error) {
      return errorResult(error instanceof Error ? error.message : String(error));
    }
  });

  return server;
}
