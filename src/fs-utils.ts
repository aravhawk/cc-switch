import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, realpath, rename, rm, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const PRIVATE_FILE_MODE = 0o600;
export const PRIVATE_DIR_MODE = 0o700;

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

// Both readFile and realpath report ENOENT for a dangling link. Treating it as
// absent can reset the active profile on read or replace the link on write.
async function confirmMissing(path: string, error: unknown): Promise<void> {
  if (!isNotFound(error)) throw error;
  let entry;
  try {
    entry = await lstat(path);
  } catch (statError) {
    if (isNotFound(statError)) return;
    throw statError;
  }
  if (entry.isSymbolicLink()) throw new Error(`Broken symlink at ${path}. Restore its target and retry.`);
  throw error;
}

/**
 * Resolve symlinks so that a symlinked config file (dotfile managers such as
 * stow or chezmoi) is updated in place instead of being replaced by a regular file.
 */
async function resolveWriteTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    await confirmMissing(path, error);
    return path;
  }
}

/**
 * Write a file atomically: unique temp file in the same directory, fsync, rename.
 * Files are created private (0600) because settings files can contain API keys.
 */
export async function atomicWrite(
  path: string,
  data: string,
  mode: number = PRIVATE_FILE_MODE
): Promise<void> {
  const target = await resolveWriteTarget(path);
  await mkdir(dirname(target), { recursive: true, mode: PRIVATE_DIR_MODE });

  const tempFile = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const handle = await open(tempFile, 'w', mode);
    try {
      await handle.writeFile(data, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tempFile, target);
    // Some platforms ignore the mode passed to open() when umask is restrictive
    // or when the file is reused; enforce it explicitly.
    await chmod(target, mode).catch(() => undefined);
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function readTextIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf-8');
  } catch (error) {
    await confirmMissing(path, error);
    return undefined;
  }
}

export async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: PRIVATE_DIR_MODE });
}
