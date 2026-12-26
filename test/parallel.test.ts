import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, readdir, readlink, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type Sandbox } from './helpers.js';

// Never touch the real macOS Keychain from tests.
const keychain = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../src/keychain.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/keychain.js')>();
  return {
    ...actual,
    deleteKeychainLogin: async (dir: string) => {
      keychain.calls.push(dir);
      return 'not-found' as const;
    },
  };
});

const {
  cleanIsolated,
  detectShell,
  formatShellEnv,
  inspectIsolated,
  isolatedEnvVars,
  listIsolated,
  MARKER_FILE,
  syncAllIsolated,
  syncIsolated,
} = await import('../src/parallel.js');
const { createProfile, deleteProfile, setProfileApiKey, switchProfile, listProfiles } = await import('../src/profiles.js');
const { readState } = await import('../src/state.js');
const { getClaudeDir, getParallelDir, isolatedProfileOf, OUTER_CONFIG_DIR_ENV } = await import('../src/paths.js');
const { keychainServiceName, deleteKeychainLogin: realDelete } = await vi.importActual<typeof import('../src/keychain.js')>('../src/keychain.js');
const { overlayProviderSettings } = await import('../src/settings.js');

let sandbox: Sandbox;
const posixModes = process.platform !== 'win32';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

beforeEach(async () => {
  sandbox = await createSandbox({ env: { DISABLE_TELEMETRY: '1' }, permissions: { allow: ['Bash(ls)'] } });
  keychain.calls.length = 0;
});

afterEach(async () => {
  delete process.env[OUTER_CONFIG_DIR_ENV];
  await sandbox.cleanup();
});

const isolatedSettings = async (name: string) =>
  JSON.parse(await readFile(join(getParallelDir(name), 'settings.json'), 'utf-8')) as Record<string, any>;
const exists = (path: string) => lstat(path).then(() => true, () => false);

/** Snapshot of everything global switching owns, to prove parallel operations never write it. */
async function globalSnapshot() {
  const stateText = await readFile(join(sandbox.homeDir, 'state.json'), 'utf-8').catch(() => '');
  const profiles: Record<string, string> = {};
  for (const name of await readdir(join(sandbox.homeDir, 'profiles')).catch(() => [] as string[])) {
    profiles[name] = await readFile(join(sandbox.homeDir, 'profiles', name, 'settings.json'), 'utf-8').catch(() => '');
  }
  return { live: await readFile(sandbox.settingsPath, 'utf-8'), stateText, profiles };
}

async function threeProfiles() {
  await createProfile('glm', { template: 'zai', apiKey: 'GLM-SECRET-0123456789' });
  await createProfile('ds', { template: 'deepseek', apiKey: 'DS-SECRET-0123456789' });
  await createProfile('bedrock', { template: 'bedrock', env: { AWS_REGION: 'us-west-2' } });
}

