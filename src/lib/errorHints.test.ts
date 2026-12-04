// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { ERROR_HINTS, hintForErrorCode } from './errorHints.js';
import { buildProgram } from '../program.js';

/**
 * Guards for the next-step line printed under an API refusal.
 *
 * Creating a tunnel against a fresh VPC answers "Create the VPC's VPN gateway
 * before creating a VPN connection", a correct sentence that does not say
 * which command does it. The hint names the command.
 *
 * The guard that matters is the second one. A "see also" entry naming a
 * command that does not exist goes unnoticed until a test resolves it against
 * the command tree. A hint is the same kind of claim, so it gets the same
 * treatment.
 */

/**
 * A details body that makes each function hint produce its sentence.
 *
 * A function hint reads the refusal's details and returns nothing without
 * them, so without a sample here the command scan below would never see the
 * command it names and the hint would be guarded by nothing. The test under
 * "leaves no hint unchecked" fails when a function hint has no sample.
 */
const SAMPLE_DETAILS: Readonly<Record<string, unknown>> = {
  RESOURCE_BUSY: {
    error: {
      details: {
        heldBy: {
          jobId: '3f6c2a1e-8b4d-4e2a-9c71-5d0e8f3b2a64',
          resourceType: 'virtual_machine',
          operation: 'resize',
          verb: 'resize',
        },
      },
    },
  },
};

/** Every hint as the user would read it, with function hints resolved. */
function resolvedHints(): { code: string; hint: string }[] {
  const out: { code: string; hint: string }[] = [];
  for (const code of Object.keys(ERROR_HINTS)) {
    const hint = hintForErrorCode(code, SAMPLE_DETAILS[code]);
    if (hint) out.push({ code, hint });
  }
  return out;
}

/**
 * Every `gpcn <path>` named inside a hint, however it is quoted.
 *
 * A scan taking single quotes only leaves a hint using backticks, double
 * quotes or no quotes at all unchecked, free to name a command that does not
 * exist. A count over the whole table passes on one match out of many, which
 * is why every hint is required to yield at least one.
 */
