import { spawn } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { isNotFound } from '../fs-utils.js';

export type ShellKind = 'posix' | 'fish' | 'powershell';

export const SHELL_KINDS: readonly ShellKind[] = ['posix', 'fish', 'powershell'];

export function detectShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ShellKind {
  const shell = env.SHELL ?? '';
  if (/(^|[\\/])fish(\.exe)?$/i.test(shell)) return 'fish';
  if (platform === 'win32' && !shell) return 'powershell';
  return 'posix';
}

export function formatShellEnv(vars: Record<string, string>, shell: ShellKind): string {
  return Object.entries(vars)
    .map(([name, value]) => {
      switch (shell) {
        case 'fish':
          return `set -gx ${name} '${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}';`;
        case 'powershell':
          return `$env:${name} = '${value.replace(/'/g, "''")}'`;
        default:
          return `export ${name}='${value.replace(/'/g, "'\\''")}'`;
      }
    })
    .join('\n');
}

export function launch(command: string, args: string[], env: NodeJS.ProcessEnv, hint: string): Promise<number> {
  return new Promise((resolveExit, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', env });
    const ignore = () => undefined;
    const forward = (signal: NodeJS.Signals) => () => {
      child.kill(signal);
    };
    const handlers: Array<[NodeJS.Signals, () => void]> = [
      ['SIGINT', ignore],
      ['SIGTERM', forward('SIGTERM')],
      ['SIGHUP', forward('SIGHUP')],
    ];
    for (const [signal, handler] of handlers) process.on(signal, handler);
    const cleanup = () => {
      for (const [signal, handler] of handlers) process.off(signal, handler);
    };

    child.once('error', error => {
      cleanup();
      if (isNotFound(error)) {
        reject(new Error(`Could not start "${command}": not found. ${hint}`));
      } else {
        reject(error);
      }
    });
    child.once('exit', (code, signal) => {
      cleanup();
      if (code !== null) return resolveExit(code);
      const number = signal ? (osConstants.signals as Record<string, number>)[signal] : undefined;
      resolveExit(128 + (number ?? 1));
    });
  });
}
