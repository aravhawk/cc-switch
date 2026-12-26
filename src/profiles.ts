import {
  access,
  mkdir,
  readdir,
  readFile,
  rename as fsRename,
  rm,
} from 'node:fs/promises';
import {
  getClaudeManagedPath,
  getClaudeSettingsPath,
  getProfileDir,
  getProfileManagedPath,
  getProfileMetaPath,
  getProfileSettings,
  getProfilesDir,
  getSwitchLockPath,
  VALID_MANAGED_PATH_NAMES,
} from './paths.js';
import { atomicWrite, ensurePrivateDir, isNotFound, PRIVATE_DIR_MODE, readTextIfExists } from './fs-utils.js';
import { withRegistryLock } from './core/registry.js';
import { replacePath, withPathChanges, type PathChanges } from './core/sync.js';
export { replacePath } from './core/sync.js';
import { readState, updateState } from './state.js';
import { assertValidProfileName, validateProfileName } from './validation.js';
import {
  applyProvider,
  clearProvider,
  parseSettings,
  readEnv,
  replaceCredential,
  replaceModels,
  serializeSettings,
  summarizeSettings,
} from './settings.js';
import { findProvider, hasRecommendedModels, providerNeedsKey, resolveSelection } from './providers/index.js';
import type {
  ActiveProfileStatus,
  CreateProfileOptions,
  ModelOverrides,
  ProfileInfo,
  ProfileMeta,
  ProfileType,
  SettingsSummary,
} from './types.js';
import type { ModelSet, Provider, ProviderEndpoint } from './providers/types.js';

const PROFILE_META_VERSION = 1;

export const MISSING_SETTINGS_MESSAGE =
  'No ~/.claude/settings.json found. Run Claude Code once to generate it, or run the setup script provided by your provider (e.g., Z.ai).';

// --- Profile meta ---

async function readProfileMeta(profileName: string): Promise<ProfileMeta | null> {
  const data = await readTextIfExists(getProfileMetaPath(profileName));
  if (data === undefined) return null;

  let parsed: Partial<ProfileMeta>;
  try {
    parsed = JSON.parse(data) as Partial<ProfileMeta>;
    if (!parsed || (parsed.type !== 'full' && parsed.type !== 'settings') ||
        (parsed.type === 'full' && !Array.isArray(parsed.managedPaths)) ||
        (parsed.managedPaths !== undefined && (!Array.isArray(parsed.managedPaths) ||
          parsed.managedPaths.some(name => !VALID_MANAGED_PATH_NAMES.includes(name))))) {
      throw new Error('Invalid profile metadata');
    }
  } catch {
    throw new Error(`Profile metadata for "${profileName}" is corrupt (profile.json). Check the profile before continuing.`);
  }

  return {
    type: parsed.type,
    version: typeof parsed.version === 'number' ? parsed.version : PROFILE_META_VERSION,
    managedPaths: parsed.managedPaths ?? [],
  };
}

async function writeProfileMeta(profileName: string, type: ProfileType, managedPaths: string[]): Promise<void> {
  const meta: ProfileMeta = { type, version: PROFILE_META_VERSION, managedPaths };
  await atomicWrite(getProfileMetaPath(profileName), `${JSON.stringify(meta, null, 2)}\n`);
}

export async function getProfileType(profileName: string): Promise<ProfileType> {
  const meta = await readProfileMeta(profileName);
  return meta?.type === 'full' ? 'full' : 'settings';
}

function managedPathsOf(meta: ProfileMeta | null): string[] {
  return meta?.type === 'full' ? meta.managedPaths : [];
}

// --- Managed path sync ---

/** Save the live ~/.claude copy of each managed path into the profile store. */
async function mirrorManagedPaths(profileName: string, managedPaths: string[]): Promise<void> {
  for (const name of managedPaths) {
    const claudePath = getClaudeManagedPath(name);
    if (!claudePath) continue;
    // If the live path is gone, keep the stored copy rather than deleting the only backup.
    await replacePath(claudePath, getProfileManagedPath(profileName, name));
  }
}

export interface ManagedTransitionPlan {
  /** Paths to load from the target profile into the Claude directory */
  load: string[];
  /** Paths owned by the outgoing profile that the target does not manage: remove from the Claude directory */
  clear: string[];
  /** Paths the outgoing profile owned (and so has already been mirrored) */
  previouslyManaged: ReadonlySet<string>;
}

