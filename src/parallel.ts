/**
 * Parallel profiles: run Claude Code under a profile without switching the global one.
 *
 * Each profile gets its own Claude config directory (CLAUDE_CONFIG_DIR) under
 * ~/.cc-switch/parallel/<name>/. Claude Code keeps everything there for that run: settings.json,
 * .claude.json, the claude.ai login (macOS Keychain entry keyed to the directory, or .credentials.json
 * elsewhere), session history and projects. Nothing here writes ~/.claude or state.json, so any number
 * of profiles can run at once and the global switch is never touched.
 *
 * What cc-switch puts in an isolated directory:
 *   settings.json   copy of the profile's settings (re-synced before every run)
 *   managed paths   for full profiles, copies of the paths the profile manages
 *   shared paths    links to the main config for paths the profile does not manage (CLAUDE.md, skills, ...)
 *   .cc-switch.json bookkeeping: what was written, so changes made inside the session are not discarded
 * Everything else belongs to Claude Code and is only removed by --clean --purge.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicWrite, isNotFound, PRIVATE_DIR_MODE, readTextIfExists } from './fs-utils.js';
import { deleteKeychainLogin, type KeychainRemoval } from './keychain.js';
import {
  AVAILABLE_MANAGED_PATHS,
  getClaudeDir,
  getClaudeManagedPath,
  getParallelDir,
  getParallelRoot,
  OUTER_CONFIG_DIR_ENV,
} from './paths.js';
import { findShellEnvConflicts, profileExists, readProfileSnapshot, replacePath } from './profiles.js';
import { overlayProviderSettings, parseSettings, serializeSettings } from './settings.js';
import { readState } from './state.js';
import { assertValidProfileName, validateProfileName } from './validation.js';

export const MARKER_FILE = '.cc-switch.json';
export const LOCK_FILE = '.cc-switch.lock';
const MARKER_VERSION = 1;
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 60_000;

/** Exported to the Claude Code process so hooks and status lines can tell which profile is running. */
export const PROFILE_ENV = 'CC_SWITCH_PROFILE';
/** Overrides the Claude Code executable used by --run. */
export const CLAUDE_BIN_ENV = 'CC_SWITCH_CLAUDE_BIN';

interface Marker {
  version: number;
  profile: string;
  syncedAt: string;
  /** SHA-256 of settings.json as cc-switch last wrote it */
  settingsHash: string;
  /** Managed path name -> fingerprint of the copy cc-switch last wrote */
  managed: Record<string, string>;
  /** Paths linked to the main config */
  shared: string[];
}

export type SettingsSyncOutcome = 'created' | 'updated' | 'unchanged' | 'merged' | 'replaced-invalid';

export interface SyncResult {
  name: string;
  dir: string;
  settings: SettingsSyncOutcome;
  /** Managed paths copied from the profile */
  copied: string[];
  /** Paths linked to the main config */
  linked: string[];
  /** Paths left as they are because they were changed inside the isolated directory */
  kept: string[];
  warnings: string[];
}

export interface SyncOptions {
  /** Replace settings.json and managed copies even if they were changed inside the isolated directory */
  force?: boolean;
}

// --- Helpers ---

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

async function lstatOrUndefined(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

/** Content fingerprint of a file or directory tree (symlinks are hashed by target, never followed). */
export async function fingerprint(path: string): Promise<string | undefined> {
  const hash = createHash('sha256');
  const walk = async (current: string, rel: string): Promise<void> => {
    const info = await lstat(current);
    if (info.isSymbolicLink()) {
      hash.update(`L ${rel} ${await readlink(current)}\0`);
    } else if (info.isDirectory()) {
      hash.update(`D ${rel}\0`);
      for (const entry of (await readdir(current)).sort()) await walk(join(current, entry), `${rel}/${entry}`);
    } else {
      hash.update(`F ${rel} ${info.size}\0`);
      hash.update(await readFile(current));
      hash.update('\0');
    }
  };
  try {
    await walk(path, '.');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  return hash.digest('hex');
}

async function readMarker(dir: string): Promise<Marker | undefined> {
  const text = await readTextIfExists(join(dir, MARKER_FILE));
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Partial<Marker>;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : MARKER_VERSION,
      profile: typeof parsed.profile === 'string' ? parsed.profile : '',
      syncedAt: typeof parsed.syncedAt === 'string' ? parsed.syncedAt : '',
      settingsHash: typeof parsed.settingsHash === 'string' ? parsed.settingsHash : '',
      managed: parsed.managed && typeof parsed.managed === 'object' ? { ...parsed.managed } as Record<string, string> : {},
      shared: Array.isArray(parsed.shared) ? parsed.shared.filter((s): s is string => typeof s === 'string') : [],
    };
  } catch {
    // Unreadable bookkeeping: behave as if nothing was synced, which keeps everything in the directory.
    return undefined;
  }
}

