// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { get } from '../api/client.js';
import { printError, printWarn } from './output.js';
import { createProgress, isTransientPollError, outcomeLine, waitForJobs } from './jobs.js';
import { sleep } from './sleep.js';
import { fail } from './exit.js';
import { describeApiError } from './errors.js';
import type { VmDetail } from '../api/contract.js';

/**
 * Waiting for a VM to be usable, not just for its create job.
 *
 * A create's job can end before the machine is Running, so the wait reads the
 * machine. Until it is up, the VM refuses anything else done to it — attaching
 * an interface fails with the machine still building — so a script that runs
 * `vm create --wait` and then acts on the VM needs the wait to cover the build
 * too.
 */

/** Statuses a VM being built will never leave for Running. */
const GONE = new Set(['Deleting', 'Destroyed']);

/**
 * Statuses that mean a machine is powered off.
 *
 * A stop reads `Running` and then `Shutoff` about 19 seconds later, with no
 * intermediate state exposed. `Stopped` is accepted as well because it is the
 * word a person reaches for, and a wait that hangs on a synonym is worse than
 * one that takes both.
 */
const POWERED_OFF = ['Shutoff', 'Stopped'];

/**
 * Where a machine settles when it is up: `Running`, or `Rescue` when it is
 * running its rescue or installer image.
 *
 * `Rescue` is a settled platform status, not a transitional one — a VM created
 * from an ISO image ends its build there by design, and a machine rescued on
 * purpose reports it for as long as it stays rescued. Waiting only for
 * `Running` would make `vm create --wait` on an ISO image and `vm restart
 * --wait` on a rescued machine run out the whole timeout and then fail a VM
 * that was doing exactly what it should. `Rescuing` and `Unrescuing` stay out:
 * those are transitional and correctly keep the wait going.
 */
const UP = ['Running', 'Rescue'];

/**
 * How long a restart has to be seen leaving Running before the wait gives up
 * on observing it.
 *
 * A restart reads `Shutoff` within about 7 seconds and `Running` again about 21
 * seconds in, so a 5-second poll catches a window roughly 14 seconds wide. A
 * faster host could close it, and a restart that worked must not be reported as
 * a failure, so this bounds the looking rather than the operation.
 */
const DEPARTURE_GRACE_MS = 60_000;

/**
 * How long a VM may read `Error` before the wait believes it.
 *
 * The platform reports a state it has no name for as `Error`, and
 * some of those are ordinary steps early in a build. Failing on the first
 * sighting would fail builds that are fine. A machine that has really failed
 * stays in `Error`.
 */
const ERROR_GRACE_MS = 60_000;

const POLL_MS = 5000;

/** Where a VM is read, unless the caller names another endpoint. */
const defaultReadPath = (id: string): string => `resource/virtual-machines/${id}`;

interface VmReadiness {
  vmId: string;
  name?: string;
  ok: boolean;
  /** The last status seen, whatever the outcome. */
  status?: string;
  reason?: string;
  /**
   * Set when the wait succeeded without ever observing the change it was
   * waiting for. Only a restart can produce it, and it is a warning rather
   * than a failure: the machine is where it should be, and the CLI simply
   * cannot say the reboot happened.
   */
  unobserved?: boolean;
}

/** What the wait reads off each poll of a machine. */
type VmState = Partial<Pick<VmDetail, 'name' | 'status'>>;

interface VmStateWaitOptions {
  timeout: number;
  quiet?: boolean;
  pollMs?: number;
  errorGraceMs?: number;
  /** Statuses that end the wait successfully. Defaults to `Running`. */
  targets?: string[];
  /** How the wait describes itself, e.g. `Running` or `powered off`. */
  label?: string;
  /**
   * Whether the machine must be seen away from its target before a target
   * reading counts.
   *
   * `vm restart` ends where it began, so a wait that only looks for `Running`
   * is satisfied by the first poll, before the reboot has even begun. The
   * departure is the only signal the API offers — the power endpoints return
   * `data: null`, so there is no job to follow.
   */
  requireDeparture?: boolean;
  departureGraceMs?: number;
  /** Where one machine is read. Defaults to the VM endpoint. */
  readPath?: (id: string) => string;
  /** What the messages call one machine. Defaults to `VM`. */
  noun?: string;
}

