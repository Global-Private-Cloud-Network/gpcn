// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { CliExit } from '../lib/exit.js';

/**
 * Guards for `config profile delete`.
 *
 * It removes a stored API key from the machine and cannot be undone, so it is
 * held to the same confirmation contract as every other delete command.
 */

const saveConfig = vi.fn();
const setActiveProfile = vi.fn();
const requireConfirm = vi.fn();

let profiles: Record<string, { apiKey?: string }> = {};
let activeProfile = 'default';
/**
 * What `--profile` or GPCN_PROFILE resolves to, which is not always the stored
 * default — the distinction `config show` has to keep.
 */
let effectiveProfile: string | null = null;

vi.mock('../lib/config.js', () => ({
  loadConfig: () => ({ activeProfile, profiles }),
  saveConfig: (...args: unknown[]) => saveConfig(...args),
  setActiveProfile: (...args: unknown[]) => setActiveProfile(...args),
  listProfiles: () => Object.keys(profiles),
  getConfigPath: () => '/example/config.yaml',
  resolveProfileName: (name?: string) => name ?? effectiveProfile ?? activeProfile,
}));

vi.mock('../lib/confirm.js', () => ({
  requireConfirm: (...args: unknown[]) => requireConfirm(...args),
}));

const { registerConfig } = await import('./config.js');

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerConfig(program);
  await program.parseAsync(['node', 'gpcn', 'config', ...argv]);
}

