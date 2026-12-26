import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type Sandbox } from './helpers.js';

const reader = vi.hoisted(() => ({ waiting: undefined as (() => void) | undefined }));
vi.mock('../src/core/registry.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/registry.js')>();
  return {
    ...actual,
    withRegistryLock: (...args: Parameters<typeof actual.withRegistryLock>) => {
      reader.waiting?.();
      return actual.withRegistryLock(...args);
    },
  };
});

// Pause a switch at its most delicate point: the target's live files are written, state.json is not.
const hook = vi.hoisted(() => ({ beforeStateUpdate: undefined as undefined | (() => Promise<void>) }));
vi.mock('../src/state.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/state.js')>();
  return {
    ...actual,
    updateState: async (updates: Parameters<typeof actual.updateState>[0]) => {
      const run = hook.beforeStateUpdate;
      hook.beforeStateUpdate = undefined;
      if (run) await run();
      return actual.updateState(updates);
    },
  };
});

// Never touch the real macOS Keychain from tests.
vi.mock('../src/keychain.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/keychain.js')>()),
  deleteKeychainLogin: async () => 'not-found' as const,
}));

const {
  createProfile, getProfileConnection, getProfileDetails, listProfiles, readProfileSnapshot,
  renameProfile, setProfileApiKey, switchProfile, withSwitchLock,
} = await import('../src/profiles.js');
const { syncIsolated } = await import('../src/parallel.js');
const { runCommandLine } = await import('../src/cli.js');
const { readState } = await import('../src/state.js');
const { getParallelDir, getSwitchLockPath } = await import('../src/paths.js');

let sandbox: Sandbox;
beforeEach(async () => {
  sandbox = await createSandbox({ env: {} });
  hook.beforeStateUpdate = undefined;
});
afterEach(async () => {
  hook.beforeStateUpdate = undefined;
  await sandbox.cleanup();
});

const A_KEY = 'A-SECRET-0123456789';
const B_KEY = 'B-SECRET-0123456789';

/** Two full profiles that manage CLAUDE.md; "a" is active with its own live files. */
async function twoFullProfiles() {
  const claudeMd = join(sandbox.claudeDir, 'CLAUDE.md');
  await writeFile(claudeMd, 'instructions of a');
  await createProfile('a', { template: 'deepseek', apiKey: A_KEY, full: true, managedPaths: ['CLAUDE.md'] });
  await createProfile('b', { template: 'zai', apiKey: B_KEY, full: true, managedPaths: ['CLAUDE.md'] });
  await writeFile(claudeMd, 'instructions of b');
  await switchProfile('a');
  expect(await readFile(claudeMd, 'utf-8')).toBe('instructions of a');
  expect((await readState()).activeProfile).toBe('a');
}

/** Wait for `promise` while the switch is paused, but never longer than `ms` (it should be blocked). */
const settleWithin = (promise: Promise<unknown>, ms: number) =>
  Promise.race([promise.then(() => undefined, () => undefined), new Promise(resolve => setTimeout(resolve, ms))]);