/**
 * Polls each VM until it reaches one of the target statuses, reporting each
 * one separately.
 *
 * Like the batch job wait, this does not throw for a VM that fails: a --count
 * create can half-succeed, and only the caller decides the exit status.
 */
async function waitForVmsState(vmIds: string[], options: VmStateWaitOptions): Promise<VmReadiness[]> {
  const deadline = Date.now() + options.timeout * 1000;
  const pollMs = options.pollMs ?? POLL_MS;
  const errorGraceMs = options.errorGraceMs ?? ERROR_GRACE_MS;
  const targets = new Set(options.targets ?? ['Running']);
  const label = options.label ?? 'Running';
  const requireDeparture = options.requireDeparture === true;
  const departureGraceMs = options.departureGraceMs ?? DEPARTURE_GRACE_MS;
  const startedAt = Date.now();
  const readPath = options.readPath ?? defaultReadPath;
  const one = options.noun ?? 'VM';
  const noun = vmIds.length === 1 ? one : `${vmIds.length} ${one}s`;
  const progress = createProgress(`Waiting for ${noun} to reach ${label}`, options.quiet === true);

  const outcomes = new Map<string, VmReadiness>();
  const last = new Map<string, VmState>();
  const errorSince = new Map<string, number>();
  const departed = new Set<string>();
  const pending = new Set(vmIds);

  while (pending.size > 0) {
    if (Date.now() > deadline) {
      for (const vmId of pending) {
        const seen = last.get(vmId);
        // A restart ends where it began. If the machine is sitting at its
        // target and the wait simply never caught it away, the reboot is not a
        // failure: say the change was not observed. Failing here fails a
        // restart that worked, which a --timeout shorter than the departure
        // grace otherwise does. Clamping the grace to the timeout does not
        // close it, because the grace is only sampled on a poll boundary and
        // can land in the gap between two polls.
        if (requireDeparture && seen?.status !== undefined && targets.has(seen.status)) {
          outcomes.set(vmId, {
            vmId,
            name: seen.name,
            ok: true,
            status: seen.status,
            unobserved: true,
            reason: `stayed ${seen.status} throughout, so the restart itself was not observed`,
          });
          continue;
        }
        outcomes.set(vmId, {
          vmId,
          name: seen?.name,
          ok: false,
          status: seen?.status,
          reason: `still ${seen?.status ?? 'not reporting a status'} when the wait timed out`,
        });
      }
      break;
    }

    // Each machine is read on its own. Under one Promise.all a single
    // non-transient rejection — a 404 on one machine of a batch — rejects the
    // whole round and is re-thrown, discarding outcomes already settled for
    // every other machine and reporting an error that never names the one that
    // could not be read.
    const roundIds = [...pending];
    const settled = await Promise.allSettled(
      roundIds.map(async (vmId): Promise<[string, VmState]> => {
        const res = await get<VmState>(readPath(vmId));
        return [vmId, res.data ?? {}];
      }),
    );
    const states: [string, VmState][] = [];
    const unreadable: { vmId: string; err: unknown }[] = [];
    for (const [i, result] of settled.entries()) {
      if (result.status === 'fulfilled') states.push(result.value);
      else if (!isTransientPollError(result.reason)) unreadable.push({ vmId: roundIds[i], err: result.reason });
    }

    // Fail fast only while nothing has settled and nothing could be read: a
    // revoked key or a wrong host, where there is no per-machine story to
    // tell. Once any machine has an outcome, an unreadable one is that
    // machine's outcome and the rest of the batch runs to its own conclusion.
    // The `outcomes.size === 0` half is load-bearing: the obvious carve-out
    // "throw when every pending machine failed" is wrong, because
    // `pending` shrinks as machines settle, so once the laggard is the only id
    // left the round throws again.
    if (outcomes.size === 0 && unreadable.length === roundIds.length) {
      progress.fail(`Failed to read ${one} status.`);
      throw unreadable[0].err;
    }

    for (const { vmId, err } of unreadable) {
      pending.delete(vmId);
      const seen = last.get(vmId);
      outcomes.set(vmId, {
        vmId,
        name: seen?.name,
        ok: false,
        status: seen?.status,
        reason: `could not be read (${describeApiError(err)})`,
      });
    }

    if (states.length === 0) {
      if (pending.size === 0) break;
      progress.update('Status read failed, retrying');
      await sleep(pollMs);
      continue;
    }

    const now = Date.now();
    for (const [vmId, state] of states) {
      last.set(vmId, state);
      const status = state.status;
      const atTarget = status !== undefined && targets.has(status);

      if (atTarget && (!requireDeparture || departed.has(vmId))) {
        pending.delete(vmId);
        outcomes.set(vmId, { vmId, name: state.name, ok: true, status });
      } else if (atTarget && now - startedAt >= departureGraceMs) {
        // It never left, so the change was not observed. The machine is where
        // it should be, and failing here would fail a restart that worked.
        pending.delete(vmId);
        outcomes.set(vmId, {
          vmId,
          name: state.name,
          ok: true,
          status,
          unobserved: true,
          reason: `stayed ${status} throughout, so the restart itself was not observed`,
        });
      } else if (atTarget) {
        // Still at the target and the grace has not run out: keep looking.
        errorSince.delete(vmId);
      } else if (status !== undefined && GONE.has(status)) {
        pending.delete(vmId);
        outcomes.set(vmId, { vmId, name: state.name, ok: false, status, reason: `went to ${status}` });
      } else if (status === 'Error') {
        const since = errorSince.get(vmId) ?? now;
        errorSince.set(vmId, since);
        if (now - since >= errorGraceMs) {
          pending.delete(vmId);
          outcomes.set(vmId, { vmId, name: state.name, ok: false, status, reason: 'reported Error' });
        }
      } else {
        // Away from the target: for a restart this is the departure the wait
        // needs to see. Also out of Error again, so that reading was a step.
        departed.add(vmId);
        errorSince.delete(vmId);
      }
    }

    const statuses = [...pending].map((id) => last.get(id)?.status ?? '…');
    progress.update(
      `Waiting for ${noun} to reach ${label} — ${outcomes.size} of ${vmIds.length} settled` +
        (statuses.length > 0 ? ` (${[...new Set(statuses)].join(', ')})` : ''),
    );

    if (pending.size === 0) break;
    await sleep(pollMs);
  }

  const results = vmIds.map((id) => outcomes.get(id)!);
  const failed = results.filter((r) => !r.ok).length;
  const summary =
    vmIds.length === 1
      ? failed === 0
        ? `${one} is ${label}.`
        : `${one} did not reach ${label}: ${results[0].reason}.`
      : `${vmIds.length - failed} of ${vmIds.length} ${one}s ${label}${failed > 0 ? `, ${failed} not` : ''}.`;
  if (failed > 0) progress.fail(summary);
  else progress.succeed(summary);
  return results;
}

