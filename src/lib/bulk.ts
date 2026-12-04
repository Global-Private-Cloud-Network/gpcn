// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { printSuccess, printError, printInfo, printWarn } from './output.js';
import { fail } from './exit.js';
import type { BulkSync, CustomImageBulkDeleteAccepted, Job } from '../api/contract.js';

/**
 * The three shapes the bulk endpoints answer with.
 *
 * There is no single convention, and reading the wrong field reports a
 * successful operation as having done nothing:
 *
 *  - `{ jobs }` — the asynchronous ones (VM and volume deletes, volume detach).
 *    Each entry carries a job to poll under `job`, and the row it acts on
 *    under `resource`.
 *  - `{ results, summary }` — the synchronous ones (power actions, resource
 *    group deletes, user role assignment). Per-item success with a reason.
 *  - `{ succeeded, failed }` — custom image and user delete.
 *
 * A fourth answers with no body at all — SSH key bulk delete returns success
 * and nothing else — which is why summarize takes a fallback count.
 */
export type BulkResponse = Partial<Omit<BulkSync, 'summary'>> & {
  summary?: Partial<BulkSync['summary']>;
} & { jobs?: { job?: Partial<Job> }[] } & Partial<Pick<CustomImageBulkDeleteAccepted, 'succeeded' | 'failed'>>;

interface BulkOutcome {
  succeeded: number;
  jobs: { job?: { id?: string }; resource?: { id?: string } }[];
  failures: { id: string; reason: string }[];
}

/**
 * Reads whichever shape came back into one outcome.
 *
 * `sentCount` is what the caller asked for. It is used only when the response
 * carries no per-item detail at all: the call succeeded, so everything sent
 * succeeded, and reporting "nothing was done" would be wrong.
 */
export function summarizeBulk(data: BulkResponse | undefined, sentCount?: number): BulkOutcome {
  const jobs = data?.jobs ?? [];
  // Read as the wire may leave each item, as the other two shapes are.
  const results: Partial<BulkSync['results'][number]>[] | undefined = data?.results;
  const fromResults = results?.filter((r) => r.success !== true) ?? [];

  const failures =
    fromResults.length > 0
      ? fromResults.map((r) => ({ id: String(r.id ?? '—'), reason: r.error ?? 'failed' }))
      : (data?.failed ?? []).map((f) => ({ id: f.id ?? '—', reason: f.reason ?? 'failed' }));

  let succeeded: number;
  if (data?.summary?.succeeded !== undefined) {
    succeeded = data.summary.succeeded;
  } else if (results) {
    succeeded = results.filter((r) => r.success === true).length;
  } else if (data?.succeeded !== undefined || jobs.length > 0) {
    // Some endpoints answer with both halves at once — sync successes in
    // `succeeded`, async ones as jobs — so the two are summed, not either/or.
    succeeded = (data?.succeeded?.length ?? 0) + jobs.length;
  } else {
    succeeded = sentCount ?? 0;
  }

  return { succeeded, jobs, failures };
}

/**
 * Reports a bulk outcome and fails the command on any partial failure.
 *
 * Partial success must not exit zero: a script that reads it as complete
 * success carries on with resources it never touched.
 */
export function reportBulk(
  data: BulkResponse | undefined,
  verb: string,
  noun = 'item',
  sentCount?: number,
  /**
   * `deferFail` reports the refusals but leaves the exit status to the caller.
   *
   * It exists for the power commands' `--wait`, where failing here would skip
   * the wait and leave the caller knowing nothing about the machines that did
   * accept. A caller that passes it must call `fail()` itself afterwards, or a
   * partial failure exits zero.
   */
  options: { deferFail?: boolean } = {},
): BulkOutcome {
  const outcome = summarizeBulk(data, sentCount);

  if (outcome.jobs.length > 0) {
    printSuccess(`${outcome.jobs.length} ${noun}(s) ${verb}.`);
    printInfo(`Jobs: ${outcome.jobs.map((j) => j.job?.id ?? '—').join(', ')}`);
  } else if (outcome.succeeded > 0) {
    printSuccess(`${outcome.succeeded} ${noun}(s) ${verb}.`);
  }

  if (outcome.failures.length > 0) {
    printWarn(`${outcome.failures.length} could not be ${verb}:`);
    for (const f of outcome.failures) printError(`  ${f.id}  ${f.reason}`);
    if (options.deferFail !== true) fail();
  }

  if (outcome.jobs.length === 0 && outcome.succeeded === 0) printInfo(`Nothing was ${verb}.`);
  return outcome;
}

/** The API caps every bulk body at 50 ids. */
export const BULK_MAX_IDS = 50;

/** Refuses a batch the API would reject, naming the cap rather than relaying a 400. */
export function assertBatchSize(ids: string[], noun: string): void {
  if (ids.length > BULK_MAX_IDS) {
    printError(`${ids.length} ${noun}s given; the API accepts at most ${BULK_MAX_IDS} per request.`);
    fail();
  }
}
