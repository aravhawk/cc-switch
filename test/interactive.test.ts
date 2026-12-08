import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSandbox, type Sandbox } from './helpers.js';

interface PromptOptions {
  message: string;
  validate?: (value: string | undefined) => string | Error | undefined;
}

/** Scripted stand-in for the terminal prompts: each prompt takes the next answer. */
const prompts = vi.hoisted(() => ({
  answers: [] as unknown[],
  asked: [] as string[],
  outros: [] as string[],
}));

vi.mock('@clack/prompts', () => {
  const ask = (kind: string) => async (options: PromptOptions) => {
    prompts.asked.push(`${kind}: ${options.message}`);
    if (prompts.answers.length === 0) throw new Error(`Unexpected ${kind} prompt: ${options.message}`);
    const value = prompts.answers.shift();
    const problem = typeof value === 'string' ? options.validate?.(value) : undefined;
    if (problem) throw new Error(`Answer rejected by "${options.message}": ${String(problem)}`);
    return value;
  };
  const nothing = () => undefined;
  return {
    intro: nothing,
    outro: (message: string) => void prompts.outros.push(message),
    note: nothing,
    cancel: nothing,
    isCancel: () => false,
    log: { info: nothing, warn: nothing, message: nothing, error: nothing, success: nothing, step: nothing },
    spinner: () => ({ start: nothing, stop: nothing, error: nothing, message: nothing }),
    select: ask('select'),
    text: ask('text'),
    confirm: ask('confirm'),
    password: ask('password'),
    multiselect: ask('multiselect'),
    autocomplete: ask('autocomplete'),
  };
});

const { interactiveMode } = await import('../src/interactive.js');
const { listProfiles } = await import('../src/profiles.js');
const { readState } = await import('../src/state.js');

let sandbox: Sandbox;
let restoreTty: () => void;

function setTty(value: boolean): () => void {
  const streams = [process.stdin, process.stdout] as const;
  const previous = streams.map(stream => Object.getOwnPropertyDescriptor(stream, 'isTTY'));
  for (const stream of streams) Object.defineProperty(stream, 'isTTY', { value, configurable: true });
  return () => {
    streams.forEach((stream, index) => {
      const descriptor = previous[index];
      if (descriptor) Object.defineProperty(stream, 'isTTY', descriptor);
      else delete (stream as { isTTY?: boolean }).isTTY;
    });
  };
}

beforeEach(async () => {
  sandbox = await createSandbox({ env: { KEEP: '1' } });
  prompts.answers = [];
  prompts.asked = [];
  prompts.outros = [];
  restoreTty = setTty(true);
  process.exitCode = undefined;
});

afterEach(async () => {
  restoreTty();
  process.exitCode = undefined;
  await sandbox.cleanup();
});

describe('interactive mode', () => {
  it('needs a terminal', async () => {
    restoreTty();
    restoreTty = setTty(false);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args.join(' ')));

    await interactiveMode();

    expect(errors).toEqual(['Interactive mode needs a terminal. Run "cc-switch --help" for the non-interactive commands.']);
    expect(process.exitCode).toBe(1);
    expect(prompts.asked).toEqual([]);
  });

  it('creates the first profile from the current settings', async () => {
    prompts.answers = ['create', 'work', 'copy', 'settings', true];

    await interactiveMode();

    expect(prompts.outros).toEqual(['All set. Start Claude Code to use the new profile.']);
    expect(prompts.answers).toEqual([]);
    expect(process.exitCode).toBeUndefined();
    expect((await readState()).activeProfile).toBe('work');
    expect((await listProfiles()).map(p => p.name)).toEqual(['work', 'default']);
    expect(await sandbox.readSettings()).toEqual({ env: { KEEP: '1' } });
  });

  it('changes nothing, and does not claim otherwise, when the review is declined', async () => {
    prompts.answers = ['create', 'work', 'copy', 'settings', false];

    await interactiveMode();

    expect(prompts.outros).toEqual(['Nothing was changed']);
    expect(process.exitCode).toBeUndefined();
    expect((await readState()).activeProfile).toBe('default');
    expect(await listProfiles()).toEqual([]);
  });

  it('creates a profile from a provider template, asking only what that provider needs', async () => {
    // menu, name, source, provider, model (Ollama has no default), type, review, "test the endpoint?"
    prompts.answers = ['create', 'local', 'template', 'ollama', ' qwen3.5 ', 'settings', true, false];

    await interactiveMode();

    expect(prompts.outros).toEqual(['All set. Start Claude Code to use the new profile.']);
    expect(prompts.answers).toEqual([]);
    expect(prompts.asked.some(question => question.startsWith('password:'))).toBe(false);
    const { env } = await sandbox.readSettings();
    expect(env).toMatchObject({
      KEEP: '1',
      ANTHROPIC_BASE_URL: 'http://localhost:11434',
      ANTHROPIC_AUTH_TOKEN: 'ollama',
      ANTHROPIC_MODEL: 'qwen3.5',
    });
    expect((await readState()).activeProfile).toBe('local');
  });

  it('reports a failure as an error with exit code 1', async () => {
    // "help" is reserved; the real prompt would refuse it, so the scripted answer is rejected the same way.
    prompts.answers = ['create', 'help'];

    await interactiveMode();

    expect(prompts.outros).toHaveLength(1);
    expect(prompts.outros[0]).toMatch(/Error: .*reserved/);
    expect(process.exitCode).toBe(1);
    expect(await listProfiles()).toEqual([]);
  });
});
