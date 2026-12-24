import { createHash } from 'node:crypto';
import { access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { readGit } from './git-read.mjs';

// The app loads its code once and can run for days. This module says when a
// commit made or checked out since then holds different code.

// Where loading starts: the entry, and the files that main.mjs and its window
// open. Names are followed only inside .mjs files, so what the page links is
// listed here too.
const LOADED_FROM = [
  'main.mjs', 'selectors.json', 'vendors.json',
  'ui/preload.cjs', 'ui/control-center.html', 'ui/control-center.css', 'ui/control-center.js'
];
// A relative path in a static import, a re-export, a dynamic import or
// `new URL(…, import.meta.url)`.
const NAMED_FILE = /\b(?:from|import|URL)\s*(?:\(\s*)?['"](\.{1,2}\/[^'"]+)['"]/g;

// The id git gives a file with these bytes.
const blobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

// Every file the app loads, as path -> the blob id of its bytes on disk.
export async function readLoadedFiles(root) {
  const files = new Map();
  const visit = async (file) => {
    if (files.has(file)) return;
    files.set(file, null);
    const bytes = await readFile(path.join(root, file)).catch(() => null);
    // A name found in a comment or a page script need not be a file here.
    if (!bytes) return void files.delete(file);
    files.set(file, blobId(bytes));
    if (!file.endsWith('.mjs')) return;
    await Promise.all([...bytes.toString('utf8').matchAll(NAMED_FILE)]
      .map(([, name]) => visit(path.posix.join(path.posix.dirname(file), name))));
  };
  await Promise.all(LOADED_FROM.map(visit));
  return files;
}

// `changedFiles` are the files that differ between the two commits, with the
// blob ids that the checkout's commit and the disk hold for each. One counts
// when the app loaded other bytes than both. The commit holding the loaded
// bytes means the app loaded an edit that was committed afterwards; the disk
// holding them means a restart would load nothing new. An edit nobody has
// committed is not in the list, because it may be half done.
export function revisionNotice({ loadedCommit, checkoutCommit, changedFiles, loadedFiles }) {
  const stale = changedFiles.filter(({ file, committed, onDisk }) => {
    const loaded = loadedFiles.get(file);
    return loaded && committed !== loaded && onDisk !== loaded;
  }).map(({ file }) => file);
  if (!stale.length) return null;
  const what = stale.length === 1 ? `${stale[0]} differs` : `${stale.length} files it loads differ, including ${stale[0]}`;
  return `Agentify Desktop still runs the code it loaded at commit ${loadedCommit.slice(0, 10)}. `
    + `Its checkout is now at commit ${checkoutCommit.slice(0, 10)}, where ${what}. `
    + 'Restart Agentify Desktop when no run is active.';
}

// The files among `files` that differ between two commits, each with its blob id
// in the second.
async function readChangedFiles(root, from, to, files) {
  // Each file is two fields, `:<mode> <mode> <blob> <blob> <status>` and its
  // path (git 2.50.1).
  const fields = String(await readGit(root, [
    '--literal-pathspecs', 'diff-tree', '-r', '-z', '--no-renames', from, to, '--', ...files
  ])).split('\0');
  const changed = [];
  for (let i = 0; i + 1 < fields.length; i += 2) changed.push({ file: fields[i + 1], committed: fields[i].split(' ')[3] });
  return changed;
}

const withDisk = (root, files) => Promise.all(files.map(async (entry) => ({
  ...entry, onDisk: await readFile(path.join(root, entry.file)).then(blobId, () => null)
})));

// Returns at once, and never throws or rejects. In the object it returns,
// `commit` is the commit the app loaded and `notice` is kept current; reading
// them costs nothing. Both are null when the app cannot tell, and stay null
// when git fails at startup. A checkout that moves in the moment between Node
// loading the app and the reads below is taken for the one it loaded.
export function trackAppRevision({ root, pollMs = 10_000 }) {
  const revision = { commit: null, notice: null };
  const track = async () => {
    // An installed copy has no .git of its own, and git 2.50.1 would answer for
    // whatever repository it was installed inside.
    await access(path.join(root, '.git'));
    const [head, loadedFiles] = await Promise.all([
      readGit(root, ['rev-parse', 'HEAD', '--git-path', 'logs/HEAD']),
      readLoadedFiles(root)
    ]);
    const [loadedCommit, logPath] = String(head).split('\n');
    // Git 2.50.1 appends to this log when a command run in this checkout moves
    // HEAD: commit, checkout, reset, merge, update-ref. So git runs again only
    // when the log has changed. Without the log the app cannot tell.
    const readLog = async () => {
      const { mtimeMs, size } = await stat(path.resolve(root, logPath));
      return `${mtimeMs} ${size}`;
    };
    await readLog();
    revision.commit = loadedCommit;

    const compare = async () => {
      const checkoutCommit = String(await readGit(root, ['rev-parse', 'HEAD'])).trim();
      if (checkoutCommit === loadedCommit) return { checkoutCommit, changedFiles: [] };
      return { checkoutCommit, changedFiles: await readChangedFiles(root, loadedCommit, checkoutCommit, loadedFiles.keys()) };
    };
    // The first poll always compares, because HEAD can move during the reads
    // above. A comparison that fails is tried three times.
    let compared;
    let checkout;
    for (let failures = 0; ;) {
      await sleep(pollMs, undefined, { ref: false });
      const log = await readLog().catch(() => null);
      if (log !== compared) {
        const next = await compare().catch(() => null);
        if (!next && ++failures < 3) continue;
        checkout = next;
        compared = log;
      }
      failures = 0;
      // The files can change on disk while HEAD stays where it is.
      const changedFiles = checkout && await withDisk(root, checkout.changedFiles);
      revision.commit = checkout && loadedCommit;
      revision.notice = checkout && revisionNotice({ ...checkout, loadedCommit, changedFiles, loadedFiles });
    }
  };
  track().catch(() => {});
  return revision;
}
