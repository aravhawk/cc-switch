import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { codexCommand } from '../src/codex/cli.js';
import { account, changeAccount, type Account } from '../src/codex/accounts.js';
import { codexEnv, shellEnv, shellInit } from '../src/codex/launch.js';
import { sharedDirectory, syncAccount } from '../src/codex/sync.js';
import { launch } from '../src/core/launcher.js';
import { createSandbox, type Sandbox } from './helpers.js';

vi.mock('../src/core/launcher.js', async original => ({
  ...(await original<typeof import('../src/core/launcher.js')>()),
  launch: vi.fn(async () => 0),
}));

let sandbox: Sandbox;
let target: Account;
beforeEach(async () => {
  sandbox = await createSandbox();
  await changeAccount('create', 'work');
  target = await account('work');
});
afterEach(async () => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
  await sandbox.cleanup();
});

it.each([
  [['--login', 'work'], ['login']],
  [['--login', 'work', '--with-api-key'], ['login', '--with-api-key']],
  [['--status', 'work'], ['login', 'status']],
  [['--logout', 'work'], ['logout']],
  [['--run', 'work', '--', '--profile', 'review', 'a b'], ['--profile', 'review', 'a b']],
])('delegates %j to Codex on PATH without passing credentials', async (input, args) => {
  vi.stubEnv('OPENAI_API_KEY', 'fixture');
  await codexCommand(input);
  expect(launch).toHaveBeenCalledWith('codex', args, expect.objectContaining({ CODEX_HOME: target.home }), expect.any(String));
  expect(vi.mocked(launch).mock.calls[0]![2]).not.toHaveProperty('OPENAI_API_KEY');
});

it('prevents mixed actions, path traversal and unexpected login modifiers', async () => {
  for (const args of [['--run', 'work', '--logout', 'work'], ['--status', 'work', '--with-api-key'], ['--sync', '../work']]) {
    await expect(codexCommand(args)).rejects.toThrow();
  }
  expect(launch).not.toHaveBeenCalled();
});

it('quotes fixed homes and passes arbitrary arguments through all three shell functions', async () => {
  vi.stubEnv('CODEX_SQLITE_HOME', 'private-value');
  const quoted = { name: 'default', managed: false, home: join(sandbox.homeDir, "a'b $c") };
  for (const kind of ['posix', 'fish', 'powershell'] as const) {
    const script = await shellEnv(quoted, kind);
    expect(script).toContain('CODEX_SQLITE_HOME');
    expect(script).not.toContain('private-value');
    expect(script).toContain('CODEX_HOME');
    expect(shellInit(kind)).toContain('cc-switch codex --run --');
  }
});

it('requires explicit custom key forwarding and rejects explicit shared database paths', async () => {
  const file = join(target.home, 'config.toml');
  await writeFile(file, '[model_providers.work]\nenv_key="WORK_TOKEN"');
  const source = { WORK_TOKEN: 'fixture' };
  expect((await codexEnv(target, source)).env.WORK_TOKEN).toBeUndefined();
  expect((await codexEnv(target, source, [], 'WORK_TOKEN')).env.WORK_TOKEN).toBe('fixture');
  await writeFile(file, 'sqlite_home="/outside"');
  await expect(codexEnv(target)).rejects.toThrow(/sqlite_home/);
});

it('checks Codex profile and config option values before launch', async () => {
  await writeFile(join(target.home, 'review.config.toml'), 'sqlite_home="/outside"');
  for (const args of [
    ['-preview'], ['-p=review'], ['-c=sqlite_home="/outside"'], ['--config', ' sqlite_home = "/outside"'],
  ]) {
    await expect.soft(codexEnv(target, {}, args)).rejects.toThrow(/sqlite_home/);
  }
});

it('forwards literal prompts that look like Codex settings', async () => {
  await writeFile(join(target.home, 'review.config.toml'), 'sqlite_home="/outside"');
  for (const args of [['exec', 'sqlite_home=example'], ['exec', '--', '--profile=review']]) {
    await expect.soft(codexEnv(target, {}, args)).resolves.toBeDefined();
  }
});

it('cleans only unchanged shared content and retains all account data', async () => {
  const shared = await sharedDirectory();
  await writeFile(join(shared, 'config.toml'), 'personality="friendly"');
  await writeFile(join(shared, 'AGENTS.md'), 'original');
  await syncAccount(target, { prefs: 'personality' });
  const files = ['AGENTS.md', 'history.jsonl', 'state.sqlite', 'auth.json', '.credentials.json', 'review.config.toml'];
  for (const file of files) await writeFile(join(target.home, file), 'local');
  await codexCommand(['--clean', 'work']);
  expect((await readFile(join(target.home, 'config.toml'), 'utf8')).trim()).toBe('');
  for (const file of files) expect(await readFile(join(target.home, file), 'utf8')).toBe('local');
});
