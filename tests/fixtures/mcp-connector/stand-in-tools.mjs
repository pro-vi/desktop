// Stands in for mcp-tools.mjs in a throwaway checkout: tools that make visible
// what a server did. They write to its folder, which is where a server runs.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';

import { z } from 'zod';

const boot = crypto.randomUUID();

export function event(name, more) {
  // The folder can be gone: one check deletes it.
  try { fs.appendFileSync('events.jsonl', `${JSON.stringify({ event: name, pid: process.pid, ...more })}\n`); } catch {}
}
event('boot');

// A tool works until the check opens its gate, so that no check depends on how
// long something takes.
async function opened(gate, signal) {
  while (!fs.existsSync(`gate-${gate}`)) await sleep(20, undefined, { signal });
}

const text = (value) => ({ content: [{ type: 'text', text: String(value) }] });
export const MCP_TOOLS = new Map();

function tool(name, shape, handler) {
  MCP_TOOLS.set(name, {
    description: `Stand-in ${name}.`,
    inputSchema: z.object(shape),
    limitMs: () => null,
    handler: (args, caller) => {
      event('call', { tool: name });
      return handler(args, caller);
    }
  });
}

tool('agentify_status', {}, (_args, caller) => text(JSON.stringify({
  boot, folder: caller.folder, umask: process.umask(), checkout: import.meta.dirname
})));
tool('agentify_list_runs', {}, () => text(''));
tool('agentify_wait_run', {}, () => text(''));
tool('wait', { gate: z.string(), run: z.string().optional() }, async ({ gate, run }, caller) => {
  if (run) caller.run(run);
  event('wait-started', { gate });
  try {
    await opened(gate, caller.signal);
  } catch (error) {
    event('wait-aborted', { gate });
    throw error;
  }
  return text(`waited for ${gate}`);
});
tool('big', { size: z.number(), of: z.string().default('x'), gate: z.string().optional() }, async ({ size, of, gate }, { signal }) => {
  if (gate) await opened(gate, signal);
  event('big-answered');
  return text(of.repeat(size));
});
tool('length', { text: z.string() }, (args) => text(args.text.length));
// Work that goes on when its caller has cancelled or left.
tool('finishes', { gate: z.string() }, async ({ gate }) => {
  event('work-started');
  await opened(gate);
  event('work-finished');
  return text('done');
});
tool('starts_program', {}, () => {
  const program = spawn('/bin/sleep', ['60'], { detached: true, stdio: ['ignore', 'ignore', 'ignore'] });
  program.unref();
  return text(program.pid);
});
tool('stops_server', {}, () => {
  process.kill(process.pid, 'SIGTERM');
  return text('');
});
tool('throws', { text: z.string() }, (args) => new Promise(() => {
  setTimeout(() => { throw new TypeError(`bad ${args.text}`); }, 1);
}));
tool('rejects', {}, () => {
  void Promise.reject(new TypeError('private words'));
  return text('');
});
tool('memory', {}, () => {
  v8.setFlagsFromString('--expose-gc');
  vm.runInNewContext('gc')();
  const { heapUsed, external } = process.memoryUsage();
  return text(heapUsed + external);
});
// A tool that only a server started after this file appeared has.
if (fs.existsSync('../new-tool')) tool('new_tool', {}, () => text('new tool answered'));
