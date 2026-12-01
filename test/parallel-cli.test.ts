import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type Sandbox } from './helpers.js';

vi.mock('../src/keychain.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/keychain.js')>()),
  deleteKeychainLogin: async () => 'not-found' as const,
}));

const { runCommandLine } = await import('../src/cli.js');
const { readState } = await import('../src/state.js');

const GLM_KEY = 'GLM-CLI-SECRET-0123456789';
const DS_KEY = 'DS-CLI-SECRET-0123456789';

let sandbox: Sandbox;
let out: string[];
let err: string[];
let fakeClaude: string;

/**
 * A stand-in for Claude Code: `node fake-claude.mjs <report> [args...]` writes what it was started
 * with. --run is pointed at node through CC_SWITCH_CLAUDE_BIN, so this works on every platform.
 */
const FAKE_CLAUDE = `
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [report, ...args] = process.argv.slice(2);
const dir = process.env.CLAUDE_CONFIG_DIR;
writeFileSync(report, JSON.stringify({
  args,
  configDir: dir,
  outer: process.env.CC_SWITCH_OUTER_CLAUDE_CONFIG_DIR,
  profile: process.env.CC_SWITCH_PROFILE,
  settings: JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf-8')),
}));
process.exit(Number(process.env.FAKE_CLAUDE_EXIT ?? 0));
`;

beforeEach(async () => {
  sandbox = await createSandbox({ env: {} });
  fakeClaude = join(dirname(sandbox.claudeDir), 'fake-claude.mjs');
  await writeFile(fakeClaude, FAKE_CLAUDE);
  process.env.CC_SWITCH_CLAUDE_BIN = process.execPath;
  out = [];
  err = [];
  vi.spyOn(console, 'log').mockImplementation((...args) => void out.push(args.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...args) => void err.push(args.join(' ')));
  process.exitCode = undefined;
});

afterEach(async () => {
  delete process.env.CC_SWITCH_CLAUDE_BIN;
  delete process.env.FAKE_CLAUDE_EXIT;
  process.exitCode = undefined;
  await sandbox.cleanup();
});

async function run(...args: string[]) {
  process.exitCode = undefined;
  await runCommandLine(args);
  const code = process.exitCode ?? 0;
  process.exitCode = undefined;
  return code;
}

async function setup() {
  expect(await run('--create', 'glm', '--template', 'zai', '--api-key', GLM_KEY)).toBe(0);
  expect(await run('--create', 'ds', '--template', 'deepseek', '--api-key', DS_KEY)).toBe(0);
  out.length = 0;
  err.length = 0;
}

const reportPath = (name: string) => join(dirname(sandbox.claudeDir), `${name}.json`);
const readReport = async (name: string) => JSON.parse(await readFile(reportPath(name), 'utf-8'));
const parallelDir = (name: string) => join(sandbox.homeDir, 'parallel', name);

function expectNoSecrets() {
  const printed = [...out, ...err].join('\n');
  expect(printed).not.toContain(GLM_KEY);
  expect(printed).not.toContain(DS_KEY);
}

