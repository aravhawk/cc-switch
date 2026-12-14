import { atomicWrite, readTextIfExists } from '../fs-utils.js';
import { withFileLock } from '../lock.js';

// Adapters own the schema and validate it before using any stored paths.
export async function readRegistry(path: string, initial: () => unknown, recovery: string): Promise<unknown> {
  const raw = await readTextIfExists(path);
  if (raw === undefined) return initial();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`State file is corrupt: ${path}. ${recovery}`);
  }
}

export function writeRegistry(path: string, state: object): Promise<void> {
  return atomicWrite(path, `${JSON.stringify(state, null, 2)}\n`);
}

export function withRegistryLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  return withFileLock(path, {
    timeoutMs: 60_000,
    staleMs: 10 * 60_000,
    busyMessage: `Another cc-switch process is changing profiles. If none is running, delete ${path}.`,
  }, fn);
}
