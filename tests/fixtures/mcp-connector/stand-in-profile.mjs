// Stands in for mcp-tool-profile.mjs in a throwaway checkout.
import { event, MCP_TOOLS } from './mcp-tools.mjs';

const RUN_TOOLS = ['agentify_list_runs', 'agentify_wait_run'];

export function resolveMcpToolProfile({ argv, env }) {
  event('opened', { argv, env: Object.keys(env) });
  const tools = [...MCP_TOOLS.keys()];
  return { tools: argv.includes('without-runs') ? tools.filter((name) => !RUN_TOOLS.includes(name)) : tools };
}
