import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { atomicWrite, ensurePrivateDir, isNotFound, readTextIfExists } from '../src/fs-utils.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-switch-fs-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const mode = async (path: string) => (await stat(path)).mode & 0o777;
const posixOnly = it.skipIf(process.platform === 'win32');

describe('atomicWrite', () => {
  it('creates missing parent directories and writes the content', async () => {
    const path = join(root, 'a', 'b', 'file.json');
    await atomicWrite(path, '{"x":1}\n');
    expect(await readFile(path, 'utf-8')).toBe('{"x":1}\n');
  });

  it('replaces existing content and leaves no temp file behind', async () => {
    const path = join(root, 'file.json');
    await atomicWrite(path, 'first, and longer');
    await atomicWrite(path, 'second');
    expect(await readFile(path, 'utf-8')).toBe('second');
    expect(await readdir(root)).toEqual(['file.json']);
  });

  posixOnly('writes files 0600 and new directories 0700 by default', async () => {
    const path = join(root, 'private', 'file.json');
    await atomicWrite(path, 'secret');
    expect(await mode(path)).toBe(0o600);
    expect(await mode(join(root, 'private'))).toBe(0o700);
  });

  posixOnly('tightens a file that was world-readable before', async () => {
    const path = join(root, 'file.json');
    await writeFile(path, 'old');
    await chmod(path, 0o644);
    await atomicWrite(path, 'new');
    expect(await mode(path)).toBe(0o600);
  });

  posixOnly('honors an explicit mode', async () => {
    const path = join(root, 'file.txt');
    await atomicWrite(path, 'x', 0o640);
    expect(await mode(path)).toBe(0o640);
  });

  posixOnly('writes through a symlink, keeping the link and updating its target', async () => {
    const real = join(root, 'dotfiles', 'settings.json');
    const link = join(root, 'settings.json');
    await mkdir(join(root, 'dotfiles'));
    await writeFile(real, 'old');
    await symlink(real, link);

    await atomicWrite(link, 'new');

    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await readFile(real, 'utf-8')).toBe('new');
    // The temp file lives next to the real file, so the rename stays on one filesystem.
    expect(await readdir(join(root, 'dotfiles'))).toEqual(['settings.json']);
    expect(await readdir(root)).toEqual(['dotfiles', 'settings.json']);
  });

  it('removes its temp file and reports the error when the target cannot be replaced', async () => {
    const path = join(root, 'taken');
    await mkdir(path);
    await writeFile(join(path, 'keep.txt'), 'keep');

    await expect(atomicWrite(path, 'data')).rejects.toThrow();

    expect(await readdir(root)).toEqual(['taken']);
    expect(await readFile(join(path, 'keep.txt'), 'utf-8')).toBe('keep');
  });
});

describe('readTextIfExists', () => {
  it('returns the text of a file and undefined for a missing one', async () => {
    const path = join(root, 'file.txt');
    expect(await readTextIfExists(path)).toBeUndefined();
    await writeFile(path, 'hello');
    expect(await readTextIfExists(path)).toBe('hello');
  });

  it('does not hide errors other than "not found"', async () => {
    // Reading a directory fails with EISDIR (or a platform-specific code), never silently.
    await expect(readTextIfExists(root)).rejects.toThrow();
  });
});

describe('isNotFound', () => {
  it('recognizes only ENOENT', () => {
    expect(isNotFound(Object.assign(new Error('x'), { code: 'ENOENT' }))).toBe(true);
    expect(isNotFound(Object.assign(new Error('x'), { code: 'EACCES' }))).toBe(false);
    expect(isNotFound(new Error('x'))).toBe(false);
    expect(isNotFound(undefined)).toBe(false);
    expect(isNotFound(null)).toBe(false);
  });
});

describe('ensurePrivateDir', () => {
  it('creates nested directories and accepts one that already exists', async () => {
    const dir = join(root, 'x', 'y');
    await ensurePrivateDir(dir);
    await ensurePrivateDir(dir);
    expect((await stat(dir)).isDirectory()).toBe(true);
  });

  posixOnly('creates them 0700', async () => {
    const dir = join(root, 'x', 'y');
    await ensurePrivateDir(dir);
    expect(await mode(dir)).toBe(0o700);
    expect(await mode(join(root, 'x'))).toBe(0o700);
  });
});
