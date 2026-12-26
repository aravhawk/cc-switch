import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { account, changeAccount, type Account } from '../src/codex/accounts.js';
import { editConfig } from '../src/codex/config.js';
import { Document } from '../src/codex/toml.js';
import { createSandbox, type Sandbox } from './helpers.js';

const fault = vi.hoisted(() => ({ fail: false }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: async (...args: Parameters<typeof fs.rename>) => {
    if (fault.fail) throw new Error('interrupted');
    return fs.rename(...args);
  } };
});

let sandbox: Sandbox;
let target: Account;
let file: string;
beforeEach(async () => {
  sandbox = await createSandbox();
  await changeAccount('create', 'work');
  target = await account('work');
  file = join(target.home, 'config.toml');
});
afterEach(async () => {
  fault.fail = false;
  await sandbox.cleanup();
});

it('only replaces targeted tokens, preserving CRLF, comments, quoted keys and unknown tables', async () => {
  const text = "# header\r\n'model'  = 'old' # pin\r\n[features]\r\na = false # comment\r\n[[future]]\r\nx=999999999999999999";
  await writeFile(file, text);
  await editConfig(target, { model: 'new', feature: ['a=true', 'b=false'] });
  expect(await readFile(file, 'utf8')).toBe(text.replace("'old'", '"new"').replace('false', 'true').replace('[[', 'b = false\r\n[['));
});

it('writes separate native profiles and defines only Responses endpoints', async () => {
  await editConfig(target, { provider: 'local', baseUrl: 'http://localhost:1234/v1', envKey: 'LOCAL_KEY' });
  const profile = await editConfig(target, { profile: 'review', provider: 'local', permissions: ':read-only', effort: 'high' });
  expect(profile).toBe(join(target.home, 'review.config.toml'));
  expect(await readFile(profile, 'utf8')).toContain('default_permissions = ":read-only"');
  const base = new Document(await readFile(file, 'utf8'));
  expect(base.value('model_providers.local.wire_api')).toBe('responses');
  expect(base.has('profiles')).toBe(false);
  await expect(editConfig(target, { provider: 'bad', baseUrl: 'http://example.com' })).rejects.toThrow();
  await expect(editConfig(target, { profile: '../escape' })).rejects.toThrow();
  await expect(editConfig(await account('default'), { model: 'x' })).rejects.toThrow(/unmanaged/);
});

it('adds a provider inside an inline provider map without rewriting its neighbors', async () => {
  const existing = 'old = { name = "Old" } } # keep';
  await writeFile(file, 'model_providers = { ' + existing + '\n');
  await editConfig(target, { provider: 'local', baseUrl: 'http://localhost:1234/v1' });
  const doc = new Document(await readFile(file, 'utf8'));
  expect(doc.text).toContain(existing);
  expect(doc.value('model_provider')).toBe('local');
  expect(doc.value('model_providers.local.base_url')).toBe('http://localhost:1234/v1');
  expect(doc.value('model_providers.local.wire_api')).toBe('responses');
});

it.each(['sandbox_mode = "read-only"', '[sandbox_workspace_write]'])('rejects incompatible base and overlay permissions with %s', async text => {
  await writeFile(file, text);
  await expect(editConfig(target, { profile: 'review', permissions: ':workspace' })).rejects.toThrow(/conflicts/);
  await expect(editConfig(target, { permissions: ':workspace' })).rejects.toThrow(/conflicts/);
  expect(await readFile(file, 'utf8')).toBe(text);
});

it('leaves the original intact on parse or atomic rename failure', async () => {
  await writeFile(file, 'key = "sensitive');
  await expect(editConfig(target, { model: 'new' })).rejects.toThrow(/^Invalid TOML\./);
  await writeFile(file, 'model = "old"');
  fault.fail = true;
  await expect(editConfig(target, { model: 'new' })).rejects.toThrow(/interrupted/);
  expect(await readFile(file, 'utf8')).toBe('model = "old"');
});

it('edits inline flags without changing neighboring tokens or comments', async () => {
  const text = 'features = { "x" = false, local = true } # pinned\r\n';
  await writeFile(file, text);
  await editConfig(target, { feature: ['x=true'] });
  expect(await readFile(file, 'utf8')).toBe(text.replace('false', 'true'));
});

it.each([
  ['{ x=true }', '{  }'],
  ['{ local=false, x=true }', '{ local=false  }'],
  ['{ x=true, # keep,\n local=false, }', '{  # keep,\n local=false, }'],
  ['{ local=false, x=true, }', '{ local=false,  }'],
])('removes only the selected inline flag and one separator from %s', (before, after) => {
  const doc = new Document('features = ' + before);
  expect(doc.set('features.x', undefined).text).toBe('features = ' + after);
});
