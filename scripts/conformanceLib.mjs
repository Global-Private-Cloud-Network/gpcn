// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * The conformance harness's pure helpers, so they can be tested.
 *
 * They live beside the harness rather than in `src/`: `tsconfig` compiles
 * `src/**` and `package.json` publishes `dist`, so anything moved there would
 * ship to customers as dead code. `scripts/` is in neither.
 *
 * They are not in `conformance.mjs` itself because importing that file runs
 * it — it parses argv, creates a key directory and spawns the CLI, all at
 * module scope.
 */

const ESC = String.fromCharCode(27);

/** Removes SGR escapes, so a colored line can still be parsed. */
export function stripAnsi(s) {
  return s.replace(new RegExp(`${ESC}\\[[0-9;]*m`, 'g'), '');
}

/**
 * Whether one invocation counts as a pass.
 *
 * `status` is null when the process never ran or was killed — a missing
 * binary, a spawn failure, a timeout. Compared to 0, it would make an
 * `expectFail` case score as a pass, so the checks that exist to prove a
 * refusal actually happens would be the ones most likely to report success
 * for a run that never started. A run with no exit status is a failure either
 * way.
 */
export function scoreRun(status, expectFail) {
  if (typeof status !== 'number') return false;
  return expectFail ? status !== 0 : status === 0;
}

/** A UUID, a resource this run named, an address, a number or a path. */
function isArgumentValue(token) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(token)) return true;
  if (token.startsWith('clicheck-')) return true;
  if (token.includes('@') || token.includes('/') || token.includes('.')) return true;
  if (/^\d/.test(token)) return true;
  return false;
}

/**
 * The command a call names, without its arguments.
 *
 * Everything up to the first flag or argument value, keeping every level —
 * `vpc nsg rule add` is four deep. Keeping the first three non-flag tokens
 * would both truncate that and swallow ids and flag values, so the number
 * printed as `distinct commands` would count argument combinations and
 * overstate how much of the CLI a run had covered.
 *
 * A heuristic, not the command tree: an id is recognized as a UUID, as a name
 * carrying the run tag, or by shape. It does not cover a bare tenant-supplied
 * or literal name — an SSH key called "Jane D - SSH Key", a role called
 * "tenant-user", the deliberately unknown machine name — so those three calls
 * give cli() an explicit `path` instead of asking this to guess. Conservative
 * on purpose otherwise: a token it fails to recognize as a value is kept,
 * which overstates one path rather than silently merging two commands.
 */
export function commandPath(args) {
  const parts = [];
  for (const a of args) {
    if (a.startsWith('-')) break;
    if (isArgumentValue(a)) break;
    parts.push(a);
  }
  return parts.join(' ');
}

/**
 * The first job an audit-log page names, or undefined when none does.
 *
 * Takes what `audit-log events --output json` printed: an array of events, an
 * object holding them under `data`, or null when the command failed. An event
 * carries its job id at `context.jobId`, not at the top level, and most events
 * name no job, so the rows without one are skipped.
 */
export function firstJobId(document) {
  const rows = Array.isArray(document) ? document : (document?.data ?? []);
  for (const row of rows) {
    const jobId = row?.context?.jobId;
    if (typeof jobId === 'string' && jobId !== '') return jobId;
  }
  return undefined;
}
