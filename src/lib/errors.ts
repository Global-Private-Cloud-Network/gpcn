// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { ApiError } from '../api/client.js';
import { hintForErrorCode } from './errorHints.js';
import { CliExit, fail } from './exit.js';
import { printError, printWarn } from './output.js';

/**
 * The API's own code for an error, when it adds something the message does not.
 *
 * Error bodies carry `error.code`, and two kinds of value turn up there. Some
 * are machine codes in SCREAMING_SNAKE — `VPC_NOT_EMPTY` — which say something
 * the sentence does not. Some are also
 * branched on: `VPC_NOT_EMPTY` decides how a refused delete is explained.
 * The rest are human phrases — `Resource Not Found` — which only restate the
 * message.
 *
 * The test is the shape, because that is what separates the two: upper case,
 * digits and underscores, at least two characters.
 */
export function machineErrorCode(details: unknown): string | undefined {
  const code = (details as { error?: { code?: unknown } } | undefined)?.error?.code;
  if (typeof code !== 'string') return undefined;
  return /^[A-Z][A-Z0-9_]+$/.test(code) ? code : undefined;
}

/**
 * Field names whose values are never worth printing, wherever they sit in a body.
 *
 * `psk` and `preSharedKey` are here because GPCN_DEBUG prints whatever an
 * error carries and the conformance harness keeps that output in a log. The
 * API's validation errors carry only a path and a message today, so the key is
 * not echoed back, and a redactor that depends on that staying true is one API
 * change from leaking the one value the platform never shows again.
 */
const SECRET_FIELD =
  /password|passphrase|privateKey|secret|token|jwt|apiKey|preSharedKey|userData|firstBootScript|^psk$|^key$/i;

/**
 * A copy of an error body with every secret-shaped field blanked.
 *
 * `GPCN_DEBUG` prints the whole error body, and the conformance harness keeps
 * that output in its logs. A validation error that echoes the request
 * would put a `vm create --password` into a file that outlives the run. The
 * body is walked rather than pattern-matched on text, so a secret is caught by
 * where it sits, not by what it happens to look like.
 */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value === null || typeof value !== 'object') return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SECRET_FIELD.test(k) && v !== null && v !== undefined ? '[redacted]' : redactSecrets(v);
  }
  return out;
}

/**
 * How an error reads to the operator: the message, and the machine code the
 * API sent with it.
 *
 * Shared, because a command that catches an error itself — a batch, where one
 * machine refusing is not the command failing — would otherwise format it by
 * hand and drop the code, so the same refusal would read differently
 * depending on how many arguments it was given.
 */
export function describeApiError(err: unknown): string {
  if (err instanceof ApiError) {
    const code = machineErrorCode(err.details);
    return code ? `${err.message} (${code})` : err.message;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The debug dump that goes with it, when GPCN_DEBUG is set. */
export function dumpErrorDetails(err: unknown): void {
  if (!(err instanceof ApiError)) return;
  if (process.env.GPCN_DEBUG && err.details) {
    // A body that is only text has no fields to redact by, so its size is all
    // that is printed: an intermediary's error page can quote the request.
    console.error(
      typeof err.details === 'string'
        ? `The error body is not a JSON object (${err.details.length} characters), so it is not printed.`
        : JSON.stringify(redactSecrets(err.details), null, 2),
    );
  }
}

/**
 * Reports one refusal without ending the command: the lines `handleError`
 * prints, under the caller's prefix, and no exit.
 *
 * A batch keeps going when one item is refused, so it cannot end through
 * `handleError`, and each item's refusal still reads the way a single one
 * does: the message and code, the hint that clears it, and the debug dump.
 */
export function refuse(prefix: string, err: unknown): void {
  printError(`${prefix}: ${describeApiError(err)}`);
  if (err instanceof ApiError) {
    const hint = hintForErrorCode(machineErrorCode(err.details), err.details);
    if (hint) printWarn(hint);
  }
  dumpErrorDetails(err);
}

export function handleError(err: unknown): never {
  // fail() unwinds by throwing, and command actions funnel everything through
  // here; without this the unwind would be reported as an error to the user.
  if (err instanceof CliExit) throw err;

  printError(describeApiError(err));
  // Under the refusal, not inside it: the API owns its sentence, and this adds
  // the command that clears it where one exists.
  // The details go through as well as the code: one code can answer more than
  // one refusal, and then only the details say which sentence fits.
  const hint = err instanceof ApiError ? hintForErrorCode(machineErrorCode(err.details), err.details) : undefined;
  // stderr, with the refusal it belongs to. `printInfo` writes to stdout, which
  // under `--output json` is the document, so a hint there is a line no JSON
  // parser accepts on the one path that most needs to stay machine-readable.
  if (hint) printWarn(hint);
  dumpErrorDetails(err);
  fail();
}
