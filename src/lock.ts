import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { isNotFound, PRIVATE_DIR_MODE } from './fs-utils.js';

export interface FileLockOptions {
  /** Give up waiting after this long */
  timeoutMs: number;
  /** A lock older than this is considered abandoned even if its process still exists */
  staleMs: number;
  /** Error message when the lock cannot be taken in time */
  busyMessage: string;
}

const sleep = (ms: number) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function isStaleLock(lockPath: string, staleMs: number): Promise<boolean> {
  let info;
  try {
    info = await stat(lockPath);
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  const age = Date.now() - info.mtimeMs;
  if (age > staleMs) return true;
  let text: string;
  try {
    text = await readFile(lockPath, 'utf-8');
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  try {
    const { pid } = JSON.parse(text) as { pid?: unknown };
    return typeof pid === 'number' && !isProcessAlive(pid);
  } catch {
    // Half-written lock: give its writer a moment.
    return age > 5_000;
  }
}

/**
 * Run `fn` while holding an exclusive lock file (created with O_EXCL, so it works across processes).
 * A lock left behind by a process that no longer runs is taken over. Not re-entrant.
 */
export async function withFileLock<T>(lockPath: string, options: FileLockOptions, fn: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + options.timeoutMs;
  const token = randomBytes(8).toString('hex');
  await mkdir(dirname(lockPath), { recursive: true, mode: PRIVATE_DIR_MODE });
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token }));
      } catch (writeError) {
        await handle.close().catch(() => undefined);
        await rm(lockPath, { force: true }).catch(() => undefined);
        throw writeError;
      }
      await handle.close();
      break;
    } catch (error) {
      // Windows can deny exclusive creation while the previous lock is pending deletion.
      // Retry only the open, preserving the original permission error at the deadline.
      if (process.platform === 'win32' && errorCode(error) === 'EPERM'
        && (error as NodeJS.ErrnoException).syscall === 'open' && Date.now() < deadline) {
        await sleep(25);
        continue;
      }
      if (errorCode(error) !== 'EEXIST') throw error;
      if (await isStaleLock(lockPath, options.staleMs)) {
        // Several waiters can observe the same dead owner. Serialize the recheck and
        // removal so a late waiter cannot unlink a lock acquired after the first removal.
        // Use the same protocol in case the process doing recovery also crashes.
        const recovery = { ...options, timeoutMs: Math.max(0, deadline - Date.now()) };
        await withFileLock(`${lockPath}.reap`, recovery, async () => {
          if (await isStaleLock(lockPath, options.staleMs)) await rm(lockPath, { force: true });
        });
        continue;
      }
      if (Date.now() > deadline) throw new Error(options.busyMessage);
      await sleep(25 + Math.floor(Math.random() * 50));
    }
  }
  try {
    return await fn();
  } finally {
    await releaseLock(lockPath, token);
  }
}

/**
 * Remove the lock only if it is still ours. If it was taken over as stale while `fn` ran,
 * the file now belongs to another process and deleting it would let a third one in.
 */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  let owner: unknown;
  try {
    owner = (JSON.parse(await readFile(lockPath, 'utf-8')) as { token?: unknown }).token;
  } catch {
    return;
  }
  if (owner === token) await rm(lockPath, { force: true }).catch(() => undefined);
}