describe('materializing an isolated directory', () => {
  it('writes the profile settings privately and leaves the global switch alone', async () => {
    await threeProfiles();
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'shared skill');
    await writeFile(join(sandbox.claudeDir, 'CLAUDE.md'), 'global instructions');
    const before = await globalSnapshot();

    const result = await syncIsolated('glm');

    expect(result.settings).toBe('created');
    expect(result.dir).toBe(getParallelDir('glm'));
    expect((await isolatedSettings('glm')).env).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic',
      ANTHROPIC_AUTH_TOKEN: 'GLM-SECRET-0123456789',
      DISABLE_TELEMETRY: '1',
    });
    expect((await readState()).activeProfile).toBe('bedrock');
    expect(await globalSnapshot()).toEqual(before);

    if (posixModes) {
      expect((await stat(result.dir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(sandbox.homeDir, 'parallel'))).mode & 0o777).toBe(0o700);
      expect((await stat(join(result.dir, 'settings.json'))).mode & 0o777).toBe(0o600);
      expect((await stat(join(result.dir, MARKER_FILE))).mode & 0o777).toBe(0o600);
    }
  });

  it('links paths the profile does not manage to the main config', async () => {
    await createProfile('glm', { template: 'zai', apiKey: 'GLM-SECRET-0123456789' });
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'shared skill');
    await writeFile(join(sandbox.claudeDir, 'CLAUDE.md'), 'global instructions');

    const result = await syncIsolated('glm');
    const dir = getParallelDir('glm');
    expect(await readFile(join(dir, 'skills', 'a.md'), 'utf-8')).toBe('shared skill');
    if (result.warnings.length === 0) {
      expect(result.linked.sort()).toEqual(['CLAUDE.md', 'skills']);
      expect(await readFile(join(dir, 'CLAUDE.md'), 'utf-8')).toBe('global instructions');
    } else {
      // Windows without the symlink privilege: directories still link (junctions), files are reported.
      expect(process.platform).toBe('win32');
      expect(result.warnings.join(' ')).toMatch(/Could not link CLAUDE\.md/);
    }
    // Missing paths in the main config are not linked.
    expect(await exists(join(dir, 'agents'))).toBe(false);

    // Edits in either place are the same file.
    await writeFile(join(sandbox.claudeDir, 'skills', 'b.md'), 'new');
    expect(await readFile(join(dir, 'skills', 'b.md'), 'utf-8')).toBe('new');
  });

  it('links to the main config by absolute path when CLAUDE_CONFIG_DIR is relative', async () => {
    await threeProfiles();
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'shared skill');
    await writeFile(join(sandbox.claudeDir, 'CLAUDE.md'), 'global instructions');
    process.env.CLAUDE_CONFIG_DIR = relative(process.cwd(), sandbox.claudeDir);

    const first = await syncIsolated('glm');
    expect(first.linked).toContain('skills');
    const dir = getParallelDir('glm');
    // Junctions (Windows) are always absolute; symbolic links must be made absolute by cc-switch.
    expect(await readFile(join(dir, 'skills', 'a.md'), 'utf-8')).toBe('shared skill');
    if (first.warnings.length === 0) {
      expect(await readFile(join(dir, 'CLAUDE.md'), 'utf-8')).toBe('global instructions');
    }
    if (process.platform !== 'win32') {
      expect(await readlink(join(dir, 'CLAUDE.md'))).toBe(join(sandbox.claudeDir, 'CLAUDE.md'));
      expect(await readlink(join(dir, 'skills'))).toBe(join(sandbox.claudeDir, 'skills'));
      // Links are recognized as current on the next sync instead of being recreated.
      expect((await syncIsolated('glm')).linked).toEqual([]);
    }
    expect(await readFile(join(dir, 'skills', 'a.md'), 'utf-8')).toBe('shared skill');
  });

  it('uses the live settings for the globally active profile, including the implicit default', async () => {
    await sandbox.writeSettings({ env: { LIVE_ONLY: 'yes' } });
    const result = await syncIsolated('default');
    expect(result.settings).toBe('created');
    expect((await isolatedSettings('default')).env.LIVE_ONLY).toBe('yes');
    // Still no stored copy: nothing global was written.
    expect(await exists(join(sandbox.homeDir, 'profiles', 'default'))).toBe(false);
  });

  it('gives a full profile its own copies of the paths it manages', async () => {
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'mine.md'), 'full skill');
    await createProfile('full1', { template: 'zai', apiKey: 'FULL-SECRET-0123456789', full: true, managedPaths: ['skills'] });
    await createProfile('other');
    // Switching to a settings-only profile moved full1's skills out of the main config.
    expect(await exists(join(sandbox.claudeDir, 'skills'))).toBe(false);
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'mine.md'), 'other skill');

    const result = await syncIsolated('full1');
    const isolatedSkills = join(getParallelDir('full1'), 'skills');
    expect(result.copied).toEqual(['skills']);
    expect((await lstat(isolatedSkills)).isSymbolicLink()).toBe(false);
    expect(await readFile(join(isolatedSkills, 'mine.md'), 'utf-8')).toBe('full skill');
    // The global copy belongs to the active profile and is untouched.
    expect(await readFile(join(sandbox.claudeDir, 'skills', 'mine.md'), 'utf-8')).toBe('other skill');
  });

  it('rejects a missing or invalid profile name without creating anything', async () => {
    await expect(syncIsolated('nope')).rejects.toThrow('Profile "nope" does not exist');
    await expect(syncIsolated('../evil')).rejects.toThrow(/cannot contain|can only contain/);
    await expect(syncIsolated('')).rejects.toThrow(/cannot be empty/);
    expect(await exists(join(sandbox.homeDir, 'parallel', 'nope'))).toBe(false);
  });

  it.skipIf(!posixModes || isRoot)('reports a permission failure clearly', async () => {
    await createProfile('glm', { template: 'zai', apiKey: 'GLM-SECRET-0123456789' });
    const root = join(sandbox.homeDir, 'parallel');
    await mkdir(root, { recursive: true });
    await chmod(root, 0o500);
    try {
      await expect(syncIsolated('glm')).rejects.toThrow(/Permission denied/);
    } finally {
      await chmod(root, 0o700);
    }
  });

  it('tightens permissions of a directory that already exists', async () => {
    await createProfile('glm', { template: 'zai', apiKey: 'GLM-SECRET-0123456789' });
    const dir = getParallelDir('glm');
    await mkdir(dir, { recursive: true, mode: 0o755 });
    await chmod(dir, 0o755);
    await syncIsolated('glm');
    if (posixModes) expect((await stat(dir)).mode & 0o777).toBe(0o700);
  });
});

