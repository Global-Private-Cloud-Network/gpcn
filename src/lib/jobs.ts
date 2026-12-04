// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import ora from 'ora';
import chalk from 'chalk';
import { post, ApiError } from '../api/client.js';
import { handleError } from './errors.js';
import { sleep } from './sleep.js';
import { printSuccess, printKeyValue, printInfo, printError } from './output.js';
import { CliError, fail } from './exit.js';
// bulk.ts imports only output.js and exit.js, so this adds no cycle.
import { BULK_MAX_IDS } from './bulk.js';
import type { Job as WireJob, JobsBatch } from '../api/contract.js';

/**
 * How long an id the batch endpoint has not answered for is given before it is
 * declared missing. See the note at its use in `waitForJobs`.
 */
const UNREGISTERED_GRACE_MS = 30_000;

/**
 * A job as the API answers for it, read as the wire may leave it.
 *
 * `outcome` is the only terminal signal: a job is over exactly when it carries
 * one, and it succeeded only when that one is `succeeded`. A `compensating`
 * stage is not an ending, since a job undoing its own steps is still running.
 * The resource id it carries is preferred after a wait, as the API's last word
 * on what the job produced.
 */
export type Job = Partial<WireJob>;

/**
 * Whether a job the API answered is the one a caller asked for.
 *
 * The API accepts an id in any case and answers with the id as it stores it,
 * in lower case, so an exact comparison calls an uppercase id missing.
 */
function sameId(wire: string | undefined, asked: string): boolean {
  return wire?.toLowerCase() === asked.toLowerCase();
}

/** A job has ended when it carries an outcome, whatever that outcome is. */
function isEnded(job: Job): boolean {
  return typeof job.outcome === 'string';
}

/**
 * The line an ended job that did not succeed is reported with.
 *
 * The reason is `failureReason` alone. The API writes `message` as a
 * generic sentence once a job ends, so offering it as the reason would read
 * "Job cancelled: Cancelled" at best.
 */
function endedLine(job: Job): string {
  return job.failureReason ? `Job ${job.outcome}: ${job.failureReason}` : `Job ${job.outcome}.`;
}

/**
 * One job’s status, or null when the endpoint does not answer for the id.
 *
 * An id in `notFound` is not only a typo: a job accepted seconds ago may not
 * be registered yet, and telling those two apart is a matter of how long it
 * stays unknown. So a miss comes back as null rather than as an error, and
 * the caller decides how long to keep looking before it gives up. That is
 * also why this reads the batch endpoint rather than the single-job one,
 * which answers a miss with a 404.
 */
export async function readJobStatus(jobId: string): Promise<Job | null> {
  const res = await post<Partial<JobsBatch>>('resource/jobs', { jobIds: [jobId] });
  return (res.data?.jobs ?? []).find((job) => sameId(job.id, jobId)) ?? null;
}

/**
 * Progress reporting for a job wait.
 *
 * An animated spinner is only meaningful on a terminal, and ora emits color
 * codes regardless of whether one is attached — which pollutes piped and CI
 * output. But suppressing it outright leaves `--wait` completely silent, so a
 * non-interactive run still gets plain start and finish lines, just without the
 * per-poll churn.
 */
export function createProgress(label: string, quiet: boolean) {
  if (quiet) {
    return { update: () => undefined, succeed: () => undefined, fail: () => undefined };
  }

  if (process.stdout.isTTY) {
    const spinner = ora(label).start();
    return {
      update: (text: string) => {
        spinner.text = text;
      },
      succeed: (text: string) => spinner.succeed(text),
      fail: (text: string) => spinner.fail(text),
    };
  }

  printInfo(`${label}...`);
  return {
    update: () => undefined,
    succeed: (text: string) => {
      printSuccess(text);
    },
    fail: (text: string) => {
      printError(text);
    },
  };
}

/**
 * Whether a failed poll is worth retrying rather than abandoning the wait.
 *
 * Network failures, server errors and a rate limit the client has already
 * waited on are momentary; a 4xx means this caller will never get an answer —
 * a revoked key, a deleted resource — so waiting longer changes nothing. A 429
 * that carries `retryAfterSeconds` is the second kind: the key is spent for
 * longer than the client will wait, so every poll until the deadline would get
 * the same refusal.
 */
