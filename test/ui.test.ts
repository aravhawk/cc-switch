import { describe, expect, it, vi } from 'vitest';
import { PROVIDERS, findProvider } from '../src/providers/index.js';
import type { ProfileDetails } from '../src/profiles.js';
import type { ProfileInfo, SettingsSummary } from '../src/types.js';
import {
  describeTarget,
  formatCurrentLine,
  formatDetailLines,
  formatDetailsBlock,
  formatProfileTable,
  formatProviderSummary,
  padEnd,
  primaryModel,
  printIsolatedList,
  printProfileList,
  providerKeyRequirement,
} from '../src/ui.js';

// Colors depend on the terminal the tests run in; compare the text only.
// eslint-disable-next-line no-control-regex
const plain = (text: string) => text.replace(/\u001b\[[0-9;]*m/g, '');

const summary = (overrides: Partial<SettingsSummary> = {}): SettingsSummary => ({ models: {}, ...overrides });

const details = (overrides: Partial<ProfileDetails> = {}): ProfileDetails => ({
  name: 'work',
  isActive: false,
  type: 'settings',
  summary: summary(),
  managedPaths: [],
  settingsPath: '/store/profiles/work/settings.json',
  ...overrides,
});

describe('padEnd', () => {
  it('pads short values and never truncates long ones', () => {
    expect(padEnd('ab', 4)).toBe('ab  ');
    expect(padEnd('abcd', 4)).toBe('abcd');
    expect(padEnd('abcdef', 4)).toBe('abcdef');
  });
});

describe('describeTarget', () => {
  it('prefers the provider label, then the host of the base URL, then Anthropic', () => {
    expect(describeTarget(summary({ providerLabel: 'Z.ai', baseUrl: 'https://api.z.ai/api/anthropic' }))).toBe('Z.ai');
    expect(describeTarget(summary({ baseUrl: 'https://llm.example.com:8443/proxy' }))).toBe('llm.example.com:8443');
    expect(describeTarget(summary())).toBe('Anthropic');
  });

  it('shows a base URL it cannot parse as it is', () => {
    expect(describeTarget(summary({ baseUrl: 'not a url' }))).toBe('not a url');
  });

  it('says so when the settings could not be read', () => {
    expect(describeTarget(summary({ unreadable: true, providerLabel: 'Z.ai' }))).toBe('settings.json unreadable');
  });
});

describe('primaryModel', () => {
  it('picks the main model, then sonnet, opus and haiku', () => {
    expect(primaryModel(summary({ models: { main: 'm', sonnet: 's', opus: 'o', haiku: 'h' } }))).toBe('m');
    expect(primaryModel(summary({ models: { sonnet: 's', opus: 'o', haiku: 'h' } }))).toBe('s');
    expect(primaryModel(summary({ models: { opus: 'o', haiku: 'h' } }))).toBe('o');
    expect(primaryModel(summary({ models: { haiku: 'h' } }))).toBe('h');
    expect(primaryModel(summary({ models: { subagent: 'x', fable: 'f' } }))).toBeUndefined();
  });
});

describe('formatCurrentLine', () => {
  it('marks an active profile that has no stored copy', () => {
    expect(formatCurrentLine('work', true)).toBe('Current profile: "work"');
    expect(formatCurrentLine('default', false)).toBe('Current profile: "default" (missing)');
  });
});

describe('formatProfileTable', () => {
  const profiles: ProfileInfo[] = [
    { name: 'work', isActive: true, type: 'full', summary: summary({ providerLabel: 'Z.ai', models: { main: 'glm-5' } }) },
    { name: 'x', isActive: false, type: 'settings', summary: summary({ baseUrl: 'https://llm.example.com/v2' }) },
    { name: 'a-much-longer-name', isActive: false, type: 'settings', summary: summary({ unreadable: true }) },
  ];

  it('aligns the columns and marks only the active profile', () => {
    const lines = formatProfileTable(profiles).map(plain);
    const name = (value: string) => value.padEnd('a-much-longer-name'.length);
    const target = (value: string) => value.padEnd('settings.json unreadable'.length);
    expect(lines).toEqual([
      `* ${name('work')}  full      ${target('Z.ai')}  glm-5`,
      `  ${name('x')}  settings  llm.example.com`,
      `  ${name('a-much-longer-name')}  settings  settings.json unreadable`,
    ]);
  });

  it('has no trailing whitespace', () => {
    for (const line of formatProfileTable(profiles).map(plain)) expect(line).toBe(line.trimEnd());
  });
});

describe('formatDetailLines', () => {
  const rowsOf = (value: ProfileDetails) => Object.fromEntries(formatDetailLines(value));

  it('describes a plain Anthropic profile without endpoint or key rows', () => {
    expect(formatDetailLines(details())).toEqual([
      ['Profile', 'work'],
      ['Type', 'settings only'],
      ['Provider', 'Anthropic'],
      ['Settings', '/store/profiles/work/settings.json'],
    ]);
  });

  it('lists the endpoint, the configured tiers in a fixed order and the masked key', () => {
    const rows = formatDetailLines(details({
      isActive: true,
      type: 'full',
      managedPaths: ['CLAUDE.md', 'agents'],
      summary: summary({
        providerLabel: 'Z.ai',
        baseUrl: 'https://api.z.ai/api/anthropic',
        models: { haiku: 'h', main: 'm', subagent: 'sub', opus: 'o' },
        credential: 'ANTHROPIC_AUTH_TOKEN',
        maskedKey: 'sk-...9876',
      }),
    }));
    expect(rows).toEqual([
      ['Profile', 'work (active)'],
      ['Type', 'full (CLAUDE.md, agents)'],
      ['Provider', 'Z.ai'],
      ['Base URL', 'https://api.z.ai/api/anthropic'],
      ['Main model', 'm'],
      ['Opus', 'o'],
      ['Haiku', 'h'],
      ['Subagents', 'sub'],
      ['API key', 'sk-...9876 (ANTHROPIC_AUTH_TOKEN)'],
      ['Settings', '/store/profiles/work/settings.json'],
    ]);
  });

  it('says when a custom endpoint has no key, and when a full profile manages nothing', () => {
    const rows = rowsOf(details({ type: 'full', summary: summary({ baseUrl: 'http://localhost:11434' }) }));
    expect(rows['API key']).toBe('not set');
    expect(rows.Type).toBe('full (no managed paths)');
  });

  it('formats the same rows as an aligned block', () => {
    const block = plain(formatDetailsBlock(details({ summary: summary({ baseUrl: 'http://localhost:11434' }) })));
    expect(block.split('\n')).toEqual([
      'Profile   work',
      'Type      settings only',
      'Provider  localhost:11434',
      'Base URL  http://localhost:11434',
      'API key   not set',
      'Settings  /store/profiles/work/settings.json',
    ]);
  });
});

describe('provider descriptions', () => {
  it('states what credential each kind of provider needs', () => {
    expect(providerKeyRequirement(findProvider('anthropic')!)).toBe('platform credentials');
    expect(providerKeyRequirement(findProvider('bedrock')!)).toBe('platform credentials');
    expect(providerKeyRequirement(findProvider('ollama')!)).toBe('no key');
    expect(providerKeyRequirement(findProvider('zai')!)).toBe('API key');
    expect(providerKeyRequirement(findProvider('custom')!)).toBe('API key');
  });

  it('summarizes every provider with its auth, its endpoints and its docs', () => {
    for (const provider of PROVIDERS) {
      const lines = formatProviderSummary(provider).split('\n');
      expect(lines[0]).toBe(provider.description);
      expect(lines).toContain(`Auth:  ${providerKeyRequirement(provider)}`);
      expect(lines.at(-1)).toBe(`Docs:  ${provider.docsUrl}`);
      expect(lines.filter(line => line.startsWith('URL:'))).toHaveLength(provider.endpoints.length);
    }
  });

  it('names the endpoint variants only when there is a choice', () => {
    const single = PROVIDERS.find(p => p.endpoints.length === 1)!;
    const multi = PROVIDERS.find(p => p.endpoints.length > 1)!;
    expect(formatProviderSummary(single)).toContain(`URL:   ${single.endpoints[0]!.baseUrl}\n`);
    for (const endpoint of multi.endpoints) {
      expect(formatProviderSummary(multi)).toContain(`URL:   ${endpoint.baseUrl}  (${endpoint.id})`);
    }
  });
});

describe('empty lists', () => {
  it('explain themselves instead of printing an empty table', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    printProfileList([]);
    printIsolatedList([]);
    expect(log.mock.calls.map(call => call[0])).toEqual([
      'No profiles found',
      'No isolated directories. Start one with: cc-switch --run <profile>',
    ]);
  });
});
