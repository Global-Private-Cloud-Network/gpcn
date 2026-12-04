// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { isTransientPollError } from './jobs.js';
import { sleep } from './sleep.js';

/**
 * Reads until a value settles, the deadline passes, or a read fails for good.
 *
 * The first read goes out at once. After a read that has not settled, a
 * deadline already passed answers `undefined`; otherwise the loop waits
 * `intervalMs` and reads again, so a wait that began before the deadline is
 * still followed by its read. A read that
 * fails the way a poll can recover from (a dropped connection, a timeout, a
 * short rate limit, a server error) is reported to `onTransient` and retried after
 * the interval, because a wait that ends on one blip abandons work that was
 * proceeding normally. Any other failure is rethrown at once: a 403 will not
 * become a 200 by asking again.
 *
 * What a settled value means, and what to print, stays with the caller.
 */
export async function pollUntil<T>(
  read: () => Promise<T>,
  settled: (value: T) => boolean,
  opts: { intervalMs: number; deadline: number; onTransient?: (err: unknown) => void },
): Promise<T | undefined> {
  for (;;) {
    let value: T | undefined;
    let answered = false;
    try {
      value = await read();
      answered = true;
    } catch (err) {
      if (!isTransientPollError(err)) throw err;
      opts.onTransient?.(err);
    }
    if (answered && settled(value as T)) return value;
    if (Date.now() >= opts.deadline) return undefined;
    await sleep(opts.intervalMs);
  }
}
