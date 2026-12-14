import * as clack from '@clack/prompts';
import { isInteractiveTerminal } from '../ui.js';
import { validateProfileName } from '../validation.js';
import { listAccounts } from './accounts.js';

export async function menu(): Promise<string[] | undefined> {
  if (!isInteractiveTerminal()) throw new Error('The Codex menu requires a terminal. Try --list or --help.');
  const { accounts, active, removed } = await listAccounts();
  clack.intro(`Codex accounts (selected: ${active})`);
  const action = await clack.select({
    message: 'What would you like to do?',
    options: [
      ['switch', 'Select account'], ['run', 'Launch in parallel'], ['create', 'Create account'],
      ['login', 'Sign in'], ['status', 'Check login'], ['doctor', 'Check configuration'],
      ['config', 'Set model'], ['sync', 'Sync shared files'], ['rename', 'Rename account'],
      ['clean', 'Clean synced settings'], ['remove', 'Remove account (keep home)'],
      ...(removed.length ? [['restore', 'Restore account']] : []), ['logout', 'Sign out'],
    ].map(([value, label]) => ({ value: value!, label: label! })),
  });
  if (clack.isCancel(action)) return;
  const args = ['--' + action];
  if (action !== 'create') {
    const managedOnly = ['rename', 'remove', 'clean', 'config', 'sync'].includes(action);
    const choices = (action === 'restore' ? removed : accounts)
      .filter(a => (!managedOnly || a.managed) && (action !== 'remove' || a.name !== active));
    if (!choices.length) throw new Error('No eligible accounts. Create an account or switch away first.');
    const name = await clack.select({
      message: 'Account',
      options: choices.map(a => ({ value: a.name, label: a.name, hint: a.name === active ? 'selected' : undefined })),
    });
    if (clack.isCancel(name)) return;
    args.push(name);
  }
  if (action === 'create' || action === 'rename' || action === 'config') {
    const value = await clack.text({
      message: action === 'config' ? 'Model ID' : 'New account name',
      validate: input => action === 'config' ? (input?.trim() ? undefined : 'Enter a model ID') : validateProfileName(input ?? '').error,
    });
    if (clack.isCancel(value)) return;
    if (action === 'config') args.push('--model');
    args.push(value);
  }
  if (['logout', 'clean', 'remove'].includes(action)) {
    const ok = await clack.confirm({ message: `Confirm ${action} for ${args[1]}?`, initialValue: false });
    if (ok !== true) return;
  }
  return args;
}
