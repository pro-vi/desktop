import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { getParseErrorMessage, safeParseAsync } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import { ensureDesktopRunning, requestJson } from './mcp-lib.mjs';
import { resolveMcpToolProfile } from './mcp-tool-profile.mjs';
import { MCP_TOOLS } from './mcp-tools.mjs';
import { defaultStateDir } from './state.mjs';

// Converting the argument schemas costs far more than the rest of adding a
// client, so each distinct set of tools is converted once per process.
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

const SERVER_STOPPED = 'The shared Agentify MCP server restarted during this call. A run it started goes on: find it with agentify_list_runs. Repeat a wait.';

// Answers a call that is still running when `stop` aborts. The call is raced,
// not aborted, because a handler would put its own words on an aborted request.
async function answerBeforeStop(stop, call) {
  if (!stop) return call();
  if (stop.aborted) return errorResult(SERVER_STOPPED);
  let onStop;
  const stopped = new Promise((resolve) => { onStop = () => resolve(errorResult(SERVER_STOPPED)); });
  stop.addEventListener('abort', onStop, { once: true });
  try {
    return await Promise.race([call(), stopped]);
  } finally {
    stop.removeEventListener('abort', onStop);
  }
}

// One client's view of the tools. client = { folder, argv, env }: where its
// relative paths start, its start options and its environment. One process can
// serve clients that differ in all three, so nothing behind this function may
// take a folder, an option or an AGENTIFY_* variable from the process. `stop`
// is an AbortSignal that a shared process aborts before it exits.
//
// The SDK's McpServer keeps its own copy of every tool, so this uses the Server
// underneath it, and answers as McpServer does in SDK 1.32.3.
export function createToolServer(client, { stop } = {}) {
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
          folder: () => client.folder,
          showTabs: argv.includes('--show-tabs'),
          signal: within(limit)
        });
        return {
          request: async ({ signal: requestLimit, ...request }) => {
            // The caller has been told that the call ended: it must send nothing more.
            stop?.throwIfAborted();
            return await requestJson({ ...conn, ...request, signal: within(requestLimit) });
          }
        };
      }
    };
  }

  server.setRequestHandler(ListToolsRequestSchema, () => toolList(enabledTools));

  async function callTool({ name, arguments: given }, signal) {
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
  }

  server.setRequestHandler(CallToolRequestSchema, ({ params }, { signal }) =>
    answerBeforeStop(stop, () => callTool(params, signal)));

  return server;
}