describe('--run', () => {
  it('starts Claude Code in the profile\'s own config directory without switching', async () => {
    await setup();
    const liveBefore = await readFile(sandbox.settingsPath, 'utf-8');

    expect(await run('--run', 'glm', '--', fakeClaude, reportPath('glm'), '--resume', '--model', 'x y')).toBe(0);

    const report = await readReport('glm');
    expect(report.args).toEqual(['--resume', '--model', 'x y']);
    expect(report.configDir).toBe(parallelDir('glm'));
    expect(report.outer).toBe(sandbox.claudeDir);
    expect(report.profile).toBe('glm');
    expect(report.settings.env.ANTHROPIC_AUTH_TOKEN).toBe(GLM_KEY);

    expect((await readState()).activeProfile).toBe('ds');
    expect(await readFile(sandbox.settingsPath, 'utf-8')).toBe(liveBefore);
    expectNoSecrets();
  });

  it('runs different profiles at the same time', async () => {
    await setup();
    const codes = await Promise.all([
      runCommandLine(['--run', 'glm', '--', fakeClaude, reportPath('a')]),
      runCommandLine(['--run', 'ds', '--', fakeClaude, reportPath('b')]),
      runCommandLine(['--run', 'glm', '--', fakeClaude, reportPath('c')]),
    ]);
    expect(codes).toEqual([true, true, true]);
    expect(process.exitCode ?? 0).toBe(0);
    const [a, b, c] = await Promise.all([readReport('a'), readReport('b'), readReport('c')]);
    expect(a.settings.env.ANTHROPIC_AUTH_TOKEN).toBe(GLM_KEY);
    expect(b.settings.env.ANTHROPIC_AUTH_TOKEN).toBe(DS_KEY);
    expect(c.configDir).toBe(a.configDir);
    expect(b.configDir).not.toBe(a.configDir);
    expect((await readState()).activeProfile).toBe('ds');
  });

  it('returns Claude Code\'s exit code', async () => {
    await setup();
    process.env.FAKE_CLAUDE_EXIT = '7';
    expect(await run('--run', 'glm', '--', fakeClaude, reportPath('x'))).toBe(7);
  });

  it('re-syncs the profile before each run', async () => {
    await setup();
    expect(await run('--run', 'glm', '--', fakeClaude, reportPath('first'))).toBe(0);
    process.env.CCS_ROTATED = 'GLM-ROTATED-0123456789';
    try {
      expect(await run('--set-key', 'glm', '--api-key-env', 'CCS_ROTATED')).toBe(0);
    } finally {
      delete process.env.CCS_ROTATED;
    }
    expect(await run('--run', 'glm', '--', fakeClaude, reportPath('second'))).toBe(0);
    expect((await readReport('second')).settings.env.ANTHROPIC_AUTH_TOKEN).toBe('GLM-ROTATED-0123456789');
  });

  it('handles missing names, unknown profiles and stray arguments', async () => {
    await setup();
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await run('--run')).toBe(1);
    expect(stderr.mock.calls.join('')).toMatch(/argument missing/);

    const cases: Array<[string[], RegExp]> = [
      [['--run', 'nope'], /Profile "nope" does not exist/],
      [['--run', 'glm', 'extra'], /after "--"/],
      [['--list', '--', 'x'], /only used with --run/],
      [['--run', 'glm', '--list'], /only one action/],
      [['--run', '../x'], /can only contain|cannot contain/],
    ];
    for (const [args, message] of cases) {
      err.length = 0;
      expect(await run(...args), args.join(' ')).toBe(1);
      expect(err.join('\n'), args.join(' ')).toMatch(message);
    }
    expect((await readState()).activeProfile).toBe('ds');
  });

  it('explains when Claude Code cannot be found', async () => {
    await setup();
    process.env.CC_SWITCH_CLAUDE_BIN = join(sandbox.claudeDir, 'no-such-claude');
    expect(await run('--run', 'glm')).toBe(1);
    expect(err.join('\n')).toMatch(/not found.*CC_SWITCH_CLAUDE_BIN/);
  });

  it('warns about provider variables exported in the shell', async () => {
    await setup();
    const saved = { CLAUDECODE: process.env.CLAUDECODE, ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL };
    delete process.env.CLAUDECODE;
    process.env.ANTHROPIC_BASE_URL = 'https://elsewhere.example.com';
    try {
      expect(await run('--run', 'glm', '--', fakeClaude, reportPath('w'))).toBe(0);
      expect(err.join('\n')).toMatch(/exports ANTHROPIC_BASE_URL/);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});

describe('--shell-env', () => {
  it('prints only eval-able commands, without secrets', async () => {
    await setup();
    expect(await run('--shell-env', 'glm', '--shell', 'posix')).toBe(0);
    expect(out).toHaveLength(1);
    const lines = out[0]!.split('\n');
    expect(lines[0]).toBe(`export CLAUDE_CONFIG_DIR='${parallelDir('glm')}'`);
    expect(lines).toContain(`export CC_SWITCH_PROFILE='glm'`);
    expect(lines.every(line => line.startsWith('export '))).toBe(true);
    expectNoSecrets();
    // The directory is ready for a "claude" started by hand.
    expect(JSON.parse(await readFile(join(parallelDir('glm'), 'settings.json'), 'utf-8')).env.ANTHROPIC_AUTH_TOKEN).toBe(GLM_KEY);
  });

  it('supports fish and PowerShell', async () => {
    await setup();
    expect(await run('--shell-env', 'ds', '--shell', 'fish')).toBe(0);
    expect(out[0]).toMatch(/^set -gx CLAUDE_CONFIG_DIR '/);
    out.length = 0;
    expect(await run('--shell-env', 'ds', '--shell', 'powershell')).toBe(0);
    expect(out[0]).toMatch(/^\$env:CLAUDE_CONFIG_DIR = '/);
  });

  it('validates its options', async () => {
    await setup();
    expect(await run('--list', '--shell', 'fish')).toBe(1);
    expect(err.join('\n')).toMatch(/--shell can only be used with --shell-env/);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(await run('--shell-env', 'ds', '--shell', 'tcsh')).toBe(1);
    expect(stderr.mock.calls.join('')).toMatch(/Allowed choices/);
  });
});

describe('--sync, --list-isolated and --clean', () => {
  it('syncs one or all isolated directories', async () => {
    await setup();
    expect(await run('--sync')).toBe(0);
    expect(out.join('\n')).toMatch(/No isolated directories yet/);

    out.length = 0;
    expect(await run('--sync', 'glm')).toBe(0);
    expect(out.join('\n')).toMatch(/Synced "glm" \(settings created/);
    expect(await run('--sync', 'ds')).toBe(0);

    out.length = 0;
    expect(await run('--sync', '--force')).toBe(0);
    expect(out.filter(line => line.startsWith('Synced')).length).toBe(2);
    expectNoSecrets();

    err.length = 0;
    expect(await run('--list', '--force')).toBe(1);
    expect(err.join('\n')).toMatch(/--force can only be used with --sync/);
  });

  it('lists isolated directories as text and JSON', async () => {
    await setup();
    expect(await run('--list-isolated')).toBe(0);
    expect(out.join('\n')).toMatch(/No isolated directories/);

    await run('--sync', 'glm');
    out.length = 0;
    expect(await run('--list-isolated', '--json')).toBe(0);
    const entries = JSON.parse(out.join('\n'));
    expect(entries).toEqual([
      expect.objectContaining({ name: 'glm', dir: parallelDir('glm'), profileExists: true, settingsChanged: false, hasSessions: false }),
    ]);
    expectNoSecrets();
  });

  it('cleans without touching sessions, and purges only on request', async () => {
    await setup();
    await run('--sync', 'glm');
    await mkdir(join(parallelDir('glm'), 'projects', '-repo'), { recursive: true });
    await writeFile(join(parallelDir('glm'), 'projects', '-repo', 's.jsonl'), '{}');

    out.length = 0;
    expect(await run('--clean', 'glm')).toBe(0);
    expect(out.join('\n')).toMatch(/Kept projects/);
    expect(await readFile(join(parallelDir('glm'), 'projects', '-repo', 's.jsonl'), 'utf-8')).toBe('{}');

    out.length = 0;
    expect(await run('--clean', 'glm', '--purge')).toBe(0);
    expect(out.join('\n')).toMatch(/including its sessions and login/);
    await expect(stat(parallelDir('glm'))).rejects.toThrow();

    err.length = 0;
    expect(await run('--clean', 'glm')).toBe(1);
    expect(err.join('\n')).toMatch(/has no isolated directory/);
    expect(await run('--delete', 'glm', '--purge')).toBe(1);
    expect(err.join('\n')).toMatch(/--purge can only be used with --clean/);
  });

  it('points to the isolated directory when its profile is deleted', async () => {
    await setup();
    await run('--sync', 'glm');
    out.length = 0;
    expect(await run('--delete', 'glm')).toBe(0);
    expect(out.join('\n')).toMatch(/--clean glm --purge/);
  });
});

describe('backward compatibility', () => {
  it('keeps global switching, including profile names that look like the new flags', async () => {
    await setup();
    expect(await run('--create', 'run')).toBe(0);
    expect(await run('glm')).toBe(0);
    expect(out.at(-1)).toBe('Switched to profile "glm"');
    expect(await run('run')).toBe(0);
    expect(out.at(-1)).toBe('Switched to profile "run"');
    expect(await run('--switch', 'ds')).toBe(0);
    expect((await sandbox.readSettings()).env.ANTHROPIC_AUTH_TOKEN).toBe(DS_KEY);
  });

  it('does not create isolated directories for global commands', async () => {
    await setup();
    await run('glm');
    await run('--list');
    await run('--show', 'ds');
    await expect(stat(join(sandbox.homeDir, 'parallel'))).rejects.toThrow();
  });
});
