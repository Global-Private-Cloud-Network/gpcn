// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { isTrue, isFalse, yesNo } from './flags.js';

/**
 * The API is not consistent about booleans. `isPrimary` on a network interface
 * arrives as `0`/`1`; `isSystem` on a role and `active` on a custom image
 * arrive as real booleans. Reading either with `=== true` gets one of
 * them wrong: a VM's only interface would display as "Primary: no" while the
 * API refuses to change it because it already is.
 */
describe('isTrue', () => {
  it('accepts the 0/1 form the API sends for some flags', () => {
    expect(isTrue(1)).toBe(true);
    expect(isTrue('1')).toBe(true);
  });

  it('accepts a real boolean', () => {
    expect(isTrue(true)).toBe(true);
  });

  it('rejects the false forms', () => {
    expect(isTrue(0)).toBe(false);
    expect(isTrue('0')).toBe(false);
    expect(isTrue(false)).toBe(false);
  });

  it('treats a missing flag as not true, rather than guessing', () => {
    expect(isTrue(undefined)).toBe(false);
    expect(isTrue(null)).toBe(false);
  });

  it('does not treat arbitrary truthy values as true', () => {
    // A flag that arrives as an unexpected string is a contract change worth
    // noticing, not something to coerce into a yes.
    expect(isTrue('yes')).toBe(false);
    expect(isTrue(2)).toBe(false);
    expect(isTrue({})).toBe(false);
  });
});

describe('yesNo', () => {
  it('renders both wire forms the same way', () => {
    expect(yesNo(1)).toBe('yes');
    expect(yesNo(true)).toBe('yes');
    expect(yesNo(0)).toBe('no');
    expect(yesNo(false)).toBe('no');
  });

  it('distinguishes "no" from "not reported"', () => {
    // A field the API omitted is not the same as a field set to false, and a
    // table that shows both as "no" invents information.
    expect(yesNo(undefined)).toBe('—');
    expect(yesNo(null)).toBe('—');
  });
});

describe('isFalse', () => {
  it('is not merely the negation of isTrue', () => {
    expect(isFalse(0)).toBe(true);
    expect(isFalse(false)).toBe(true);
    expect(isFalse(undefined)).toBe(false);
    expect(isTrue(undefined)).toBe(false);
  });
});
