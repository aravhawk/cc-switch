import { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { hasExplicitApiKeySource, resolveApiKey } from '../src/api-key.js';

describe('resolveApiKey', () => {
  it('prefers explicit sources and trims', async () => {
    expect(await resolveApiKey({ apiKey: '  abc  ' }, {})).toBe('abc');
    expect(await resolveApiKey({ apiKeyEnv: 'MY_KEY' }, { MY_KEY: ' from-env ' })).toBe('from-env');
  });

  it('falls back to CC_SWITCH_API_KEY', async () => {
    expect(await resolveApiKey({}, { CC_SWITCH_API_KEY: 'fallback' })).toBe('fallback');
    expect(await resolveApiKey({}, {})).toBeUndefined();
  });

  it('uses the fallback only when no option names a source, and ignores a blank one', async () => {
    const env = { CC_SWITCH_API_KEY: ' fallback ', MY_KEY: 'named' };
    expect(await resolveApiKey({}, env)).toBe('fallback');
    expect(await resolveApiKey({ apiKey: 'flag' }, env)).toBe('flag');
    expect(await resolveApiKey({ apiKeyEnv: 'MY_KEY' }, env)).toBe('named');
    expect(await resolveApiKey({}, { CC_SWITCH_API_KEY: '   ' })).toBeUndefined();
  });

  it('rejects ambiguous or empty sources', async () => {
    await expect(resolveApiKey({ apiKey: 'a', apiKeyEnv: 'X' }, { X: 'b' })).rejects.toThrow(/only one/);
    await expect(resolveApiKey({ apiKeyEnv: 'MISSING' }, {})).rejects.toThrow(/MISSING/);
    await expect(resolveApiKey({ apiKey: '   ' }, {})).rejects.toThrow(/empty/);
  });

  it('names every conflicting option, and does not fall back when a named variable is blank', async () => {
    await expect(resolveApiKey({ apiKey: 'a', apiKeyEnv: 'X', apiKeyStdin: true }, { X: 'b' }))
      .rejects.toThrow('got --api-key, --api-key-env, --api-key-stdin');
    await expect(resolveApiKey({ apiKeyEnv: 'BLANK' }, { BLANK: '  ', CC_SWITCH_API_KEY: 'fallback' }))
      .rejects.toThrow(/BLANK is not set or is empty/);
  });
});

describe('--api-key-stdin', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'stdin')!;

  afterEach(() => {
    Object.defineProperty(process, 'stdin', original);
  });

  function pipeStdin(chunks: Array<string | Buffer>, isTTY = false): void {
    const stream = Object.assign(Readable.from(chunks, { objectMode: false }), { isTTY });
    Object.defineProperty(process, 'stdin', { configurable: true, get: () => stream });
  }

  it('reads the whole piped key and trims the trailing newline', async () => {
    pipeStdin(['sk-pi', Buffer.from('ped-123\n')]);
    expect(await resolveApiKey({ apiKeyStdin: true }, { CC_SWITCH_API_KEY: 'fallback' })).toBe('sk-piped-123');
  });

  it('fails when nothing was piped in', async () => {
    pipeStdin(['\n']);
    await expect(resolveApiKey({ apiKeyStdin: true }, { CC_SWITCH_API_KEY: 'fallback' }))
      .rejects.toThrow('No API key was received on standard input');
  });

  it('refuses to wait on a terminal', async () => {
    pipeStdin([], true);
    await expect(resolveApiKey({ apiKeyStdin: true }, {})).rejects.toThrow(/expects the key to be piped in/);
  });
});

describe('hasExplicitApiKeySource', () => {
  it('is true only when a key option was given', () => {
    expect(hasExplicitApiKeySource({})).toBe(false);
    expect(hasExplicitApiKeySource({ apiKey: '' })).toBe(false);
    expect(hasExplicitApiKeySource({ apiKey: 'k' })).toBe(true);
    expect(hasExplicitApiKeySource({ apiKeyEnv: 'NAME' })).toBe(true);
    expect(hasExplicitApiKeySource({ apiKeyStdin: true })).toBe(true);
  });
});