describe('re-syncing an existing isolated directory', () => {
  it('still picks up profile updates after a session only reorders env keys', async () => {
    await sandbox.writeSettings({ env: { A: '1', B: '2' } });
    const { dir } = await syncIsolated('default');
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ env: { B: '2', A: '1' } }));
    await syncIsolated('default');

    await sandbox.writeSettings({ env: { A: 'updated', B: '2' } });
    await syncIsolated('default');
    expect((await isolatedSettings('default')).env.A).toBe('updated');
  });

  it('picks up profile updates when the copy was not changed in the session', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    await setProfileApiKey('glm', 'GLM-ROTATED-0123456789');

    const result = await syncIsolated('glm');
    expect(result.settings).toBe('updated');
    expect((await isolatedSettings('glm')).env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-ROTATED-0123456789');

    expect((await syncIsolated('glm')).settings).toBe('unchanged');
  });

  it('keeps changes made in the session but always takes provider and key from the profile', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    const path = join(getParallelDir('glm'), 'settings.json');
    const inSession = await isolatedSettings('glm');
    inSession.permissions.allow.push('Bash(npm test)');
    inSession.env.ANTHROPIC_BASE_URL = 'https://tampered.example.com';
    await writeFile(path, JSON.stringify(inSession));
    await setProfileApiKey('glm', 'GLM-ROTATED-0123456789');

    const result = await syncIsolated('glm');
    expect(result.settings).toBe('merged');
    const merged = await isolatedSettings('glm');
    expect(merged.permissions.allow).toEqual(['Bash(ls)', 'Bash(npm test)']);
    expect(merged.env.ANTHROPIC_BASE_URL).toBe('https://api.z.ai/api/anthropic');
    expect(merged.env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-ROTATED-0123456789');

    // --force replaces the copy entirely.
    expect((await syncIsolated('glm', { force: true })).settings).toBe('updated');
    expect((await isolatedSettings('glm')).permissions.allow).toEqual(['Bash(ls)']);
  });

  it('keeps session changes across repeated syncs until forced', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    const path = join(getParallelDir('glm'), 'settings.json');
    const inSession = await isolatedSettings('glm');
    inSession.permissions.allow.push('Bash(npm test)');
    inSession.hooks = { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] };
    await writeFile(path, JSON.stringify(inSession));

    expect((await syncIsolated('glm')).settings).toBe('merged');
    // The merged file is now exactly what cc-switch last wrote; it must still not be replaced.
    for (let i = 0; i < 3; i++) {
      expect((await syncIsolated('glm')).settings).toBe('unchanged');
      const current = await isolatedSettings('glm');
      expect(current.permissions.allow).toEqual(['Bash(ls)', 'Bash(npm test)']);
      expect(current.hooks.Stop[0].hooks[0].command).toBe('echo done');
    }
    expect((await inspectIsolated('glm'))?.settingsChanged).toBe(false);

    // Profile updates still arrive, merged over the session's changes.
    await setProfileApiKey('glm', 'GLM-ROTATED-0123456789');
    expect((await syncIsolated('glm')).settings).toBe('merged');
    await setProfileApiKey('glm', 'GLM-ROTATED-AGAIN-0123456789');
    expect((await syncIsolated('glm')).settings).toBe('merged');
    const merged = await isolatedSettings('glm');
    expect(merged.env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-ROTATED-AGAIN-0123456789');
    expect(merged.permissions.allow).toEqual(['Bash(ls)', 'Bash(npm test)']);
    expect(merged.hooks).toBeDefined();

    // --force replaces everything, and from then on the copy is plain again.
    expect((await syncIsolated('glm', { force: true })).settings).toBe('updated');
    expect((await isolatedSettings('glm')).permissions.allow).toEqual(['Bash(ls)']);
    expect((await isolatedSettings('glm')).hooks).toBeUndefined();
    await setProfileApiKey('glm', 'GLM-ROTATED-THIRD-0123456789');
    expect((await syncIsolated('glm')).settings).toBe('updated');
    expect(await readFile(path, 'utf-8')).toBe(await readFile(join(sandbox.homeDir, 'profiles', 'glm', 'settings.json'), 'utf-8'));
  });

  it('keeps session changes when the bookkeeping predates override tracking', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    const path = join(getParallelDir('glm'), 'settings.json');
    const inSession = await isolatedSettings('glm');
    inSession.permissions.allow.push('Bash(npm test)');
    await writeFile(path, JSON.stringify(inSession));
    await syncIsolated('glm');

    const markerPath = join(getParallelDir('glm'), MARKER_FILE);
    const { sessionOverrides: _dropped, ...older } = JSON.parse(await readFile(markerPath, 'utf-8'));
    await writeFile(markerPath, JSON.stringify(older));

    await syncIsolated('glm');
    expect((await isolatedSettings('glm')).permissions.allow).toEqual(['Bash(ls)', 'Bash(npm test)']);
  });

  it('replaces an isolated settings.json that is not valid JSON', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    await writeFile(join(getParallelDir('glm'), 'settings.json'), '{ broken');
    const result = await syncIsolated('glm');
    expect(result.settings).toBe('replaced-invalid');
    expect(result.warnings.join(' ')).toMatch(/not valid JSON/);
    expect((await isolatedSettings('glm')).env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-SECRET-0123456789');
  });

  it('keeps a managed copy edited in the session unless forced', async () => {
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'mine.md'), 'v1');
    await createProfile('full1', { template: 'zai', apiKey: 'FULL-SECRET-0123456789', full: true, managedPaths: ['skills'] });
    await createProfile('other');
    await syncIsolated('full1');

    const isolatedFile = join(getParallelDir('full1'), 'skills', 'mine.md');
    await writeFile(isolatedFile, 'edited in session');
    const kept = await syncIsolated('full1');
    expect(kept.kept).toEqual(['skills']);
    expect(kept.warnings.join(' ')).toMatch(/--force/);
    expect(await readFile(isolatedFile, 'utf-8')).toBe('edited in session');

    const forced = await syncIsolated('full1', { force: true });
    expect(forced.copied).toEqual(['skills']);
    expect(await readFile(isolatedFile, 'utf-8')).toBe('v1');
  });

  it('never replaces data Claude Code created in the isolated directory', async () => {
    await createProfile('glm', { template: 'zai', apiKey: 'GLM-SECRET-0123456789' });
    await syncIsolated('glm');
    const dir = getParallelDir('glm');
    await mkdir(join(dir, 'agents'), { recursive: true });
    await writeFile(join(dir, 'agents', 'session.md'), 'made in session');
    await mkdir(join(sandbox.claudeDir, 'agents'), { recursive: true });

    await syncIsolated('glm', { force: true });
    expect(await readFile(join(dir, 'agents', 'session.md'), 'utf-8')).toBe('made in session');
    expect((await lstat(join(dir, 'agents'))).isSymbolicLink()).toBe(false);
  });

  it('syncs every isolated directory and skips orphans', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    await syncIsolated('ds');
    await deleteProfile('ds');
    const { results, skipped } = await syncAllIsolated();
    expect(results.map(r => r.name)).toEqual(['glm']);
    expect(skipped).toEqual(['ds']);
  });

  it('skips an orphan even when a differently cased profile now exists', async () => {
    await createProfile('Work');
    await syncIsolated('Work');
    await switchProfile('default');
    await deleteProfile('Work');
    await createProfile('work');
    expect((await syncAllIsolated()).skipped).toEqual(['Work']);
    if (await exists(getParallelDir('work'))) {
      await expect(syncIsolated('work', { force: true })).rejects.toThrow(/isolated directory/i);
    } else {
      expect((await syncIsolated('work')).settings).toBe('created');
    }
    expect((await inspectIsolated('Work'))?.profileExists).toBe(false);
  });

  it('does not inspect or purge an isolated directory under a different spelling', async () => {
    const { dir } = await syncIsolated('default');
    const history = join(dir, 'history.jsonl');
    await writeFile(history, 'session');
    expect.soft(await inspectIsolated('Default')).toBeUndefined();
    await expect.soft(cleanIsolated('Default', { purge: true })).rejects.toThrow(/no isolated directory/i);
    expect.soft(keychain.calls).toEqual([]);
    expect(await readFile(history, 'utf8')).toBe('session');
  });
});

