// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * A profile name as it has to be typed back on a command line.
 *
 * The CLI hands the operator commands to paste: the way out of a refusal,
 * or the switch to the profile `auth init` configured. Printed bare, such a
 * command does not parse for a name containing a space.
 */
export function shellArg(value: string): string {
  if (/^[A-Za-z0-9._@%+=:,/-]+$/.test(value)) return value;
  // Single-quoted, with any quote inside the name closed, escaped and
  // reopened — which is the only way to carry one through single quotes.
  const quote = "'";
  const escaped = quote + '\\' + quote + quote;
  return quote + value.split(quote).join(escaped) + quote;
}
