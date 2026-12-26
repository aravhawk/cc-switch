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

it('keeps sharing a feature when the source switches to inline TOML', async () => {
  await writeFile(source, '[features]\nx=true\n');
  await syncAccount(target, { prefs: 'features.x' });
  await writeFile(source, 'features = { x = false, y = true }\n');
  expect(await syncAccount(target)).toEqual([]);
  expect(await readFile(config, 'utf8')).toBe('[features]\nx = false\n');
});

it('adds, updates and cleans shared flags alongside local inline features', async () => {
  const local = 'features = { local=true } # keep\r\n';
  await writeFile(config, local);
  await writeFile(source, '[features]\nx=true\n');
  await syncAccount(target, { prefs: 'features.x' });
  expect(await readFile(config, 'utf8')).toContain('x = true');
  await writeFile(source, '[features]\nx=false\n');
  await syncAccount(target);
  expect(await readFile(config, 'utf8')).toContain('x = false');
  await syncAccount(target, {}, true);
  expect(await readFile(config, 'utf8')).toMatch(/^features = \{ +local=true *\} # keep\r\n$/);
});

it('refuses to sync a standalone server into an inline MCP map', async () => {
  const local = 'mcp_servers = {}\n';
  await writeFile(config, local);
  await writeFile(source, '[mcp_servers.docs]\ncommand="docs"\n');
  await expect(syncAccount(target, { mcp: 'docs' })).rejects.toThrow(/standalone MCP/);
  expect(await readFile(config, 'utf8')).toBe(local);
});

it('rejects non-standalone shared MCP definitions without removing the previous server', async () => {
  await writeFile(source, '[mcp_servers.docs]\ncommand="docs"\n');
  await syncAccount(target, { mcp: 'docs' });
  const before = await readFile(config, 'utf8');
  await writeFile(source, 'mcp_servers = { docs = { command="docs" } }\n');
  await expect(syncAccount(target)).rejects.toThrow(/standalone MCP/);
  expect(await readFile(config, 'utf8')).toBe(before);
});

it.each(['features = false', 'features = []', '[[features]]', '[[features.x]]', '[features.x]\ny = true'])(
  'keeps a previously synced flag intact when the source has an invalid shape: %s', async invalid => {
    await writeFile(source, '[features]\nx=true\n');
    await syncAccount(target, { prefs: 'features.x' });
    const before = await readFile(config, 'utf8');
    await writeFile(source, invalid);
    await expect(syncAccount(target)).rejects.toThrow(/Invalid shared preference type/);
    expect(await readFile(config, 'utf8')).toBe(before);
  }
);

it('respects a local deletion after skipping an unsupported local value', async () => {
  await writeFile(source, 'model="one"\n');
  await syncAccount(target, { prefs: 'model' });
  await writeFile(config, 'model = { name="local" }\n');
  expect(await syncAccount(target)).toEqual(['model']);
  await writeFile(config, '');
  await writeFile(source, 'model="two"\n');
  expect(await syncAccount(target)).toEqual(['model']);
  expect(await readFile(config, 'utf8')).toBe('');
});