describe('isolation between concurrent profiles', () => {
  it('materializes several profiles at once, each with only its own credentials', async () => {
    await threeProfiles();
    await createProfile('or', { template: 'openrouter', apiKey: 'OR-SECRET-0123456789', models: { model: 'some/model' } });
    const before = await globalSnapshot();

    const names = ['glm', 'ds', 'bedrock', 'or', 'default'];
    const results = await Promise.all(names.map(name => syncIsolated(name)));
    expect(results.map(r => r.name)).toEqual(names);

    expect((await isolatedSettings('glm')).env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-SECRET-0123456789');
    expect((await isolatedSettings('ds')).env.ANTHROPIC_AUTH_TOKEN).toBe('DS-SECRET-0123456789');
    expect((await isolatedSettings('or')).env.ANTHROPIC_AUTH_TOKEN).toBe('OR-SECRET-0123456789');
    const bedrock = await isolatedSettings('bedrock');
    expect(bedrock.env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
    expect(bedrock.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(JSON.stringify(bedrock)).not.toMatch(/SECRET/);

    expect(await globalSnapshot()).toEqual(before);
  });

  it('serializes concurrent syncs of the same profile', async () => {
    await threeProfiles();
    const results = await Promise.all(Array.from({ length: 6 }, () => syncIsolated('glm')));
    expect(results.filter(r => r.settings === 'created')).toHaveLength(1);
    const dir = getParallelDir('glm');
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp') || name.endsWith('.lock'))).toEqual([]);
    expect((await isolatedSettings('glm')).env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-SECRET-0123456789');
  });

  it('is not disturbed by global switches running at the same time', async () => {
    await threeProfiles();
    await createProfile('a', { template: 'deepseek', apiKey: 'A-SECRET-0123456789' });
    await createProfile('b', { template: 'zai', apiKey: 'B-SECRET-0123456789' });

    await Promise.all([
      (async () => {
        for (let i = 0; i < 4; i++) await switchProfile(i % 2 === 0 ? 'a' : 'b');
      })(),
      ...['glm', 'ds', 'bedrock'].map(async name => {
        for (let i = 0; i < 3; i++) await syncIsolated(name);
      }),
    ]);

    expect((await isolatedSettings('glm')).env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-SECRET-0123456789');
    expect((await isolatedSettings('ds')).env.ANTHROPIC_AUTH_TOKEN).toBe('DS-SECRET-0123456789');
    expect((await readState()).activeProfile).toBe('b');
    expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe('B-SECRET-0123456789');
    // The profiles' saved copies were not mixed up.
    const stored = await globalSnapshot();
    expect(stored.profiles.a).toContain('A-SECRET-0123456789');
    expect(stored.profiles.glm).toContain('GLM-SECRET-0123456789');
  });

  it('points a launched process at its own directory and remembers the main config', async () => {
    await threeProfiles();
    const vars = isolatedEnvVars('glm');
    expect(vars).toEqual({
      CLAUDE_CONFIG_DIR: getParallelDir('glm'),
      [OUTER_CONFIG_DIR_ENV]: sandbox.claudeDir,
      CC_SWITCH_PROFILE: 'glm',
    });
    expect(JSON.stringify(vars)).not.toMatch(/SECRET/);
    expect(isolatedEnvVars('ds').CLAUDE_CONFIG_DIR).not.toBe(vars.CLAUDE_CONFIG_DIR);
  });
});

describe('running cc-switch inside a parallel session', () => {
  it('keeps global commands on the main config', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    const vars = isolatedEnvVars('glm');
    process.env.CLAUDE_CONFIG_DIR = vars.CLAUDE_CONFIG_DIR;
    process.env[OUTER_CONFIG_DIR_ENV] = vars[OUTER_CONFIG_DIR_ENV];

    expect(getClaudeDir()).toBe(sandbox.claudeDir);
    await switchProfile('ds');
    expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe('DS-SECRET-0123456789');
    expect((await isolatedSettings('glm')).env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-SECRET-0123456789');
    // The nested launch records the same main config, not the isolated directory.
    expect(isolatedEnvVars('bedrock')[OUTER_CONFIG_DIR_ENV]).toBe(sandbox.claudeDir);
  });

  it('refuses global commands when it cannot tell where the main config is', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    process.env.CLAUDE_CONFIG_DIR = getParallelDir('glm');
    expect(() => getClaudeDir()).toThrow(/isolated cc-switch directory/);
    await expect(switchProfile('ds')).rejects.toThrow(/isolated cc-switch directory/);
    await expect(listProfiles()).rejects.toThrow(/isolated cc-switch directory/);
  });

  it('recognizes isolated directories only under the parallel root', async () => {
    expect(isolatedProfileOf(getParallelDir('glm'))).toBe('glm');
    expect(isolatedProfileOf(join(getParallelDir('glm'), 'projects'))).toBe('glm');
    expect(isolatedProfileOf(sandbox.claudeDir)).toBeUndefined();
    expect(isolatedProfileOf(join(sandbox.homeDir, 'parallel'))).toBeUndefined();
    expect(isolatedProfileOf(join(sandbox.homeDir, 'profiles', 'glm'))).toBeUndefined();
  });
});

describe('inspecting and cleaning up', () => {
  async function withSession(name: string) {
    await syncIsolated(name);
    const dir = getParallelDir(name);
    // What Claude Code writes on its own.
    await mkdir(join(dir, 'projects', '-repo'), { recursive: true });
    await writeFile(join(dir, 'projects', '-repo', 'session.jsonl'), '{}');
    await writeFile(join(dir, 'history.jsonl'), '{}');
    await writeFile(join(dir, '.claude.json'), '{"hasCompletedOnboarding":true}');
    await writeFile(join(dir, '.credentials.json'), '{"claudeAiOauth":{}}');
    return dir;
  }

  it('lists isolated directories with their status', async () => {
    await threeProfiles();
    await withSession('glm');
    await syncIsolated('ds');
    await writeFile(join(getParallelDir('ds'), 'settings.json'), '{"env":{}}');
    await deleteProfile('ds');

    const entries = await listIsolated();
    expect(entries.map(e => e.name)).toEqual(['ds', 'glm']);
    const [ds, glm] = entries;
    expect(ds).toMatchObject({ profileExists: false, settingsChanged: true, hasSessions: false });
    expect(glm).toMatchObject({ profileExists: true, settingsChanged: false, hasSessions: true, hasLoginFile: true });
    expect(glm!.syncedAt).toMatch(/^\d{4}-/);
    expect(await inspectIsolated('bedrock')).toBeUndefined();
  });

  it('removes only what cc-switch wrote and keeps sessions, history and login', async () => {
    await threeProfiles();
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'shared skill');
    const dir = await withSession('glm');

    const result = await cleanIsolated('glm');
    expect(result.purged).toBe(false);
    expect(result.removed.sort()).toEqual(['settings.json', 'skills']);
    expect(result.kept).toEqual(['.claude.json', '.credentials.json', 'history.jsonl', 'projects']);
    expect(result.dirRemoved).toBe(false);
    expect(await exists(join(dir, 'settings.json'))).toBe(false);
    expect(await exists(join(dir, MARKER_FILE))).toBe(false);
    expect(await readFile(join(dir, 'projects', '-repo', 'session.jsonl'), 'utf-8')).toBe('{}');
    // The link was removed, not followed.
    expect(await readFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'utf-8')).toBe('shared skill');
    expect(keychain.calls).toEqual([]);

    // The next run re-materializes it.
    expect((await syncIsolated('glm')).settings).toBe('created');
  });

  it('removes the directory when nothing else is left', async () => {
    await threeProfiles();
    await syncIsolated('glm');
    const result = await cleanIsolated('glm');
    expect(result.dirRemoved).toBe(true);
    expect(await exists(getParallelDir('glm'))).toBe(false);
  });

  it('keeps managed copies edited in the session', async () => {
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'mine.md'), 'v1');
    await createProfile('full1', { template: 'zai', apiKey: 'FULL-SECRET-0123456789', full: true, managedPaths: ['skills'] });
    await createProfile('other');
    await syncIsolated('full1');
    await writeFile(join(getParallelDir('full1'), 'skills', 'mine.md'), 'edited');
    const result = await cleanIsolated('full1');
    expect(result.kept).toEqual(['skills']);
  });

  it('purges everything only when asked, without following links', async () => {
    await threeProfiles();
    await mkdir(join(sandbox.claudeDir, 'skills'), { recursive: true });
    await writeFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'shared skill');
    await writeFile(join(sandbox.claudeDir, 'CLAUDE.md'), 'global');
    const dir = await withSession('glm');

    const result = await cleanIsolated('glm', { purge: true });
    expect(result).toMatchObject({ purged: true, dirRemoved: true, keychain: 'not-found' });
    expect(await exists(dir)).toBe(false);
    expect(keychain.calls).toEqual([dir]);
    expect(await readFile(join(sandbox.claudeDir, 'skills', 'a.md'), 'utf-8')).toBe('shared skill');
    expect(await readFile(join(sandbox.claudeDir, 'CLAUDE.md'), 'utf-8')).toBe('global');
    // Global profiles are untouched.
    expect((await readState()).activeProfile).toBe('bedrock');
  });

  it('reports a missing isolated directory', async () => {
    await threeProfiles();
    await expect(cleanIsolated('glm')).rejects.toThrow('Profile "glm" has no isolated directory');
    await expect(cleanIsolated('../x')).rejects.toThrow();
  });
});

