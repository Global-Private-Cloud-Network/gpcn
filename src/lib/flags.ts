// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Reads a boolean the API may not have sent as one.
 *
 * Some endpoints answer with real JSON booleans and others send booleans as
 * `0`/`1`. The platform sends `isSystem` on a role and `active` on a custom
 * image as booleans; this exists for `isPrimary` on a network interface, which
 * is `0 | 1` on the wire.
 * Comparing against `true` therefore reads some flags as permanently false: a
 * VM's only interface would display as "Primary: no" while the API refuses to
 * change it on the grounds that it already is.
 *
 * Anything that reads a flag out of a response should go through here rather
 * than picking a comparison and hoping.
 */
export function isTrue(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true';
}

/** The inverse, for flags whose absence should not read as false. */
export function isFalse(value: unknown): boolean {
  return value === false || value === 0 || value === '0' || value === 'false';
}

/** Renders a flag for a table, distinguishing "no" from "not reported". */
export function yesNo(value: unknown, unknownAs = '—'): string {
  if (isTrue(value)) return 'yes';
  if (isFalse(value)) return 'no';
  return unknownAs;
}
