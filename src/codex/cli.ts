import { Command, CommanderError } from 'commander';
import { account, changeAccount, listAccounts } from './accounts.js';
import { launchCodex } from './launch.js';

const actions = ['create', 'rename', 'remove', 'restore', 'switch', 'list', 'current', 'login', 'status', 'logout', 'run'] as const;
type Action = typeof actions[number];

function program() {
  return new Command('cc-switch codex').exitOverride()
    .description('Select persistent Codex homes. Codex handles all sign-in and sign-out.')
    .argument('[account]', 'Select an account for subsequent launches')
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
    .option('--run [name]', 'Launch without switching. Pass Codex arguments after --');
}

export async function codexCommand(argv: string[]): Promise<void> {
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
  const allowed: Record<string, Action[]> = { json: ['list'], withApiKey: ['login'] };
  for (const [key, targets] of Object.entries(allowed)) {
    if (opts[key] !== undefined && (!action || !targets.includes(action))) throw new Error(`Unexpected option: ${key}`);
  }
  if (!action) return void cli.outputHelp();
  const value = opts[action] ?? arg;
  const name = typeof value === 'string' ? value : undefined;
  switch (action) {
    case 'list': {
      const data = await listAccounts();
      if (opts.json) return console.log(JSON.stringify(data, null, 2));
      for (const a of data.accounts) console.log(`${a.name === data.active ? '*' : ' '} ${a.name}${a.managed ? '' : ' (unmanaged)'}`);
      for (const a of data.removed) console.log(`  ${a.name} (removed, use --restore)`);
      return;
    }
    case 'current': return console.log((await listAccounts()).active);
    case 'login': case 'status': case 'logout': case 'run': {
      const args = action === 'run' ? (sep < 0 ? [] : argv.slice(sep + 1))
        : action === 'status' ? ['login', 'status']
        : opts.withApiKey ? ['login', '--with-api-key'] : [action];
      process.exitCode = await launchCodex(await account(name), args);
      return;
    }
    default:
      await changeAccount(action, name!, arg);
      console.log(action === 'rename' && name === arg ? 'Profile name unchanged' : `Codex ${action}: ${arg ?? name}`);
  }
}
