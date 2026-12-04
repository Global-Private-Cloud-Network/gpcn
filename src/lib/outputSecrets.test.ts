// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { writeSecretFile, assertSecretDestination } from './output.js';
import { CliExit } from './exit.js';

let dir = '';

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gpcn-secretfile-'));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const errors = () =>
  vi
    .mocked(console.error)
    .mock.calls.map((c) => String(c[0]))
    .join('\n');

describe('writing a secret to disk', () => {
  it('creates the file and nothing else', () => {
    const out = path.join(dir, 'key.pem');
    writeSecretFile(out, 'SECRET\n');
    expect(readFileSync(out, 'utf8')).toBe('SECRET\n');
  });

  it('refuses to overwrite a file that is already there', () => {
    // A plain write replaces whatever is at the path. That is the wrong
    // default for a credential: the caller asked for a new file, and an
    // existing one is either theirs, which they would not want lost, or
    // someone else's, which they would not want their secret written into.
    const out = path.join(dir, 'key.pem');
    writeFileSync(out, 'ORIGINAL\n');
    expect(() => writeSecretFile(out, 'SECRET\n')).toThrow(CliExit);
    expect(readFileSync(out, 'utf8')).toBe('ORIGINAL\n');
    expect(errors()).toMatch(/already exists/);
  });

  it('does not follow a symlink planted at the path', () => {
    // What this guards: a link at the destination, pointing anywhere, and a
    // plain write that follows it. Exclusive create sees an existing
    // path and refuses; the link's target is untouched.
    const target = path.join(dir, 'elsewhere');
    writeFileSync(target, 'UNTOUCHED\n');
    const link = path.join(dir, 'key.pem');
    try {
      symlinkSync(target, link);
    } catch {
      // Creating a symlink needs a privilege some Windows accounts lack; the
      // refusal is the same either way, and the existing-file case covers it.
      return;
    }
    expect(() => writeSecretFile(link, 'SECRET\n')).toThrow(CliExit);
    expect(readFileSync(target, 'utf8')).toBe('UNTOUCHED\n');
  });

  it('names what it wrote', () => {
    writeSecretFile(path.join(dir, 'a.txt'), 'x\n', false, 'Key');
    const logged = vi
      .mocked(console.log)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(logged).toMatch(/Key written to/);
  });
});

describe('checking a destination before the secret exists', () => {
  it('accepts a fresh path in an existing directory', () => {
    expect(() => assertSecretDestination(path.join(dir, 'new.pem'))).not.toThrow();
  });

  it('refuses a path that is taken, so the key is never minted for it', () => {
    // The API returns a key once. Finding the path taken after that would
    // leave a live key that went nowhere.
    const taken = path.join(dir, 'taken.pem');
    writeFileSync(taken, '');
    expect(() => assertSecretDestination(taken)).toThrow(CliExit);
    expect(errors()).toMatch(/already exists/);
  });

  it('refuses a path whose directory does not exist', () => {
    const missing = path.join(dir, 'no-such-dir', 'key.pem');
    expect(existsSync(path.dirname(missing))).toBe(false);
    expect(() => assertSecretDestination(missing)).toThrow(CliExit);
    expect(errors()).toMatch(/does not exist/);
  });
});
