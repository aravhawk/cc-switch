import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withFileLock, type FileLockOptions } from '../src/lock.js';

let root: string;
let lockPath: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-switch-lock-'));
  lockPath = join(root, 'nested', 'test.lock');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const exists = (path: string) => stat(path).then(() => true, () => false);
const options = (overrides: Partial<FileLockOptions> = {}): FileLockOptions => ({
  timeoutMs: 5_000,
  staleMs: 60_000,
  busyMessage: 'lock is busy',
  ...overrides,
});

/** PID of a process that has already exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' });
  if (!child.pid) throw new Error('could not start a child process');
  return child.pid;
}

async function plantLock(content: string, ageMs = 0): Promise<void> {
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(root, 'nested'), { recursive: true });
  await writeFile(lockPath, content);
  if (ageMs > 0) {
    const then = new Date(Date.now() - ageMs);
    await utimes(lockPath, then, then);
  }
}

describe('withFileLock', () => {
  it('holds the lock (recording its owner) while the callback runs and releases it afterwards', async () => {
    const result = await withFileLock(lockPath, options(), async () => {
      const owner = JSON.parse(await readFile(lockPath, 'utf-8'));
      expect(owner.pid).toBe(process.pid);
      expect(Number.isNaN(Date.parse(owner.at))).toBe(false);
      return 'done';
    });
    expect(result).toBe('done');
    expect(await exists(lockPath)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('creates the lock file privately', async () => {
    await withFileLock(lockPath, options(), async () => {
      expect((await stat(lockPath)).mode & 0o777).toBe(0o600);
    });
  });

  it('releases the lock when the callback fails, and passes the error on', async () => {
    await expect(withFileLock(lockPath, options(), async () => {
      throw new Error('boom');
    })).rejects.toThrow('boom');
    expect(await exists(lockPath)).toBe(false);
    // The lock can be taken again at once.
    expect(await withFileLock(lockPath, options(), async () => 1)).toBe(1);
  });

  it('never runs two holders at the same time', async () => {
    let inside = 0;
    let maxInside = 0;
    const order: number[] = [];
    const holder = (id: number) => withFileLock(lockPath, options(), async () => {
      inside += 1;
      maxInside = Math.max(maxInside, inside);
      await new Promise(resolveSleep => setTimeout(resolveSleep, 30));
      order.push(id);
      inside -= 1;
    });
    await Promise.all([holder(1), holder(2), holder(3)]);
    expect(maxInside).toBe(1);
    expect(order.sort()).toEqual([1, 2, 3]);
    expect(await exists(lockPath)).toBe(false);
  });

  it('gives up with the busy message while a live process holds the lock, leaving it in place', async () => {
    const held = JSON.stringify({ pid: process.pid, at: new Date().toISOString() });
    await plantLock(held);
    let ran = false;
    await expect(withFileLock(lockPath, options({ timeoutMs: 80 }), async () => {
      ran = true;
    })).rejects.toThrow('lock is busy');
    expect(ran).toBe(false);
    expect(await readFile(lockPath, 'utf-8')).toBe(held);
  });

  it('takes over a lock whose process no longer exists', async () => {
    await plantLock(JSON.stringify({ pid: deadPid(), at: new Date().toISOString() }));
    expect(await withFileLock(lockPath, options({ timeoutMs: 2_000 }), async () => 'taken')).toBe('taken');
    expect(await exists(lockPath)).toBe(false);
  });

  it('takes over a lock older than staleMs even if its process is still alive', async () => {
    await plantLock(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), 10_000);
    expect(await withFileLock(lockPath, options({ timeoutMs: 2_000, staleMs: 1_000 }), async () => 'taken')).toBe('taken');
  });

  it('gives the writer of a half-written lock a moment, then treats it as abandoned', async () => {
    await plantLock('{"pid":');
    await expect(withFileLock(lockPath, options({ timeoutMs: 80 }), async () => 'taken')).rejects.toThrow('lock is busy');

    await plantLock('{"pid":', 6_000);
    expect(await withFileLock(lockPath, options({ timeoutMs: 2_000 }), async () => 'taken')).toBe('taken');
  });

  it('does not take over a fresh lock that names no process', async () => {
    await plantLock(JSON.stringify({ at: new Date().toISOString() }));
    await expect(withFileLock(lockPath, options({ timeoutMs: 80 }), async () => 'taken')).rejects.toThrow('lock is busy');
  });
});
