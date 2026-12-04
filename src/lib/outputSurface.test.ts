// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { readSubcommands } from '../testSupport/commandSource.js';

/**
 * Whether a subcommand fetches anything.
 *
 * The client helpers are called as `get<T>(path)` and `getPageOrAll<T>(...)`,
 * so the generic argument sits between the name and the paren. A few commands
 * read through a named helper instead (`listVmSizes`, `listGpuSeries`), which
 * is why the second alternative is here: without it the whole of
 * `inventory.ts` looks like it makes no requests at all.
 */
function reads(source: string): boolean {
  // Longest name first, so the alternation cannot settle on `get` and leave
  // the rest of a longer name unmatched. `getAll` is a paginate helper too —
  // left out, a read built on it matches no branch and drops out of the guard
  // without a word.
  return /\b(getPageOrAll|getPage|getAll|get)\s*[<(]/.test(source) || /\bawait list[A-Z]\w*\(/.test(source);
}

/** Whether a subcommand changes anything. */
function writes(source: string): boolean {
  return /\b(post|put|patch|del)\s*[<(]/.test(source);
}

/**
 * Read commands that deliberately have no --output, and why.
 *
 * One entry per reason, because the reason is what a later reader checks
 * against.
 */
const NO_OUTPUT_NEEDED = new Set([
  // `auth init` reads `users/me`, but only to verify the key it was just
  // given. It is an interactive setup command that writes a config file and
  // prompts for its input, so there is no document for a script to parse and
  // nothing to ask for in JSON. It reads the identity endpoint through the
  // ordinary client precisely so the https and redirect guards apply to it.
  'auth.ts -> init',
]);

/**
 * Whether a subcommand brings a resource into existence.
 *
 * Name plus behavior, because both halves are needed: `config profile create`
 * is named like one but only edits a local file, and there is no id to report.
 */
function creates(name: string, source: string): boolean {
  // `upload` and `invite` mint a resource under another verb, so keying on
  // create|acquire alone lets both escape the guard entirely — neither
  // reaches the exemption list to be argued about.
  return /^(create|acquire|upload|invite)\b/.test(name) && writes(source);
}

/**
 * Creates that deliberately have no --output, and why.
 *
 * `auth key create` already has `--save-to`, `--out` and `--show`, and the
 * thing it makes is a secret: a JSON document on stdout would print it into
 * a pipe or a CI log.
 */
const CREATE_WITHOUT_OUTPUT = new Set(['apikeys.ts -> create']);

/**
 * Write commands that read only to turn a name into an id, and why they are
 * not held to the read rule.
 *
 * Widening the read rule to every command that fetches anything catches these,
 * and requiring a document of them would be wrong: the fetch is name
 * resolution, not the answer. They are named rather than pattern-matched so
 * that a genuine read-and-report hybrid cannot join them by accident — which
 * is how `audit-log retention` escaped the guard in the first place.
 */
const READS_ONLY_TO_RESOLVE = new Set([
  // Also exempt as a create: what it makes is a secret, and it already has
  // --save-to, --out and --show.
  'apikeys.ts -> create',
  'resourcegroup.ts -> update <group>',
  'role.ts -> update <role>',
  'role.ts -> delete <role>',
  'user.ts -> assign-role <user...>',
  'user.ts -> revoke-role <user>',
  'vm.ts -> resize <vm>',
  'vmrescue.ts -> rescue <vm>',
]);

/**
 * Subcommands the classifier sees make no request of their own, with why.
 *
 * A subcommand matching neither predicate would otherwise drop out of both
 * lists with no assertion at all, so the guard could not fail on it — it would
 * never consider it. Naming them turns a helper the classifier stops
 * recognizing into a failure here rather than a silent gap. Note what is in
 * this list: several of these are real mutations whose requests go through a
 * shared helper, so they are invisible to the guard, and this list records it.
 */
const NOT_A_REQUEST = new Set([
  // Command groups. They carry subcommands and run nothing themselves.
  'auditlog.ts -> audit-log',
  'auditlogexport.ts -> export',
  'auth.ts -> auth',
  'apikeys.ts -> key',
  'config.ts -> config',
  'config.ts -> profile',
  'customimage.ts -> custom-image',
  'tenant.ts -> tenant',
  'gpu.ts -> gpu',
  'inventory.ts -> inventory',
  'job.ts -> job',
  'l2segment.ts -> l2-segment',
  'metrics.ts -> metrics',
  'resourcegroup.ts -> resource-group',
  'role.ts -> role',
  'sshkey.ts -> ssh-key',
  'user.ts -> user',
  'vm.ts -> vm',
  'volume.ts -> volume',
  'vpc.ts -> vpc',
  'vpcsubnet.ts -> subnet',
  'vpcnsg.ts -> nsg',
  'vpcnsg.ts -> rule',
  'vpcpublicip.ts -> public-ip',
  'vpcvpn.ts -> vpn',
  'vpcvpngateway.ts -> gateway',

  // Local only: these read or write the config file and make no request.
  'auth.ts -> show',
  'config.ts -> show',
  'config.ts -> list',
  'config.ts -> use <name>',
  'config.ts -> create <name>',
  'config.ts -> delete <name>',
  'config.ts -> set <key> <value>',
  'tenant.ts -> use <tenant>',
  'tenant.ts -> clear',

  // Their requests go through a shared helper rather than a client call in
  // the body, so the classifier cannot see them. Each one does reach the API.
  'job.ts -> wait <job-id>',
  'job.ts -> watch <job-id>',
  'customimagedeploy.ts -> deploy <image>',
  'vpc.ts -> delete <vpc...>',
  'vpcnsg.ts -> add <vpc> <nsg>',
  'vpcnsg.ts -> remove <vpc> <nsg> <rule-id...>',
  'vpcnsg.ts -> set <vpc> <nsg>',
]);

describe('--output surface', () => {
  const subcommands = readSubcommands();
  // Every command that fetches something, whether or not it also writes. A
  // rule of `reads && !writes` would exempt any hybrid by accident: `audit-log
  // retention` reads when bare and writes when given --months, so it would
  // escape the guard entirely rather than being argued about.
  const readCommands = subcommands.filter((c) => reads(c.body));
  const readOnly = subcommands.filter((c) => reads(c.body) && !writes(c.body));
  const createCommands = subcommands.filter((c) => creates(c.name, c.body));

  it('finds the read commands to check', () => {
    // Guards the detection itself. Both checks below pass trivially if this
    // ever matches nothing, and the helper alternative in reads() exists
    // because without it the commands that read through a named helper do not
    // match.
    expect(readOnly.length).toBeGreaterThan(60);
    expect(readOnly.some((c) => c.file === 'vm.ts' && c.name === 'list')).toBe(true);
    expect(readOnly.some((c) => c.file === 'inventory.ts')).toBe(true);
  });

  it('tells a read from a write', () => {
    expect(reads('const res = await getPageOrAll<VM>(path, params);')).toBe(true);
    expect(reads('const sizes = await listVmSizes(datacenterId, opts.vm);')).toBe(true);
    expect(writes('const res = await post<{ jobId?: string }>(path, body);')).toBe(true);
    expect(writes('const res = await get<Thing>(path);')).toBe(false);
    // Unmatched, getAll drops a command built on it from both lists rather
    // than having it checked.
    expect(reads('const res = await getAll<Subnet>(path);')).toBe(true);
  });

  it('counts a resource minted under another verb as a create', () => {
    // Keying on create|acquire alone lets `custom-image upload` and
    // `user invite` past the guard without either reaching the exemption
    // list.
    expect(creates('upload <file>', 'const res = await post<Thing>(path, body);')).toBe(true);
    expect(creates('invite', 'const res = await post<{ id?: string }>(path, body);')).toBe(true);
    // Behavior still matters: this one is named like a create and only
    // writes a local file, so it has no id to report.
    expect(creates('create <name>', 'writeConfig(cfg);')).toBe(false);
  });

  it('holds a command that both reads and writes to the read rule', () => {
    // `audit-log retention` reads when bare and writes when given --months.
    // A `reads && !writes` rule never considers it at all, so the one command
    // in the CLI that destroys history goes unchecked for a machine-readable
    // form.
    const ids = readCommands.map((c) => `${c.file} -> ${c.name}`);
    expect(ids).toContain('auditlog.ts -> retention');
  });

  it('keeps the resolve-only and non-request lists honest', () => {
    // Same discipline as the other exemption lists: a name that matches no
    // command, or one that has changed category, hides the next real gap.
    const all = new Set(subcommands.map((c) => `${c.file} -> ${c.name}`));
    for (const id of READS_ONLY_TO_RESOLVE) {
      expect(all.has(id), `resolve-only exemption no longer exists: ${id}`).toBe(true);
      const c = subcommands.find((x) => `${x.file} -> ${x.name}` === id);
      expect(c && reads(c.body), `${id} no longer reads anything; drop the exemption`).toBe(true);
    }
    for (const id of NOT_A_REQUEST) {
      expect(all.has(id), `non-request exemption no longer exists: ${id}`).toBe(true);
      const c = subcommands.find((x) => `${x.file} -> ${x.name}` === id);
      expect(c && !reads(c.body) && !writes(c.body), `${id} now makes a request of its own; drop the exemption`).toBe(
        true,
      );
    }
  });

  it('declares --output on every read command', () => {
    // Without it on `auth whoami` and `auth check`, the one question a script
    // asks first — who am I authenticated as, and against which tenant — can
    // only be answered by parsing a padded, colorized table.
    const missing = readCommands
      .map((c) => `${c.file} -> ${c.name}`)
      .filter((id) => !NO_OUTPUT_NEEDED.has(id) && !READS_ONLY_TO_RESOLVE.has(id))
      .filter((id) => {
        const c = readCommands.find((x) => `${x.file} -> ${x.name}` === id);
        return !c?.body.includes('addOption(outputOption())');
      });

    expect(missing).toEqual([]);
  });

  it('considers every subcommand, rather than skipping the ones it cannot classify', () => {
    // A classifier that drops anything matching neither predicate lets a
    // command built on a helper it does not know vanish from the guard.
    // Anything genuinely making no request has to be named.
    const unclassified = subcommands
      .filter((c) => !reads(c.body) && !writes(c.body))
      .map((c) => `${c.file} -> ${c.name}`)
      .filter((id) => !NOT_A_REQUEST.has(id));

    expect(unclassified).toEqual([]);
  });

  it('keeps the exemption list honest', () => {
    // An exemption for a command that does not exist, or that has grown an
    // --output, hides the next real gap behind a stale name.
    const ids = new Set(readOnly.map((c) => `${c.file} -> ${c.name}`));
    for (const id of NO_OUTPUT_NEEDED) {
      expect(ids.has(id), `exempted command no longer exists: ${id}`).toBe(true);
      const c = readOnly.find((x) => `${x.file} -> ${x.name}` === id);
      expect(c?.body.includes('addOption(outputOption())'), `${id} now declares --output; drop the exemption`).toBe(
        false,
      );
    }
  });

  it('finds the create commands to check', () => {
    // Guards the detection, as above. `config profile create` must not be in
    // here: it writes a local file and has no resource or id to report.
    expect(createCommands.length).toBeGreaterThan(10);
    expect(createCommands.some((c) => c.file === 'vm.ts' && c.name === 'create')).toBe(true);
    expect(createCommands.some((c) => c.file === 'config.ts')).toBe(false);
  });

  it('declares --output on every create', () => {
    // A create is the one command whose output a script cannot do without:
    // it is the only place the new id exists. Without it, the id of a volume
    // just made can only be recovered by listing volumes and matching on the
    // name — which stops being an answer the moment two volumes share one.
    const missing = createCommands
      .map((c) => `${c.file} -> ${c.name}`)
      .filter((id) => !CREATE_WITHOUT_OUTPUT.has(id))
      .filter((id) => {
        const c = createCommands.find((x) => `${x.file} -> ${x.name}` === id);
        return !c?.body.includes('addOption(outputOption())');
      });

    expect(missing).toEqual([]);
  });

  it('keeps the create exemption list honest', () => {
    const ids = new Set(createCommands.map((c) => `${c.file} -> ${c.name}`));
    for (const id of CREATE_WITHOUT_OUTPUT) {
      expect(ids.has(id), `exempted create no longer exists: ${id}`).toBe(true);
      const c = createCommands.find((x) => `${x.file} -> ${x.name}` === id);
      expect(c?.body.includes('addOption(outputOption())'), `${id} now declares --output; drop the exemption`).toBe(
        false,
      );
    }
  });

  it('does not let a declared --output go unread', () => {
    // A flag that --help advertises and the handler ignores is worse than an
    // absent one: `gpcn auth whoami --output json` would print a table and
    // exit 0, and the caller's JSON.parse fails somewhere else entirely.
    const declaredButUnused = subcommands
      .filter((c) => c.body.includes('addOption(outputOption())') && !/\b(opts|cmdOpts)\.output\b/.test(c.body))
      .map((c) => `${c.file} -> ${c.name}`);

    expect(declaredButUnused).toEqual([]);
  });
});
