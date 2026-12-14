import { launch } from '../core/launcher.js';
import type { Account } from './accounts.js';

const overrides = /^(?:.*_API_KEY|OPENAI_(?:BASE_URL|API_BASE|ORGANIZATION|ORG_ID|PROJECT|PROJECT_ID|API_KEY_PATH)|CODEX_(?:SQLITE_HOME|ACCESS_TOKEN|AUTH_TOKEN|MODEL|MODEL_PROVIDER|PROVIDER|BASE_URL|HOME_OVERRIDE)|AZURE_OPENAI_ENDPOINT|ANTHROPIC_(?:AUTH_TOKEN|BASE_URL))$/i;

export function codexEnv(account: Account, source = process.env) {
  const env: NodeJS.ProcessEnv = { ...source };
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (overrides.test(key)) {
      removed.push(key);
      delete env[key];
    }
    if (key.toUpperCase() === 'CODEX_HOME') delete env[key];
  }
  env.CODEX_HOME = account.home;
  return { env, removed };
}

export function launchCodex(account: Account, args: string[], command = 'codex'): Promise<number> {
  const { env, removed } = codexEnv(account);
  if (removed.length) console.error(`Ignoring inherited variables: ${removed.join(', ')}`);
  return launch(command, args, env, 'Install Codex CLI and put codex on PATH.');
}