beforeEach(() => {
  activeProfile = 'default';
  effectiveProfile = null;
  profiles = { default: {}, staging: { apiKey: 'gpcn_examplekey000' }, empty: {} };
  saveConfig.mockReset();
  setActiveProfile.mockReset();
  requireConfirm.mockReset();
  requireConfirm.mockResolvedValue(undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Everything printError put on the terminal, as one string. */
const errors = () =>
  vi
    .mocked(console.error)
    .mock.calls.map((call) => String(call[0]))
    .join('\n');

describe('config profile delete confirmation', () => {
  it('asks before deleting', async () => {
    await run(['profile', 'delete', 'empty']);
    expect(requireConfirm).toHaveBeenCalledTimes(1);
    expect(saveConfig).toHaveBeenCalledTimes(1);
  });

  it('deletes nothing when the confirmation is declined', async () => {
    // requireConfirm ends the command rather than returning false.
    requireConfirm.mockRejectedValue(new Error('Aborted'));
    await expect(run(['profile', 'delete', 'empty'])).rejects.toThrow();
    expect(saveConfig).not.toHaveBeenCalled();
  });

  it('passes --yes through so scripts are not prompted', async () => {
    await run(['profile', 'delete', 'empty', '--yes']);
    expect(requireConfirm).toHaveBeenCalledWith(expect.any(String), true);
  });

  it('does not treat an unflagged run as confirmed', async () => {
    await run(['profile', 'delete', 'empty']);
    expect(requireConfirm).toHaveBeenCalledWith(expect.any(String), undefined);
  });

  it('says a stored key is removed locally, not revoked', async () => {
    await run(['profile', 'delete', 'staging']);
    const [message] = requireConfirm.mock.calls[0] as [string, boolean];
    expect(message).toContain('staging');
    expect(message).toContain('not revoked');
  });

  it('does not mention a key for a profile that holds none', async () => {
    await run(['profile', 'delete', 'empty']);
    const [message] = requireConfirm.mock.calls[0] as [string, boolean];
    expect(message).not.toContain('API key');
  });

  it('never puts the key itself in the confirmation', async () => {
    await run(['profile', 'delete', 'staging']);
    const [message] = requireConfirm.mock.calls[0] as [string, boolean];
    expect(message).not.toContain('gpcn_examplekey000');
  });
});

describe('config profile delete guards', () => {
  it('refuses a profile that does not exist', async () => {
    // Filtering an absent name rewrites the file unchanged and still reports
    // a deletion, so a typo looks like a success.
    //
    // The message is asserted, not just the throw: without the guard the
    // command reads a key off an absent profile and dies on a TypeError,
    // which satisfies a bare rejects.toThrow() while telling the user nothing.
    await expect(run(['profile', 'delete', 'nosuch'])).rejects.toThrow(CliExit);
    expect(errors()).toContain("Profile 'nosuch' not found.");
    expect(saveConfig).not.toHaveBeenCalled();
    expect(requireConfirm).not.toHaveBeenCalled();
  });

  it.each(['toString', 'constructor'])('refuses to delete %s, which is not a profile', async (name) => {
    // `name in cfg.profiles` walks the prototype chain, so these pass as
    // profiles that exist and the delete goes on to filter a name that was
    // never there — rewriting the file unchanged and reporting a deletion.
    await expect(run(['profile', 'delete', name])).rejects.toThrow(CliExit);
    expect(errors()).toMatch(/not found/);
    expect(saveConfig).not.toHaveBeenCalled();
  });
  it('refuses the stored default profile, without asking first', async () => {
    // Names the profile and the remedy. Not "the active profile", which means
    // the *overriding* one elsewhere in this command group, so with --profile
    // in play that refusal would contradict what `config show` had printed
    // seconds earlier and never say what to do.
    await expect(run(['profile', 'delete', 'default'])).rejects.toThrow(CliExit);
    expect(errors()).toContain("Cannot delete 'default': it is the stored default profile.");
    expect(errors()).toMatch(/config profile use/);
    expect(saveConfig).not.toHaveBeenCalled();
    expect(requireConfirm).not.toHaveBeenCalled();
  });

  it('refuses the profile in effect, even when it is not the stored default', async () => {
    // Ruled by the owner: the overriding profile is guarded too. The listing
    // calls this one "active", and deleting it leaves every command in that
    // shell answering that no API key is configured.
    effectiveProfile = 'staging';
    await expect(run(['profile', 'delete', 'staging'])).rejects.toThrow(CliExit);
    expect(errors()).toContain("Cannot delete 'staging': it is the profile in effect for this command.");
    expect(saveConfig).not.toHaveBeenCalled();
    expect(requireConfirm).not.toHaveBeenCalled();
  });

  it('prints a way out, since the override often comes from the shell', async () => {
    // Without an escape, a GPCN_PROFILE exported in a shell profile would make
    // that profile undeletable until someone edited their environment.
    effectiveProfile = 'staging';
    await expect(run(['profile', 'delete', 'staging'])).rejects.toThrow(CliExit);
    expect(errors()).toMatch(/--profile default config profile delete staging/);
  });

  it('quotes a default profile name that would not survive being retyped', async () => {
    // The escape is the only printed way out, so for a name containing a
    // space the command it prints has to parse.
    activeProfile = 'work laptop';
    effectiveProfile = 'staging';
    await expect(run(['profile', 'delete', 'staging'])).rejects.toThrow(CliExit);
    expect(errors()).toMatch(/--profile 'work laptop' config profile delete staging/);
  });

  it('still deletes a profile that is neither the default nor in effect', async () => {
    // The other half: two guards that refused everything would pass both
    // cases above and break the command.
    effectiveProfile = 'staging';
    await run(['profile', 'delete', 'empty']);
    expect(saveConfig).toHaveBeenCalledTimes(1);
  });

  it('removes only the named profile', async () => {
    await run(['profile', 'delete', 'staging']);
    const [written] = saveConfig.mock.calls[0] as [{ profiles: Record<string, unknown> }];
    expect(Object.keys(written.profiles).sort()).toEqual(['default', 'empty']);
  });

  it('says the deleted key is still valid, even when nobody was prompted', async () => {
    // The prompt says this too, but --yes skips the prompt entirely and that
    // is the path where nobody is watching. The key is gone from the machine
    // and still works on the platform until it is revoked there.
    await run(['profile', 'delete', 'staging', '--yes']);
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).toMatch(/still valid/);
    expect(warned).toMatch(/gpcn auth key list/);
    // And the command that actually revokes. `auth key list` lists them and
    // revokes nothing, so on its own it is where to look, not what to run —
    // and after the delete the operator holds no secret, no id and no prefix.
    expect(warned).toMatch(/auth key revoke/);
    expect(warned).not.toContain('gpcn_examplekey000');
  });

  it('says nothing afterwards for a profile that held no key', async () => {
    await run(['profile', 'delete', 'empty', '--yes']);
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).not.toMatch(/still valid/);
  });
});

/** Everything console.log printed, as one string. */
const output = () =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => String(call[0]))
    .join('\n');

/** The JSON document a --output json run printed. */
const printed = () => JSON.parse(output());

