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
import { fingerprint, replacePath, sha256 } from './core/sync.js';
import { launch } from './core/launcher.js';
export { fingerprint } from './core/sync.js';
export { detectShell, formatShellEnv, SHELL_KINDS, type ShellKind } from './core/launcher.js';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readlink,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
} from 'node:fs/promises';
import { basename, isAbsolute, join, resolve, toNamespacedPath } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { atomicWrite, isNotFound, PRIVATE_DIR_MODE, readTextIfExists } from './fs-utils.js';
import { deleteKeychainLogin, type KeychainRemoval } from './keychain.js';
import { withFileLock } from './lock.js';
import {
  AVAILABLE_MANAGED_PATHS,
  getCcSwitchDir,
  getClaudeDir,
  getClaudeManagedPath,
  getParallelDir,
  getParallelRoot,
  OUTER_CONFIG_DIR_ENV,
} from './paths.js';
import { findShellEnvConflicts, storedProfileNames, withProfileSnapshot, type ProfileSnapshot } from './profiles.js';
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
  /**
   * settings.json still carries changes made inside the session (it was merged, not copied). While true,
   * syncs keep merging even if the file has not changed since: replacing it would drop those changes.
   * Cleared only by a plain copy (--force, or a session file that was never changed).
   */
  sessionOverrides: boolean;
  /** Managed path name -> fingerprint of the copy cc-switch last wrote */
  managed: Record<string, string>;
  /** Paths linked to the main config */
  shared: string[];
  /** Original destinations distinguish a relocated main config from a user-replaced link. */
  sharedTargets: Record<string, string>;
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
      // Unknown (older bookkeeping): assume the session changed something, which only ever keeps data.
      sessionOverrides: typeof parsed.sessionOverrides === 'boolean' ? parsed.sessionOverrides : true,
      managed: parsed.managed && typeof parsed.managed === 'object' ? { ...parsed.managed } as Record<string, string> : {},
      sharedTargets: parsed.sharedTargets && typeof parsed.sharedTargets === 'object' ? parsed.sharedTargets : {},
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

// On case-insensitive disks lstat can find a different profile's session, even
// after that profile was deleted. Use the spelling shown by --list-isolated.
async function hasExactIsolatedName(dir: string): Promise<boolean> {
  return (await readdir(getParallelRoot())).includes(basename(dir));
}

async function ensureIsolatedDir(dir: string): Promise<void> {
  try {
    // atomicWrite follows dotfile links. In a parallel profile that could replace the live config.
    const paths = [dir, join(dir, 'settings.json'), join(dir, MARKER_FILE)];
    const entries = await Promise.all(paths.map(lstatOrUndefined));
    const link = paths.find((_, index) => entries[index]?.isSymbolicLink());
    if (link) throw new Error(`Cannot sync through a symbolic link at ${link}. Move the link aside and retry.`);
    if (entries[0]?.isDirectory() && !await hasExactIsolatedName(dir)) {
      throw new Error(`Another isolated directory differs only in case from "${basename(dir)}". Choose a different profile name.`);
    }
    if (!entries[0]?.isDirectory()) await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
    // mkdir does not change existing directories, and umask can widen new ones on some systems.
    await chmod(getParallelRoot(), PRIVATE_DIR_MODE);
    await chmod(dir, PRIVATE_DIR_MODE);
  } catch (error) {
    throw describeFsError(error, dir);
  }
}

/**
 * Serialize updates of one isolated directory (two runs of the same profile starting together, or a
 * sync racing a clean). Different profiles never share this lock.
 */
async function withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  // A purge removes the entire directory. Its lock must survive until login removal finishes.
  const lockPath = dir + LOCK_FILE;
  let acquired = false;
  try {
    return await withFileLock(
      lockPath,
      {
        timeoutMs: LOCK_TIMEOUT_MS,
        staleMs: LOCK_STALE_MS,
        busyMessage: `Another cc-switch process is updating ${dir}. If none is running, delete ${lockPath}.`,
      },
      () => {
        acquired = true;
        return fn();
      }
    );
  } catch (error) {
    // Errors from fn are already described; only translate failures to create the lock itself.
    if (!acquired && errorCode(error) !== undefined) throw describeFsError(error, dir);
    throw error;
  }
}

