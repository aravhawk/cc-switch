import { Command, CommanderError, Option } from 'commander';
import { account, changeAccount, listAccounts } from './accounts.js';
import { editConfig, profiles } from './config.js';
import { sharedDirectory, syncWithWarnings } from './sync.js';
import { detectShell, SHELL_KINDS } from '../core/launcher.js';
import { isInteractiveTerminal } from '../ui.js';
import { menu } from './menu.js';
import { doctor, launchCodex, shellEnv, shellInit } from './launch.js';

const actions = [
  'create', 'rename', 'remove', 'restore', 'switch', 'list', 'current', 'login', 'status', 'logout', 'run',
  'config', 'profiles', 'sync', 'sharedDir', 'shellEnv', 'shellInit', 'menu', 'doctor', 'clean',
] as const;
type Action = typeof actions[number];

function program() {
  return new Command('cc-switch codex').exitOverride()
    .description('Select persistent Codex homes. Codex handles all sign-in and sign-out.')
    .argument('[account]', 'Select an account for subsequent launches')
    .option('--menu', 'Choose an account and action interactively')
    .option('--shell-init', 'Print a shell function so bare codex follows selection')
    .option('--shell-env [name]', 'Print environment commands for a fixed account')
    .addOption(new Option('--shell <kind>', 'Shell syntax').choices(SHELL_KINDS))
    .option('--doctor [name]', 'Check configuration, environment and CLI availability')
    .option('--clean <name>', 'Remove unchanged shared settings, keeping credentials and history')
    .option('--pass-env <variable>', 'Allow a configured custom provider key for this run')
    .option('--create <name>', 'Create an empty home')
    .option('--rename <old> <new>', 'Rename an account without moving its home')
    .option('--remove <name>', 'Hide an inactive account, preserving its home')
    .option('--restore <name>', 'Restore a removed account')
    .option('--switch <name>', 'Select an account')
    .option('--list', 'List accounts')
    .option('--current', 'Print the selected account')
    .option('--json', 'Machine-readable list')
    .option('--login <name>', 'Run codex login')
    .option('--with-api-key', 'Let codex login read an API key from stdin')
    .option('--status [name]', 'Run codex login status')
    .option('--logout <name>', 'Run codex logout')
    .option('--shared-dir', 'Create and print the source directory for shared files')
    .option('--sync <name>', 'Refresh shared instructions and selected settings')
    .option('--prefs <keys>', 'Comma-separated preference keys, or - to stop sharing')
    .option('--mcp <names>', 'Comma-separated MCP names, or - to stop sharing')
    .option('--profiles <name>', 'List native configuration profiles')
    .option('--config <name>', 'Edit a managed configuration')
    .option('--profile <id>', 'Target a native NAME.config.toml overlay')
    .option('--model <id>', 'Set the model ID')
    .option('--effort <level>', 'Set reasoning effort')
    .option('--provider <id>', 'Select a built-in or configured provider')
    .option('--base-url <url>', 'Define a new Responses provider')
    .option('--env-key <variable>', 'Name a provider key variable')
    .option('--feature <settings...>', 'Set feature flags as NAME=true or NAME=false')
    .option('--permissions <preset>', 'Select a built-in or custom permission profile')
    .option('--run [name]', 'Launch without switching. Pass Codex arguments after --');
}

export async function codexCommand(argv: string[]): Promise<void> {
  if (!argv.length && isInteractiveTerminal()) argv = ['--menu'];
  const cli = program();
  const sep = argv.indexOf('--');
  try {
    cli.parse(sep < 0 ? argv : argv.slice(0, sep), { from: 'user' });
  } catch (error) {
    if (!(error instanceof CommanderError)) throw error;
    process.exitCode = error.exitCode;
    return;
  }
  const opts = cli.opts();
  const chosen = actions.filter(key => opts[key] !== undefined);
  const arg = cli.args[0];
  const action: Action | undefined = chosen[0] ?? (arg ? 'switch' : undefined);
  if (chosen.length > 1 || (chosen.length && arg && action !== 'rename') ||
      (action === 'rename' && !arg) || (sep >= 0 && action !== 'run')) {
    throw new Error('Choose one Codex action. Use --rename OLD NEW or --run [NAME] -- ARGS.');
  }
  const allowed: Record<string, Action[]> = {
    prefs: ['sync'], mcp: ['sync'], json: ['list'], withApiKey: ['login'],
    shell: ['shellInit', 'shellEnv'], passEnv: ['run'],
  };
  for (const key of ['profile', 'model', 'effort', 'provider', 'baseUrl', 'envKey', 'feature', 'permissions']) {
    allowed[key] = ['config'];
  }
  for (const [key, targets] of Object.entries(allowed)) {
    if (opts[key] !== undefined && (!action || !targets.includes(action))) throw new Error(`Unexpected option: ${key}`);
  }
  if (!action) return void cli.outputHelp();
  const value = opts[action] ?? arg;
  const name = typeof value === 'string' ? value : undefined;
  switch (action) {
    case 'menu': {
      const args = await menu();
      if (args) await codexCommand(args);
      return;
    }
    case 'doctor':
      process.exitCode = await doctor(await account(name));
      return;
    case 'clean': return syncWithWarnings(await account(name), {}, true);
    case 'shellInit': return console.log(shellInit(opts.shell ?? detectShell()));
    case 'shellEnv': {
      const target = await account(name);
      if (target.managed) await syncWithWarnings(target);
      return console.log(await shellEnv(target, opts.shell ?? detectShell()));
    }
    case 'list': {
      const data = await listAccounts();
      if (opts.json) return console.log(JSON.stringify(data, null, 2));
      for (const a of data.accounts) console.log(`${a.name === data.active ? '*' : ' '} ${a.name}${a.managed ? '' : ' (unmanaged)'}`);
      for (const a of data.removed) console.log(`  ${a.name} (removed, use --restore)`);
      return;
    }
    case 'sharedDir': return console.log(await sharedDirectory());
    case 'sync': return syncWithWarnings(await account(name), opts);
    case 'config': return console.log(await editConfig(await account(name), opts));
    case 'profiles':
      for (const file of await profiles((await account(name)).home)) console.log(file.replace('.config.toml', ''));
      return;
    case 'current': return console.log((await listAccounts()).active);
    case 'login': case 'status': case 'logout': case 'run': {
      const args = action === 'run' ? (sep < 0 ? [] : argv.slice(sep + 1))
        : action === 'status' ? ['login', 'status']
        : opts.withApiKey ? ['login', '--with-api-key'] : [action];
      const target = await account(name);
      if (action === 'run' && target.managed) await syncWithWarnings(target);
      process.exitCode = await launchCodex(target, args, undefined, opts.passEnv);
      return;
    }
    default:
      await changeAccount(action, name!, arg);
      console.log(action === 'rename' && name === arg ? 'Profile name unchanged' : `Codex ${action}: ${arg ?? name}`);
  }
}
