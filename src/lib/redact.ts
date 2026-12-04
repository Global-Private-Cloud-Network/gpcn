// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * The one rule for what `users/me` will not print.
 *
 * Two commands render the same endpoint, `user me` and `auth whoami`, and both
 * go through this list so they cannot disagree. The debug dump's substring
 * pattern over field names (`SECRET_FIELD` in `lib/errors.ts`) misses
 * `resetKey` and catches `password` — so it would blank `forcePasswordReset`,
 * an integer flag, replacing 0 with the string '[redacted]' and inverting its
 * truthiness for any script that branches on it. That pattern is right for an
 * error body, where the field names are not known ahead of time. It is the
 * wrong instrument for one known payload.
 *
 * Named exactly, so a field is redacted because it is a credential and not
 * because of what its name happens to contain.
 */
export const IDENTITY_TOKEN_FIELDS = ['resetKey', 'intercomJwt'] as const;

/**
 * Field names that look like a credential, for a guard rather than for use.
 *
 * The list above is exact on purpose, which leaves it silent when the
 * endpoint grows a field nobody has looked at. A test walks the spec with
 * this pattern and fails on anything it matches that is neither withheld nor
 * named here as reviewed, so a new credential is reviewed before it ships.
 */
// `key$` matches names ending in Key, such as a resetKey or a signingKey.
// `privateKey` and `apiKey` are named as well because they also appear
// mid-word, as in an apiKeyId or a privateKeyPem. A bare `key` would match
// words that are not credentials. A false match costs one entry in the
// reviewed list; a missed one ships a credential.
export const CREDENTIAL_SHAPED = /password|passphrase|privateKey|apiKey|secret|token|jwt|key$/i;

/**
 * Fields the pattern catches that have been looked at and are not
 * credentials. `forcePasswordReset` is one: an integer flag that a substring
 * rule would blank, replacing 0 with a truthy string.
 */
export const REVIEWED_NOT_CREDENTIALS = ['forcePasswordReset'] as const;

/** What stands in for a withheld credential, in both commands. */
export const TOKEN_PLACEHOLDER = '<redacted — pass --show-tokens>';

/** A copy of an identity payload with its credential fields blanked. */
export function redactIdentity(profile: Record<string, unknown>): Record<string, unknown> {
  const out = { ...profile };
  for (const field of IDENTITY_TOKEN_FIELDS) {
    if (out[field] !== null && out[field] !== undefined) out[field] = TOKEN_PLACEHOLDER;
  }
  return out;
}
