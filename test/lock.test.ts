import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withFileLock } from '../src/lock.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, open: vi.fn(fs.open), readFile: vi.fn(fs.readFile) };
});

const options = { timeoutMs: 2_000, staleMs: 60_000, busyMessage: 'busy' };
let dir: string | undefined;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('withFileLock', () => {
  it('handles a pending lock deletion only on Windows', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-switch-lock-'));
    const denied = Object.assign(new Error('pending deletion'), { code: 'EPERM', syscall: 'open' });
    vi.mocked(open).mockRejectedValueOnce(denied);
    const result = withFileLock(join(dir, 'x.lock'), options, async () => 'ran');
    if (process.platform === 'win32') await expect(result).resolves.toBe('ran');
    else await expect(result).rejects.toBe(denied);
  });

  it('removes its own lock file when done', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-switch-lock-'));
    const lockPath = join(dir, 'x.lock');
    await withFileLock(lockPath, options, async () => {
      expect(JSON.parse(await readFile(lockPath, 'utf-8')).pid).toBe(process.pid);
    });
    await expect(readFile(lockPath, 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('does not delete a lock another process took over while it ran', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-switch-lock-'));
    const lockPath = join(dir, 'x.lock');
    const foreign = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'someone-else' });
    await withFileLock(lockPath, options, async () => {
      // Simulate a stale takeover: another process replaced the lock file.
      await writeFile(lockPath, foreign);
    });
    expect(await readFile(lockPath, 'utf-8')).toBe(foreign);
  });

  it('takes over a lock left by a dead process', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-switch-lock-'));
    const lockPath = join(dir, 'x.lock');
    await writeFile(lockPath, JSON.stringify({ pid: 2 ** 22 + 12345, at: new Date().toISOString() }));
    await expect(withFileLock(lockPath, options, async () => 'ran')).resolves.toBe('ran');
  });

  it('keeps the new owner when another waiter finishes reading the dead owner late', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-switch-lock-'));
    const lockPath = join(dir, 'x.lock');
    await withFileLock(lockPath, options, async () => {
      const owner = await readFile(lockPath, 'utf-8');
      // The waiter opened the old file before our takeover, but its read completes now.
      vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ pid: 2 ** 22 + 12345 }));
      await expect(withFileLock(lockPath, { ...options, timeoutMs: 50 }, async () => 'ran')).rejects.toThrow('busy');
      expect(await readFile(lockPath, 'utf-8')).toBe(owner);
    });
  });
});