/**
 * The Running case, which is what a create waits for.
 *
 * Kept as its own name because `vm create --wait` means one specific thing and
 * reads better than the general form with its options spelled out.
 */
export async function waitForVmsRunning(
  vmIds: string[],
  options: { timeout: number; quiet?: boolean; pollMs?: number; errorGraceMs?: number },
): Promise<VmReadiness[]> {
  // UP, not `Running`: a machine built from an ISO image finishes its create
  // in rescue on the installer, which is success, not a stalled build.
  return waitForVmsState(vmIds, { ...options, targets: UP });
}

/**
 * `vm start|stop|restart --wait` and `gpu start|stop|reset --wait`: waits for
 * the machines to get where the command sends them, and exits non-zero if any
 * of them did not.
 *
 * These endpoints answer `data: null`, so there is no job id and the usual job
 * wait cannot be used — the resource's own status is the only signal. A stop
 * settles in about 19 seconds, a start in about 7, and a restart in about 21.
 */
export async function waitForPowerState(
  vmIds: string[],
  action: 'start' | 'stop' | 'restart',
  options: {
    timeout: number;
    quiet?: boolean;
    pollMs?: number;
    departureGraceMs?: number;
    /** Where one machine is read. Defaults to the VM endpoint. */
    readPath?: (id: string) => string;
    /** What the messages call one machine. Defaults to `VM`. */
    noun?: string;
  },
): Promise<void> {
  if (vmIds.length === 0) return;

  const plan =
    action === 'stop'
      ? { targets: POWERED_OFF, label: 'powered off', requireDeparture: false }
      : action === 'start'
        ? // Deliberately `Running` alone, not UP. The service layer exits
          // rescue before booting, so a started machine settles at `Running`,
          // and accepting `Rescue` here would let `vm start` claim success on
          // a machine that never left rescue.
          { targets: ['Running'], label: 'Running', requireDeparture: false }
        : { targets: UP, label: 'Running again', requireDeparture: true };

  const noun = options.noun ?? 'VM';
  const results = await waitForVmsState(vmIds, { ...options, ...plan });

  for (const vm of results.filter((r) => r.ok && r.unobserved)) {
    printWarn(`${noun} ${vm.name ?? vm.vmId} ${vm.reason}.`);
  }

  const problems = results.filter((r) => !r.ok);
  if (problems.length === 0) return;
  for (const vm of problems) {
    printError(`${noun} ${vm.name ?? vm.vmId} ${vm.reason ?? `did not reach ${plan.label}`}`);
  }
  fail();
}

