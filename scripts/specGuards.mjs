// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * What must not reach the committed spec, as two questions with plain answers.
 *
 * Kept apart from `refresh-spec.mjs` so they can be exercised against
 * fixtures. That script decides its URL, fetches, and writes, all at module
 * scope, so nothing there can reach these two rules without going to the
 * network, and they are the rules that decide whether a pre-release document
 * is safe to commit.
 * The same shape as `conformanceLib.mjs`, and for the same reason.
 */

/**
 * The source host if it still appears in the document, or null.
 *
 * Scrubbing the `servers` key covers where a host is meant to sit. It says
 * nothing about one in an example, a description or a callback URL, and this
 * repository is public. Compared on the hostname alone and without case,
 * because a port or a capital is the same leak spelled differently.
 *
 * Production is exempt: the scrubbed `servers` entry carries the production
 * host by design, so an explicit production URL would otherwise trip its own
 * check.
 */
export function hostResidue(serialized, sourceUrl, productionBase) {
  const sourceHost = new URL(sourceUrl).hostname.toLowerCase();
  if (sourceHost === new URL(productionBase).hostname.toLowerCase()) return null;
  return serialized.toLowerCase().includes(sourceHost) ? sourceHost : null;
}

/**
 * Every internal tag band the document declares, wherever it declares one.
 *
 * The whole document is walked, not only `paths`, `webhooks`, `tags` and
 * `x-tagGroups`, because a band can also sit on an operation under another
 * operation's `callbacks` or under a `components.pathItems` entry. Both
 * meanings of `tags` count: a list of names on an operation, and a list of
 * objects at the top level.
 *
 * Sample values are skipped. `example`, `examples`, `default` and `enum` hold
 * what a caller might send, not what the API declares, so a band named in
 * one does not block a refresh.
 */
/** Keys whose subtrees hold what a caller might send, not what the API declares. */
const SAMPLE_KEYS = new Set(['example', 'examples', 'default', 'enum']);

/**
 * A tag of the shape `Section - Name`, unless the section is the one customers
 * see. It fails closed: a new customer section with a dash is refused until it
 * is named here.
 */
const INTERNAL_TAG = /^(?!Authentication - ).+ - /;

export function internalTags(spec) {
  const declared = [];
  const seen = new Set();
  const walk = (node) => {
    if (node === null || typeof node !== 'object') return;
    // Cycles are not valid JSON, but this also runs against objects a test
    // builds by hand, and a walk that revisits is cheaper than one that hangs.
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (SAMPLE_KEYS.has(key)) continue;
      if ((key === 'tags' || key === 'x-tagGroups') && Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string') declared.push(entry);
          else if (entry !== null && typeof entry === 'object') {
            if (typeof entry.name === 'string') declared.push(entry.name);
            if (Array.isArray(entry.tags)) for (const t of entry.tags) if (typeof t === 'string') declared.push(t);
          }
        }
      }
      walk(value);
    }
  };
  walk(spec);
  return [...new Set(declared)].filter((t) => INTERNAL_TAG.test(t)).sort();
}

/**
 * What may be written down as the source of a fetched spec.
 *
 * Origin and path, never the whole URL. A production URL reaches `FETCHED.md`,
 * and a URL carries credentials in its userinfo and a token in its query,
 * neither of which belongs in a committed file.
 *
 * Here rather than inline in `refresh-spec.mjs` for the reason the other two
 * rules are: that script decides its URL, fetches and writes at module
 * scope, so nothing inline can be reached without going to the network.
 */
export function recordedSource(url) {
  const parsed = new URL(url);
  return parsed.origin + parsed.pathname;
}