describe('config set names the profile it writes to', () => {
  it.each(['toString', 'constructor'])('treats %s as a new profile, not an existing one', async (name) => {
    // Creating on write is deliberate, and it has to be visible: a mistyped
    // --profile is otherwise indistinguishable from writing to one that
    // exists. `name in cfg.profiles` walks the prototype chain, so these are
    // reported as existing, and the starting value is taken from
    // Object.prototype.
    await run(['set', 'tenantId', 'e-1', '--profile', name]);

    expect(output()).toMatch(new RegExp(`Created profile .${name}.`));
    const [written] = saveConfig.mock.calls[0] as [{ profiles: Record<string, unknown> }];
    expect(written.profiles[name]).toEqual({ tenantId: 'e-1' });
  });
});
describe('which profile config reports as active', () => {
  it('reports the profile in effect, not the stored default', async () => {
    // `--profile demo-admin config show` answering "Active Profile:
    // staging-admin" would be the opposite of what it was asked, and the
    // opposite of what `auth whoami` says in the very same invocation.
    effectiveProfile = 'staging';
    await run(['show', '--output', 'json']);
    expect(printed()).toMatchObject({ activeProfile: 'staging', defaultProfile: 'default', overridden: true });
  });

  it('says so in the table, so the override is not silent', async () => {
    effectiveProfile = 'staging';
    await run(['show']);
    expect(output()).toContain('staging (overridden for this command)');
  });

  it('reports both as the same thing when nothing overrides it', async () => {
    await run(['show', '--output', 'json']);
    expect(printed()).toMatchObject({ activeProfile: 'default', defaultProfile: 'default', overridden: false });
  });

  it('marks the effective profile active in the listing, and the stored one default', async () => {
    effectiveProfile = 'staging';
    await run(['profile', 'list', '--output', 'json']);
    expect(printed()).toEqual([
      { name: 'default', active: false, default: true },
      { name: 'staging', active: true, default: false },
      { name: 'empty', active: false, default: false },
    ]);
  });

  it('marks one profile both when it is the effective and the stored one', async () => {
    await run(['profile', 'list']);
    expect(output()).toContain('default (active, default)');
  });
});

describe('switching and creating profiles', () => {
  it('refuses to switch to a profile that does not exist', async () => {
    // Switching to a typo would point the CLI at an empty profile, so the
    // next command would fail for want of an API key rather than for the typo
    // that caused it.
    await expect(run(['profile', 'use', 'nosuch'])).rejects.toThrow(CliExit);
    expect(errors()).toMatch(/does not exist/);
    expect(errors()).toMatch(/config profile create nosuch/);
    expect(setActiveProfile).not.toHaveBeenCalled();
  });

  it.each(['toString', 'constructor'])('refuses to switch to %s, which is not a profile', async (name) => {
    // `name in cfg.profiles` walks the prototype chain, so every
    // Object.prototype key passes as a profile that exists: the switch
    // succeeds, nothing is created, and every later command in that shell
    // reports no API key — the failure the guard above exists for, reached
    // by a name nobody would think to guard against.
    await expect(run(['profile', 'use', name])).rejects.toThrow(CliExit);
    expect(errors()).toMatch(/does not exist/);
    expect(setActiveProfile).not.toHaveBeenCalled();
  });
  it('lists what there is to switch to', async () => {
    await expect(run(['profile', 'use', 'nosuch'])).rejects.toThrow(CliExit);
    expect(errors()).toMatch(/default, staging, empty/);
  });

  it('still switches to one that exists', async () => {
    // The other half: a guard that refused everything would pass the case
    // above and break the command.
    await run(['profile', 'use', 'staging']);
    expect(setActiveProfile).toHaveBeenCalledWith('staging');
  });

  it('says when writing a value created the profile', async () => {
    // Creating on write is deliberate, but it has to be visible: otherwise a
    // mistyped --profile is indistinguishable from writing to an existing
    // one, and the value lands where nothing will read it.
    await run(['set', 'tenantId', 'e-1', '--profile', 'brandnew']);
    expect(output()).toMatch(/Created profile 'brandnew'/);
  });

  it('says nothing about creation when the profile was already there', async () => {
    await run(['set', 'tenantId', 'e-1', '--profile', 'staging']);
    expect(output()).not.toMatch(/Created profile/);
  });
});