export function isTransientPollError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 429) return err.retryAfterSeconds === undefined;
  return err.status === 0 || err.status === 408 || err.status >= 500;
}

export async function waitForJob(
  jobId: string,
  options: { timeout?: number; quiet?: boolean; unregisteredGraceMs?: number } = {},
): Promise<Job> {
  const timeoutSeconds = options.timeout ?? 900;
  const timeoutMs = timeoutSeconds * 1000;
  const unregisteredGraceMs = options.unregisteredGraceMs ?? UNREGISTERED_GRACE_MS;
  const start = Date.now();
  let firstMissedAt: number | undefined;
  let everSeen = false;
  const progress = createProgress(`Waiting for job ${chalk.dim(jobId)}`, options.quiet === true);

  while (true) {
    if (Date.now() - start > timeoutMs) {
      // A deadline shorter than the grace arrives first, so an id the
      // endpoint never answered for is not a job that has not finished, and
      // it is not provably missing either: a job accepted moments ago looks
      // the same from here. The message says what was observed, which is
      // true of both.
      if (firstMissedAt !== undefined && !everSeen) {
        progress.fail('Failed to poll job status.');
        throw new CliError(
          `Job ${jobId} was not seen within ${timeoutSeconds}s. It may not exist, or may not be registered yet.`,
        );
      }
      progress.fail('Timed out waiting for job.');
      throw new CliError(`Job ${jobId} did not complete within timeout.`);
    }

    let status: Job | null;
    try {
      status = await readJobStatus(jobId);
    } catch (err) {
      // A wait can run for fifteen minutes; one dropped connection in the
      // middle of it is not a reason to abandon a job that is still running.
      // Anything the caller cannot poll past — a revoked key, a job that is
      // gone — still fails immediately.
      if (!isTransientPollError(err)) {
        progress.fail('Failed to poll job status.');
        throw err;
      }
      progress.update(`Job ${chalk.dim(jobId)} — poll failed, retrying`);
      await sleep(3000);
      continue;
    }

    // The same bounded grace the batch wait gives an id the endpoint has
    // not registered yet, so the single-job path — which every `--wait` on a
    // one-resource command takes — does not refuse a job the platform has
    // accepted moments earlier. Long enough for the job to become readable,
    // short enough that a typo fails quickly rather than at the timeout.
    if (status === null) {
      firstMissedAt ??= Date.now();
      if (Date.now() - firstMissedAt < unregisteredGraceMs) {
        progress.update(`Job ${chalk.dim(jobId)} — not registered yet, retrying`);
        await sleep(3000);
        continue;
      }
      progress.fail('Failed to poll job status.');
      throw new CliError(`Job ${jobId} not found.`);
    }

    // Answered for, so a later gap starts its own grace. Left set, the first
    // miss decides the budget for the rest of the wait and a job briefly
    // unknown again is called a missing job on its first poll.
    everSeen = true;
    firstMissedAt = undefined;

    const pct = status.progress ?? 0;
    const stage = status.stage ?? 'running';
    progress.update(`Job ${chalk.dim(jobId)} — ${stage} (${pct}%)`);

    // Poll on the outcome, not on the stage reading `completed`: a failed or
    // cancelled job never reaches that stage, so waiting for it hangs until the
    // timeout instead of reporting the failure. Every ending carries an
    // outcome, and only `succeeded` is a success.
    if (isEnded(status)) {
      if (status.outcome !== 'succeeded') {
        // Thrown with the line the spinner closed on, so the caller's
        // handleError prints the same sentence; under --quiet it is the only one.
        const line = endedLine(status);
        progress.fail(line);
        throw new CliError(line);
      }
      progress.succeed('Job completed.');
      return status;
    }

    await sleep(3000);
  }
}

export async function watchJob(jobId: string, timeout = 900): Promise<void> {
  try {
    const status = await waitForJob(jobId, { timeout });
    printKeyValue({
      'Job ID': status.id ?? jobId,
      Resource: status.resourceName ?? status.resourceId ?? '—',
      Operation: status.operation ?? '—',
      Stage: status.stage ?? '—',
      Outcome: status.outcome ?? '—',
      Progress: `${status.progress ?? 100}%`,
      Message: status.message ?? '—',
      'Failure reason': status.failureReason ?? '—',
    });
  } catch (err) {
    handleError(err);
  }
}

