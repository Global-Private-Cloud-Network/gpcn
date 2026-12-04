// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach } from 'vitest';
import { resolveProfileName } from './config.js';

const original = process.env.GPCN_PROFILE;

afterEach(() => {
  if (original === undefined) delete process.env.GPCN_PROFILE;
  else process.env.GPCN_PROFILE = original;
});

describe('resolveProfileName', () => {
  it('prefers an explicit --profile over the environment', () => {
    process.env.GPCN_PROFILE = 'from-env';
    expect(resolveProfileName('explicit')).toBe('explicit');
  });

  it('falls back to GPCN_PROFILE when no explicit value is given', () => {
    // The root command consumes `--profile` before subcommands see it and
    // mirrors it here, so this fallback is what makes `config set --profile x`
    // work.
    process.env.GPCN_PROFILE = 'from-env';
    expect(resolveProfileName(undefined)).toBe('from-env');
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
  ])('treats an exported-but-%s GPCN_PROFILE as unset', (_label, value) => {
    // `??` falls through only on null and undefined, so an empty variable
    // counts as a value: `GPCN_PROFILE=` selects a profile literally named
    // "", finds nothing behind it, and the CLI reports no API key on a
    // machine where one is plainly configured. `GPCN_PROFILE="$SOMETHING"`
    // with SOMETHING unset produces exactly this, as does a CI variable that
    // was never populated.
    process.env.GPCN_PROFILE = value;
    expect(resolveProfileName(undefined)).not.toBe(value);
    // An explicit --profile still wins, as it does when the variable is set.
    expect(resolveProfileName('explicit')).toBe('explicit');
  });
});