export function planManagedTransition(active: ProfileMeta | null, target: ProfileMeta | null): ManagedTransitionPlan {
  const previouslyManaged = new Set(managedPathsOf(active));
  const load = managedPathsOf(target);
  const loadSet = new Set(load);
  const clear = [...previouslyManaged].filter(name => !loadSet.has(name));
  return { load, clear, previouslyManaged };
}

async function applyManagedTransition(targetProfile: string, plan: ManagedTransitionPlan, changes: PathChanges): Promise<void> {
  for (const name of plan.clear) {
    const claudePath = getClaudeManagedPath(name);
    if (claudePath) await changes.clear(claudePath);
  }

  for (const name of plan.load) {
    const claudePath = getClaudeManagedPath(name);
    if (!claudePath) continue;
    const result = await changes.replace(getProfileManagedPath(targetProfile, name), claudePath);
    // The target has nothing stored for this path. If the outgoing profile owned it (and was just
    // mirrored), remove it so it does not leak into the target. Otherwise it is the user's own data.
    if (result === 'source-missing' && plan.previouslyManaged.has(name)) {
      await changes.clear(claudePath);
    }
  }
}

// --- Switch lock ---

/**
 * Serialize everything that reads "which profile is active" and then relies on the live config
 * matching it: switch, create, rename, delete, edits of the active profile, and profile snapshots
 * for parallel sessions. A switch writes the target's live files before it updates state.json; without
 * this lock a snapshot taken in between would label the target's settings as the outgoing profile's.
 * Not re-entrant: public functions take it once and call only unlocked helpers inside.
 */
export function withSwitchLock<T>(fn: () => Promise<T>): Promise<T> {
  return withRegistryLock(getSwitchLockPath(), fn);
}

// Ctrl-C can cancel a wait for the lock. Once inside, finish the commit or rollback
// and release the lock before exiting with the usual interrupt status.
async function withProfileChange<T>(fn: () => Promise<T>): Promise<T> {
  const interrupt = () => { process.exitCode = 130; };
  try {
    return await withSwitchLock(() => {
      process.on('SIGINT', interrupt);
      return fn();
    });
  } finally {
    process.off('SIGINT', interrupt);
  }
}

// --- Helpers ---

export async function checkClaudeSettings(): Promise<void> {
  // Resolved outside the try: a misconfigured CLAUDE_CONFIG_DIR has its own, more precise error.
  const settingsPath = getClaudeSettingsPath();
  try {
    await access(settingsPath);
  } catch {
    throw new Error(MISSING_SETTINGS_MESSAGE);
  }
}

async function profileExists(profileName: string): Promise<boolean> {
  try {
    await access(getProfileDir(profileName));
    return true;
  } catch {
    return false;
  }
}