async function writeMarker(dir: string, marker: Marker): Promise<void> {
  await atomicWrite(join(dir, MARKER_FILE), `${JSON.stringify(marker, null, 2)}\n`);
}

function describeFsError(error: unknown, dir: string): Error {
  const code = errorCode(error);
  if (code === 'EACCES' || code === 'EPERM') {
    return new Error(`Permission denied while writing ${dir}. Check the ownership and permissions of that directory.`);
  }
  if (code === 'ENOSPC') return new Error(`No space left on the device while writing ${dir}.`);
  return error instanceof Error ? error : new Error(String(error));
}

async function ensureIsolatedDir(dir: string): Promise<void> {
  try {
    await mkdir(getParallelRoot(), { recursive: true, mode: PRIVATE_DIR_MODE });
    await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    // mkdir does not change existing directories, and umask can widen new ones on some systems.
    await chmod(getParallelRoot(), PRIVATE_DIR_MODE);
    await chmod(dir, PRIVATE_DIR_MODE);
  } catch (error) {
    throw describeFsError(error, dir);
  }
}

const sleep = (ms: number) => new Promise(resolveSleep => setTimeout(resolveSleep, ms));

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

async function isStaleLock(lockPath: string): Promise<boolean> {
  let info;
  try {
    info = await stat(lockPath);
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
  const age = Date.now() - info.mtimeMs;
  if (age > LOCK_STALE_MS) return true;
  const text = await readTextIfExists(lockPath);
  try {
    const { pid } = JSON.parse(text ?? '') as { pid?: unknown };
    return typeof pid === 'number' && !isProcessAlive(pid);
  } catch {
    // Half-written lock: give its writer a moment.
    return age > 5_000;
  }
}

/**
 * Serialize updates of one isolated directory (two runs of the same profile starting together).
 * Different profiles never share a lock, so they never wait for each other.
 */
async function withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = join(dir, LOCK_FILE);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const handle = await open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      } finally {
        await handle.close();
      }
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw describeFsError(error, dir);
      if (await isStaleLock(lockPath)) {
        await rm(lockPath, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Another cc-switch process is updating ${dir}. If none is running, delete ${lockPath}.`);
      }
      await sleep(25 + Math.floor(Math.random() * 50));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lockPath, { force: true }).catch(() => undefined);
  }
}

async function linkShared(target: string, linkPath: string, isDirectory: boolean): Promise<void> {
  // Junctions need no special privilege on Windows; elsewhere the type is ignored.
  await symlink(target, linkPath, isDirectory ? 'junction' : 'file');
}

// --- Sync ---

async function syncSettings(
  dir: string,
  profileText: string,
  marker: Marker | undefined,
  force: boolean
): Promise<{ outcome: SettingsSyncOutcome; hash: string; warning?: string }> {
  const path = join(dir, 'settings.json');
  const current = await readTextIfExists(path);

  if (current === undefined) {
    await atomicWrite(path, profileText);
    return { outcome: 'created', hash: sha256(profileText) };
  }

  const untouched = marker !== undefined && sha256(current) === marker.settingsHash;
  if (force || untouched) {
    if (current === profileText) return { outcome: 'unchanged', hash: sha256(current) };
    await atomicWrite(path, profileText);
    return { outcome: 'updated', hash: sha256(profileText) };
  }

  // Changed inside the session (permission rules, /model, ...) or never written by cc-switch: keep
  // those changes, but the provider, endpoint, key and login settings always come from the profile.
  let merged: string;
  try {
    merged = serializeSettings(overlayProviderSettings(parseSettings(current), parseSettings(profileText)));
  } catch {
    await atomicWrite(path, profileText);
    return {
      outcome: 'replaced-invalid',
      hash: sha256(profileText),
      warning: 'The isolated settings.json was not valid JSON; it was replaced with the profile\'s settings.',
    };
  }
  if (merged === current) return { outcome: 'unchanged', hash: sha256(current) };
  await atomicWrite(path, merged);
  return { outcome: 'merged', hash: sha256(merged) };
}

/**
 * Create or refresh the isolated config directory of a profile. Reads the profile store (and, for the
 * globally active profile, the live config) but never writes them.
 */
export async function syncIsolated(profileName: string, options: SyncOptions = {}): Promise<SyncResult> {
  assertValidProfileName(profileName);
  const snapshot = await readProfileSnapshot(profileName);
  const dir = getParallelDir(profileName);
  const force = Boolean(options.force);
  await ensureIsolatedDir(dir);

  return withDirLock(dir, async () => {
    const marker = await readMarker(dir);
    const result: SyncResult = { name: profileName, dir, settings: 'unchanged', copied: [], linked: [], kept: [], warnings: [] };
    const nextMarker: Marker = {
      version: MARKER_VERSION,
      profile: profileName,
      syncedAt: new Date().toISOString(),
      settingsHash: '',
      managed: {},
      shared: [],
    };

    try {
      const settings = await syncSettings(dir, snapshot.settingsText, marker, force);
      result.settings = settings.outcome;
      nextMarker.settingsHash = settings.hash;
      if (settings.warning) result.warnings.push(settings.warning);

      for (const entry of AVAILABLE_MANAGED_PATHS) {
        const isolatedPath = join(dir, entry.relativePath);
        const current = await lstatOrUndefined(isolatedPath);
        const ownLink = Boolean(current?.isSymbolicLink() && marker?.shared.includes(entry.name));
        const ownCopyHash = marker?.managed[entry.name];
        const source = snapshot.managedSources[entry.name];

        if (source !== undefined) {
          // The profile manages this path: the isolated directory gets its own copy.
          if (ownLink) {
            await unlink(isolatedPath);
          } else if (current) {
            const unchanged = ownCopyHash !== undefined && (await fingerprint(isolatedPath)) === ownCopyHash;
            if (!force && !unchanged) {
              result.kept.push(entry.name);
              if (ownCopyHash !== undefined) nextMarker.managed[entry.name] = ownCopyHash;
              continue;
            }
          }
          const copied = await replacePath(source, isolatedPath);
          if (copied === 'copied') {
            const hash = await fingerprint(isolatedPath);
            if (hash) nextMarker.managed[entry.name] = hash;
            result.copied.push(entry.name);
          } else if (current && !current.isSymbolicLink()) {
            // Nothing stored for the profile: drop the stale copy cc-switch made earlier.
            await rm(isolatedPath, { recursive: true, force: true });
          }
          continue;
        }

        // Not managed by the profile: share the main config's copy so CLAUDE.md, skills, agents and
        // plugins work as usual.
        const sharedTarget = getClaudeManagedPath(entry.name);
        if (!sharedTarget) continue;
        const targetInfo = await stat(sharedTarget).catch(error => {
          if (isNotFound(error)) return undefined;
          throw error;
        });

        if (current && !current.isSymbolicLink()) {
          if (ownCopyHash === undefined) continue; // Created inside the session: Claude Code's data.
          const unchanged = (await fingerprint(isolatedPath)) === ownCopyHash;
          if (!force && !unchanged) {
            // A copy from when the profile managed this path, changed since: keep the user's work.
            result.kept.push(entry.name);
            nextMarker.managed[entry.name] = ownCopyHash;
            continue;
          }
          await rm(isolatedPath, { recursive: true, force: true });
        } else if (current) {
          if (!ownLink) continue; // A link the user made: theirs.
          const pointsAtTarget = (await readlink(isolatedPath)) === sharedTarget;
          if (pointsAtTarget && targetInfo) {
            nextMarker.shared.push(entry.name);
            continue;
          }
          await unlink(isolatedPath);
        }

        if (!targetInfo) continue;
        try {
          await linkShared(sharedTarget, isolatedPath, targetInfo.isDirectory());
          nextMarker.shared.push(entry.name);
          result.linked.push(entry.name);
        } catch (error) {
          if (errorCode(error) !== 'EPERM' && errorCode(error) !== 'EACCES') throw error;
          result.warnings.push(`Could not link ${entry.relativePath} from the main config (${errorCode(error)}); the session will not see it.`);
        }
      }
    } catch (error) {
      // Keep the bookkeeping of what did get written so a retry does not treat it as user data.
      await writeMarker(dir, {
        ...nextMarker,
        settingsHash: nextMarker.settingsHash || marker?.settingsHash || '',
        managed: { ...marker?.managed, ...nextMarker.managed },
        shared: [...new Set([...(marker?.shared ?? []), ...nextMarker.shared])],
      }).catch(() => undefined);
      throw describeFsError(error, dir);
    }

    await writeMarker(dir, nextMarker);
    if (result.kept.length > 0) {
      result.warnings.push(
        `Kept ${result.kept.join(', ')} in the isolated directory because it changed there since the last sync. Use --sync ${profileName} --force to replace it with the profile's copy.`
      );
    }
    return result;
  });
}

