import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { withFileLock } from '../src/lock.js';

const options = { timeoutMs: 2_000, staleMs: 60_000, busyMessage: 'busy' };
let dir: string | undefined;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe('withFileLock', () => {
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
});
