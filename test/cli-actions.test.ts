import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCommandLine } from '../src/cli.js';
import { createSandbox, type Sandbox } from './helpers.js';

let sandbox: Sandbox;
let out: string[];
let err: string[];

const KEY = 'sk-test-0123456789';

beforeEach(async () => {
  sandbox = await createSandbox({ env: {} });
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => void out.push(stripVTControlCharacters(args.join(' '))));
  vi.spyOn(console, 'error').mockImplementation((...args) => void err.push(args.join(' ')));
  process.exitCode = undefined;
});

afterEach(async () => {
  process.exitCode = undefined;
  await sandbox.cleanup();
});

async function run(...args: string[]) {
  process.exitCode = undefined;
  out.length = 0;
  err.length = 0;
  await runCommandLine(args);
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return code;
}

async function listedNames(): Promise<string[]> {
  expect(await run('--list', '--json')).toBe(0);
  return JSON.parse(out.join('\n')).profiles.map((p: { name: string }) => p.name);
}

/** Run with the given variables set (undefined = unset), restoring the environment afterwards. */
async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(Object.keys(vars).map(name => [name, process.env[name]]));
  const apply = (values: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  apply(vars);
  try {
    return await fn();
  } finally {
    apply(previous);
  }
}

describe('profile name casing', () => {
  it.each([['--delete'], ['--rename', 'other'], ['--switch']])('protects the active profile on %s', async (action, ...rest) => {
    expect(await run('--create', 'Work')).toBe(0);
    await sandbox.writeSettings({ marker: 'live edit' });
    expect(await run(action, 'work', ...rest)).toBe(1);
    expect(await listedNames()).toEqual(['Work', 'default']);
    expect(await sandbox.readSettings()).toEqual({ marker: 'live edit' });
  });

  it.each(['--create', '--rename'])('keeps DEFAULT separate from the implicit default on %s', async action => {
    const caseSensitive = !existsSync(join(sandbox.claudeDir, 'SETTINGS.JSON'));
    const args = action === '--rename' ? ['Work'] : [];
    if (args.length) await mkdir(join(sandbox.homeDir, 'profiles', 'Work'), { recursive: true });
    expect(await run(action, ...args, 'DEFAULT')).toBe(caseSensitive ? 0 : 1);
    expect(await run('--create', 'other')).toBe(0);
    expect((await listedNames()).sort()).toEqual(['other', 'default', ...(caseSensitive ? ['DEFAULT'] : args)].sort());
  });

  it('protects the stored spelling when an earlier switch saved a case alias', async () => {
    expect(await run('--create', 'Work')).toBe(0);
    await writeFile(join(sandbox.homeDir, 'state.json'), JSON.stringify({ activeProfile: 'work' }));
    const aliasesWork = existsSync(join(sandbox.homeDir, 'profiles', 'work'));
    expect(await run('--delete', 'Work')).toBe(aliasesWork ? 1 : 0);
  });
});

describe('--rename', () => {
  beforeEach(async () => {
    expect(await run('--create', 'a')).toBe(0);
    expect(await run('--create', 'b')).toBe(0);
  });

  it('accepts "<old> <new>" and "<old> --to <new>", and follows the active profile', async () => {
    expect(await run('--rename', 'a', 'c')).toBe(0);
    expect(out).toEqual(['Renamed profile "a" to "c"']);

    expect(await run('--rename', 'b', '--to', 'd')).toBe(0);
    expect(out).toEqual(['Renamed profile "b" to "d"']);

    expect(await run('--current')).toBe(0);
    expect(out).toEqual(['Current profile: "d"']);
    expect(await listedNames()).toEqual(['d', 'c', 'default']);
  });

  it('treats renaming to the same name as a successful no-op', async () => {
    expect(await run('--rename', 'a', 'a')).toBe(0);
    expect(out).toEqual(['Profile name unchanged']);
    expect(await listedNames()).toEqual(['b', 'a', 'default']);
  });

  it('explains what is missing or wrong, without renaming anything', async () => {
    const cases: Array<[string[], RegExp]> = [
      [['--to', 'x'], /Missing old profile name for --rename/],
      [['--rename', 'a'], /Missing new profile name for --rename/],
      [['--rename', 'a', 'x', 'y'], /Provide only two names for --rename/],
      [['--rename', 'a', 'x', '--to', 'y'], /Use either "--rename <old> <new>" or "--rename <old> --to <new>"/],
      [['--rename', 'nope', 'x'], /Profile "nope" does not exist/],
      [['--rename', 'a', 'default'], /Profile "default" already exists/],
      [['--rename', 'a', 'b'], /Profile "b" already exists/],
      [['--rename', 'a', 'bad/name'], /Invalid new profile name/],
      [['--rename', 'a', 'help'], /reserved/],
    ];
    for (const [args, message] of cases) {
      expect(await run(...args), args.join(' ')).toBe(1);
      expect(err.join('\n'), args.join(' ')).toMatch(message);
      expect(out, args.join(' ')).toEqual([]);
    }
    expect(await listedNames()).toEqual(['b', 'a', 'default']);
  });
});