export async function maybeWait(
  jobId: string | undefined,
  wait: boolean,
  timeout: number,
  quiet = false,
): Promise<void> {
  if (!jobId) {
    // Asked to wait, returning quietly here would report the work finished
    // the moment it was accepted, and a moved key in the accepted response
    // then reads as a clean run that left resources behind.
    if (wait) {
      printError('The platform accepted the request without naming a job, so --wait cannot follow it.');
      fail();
    }
    return;
  }
  if (!wait) {
    if (!quiet) printSuccess(`Job started: ${jobId}  (use 'gpcn job watch ${jobId}' to track)`);
    return;
  }
  await waitForJob(jobId, { timeout, quiet });
}

/**
 * maybeWait for a create: reports the job, or waits for it and returns the ID
 * of the resource it produced.
 *
 * The create's answer already carries the row's id, which is what a caller
 * prints without --wait. After a wait the job's own resourceId is preferred,
 * as the API's last word on what it produced, so this returns nothing when it
 * did not wait.
 */
export async function followJob(
  jobId: string | undefined,
  wait: boolean,
  timeout: number,
  quiet = false,
): Promise<string | undefined> {
  if (!jobId) {
    // Refused for the reason given on maybeWait.
    if (wait) {
      printError('The platform accepted the request without naming a job, so --wait cannot follow it.');
      fail();
    }
    return undefined;
  }
  if (!wait) {
    await maybeWait(jobId, false, timeout, quiet);
    return undefined;
  }
  const status = await waitForJob(jobId, { timeout, quiet });
  return status.resourceId ?? undefined;
}

/**
 * How a failed outcome is announced.
 *
 * An id the endpoint never answered for is not a job that failed: the
 * reason it carries says it may simply not be registered yet, and 'failed'
 * in front of that asserts what the hedge declines to. Four callers print
 * this line, so it lives here and they all call it rather than each wording
 * it for itself.
 */
export function outcomeLine(subject: string, outcome: JobOutcome | undefined): string {
  if (outcome?.neverSeen === true) return `${subject} not seen: ${outcome.reason ?? 'Unknown error'}`;
  const ended = `${subject} ${outcome?.outcome ?? 'failed'}`;
  return outcome?.reason ? `${ended}: ${outcome.reason}` : `${ended}.`;
}

interface JobOutcome {
  jobId: string;
  ok: boolean;
  /**
   * How the job ended, when it was seen to end. Absent for a job the wait
   * gave up on or never found, which are failures of the wait and read as
   * `failed`.
   */
  outcome?: string;
  reason?: string;
  /**
   * The endpoint never answered for this id at all, as opposed to
   * answering and never reaching a terminal state. The two read the same
   * from here when the deadline is shorter than the grace, so the caller
   * is told which one it has rather than left to parse the reason.
   */
  neverSeen?: boolean;
  /** What a completed job produced, when the job names it. */
  resourceId?: string;
}

/**
 * Status for several jobs in one request.
 *
 * The endpoint takes up to 100 ids, so a batch never needs more than one call —
 * the largest thing that fans out is a ten-instance VM create.
 *
 * Unlike the single-job reader this does not throw on an id the API does not
 * know: a batch may contain one bad id among nine good ones, and the caller
 * reports per job.
 */
async function getJobStatuses(jobIds: string[]): Promise<Job[]> {
  // Chunked, because the endpoint refuses the whole body above its cap. A
  // refusal is not transient, so an unchunked poll would end the wait and exit
  // 1 *after* every delete had already been issued, leaving an unknown number
  // of teardowns unwatched. The chunk is BULK_MAX_IDS, the bulk bodies' 50,
  // which sits inside the endpoint's 100.
  //
  // The cap is on the poll, not on the work: the deletes are separate requests
  // and are not capped, so refusing the id list up front would turn away work
  // the API would happily accept. Chunking here covers every caller at once.
  const out: Job[] = [];
  for (let i = 0; i < jobIds.length; i += BULK_MAX_IDS) {
    const slice = jobIds.slice(i, i + BULK_MAX_IDS);
    const res = await post<Partial<JobsBatch>>('resource/jobs', { jobIds: slice });
    out.push(...(res.data?.jobs ?? []));
  }
  return out;
}

