// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Separate from the other command tests because it mocks the `os` module for
// the whole file, so the real config module reads and writes a temporary home.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';

/**
 * The profile commands act on the profile in effect.
 *
 * The root `--profile` and GPCN_PROFILE choose the profile a command runs
 * under, so a command that writes to "the current profile" has to write to
 * that one and not to the stored default. Run through the real program, so the
 * root option's hook is the one that sets it.
 */

const home = mkdtempSync(path.join(tmpdir(), 'gpcn-home-'));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => home }, homedir: () => home };
});

const get = vi.fn();
const promptMock = vi.fn();

vi.mock('../lib/prompt.js', () => ({
  prompt: (...args: unknown[]) => promptMock(...args),
  resetPromptReader: () => undefined,
}));

vi.mock('../api/client.js', async () => {
  const actual = await vi.importActual<typeof import('../api/client.js')>('../api/client.js');
  return {
    ...actual,
    get: (...args: unknown[]) => get(...args),
  };
});

const { buildProgram } = await import('../program.js');

const dir = path.join(home, '.config', 'gpcn');
const file = path.join(dir, 'config.yaml');

interface StoredConfig {
  activeProfile: string;
  profiles: Record<string, { apiKey?: string; tenantId?: string; entityId?: string } | undefined>;
}

function writeConfig(config: StoredConfig): void {
  writeFileSync(file, yamlDump(config));
}

function readConfig(): StoredConfig {
  return yamlLoad(readFileSync(file, 'utf8')) as StoredConfig;
}

async function run(argv: string[]): Promise<void> {
  const program = buildProgram('0.0.0-test');
  program.exitOverride();
  await program.parseAsync(['node', 'gpcn', ...argv]);
}

const logged: string[] = [];
const warned: string[] = [];
const errored: string[] = [];

beforeEach(() => {
  mkdirSync(dir, { recursive: true });
  get.mockReset();
  promptMock.mockReset();
  logged.length = 0;
  warned.length = 0;
  errored.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logged.push(a.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errored.push(a.map(String).join(' '));
  });
  vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
    warned.push(a.map(String).join(' '));
  });
});

afterEach(() => {
  if (existsSync(file)) rmSync(file);
  vi.restoreAllMocks();
  // The root hook exports the option for the rest of the process.
  delete process.env.GPCN_PROFILE;
  process.exitCode = 0;
});

describe('tenant commands act on the profile in effect', () => {
  it('tenant use under --profile sets the tenant on that profile and not on the stored default', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, lab: {} } });

    await run(['--profile', 'lab', 'tenant', 'use', 'tenant-of-lab']);

    const saved = readConfig();
    expect(saved.profiles.lab?.tenantId).toBe('tenant-of-lab');
    expect(saved.profiles.default).not.toHaveProperty('tenantId');
    expect(saved.activeProfile).toBe('default');
    expect(logged).toContain('  Profile: lab');
  });

  it('tenant use says it created the profile when GPCN_PROFILE names one that does not exist', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {} } });
    process.env.GPCN_PROFILE = 'lba';

    await run(['tenant', 'use', 'tenant-of-lab']);

    expect(readConfig().profiles.lba?.tenantId).toBe('tenant-of-lab');
    expect(logged.join('\n')).toContain("Created profile 'lba'.");
  });

  it('tenant clear under --profile clears that profile and leaves the stored default alone', async () => {
    writeConfig({
      activeProfile: 'default',
      profiles: { default: { tenantId: 'tenant-of-default' }, lab: { tenantId: 'tenant-of-lab' } },
    });

    await run(['--profile', 'lab', 'tenant', 'clear']);

    const saved = readConfig();
    expect(saved.profiles.lab).not.toHaveProperty('tenantId');
    expect(saved.profiles.default?.tenantId).toBe('tenant-of-default');
    expect(logged).toContain('  Profile: lab');
  });

  it('tenant clear under a profile that does not exist says so, exits 1 and changes nothing', async () => {
    writeConfig({
      activeProfile: 'default',
      profiles: { default: { tenantId: 'tenant-of-default' }, lab: { tenantId: 'tenant-of-lab' } },
    });

    await expect(run(['--profile', 'labb', 'tenant', 'clear'])).rejects.toThrow();

    expect(process.exitCode).toBe(1);
    expect(errored.join('\n')).toContain("Profile 'labb' does not exist, so it has no tenant to clear.");
    const saved = readConfig();
    expect(saved.profiles.lab?.tenantId).toBe('tenant-of-lab');
    expect(saved.profiles.default?.tenantId).toBe('tenant-of-default');
    expect(saved.profiles).not.toHaveProperty('labb');
  });
});

