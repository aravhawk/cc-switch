import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { account, changeAccount, listAccounts } from '../src/codex/accounts.js';
import { launchCodex } from '../src/codex/launch.js';
import { createSandbox, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
beforeEach(async () => {
  sandbox = await createSandbox();
  await changeAccount('create', 'personal');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await sandbox.cleanup();
});

it('renames the selected account without moving auth and protects active and unmanaged homes', async () => {
  const { home } = await account('personal');
  await writeFile(join(home, 'auth.json'), 'opaque fixture');
  await changeAccount('switch', 'personal');
  await changeAccount('rename', 'personal', 'work');
  expect(await account()).toEqual({ name: 'work', home, managed: true });
  await expect(changeAccount('remove', 'work')).rejects.toThrow(/active/);
  await expect(changeAccount('remove', 'default')).rejects.toThrow();
  await changeAccount('switch', 'default');
  await changeAccount('remove', 'work');
  await expect(account('work')).rejects.toThrow();
  await changeAccount('restore', 'work');
  expect(await readFile(join((await account('work')).home, 'auth.json'), 'utf8')).toBe('opaque fixture');
  expect(await readFile(join(sandbox.homeDir, 'codex/state.json'), 'utf8')).not.toContain('opaque');
});

it('serializes registry updates and rejects invalid names and duplicate homes', async () => {
  await Promise.all(['a', 'b'].map(name => changeAccount('create', name)));
  expect((await listAccounts()).accounts).toHaveLength(4);
  await expect(changeAccount('create', '../escape')).rejects.toThrow();
  await expect(changeAccount('rename', 'a', 'b')).rejects.toThrow();
  await writeFile(join(sandbox.homeDir, 'codex/state.json'), JSON.stringify({
    active: 'a', accounts: [{ name: 'a', id: '../escape' }],
  }));
  await expect(account('a')).rejects.toThrow(/Invalid/);
});

it('runs concurrent child CLIs with separate homes, literal arguments and no inherited overrides', async () => {
  await changeAccount('create', 'work');
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_SQLITE_HOME', 'OPENAI_BASE_URL', 'CODEX_HOME']) {
    vi.stubEnv(key, 'inherited');
  }
  const script = `
    const { CODEX_HOME, OPENAI_API_KEY, CODEX_API_KEY, CODEX_SQLITE_HOME, OPENAI_BASE_URL } = process.env;
    if (OPENAI_API_KEY || CODEX_API_KEY || CODEX_SQLITE_HOME || OPENAI_BASE_URL) process.exit(1);
    require('fs').writeFileSync(require('path').join(CODEX_HOME, 'result'), process.argv[1]);
    process.exit(7);
  `;
  await Promise.all(['personal', 'work'].map(async name => {
    const selected = await account(name);
    const arg = name + ' $literal';
    expect(await launchCodex(selected, ['-e', script, '--', arg], process.execPath)).toBe(7);
    expect(await readFile(join(selected.home, 'result'), 'utf8')).toBe(arg);
  }));
  expect((await listAccounts()).active).toBe('default');
  expect(process.env.CODEX_HOME).toBe('inherited');
});
