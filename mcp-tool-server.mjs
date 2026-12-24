import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { getParseErrorMessage, safeParseAsync } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';

import { ensureDesktopRunning, requestJson, requestUnlessHung, silentMinutes } from './mcp-lib.mjs';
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

export const errorResult = (text) => ({ content: [{ type: 'text', text }], isError: true });

// The SDK object that answers one client. McpServer keeps its own copy of every
// tool, so this is the Server underneath it, and the handlers below answer as
// McpServer does in SDK 1.32.3.
export const newServer = () => new Server(
  { name: 'agentify-desktop', version: '0.1.0' },
  { capabilities: { tools: { listChanged: true } } }
);

// One client's view of the tools. client = { folder, argv, env }: where its
// relative paths start, its start options and its environment. One process can
// serve clients that differ in all three, so nothing behind this function may
// take a folder, an option or an AGENTIFY_* variable from the process.
//
// A shared process also passes:
//   stop                      an AbortSignal it aborts before it exits; no call
//                             sends the app anything after that
//   onRun(requestId, runId)   hears which run a call started or waits for
//   onCall(tool)              hears that a call to a tool began. What it returns
//                             is called when the call has ended, with the error
//                             if it threw one, or { name: 'cancelled' } if it
//                             ended because its client cancelled it or left. That
//                             can be long after the client left
export function createToolServer(client, { stop, onRun, onCall } = {}) {
  const { argv, env } = client;
  const enabledTools = new Set(resolveMcpToolProfile({ argv, env }).tools);
  const server = newServer();

  function callerFor(cancelled, requestId, tool, args) {
    const limitMs = tool.limitMs(args);
    let signal = cancelled;
    // Every request ends with the call. It can have a limit of its own as well.
    const within = (limit) => (limit ? AbortSignal.any([signal, limit]) : signal);
    return {
      get folder() { return client.folder; },
      get signal() { return signal; },
      run: (runId) => onRun?.(requestId, runId),
      async connect({ signal: limit } = {}) {
        // The app may start in another folder than the caller's.
        const inFolder = (file) => (path.isAbsolute(file) ? file : path.resolve(client.folder, file));
        const chrome = env.AGENTIFY_DESKTOP_CHROME_BIN;    // a bare name is looked up on the PATH
        const conn = await ensureDesktopRunning({
          stateDir: inFolder(defaultStateDir(env)),
          env: chrome?.includes('/') ? { ...env, AGENTIFY_DESKTOP_CHROME_BIN: inFolder(chrome) } : env,
          showTabs: argv.includes('--show-tabs'),
          signal: within(limit)
        });
        return {
          request: async ({ signal: requestLimit, ...request }) => {
            // The client is being told that the call ended, so nothing more may be sent.
            stop?.throwIfAborted();
            signal.throwIfAborted();
            if (tool.finishAfterCancel) signal = new AbortController().signal;
            const options = { ...conn, ...request, signal: within(requestLimit) };
            return await (limitMs ? requestUnlessHung(requestJson, { ...options, limitMs }) : requestJson(options));
          }
        };
      }
    };
  }

  server.setRequestHandler(ListToolsRequestSchema, () => toolList(enabledTools));

  server.setRequestHandler(CallToolRequestSchema, async ({ params: { name, arguments: given } }, { signal, requestId }) => {
    let ended;
    let caller;
    try {
      const tool = enabledTools.has(name) && MCP_TOOLS.get(name);
      if (!tool) throw new McpError(ErrorCode.InvalidParams, `Tool ${name} not found`);
      ended = onCall?.(name);
      const input = await safeParseAsync(tool.inputSchema, given ?? {});
      if (!input.success) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Input validation error: Invalid arguments for tool ${name}: ${getParseErrorMessage(input.error)}`
        );
      }
      caller = callerFor(signal, requestId, tool, input.data);
      const result = await tool.handler(input.data, caller);
      ended?.();
      return result;
    } catch (error) {
      ended?.(caller?.signal.aborted && !stop?.aborted ? { name: 'cancelled' } : error);
      const minutes = silentMinutes(error);
      if (minutes) return errorResult(`Agentify Desktop did not answer within ${minutes} min. A tab may be hung, or busy with a run. The app may still finish this call.`);
      return errorResult(error instanceof Error ? error.message : String(error));
    }
  });

  return server;
}
