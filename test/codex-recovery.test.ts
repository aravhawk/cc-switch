import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { account, changeAccount, type Account } from '../src/codex/accounts.js';
import { sharedDirectory, syncAccount } from '../src/codex/sync.js';
import { createSandbox, type Sandbox } from './helpers.js';

const fault = vi.hoisted(() => ({ path: '' }));
vi.mock('../src/fs-utils.js', async original => {
  const fs = await original<typeof import('../src/fs-utils.js')>();
  return { ...fs, atomicWrite: async (...args: Parameters<typeof fs.atomicWrite>) => {
    if (args[0] === fault.path) throw new Error('interrupted');
    return fs.atomicWrite(...args);
  } };
});

let sandbox: Sandbox;
let target: Account;
beforeEach(async () => {
  sandbox = await createSandbox();
  await changeAccount('create', 'work');
  target = await account('work');
});
afterEach(async () => {
  fault.path = '';
  await sandbox.cleanup();
});

it.each(['write', 'deletion'])('remembers a completed config %s after two interrupted instruction updates', async change => {
  const shared = await sharedDirectory();
  const source = join(shared, 'config.toml');
  const config = join(target.home, 'config.toml');
  const instructions = join(target.home, 'AGENTS.md');
  await writeFile(source, 'model="initial"\n');
  await syncAccount(target, { prefs: 'model' });
  await writeFile(source, change === 'write' ? 'model="one"\n' : '');
  await writeFile(join(shared, 'AGENTS.md'), 'shared');
  fault.path = instructions;
  for (let i = 0; i < 2; i++) {
    await expect(syncAccount(target)).rejects.toThrow('interrupted');
    expect((await readFile(config, 'utf8')).trim()).toBe(change === 'write' ? 'model = "one"' : '');
  }
  fault.path = '';
  await writeFile(source, 'model="two"\n');
  expect(await syncAccount(target)).toEqual([]);
  expect((await readFile(config, 'utf8')).trim()).toBe('model = "two"');
  expect(await readFile(instructions, 'utf8')).toBe('shared');
});
