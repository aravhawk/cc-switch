import { mkdir, readFile, readlink, symlink, unlink, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanIsolated, isolatedEnvVars, MARKER_FILE, syncIsolated } from '../src/parallel.js';
import { createProfile } from '../src/profiles.js';
import { getClaudeDir, getParallelDir } from '../src/paths.js';
import { createSandbox, type Sandbox } from './helpers.js';

let sandbox: Sandbox;

beforeEach(async () => {
  sandbox = await createSandbox();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await sandbox.cleanup();
});

it('keeps the same store and main config after changing directory inside a parallel shell', async () => {
  const store = relative(process.cwd(), sandbox.homeDir);
  vi.stubEnv('CC_SWITCH_HOME', store);
  const { dir } = await syncIsolated('default');
  const vars = isolatedEnvVars('default');
  for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);

  // Resolve the inherited store as a nested cc-switch would from another working directory.
  const cwd = join(process.cwd(), 'project');
  vi.stubEnv('CC_SWITCH_HOME', resolve(cwd, process.env.CC_SWITCH_HOME!));
  expect(getClaudeDir()).toBe(sandbox.claudeDir);
  expect(getParallelDir('default')).toBe(dir);
});

it.each(['sync', 'clean'])('%s keeps a shared link redirected by the session', async action => {
  await mkdir(join(sandbox.claudeDir, 'skills'));
  const { dir } = await syncIsolated('default');
  const link = join(dir, 'skills');
  const local = join(dir, 'my-skills');
  await mkdir(local);
  await writeFile(join(local, 'mine.md'), 'local');
  await unlink(link);
  await symlink(local, link, 'junction');
  const target = await readlink(link);

  if (action === 'sync') {
    await syncIsolated('default');
    await syncIsolated('default');
  } else {
    expect((await cleanIsolated('default')).kept).toContain('skills');
  }
  expect(await readlink(link)).toBe(target);
  expect(await readFile(join(link, 'mine.md'), 'utf8')).toBe('local');
});

it('isolates a managed directory even when the live path is a link', async () => {
  const source = join(sandbox.claudeDir, 'my-skills');
  await mkdir(source);
  await writeFile(join(source, 'mine.md'), 'original');
  await symlink(source, join(sandbox.claudeDir, 'skills'), 'junction');
  await createProfile('work', { full: true, managedPaths: ['skills'] });
  await writeFile(join(source, 'mine.md'), 'live');

  const { dir } = await syncIsolated('work');
  const copy = join(dir, 'skills', 'mine.md');
  expect(await readFile(copy, 'utf8')).toBe('live');
  await writeFile(copy, 'session');
  expect(await readFile(join(source, 'mine.md'), 'utf8')).toBe('live');
  expect(await readFile(join(sandbox.homeDir, 'profiles', 'work', 'skills', 'mine.md'), 'utf8')).toBe('original');
});

it('refreshes an untouched link when the main config moves', async () => {
  await mkdir(join(sandbox.claudeDir, 'skills'));
  const { dir } = await syncIsolated('default');
  const next = join(sandbox.homeDir, 'new-main');
  await mkdir(join(next, 'skills'), { recursive: true });
  await writeFile(join(next, 'settings.json'), '{}');
  await writeFile(join(next, 'skills', 'new.md'), 'new');
  vi.stubEnv('CLAUDE_CONFIG_DIR', next);

  expect((await syncIsolated('default')).linked).toContain('skills');
  expect(await readFile(join(dir, 'skills', 'new.md'), 'utf8')).toBe('new');
});

it('cleans unchanged links from a marker that predates recorded targets', async () => {
  await mkdir(join(sandbox.claudeDir, 'skills'));
  const { dir } = await syncIsolated('default');
  const path = join(dir, MARKER_FILE);
  const marker = JSON.parse(await readFile(path, 'utf8'));
  delete marker.sharedTargets;
  await writeFile(path, JSON.stringify(marker));

  expect((await cleanIsolated('default')).dirRemoved).toBe(true);
});

it.skipIf(process.platform === 'win32').each(['settings.json', MARKER_FILE])(
  'refuses to overwrite live settings via a linked %s, even with force', async file => {
    await createProfile('work');
    const { dir } = await syncIsolated('default');
    const link = join(dir, file);
    await unlink(link);
    await symlink(sandbox.settingsPath, link);
    await sandbox.writeSettings({ theme: 'user' });

    await expect.soft(syncIsolated('default', { force: true })).rejects.toThrow(/symbolic link/i);
    expect(await readlink(link)).toBe(sandbox.settingsPath);
    expect(await sandbox.readSettings()).toEqual({ theme: 'user' });
  }
);

it('refuses to sync into a profile directory linked to the main config', async () => {
  await createProfile('work');
  await sandbox.writeSettings({ theme: 'user' });
  await mkdir(join(sandbox.homeDir, 'parallel'));
  await symlink(sandbox.claudeDir, getParallelDir('default'), 'junction');

  await expect.soft(syncIsolated('default', { force: true })).rejects.toThrow(/symbolic link/i);
  expect(await sandbox.readSettings()).toEqual({ theme: 'user' });
  await expect(readFile(join(sandbox.claudeDir, MARKER_FILE))).rejects.toMatchObject({ code: 'ENOENT' });
});