async function linkShared(target: string, linkPath: string, isDirectory: boolean): Promise<void> {
  // Junctions need no special privilege on Windows; elsewhere the type is ignored.
  await symlink(target, linkPath, isDirectory ? 'junction' : 'file');
}

function pointsAt(link: string, target: string): boolean {
  // Windows junctions may be read back with the extended path prefix.
  return link === target || link === toNamespacedPath(target);
}

async function ownedLinkTarget(path: string, name: string, marker?: Marker): Promise<string | undefined> {
  if (!marker?.shared.includes(name)) return undefined;
  // Older markers only recorded the name. Only claim a link to the current main config.
  const previous = marker.sharedTargets[name] ?? resolve(getClaudeManagedPath(name)!);
  if (typeof previous !== 'string') return undefined;
  return pointsAt(await readlink(path), previous) ? previous : undefined;
}

// --- Sync ---

async function syncSettings(
  dir: string,
  profileText: string,
  marker: Marker | undefined,
  force: boolean
): Promise<{ outcome: SettingsSyncOutcome; hash: string; sessionOverrides: boolean; warning?: string }> {
  const path = join(dir, 'settings.json');
  const current = await readTextIfExists(path);
  const copy = { hash: sha256(profileText), sessionOverrides: false };

  if (current === undefined) {
    await atomicWrite(path, profileText);
    return { outcome: 'created', ...copy };
  }

  // A plain copy of the profile that nobody changed since cc-switch wrote it can simply be replaced.
  // A file cc-switch merged still holds the session's changes even when it is byte-for-byte what was
  // written last time, so it is merged again rather than replaced.
  const untouchedCopy = marker !== undefined && !marker.sessionOverrides && sha256(current) === marker.settingsHash;
  if (force || untouchedCopy) {
    if (current === profileText) return { outcome: 'unchanged', ...copy };
    await atomicWrite(path, profileText);
    return { outcome: 'updated', ...copy };
  }

  // Changed inside the session (permission rules, /model, ...) or never written by cc-switch: keep
  // those changes, but the provider, endpoint, key and login settings always come from the profile.
  let session;
  try {
    session = parseSettings(current);
  } catch {
    await atomicWrite(path, profileText);
    return {
      outcome: 'replaced-invalid',
      ...copy,
      warning: 'The isolated settings.json was not valid JSON; it was replaced with the profile\'s settings.',
    };
  }
  const profile = parseSettings(profileText);
  const settings = overlayProviderSettings(session, profile);
  // Object key order alone must not pin the session to an old profile.
  const sessionOverrides = !isDeepStrictEqual(settings, profile);
  const merged = serializeSettings(settings);
  if (merged === current) return { outcome: 'unchanged', hash: sha256(current), sessionOverrides };
  await atomicWrite(path, merged);
  return { outcome: 'merged', hash: sha256(merged), sessionOverrides };
}

/**
 * Create or refresh the isolated config directory of a profile. Reads the profile store (and, for the
 * globally active profile, the live config) but never writes them.
 */
export async function syncIsolated(profileName: string, options: SyncOptions = {}): Promise<SyncResult> {
  assertValidProfileName(profileName);
  // The whole sync runs inside the snapshot: for the globally active profile the managed copies are read
  // from the live config, which a global switch must not replace half-way through.
  return withProfileSnapshot(profileName, snapshot => syncFromSnapshot(snapshot, Boolean(options.force)));
}