describe('shell output', () => {
  const vars = { CLAUDE_CONFIG_DIR: "/home/o'neil/x y", CC_SWITCH_PROFILE: 'p' };

  it('quotes values for each shell', () => {
    expect(formatShellEnv(vars, 'posix')).toBe("export CLAUDE_CONFIG_DIR='/home/o'\\''neil/x y'\nexport CC_SWITCH_PROFILE='p'");
    expect(formatShellEnv(vars, 'fish')).toBe("set -gx CLAUDE_CONFIG_DIR '/home/o\\'neil/x y';\nset -gx CC_SWITCH_PROFILE 'p';");
    expect(formatShellEnv(vars, 'powershell')).toBe("$env:CLAUDE_CONFIG_DIR = '/home/o''neil/x y'\n$env:CC_SWITCH_PROFILE = 'p'");
  });

  it('detects the shell', () => {
    expect(detectShell({ SHELL: '/usr/local/bin/fish' }, 'darwin')).toBe('fish');
    expect(detectShell({ SHELL: '/bin/zsh' }, 'linux')).toBe('posix');
    expect(detectShell({}, 'win32')).toBe('powershell');
    expect(detectShell({}, 'linux')).toBe('posix');
  });
});

describe('macOS Keychain naming', () => {
  it('matches the per-directory entry Claude Code uses', () => {
    const dir = '/Users/me/.cc-switch/parallel/work';
    const expected = createHash('sha256').update(dir).digest('hex').slice(0, 8);
    expect(keychainServiceName(dir)).toBe(`Claude Code-credentials-${expected}`);
    expect(keychainServiceName(dir)).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
  });

  it('does nothing outside macOS (the login file goes with the directory)', async () => {
    expect(await realDelete('/tmp/x', 'linux')).toBe('unsupported');
    expect(await realDelete('/tmp/x', 'win32')).toBe('unsupported');
  });
});

