import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_PROFILE_NAME, readState, updateState, writeState } from '../src/state.js';
import { createSandbox, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
let statePath: string;

beforeEach(async () => {
  sandbox = await createSandbox();
  statePath = join(sandbox.homeDir, 'state.json');
});

afterEach(async () => {
  await sandbox.cleanup();
});

async function plantState(content: string): Promise<void> {
  await mkdir(sandbox.homeDir, { recursive: true });
  await writeFile(statePath, content);
}

describe('readState', () => {
  it('falls back to the implicit default profile without creating a state file', async () => {
    const state = await readState();
    expect(state.activeProfile).toBe(DEFAULT_PROFILE_NAME);
    expect(Number.isNaN(Date.parse(state.lastSyncedAt))).toBe(false);
    await expect(stat(statePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads what writeState wrote', async () => {
    await writeState({ activeProfile: 'work', lastSyncedAt: '2026-01-02T03:04:05.000Z' });
    expect(await readState()).toEqual({ activeProfile: 'work', lastSyncedAt: '2026-01-02T03:04:05.000Z' });
  });

  it('fills in a missing or malformed timestamp instead of failing', async () => {
    await plantState(JSON.stringify({ activeProfile: 'work', lastSyncedAt: 42 }));
    const state = await readState();
    expect(state.activeProfile).toBe('work');
    expect(Number.isNaN(Date.parse(state.lastSyncedAt))).toBe(false);
  });

  it('reports a file that is not JSON as corrupt, naming the file', async () => {
    await plantState('{"activeProfile": "wor');
    await expect(readState()).rejects.toThrow(/State file is corrupt: .*state\.json/);
  });

  it.each([
    ['null', 'null'],
    ['an array', '[]'],
    ['a string', '"work"'],
    ['no active profile', '{}'],
    ['a non-string active profile', '{"activeProfile": 7}'],
    ['an empty name', '{"activeProfile": ""}'],
    ['a reserved name', '{"activeProfile": "help"}'],
    ['a path', '{"activeProfile": "a/b"}'],
    ['a name that is too long', JSON.stringify({ activeProfile: 'x'.repeat(65) })],
  ])('rejects %s as invalid', async (_label, content) => {
    await plantState(content);
    await expect(readState()).rejects.toThrow(/State file is invalid: .*state\.json/);
  });
});

describe('updateState', () => {
  it('changes the active profile, refreshes the timestamp and returns the new state', async () => {
    await writeState({ activeProfile: 'a', lastSyncedAt: '2020-01-01T00:00:00.000Z' });
    const updated = await updateState({ activeProfile: 'b' });
    expect(updated.activeProfile).toBe('b');
    expect(Date.parse(updated.lastSyncedAt)).toBeGreaterThan(Date.parse('2020-01-01T00:00:00.000Z'));
    expect(await readState()).toEqual(updated);
  });

  it('creates the state file from the implicit default', async () => {
    const updated = await updateState({});
    expect(updated.activeProfile).toBe(DEFAULT_PROFILE_NAME);
    expect(JSON.parse(await readFile(statePath, 'utf-8'))).toEqual(updated);
  });

  it('does not write over a corrupt state file', async () => {
    await plantState('not json');
    await expect(updateState({ activeProfile: 'b' })).rejects.toThrow(/corrupt/);
    expect(await readFile(statePath, 'utf-8')).toBe('not json');
  });

  it.skipIf(process.platform === 'win32')('writes the state file privately, ending in a newline', async () => {
    await updateState({ activeProfile: 'b' });
    expect((await stat(statePath)).mode & 0o777).toBe(0o600);
    expect((await stat(sandbox.homeDir)).mode & 0o777).toBe(0o700);
    expect((await readFile(statePath, 'utf-8')).endsWith('}\n')).toBe(true);
  });
});