/**
 * Waits for every job in a batch and reports each one separately.
 *
 * This does not throw when a job fails. A create that fans out to several jobs
 * can half-succeed, and the caller needs the whole picture to report it — so
 * failures come back as outcomes and only the caller decides the exit status.
 */
export async function waitForJobs(
  jobIds: string[],
  options: { timeout?: number; quiet?: boolean; unregisteredGraceMs?: number } = {},
): Promise<JobOutcome[]> {
  const timeoutSeconds = options.timeout ?? 900;
  const timeoutMs = timeoutSeconds * 1000;
  const unregisteredGraceMs = options.unregisteredGraceMs ?? UNREGISTERED_GRACE_MS;
  const start = Date.now();
  // A single job reads the way the single-job wait does. `vm create` comes
  // through here with one job as often as with ten.
  const single = jobIds.length === 1;
  const progress = createProgress(
    single ? `Waiting for job ${chalk.dim(jobIds[0])}` : `Waiting for ${jobIds.length} jobs`,
    options.quiet === true,
  );

  const outcomes = new Map<string, JobOutcome>();
  /** When an id was first missing from a batch answer, for the grace below. */
  const firstMissedAt = new Map<string, number>();
  /** Ids the endpoint has answered for at least once, across the whole wait. */
  const everSeen = new Set<string>();
  const pending = new Set(jobIds);

  const done = () => {
    if (single) {
      const outcome = outcomes.get(jobIds[0]);
      if (outcome?.ok) return 'Job completed.';
      return outcomeLine('Job', outcome);
    }
    const failed = [...outcomes.values()].filter((o) => !o.ok).length;
    const ok = outcomes.size - failed;
    return `${ok} of ${jobIds.length} jobs completed${failed > 0 ? `, ${failed} failed` : ''}.`;
  };

  while (pending.size > 0) {
    if (Date.now() - start > timeoutMs) {
      // Everything still running is reported as a failure of the wait, not of
      // the job — it may yet finish, but this command cannot claim it did.
      //
      // An id the endpoint never answered for at all is a different thing,
      // and says so. With a --timeout shorter than the grace the deadline
      // arrives first, and reporting a wrong id as a job that has not
      // finished is the opposite of failing quickly on one that does not
      // exist.
      for (const jobId of pending) {
        const neverSeen = firstMissedAt.has(jobId) && !everSeen.has(jobId);
        outcomes.set(jobId, {
          jobId,
          ok: false,
          // Present only when it is true, so the ordinary timeout outcome
          // keeps the shape callers already compare against.
          ...(neverSeen ? { neverSeen: true } : {}),
          // Not "job not found": with a deadline shorter than the grace, a
          // job accepted moments ago is indistinguishable from one that does
          // not exist, so the reason says what was observed instead.
          reason: neverSeen
            ? `was not seen within ${timeoutSeconds}s, so it may not exist or may not be registered yet`
            : 'did not complete within timeout',
        });
      }
      progress.fail(done());
      return jobIds.map((id) => outcomes.get(id)!);
    }

    let statuses: Job[];
    try {
      statuses = await getJobStatuses([...pending]);
    } catch (err) {
      if (!isTransientPollError(err)) {
        progress.fail('Failed to poll job status.');
        throw err;
      }
      progress.update('Poll failed, retrying');
      await sleep(3000);
      continue;
    }

    const now = Date.now();
    const seen = new Set<string>();
    for (const status of statuses) {
      // Keyed by the id as the caller gave it, since the wire may answer with
      // it in another case.
      const jobId = [...pending].find((asked) => sameId(status.id, asked));
      if (!jobId) continue;
      seen.add(jobId);
      everSeen.add(jobId);
      // Each gap gets its own grace. Left in place, the first miss decides
      // the budget for the rest of the wait and a later gap — the job briefly
      // unknown again — is called a missing job at once.
      firstMissedAt.delete(jobId);

      // Same reading as the single-job wait: over when it carries an outcome,
      // a success only when that outcome is `succeeded`.
      if (!isEnded(status)) continue;

      pending.delete(jobId);
      if (status.outcome !== 'succeeded') {
        outcomes.set(jobId, {
          jobId,
          ok: false,
          ...(status.outcome ? { outcome: status.outcome } : {}),
          ...(status.failureReason ? { reason: status.failureReason } : {}),
        });
      } else {
        outcomes.set(
          jobId,
          status.resourceId ? { jobId, ok: true, resourceId: status.resourceId } : { jobId, ok: true },
        );
      }
    }

    // An id the endpoint does not answer for gets a short grace before it is
    // declared missing, rather than being failed on the first poll.
    //
    // Whether that window exists is not settled: the job should be readable
    // as soon as its id is returned, but between a 202 and the job first
    // appearing a read may not see the work yet. The cost is asymmetric:
    // declaring a healthy create failed sends someone to tear down a resource
    // that is building, while waiting a few seconds on a mistyped id costs only
    // those seconds.
    //
    // So: a bounded grace. Long enough for the job to become readable, short
    // enough that a wrong id fails quickly rather than at the timeout.
    for (const jobId of [...pending]) {
      if (!seen.has(jobId)) {
        const missedSince = firstMissedAt.get(jobId) ?? now;
        firstMissedAt.set(jobId, missedSince);
        if (now - missedSince < unregisteredGraceMs) continue;
        pending.delete(jobId);
        outcomes.set(jobId, { jobId, ok: false, reason: 'job not found' });
      }
    }

    // Forked the way the opening label and the closing line already are. One
    // job has no "n of m" to report, and `vm create --wait` reaches this batch
    // wait directly for a single machine, so it shows the stage and
    // percentage the single-job wait shows.
    if (single) {
      const status = statuses.find((s) => sameId(s.id, jobIds[0]));
      const pct = status?.progress ?? 0;
      const stage = status?.stage ?? 'running';
      progress.update(`Job ${chalk.dim(jobIds[0])} — ${stage} (${pct}%)`);
    } else {
      const finishedCount = outcomes.size;
      progress.update(`Waiting for jobs — ${finishedCount} of ${jobIds.length} finished`);
    }

    if (pending.size === 0) break;
    await sleep(3000);
  }

  const results = jobIds.map((id) => outcomes.get(id)!);
  if (results.some((o) => !o.ok)) {
    progress.fail(done());
  } else {
    progress.succeed(done());
  }
  return results;
}