async function syncFromSnapshot(snapshot: ProfileSnapshot, force: boolean): Promise<SyncResult> {
  const profileName = snapshot.name;
  const dir = getParallelDir(profileName);
  return withDirLock(dir, async () => {
    await ensureIsolatedDir(dir);
    const marker = await readMarker(dir);
    const result: SyncResult = { name: profileName, dir, settings: 'unchanged', copied: [], linked: [], kept: [], warnings: [] };
    const nextMarker: Marker = {
      version: MARKER_VERSION,
      profile: profileName,
      syncedAt: new Date().toISOString(),
      settingsHash: '',
      sessionOverrides: false,
      managed: {},
      shared: [],
      sharedTargets: {},
    };

    try {
      const settings = await syncSettings(dir, snapshot.settingsText, marker, force);
      result.settings = settings.outcome;
      nextMarker.settingsHash = settings.hash;
      nextMarker.sessionOverrides = settings.sessionOverrides;
      if (settings.warning) result.warnings.push(settings.warning);

      for (const entry of AVAILABLE_MANAGED_PATHS) {
        const isolatedPath = join(dir, entry.relativePath);
        const current = await lstatOrUndefined(isolatedPath);
        const ownLink = current?.isSymbolicLink() ? await ownedLinkTarget(isolatedPath, entry.name, marker) : undefined;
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
        const mainPath = getClaudeManagedPath(entry.name);
        if (!mainPath) continue;
        // A relative CLAUDE_CONFIG_DIR would make a relative link, resolved against the isolated
        // directory instead of the current one. Link (and compare) the absolute location.
        const sharedTarget = resolve(mainPath);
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
          if (ownLink === sharedTarget && targetInfo) {
            nextMarker.shared.push(entry.name);
            nextMarker.sharedTargets[entry.name] = sharedTarget;
            continue;
          }
          await unlink(isolatedPath);
        }

        if (!targetInfo) continue;
        try {
          await linkShared(sharedTarget, isolatedPath, targetInfo.isDirectory());
          nextMarker.shared.push(entry.name);
          nextMarker.sharedTargets[entry.name] = sharedTarget;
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
        sessionOverrides: nextMarker.settingsHash ? nextMarker.sessionOverrides : (marker?.sessionOverrides ?? true),
        managed: { ...marker?.managed, ...nextMarker.managed },
        sharedTargets: { ...marker?.sharedTargets, ...nextMarker.sharedTargets },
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
  const home = getCcSwitchDir();
  return {
    CLAUDE_CONFIG_DIR: getParallelDir(profileName),
    ...(!isAbsolute(home) && { CC_SWITCH_HOME: resolve(home) }),
    [OUTER_CONFIG_DIR_ENV]: resolve(getClaudeDir()),
    [PROFILE_ENV]: profileName,
  };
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

  return launch(command, args, env, `Install Claude Code, or set ${CLAUDE_BIN_ENV} to its path.`);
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

async function availableProfiles(): Promise<Set<string>> {
  const names = await storedProfileNames();
  // The active profile can be used before its first mirror.
  names.add((await readState()).activeProfile);
  return names;
}

export async function inspectIsolated(profileName: string, profiles?: ReadonlySet<string>): Promise<IsolatedInfo | undefined> {
  const dir = getParallelDir(profileName);
  const info = await lstatOrUndefined(dir);
  if (!info?.isDirectory() || !await hasExactIsolatedName(dir)) return undefined;
  return readIsolatedInfo(profileName, profiles ?? await availableProfiles());
}

async function readIsolatedInfo(profileName: string, profiles: ReadonlySet<string>): Promise<IsolatedInfo> {
  const dir = getParallelDir(profileName);
  const marker = await readMarker(dir);
  const settings = await readTextIfExists(join(dir, 'settings.json'));
  return {
    name: profileName,
    dir,
    profileExists: profiles.has(profileName),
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
  const profiles = await availableProfiles();
  const result: IsolatedInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !validateProfileName(entry.name).valid) continue;
    // The listing gives us the exact name. Recheck only that the directory still exists.
    if ((await lstatOrUndefined(getParallelDir(entry.name)))?.isDirectory()) {
      result.push(await readIsolatedInfo(entry.name, profiles));
    }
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
  return withDirLock(dir, async () => {
    const info = await lstatOrUndefined(dir);
    if (!info?.isDirectory() || !await hasExactIsolatedName(dir)) {
      throw new Error(`Profile "${profileName}" has no isolated directory`);
    }

    if (options.purge) {
      // fs.rm does not follow symbolic links or junctions, so shared paths in the main config are safe.
      await rm(dir, { recursive: true, force: true }).catch(error => {
        throw describeFsError(error, dir);
      });
      const keychain = await deleteKeychainLogin(dir);
      return { name: profileName, dir, purged: true, removed: [], kept: [], dirRemoved: true, keychain };
    }

    const result: CleanResult = { name: profileName, dir, purged: false, removed: [], kept: [], dirRemoved: false };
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
          if (await ownedLinkTarget(path, entry.name, marker)) {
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

    result.kept = (await readdir(dir)).sort();
    if (result.kept.length === 0) {
      await rmdir(dir).then(() => {
        result.dirRemoved = true;
      }, () => undefined);
    }
    return result;
  });
}
