// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Ends a command without calling process.exit().
 *
 * An abrupt process.exit() while an HTTP request's handles are still being torn
 * down aborts the process on Windows — libuv trips
 * `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` and the shell sees
 * exit 127 instead of the intended code. That turns every "resource not found"
 * into a bogus exit status.
 *
 * Instead, set the exit code and unwind. index.ts catches CliExit and returns,
 * so Node exits on its own once the event loop drains. Undici's keep-alive
 * sockets are unref'd, so this does not delay exit.
 */
export class CliExit extends Error {
  constructor(public readonly code: number) {
    super(`Command exited with code ${code}`);
    this.name = 'CliExit';
  }
}

/**
 * A failure the CLI itself decides: a refused path, a wait that ran out, a job
 * that ended badly.
 *
 * Distinct from `ApiError`, which carries a response the platform sent or a
 * transport outcome. Nothing here came from the platform, so there is no
 * status to give it.
 */
export class CliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliError';
  }
}

export function fail(code = 1): never {
  process.exitCode = code;
  throw new CliExit(code);
}

export function succeed(): never {
  process.exitCode = 0;
  throw new CliExit(0);
}
