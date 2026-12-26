import { join } from 'node:path';
import { formatShellEnv, launch, type ShellKind } from '../core/launcher.js';
import { checkPath, type Account } from './accounts.js';
import { readDocument, validatePermissions } from './config.js';

const overrides = /^(?:.*_API_KEY|OPENAI_(?:BASE_URL|API_BASE|ORGANIZATION|ORG_ID|PROJECT|PROJECT_ID|API_KEY_PATH)|CODEX_(?:SQLITE_HOME|ACCESS_TOKEN|AUTH_TOKEN|MODEL|MODEL_PROVIDER|PROVIDER|BASE_URL|HOME_OVERRIDE)|AZURE_OPENAI_ENDPOINT|ANTHROPIC_(?:AUTH_TOKEN|BASE_URL))$/i;
const variable = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Inspect only Codex options. Leave prompts and arguments after its own -- untouched.
function launchOptions(args: string[]) {
  let profile: string | undefined;
  let sqliteHome = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    const separate = arg === '-p' || arg === '--profile' || arg === '-c' || arg === '--config';
    const value = separate ? args[++i] : /^(?:-[pc]=?|--(?:profile|config)=)(.*)$/s.exec(arg)?.[1];
    if (value === undefined) continue;
    if (arg.startsWith('-p') || arg.startsWith('--profile')) profile = value;
    else if (/^\s*sqlite_home\s*=/.test(value)) sqliteHome = true;
  }
  return { profile, sqliteHome };
}

export async function codexEnv(account: Account, source = process.env, args: string[] = [], pass?: string) {
  const env: NodeJS.ProcessEnv = { ...source };
  const removed: string[] = [];
  const providerKeys = new Set<string>();
  const base = await readDocument(join(account.home, 'config.toml'));
  const { profile, sqliteHome } = launchOptions(args);
  const overlay = profile && /^[a-zA-Z0-9_-]+$/.test(profile)
    ? await readDocument(join(account.home, profile + '.config.toml')) : undefined;
  if (account.managed) {
    for (const file of ['auth.json', '.credentials.json', 'history.jsonl']) {
      await checkPath(join(account.home, file), false, true);
    }
    validatePermissions(base, overlay);
    if (base.has('sqlite_home') || overlay?.has('sqlite_home') || sqliteHome) {
      throw new Error('Remove sqlite_home overrides to keep the Codex database isolated.');
    }
  }
  for (const doc of [base, overlay]) {
    if (!doc) continue;
    for (const key of doc.fields.keys()) {
      if (!/^model_providers\.[^.]+\.env_key$/.test(key)) continue;
      const name = doc.value(key);
      if (typeof name === 'string' && variable.test(name)) providerKeys.add(name);
    }
  }
  if (pass !== undefined && (!providerKeys.has(pass) || /^(?:OPENAI_|CODEX_|CC_SWITCH_)/i.test(pass))) {
    throw new Error('Only a configured custom provider env_key can be passed.');
  }
  for (const key of Object.keys(env)) {
    if ((overrides.test(key) || providerKeys.has(key)) && key !== pass) {
      if (!variable.test(key)) throw new Error('Invalid environment variable name.');
      removed.push(key);
      delete env[key];
    }
    if (key.toUpperCase() === 'CODEX_HOME') delete env[key];
  }
  env.CODEX_HOME = account.home;
  return { env, removed, base };
}

export async function launchCodex(account: Account, args: string[], command = 'codex', pass?: string): Promise<number> {
  const { env, removed } = await codexEnv(account, process.env, args, pass);
  if (removed.length) console.error(`Ignoring inherited variables: ${removed.join(', ')}`);
  return launch(command, args, env, 'Install Codex CLI and put codex on PATH.');
}

export function shellInit(shell: ShellKind) {
  switch (shell) {
    case 'fish': return 'function codex\n  command cc-switch codex --run -- $argv\nend';
    case 'powershell': return 'function global:codex { cc-switch codex --run -- @args }';
    case 'posix': return 'codex() { command cc-switch codex --run -- "$@"; }';
  }
}

export async function shellEnv(account: Account, shell: ShellKind) {
  const { removed } = await codexEnv(account);
  const clear = removed.map(key => {
    if (shell === 'fish') return `set -e ${key};`;
    if (shell === 'powershell') return `Remove-Item Env:${key} -ErrorAction SilentlyContinue`;
    return `unset ${key}`;
  });
  return [...clear, formatShellEnv({ CODEX_HOME: account.home }, shell)].join('\n');
}

export async function doctor(account: Account) {
  const { removed, base } = await codexEnv(account);
  console.log(`CODEX_HOME: ${account.home} (${account.managed ? 'managed' : 'unmanaged'})`);
  console.log(`Ignored environment: ${removed.join(', ') || 'none'}`);
  if (process.env.CODEX_HOME && process.env.CODEX_HOME !== account.home) console.log('Inherited CODEX_HOME will be replaced.');
  if (base.has('model_provider') || base.has('openai_base_url')) console.log('Provider override configured. Check the endpoint before login.');
  if (base.has('mcp_servers') && base.value('mcp_oauth_credentials_store') !== 'file') {
    console.log('MCP keyring entries can be shared between homes. File storage keeps plaintext credentials per home.');
  }
  return launchCodex(account, ['--version']);
}