describe('--delete', () => {
  it('deletes a stored profile but never the active one', async () => {
    expect(await run('--create', 'a')).toBe(0);
    expect(await run('--create', 'b')).toBe(0);

    expect(await run('--delete', 'b')).toBe(1);
    expect(err.join('\n')).toMatch(/Cannot delete active profile "b"\. Switch to another profile first\./);

    expect(await run('--delete', 'a')).toBe(0);
    expect(out).toEqual(['Deleted profile "a"']);
    expect(await listedNames()).toEqual(['b', 'default']);

    expect(await run('--delete', 'a')).toBe(1);
    expect(err.join('\n')).toMatch(/Profile "a" does not exist/);
  });
});

describe('--current, --show and --test', () => {
  it('report the implicit default profile of a fresh install', async () => {
    expect(await run('--current')).toBe(0);
    expect(out).toEqual(['Current profile: "default" (missing)']);

    expect(await run('--current', '--json')).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({ name: 'default', exists: false, provider: null });

    expect(await run('--show')).toBe(0);
    expect(out.join('\n')).toContain('default (active)');

    expect(await run('--show', '--json')).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      name: 'default',
      active: true,
      type: 'settings',
      provider: 'anthropic',
      baseUrl: null,
      credential: null,
      apiKey: null,
      settingsPath: sandbox.settingsPath,
    });
  });

  it('name the provider of the active profile and never print its key', async () => {
    expect(await run('--create', 'ds', '--template', 'deepseek', '--api-key', KEY)).toBe(0);

    expect(await run('--current', '--json')).toBe(0);
    expect(JSON.parse(out.join('\n'))).toEqual({ name: 'ds', exists: true, provider: 'deepseek' });

    expect(await run('--show')).toBe(0);
    expect(out.join('\n')).toContain('ds (active)');
    expect(out.join('\n')).toContain('...6789');
    expect(out.join('\n') + err.join('\n')).not.toContain(KEY);

    expect(await run('--show', 'nope')).toBe(1);
    expect(err.join('\n')).toMatch(/Profile "nope" does not exist/);
  });

  it('--test has nothing to probe for a profile that talks to Claude directly, and makes no request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));

    expect(await run('--test')).toBe(0);
    expect(out.join('\n')).toMatch(/SKIPPED\s+default: This profile talks to Claude directly/);

    expect(await run('--test', 'default', '--json')).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ profile: 'default', status: 'skipped' });

    expect(await run('--test', 'nope')).toBe(1);
    expect(err.join('\n')).toMatch(/Profile "nope" does not exist/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('--test fails with exit code 1 when the endpoint cannot be reached, without printing the key', async () => {
    expect(await run('--create', 'ds', '--template', 'deepseek', '--api-key', KEY)).toBe(0);
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(`connect ECONNREFUSED (key ${KEY})`));

    expect(await run('--test', 'ds')).toBe(1);
    expect(out.join('\n')).toMatch(/FAILED\s+ds: Could not connect to /);
    expect(out.join('\n') + err.join('\n')).not.toContain(KEY);

    expect(await run('--test', 'ds', '--json')).toBe(1);
    expect(JSON.parse(out.join('\n'))).toMatchObject({ profile: 'ds', status: 'unreachable' });
    expect(out.join('\n')).not.toContain(KEY);
  });
});