describe('snapshots during a global switch', () => {
  it.each([
    ['list', async () => (await listProfiles()).find(p => p.name === 'a')?.summary.providerId, 'deepseek'],
    ['details', async () => (await getProfileDetails('a')).summary.providerId, 'deepseek'],
    ['connection', async () => (await getProfileConnection('a')).baseUrl, expect.stringContaining('deepseek')],
    ['current', async () => {
      const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      await runCommandLine(['--current', '--json']);
      const { name, provider } = JSON.parse(output.mock.calls[0]![0]);
      return `${name}:${provider}`;
    }, 'b:zai'],
  ] as const)('reads the correct provider for %s while state is pending', async (_label, read, expected) => {
    await twoFullProfiles();
    let result: Promise<string | undefined> | undefined;
    hook.beforeStateUpdate = async () => {
      // Release the writer once the read either finishes or queues for the lock.
      const waiting = new Promise<void>(resolve => { reader.waiting = resolve; });
      try {
        result = read();
        await Promise.race([result, waiting]);
      } finally {
        reader.waiting = undefined;
      }
    };
    await switchProfile('b');
    expect(await result).toEqual(expected);
  });

  it('never return the target\'s live settings under the outgoing profile\'s name', async () => {
    await twoFullProfiles();

    let snapshot: ReturnType<typeof readProfileSnapshot> | undefined;
    let stateDuringRead: string | undefined;
    hook.beforeStateUpdate = async () => {
      // Live settings and CLAUDE.md are already b's, but state.json still says "a".
      stateDuringRead = (await readState()).activeProfile;
      expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe(B_KEY);
      snapshot = readProfileSnapshot('a');
      await settleWithin(snapshot, 200);
    };

    await switchProfile('b');
    expect(stateDuringRead).toBe('a');
    const result = await snapshot!;
    expect(result.settingsText).toContain(A_KEY);
    expect(result.settingsText).not.toContain(B_KEY);
    expect(result.isActive).toBe(false);
    expect(result.managedSources['CLAUDE.md']).toBe(join(sandbox.homeDir, 'profiles', 'a', 'CLAUDE.md'));
  });

  it('materialize the right profile, managed paths included, when a sync overlaps a switch', async () => {
    await twoFullProfiles();

    let sync: ReturnType<typeof syncIsolated> | undefined;
    hook.beforeStateUpdate = async () => {
      sync = syncIsolated('a');
      await settleWithin(sync, 200);
    };

    await switchProfile('b');
    await sync!;
    const isolated = JSON.parse(await readFile(join(getParallelDir('a'), 'settings.json'), 'utf-8'));
    expect(isolated.env.ANTHROPIC_AUTH_TOKEN).toBe(A_KEY);
    expect(JSON.stringify(isolated)).not.toContain(B_KEY);
    expect(await readFile(join(getParallelDir('a'), 'CLAUDE.md'), 'utf-8')).toBe('instructions of a');

    // The global switch itself was not affected.
    expect((await readState()).activeProfile).toBe('b');
    expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe(B_KEY);
    expect(await readFile(join(sandbox.claudeDir, 'CLAUDE.md'), 'utf-8')).toBe('instructions of b');
  });

  it('do not let an edit of the active profile land in the live file of the next one', async () => {
    await twoFullProfiles();

    let edit: Promise<unknown> | undefined;
    hook.beforeStateUpdate = async () => {
      edit = setProfileApiKey('a', 'A-ROTATED-0123456789');
      await settleWithin(edit, 200);
    };

    await switchProfile('b');
    await edit;
    expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe(B_KEY);
    const storedA = await readFile(join(sandbox.homeDir, 'profiles', 'a', 'settings.json'), 'utf-8');
    expect(storedA).toContain('A-ROTATED-0123456789');
    const storedB = await readFile(join(sandbox.homeDir, 'profiles', 'b', 'settings.json'), 'utf-8');
    expect(storedB).not.toContain('A-ROTATED');
  });
});

describe('the switch lock', () => {
  it.each([
    ['switch', () => switchProfile('b'), 'b'],
    ['create', () => createProfile('c'), 'c'],
    ['rename', () => renameProfile('a', 'new'), 'new'],
  ] as const)('defers SIGINT through the state commit and releases the lock on %s', async (_label, change, active) => {
    await twoFullProfiles();
    const previous = process.listeners('SIGINT');
    const exitCode = process.exitCode;
    hook.beforeStateUpdate = async () => {
      // Deliver the interrupt only to this operation, never to the test runner.
      const handlers = process.listeners('SIGINT').filter(handler => !previous.includes(handler));
      expect(handlers).toHaveLength(1);
      handlers[0]!('SIGINT');
    };
    try {
      await change();
      expect(process.exitCode).toBe(130);
      expect((await readState()).activeProfile).toBe(active);
      expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe(active === 'b' ? B_KEY : A_KEY);
      await expect(readFile(getSwitchLockPath())).rejects.toMatchObject({ code: 'ENOENT' });
      expect(process.listeners('SIGINT')).toEqual(previous);
    } finally {
      process.exitCode = exitCode;
    }
  });

  it('makes a snapshot wait until the holder is done, then releases cleanly', async () => {
    await twoFullProfiles();
    let released = false;
    let snapshot: ReturnType<typeof readProfileSnapshot> | undefined;
    await withSwitchLock(async () => {
      snapshot = readProfileSnapshot('a').then(result => {
        expect(released).toBe(true);
        return result;
      });
      await settleWithin(snapshot, 150);
      released = true;
    });
    expect((await snapshot!).isActive).toBe(true);
    await expect(readFile(getSwitchLockPath(), 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('takes over a lock left behind by a process that no longer runs', async () => {
    await twoFullProfiles();
    // PIDs never go this high on any supported platform, so this process cannot exist.
    await writeFile(getSwitchLockPath(), JSON.stringify({ pid: 2 ** 30, at: new Date().toISOString() }));
    await switchProfile('b');
    expect((await readState()).activeProfile).toBe('b');
    await expect(readFile(getSwitchLockPath(), 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('is released when the operation fails', async () => {
    await twoFullProfiles();
    await expect(switchProfile('missing')).rejects.toThrow(/does not exist/);
    await expect(switchProfile('a')).rejects.toThrow(/already active/);
    await expect(readFile(getSwitchLockPath(), 'utf-8')).rejects.toMatchObject({ code: 'ENOENT' });
    await switchProfile('b');
    expect((await readState()).activeProfile).toBe('b');
  });
});
