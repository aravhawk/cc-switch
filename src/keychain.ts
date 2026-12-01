import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

/**
 * Name of the macOS Keychain item in which Claude Code stores the claude.ai login of a config
 * directory. With the default ~/.claude it is "Claude Code-credentials"; when CLAUDE_CONFIG_DIR is set,
 * Claude Code appends the first 8 hex characters of the SHA-256 of the directory path (NFC), so each
 * isolated directory has its own login. Verified against Claude Code 2.1.x; the docs state that the
 * Keychain entry is keyed to the directory but do not name it.
 */
export function keychainServiceName(configDir: string): string {
  const suffix = createHash('sha256').update(configDir.normalize('NFC')).digest('hex').slice(0, 8);
  return `Claude Code-credentials-${suffix}`;
}

export type KeychainRemoval = 'removed' | 'not-found' | 'unsupported' | 'failed';

/**
 * Delete the Keychain login of an isolated config directory (macOS only). Never reads the secret.
 * Elsewhere Claude Code keeps the login in <dir>/.credentials.json, which goes with the directory.
 */
export function deleteKeychainLogin(configDir: string, platform: NodeJS.Platform = process.platform): Promise<KeychainRemoval> {
  if (platform !== 'darwin') return Promise.resolve('unsupported');
  return new Promise(resolve => {
    execFile(
      'security',
      ['delete-generic-password', '-s', keychainServiceName(configDir)],
      { timeout: 10_000 },
      error => {
        if (!error) return resolve('removed');
        // security exits with 44 (errSecItemNotFound) when there is no such item.
        const code: unknown = (error as { code?: unknown }).code;
        resolve(code === 44 ? 'not-found' : 'failed');
      }
    );
  });
}