async function requireProfile(profileName: string, activeProfile?: string): Promise<void> {
  assertValidProfileName(profileName);
  // State and listings use the stored spelling. On case-insensitive volumes,
  // access("work") alone would also let us delete or reload an active "Work".
  let names: string[] = [];
  try {
    names = await readdir(getProfilesDir());
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  if (!names.includes(profileName)) throw new Error(`Profile "${profileName}" does not exist`);

  // Older switches could record the alias in state.json. Protect that directory
  // too, without treating two distinct profiles on a case-sensitive disk as one.
  if (activeProfile && profileName.toLowerCase() === activeProfile.toLowerCase() &&
      !names.includes(activeProfile) && await profileExists(activeProfile)) {
    throw new Error(`"${profileName}" is active as "${activeProfile}". Switch to another profile first.`);
  }
}

async function summarizeSettingsText(text: string | undefined): Promise<SettingsSummary> {
  if (text === undefined) return { models: {}, unreadable: true };
  try {
    return summarizeSettings(parseSettings(text));
  } catch {
    return { models: {}, unreadable: true };
  }
}

async function profileSummary(name: string, isActive: boolean): Promise<SettingsSummary> {
  // Resolve the live path outside the catch so a misconfigured isolated session still fails.
  const livePath = isActive ? getClaudeSettingsPath() : undefined;
  try {
    const live = livePath ? await readTextIfExists(livePath) : undefined;
    return summarizeSettingsText(live ?? await readTextIfExists(getProfileSettings(name)));
  } catch (error) {
    if (!(error as NodeJS.ErrnoException).code) throw error;
    return { models: {}, unreadable: true };
  }
}

export async function getActiveProfileStatus(includeProvider = false): Promise<ActiveProfileStatus & { provider?: string }> {
  return withSwitchLock(async () => {
    const { activeProfile: name } = await readState();
    const exists = await profileExists(name);
    if (!includeProvider || !exists) return { name, exists };
    return { name, exists, provider: (await profileSummary(name, true)).providerId };
  });
}

export async function getProfileListing() {
  return withSwitchLock(async () => {
    const { activeProfile: name } = await readState();
    const profiles = await listProfilesLocked(name);
    return { status: { name, exists: profiles.some(p => p.isActive) }, profiles };
  });
}

export async function listProfiles(): Promise<ProfileInfo[]> {
  return (await getProfileListing()).profiles;
}

async function listProfilesLocked(activeProfile: string): Promise<ProfileInfo[]> {
  let entries;
  try {
    await ensurePrivateDir(getProfilesDir());
    entries = await readdir(getProfilesDir(), { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }

  const profiles: ProfileInfo[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    // Anything that is not a valid profile name was not created by cc-switch (and could not be addressed).
    if (!validateProfileName(entry.name).valid) continue;
    const isActive = entry.name === activeProfile;
    let type: ProfileType = 'settings';
    try {
      type = await getProfileType(entry.name);
    } catch {
      // A corrupt profile.json should not hide every other profile from the list.
    }
    profiles.push({
      name: entry.name,
      isActive,
      type,
      summary: await profileSummary(entry.name, isActive),
    });
  }

  return profiles.sort((a, b) => {
    if (a.isActive) return -1;
    if (b.isActive) return 1;
    return a.name.localeCompare(b.name);
  });
}

export interface ProfileDetails extends ProfileInfo {
  managedPaths: string[];
  settingsPath: string;
}

export async function getProfileDetails(profileName?: string): Promise<ProfileDetails> {
  return withSwitchLock(async () => {
    const { activeProfile } = await readState();
    const name = profileName ?? activeProfile;
    const isActive = name === activeProfile;
    if (!isActive) await requireProfile(name, activeProfile);
    const meta = await readProfileMeta(name);
    return {
      name,
      isActive,
      type: meta?.type ?? 'settings',
      summary: await profileSummary(name, isActive),
      managedPaths: managedPathsOf(meta),
      settingsPath: isActive ? getClaudeSettingsPath() : getProfileSettings(name),
    };
  });
}

// --- Environment conflicts ---

const SHELL_CONFLICT_VARS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
];

/**
 * Provider variables exported in the current shell. They can conflict with a profile's env block
 * (for example by pointing Claude Code at a different endpoint than the profile expects).
 * Skipped inside a Claude Code session, where the environment was built from settings.json itself.
 */
export function findShellEnvConflicts(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.CLAUDECODE) return [];
  return SHELL_CONFLICT_VARS.filter(name => Boolean(env[name]));
}

// --- Switch ---

export interface SwitchResult {
  from: string;
  to: string;
  summary: SettingsSummary;
  /** Managed paths removed from the Claude directory because the target profile does not manage them */
  cleared: string[];
  warnings: string[];
}

async function mirrorActiveProfile(profileName: string, currentSettings: string, meta: ProfileMeta | null): Promise<void> {
  await atomicWrite(getProfileSettings(profileName), currentSettings);
  const managed = managedPathsOf(meta);
  if (managed.length > 0) {
    await mirrorManagedPaths(profileName, managed);
  }
}

export async function switchProfile(targetProfile: string): Promise<SwitchResult> {
  assertValidProfileName(targetProfile);
  await checkClaudeSettings();
  return withProfileChange(() => switchProfileLocked(targetProfile));
}

async function switchProfileLocked(targetProfile: string): Promise<SwitchResult> {
  const state = await readState();
  const activeProfile = state.activeProfile;
  await requireProfile(targetProfile, activeProfile);

  if (targetProfile === activeProfile) {
    throw new Error(`Profile "${targetProfile}" is already active`);
  }

  // Read and validate everything about the target before touching any file.
  const targetSettings = await readFile(getProfileSettings(targetProfile), 'utf-8').catch(error => {
    if (isNotFound(error)) throw new Error(`Profile "${targetProfile}" has no settings.json. It may be damaged; delete and recreate it.`);
    throw error;
  });
  const summary = summarizeSettings(parseSettings(targetSettings, `Settings of "${targetProfile}"`));
  const targetMeta = await readProfileMeta(targetProfile);
  const activeMeta = await readProfileMeta(activeProfile);

  const outgoingSettings = await readFile(getClaudeSettingsPath(), 'utf-8');
  parseSettings(outgoingSettings, '~/.claude/settings.json');

  // 1. Mirror: save the outgoing profile first so nothing is lost if we are interrupted later.
  await mirrorActiveProfile(activeProfile, outgoingSettings, activeMeta);

  // 2. Load the target settings, then its managed paths. If this fails half-way, put the outgoing
  //    profile back: otherwise the live files would belong to the target while state still names
  //    the outgoing profile, and the next mirror would overwrite the outgoing profile's saved copy.
  const plan = planManagedTransition(activeMeta, targetMeta);
  await atomicWrite(getClaudeSettingsPath(), targetSettings);
  try {
    await withPathChanges(async changes => {
      await applyManagedTransition(targetProfile, plan, changes);
      await updateState({ activeProfile: targetProfile });
    });
  } catch (error) {
    await atomicWrite(getClaudeSettingsPath(), outgoingSettings);
    throw error;
  }

  const warnings = findShellEnvConflicts();
  return {
    from: activeProfile,
    to: targetProfile,
    summary,
    cleared: plan.clear,
    warnings: warnings.length > 0
      ? [`Your shell exports ${warnings.join(', ')}, which can conflict with the profile. Unset them if Claude Code reaches the wrong endpoint.`]
      : [],
  };
}

// --- Create ---

/**
 * Fail early, before any prompt or write, if a profile cannot be created under this name.
 * The active profile's name is taken even when it has no stored copy yet (the implicit "default").
 */
export async function assertCanCreate(profileName: string): Promise<void> {
  assertValidProfileName(profileName);
  if (await profileExists(profileName)) {
    throw new Error(`Profile "${profileName}" already exists`);
  }
  const state = await readState();
  if (profileName === state.activeProfile) {
    throw new Error(`"${profileName}" is the name of the currently active profile. Choose another name.`);
  }
}

export interface CreateResult {
  name: string;
  /** Managed paths removed from the Claude directory because the new profile does not manage them */
  cleared: string[];
  provider?: Provider;
  endpoint?: ProviderEndpoint;
  summary: SettingsSummary;
  type: ProfileType;
  notes: string[];
}

export async function createProfile(
  profileName: string,
  options: CreateProfileOptions = {}
): Promise<CreateResult> {
  assertValidProfileName(profileName);
  return withProfileChange(() => createProfileLocked(profileName, options));
}

async function createProfileLocked(profileName: string, options: CreateProfileOptions): Promise<CreateResult> {
  await assertCanCreate(profileName);
  await checkClaudeSettings();

  // Resolve the template before touching the filesystem so bad input fails cleanly.
  const apiKey = options.apiKey?.trim() || undefined;
  const selection = options.template
    ? resolveSelection({
        template: options.template,
        endpoint: options.endpoint,
        baseUrl: options.baseUrl,
        models: options.models,
        authStyle: options.authStyle,
        env: options.env,
      })
    : undefined;

  if (!selection && (options.apiKey || options.endpoint || options.baseUrl || options.models || options.env)) {
    throw new Error('--api-key, --endpoint, --base-url, --env and model options can only be used with a template');
  }
  if (selection && providerNeedsKey(selection.provider) && !apiKey && !selection.provider.keyOptional) {
    throw new Error(`An API key is required for "${selection.provider.label}"`);
  }

  const liveText = await readFile(getClaudeSettingsPath(), 'utf-8');
  const liveSettings = parseSettings(liveText, '~/.claude/settings.json');
  const newSettings = selection
    ? serializeSettings(applyProvider(liveSettings, { ...selection.application, apiKey }))
    : liveText;

  const managedPaths = options.full ? (options.managedPaths ?? []) : [];
  const unknownPaths = managedPaths.filter(name => !getClaudeManagedPath(name));
  if (unknownPaths.length > 0) {
    throw new Error(`Invalid managed path(s): ${unknownPaths.join(', ')}. Valid paths: ${VALID_MANAGED_PATH_NAMES.join(', ')}`);
  }

  // Always save the profile we are leaving; creating a profile activates it.
  const state = await readState();
  const activeMeta = await readProfileMeta(state.activeProfile);
  const newMeta: ProfileMeta | null = options.full ? { type: 'full', version: PROFILE_META_VERSION, managedPaths } : null;
  await mirrorActiveProfile(state.activeProfile, liveText, activeMeta);
  // Like a switch: paths the outgoing profile owned but the new one does not manage leave the Claude
  // directory (they stay saved in the outgoing profile), so later edits are not silently discarded.
  const plan = planManagedTransition(activeMeta, newMeta);

  const profileDir = getProfileDir(profileName);
  // The first mirror may just have created "default" under a case alias.
  // Only roll back a directory we created ourselves.
  try {
    await mkdir(profileDir, { mode: PRIVATE_DIR_MODE });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Profile "${profileName}" already exists`);
    }
    throw error;
  }
  let liveModified = false;
  try {
    await atomicWrite(getProfileSettings(profileName), newSettings);

    if (options.full) {
      await writeProfileMeta(profileName, 'full', managedPaths);
      await mirrorManagedPaths(profileName, managedPaths);
    }

    if (selection) {
      await atomicWrite(getClaudeSettingsPath(), newSettings);
      liveModified = true;
    }

    await withPathChanges(async changes => {
      for (const name of plan.clear) {
        const claudePath = getClaudeManagedPath(name);
        if (claudePath) await changes.clear(claudePath);
      }
      await updateState({ activeProfile: profileName });
    });
  } catch (error) {
    // Roll back so a failed create never leaves a half-built profile or provider settings behind.
    await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    if (liveModified) await atomicWrite(getClaudeSettingsPath(), liveText);
    throw error;
  }

  return {
    name: profileName,
    cleared: plan.clear,
    provider: selection?.provider,
    endpoint: selection?.endpoint,
    summary: await summarizeSettingsText(newSettings),
    type: options.full ? 'full' : 'settings',
    notes: [...(selection?.provider.notes ?? []), ...(selection?.endpoint?.hint ? [selection.endpoint.hint] : [])],
  };
}

// --- Delete / rename ---

export async function deleteProfile(profileName: string): Promise<void> {
  assertValidProfileName(profileName);
  await withSwitchLock(() => deleteProfileLocked(profileName));
}

async function deleteProfileLocked(profileName: string): Promise<void> {
  const state = await readState();
  await requireProfile(profileName, state.activeProfile);
  if (profileName === state.activeProfile) {
    throw new Error(`Cannot delete active profile "${profileName}". Switch to another profile first.`);
  }

  await rm(getProfileDir(profileName), { recursive: true, force: true });
}

export async function renameProfile(oldName: string, newName: string): Promise<void> {
  assertValidProfileName(oldName, 'Invalid old profile name');
  assertValidProfileName(newName, 'Invalid new profile name');

  if (oldName === newName) return requireProfile(oldName);
  await withProfileChange(() => renameProfileLocked(oldName, newName));
}

async function renameProfileLocked(oldName: string, newName: string): Promise<void> {
  const currentState = await readState();
  await requireProfile(oldName, currentState.activeProfile);
  if (await profileExists(newName)) {
    throw new Error(`Profile "${newName}" already exists`);
  }
  if (newName === currentState.activeProfile) {
    throw new Error(`"${newName}" is the name of the currently active profile. Choose another name.`);
  }

  await fsRename(getProfileDir(oldName), getProfileDir(newName));

  try {
    if (oldName === currentState.activeProfile) {
      await updateState({ activeProfile: newName });
    } else if (newName.toLowerCase() === currentState.activeProfile.toLowerCase() &&
               await profileExists(currentState.activeProfile)) {
      // A previously missing active directory now resolves to the renamed profile.
      throw new Error(`"${newName}" is the name of the currently active profile. Choose another name.`);
    }
  } catch (error) {
    await fsRename(getProfileDir(newName), getProfileDir(oldName));
    throw error;
  }
}

// --- Edit ---

/**
 * Settings text of a profile. For the active profile this is the live file, because the stored
 * copy only refreshes on switch.
 */
async function loadProfileSettings(profileName: string): Promise<{ text: string; isActive: boolean }> {
  const state = await readState();
  const isActive = state.activeProfile === profileName;
  if (isActive) {
    // The implicit default has live settings even before its first mirror.
    await checkClaudeSettings();
    return { text: await readFile(getClaudeSettingsPath(), 'utf-8'), isActive };
  }
  await requireProfile(profileName, state.activeProfile);
  const text = await readTextIfExists(getProfileSettings(profileName));
  if (text === undefined) {
    throw new Error(`Profile "${profileName}" has no settings.json. It may be damaged; delete and recreate it.`);
  }
  return { text, isActive };
}

async function saveProfileSettings(profileName: string, text: string, isActive: boolean): Promise<void> {
  await atomicWrite(getProfileSettings(profileName), text);
  if (isActive) await atomicWrite(getClaudeSettingsPath(), text);
}

export async function setProfileApiKey(profileName: string, apiKey: string): Promise<{ variable: string }> {
  // The active profile is edited in the live file too: keep a switch from landing in between.
  return withSwitchLock(async () => {
    const key = apiKey.trim();
    if (!key) throw new Error('API key cannot be empty');
    const { text, isActive } = await loadProfileSettings(profileName);
    const settings = parseSettings(text, `Settings of "${profileName}"`);
    const env = readEnv(settings);
    if (!env.ANTHROPIC_BASE_URL) {
      throw new Error(`Profile "${profileName}" does not use a custom provider endpoint, so there is no key to update`);
    }
    const { settings: updated, variable } = replaceCredential(settings, key);
    await saveProfileSettings(profileName, serializeSettings(updated), isActive);
    return { variable };
  });
}

export async function setProfileModels(profileName: string, models: ModelOverrides): Promise<void> {
  // The active profile is edited in the live file too: keep a switch from landing in between.
  return withSwitchLock(async () => {
    const { text, isActive } = await loadProfileSettings(profileName);
    const settings = parseSettings(text, `Settings of "${profileName}"`);
    const resolved = expandModelOverrides(models);
    if (Object.values(resolved).every(value => !value)) {
      throw new Error('No models were provided');
    }
    // ANTHROPIC_MODEL pins the main session; if the profile has one it must follow the tier the user chose.
    if (!resolved.main && readEnv(settings).ANTHROPIC_MODEL) {
      resolved.main = resolved.sonnet ?? resolved.opus;
    }
    await saveProfileSettings(profileName, serializeSettings(replaceModels(settings, resolved)), isActive);
  });
}

function expandModelOverrides(models: ModelOverrides): ModelSet {
  const { model, ...tiers } = models;
  return {
    main: model,
    opus: tiers.opus ?? model,
    sonnet: tiers.sonnet ?? model,
    haiku: tiers.haiku ?? model,
    fable: tiers.fable ?? model,
    // A single model for everything includes subagents, which would otherwise keep the old one.
    subagent: tiers.subagent ?? model,
  };
}

export interface RefreshResult {
  provider: Provider;
  endpoint?: ProviderEndpoint;
}

/**
 * Re-apply the current built-in defaults of the provider a profile was created from,
 * keeping its API key. Used to pick up newer model names after upgrading cc-switch.
 */
export async function refreshProfileFromTemplate(profileName: string): Promise<RefreshResult> {
  // The active profile is edited in the live file too: keep a switch from landing in between.
  return withSwitchLock(async () => {
    const { text, isActive } = await loadProfileSettings(profileName);
    const settings = parseSettings(text, `Settings of "${profileName}"`);
    const summary = summarizeSettings(settings);
    const provider = summary.providerId ? findProvider(summary.providerId) : undefined;
    if (!provider) {
      throw new Error(`Profile "${profileName}" does not match a built-in provider, so there are no defaults to apply`);
    }

    if (!hasRecommendedModels(provider)) {
      throw new Error(`${provider.label} has no recommended model defaults to apply; use the model you chose when creating the profile`);
    }

    const env = readEnv(settings);
    const apiKey = env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || undefined;
    // Cloud platforms keep their region, project and resource: they are the user's values, not defaults.
    const fieldValues: Record<string, string> = {};
    for (const field of provider.fields ?? []) {
      const value = env[field.env];
      if (value) fieldValues[field.env] = value;
    }
    const selection = resolveSelection({
      template: provider.id,
      endpoint: summary.endpointId,
      baseUrl: summary.endpointId ? undefined : summary.baseUrl,
      env: fieldValues,
    });
    const updated = applyProvider(settings, { ...selection.application, apiKey });
    // A Foundry API key is a credential the user supplied, not a default to reset.
    if (env.ANTHROPIC_FOUNDRY_API_KEY && provider.id === 'foundry') {
      updated.env = { ...(updated.env as Record<string, unknown>), ANTHROPIC_FOUNDRY_API_KEY: env.ANTHROPIC_FOUNDRY_API_KEY };
    }
    await saveProfileSettings(profileName, serializeSettings(updated), isActive);
    return { provider, endpoint: selection.endpoint };
  });
}

/** Reset the settings of a profile to plain Claude Code defaults (no custom provider). */
export async function clearProfileProvider(profileName: string): Promise<void> {
  // The active profile is edited in the live file too: keep a switch from landing in between.
  return withSwitchLock(async () => {
    const { text, isActive } = await loadProfileSettings(profileName);
    const settings = parseSettings(text, `Settings of "${profileName}"`);
    await saveProfileSettings(profileName, serializeSettings(clearProvider(settings)), isActive);
  });
}

/**
 * Credentials needed to probe a profile's endpoint. The secret never leaves this module's callers
 * except to be sent to the profile's own base URL.
 */
export async function getProfileConnection(profileName: string): Promise<{
  baseUrl?: string;
  apiKey?: string;
  credential?: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY';
  models: SettingsSummary['models'];
  providerLabel?: string;
}> {
  const { text } = await withSwitchLock(() => loadProfileSettings(profileName));
  const settings = parseSettings(text, `Settings of "${profileName}"`);
  const env = readEnv(settings);
  const summary = summarizeSettings(settings);
  const credential = summary.credential;
  return {
    baseUrl: env.ANTHROPIC_BASE_URL || undefined,
    apiKey: credential ? env[credential] : undefined,
    credential,
    models: summary.models,
    providerLabel: summary.providerLabel,
  };
}

// --- Read-only snapshot (parallel profiles) ---

export interface ProfileSnapshot {
  name: string;
  /** settings.json text of the profile (the live file for the globally active profile) */
  settingsText: string;
  /** True when the profile is the globally active one */
  isActive: boolean;
  type: ProfileType;
  /** Managed path name -> where its authoritative copy lives right now */
  managedSources: Record<string, string>;
}

/**
 * Everything needed to reproduce a profile elsewhere. For the globally active profile the live files are
 * authoritative; otherwise the stored copies are. `fn` runs while the switch lock is held, so neither the
 * read nor whatever `fn` copies from `managedSources` (live paths, for the active profile) can overlap a
 * global switch: a snapshot never mixes two profiles or labels one profile's live files as another's.
 * Reads the profile store and the live config but never writes them.
 */
export async function withProfileSnapshot<T>(profileName: string, fn: (snapshot: ProfileSnapshot) => Promise<T>): Promise<T> {
  assertValidProfileName(profileName);
  return withSwitchLock(async () => fn(await readSnapshotLocked(profileName)));
}

/** A snapshot whose contents may be used only for reading after the lock is released. */
export async function readProfileSnapshot(profileName: string): Promise<ProfileSnapshot> {
  return withProfileSnapshot(profileName, async snapshot => snapshot);
}

async function readSnapshotLocked(profileName: string): Promise<ProfileSnapshot> {
  const { text, isActive } = await loadProfileSettings(profileName);
  parseSettings(text, `Settings of "${profileName}"`);
  const meta = await readProfileMeta(profileName);

  const managedSources: Record<string, string> = {};
  for (const name of managedPathsOf(meta)) {
    const source = isActive ? getClaudeManagedPath(name) : getProfileManagedPath(profileName, name);
    if (source) managedSources[name] = source;
  }
  return {
    name: profileName,
    settingsText: text,
    isActive,
    type: meta?.type === 'full' ? 'full' : 'settings',
    managedSources,
  };
}

export { profileExists };
