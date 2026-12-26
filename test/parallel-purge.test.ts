import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { deleteKeychainLogin } from '../src/keychain.js';
import { cleanIsolated, syncIsolated } from '../src/parallel.js';
import { createSandbox } from './helpers.js';

vi.mock('../src/keychain.js', () => ({ deleteKeychainLogin: vi.fn() }));

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

// Observe real lock contention without assuming a particular retry delay.
const blocked = gate();
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      try {
        return await fs.open(...args);
      } catch (error) {
        if (args[1] === 'wx' && (error as NodeJS.ErrnoException).code === 'EEXIST') blocked.resolve();
        throw error;
      }
    },
  };
});

it('holds the profile lock through purge so a new sync cannot race login removal', async () => {
  const sandbox = await createSandbox({ theme: 'dark' });
  const deleting = gate();
  const resume = gate();
  vi.mocked(deleteKeychainLogin).mockImplementation(async () => {
    deleting.resolve();
    await resume.promise;
    return 'not-found';
  });

  try {
    const { dir } = await syncIsolated('default');
    const purge = cleanIsolated('default', { purge: true });
    await Promise.race([deleting.promise, purge.then(() => { throw new Error('Purge skipped login removal'); })]);
    const sync = syncIsolated('default');
    const first = await Promise.race([blocked.promise.then(() => 'blocked'), sync.then(() => 'synced')]);
    resume.resolve();
    await Promise.all([purge, sync]);
    expect(first).toBe('blocked');
    expect(JSON.parse(await readFile(join(dir, 'settings.json'), 'utf8'))).toEqual({ theme: 'dark' });
  } finally {
    resume.resolve();
    await sandbox.cleanup();
  }
});
