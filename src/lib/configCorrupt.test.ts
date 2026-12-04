// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Separate from config.test.ts because it mocks the `os` module for the whole file.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const home = mkdtempSync(path.join(tmpdir(), 'gpcn-home-'));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => home }, homedir: () => home };
});

const { loadConfig, setProfileValue } = await import('./config.js');
const { CliExit } = await import('./exit.js');

const dir = path.join(home, '.config', 'gpcn');
const file = path.join(dir, 'config.yaml');

beforeEach(() => {
  mkdirSync(dir, { recursive: true });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  if (existsSync(file)) rmSync(file);
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('corrupt config handling', () => {
  it('refuses to load an unparseable config instead of returning a default', () => {
    // Returning a fresh default here would let the next save overwrite the
    // file — silently destroying every stored profile and key.
    writeFileSync(file, 'activeProfile: [unclosed');
    expect(() => loadConfig()).toThrow(CliExit);
  });

  it('does not let a write clobber a corrupt file', () => {
    writeFileSync(file, 'activeProfile: [unclosed');
    expect(() => {
      setProfileValue('tenantId', 'x');
    }).toThrow(CliExit);
    // The corrupt bytes must still be there for the user to repair.
    expect(readFileSync(file, 'utf8')).toContain('unclosed');
  });

  it('treats an empty file as a default config, since there is nothing to lose', () => {
    writeFileSync(file, '');
    const cfg = loadConfig();
    expect(cfg.activeProfile).toBe('default');
  });
});
