#!/usr/bin/env node

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoDir = path.dirname(scriptDir);
const DEFAULT_BASELINE_PATH = path.join(repoDir, 'tests', 'fixtures', 'page-trace-baseline.txt');
const CONTROLLER_TEST_PATH = path.join(repoDir, 'tests', 'chatgpt-controller.test.mjs');

// Deterministic Math.random preload for trace runs so mouse movement jitter
// produces identical coordinates and step counts across runs.
const SEED_PRELOAD_URL = 'data:text/javascript,' + encodeURIComponent(
  'let s=0x6d2b79f5;Math.random=()=>{s=(s+0x6d2b79f5)|0;let t=Math.imul(s^(s>>>15),1|s);t=(t+Math.imul(t^(t>>>7),61|t))^t;return((t^(t>>>14))>>>0)/4294967296;};'
);

function parseArgs(argv) {
  let mode = 'compare';
  let baselinePath = DEFAULT_BASELINE_PATH;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--write' || arg === 'write') {
      mode = 'write';
    } else if (arg === '--compare' || arg === '--check' || arg === 'compare') {
      mode = 'compare';
    } else if (arg === '--baseline' && argv[i + 1]) {
      baselinePath = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/page-trace.mjs [--write | --compare] [--baseline <path>]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return { mode, baselinePath };
}

function formatEntry(record) {
  if (record.kind === 'eval') {
    const prefix = record.form === 'function' ? `${record.method}:fn` : record.method;
    return record.args ? `${prefix} ${record.digest} ${record.args}` : `${prefix} ${record.digest}`;
  }
  if (record.kind === 'input') {
    return `${record.method} ${record.args}`;
  }
  return `${record.kind} ${JSON.stringify(record)}`;
}

function parseRawTrace(rawText) {
  const byInstance = new Map();
  const lines = rawText.split('\n').filter((line) => line.trim().length > 0);
  for (const line of lines) {
    const record = JSON.parse(line);
    const id = Number(record.instance);
    if (!byInstance.has(id)) byInstance.set(id, []);
    if (record.kind !== 'init') {
      byInstance.get(id).push(formatEntry(record));
    }
  }
  return [...byInstance.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([id, entries]) => ({ id, entries }));
}

function serializeTrace(instances) {
  const out = [];
  for (const { id, entries } of instances) {
    out.push(`# instance ${id}`);
    for (let i = 0; i < entries.length; i += 1) {
      out.push(`${i + 1} ${entries[i]}`);
    }
  }
  return `${out.join('\n')}\n`;
}

function parseBaseline(text) {
  const instances = [];
  let current = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const header = /^# instance (\d+)$/.exec(line);
    if (header) {
      current = { id: Number(header[1]), entries: [] };
      instances.push(current);
      continue;
    }
    if (!current) {
      throw new Error(`Malformed baseline line before first instance header: ${line}`);
    }
    const space = line.indexOf(' ');
    current.entries.push(space >= 0 ? line.slice(space + 1) : line);
  }
  return instances;
}

function findFirstDifference(expected, actual) {
  const count = Math.max(expected.length, actual.length);
  for (let i = 0; i < count; i += 1) {
    const exp = expected[i];
    const act = actual[i];
    if (!exp) {
      return {
        instance: act.id,
        position: 0,
        expected: '<missing instance>',
        actual: `# instance ${act.id} (${act.entries.length} calls)`
      };
    }
    if (!act) {
      return {
        instance: exp.id,
        position: 0,
        expected: `# instance ${exp.id} (${exp.entries.length} calls)`,
        actual: '<missing instance>'
      };
    }
    if (exp.id !== act.id) {
      return {
        instance: exp.id,
        position: 0,
        expected: `# instance ${exp.id}`,
        actual: `# instance ${act.id}`
      };
    }
    const len = Math.max(exp.entries.length, act.entries.length);
    for (let j = 0; j < len; j += 1) {
      if (exp.entries[j] !== act.entries[j]) {
        return {
          instance: exp.id,
          position: j + 1,
          expected: exp.entries[j] ?? '<end of instance>',
          actual: act.entries[j] ?? '<end of instance>'
        };
      }
    }
  }
  return null;
}

async function runControllerTestsWithTrace(traceFile) {
  const existingNodeOptions = process.env.NODE_OPTIONS ? `${process.env.NODE_OPTIONS} ` : '';
  const env = {
    ...process.env,
    AGENTIFY_PAGE_TRACE: traceFile,
    NODE_OPTIONS: `${existingNodeOptions}--import=${SEED_PRELOAD_URL}`
  };
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', CONTROLLER_TEST_PATH], {
      cwd: repoDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

async function main() {
  const { mode, baselinePath } = parseArgs(process.argv.slice(2));
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentify-page-trace-'));
  const traceFile = path.join(tempDir, 'trace.ndjson');
  try {
    await fs.writeFile(traceFile, '', 'utf8');
    const run = await runControllerTestsWithTrace(traceFile);
    if (run.code !== 0) {
      process.stderr.write(run.stdout);
      process.stderr.write(run.stderr);
      console.error(`Controller tests failed (exit ${run.code ?? run.signal}); refusing to ${mode} trace.`);
      process.exit(run.code || 1);
    }
    const raw = await fs.readFile(traceFile, 'utf8');
    const instances = parseRawTrace(raw);
    const totalCalls = instances.reduce((sum, item) => sum + item.entries.length, 0);
    const formatted = serializeTrace(instances);

    if (mode === 'write') {
      await fs.mkdir(path.dirname(baselinePath), { recursive: true });
      await fs.writeFile(baselinePath, formatted, 'utf8');
      console.log(`Wrote page trace baseline: ${instances.length} instances, ${totalCalls} calls -> ${path.relative(repoDir, baselinePath)}`);
      return;
    }

    let baselineText;
    try {
      baselineText = await fs.readFile(baselinePath, 'utf8');
    } catch (error) {
      console.error(`Cannot read baseline at ${baselinePath}: ${error.message}`);
      process.exit(1);
    }
    const expected = parseBaseline(baselineText);
    const diff = findFirstDifference(expected, instances);
    if (diff) {
      console.error(`Page trace mismatch at instance ${diff.instance}, position ${diff.position}:`);
      console.error(`  expected: ${diff.expected}`);
      console.error(`  actual:   ${diff.actual}`);
      process.exit(1);
    }
    console.log(`Page trace matches baseline: ${instances.length} instances, ${totalCalls} calls.`);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
