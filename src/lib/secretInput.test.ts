// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const promptMock = vi.fn();
vi.mock('./prompt.js', () => ({ prompt: (...args: unknown[]) => promptMock(...args) }));

const { readSecretOption } = await import('./secretInput.js');
const { CliExit } = await import('./exit.js');

const names = { flag: 'password', label: 'Root password' };
let dir = '';

beforeEach(() => {
  promptMock.mockReset();
  dir = mkdtempSync(path.join(tmpdir(), 'gpcn-secret-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const warned = () =>
  vi
    .mocked(console.warn)
    .mock.calls.map((c) => String(c[0]))
    .join('\n');

describe('a secret taken from where the caller put it', () => {
  it('prompts without echo when the flag is given bare', async () => {
    // Commander gives an optional-value flag `true` when it is present with
    // no value. That is the "ask me" signal.
    promptMock.mockResolvedValue('hunter2');
    await expect(readSecretOption(true, undefined, names)).resolves.toBe('hunter2');
    // The third argument is what matters: a prompted secret is NOT trimmed,
    // so it agrees with the same value given by flag or read from a file.
    expect(promptMock).toHaveBeenCalledWith('Root password: ', true, false);
    expect(warned()).toBe('');
  });

  it('reads the first line of a file', async () => {
    const file = path.join(dir, 'pw');
    writeFileSync(file, 'hunter2\nsecond line is not the secret\n');
    await expect(readSecretOption(undefined, file, names)).resolves.toBe('hunter2');
    expect(promptMock).not.toHaveBeenCalled();
    expect(warned()).toBe('');
  });

  it('still accepts an inline value, and says where it has ended up', async () => {
    // `--password <value>` sits in the argument list where ps, the shell
    // history and every CI log can read it, and the warning says so.
    await expect(readSecretOption('hunter2', undefined, names)).resolves.toBe('hunter2');
    expect(warned()).toMatch(/process listings and shell history/);
    expect(warned()).toMatch(/--password-file/);
  });

  it('never puts the value itself in the warning', async () => {
    await readSecretOption('hunter2', undefined, names);
    expect(warned()).not.toContain('hunter2');
  });

  it('returns nothing when nothing was given', async () => {
    await expect(readSecretOption(undefined, undefined, names)).resolves.toBeUndefined();
    expect(promptMock).not.toHaveBeenCalled();
  });

  it('refuses both sources at once', async () => {
    const file = path.join(dir, 'pw');
    writeFileSync(file, 'x\n');
    await expect(readSecretOption('y', file, names)).rejects.toThrow(CliExit);
  });

  it('refuses an empty file and an empty prompt', async () => {
    const file = path.join(dir, 'empty');
    writeFileSync(file, '\n');
    await expect(readSecretOption(undefined, file, names)).rejects.toThrow(CliExit);
    promptMock.mockResolvedValue('');
    await expect(readSecretOption(true, undefined, names)).rejects.toThrow(CliExit);
  });

  it('names a file it cannot read instead of dying on the stack trace', async () => {
    await expect(readSecretOption(undefined, path.join(dir, 'missing'), names)).rejects.toThrow(CliExit);
    const errors = vi
      .mocked(console.error)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(errors).toMatch(/Could not read --password-file/);
  });
});
