import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { assertValidProfileName } from './validation.js';

/**
 * Set by `--run` and `--shell-env` next to CLAUDE_CONFIG_DIR: the Claude config directory that was in
 * effect before CLAUDE_CONFIG_DIR was pointed at an isolated directory ("" = the default ~/.claude).
 * Lets cc-switch run inside a parallel session and still operate on the user's main config.
 */
export const OUTER_CONFIG_DIR_ENV = 'CC_SWITCH_OUTER_CLAUDE_CONFIG_DIR';

/**
 * Claude Code honors CLAUDE_CONFIG_DIR as a replacement for ~/.claude, so cc-switch does too.
 * CC_SWITCH_HOME relocates cc-switch's own store (mainly useful for tests and sandboxes).
 * Both are resolved lazily so they can change at runtime.
 *
 * When CLAUDE_CONFIG_DIR points at one of cc-switch's isolated (parallel) directories, global commands
 * must not treat it as the main config: switching there would overwrite a profile's saved settings
 * with the isolated copy. The outer directory recorded at launch is used instead.
 */
export function getClaudeDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (configured && isolatedProfileOf(configured) !== undefined) {
    const outer = process.env[OUTER_CONFIG_DIR_ENV];
    if (outer === undefined) {
      throw new Error(
        `CLAUDE_CONFIG_DIR points at an isolated cc-switch directory (${configured}), not at your main Claude config. ` +
        'Unset CLAUDE_CONFIG_DIR, or use a shell where it is not set.'
      );
    }
    return outer.trim() || join(homedir(), '.claude');
  }
  return configured || join(homedir(), '.claude');
}

export function getClaudeSettingsPath(): string {
  return join(getClaudeDir(), 'settings.json');
}

export function getCcSwitchDir(): string {
  return process.env.CC_SWITCH_HOME?.trim() || join(homedir(), '.cc-switch');
}

export function getProfilesDir(): string {
  return join(getCcSwitchDir(), 'profiles');
}

export function getStateFilePath(): string {
  return join(getCcSwitchDir(), 'state.json');
}

/** Held while the live config and state.json change together (switch, create, rename) and while a
 * profile snapshot is read, so a snapshot never sees a half-finished switch. */
export function getSwitchLockPath(): string {
  return join(getCcSwitchDir(), 'switch.lock');
}

/** Root of the isolated Claude config directories used to run profiles in parallel. */
export function getParallelRoot(): string {
  return resolve(getCcSwitchDir(), 'parallel');
}

/**
 * Isolated CLAUDE_CONFIG_DIR of a profile. Always absolute: Claude Code keys the macOS Keychain entry
 * to this exact string, so it must not depend on the current directory.
 */
export function getParallelDir(profileName: string): string {
  assertValidProfileName(profileName);
  return join(getParallelRoot(), profileName);
}

function realOrResolved(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function firstSegmentInside(root: string, path: string): string | undefined {
  const rel = relative(root, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  return rel.split(/[\\/]/)[0];
}

/** Profile name if `dir` is (or is inside) an isolated parallel directory, otherwise undefined. */
export function isolatedProfileOf(dir: string): string | undefined {
  const root = getParallelRoot();
  // Compare both the literal and the symlink-resolved forms (macOS /tmp -> /private/tmp, dirs not created yet).
  return firstSegmentInside(root, resolve(dir)) ?? firstSegmentInside(realOrResolved(root), realOrResolved(dir));
}

export interface ManagedPathDefinition {
  /** Name used on the command line and in profile.json */
  name: string;
  label: string;
  /** Location relative to the Claude config directory */
  relativePath: string;
  /** Included by default in new full profiles */
  isDefault: boolean;
}

export const AVAILABLE_MANAGED_PATHS: readonly ManagedPathDefinition[] = [
  { name: 'CLAUDE.md', label: 'Instructions (CLAUDE.md)', relativePath: 'CLAUDE.md', isDefault: true },
  { name: 'agents', label: 'Agents', relativePath: 'agents', isDefault: true },
  { name: 'skills', label: 'Skills', relativePath: 'skills', isDefault: true },
  { name: 'rules', label: 'Rules', relativePath: 'rules', isDefault: true },
  { name: 'commands', label: 'Slash commands', relativePath: 'commands', isDefault: true },
  { name: 'output-styles', label: 'Output styles', relativePath: 'output-styles', isDefault: false },
  { name: 'workflows', label: 'Workflows', relativePath: 'workflows', isDefault: false },
  { name: 'keybindings', label: 'Keybindings', relativePath: 'keybindings.json', isDefault: false },
  { name: 'plugins', label: 'Plugins', relativePath: 'plugins', isDefault: false },
  { name: 'teams', label: 'Teams', relativePath: 'teams', isDefault: false },
];

export const DEFAULT_MANAGED_PATHS: readonly string[] = AVAILABLE_MANAGED_PATHS
  .filter(p => p.isDefault)
  .map(p => p.name);

export const VALID_MANAGED_PATH_NAMES: readonly string[] = AVAILABLE_MANAGED_PATHS.map(p => p.name);

export function getClaudeManagedPath(managedName: string): string | undefined {
  const entry = AVAILABLE_MANAGED_PATHS.find(p => p.name === managedName);
  return entry ? join(getClaudeDir(), entry.relativePath) : undefined;
}

export function getProfileDir(profileName: string): string {
  // Defense in depth: every path under the profiles dir is derived from a validated name.
  assertValidProfileName(profileName);
  return join(getProfilesDir(), profileName);
}

export function getProfileSettings(profileName: string): string {
  return join(getProfileDir(profileName), 'settings.json');
}

export function getProfileMetaPath(profileName: string): string {
  return join(getProfileDir(profileName), 'profile.json');
}

export function getProfileManagedPath(profileName: string, managedName: string): string {
  const entry = AVAILABLE_MANAGED_PATHS.find(p => p.name === managedName);
  if (!entry) {
    throw new Error(`Invalid managed path name: "${managedName}"`);
  }
  return join(getProfileDir(profileName), entry.relativePath);
}
