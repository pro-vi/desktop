import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// Runs one git command that only reads, and returns its output bytes. The
// caller's environment can name another repository (GIT_DIR) and the user's and
// system's configuration can add drivers, so git sees neither.
// The repository's own configuration still applies.
export async function readGit(cwd, args, { maxBuffer = 16 * 1024 * 1024 } = {}) {
  const { stdout } = await exec('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'buffer', timeout: 30_000, windowsHide: true, maxBuffer,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: os.devNull, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1'
    }
  });
  return stdout;
}
