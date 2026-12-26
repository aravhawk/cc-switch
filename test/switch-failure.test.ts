import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type Sandbox } from './helpers.js';

// Fail directory copies on demand to simulate EACCES / ENOSPC half-way through a switch.
const fault = vi.hoisted(() => ({ failCopy: false, failRenameTo: '' }));
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rename: async (...args: Parameters<typeof actual.rename>) => {
      if (basename(String(args[1])) === fault.failRenameTo) {
        fault.failRenameTo = '';
        throw new Error('simulated rename failure');
      }
      return actual.rename(...args);
    },
    cp: (async (...args: Parameters<typeof actual.cp>) => {
      if (fault.failCopy) throw Object.assign(new Error('EACCES: simulated'), { code: 'EACCES' });
      return actual.cp(...args);
    }) as typeof actual.cp,
  };
});

const { createProfile, renameProfile, replacePath, switchProfile } = await import('../src/profiles.js');
const { readState } = await import('../src/state.js');

let sandbox: Sandbox;
beforeEach(async () => {
  sandbox = await createSandbox({ env: { MARKER: 'other-profile-settings' } });
  fault.failCopy = false;
});
afterEach(async () => {
  fault.failCopy = false;
  fault.failRenameTo = '';
  await sandbox.cleanup();
});

describe('a failed switch', () => {
  it('restores live files when committing state fails, including on retry', async () => {
    const instructions = join(sandbox.claudeDir, 'CLAUDE.md');
    await writeFile(instructions, 'first');
    await createProfile('first', { full: true, managedPaths: ['CLAUDE.md'] });
    await createProfile('second', { full: true, managedPaths: ['CLAUDE.md'] });
    await sandbox.writeSettings({ marker: 'edited' });
    await writeFile(instructions, 'second');

    fault.failRenameTo = 'state.json';
    await expect(switchProfile('first')).rejects.toThrow(/simulated rename/);
    expect((await readState()).activeProfile).toBe('second');
    expect(await sandbox.readSettings()).toEqual({ marker: 'edited' });
    expect(await readFile(instructions, 'utf8')).toBe('second');
    await switchProfile('first');
    await switchProfile('second');
    expect(await sandbox.readSettings()).toEqual({ marker: 'edited' });
    expect(await readFile(instructions, 'utf8')).toBe('second');
    expect((await readdir(sandbox.claudeDir)).sort()).toEqual(['CLAUDE.md', 'settings.json']);
  });

  it('keeps unmanaged files both before and after the failing copy', async () => {
    const instructions = join(sandbox.claudeDir, 'CLAUDE.md');
    const skills = join(sandbox.claudeDir, 'skills');
    await writeFile(instructions, 'target');
    await mkdir(skills);
    await createProfile('full', { full: true, managedPaths: ['CLAUDE.md', 'skills'] });
    await createProfile('plain');
    await writeFile(instructions, 'personal');
    await mkdir(skills);
    await writeFile(join(skills, 'mine'), 'user data');
    fault.failCopy = true;
    await expect(switchProfile('full')).rejects.toThrow(/simulated/);
    expect(await readFile(instructions, 'utf8')).toBe('personal');
    expect(await readFile(join(skills, 'mine'), 'utf8')).toBe('user data');
    expect((await readdir(sandbox.claudeDir)).sort()).toEqual(['CLAUDE.md', 'settings.json', 'skills']);
  });

  it('restores the outgoing profile and never overwrites its saved settings on retry', async () => {
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'full1-skill');
    await createProfile('full1', { template: 'zai', apiKey: 'FULL1-SECRET-0123456789', full: true, managedPaths: ['skills'] });
    await createProfile('other', { template: 'anthropic' });
    await sandbox.writeSettings({ env: { MARKER: 'other-profile-settings', OTHER_KEY: 'OTHER-KEY-VALUE' } });

    fault.failCopy = true;
    await expect(switchProfile('full1')).rejects.toThrow(/simulated/);
    fault.failCopy = false;

    // Live settings are back to the outgoing profile's, and state still agrees.
    expect((await sandbox.readSettings()).env.OTHER_KEY).toBe('OTHER-KEY-VALUE');
    expect((await readState()).activeProfile).toBe('other');

    // Retrying must not clobber "other" with full1's settings.
    await switchProfile('full1');
    const storedOther = await readFile(join(sandbox.homeDir, 'profiles', 'other', 'settings.json'), 'utf-8');
    expect(storedOther).toContain('OTHER-KEY-VALUE');
    expect(storedOther).not.toContain('FULL1-SECRET-0123456789');
    expect((await readState()).activeProfile).toBe('full1');
  });
});

describe('a failed create', () => {
  it('does not resurrect a deleted live file from an older mirror', async () => {
    const path = join(sandbox.claudeDir, 'CLAUDE.md');
    await writeFile(path, 'old');
    await createProfile('full', { full: true, managedPaths: ['CLAUDE.md'] });
    await rm(path);
    fault.failRenameTo = 'state.json';
    await expect(createProfile('plain')).rejects.toThrow(/simulated rename/);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect((await readState()).activeProfile).toBe('full');
    expect(await readFile(join(sandbox.homeDir, 'profiles', 'full', 'CLAUDE.md'), 'utf8')).toBe('old');
  });

  it('never deletes live files the new full profile was copying', async () => {
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'user-skill');

    fault.failCopy = true;
    await expect(
      createProfile('full1', { template: 'zai', apiKey: 'FULL1-SECRET-0123456789', full: true, managedPaths: ['skills'] })
    ).rejects.toThrow(/simulated/);
    fault.failCopy = false;

    // The outgoing profile never managed skills/, so it is the user's data and must survive the rollback.
    expect(await readFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'utf-8')).toBe('user-skill');
    expect((await sandbox.readSettings()).env.MARKER).toBe('other-profile-settings');
    expect((await readState()).activeProfile).not.toBe('full1');
  });
});

it('undoes an active profile rename when committing state fails', async () => {
  await createProfile('old');
  fault.failRenameTo = 'state.json';
  await expect(renameProfile('old', 'new')).rejects.toThrow(/simulated rename/);
  expect((await readState()).activeProfile).toBe('old');
  expect((await readdir(join(sandbox.homeDir, 'profiles'))).sort()).toEqual(['default', 'old']);
  await renameProfile('old', 'new');
  expect((await readState()).activeProfile).toBe('new');
});

it('keeps the previous managed copy if installing the staged directory fails', async () => {
  const dest = join(sandbox.claudeDir, 'skills');
  await mkdir(dest);
  await writeFile(join(dest, 'mine'), 'original');
  const source = join(sandbox.claudeDir, 'source');
  await mkdir(source);
  fault.failRenameTo = 'skills';
  await expect(replacePath(source, dest)).rejects.toThrow(/simulated rename/);
  expect(await readFile(join(dest, 'mine'), 'utf8')).toBe('original');
  expect((await readdir(sandbox.claudeDir)).sort()).toEqual(['settings.json', 'skills', 'source']);
});
