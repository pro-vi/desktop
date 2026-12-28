#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const packageRoot = path.resolve(__dirname, '..');
const historyModes = new Map([
  ['discover-history', 'discoverHistory'], ['list-projects', 'listProjects'],
  ['read-project', 'readProject'], ['export-history', 'exportHistory'],
  ['index-history', 'historyLookup'], ['search-history', 'historyLookup'], ['read-history', 'historyLookup'],
  ['embed-history', 'historyLookup']
]);

function printHelp() {
  console.log(`Agentify Desktop

Usage:
  agentify-desktop [gui] [options]
  agentify-desktop mcp [options]
  agentify-desktop discover-history [--profile-scope-id ID]
  agentify-desktop list-projects [--save] [--profile-scope-id ID]
  agentify-desktop read-project PROJECT [--profile-scope-id ID]
  agentify-desktop export-history [--profile-scope-id ID]
  agentify-desktop index-history MANIFEST|--reads
  agentify-desktop embed-history INDEX [--reuse PREVIOUS_INDEX]
  agentify-desktop search-history INDEX [--chat ID] [--project ID] [--role ROLE]
                                [--preview N] [--limit N] [--offset N] [--versions] [--meaning|--list]
                                [--occurrence N|last] [--flexible-whitespace]
  agentify-desktop read-history INDEX HIT [--reply] [--start N] [--chars N]

Commands:
  gui    Start the Agentify Desktop control center. This is the default.
  mcp    Run the Agentify Desktop MCP server over stdio.
  discover-history  Build a private offline chat list. Open readerPath to add copied links.
  list-projects     List Project IDs and counts from saved ChatGPT records offline.
                    Use --save to write a private JSON list for each Project in one scan.
  read-project      Save a private list of chats and file references for a Project ID or home URL.
                    Exits 4 if there is no local match. No chat or file is fetched.
  export-history    Copy local ChatGPT history offline (default profile-main).
                    The private directory contains plaintext. Account coverage is unknown.
                    Exits 0 saved, 3 partial, 4 empty, 2 invalid input, 1 failed.
  index-history     Index an export or registered ChatGPT reads. Private plaintext survives forgetting.
  embed-history     Enable --meaning for an index using local model files on Apple Silicon.
  search-history    Find a phrase from stdin or use --list for every entry without a query.
                    Excerpts require --preview. Use --list --role file to find all file references.
                    Literal search alone accepts --occurrence (one-based within each entry)
                    and --flexible-whitespace to match across changes in spacing.
                    --meaning can suggest candidates even when the answer is absent.
  read-history      Return part of a hit or its reply. File paths require verified archived bytes.

Examples:
  npx @agentify/desktop
  npx @agentify/desktop mcp
  npx @agentify/desktop mcp --show-tabs

GUI options are passed to the Electron app.
MCP options are passed to mcp-server.mjs.`);
}

function resolveMode(invokedName, argv) {
  if (invokedName.endsWith('-mcp')) return { mode: 'mcp', args: argv };
  if (invokedName.endsWith('-gui')) return { mode: 'gui', args: argv };

  const [first, ...rest] = argv;
  if (!first || first.startsWith('-')) return { mode: 'gui', args: argv };
  if (first === 'gui' || first === 'start') return { mode: 'gui', args: rest };
  if (first === 'mcp') return { mode: 'mcp', args: rest };
  if (historyModes.has(first)) return { mode: first, args: rest };
  if (first === 'help') return { mode: 'help', args: rest };
  return { mode: 'unknown', args: argv };
}

