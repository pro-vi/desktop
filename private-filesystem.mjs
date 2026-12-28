import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import path from 'node:path';

const PRIVATE_DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

function privateFileError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

async function ignoreMissing(operation) {
  try {
    await operation();
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

export function createPrivateFileSystem({
  operations = fs,
  randomId = crypto.randomUUID,
  processId = process.pid
} = {}) {
  async function syncDirectory(directoryPath, { required = false } = {}) {
    let handle = null;
    try {
      const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
      handle = await operations.open(directoryPath, fsConstants.O_RDONLY | noFollow);
      await handle.sync();
    } catch (error) {
      if (required || !['EINVAL', 'ENOTSUP'].includes(error?.code)) throw error;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  function relativeSegments(boundaryPath, directoryPath) {
    if (!path.isAbsolute(boundaryPath) || !path.isAbsolute(directoryPath)) {
      throw privateFileError('private_boundary_required');
    }
    const relative = path.relative(boundaryPath, directoryPath);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw privateFileError('private_path_escape');
    }
    return relative ? relative.split(path.sep).filter(Boolean) : [];
  }

  async function walkPrivateDirectories(directoryPath, { boundaryPath, create, privateMode = true }) {
    const segments = relativeSegments(boundaryPath, directoryPath);
    const boundaryStat = await operations.lstat(boundaryPath);
    if (boundaryStat.isSymbolicLink()) throw privateFileError('private_boundary_symlink');
    if (!boundaryStat.isDirectory()) throw privateFileError('private_boundary_not_directory');
    let currentPath = boundaryPath;
    for (const segment of segments) {
      const parentPath = currentPath;
      currentPath = path.join(currentPath, segment);
      let stat;
      try {
        stat = await operations.lstat(currentPath);
      } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        if (!create) return false;
        try {
          await operations.mkdir(currentPath, { mode: PRIVATE_DIRECTORY_MODE });
        } catch (mkdirError) {
          if (mkdirError?.code !== 'EEXIST') throw mkdirError;
        }
        stat = await operations.lstat(currentPath);
      }
      if (stat.isSymbolicLink()) throw privateFileError('private_directory_symlink');
      if (!stat.isDirectory()) throw privateFileError('private_path_not_directory');
      if (create) {
        await operations.chmod(currentPath, PRIVATE_DIRECTORY_MODE);
      } else if (privateMode && process.platform !== 'win32' && (stat.mode & 0o777) !== PRIVATE_DIRECTORY_MODE) {
        throw privateFileError('private_directory_mode');
      }
      if (create) await syncDirectory(parentPath);
    }
    return true;
  }

  async function ensurePrivateDirectory(directoryPath, { boundaryPath } = {}) {
    await walkPrivateDirectories(directoryPath, { boundaryPath, create: true });
  }

  async function writePrivateTemp(finalPath, bytes, { boundaryPath } = {}) {
    const directoryPath = path.dirname(finalPath);
    await ensurePrivateDirectory(directoryPath, { boundaryPath });
    const tempPath = path.join(
      directoryPath,
      `.${path.basename(finalPath)}.tmp-${processId}-${randomId()}`
    );
    let handle = null;
    try {
      handle = await operations.open(tempPath, 'wx', PRIVATE_FILE_MODE);
      await handle.writeFile(bytes);
      await handle.sync();
      await handle.close();
      handle = null;
      await operations.chmod(tempPath, PRIVATE_FILE_MODE);
      return tempPath;
    } catch (error) {
      if (handle) await handle.close().catch(() => {});
      await ignoreMissing(async () => await operations.unlink(tempPath));
      throw error;
    }
  }

  async function publishImmutable(finalPath, bytes, { boundaryPath } = {}) {
    const tempPath = await writePrivateTemp(finalPath, bytes, { boundaryPath });
    let published = false;
    try {
      try {
        await operations.link(tempPath, finalPath);
        published = true;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
      }
      if (published) {
        await operations.chmod(finalPath, PRIVATE_FILE_MODE);
        await ignoreMissing(async () => await operations.unlink(tempPath));
        await syncDirectory(path.dirname(finalPath));
      }
      return { published };
    } finally {
      await ignoreMissing(async () => await operations.unlink(tempPath));
    }
  }

  async function replaceFile(finalPath, bytes, { boundaryPath } = {}) {
    let tempPath;
    try {
      tempPath = await writePrivateTemp(finalPath, bytes, { boundaryPath });
    } catch {
      // No rename was attempted, so callers can safely retain their current
      // in-memory state and retry without entering uncertain-write recovery.
      throw privateFileError('private_replace_not_applied');
    }
    try {
      try {
        await operations.rename(tempPath, finalPath);
        await operations.chmod(finalPath, PRIVATE_FILE_MODE);
        await syncDirectory(path.dirname(finalPath));
      } catch (error) {
        let current;
        try {
          current = await readPrivateFile(finalPath, {
            maxBytes: Math.max(bytes.length, 64 * 1024 * 1024),
            boundaryPath
          });
        } catch (readError) {
          if (readError?.code === 'ENOENT') {
            throw privateFileError('private_replace_not_applied');
          }
          throw privateFileError('private_replace_uncertain');
        }
        if (current.length !== bytes.length || !crypto.timingSafeEqual(current, bytes)) {
          throw privateFileError('private_replace_not_applied');
        }
        try {
          await operations.chmod(finalPath, PRIVATE_FILE_MODE);
          await syncDirectory(path.dirname(finalPath));
        } catch {
          throw privateFileError('private_replace_uncertain');
        }
      }
    } finally {
      await ignoreMissing(async () => await operations.unlink(tempPath)).catch(() => {});
    }
  }

  async function settleReplacement(finalPath, { boundaryPath } = {}) {
    const directoryPath = path.dirname(finalPath);
    const parentExists = await walkPrivateDirectories(directoryPath, {
      boundaryPath,
      create: false
    });
    if (!parentExists) throw privateFileError('private_file_missing');
    const stat = await operations.lstat(finalPath);
    if (stat.isSymbolicLink()) throw privateFileError('private_file_symlink');
    if (!stat.isFile()) throw privateFileError('private_path_not_file');
    if (Number(stat.nlink || 1) !== 1) throw privateFileError('private_file_link_count');
    if (process.platform !== 'win32' && (stat.mode & 0o777) !== PRIVATE_FILE_MODE) {
      throw privateFileError('private_file_mode');
    }
    await syncDirectory(directoryPath);
  }

  async function statPrivateFile(filePath, {
    maxBytes = 64 * 1024 * 1024,
    boundaryPath
  } = {}) {
    const limit = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : 64 * 1024 * 1024;
    const parentExists = await walkPrivateDirectories(path.dirname(filePath), {
      boundaryPath,
      create: false
    });
    if (!parentExists) {
      const error = new Error('private_file_missing');
      error.code = 'ENOENT';
      throw error;
    }
    const stat = await operations.lstat(filePath, { bigint: true });
    if (stat.isSymbolicLink()) throw privateFileError('private_file_symlink');
    if (!stat.isFile()) throw privateFileError('private_path_not_file');
    if (Number(stat.nlink ?? 1) !== 1) throw privateFileError('private_file_link_count');
    if (process.platform !== 'win32' && (Number(stat.mode) & 0o777) !== PRIVATE_FILE_MODE) {
      throw privateFileError('private_file_mode');
    }
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0 || size > limit) {
      throw privateFileError('private_file_size_limit');
    }
    return Object.freeze({
      dev: String(stat.dev ?? ''),
      ino: String(stat.ino ?? ''),
      size,
      mtimeNs: String(stat.mtimeNs ?? stat.mtimeMs ?? ''),
      ctimeNs: String(stat.ctimeNs ?? stat.ctimeMs ?? '')
    });
  }

  // Run and artifact folders predate the private library. Check their boundaries
  // too, without requiring (or changing) the modes of files that Desktop owns.
  async function statStoredFile(filePath, { boundaryPath, maxBytes, privateMode = true }) {
    const limit = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : 64 * 1024 * 1024;
    const parentExists = await walkPrivateDirectories(path.dirname(filePath), {
      boundaryPath,
      create: false, privateMode
    });
    if (!parentExists) {
      const error = new Error('private_file_missing');
      error.code = 'ENOENT';
      throw error;
    }
    const before = await operations.lstat(filePath);
    if (before.isSymbolicLink()) throw privateFileError('private_file_symlink');
    if (!before.isFile()) throw privateFileError('private_path_not_file');
    if (Number(before.nlink || 1) !== 1) throw privateFileError('private_file_link_count');
    if (privateMode && process.platform !== 'win32' && (before.mode & 0o777) !== PRIVATE_FILE_MODE) {
      throw privateFileError('private_file_mode');
    }
    if (!Number.isSafeInteger(before.size) || before.size < 0 || before.size > limit) {
      throw privateFileError('private_file_size_limit');
    }
    return before;
  }

  async function withStoredFile(filePath, options, consume) {
    const { boundaryPath, privateMode = true } = options;
    const before = await statStoredFile(filePath, options);
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    let handle;
    try {
      handle = await operations.open(filePath, fsConstants.O_RDONLY | noFollow | fsConstants.O_NONBLOCK);
    } catch (error) {
      if (error?.code === 'ELOOP') throw privateFileError('private_file_symlink');
      throw error;
    }
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) throw privateFileError('private_path_not_file');
      if (Number(opened.nlink || 1) !== 1) throw privateFileError('private_file_link_count');
      if (privateMode && process.platform !== 'win32' && (opened.mode & 0o777) !== PRIVATE_FILE_MODE) {
        throw privateFileError('private_file_mode');
      }
      const matches = stat => stat.dev === before.dev && stat.ino === before.ino &&
        stat.size === before.size && stat.mtimeMs === before.mtimeMs &&
        stat.ctimeMs === before.ctimeMs && stat.mode === before.mode && stat.nlink === 1;
      if (!matches(opened)) throw privateFileError('private_file_changed');
      const result = await consume(handle, opened);
      if (!matches(await handle.stat()) ||
          !await walkPrivateDirectories(path.dirname(filePath), { boundaryPath, create: false, privateMode }) ||
          !matches(await operations.lstat(filePath))) {
        throw privateFileError('private_file_changed');
      }
      return result;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  async function readPrivateFile(filePath, { maxBytes, boundaryPath } = {}) {
    return withStoredFile(filePath, { boundaryPath, maxBytes }, async (handle, stat) => {
      const bytes = await handle.readFile();
      if (bytes.length !== stat.size) throw privateFileError('private_file_changed');
      return bytes;
    });
  }

  async function pathKind(filePath, { boundaryPath } = {}) {
    const parentExists = await walkPrivateDirectories(path.dirname(filePath), {
      boundaryPath,
      create: false
    });
    if (!parentExists) return 'missing';
    try {
      const stat = await operations.lstat(filePath);
      if (stat.isSymbolicLink()) return 'symlink';
      if (stat.isFile()) return 'file';
      if (stat.isDirectory()) return 'directory';
      return 'other';
    } catch (error) {
      if (error?.code === 'ENOENT') return 'missing';
      throw error;
    }
  }

  async function settleImmutable(finalPath, { boundaryPath } = {}) {
    const directoryPath = path.dirname(finalPath);
    const parentExists = await walkPrivateDirectories(directoryPath, {
      boundaryPath,
      create: false
    });
    if (!parentExists) throw privateFileError('private_file_missing');
    const baseName = path.basename(finalPath);
    const tempPrefix = `.${baseName}.tmp-`;
    const finalStat = await operations.lstat(finalPath);
    if (finalStat.isSymbolicLink()) throw privateFileError('private_file_symlink');
    if (!finalStat.isFile()) throw privateFileError('private_path_not_file');
    if (Number(finalStat.nlink || 1) === 1) {
      await syncDirectory(directoryPath);
      return;
    }
    const names = await operations.readdir(directoryPath);
    for (const name of names) {
      if (!name.startsWith(tempPrefix) || !/^[0-9]+-.+$/u.test(name.slice(tempPrefix.length))) continue;
      const candidatePath = path.join(directoryPath, name);
      let candidateStat;
      try {
        candidateStat = await operations.lstat(candidatePath);
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        throw error;
      }
      if (
        candidateStat.isFile() &&
        !candidateStat.isSymbolicLink() &&
        candidateStat.dev === finalStat.dev &&
        candidateStat.ino === finalStat.ino
      ) {
        // A second writer can finish settling this same link first.
        await ignoreMissing(() => operations.unlink(candidatePath));
      }
    }
    await syncDirectory(directoryPath);
    const settled = await operations.lstat(finalPath);
    if (
      !settled.isFile() ||
      settled.isSymbolicLink() ||
      settled.dev !== finalStat.dev ||
      settled.ino !== finalStat.ino ||
      Number(settled.nlink || 1) !== 1
    ) {
      throw privateFileError('private_file_link_count');
    }
  }

  return Object.freeze({
    ensurePrivateDirectory,
    statStoredFile,
    withStoredFile,
    syncDirectory,
    publishImmutable,
    replaceFile,
    settleReplacement,
    statPrivateFile,
    readPrivateFile,
    settleImmutable,
    pathKind
  });
}

export const privateFileSystem = createPrivateFileSystem();
