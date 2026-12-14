import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { account, changeAccount, type Account } from '../src/codex/accounts.js';
import { sharedDirectory, syncAccount } from '../src/codex/sync.js';
import { createSandbox, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
let target: Account;
let shared: string;
let config: string;
let source: string;
beforeEach(async () => {
  sandbox = await createSandbox();
  await changeAccount('create', 'work');
  target = await account('work');
  shared = await sharedDirectory();
  config = join(target.home, 'config.toml');
  source = join(shared, 'config.toml');
});
afterEach(async () => { await sandbox.cleanup(); });

it('advances untouched settings but preserves local edits, deletions and unrelated TOML', async () => {
  const local = '# keep\n[projects."abc"]\ntrust_level = "trusted"\n';
  await writeFile(config, local);
  await writeFile(source, 'model="one"\npersonality="friendly"\n[features]\nx=true\n');
  const instructions = join(target.home, 'AGENTS.md');
  await writeFile(join(shared, 'AGENTS.md'), 'one');
  await syncAccount(target, { prefs: 'model,features.x' });
  expect(await readFile(instructions, 'utf8')).toBe('one');
  await rm(instructions);
  await writeFile(config, (await readFile(config, 'utf8')).replace('"one"', '"local"'));
  for (const model of ['two', 'three']) {
    await writeFile(source, `model="${model}"\n[features]\nx=false\n`);
    await writeFile(join(shared, 'AGENTS.md'), model);
    expect(await syncAccount(target)).toEqual(['model', 'AGENTS.md']);
  }
  const result = await readFile(config, 'utf8');
  expect(result).toContain('model = "local"');
  expect(result).toContain('x = false');
  expect(result).toContain('[projects."abc"]\ntrust_level = "trusted"');
  expect(result).not.toContain('friendly');
  await expect(readFile(instructions)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('shares only selected servers, never attaching local credentials to a changed endpoint', async () => {
  const server = '[mcp_servers.docs]\nurl="https://example.org"\nenabled=false\n';
  await writeFile(source, server + '[mcp_servers.other]\ncommand="ignore"\n');
  await syncAccount(target, { mcp: 'docs' });
  const before = await readFile(config, 'utf8');
  expect(before).not.toContain('ignore');
  await writeFile(config, before + 'bearer_token_env_var="LOCAL"\n');
  await writeFile(source, server.replace('.org', '.com'));
  expect(await syncAccount(target)).toEqual(['mcp_servers.docs']);
  expect(await readFile(config, 'utf8')).toContain('example.org');
  await writeFile(source, server + '[mcp_servers.docs.env]\nTOKEN="private"');
  await expect(syncAccount(target)).rejects.toThrow(/MCP/);
  expect(await readFile(config, 'utf8')).not.toContain('private');
});

it('refuses trust, database, credentials and unmanaged destinations', async () => {
  for (const prefs of ['projects', 'sqlite_home', 'model_providers', 'auth', 'cli_auth_credentials_store']) {
    await expect(syncAccount(target, { prefs })).rejects.toThrow(/Unsupported/);
  }
  await expect(syncAccount(await account('default'))).rejects.toThrow(/unmanaged/);
});

it('removes deleted upstream fields and whole server tables without erasing comments', async () => {
  await writeFile(source, 'model="old"\n[mcp_servers.docs]\ncommand="docs"\nargs=["--stdio"]');
  await syncAccount(target, { prefs: 'model', mcp: 'docs' });
  await writeFile(config, '# retained\n' + await readFile(config, 'utf8'));
  await writeFile(source, '');
  await syncAccount(target);
  expect((await readFile(config, 'utf8')).trim()).toBe('# retained');
});