function quotedCommands(): { code: string; path: string }[] {
  const out: { code: string; path: string }[] = [];
  for (const { code, hint } of resolvedHints()) {
    for (const match of hint.matchAll(/['"`]?gpcn ([a-z0-9- ]+?)(?: <[^'"`]*)?['"`]?(?=[\s.,)]|$)/g)) {
      out.push({ code, path: match[1].trim() });
    }
  }
  return out;
}

const program = buildProgram('0.0.0-test');

/** Whether a space-separated path resolves to a real command. */
function resolves(path: string): boolean {
  let cmd: Command = program;
  for (const part of path.split(' ')) {
    const next = cmd.commands.find((c) => c.name() === part || c.aliases().includes(part));
    if (!next) return false;
    cmd = next;
  }
  return true;
}

describe('the hint table', () => {
  it('answers the refusal a tunnel create hits on a fresh VPC', () => {
    // VPN_GATEWAY_REQUIRED is the code the platform sends, as observed on
    // 2026-10-14. If the gateway command is ever renamed, this is the line
    // that has to move with it.
    const hint = hintForErrorCode('VPN_GATEWAY_REQUIRED');
    expect(hint).toBeDefined();
    expect(hint).toContain('vpc vpn gateway create');
  });

  it('only quotes commands that exist', () => {
    const quoted = quotedCommands();
    expect(quoted.length).toBeGreaterThan(0);
    const broken = quoted.filter(({ path }) => !resolves(path));
    expect(broken).toEqual([]);
  });

  it('checks every hint, not merely one of them', () => {
    // `quoted.length > 0` above is satisfied by a single match, so a hint the
    // scan does not understand contributes nothing and is never checked. Each
    // hint that names a command has to produce one.
    const quoted = quotedCommands();
    const unchecked = resolvedHints()
      .filter(({ hint }) => hint.includes('gpcn '))
      .map(({ code }) => code)
      .filter((code) => !quoted.some((q) => q.code === code));

    expect(unchecked).toEqual([]);
  });

  it('leaves no hint unchecked, including the ones computed from details', () => {
    // A function hint returns nothing without a sample, so it would slip past
    // every scan above while looking covered. Each one has to be listed in
    // SAMPLE_DETAILS, or this names it.
    const resolved = new Set(resolvedHints().map(({ code }) => code));
    const silent = Object.entries(ERROR_HINTS)
      .filter(([code, hint]) => typeof hint === 'function' && !resolved.has(code))
      .map(([code]) => code);

    expect(silent).toEqual([]);
  });

  it('has nothing to add for an unknown or absent code', () => {
    expect(hintForErrorCode('SOMETHING_ELSE')).toBeUndefined();
    expect(hintForErrorCode(undefined)).toBeUndefined();
  });

  it('does not restate the message for a refusal that already says what to do', () => {
    // VPN_GATEWAY_REMOVING ends "retry in a minute". A hint under it would be
    // a second copy of the same instruction.
    expect(ERROR_HINTS.VPN_GATEWAY_REMOVING).toBeUndefined();
  });

  it('names the job holding a resource, which the refusal does not', () => {
    // The API sentence is "<name> is busy: <verb> in progress." It says what
    // the work is but not which job is doing it, and a create can hold its
    // resource for most of an hour, so the job is the thing worth following.
    const hint = hintForErrorCode('RESOURCE_BUSY', SAMPLE_DETAILS.RESOURCE_BUSY);
    expect(hint).toBe("Follow it with 'gpcn job wait 3f6c2a1e-8b4d-4e2a-9c71-5d0e8f3b2a64' and retry once it ends.");
  });

  it('names the job the details carry, rather than one sentence for all', () => {
    const forJob = (jobId: string): string | undefined =>
      hintForErrorCode('RESOURCE_BUSY', {
        error: {
          code: 'RESOURCE_BUSY',
          details: { heldBy: { jobId, resourceType: 'volume', operation: 'attach', verb: 'attach' } },
        },
      });

    expect(forJob('job-a')).toContain('job wait job-a');
    expect(forJob('job-b')).toContain('job wait job-b');
  });

  it('says what to do about a data center with no room', () => {
    // A create can go elsewhere and a retry cannot, so waiting comes first.
    expect(hintForErrorCode('DATACENTER_UNAVAILABLE')).toBe(
      "Try again later, or create it in another data center: list them with 'gpcn dc'.",
    );
  });

  it('points at the live job list when the refusal names no holder', () => {
    const hint = hintForErrorCode('RESOURCE_BUSY', { error: { code: 'RESOURCE_BUSY', details: null } });
    expect(hint).toBe("Find it with 'gpcn job list --live' and retry once it ends.");
  });
});

describe('handleError', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the hint under the refusal, and keeps the API sentence intact', async () => {
    const { handleError } = await import('./errors.js');
    const { ApiError } = await import('../api/client.js');
    const err = new ApiError(409, "Create the VPC's VPN gateway before creating a VPN connection.", {
      error: { code: 'VPN_GATEWAY_REQUIRED' },
    });

    expect(() => handleError(err)).toThrow();

    const onStderr = vi
      .mocked(console.error)
      .mock.calls.map((c) => c.map(String).join(' '))
      .join('\n');
    const onStdout = vi
      .mocked(console.log)
      .mock.calls.map((c) => c.map(String).join(' '))
      .join('\n');

    const onWarn = vi
      .mocked(console.warn)
      .mock.calls.map((c) => c.map(String).join(' '))
      .join('\n');

    // The API owns its sentence; the hint is an extra line, not a rewrite.
    expect(onStderr).toContain("Create the VPC's VPN gateway");
    expect(onStderr).toContain('VPN_GATEWAY_REQUIRED');

    // With the refusal on stderr. On stdout, where `--output json` keeps its
    // document, a refused call prints a line no parser accepts.
    expect(onWarn).toContain('vpc vpn gateway create');
    expect(onStdout).not.toContain('vpc vpn gateway create');
  });

  it('adds nothing for a refusal with no hint', async () => {
    const { handleError } = await import('./errors.js');
    const { ApiError } = await import('../api/client.js');
    const err = new ApiError(404, 'VPC not found.', { error: { code: 'VPC_NOT_FOUND' } });

    expect(() => handleError(err)).toThrow();

    const onStdout = vi
      .mocked(console.log)
      .mock.calls.map((c) => c.map(String).join(' '))
      .join('\n');
    // Both streams. Hints go to `console.warn`, so asserting stdout alone
    // passes whatever the hint does.
    const onWarn = vi
      .mocked(console.warn)
      .mock.calls.map((c) => c.map(String).join(' '))
      .join('\n');

    expect(onStdout).toBe('');
    expect(onWarn).toBe('');
  });
});
