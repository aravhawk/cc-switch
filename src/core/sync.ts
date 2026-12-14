import { createHash, randomBytes } from 'node:crypto';
import { copyFile, cp, lstat, mkdir, readdir, readFile, readlink, rename as fsRename, rm, stat as fsStat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { isNotFound } from '../fs-utils.js';

function tempSibling(path: string): string {
  return `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
}

type SyncResult = 'copied' | 'source-missing';

/** Copy `source` over `dest` without ever leaving `dest` half-written. */
export async function replacePath(source: string, dest: string): Promise<SyncResult> {
  let sourceStat;
  try {
    sourceStat = await fsStat(source);
  } catch (error) {
    if (isNotFound(error)) return 'source-missing';
    throw error;
  }

  await mkdir(dirname(dest), { recursive: true });
  const staging = tempSibling(dest);
  try {
    if (sourceStat.isDirectory()) {
      await cp(source, staging, { recursive: true, verbatimSymlinks: true });
    } else {
      await copyFile(source, staging);
    }
    await rm(dest, { recursive: true, force: true });
    await fsRename(staging, dest);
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