/**
 * `vm create --wait`: follows every create job, then every VM those jobs
 * produced until it is Running, under one timeout.
 *
 * Exits non-zero if any instance failed to build or never came up, after
 * reporting each one — on stderr, so a JSON document on stdout stays whole.
 */
export async function waitForCreatedVms(jobIds: string[], timeout: number, quiet = false): Promise<void> {
  if (jobIds.length === 0) {
    // Refused for the reason given on maybeWait in jobs.ts.
    printError('The platform accepted the request without naming a job, so --wait cannot follow it.');
    fail();
  }
  const started = Date.now();
  const problems: string[] = [];

  const jobs = await waitForJobs(jobIds, { timeout, quiet });
  for (const job of jobs.filter((j) => !j.ok)) {
    problems.push(outcomeLine(`Job ${job.jobId}`, job));
  }

  const vmIds: string[] = [];
  for (const job of jobs.filter((j) => j.ok)) {
    if (job.resourceId) vmIds.push(job.resourceId);
    // The job is fine; the CLI just cannot tell which VM to follow. Saying so
    // beats either failing a good build or claiming a state nobody checked.
    else printWarn(`Job ${job.jobId} completed without naming its VM, so whether the VM is Running was not checked.`);
  }

  if (vmIds.length > 0) {
    const remaining = Math.max(0, timeout - (Date.now() - started) / 1000);
    const vms = await waitForVmsRunning(vmIds, { timeout: remaining, quiet });
    for (const vm of vms.filter((v) => !v.ok)) {
      problems.push(`VM ${vm.name ?? vm.vmId} ${vm.reason ?? 'did not reach Running'}`);
    }
  }

  if (problems.length === 0) return;
  for (const problem of problems) printError(problem);
  fail();
}
