// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { readSubcommands } from '../testSupport/commandSource.js';
import { VPC_WAIT_TIMEOUT } from './vpc.js';

/** Whether source reads the --all flag. A whole-word match: `opts.allowOverlap` is not it. */
function readsAll(source: string): boolean {
  return /\bopts\.all\b/.test(source);
}

describe('--all flag surface', () => {
  const subcommands = readSubcommands();

  it('reads the helpers that register a command, not only src/commands', () => {
    // One subcommand is registered from a helper in src/lib, and a scan that
    // read only src/commands left its flags unchecked. Named here so the
    // widening has something holding it: reverting the scan leaves every
    // other guard in this file green.
    expect(subcommands.some((c) => c.file.endsWith('events.ts'))).toBe(true);
  });

  it('finds the subcommands to check', () => {
    // Guards the parser itself: if the split ever stops matching, both checks
    // below would pass by finding nothing at all.
    expect(subcommands.length).toBeGreaterThan(40);
    expect(subcommands.some((c) => c.name === 'list')).toBe(true);
  });

  it('matches the flag as a whole word', () => {
    // `opts.allowOverlap` contains `opts.all`. A substring test reports
    // `vpc create` as reading --all, which would push someone into adding a
    // flag that does nothing.
    expect(readsAll('if (opts.allowOverlap) body.acknowledgeOverlap = true;')).toBe(false);
    expect(readsAll('getPageOrAll(path, params, opts.all === true)')).toBe(true);
  });

  it('declares --all on every subcommand that reads it', () => {
    // A subcommand calling getPageOrAll with `opts.all === true` while the
    // --all option is chained onto the subcommand above it reads opts.all as
    // permanently undefined, so it silently returns only the first page while
    // presenting it as the whole list. Nothing else catches this: the
    // endpoints are covered, the types check, and the commands run without
    // error.
    const undeclared = subcommands
      .filter((c) => readsAll(c.body) && !c.body.includes("'--all'"))
      .map((c) => `${c.file} -> ${c.name}`);

    expect(undeclared).toEqual([]);
  });

  it('does not declare --all on a subcommand that never reads it', () => {
    // The other half. A flag on a subcommand that does not paginate is worse
    // than absent: --help advertises it, and passing it does nothing and
    // reports nothing.
    const unused = subcommands
      .filter((c) => c.body.includes("'--all'") && !readsAll(c.body))
      .map((c) => `${c.file} -> ${c.name}`);

    expect(unused).toEqual([]);
  });
});

const Q = String.fromCharCode(39);
const BSS = String.fromCharCode(92);

describe('--timeout flag surface', () => {
  const subcommands = readSubcommands();

  it('validates every --timeout while commander parses it', () => {
    // A bare string reaching the waits through parseInt makes `--timeout abc`
    // arrive as NaN, and every deadline comparison against NaN is false —
    // silently removing the bound that stops a --wait hanging. `10min` is
    // worse: parseInt stops at the first non-digit, so it becomes ten seconds
    // and fails a job that is running normally.
    //
    // Validating in the handler is too late. Every read of the flag happens
    // after the write, so the resource is created and *then* the command exits
    // 1, which a retrying script reads as a failed create.
    const unvalidated = subcommands
      .filter((c) => c.body.includes("'--timeout <seconds>'") && !c.body.includes('parseTimeoutSeconds'))
      .map((c) => `${c.file} -> ${c.name}`);

    expect(unvalidated).toEqual([]);
  });

  it('finds the timeouts to check', () => {
    // Guards the check above: if the option spelling ever changes, it would
    // pass by matching nothing at all.
    const declared = subcommands.filter((c) => c.body.includes("'--timeout <seconds>'"));
    expect(declared.length).toBeGreaterThan(30);
  });

  it('gives every VPC-family wait the same budget', () => {
    // One number for the whole family, long because a create can hold its
    // resource for most of an hour.
    const family = subcommands.filter((c) =>
      ['vpc.ts', 'vpcsubnet.ts', 'vpcnsg.ts', 'vpcpublicip.ts', 'vpcvpn.ts', 'vpcvpngateway.ts', 'l2segment.ts'].some(
        (f) => c.file.endsWith(f),
      ),
    );
    const declaring = family.filter((c) => c.body.includes("'--timeout <seconds>'"));
    // The exact count, so a wait added to or removed from the family has to
    // be looked at instead of slipping under a lower bound.
    expect(declaring.length).toBe(29);

    // The flag's own default argument, not the constant appearing anywhere in
    // the body, which a mention in a comment would have satisfied.
    const takesIt = new RegExp(
      Q +
        '--timeout <seconds>' +
        Q +
        ',' +
        BSS +
        's*' +
        // The description in either quote form: one carrying an apostrophe
        // is double-quoted.
        '(?:' +
        Q +
        '[^' +
        Q +
        ']*' +
        Q +
        '|"[^"]*")' +
        ',' +
        BSS +
        's*parseTimeoutSeconds,' +
        BSS +
        's*VPC_WAIT_TIMEOUT' +
        // Terminated, or the constant divided or added to matches as well:
        // `VPC_WAIT_TIMEOUT / 3` satisfies an unterminated pattern, which is
        // exactly the drift this asserts against.
        BSS +
        's*[,)]',
    );
    const wrong = declaring.filter((c) => !takesIt.test(c.body)).map((c) => `${c.file} -> ${c.name}`);

    expect(wrong).toEqual([]);
    // A wait that stops earlier reports a failure nobody declared, and the
    // resource can then complete, holding the name a retry wants.
    expect(VPC_WAIT_TIMEOUT).toBe(3000);
  });
});

describe('--output flag surface', () => {
  const subcommands = readSubcommands();

  it('validates every --output while commander parses it', () => {
    // Every command reads the format *after* its request, so a refusal inside
    // the action arrives once the damage is done. Refused there, `custom-image
    // upload --output jsonn` finishes a multi-gigabyte upload, stages the
    // image, and then has the refusal unwind into the action's catch, which
    // deletes it. `ssh-key create --generate --output jsonn` mints a key pair
    // and throws away the private half, which the platform returns exactly
    // once. Every create in between makes its resource and exits 1, which a
    // retrying script reads as a failed create. The parser lives in
    // `outputOption()`, so a command that reads the format, or names the flag
    // at all, declares it through that helper, once.
    const unvalidated = subcommands
      .filter(
        (c) =>
          (/\b(opts|cmdOpts)\.output\b/.test(c.body) || c.body.includes('--output')) &&
          c.body.split('addOption(outputOption())').length - 1 !== 1,
      )
      .map((c) => `${c.file} -> ${c.name}`);

    expect(unvalidated).toEqual([]);
  });

  it('finds the output flags to check', () => {
    // Guards the check above: if the option spelling ever changes, it would
    // pass by matching nothing at all.
    const declared = subcommands.filter((c) => c.body.includes('addOption(outputOption())'));
    expect(declared.length).toBeGreaterThan(60);
  });
});