describe('a profile that holds its tenant as entityId', () => {
  it('is read as that tenant', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: { apiKey: 'gpcn_k', entityId: 'stored-tenant' } } });
    get.mockResolvedValue({ success: true, data: {} });

    await run(['metrics', 'usage']);

    expect(get).toHaveBeenCalledWith('metrics/entity/stored-tenant/usage', {});
  });

  it('is written back with tenantId in its place on the next write', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, lab: { entityId: 'stored-tenant' } } });

    await run(['config', 'set', 'baseUrl', 'https://api.example.com/v1', '--profile', 'lab']);

    expect(readConfig().profiles.lab).toEqual({ tenantId: 'stored-tenant', baseUrl: 'https://api.example.com/v1' });
  });

  it('is written back without a tenant when its entityId is empty', async () => {
    // `entityId:` with no value, as a hand-edited file holds it.
    writeConfig({
      activeProfile: 'default',
      profiles: { default: {}, lab: { apiKey: 'gpcn_k', entityId: null as unknown as string } },
    });

    await run(['config', 'set', 'baseUrl', 'https://api.example.com/v1', '--profile', 'lab']);

    expect(readConfig().profiles.lab).toEqual({ apiKey: 'gpcn_k', baseUrl: 'https://api.example.com/v1' });
  });

  it('keeps its tenantId when it holds both keys, and is written back with tenantId alone', async () => {
    writeConfig({
      activeProfile: 'default',
      profiles: { default: { apiKey: 'gpcn_k', tenantId: 'new-tenant', entityId: 'old-tenant' } },
    });
    get.mockResolvedValue({ success: true, data: {} });

    await run(['metrics', 'usage']);
    await run(['config', 'set', 'baseUrl', 'https://api.example.com/v1']);

    expect(get).toHaveBeenCalledWith('metrics/entity/new-tenant/usage', {});
    expect(readConfig().profiles.default).toEqual({
      apiKey: 'gpcn_k',
      tenantId: 'new-tenant',
      baseUrl: 'https://api.example.com/v1',
    });
  });
});

describe('auth init under an exported GPCN_PROFILE', () => {
  it('prints no switch line when the shell already selects the profile it configured', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, lab: {} } });
    process.env.GPCN_PROFILE = 'lab';
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['auth', 'init']);

    expect(readConfig().profiles.lab?.apiKey).toBe('gpcn_brandnewkey');
    expect(warned.join('\n')).not.toContain('Commands still use profile');
  });

  it("names the shell's profile, not the stored default, when --profile names another", async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, lab: {}, other: {} } });
    process.env.GPCN_PROFILE = 'other';
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['auth', 'init', '--profile', 'lab']);

    expect(readConfig().profiles.lab?.apiKey).toBe('gpcn_brandnewkey');
    expect(warned.join('\n')).toContain(
      "Commands in this shell use profile 'other' (GPCN_PROFILE). Switch with: export GPCN_PROFILE=lab",
    );
  });
});

describe('the switch line quotes a profile name for the shell', () => {
  it('quotes a name with a space in the export it prints', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, 'my lab': {}, other: {} } });
    process.env.GPCN_PROFILE = 'other';
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['auth', 'init', '--profile', 'my lab']);

    expect(warned.join('\n')).toContain("Switch with: export GPCN_PROFILE='my lab'");
  });

  it('quotes a name with a space in the profile switch it prints', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, 'my lab': {} } });
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['auth', 'init', '--profile', 'my lab']);

    expect(warned.join('\n')).toContain("Switch with: gpcn config profile use 'my lab'");
  });
});

describe('auth init under --profile names the stored default', () => {
  it('says commands still use the stored default and how to switch to the profile it configured', async () => {
    writeConfig({ activeProfile: 'default', profiles: { default: {}, lab: {} } });
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['auth', 'init', '--profile', 'lab']);

    expect(readConfig().profiles.lab?.apiKey).toBe('gpcn_brandnewkey');
    expect(warned.join('\n')).toContain(
      "Commands still use profile 'default'. Switch with: gpcn config profile use lab",
    );
  });
});