/**
 * The batch form of maybeWait: reports and waits on every job a call started.
 *
 * A VM create with --count returns one job per instance. Following only the
 * first one hides the others entirely — the command would exit zero while an
 * instance failed to build, which is exactly what a script reads as success.
 */
export async function maybeWaitAll(
  jobIds: (string | undefined)[],
  wait: boolean,
  timeout: number,
  quiet = false,
): Promise<void> {
  const ids = jobIds.filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (ids.length === 0) {
    // Refused for the reason given on maybeWait.
    if (wait) {
      printError('The platform accepted the request without naming a job, so --wait cannot follow it.');
      fail();
    }
    return;
  }
  if (ids.length === 1) return maybeWait(ids[0], wait, timeout, quiet);

  if (!wait) {
    if (!quiet) {
      printSuccess(`${ids.length} jobs started:`);
      for (const id of ids) printInfo(`  ${id}`);
      printInfo(`Track any of them with 'gpcn job watch <job-id>'.`);
    }
    return;
  }

  const outcomes = await waitForJobs(ids, { timeout, quiet });
  const failures = outcomes.filter((o) => !o.ok);
  if (failures.length === 0) return;

  // stderr, so this reaches the operator without corrupting a JSON document on
  // stdout.
  for (const failure of failures) {
    printError(outcomeLine(`Job ${failure.jobId}`, failure));
  }
  fail();
}

/**
 * Every job id a 202 carries, in order.
 *
 * Two shapes exist: `{ job }` from a single dispatch, and `{ jobs: [{ job }] }`
 * from anything that fans out. The single one is read first.
 */
export function collectJobIds(
  data: { job?: { id?: string }; jobs?: { job?: { id?: string } }[] } | undefined,
): string[] {
  if (typeof data?.job?.id === 'string') return [data.job.id];
  return (data?.jobs ?? []).map((entry) => entry.job?.id).filter((id): id is string => typeof id === 'string');
}