/** Sync every isolated directory whose profile still exists. */
export async function syncAllIsolated(options: SyncOptions = {}): Promise<{ results: SyncResult[]; skipped: string[] }> {
  const entries = await listIsolated();
  const results: SyncResult[] = [];
  const skipped: string[] = [];
  for (const entry of entries) {
    if (!entry.profileExists) {
      skipped.push(entry.name);
      continue;
    }
    results.push(await syncIsolated(entry.name, options));
  }
  return { results, skipped };
}

// --- Environment ---

/** Variables that point a Claude Code process at a profile's isolated directory. Contains no secret. */
export function isolatedEnvVars(profileName: string): Record<string, string> {
  return {
    CLAUDE_CONFIG_DIR: getParallelDir(profileName),
    [OUTER_CONFIG_DIR_ENV]: resolve(getClaudeDir()),
    [PROFILE_ENV]: profileName,
  };
}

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

// --- Launch ---

export interface LaunchOptions {
  command?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Start Claude Code under a profile's isolated directory and wait for it. Resolves with its exit code.
 * The terminal's Ctrl+C reaches Claude Code directly; cc-switch only waits and passes on SIGTERM/SIGHUP.
 */
export function launchClaude(profileName: string, args: string[], options: LaunchOptions = {}): Promise<number> {
  const command = options.command ?? (process.env[CLAUDE_BIN_ENV]?.trim() || 'claude');
  const env = { ...(options.env ?? process.env), ...isolatedEnvVars(profileName) };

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
        reject(new Error(`Could not start "${command}": not found. Install Claude Code, or set ${CLAUDE_BIN_ENV} to its path.`));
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

export function launchWarnings(env: NodeJS.ProcessEnv = process.env): string[] {
  const conflicts = findShellEnvConflicts(env);
  return conflicts.length > 0
    ? [`Your shell exports ${conflicts.join(', ')}, which Claude Code may use instead of the profile's settings. Unset them if it reaches the wrong endpoint.`]
    : [];
}

// --- Inspect ---

export interface IsolatedInfo {
  name: string;
  dir: string;
  /** False when the profile was deleted or renamed after the directory was created */
  profileExists: boolean;
  syncedAt?: string;
  /** settings.json was changed inside the isolated directory since the last sync */
  settingsChanged: boolean;
  /** Claude Code has stored session history here */
  hasSessions: boolean;
  /** A claude.ai login file is present (Linux/Windows; on macOS the login is in the Keychain) */
  hasLoginFile: boolean;
}

async function nonEmptyDir(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0;
  } catch {
    return false;
  }
}

export async function inspectIsolated(profileName: string): Promise<IsolatedInfo | undefined> {
  assertValidProfileName(profileName);
  const dir = getParallelDir(profileName);
  const info = await lstatOrUndefined(dir);
  if (!info?.isDirectory()) return undefined;
  const marker = await readMarker(dir);
  const settings = await readTextIfExists(join(dir, 'settings.json'));
  const state = await readState();
  return {
    name: profileName,
    dir,
    profileExists: (await profileExists(profileName)) || state.activeProfile === profileName,
    syncedAt: marker?.syncedAt || undefined,
    settingsChanged: settings !== undefined && marker !== undefined && sha256(settings) !== marker.settingsHash,
    hasSessions: (await nonEmptyDir(join(dir, 'projects'))) || (await lstatOrUndefined(join(dir, 'history.jsonl'))) !== undefined,
    hasLoginFile: (await lstatOrUndefined(join(dir, '.credentials.json'))) !== undefined,
  };
}

export async function listIsolated(): Promise<IsolatedInfo[]> {
  let entries;
  try {
    entries = await readdir(getParallelRoot(), { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  const result: IsolatedInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !validateProfileName(entry.name).valid) continue;
    const info = await inspectIsolated(entry.name);
    if (info) result.push(info);
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

// --- Clean ---

export interface CleanResult {
  name: string;
  dir: string;
  /** Everything was deleted (--purge) */
  purged: boolean;
  /** Entries cc-switch removed */
  removed: string[];
  /** Entries left in place (Claude Code's data, or copies changed in the session) */
  kept: string[];
  /** The directory itself was removed because nothing was left */
  dirRemoved: boolean;
  keychain?: KeychainRemoval;
}

export interface CleanOptions {
  /** Delete the whole directory, including session history, projects and the login */
  purge?: boolean;
}

/**
 * Remove what cc-switch put in an isolated directory: the settings copy (which holds the key), managed
 * copies that were not changed in the session, and links to the main config. Claude Code's own data
 * (sessions, projects, history, login) stays unless `purge` is set. Links are removed, never followed.
 */
export async function cleanIsolated(profileName: string, options: CleanOptions = {}): Promise<CleanResult> {
  assertValidProfileName(profileName);
  const dir = getParallelDir(profileName);
  const info = await lstatOrUndefined(dir);
  if (!info?.isDirectory()) throw new Error(`Profile "${profileName}" has no isolated directory`);

  if (options.purge) {
    // fs.rm does not follow symbolic links or junctions, so shared paths in the main config are safe.
    await rm(dir, { recursive: true, force: true }).catch(error => {
      throw describeFsError(error, dir);
    });
    const keychain = await deleteKeychainLogin(dir);
    return { name: profileName, dir, purged: true, removed: [], kept: [], dirRemoved: true, keychain };
  }

  const result: CleanResult = { name: profileName, dir, purged: false, removed: [], kept: [], dirRemoved: false };
  await withDirLock(dir, async () => {
    const marker = await readMarker(dir);
    try {
      if ((await lstatOrUndefined(join(dir, 'settings.json'))) !== undefined) {
        await rm(join(dir, 'settings.json'), { force: true });
        result.removed.push('settings.json');
      }
      for (const entry of AVAILABLE_MANAGED_PATHS) {
        const path = join(dir, entry.relativePath);
        const current = await lstatOrUndefined(path);
        if (!current) continue;
        if (current.isSymbolicLink()) {
          if (marker?.shared.includes(entry.name)) {
            await unlink(path);
            result.removed.push(entry.relativePath);
          }
          continue;
        }
        const ownHash = marker?.managed[entry.name];
        if (ownHash !== undefined && (await fingerprint(path)) === ownHash) {
          await rm(path, { recursive: true, force: true });
          result.removed.push(entry.relativePath);
        }
      }
      await rm(join(dir, MARKER_FILE), { force: true });
    } catch (error) {
      throw describeFsError(error, dir);
    }
  });

  const remaining = (await readdir(dir)).filter(name => name !== LOCK_FILE);
  result.kept = remaining.sort();
  if (remaining.length === 0) {
    await rmdir(dir).then(() => {
      result.dirRemoved = true;
    }, () => undefined);
  }
  return result;
}