function electronLaunch() {
  const override = String(process.env.AGENTIFY_DESKTOP_ELECTRON_BIN || '').trim();
  if (override) {
    return {
      command: override,
      argsPrefix: [],
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(override)
    };
  }

  const electronCli = path.join(packageRoot, 'node_modules', 'electron', 'cli.js');
  if (fs.existsSync(electronCli)) {
    return { command: process.execPath, argsPrefix: [electronCli], shell: false };
  }

  const local = path.join(
    packageRoot,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'electron.cmd' : 'electron'
  );
  if (fs.existsSync(local)) {
    return {
      command: local,
      argsPrefix: [],
      shell: process.platform === 'win32'
    };
  }

  return { command: 'electron', argsPrefix: [], shell: process.platform === 'win32' };
}

async function runMcp(args) {
  const serverPath = path.join(packageRoot, 'mcp-server.mjs');
  process.argv = [process.argv[0], serverPath, ...args];
  await import(pathToFileURL(serverPath).href);
}

async function runHistoryCommand(mode, args) {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { defaultStateDir } = await import('../state.mjs');
    const stateDir = path.resolve(defaultStateDir(process.env));
    if (historyModes.get(mode) === 'historyLookup') {
      const { historyLookup } = await import('../history-search.mjs');
      return await historyLookup({ mode, args, stateDir, signal: controller.signal }).catch(error => {
        let reason = 'archive_invalid';
        if (error.code === 'ENOENT') reason = 'unavailable';
        else if (error.code === 'private_file_size_limit') reason = 'archive_invalid';
        else if (error.code === 'ERR_STRING_TOO_LONG') reason = 'index_too_large';
        else if (error.code?.startsWith('private_')) reason = 'unsafe_storage';
        else if (error.syscall) reason = 'io';
        else if (['invalid_input', 'unavailable', 'source_changed', 'unsafe_storage', 'io',
          'model_unavailable', 'embeddings_missing', 'index_too_large'].includes(error.message)) reason = error.message;
        return { status: 'failed', reason: controller.signal.aborted ? 'cancelled' : reason };
      });
    }
    const { failure } = await import('../history-export-contract.mjs');
    const project = mode === 'read-project' ? args.shift() : undefined;
    const save = mode === 'list-projects' && args[0] === '--save';
    if (save) args.shift();
    if (args.length && (args.length !== 2 || args[0] !== '--profile-scope-id')) return failure('invalid_input');
    const history = await import('../history-export.mjs');
    const run = history[historyModes.get(mode)];
    return await run({
      stateDir, profileScopeId: args[1], signal: controller.signal, project, save
    });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

function runGui(args) {
  const launch = electronLaunch();
  const child = spawn(launch.command, [...launch.argsPrefix, packageRoot, ...args], {
    stdio: 'inherit',
    env: process.env,
    shell: launch.shell
  });
  child.on('error', (err) => {
    console.error(`agentify-desktop failed to start: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (signal) {
      console.error(`agentify-desktop exited from signal ${signal}`);
      process.exit(1);
    }
    process.exit(code ?? 0);
  });
}

const invokedName = path.basename(process.argv[1] || 'agentify-desktop');
const argv = process.argv.slice(2);
const { mode, args } = resolveMode(invokedName, argv);
const help = argv.includes('--help') || argv.includes('-h');
const historyCommand = historyModes.has(mode);
if (mode === 'help' || (help && (!historyCommand || args.length === 1))) {
  printHelp();
} else if (mode === 'mcp') {
  await runMcp(args);
} else if (historyCommand) {
  const result = await runHistoryCommand(mode, args).catch(() => ({
    status: 'failed', reason: 'io', accountCoverage: 'unknown', attachmentCoverage: 'unknown'
  }));
  process.exitCode = result.status === 'failed' ? (result.reason === 'invalid_input' ? 2 : 1)
    : { saved: 0, ready: 0, partial: 3, empty: 4 }[result.status];
  process.stdout.write(JSON.stringify(result) + '\n');
} else if (mode === 'gui') {
  runGui(args);
} else {
  console.error(`Unknown Agentify Desktop command: ${args[0] || argv[0]}`);
  console.error('Run `agentify-desktop --help` for usage.');
  process.exit(2);
}
