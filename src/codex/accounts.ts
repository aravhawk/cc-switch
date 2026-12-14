import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readRegistry, withRegistryLock, writeRegistry } from '../core/registry.js';
import { ensurePrivateDir, isNotFound, PRIVATE_DIR_MODE } from '../fs-utils.js';
import { getCcSwitchDir } from '../paths.js';
import { assertValidProfileName } from '../validation.js';

export const codexRoot = () => resolve(getCcSwitchDir(), 'codex');
const statePath = () => join(codexRoot(), 'state.json');
const homes = () => join(codexRoot(), 'homes');

interface Entry {
  name: string;
  id: string;
  removed?: boolean;
}
interface Registry {
  active: string;
  accounts: Entry[];
}
export interface Account {
  name: string;
  home: string;
  managed: boolean;
}

export async function checkPath(path: string, directory = false, optional = false) {
  try {
    const info = await lstat(path);
    if (directory ? !info.isDirectory() : !info.isFile()) throw new Error(`Unexpected file or link at ${path}`);
  } catch (error) {
    if (!optional || !isNotFound(error)) throw error;
  }
}

async function readAccounts(): Promise<Registry> {
  await checkPath(statePath(), false, true);
  const state = await readRegistry(statePath(), () => ({ active: 'default', accounts: [] }),
    'Restore the registry from a backup.') as Registry;
  const invalid = new Error('Invalid Codex registry. Restore it from a backup.');
  if (!Array.isArray(state?.accounts)) throw invalid;
  const names = new Set(['default']);
  const ids = new Set<string>();
  for (const entry of state.accounts) {
    if (typeof entry?.name !== 'string' || typeof entry.id !== 'string' ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(entry.id) ||
        names.has(entry.name) || ids.has(entry.id) ||
        (entry.removed !== undefined && typeof entry.removed !== 'boolean')) throw invalid;
    assertValidProfileName(entry.name);
    names.add(entry.name);
    ids.add(entry.id);
  }
  if (!names.has(state.active) || state.accounts.some(a => a.removed && a.name === state.active)) throw invalid;
  return state;
}

function describe(entry?: Entry): Account {
  return entry
    ? { name: entry.name, home: join(homes(), entry.id), managed: true }
    : { name: 'default', home: join(homedir(), '.codex'), managed: false };
}

export async function listAccounts() {
  const state = await readAccounts();
  return {
    active: state.active,
    accounts: [describe(), ...state.accounts.filter(a => !a.removed).map(describe)],
    removed: state.accounts.filter(a => a.removed).map(describe),
  };
}

export async function account(name?: string): Promise<Account> {
  const { active, accounts } = await listAccounts();
  const selected = accounts.find(a => a.name === (name ?? active));
  if (!selected) throw new Error('Unknown Codex account. See cc-switch codex --list.');
  if (selected.managed) {
    await checkPath(homes(), true);
    await checkPath(selected.home, true);
  }
  return selected;
}

export function managed(account: Account): string {
  if (!account.managed) throw new Error('The default Codex home is unmanaged.');
  return account.home;
}

export type Change = 'create' | 'rename' | 'remove' | 'restore' | 'switch';

export async function changeAccount(action: Change, name: string, to?: string): Promise<void> {
  assertValidProfileName(name);
  await withRegistryLock(join(codexRoot(), 'registry.lock'), async () => {
    const state = await readAccounts();
    const entry = state.accounts.find(a => a.name === name);
    if (action === 'switch') {
      await account(name);
      state.active = name;
    } else if (action === 'create') {
      if (entry || name === 'default') throw new Error('Account already exists or is reserved. See --restore.');
      const added = { name, id: randomUUID() };
      await ensurePrivateDir(homes());
      await checkPath(homes(), true);
      const home = describe(added).home;
      await mkdir(home, { mode: PRIVATE_DIR_MODE });
      state.accounts.push(added);
      try {
        await writeRegistry(statePath(), state);
      } catch (error) {
        await rmdir(home).catch(() => undefined);
        throw error;
      }
      return;
    } else {
      if (!entry || Boolean(entry.removed) !== (action === 'restore')) throw new Error('Unknown managed Codex account.');
      if (action === 'rename') {
        if (!to) throw new Error('Specify the new account name.');
        assertValidProfileName(to);
        if (name === to) return;
        if (to === 'default' || state.accounts.some(a => a.name === to)) throw new Error('Account already exists.');
        entry.name = to;
        if (state.active === name) state.active = to;
      } else if (action === 'remove') {
        if (state.active === name) throw new Error('Switch away from the active account first.');
        entry.removed = true;
      } else {
        await checkPath(describe(entry).home, true);
        delete entry.removed;
      }
    }
    await writeRegistry(statePath(), state);
  });
}
