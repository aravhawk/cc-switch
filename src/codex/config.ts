import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { needsInsecureTransportWarning, validateBaseUrl } from '../connection-test.js';
import { atomicWrite, readTextIfExists } from '../fs-utils.js';
import { withRegistryLock } from '../core/registry.js';
import { assertValidProfileName } from '../validation.js';
import { checkPath, managed, type Account } from './accounts.js';
import { Document } from './toml.js';

export interface ConfigOptions {
  profile?: string;
  model?: string;
  provider?: string;
  baseUrl?: string;
  envKey?: string;
  effort?: string;
  feature?: string[];
  permissions?: string;
}

export function identifier(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('Expected a name containing letters, numbers, underscores or hyphens.');
  return value;
}

export async function readDocument(path: string): Promise<Document> {
  await checkPath(path, false, true);
  return new Document(await readTextIfExists(path) ?? '');
}

export function configLock<T>(home: string, fn: () => Promise<T>) {
  return withRegistryLock(join(home, '.cc-switch-config.lock'), fn);
}

export async function profiles(home: string) {
  return (await readdir(home)).filter(file => /^[a-zA-Z0-9_-]+\.config\.toml$/.test(file)).sort();
}

export function validatePermissions(base: Document, overlay?: Document) {
  const preset = overlay?.value('default_permissions') ?? base.value('default_permissions');
  if (preset === undefined) return;
  if ([base, overlay].some(doc => doc?.has('sandbox_mode') || doc?.has('sandbox_workspace_write'))) {
    throw new Error('default_permissions conflicts with sandbox_mode or sandbox_workspace_write. Resolve this manually.');
  }
  if (typeof preset !== 'string' || (![':read-only', ':workspace', ':danger-full-access'].includes(preset) &&
      ![base, overlay].some(doc => doc?.has('permissions.' + identifier(preset))))) {
    throw new Error('Unknown permission preset. Define a matching permissions table first.');
  }
}

async function validateLayers(home: string, base: Document) {
  validatePermissions(base);
  for (const file of await profiles(home)) validatePermissions(base, await readDocument(join(home, file)));
}

const builtins = ['openai', 'ollama', 'lmstudio', 'amazon-bedrock', 'gcp'];
function configure(doc: Document, opts: ConfigOptions) {
  if (opts.model !== undefined) {
    if (!opts.model.trim() || /[\s\x00-\x1f]/.test(opts.model)) throw new Error('Invalid model ID.');
    doc = doc.set('model', opts.model);
  }
  if (opts.effort !== undefined) {
    if (!['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(opts.effort)) throw new Error('Unknown reasoning effort.');
    doc = doc.set('model_reasoning_effort', opts.effort);
  }
  if (opts.permissions !== undefined) doc = doc.set('default_permissions', opts.permissions);
  for (const feature of opts.feature ?? []) {
    const match = /^([a-zA-Z0-9_-]+)=(true|false)$/.exec(feature);
    if (!match) throw new Error('Use --feature NAME=true or NAME=false.');
    doc = doc.set('features.' + match[1], match[2] === 'true');
  }
  if (opts.baseUrl !== undefined || opts.envKey !== undefined) {
    if (!opts.provider || !opts.baseUrl || opts.profile || builtins.includes(opts.provider)) {
      throw new Error('Define a custom --provider with --base-url in the base config.');
    }
    if (validateBaseUrl(opts.baseUrl) || needsInsecureTransportWarning(opts.baseUrl) || /[?#]/.test(opts.baseUrl)) {
      throw new Error('Use a credential-free HTTPS endpoint or loopback HTTP URL.');
    }
    const path = 'model_providers.' + identifier(opts.provider);
    if (doc.has(path)) throw new Error('Provider already defined. Use a new name for a different endpoint.');
    doc = doc.set(path + '.name', opts.provider).set(path + '.base_url', opts.baseUrl).set(path + '.wire_api', 'responses');
    if (opts.envKey !== undefined) {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(opts.envKey)) throw new Error('Expected the name of a provider key variable.');
      doc = doc.set(path + '.env_key', opts.envKey);
    }
  }
  if (opts.provider !== undefined) doc = doc.set('model_provider', identifier(opts.provider));
  return doc;
}

export async function editConfig(target: Account, opts: ConfigOptions) {
  const home = managed(target);
  if (opts.profile !== undefined) assertValidProfileName(opts.profile);
  return configLock(home, async () => {
    const root = join(home, 'config.toml');
    const file = opts.profile ? join(home, opts.profile + '.config.toml') : root;
    const base = await readDocument(root);
    const original = opts.profile ? await readDocument(file) : base;
    const result = configure(original, opts);
    if (opts.provider && !builtins.includes(opts.provider) &&
        !(opts.profile ? base : result).has('model_providers.' + opts.provider)) throw new Error('Unknown provider.');
    if (opts.profile) validatePermissions(base, result);
    else await validateLayers(home, result);
    if (original !== result) await atomicWrite(file, result.text);
    return file;
  });
}