describe('--set-key and --refresh', () => {
  beforeEach(async () => {
    expect(await run('--create', 'ds', '--template', 'deepseek', '--api-key', KEY)).toBe(0);
  });

  it('replaces the key from a named variable or the fallback variable, without echoing it', async () => {
    await withEnv({ CCS_NEW_KEY: 'sk-rotated-aaaaaaaaaaaa', CC_SWITCH_API_KEY: undefined }, async () => {
      expect(await run('--set-key', 'ds', '--api-key-env', 'CCS_NEW_KEY')).toBe(0);
    });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^Updated ANTHROPIC_(AUTH_TOKEN|API_KEY) for profile "ds"$/);
    expect(Object.values((await sandbox.readSettings()).env)).toContain('sk-rotated-aaaaaaaaaaaa');
    expect(Object.values((await sandbox.readSettings()).env)).not.toContain(KEY);

    await withEnv({ CC_SWITCH_API_KEY: 'sk-fallback-bbbbbbbbbbbb' }, async () => {
      expect(await run('--set-key', 'ds')).toBe(0);
    });
    expect(Object.values((await sandbox.readSettings()).env)).toContain('sk-fallback-bbbbbbbbbbbb');
    expect(out.join('\n') + err.join('\n')).not.toMatch(/sk-(rotated|fallback)/);
  });

  it('asks for a key source instead of prompting when there is no terminal', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      await withEnv({ CC_SWITCH_API_KEY: undefined }, async () => {
        expect(await run('--set-key', 'ds')).toBe(1);
      });
    } finally {
      if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
    expect(err.join('\n')).toMatch(/An API key is required for profile "ds"\. Provide it with --api-key-env <NAME>, --api-key-stdin, or the CC_SWITCH_API_KEY variable\./);
    expect(Object.values((await sandbox.readSettings()).env)).toContain(KEY);
  });

  it('refuses to set a key on a profile without a custom endpoint, or on an unknown profile', async () => {
    expect(await run('--set-key', 'default', '--api-key', 'sk-other-cccccccccccc')).toBe(1);
    expect(err.join('\n')).toMatch(/does not use a custom provider endpoint/);
    expect(await run('--set-key', 'nope', '--api-key', 'sk-other-cccccccccccc')).toBe(1);
    expect(err.join('\n')).toMatch(/Profile "nope" does not exist/);
    expect(err.join('\n')).not.toContain('sk-other-cccccccccccc');
  });

  it('--refresh re-applies the provider defaults and keeps the key', async () => {
    const before = await sandbox.readSettings();
    await sandbox.writeSettings({ ...before, env: { ...before.env, ANTHROPIC_DEFAULT_SONNET_MODEL: 'an-outdated-model' } });

    expect(await run('--refresh', 'ds')).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^Applied the latest .+ defaults to profile "ds"$/);
    expect(await sandbox.readSettings()).toEqual(before);

    expect(await run('--refresh', 'nope')).toBe(1);
    expect(err.join('\n')).toMatch(/Profile "nope" does not exist/);
  });
});

describe('argument handling', () => {
  it('prints help for the "help" word', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    expect(await run('help')).toBe(0);
    const text = stdout.mock.calls.map(call => String(call[0])).join('');
    expect(text).toContain('Usage: cc-switch');
    expect(text).toContain('CC_SWITCH_HOME');
  });

  it('rejects stray arguments and a "--" separator outside --run', async () => {
    // Commander rejects a second positional argument itself, before any profile is touched.
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await run('a', 'b')).toBe(1);
    expect(stderr.mock.calls.join('')).toMatch(/too many arguments/);
    expect(out).toEqual([]);

    const cases: Array<[string[], RegExp]> = [
      [['--list', '--', '--resume'], /Arguments after "--" are only used with --run\./],
      [['--verify', '--list'], /--verify can only be used with --create\./],
      [['--full', '--current'], /--full can only be used with --create\./],
      [['--switch', 'nope'], /Profile "nope" does not exist/],
      [['nope'], /Profile "nope" does not exist/],
      [['bad/name'], /Profile name cannot contain/],
    ];
    for (const [args, message] of cases) {
      expect(await run(...args), args.join(' ')).toBe(1);
      expect(err.join('\n'), args.join(' ')).toMatch(message);
    }
  });

  it('switching to the profile that is already active is an error, not a silent success', async () => {
    expect(await run('--create', 'a')).toBe(0);
    expect(await run('a')).toBe(1);
    expect(err.join('\n')).toMatch(/Profile "a" is already active/);
    expect(await run('--switch', 'default')).toBe(0);
    expect(out[0]).toBe('Switched to profile "default"');
  });
});