describe('overlayProviderSettings', () => {
  it('refreshes or removes gateway header helpers while keeping local changes', () => {
    const local = { theme: 'dark', customHeadersHelper: 'old-gateway' };
    const source = { customHeadersHelper: 'new-gateway' };
    expect(overlayProviderSettings(local, source)).toEqual({ theme: 'dark', ...source });
    expect(overlayProviderSettings(local, {})).toEqual({ theme: 'dark' });
  });

  it('replaces provider, key and login settings and keeps the rest', () => {
    const target = {
      model: 'claude-opus-4-1',
      apiKeyHelper: '/old/helper',
      permissions: { allow: ['Bash(x)'] },
      env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'old', MY_VAR: 'keep' },
    };
    const source = {
      env: { ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'new' },
      forceLoginMethod: 'claudeai',
    };
    const result = overlayProviderSettings(target, source);
    expect(result.env).toEqual({ ANTHROPIC_BASE_URL: 'https://api.z.ai/api/anthropic', ANTHROPIC_AUTH_TOKEN: 'new', MY_VAR: 'keep' });
    expect(result.apiKeyHelper).toBeUndefined();
    expect(result.forceLoginMethod).toBe('claudeai');
    expect(result.permissions).toEqual({ allow: ['Bash(x)'] });
    // A pinned Claude model cannot be sent to a custom endpoint.
    expect(result.model).toBeUndefined();
  });

  it('keeps a portable model alias and native settings', () => {
    const result = overlayProviderSettings({ model: 'opus', env: { CLAUDE_CODE_USE_BEDROCK: '1' } }, { env: {} });
    expect(result.model).toBe('opus');
    expect(result.env).toBeUndefined();
  });
});
