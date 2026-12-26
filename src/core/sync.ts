import { createHash, randomBytes } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readdir, readFile, readlink, realpath, rename as fsRename, rm, stat as fsStat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isNotFound } from '../fs-utils.js';

function tempSibling(path: string): string {
  return `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

type SyncResult = 'copied' | 'source-missing';

export interface PathChanges {
  clear(dest: string): Promise<void>;
  replace(source: string, dest: string): Promise<SyncResult>;
}

/** Keep the exact previous entries until the caller commits its state. A profile's
 * mirror may be older than the live file, or may never have owned it at all. */
export async function withPathChanges<T>(fn: (changes: PathChanges) => Promise<T>): Promise<T> {
  const undo: { dest: string; backup?: string }[] = [];
  async function clear(dest: string) {
    const backup = tempSibling(dest);
    try {
      await fsRename(dest, backup);
      undo.push({ dest, backup });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  async function install(staging: string, dest: string) {
    await clear(dest);
    await fsRename(staging, dest);
    undo.push({ dest });
  }

  let result: T;
  try {
    result = await fn({ clear, replace: (source, dest) => stageAndReplace(source, dest, install) });
  } catch (error) {
    const failures: unknown[] = [];
    for (const { dest, backup } of undo.reverse()) {
      try {
        if (backup) await fsRename(backup, dest);
        else await rm(dest, { recursive: true, force: true });
      } catch (restoreError) {
        failures.push(restoreError);
      }
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], `${error}. Could not restore managed paths: ${failures.join(', ')}`);
    }
    throw error;
  }

  // The caller has committed. A cleanup failure must never trigger a rollback now.
  for (const { backup } of undo) {
    if (backup) {
      await rm(backup, { recursive: true, force: true }).catch(() => console.error(`Could not remove backup: ${backup}`));
    }
  }
  return result;
}

export function replacePath(source: string, dest: string): Promise<SyncResult> {
  return withPathChanges(changes => changes.replace(source, dest));
}

async function stageAndReplace(
  source: string, dest: string, install: (staging: string, dest: string) => Promise<void>
): Promise<SyncResult> {
  let sourceStat;
  try {
    sourceStat = await lstat(source);
  } catch (error) {
    if (isNotFound(error)) return 'source-missing';
    throw error;
  }

  // Snapshot the managed root itself, keeping links inside the tree verbatim.
  // A dangling root must not count as absent: the caller could clear it.
  if (sourceStat.isSymbolicLink()) {
    const link = source;
    try {
      source = await realpath(link);
      sourceStat = await fsStat(source);
    } catch (error) {
      if (isNotFound(error)) throw new Error(`Broken symlink at ${link}. Restore its target and retry.`);
      throw error;
    }
  }

  await mkdir(dirname(dest), { recursive: true });
  const staging = tempSibling(dest);
  try {
    if (sourceStat.isDirectory()) {
      await cp(source, staging, { recursive: true, verbatimSymlinks: true });
    } else {
      await copyFile(source, staging);
    }
    await install(staging, dest);
  } catch (error) {
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return 'copied';
}

export function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

/** Content fingerprint of a file or directory tree (symlinks are hashed by target, never followed). */
export async function fingerprint(path: string): Promise<string | undefined> {
  const hash = createHash('sha256');
  const walk = async (current: string, rel: string): Promise<void> => {
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      hash.update(`L ${rel} ${await readlink(current)}\0`);
    } else if (info.isDirectory()) {
      hash.update(`D ${rel}\0`);
      for (const entry of (await readdir(current)).sort()) await walk(join(current, entry), `${rel}/${entry}`);
    } else {
      hash.update(`F ${rel} ${info.size}\0`);
      hash.update(await readFile(current));
      hash.update('\0');
    }
  };
  try {
    await walk(path, '.');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  return hash.digest('hex');
}
