import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { readRegistry, writeRegistry } from '../core/registry.js';
import { sha256 } from '../core/sync.js';
import { needsInsecureTransportWarning, validateBaseUrl } from '../connection-test.js';
import { atomicWrite, ensurePrivateDir, readTextIfExists } from '../fs-utils.js';
import { checkPath, codexRoot, managed, type Account } from './accounts.js';
import { configLock, identifier, readDocument } from './config.js';
import { Document, type Value } from './toml.js';

export async function sharedDirectory() {
  const dir = join(codexRoot(), 'shared');
  await ensurePrivateDir(dir);
  await checkPath(dir, true);
  return dir;
}

const instructions = 'AGENTS.md';
const preferences = ['model', 'model_reasoning_effort', 'model_verbosity', 'personality', 'web_search', 'service_tier'];
const serverPrefix = 'mcp_servers.';
const serverFields = ['command', 'args', 'url', 'enabled', 'enabled_tools', 'disabled_tools', 'startup_timeout_sec', 'tool_timeout_sec'];
type Server = Record<string, Value>;
type Setting = Value | Server | undefined;
interface Selection { prefs?: string; mcp?: string }
interface Marker {
  prefs: string[];
  mcp: string[];
  // Only hashes of upstream content. A differing local value (including deletion) wins.
  base: Record<string, string>;
  pending?: Record<string, string>;
}

function selection(input: string | undefined, previous: string[], servers = false) {
  const keys = input === undefined ? previous : input === '-' ? [] : input.split(',');
  if (!Array.isArray(keys) || keys.some(key => typeof key !== 'string' ||
      (servers ? !identifier(key) : !preferences.includes(key) && !/^features\.[A-Za-z0-9_-]+$/.test(key)))) {
    throw new Error('Unsupported shared setting.');
  }
  return [...new Set(keys)];
}

// A server is a single merge unit. Never combine a changed endpoint with local
// authorization headers or copy credential containers from the shared file.
function server(doc: Document, path: string): Server | undefined {
  if (!doc.has(path)) return;
  const table = doc.tables.get(path);
  if (!table || [...doc.tables.keys()].some(k => k.startsWith(path + '.'))) throw new Error('Expected a standalone MCP table.');
  const result: Server = {};
  for (const key of serverFields) {
    const value = doc.value(path + '.' + key);
    if (value !== undefined) result[key] = value;
  }
  if (Object.keys(result).length !== table.body.length ||
      (typeof result.url === 'string') === (typeof result.command === 'string')) {
    throw new Error('Share only credential-free MCP definitions with a command or URL.');
  }
  if (typeof result.url === 'string' && (validateBaseUrl(result.url) || needsInsecureTransportWarning(result.url) || /[?#]/.test(result.url))) {
    throw new Error('Shared MCP URLs must use HTTPS or loopback and omit credentials, query and fragment.');
  }
  return result;
}

function setting(doc: Document, key: string): Setting {
  // A malformed container must not look like an upstream deletion.
  const group = key.split('.')[0]!;
  const container = doc.fields.get(group);
  if (doc.arrayTables.has(group) || doc.arrayTables.has(key) ||
      (group !== key && container && container.value.type !== 'TOMLInlineTable')) {
    throw new Error('Invalid shared preference type.');
  }
  if (key.startsWith(serverPrefix)) return server(doc, key);
  const value = doc.value(key);
  if (value === undefined ? doc.has(key) : typeof value !== (key.startsWith('features.') ? 'boolean' : 'string')) {
    throw new Error('Invalid shared preference type.');
  }
  return value;
}

function update(doc: Document, key: string, value: Setting): Document {
  if (!key.startsWith(serverPrefix)) return doc.set(key, value as Value | undefined);
  // Only write standalone tables that server() can read back and clean.
  if (doc.fields.has('mcp_servers')) throw new Error('Expected a standalone MCP table.');
  for (const field of serverFields) doc = doc.set(key + '.' + field, (value as Server | undefined)?.[field]);
  if (value === undefined) {
    const table = doc.tables.get(key);
    if (table && !table.body.length) {
      const start = table.range[0];
      const end = doc.text.indexOf(']', table.key.range[1]);
      return new Document(doc.text.slice(0, start) + doc.text.slice(end + 1));
    }
  }
  return doc;
}

function hash(value: Setting) {
  return value === undefined ? undefined : sha256(JSON.stringify(value));
}

export async function syncAccount(target: Account, opts: Selection = {}, clean = false) {
  const home = managed(target);
  return configLock(home, async () => {
    const shared = await sharedDirectory();
    const marker = join(home, '.cc-switch-sync.json');
    await checkPath(marker, false, true);
    const old = await readRegistry(marker, () => ({ prefs: [], mcp: [], base: {} }),
      'Check the sync marker.') as Marker;
    if (!old?.base || typeof old.base !== 'object') throw new Error('Invalid sync marker.');
    const prefs = selection(opts.prefs, old.prefs);
    const mcp = selection(opts.mcp, old.mcp, true);
    const keys = [...prefs, ...mcp.map(name => serverPrefix + name)];
    const base: Marker['base'] = {};
    const pending: Record<string, string> = {};
    const kept: string[] = [];
    const config = join(home, 'config.toml');
    const source = !clean && keys.length ? await readDocument(join(shared, 'config.toml')) : new Document('');
    const original = keys.length ? await readDocument(config) : new Document('');
    let result = original;

    function merge(key: string, local: Setting, incoming: Setting) {
      const next = hash(incoming);
      const current = hash(local);
      const interrupted = old.pending?.[key];
      // Carry completed writes into the next checkpoint even if another file fails again.
      if (interrupted === (current ?? 'absent')) {
        if (current === undefined) delete old.base[key];
        else old.base[key] = current;
      }
      const previous = old.base[key];
      if (current === previous) {
        if (next !== undefined) base[key] = next;
        if (current === next) return false;
        pending[key] = next ?? 'absent';
        return true;
      }
      // Never claim a pre-existing identical file, even after repeated syncs.
      base[key] = previous ?? 'local';
      if (current === next) return false;
      kept.push(key);
      return false;
    }

    for (const key of keys) {
      const incoming = setting(source, key);
      let local: Setting;
      try {
        local = setting(original, key);
      } catch {
        // Keep tracking the override if the user deletes this unsupported value later.
        base[key] = old.base[key] ?? 'local';
        kept.push(key);
        continue;
      }
      if (merge(key, local, incoming)) result = update(result, key, incoming);
    }

    const path = join(home, instructions);
    const from = join(shared, instructions);
    await checkPath(path, false, true);
    await checkPath(from, false, true);
    const local = await readTextIfExists(path);
    const incoming = clean ? undefined : await readTextIfExists(from);
    const change = merge(instructions, local, incoming);

    // Record only intended hashes before writes so a retry can distinguish
    // completed writes from local overrides if interrupted between files.
    if (Object.keys(pending).length) await writeRegistry(marker, { prefs, mcp, base: old.base, pending });
    if (result !== original) await atomicWrite(config, result.text);
    if (change) {
      if (incoming === undefined) await rm(path, { force: true });
      else await atomicWrite(path, incoming);
    }
    if (clean) await rm(marker, { force: true });
    else if (old.pending || JSON.stringify(old) !== JSON.stringify({ prefs, mcp, base })) {
      await writeRegistry(marker, { prefs, mcp, base });
    }
    return kept;
  });
}

export async function syncWithWarnings(target: Account, opts?: Selection, clean = false) {
  const kept = await syncAccount(target, opts, clean);
  if (kept.length) console.error(`Kept local overrides: ${kept.join(', ')}`);
}
