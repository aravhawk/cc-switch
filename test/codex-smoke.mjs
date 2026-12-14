// Exercise the built CLI on every CI platform. Never inherit the runner's home,
// account environment or project configuration. Only run offline Codex commands.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = mkdtempSync(join(tmpdir(), 'cc-switch smoke-'));
const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const options = {
  cwd: root,
  env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root,
    HOME: root, USERPROFILE: root, CC_SWITCH_HOME: join(root, 'store'), CODEX_HOME: root,
  },
};
const run = (...args) => execFileSync(process.execPath, [cli, 'codex', ...args], options).toString();
try {
  run('--create', 'work');
  run('--config', 'work', '--profile', 'review', '--permissions', ':read-only');
  run('--rename', 'work', 'team');
  run('team');
  const { active, accounts } = JSON.parse(run('--list', '--json'));
  assert.equal(active, 'team');
  const home = accounts.find(a => a.name === active).home;
  assert.equal(run('--profiles', 'team').trim(), 'review');
  appendFileSync(join(home, 'review.config.toml'), '\n[mcp_servers.fixture]\ncommand="unused"\nenabled=false\n');
  const version = spawnSync('codex', ['--version'], options);
  if (version.error?.code === 'ENOENT') {
    console.log('Codex unavailable on PATH. Built CLI checks passed, skipping native smoke.');
  } else {
    assert.equal(version.status, 0);
    assert.match(run('--run', '--', '--profile', 'review', 'mcp', 'list'), /fixture/);
    assert.doesNotMatch(run('--run', '--', 'mcp', 'list'), /fixture/);
    console.log('Codex native profile smoke passed.');
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
