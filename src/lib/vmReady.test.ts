// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const get = vi.fn();
const post = vi.fn();

vi.mock('../api/client.js', () => {
  class ApiError extends Error {
    constructor(
      public status: number,
      message: string,
    ) {
      super(message);
      this.name = 'ApiError';
    }
  }
  return {
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
    ApiError,
  };
});

vi.mock('./errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { waitForVmsRunning, waitForCreatedVms, waitForPowerState } = await import('./vmReady.js');
const { CliExit } = await import('./exit.js');
const { ApiError } = await import('../api/client.js');

/** A VM read the way GET resource/virtual-machines/{id} returns it. */
function vm(status: string, name = 'app-01') {
  return { success: true, data: { name, status } };
}

/** Answers each VM id with its own sequence of statuses, holding the last one. */
function statuses(byId: Record<string, string[]>) {
  const seen: Record<string, number> = {};
  get.mockImplementation((path: string) => {
    const id = path.split('/').pop() ?? '';
    const list = byId[id];
    const i = Math.min(seen[id] ?? 0, list.length - 1);
    seen[id] = (seen[id] ?? 0) + 1;
    return Promise.resolve(vm(list[i], id));
  });
}

const fast = { quiet: true, pollMs: 0 };

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  process.exitCode = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('waitForVmsRunning', () => {
  it('waits through the build until the VM reads Running', async () => {
    statuses({ vm1: ['Provisioning', 'Provisioning', 'Running'] });
    const [result] = await waitForVmsRunning(['vm1'], { timeout: 60, ...fast });
    expect(result).toMatchObject({ vmId: 'vm1', ok: true, status: 'Running' });
    expect(get).toHaveBeenCalledTimes(3);
    expect(get).toHaveBeenCalledWith('resource/virtual-machines/vm1');
  });

  it('rides out a passing Error reading, which some builds report early on', async () => {
    // The platform maps a state it has no name for to Error, and
    // some of those are ordinary steps in a build.
    statuses({ vm1: ['Error', 'Provisioning', 'Error', 'Running'] });
    const [result] = await waitForVmsRunning(['vm1'], { timeout: 60, ...fast, errorGraceMs: 60_000 });
    expect(result.ok).toBe(true);
  });

  it('fails a VM that stays in Error past the grace period', async () => {
    statuses({ vm1: ['Error'] });
    const [result] = await waitForVmsRunning(['vm1'], { timeout: 60, ...fast, errorGraceMs: 0 });
    expect(result).toMatchObject({ ok: false, status: 'Error', reason: 'reported Error' });
  });

  it('fails a VM being deleted at once, without waiting out the timeout', async () => {
    statuses({ vm1: ['Provisioning', 'Deleting'] });
    const [result] = await waitForVmsRunning(['vm1'], { timeout: 60, ...fast });
    expect(result).toMatchObject({ ok: false, status: 'Deleting' });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('names the last status seen when the wait times out', async () => {
    statuses({ vm1: ['Provisioning'] });
    const [result] = await waitForVmsRunning(['vm1'], { timeout: 0.05, quiet: true, pollMs: 10 });
    expect(result).toMatchObject({ ok: false, reason: 'still Provisioning when the wait timed out' });
  });

  it('reports each VM separately and keeps the order they were given in', async () => {
    statuses({ a: ['Provisioning', 'Running'], b: ['Deleting'] });
    const results = await waitForVmsRunning(['a', 'b'], { timeout: 60, ...fast });
    expect(results.map((r) => [r.vmId, r.ok])).toEqual([
      ['a', true],
      ['b', false],
    ]);
  });

  it('rides out a transient read failure', async () => {
    get.mockRejectedValueOnce(new ApiError(0, 'Network error: ECONNRESET')).mockResolvedValueOnce(vm('Running'));
    const [result] = await waitForVmsRunning(['vm1'], { timeout: 60, ...fast });
    expect(result.ok).toBe(true);
  });

  it('gives up on an error the caller can never read past', async () => {
    get.mockRejectedValue(new ApiError(403, 'Forbidden'));
    await expect(waitForVmsRunning(['vm1'], { timeout: 60, ...fast })).rejects.toThrow('Forbidden');
  });

  it('reports an unreadable VM as that VM and lets the rest of the batch finish', async () => {
    // Under one Promise.all a 404 on any machine rejects the whole round and
    // is re-thrown, throwing away outcomes already settled for the others and
    // never naming which one could not be read.
    get.mockImplementation((path: string) => {
      const id = path.split('/').pop() ?? '';
      if (id === 'gone') return Promise.reject(new ApiError(404, 'Virtual machine not found'));
      return Promise.resolve(vm('Running', id));
    });

    const results = await waitForVmsRunning(['a', 'gone'], { timeout: 60, ...fast });
    const byId = new Map(results.map((r) => [r.vmId, r]));
    expect(byId.get('a')).toMatchObject({ ok: true, status: 'Running' });
    expect(byId.get('gone')?.ok).toBe(false);
    expect(byId.get('gone')?.reason).toMatch(/not found/i);
  });

  it('keeps a settled VM when another becomes unreadable on a later round', async () => {
    // The carve-out has to key on whether anything has settled, not on whether
    // every *pending* machine failed: `pending` shrinks as machines finish, so
    // once the laggard is the only id left, that naive test throws again on
    // exactly this sequence.
    let bCalls = 0;
    get.mockImplementation((path: string) => {
      const id = path.split('/').pop() ?? '';
      if (id === 'a') return Promise.resolve(vm('Running', 'a'));
      bCalls++;
      if (bCalls === 1) return Promise.resolve(vm('Provisioning', 'b'));
      return Promise.reject(new ApiError(404, 'Virtual machine not found'));
    });

    const results = await waitForVmsRunning(['a', 'b'], { timeout: 60, ...fast });
    expect(results.find((r) => r.vmId === 'a')).toMatchObject({ ok: true, status: 'Running' });
    expect(results.find((r) => r.vmId === 'b')?.ok).toBe(false);
  });

  it('accepts a VM that settles in Rescue, which an ISO build does by design', async () => {
    // Rescue is a settled platform status. Waiting only for Running would run
    // out the whole timeout and then fail a machine that had built correctly.
    statuses({ iso: ['Provisioning', 'Rescue'] });
    const results = await waitForVmsRunning(['iso'], { timeout: 60, ...fast });
    expect(results[0]).toMatchObject({ ok: true, status: 'Rescue' });
  });
});

describe('waitForCreatedVms', () => {
  /** resource/jobs answering every job as finished, each with its outcome. */
  function jobs(list: Record<string, unknown>[]) {
    post.mockResolvedValue({
      success: true,
      data: { jobs: list.map((j) => ({ outcome: 'succeeded', ...j })), notFound: [] },
    });
  }

  it('follows the VM each completed job produced', async () => {
    jobs([{ id: 'j1', resourceId: 'vm1' }]);
    statuses({ vm1: ['Running'] });
    await expect(waitForCreatedVms(['j1'], 60, true)).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledWith('resource/virtual-machines/vm1');
    expect(process.exitCode).toBe(0);
  });

  it('exits non-zero when the job completed but the VM never came up', async () => {
    // The case this exists for: success from the job, nothing usable behind it.
    jobs([{ id: 'j1', resourceId: 'vm1' }]);
    statuses({ vm1: ['Deleting'] });
    await expect(waitForCreatedVms(['j1'], 60, true)).rejects.toThrow(CliExit);
    expect(process.exitCode).toBe(1);
  });

  it('still checks the instances that built when another one failed', async () => {
    jobs([
      { id: 'j1', resourceId: 'vm1' },
      { id: 'j2', outcome: 'failed', failureReason: 'No capacity' },
    ]);
    statuses({ vm1: ['Running'] });
    await expect(waitForCreatedVms(['j1', 'j2'], 60, true)).rejects.toThrow(CliExit);
    expect(get).toHaveBeenCalledWith('resource/virtual-machines/vm1');
  });

  it('warns rather than fails when a completed job does not name its VM', async () => {
    jobs([{ id: 'j1', resourceId: null }]);
    await expect(waitForCreatedVms(['j1'], 60, true)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });

  it('refuses to wait when the answer named no job', async () => {
    await expect(waitForCreatedVms([], 60, true)).rejects.toThrow(CliExit);
    expect(
      vi
        .mocked(console.error)
        .mock.calls.map((c) => String(c[0]))
        .join('\n'),
    ).toContain('The platform accepted the request without naming a job, so --wait cannot follow it.');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('waitForPowerState', () => {
  const fastPower = { timeout: 60, quiet: true, pollMs: 0 };

  it('waits for a stop to reach Shutoff', async () => {
    // A stop reads Running and then Shutoff, with no intermediate state
    // exposed. Returning on the first Running reading is what the caller must
    // not be told.
    statuses({ vm1: ['Running', 'Running', 'Shutoff'] });
    await expect(waitForPowerState(['vm1'], 'stop', fastPower)).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('accepts Stopped as powered off too', async () => {
    statuses({ vm1: ['Stopped'] });
    await expect(waitForPowerState(['vm1'], 'stop', fastPower)).resolves.toBeUndefined();
  });

  it('does not treat Shutoff as a finished start', async () => {
    statuses({ vm1: ['Shutoff', 'Shutoff', 'Running'] });
    await expect(waitForPowerState(['vm1'], 'start', fastPower)).resolves.toBeUndefined();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('makes a restart leave Running before it counts as done', async () => {
    // What this guards: a restart ends where it began, so a wait that
    // only looks for Running is satisfied by the poll before the reboot has
    // begun and reports success on a machine that has not restarted. A
    // restart reads Shutoff within about 7 seconds, so the departure is there
    // to be seen.
    statuses({ vm1: ['Running', 'Shutoff', 'Running'] });
    await expect(waitForPowerState(['vm1'], 'restart', fastPower)).resolves.toBeUndefined();
    // Three reads, not one: the first Running is rejected.
    expect(get).toHaveBeenCalledTimes(3);
  });

  it('warns rather than fails when a restart never leaves Running', async () => {
    // A fast reboot can close the window between two polls. The machine is
    // Running, which is where it should be, so failing here would fail a
    // restart that worked.
    statuses({ vm1: ['Running'] });
    // console.warn, not process.stderr: printWarn goes through console, so
    // a stderr spy silences nothing and sees nothing either, and the line
    // telling the operator the reboot was never observed goes unguarded.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      waitForPowerState(['vm1'], 'restart', { timeout: 60, quiet: true, pollMs: 0, departureGraceMs: 0 }),
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBe(0);
    expect(warn.mock.calls.flat().join(' ')).toContain('was not observed');
    warn.mockRestore();
  });

  it('exits non-zero when a machine never gets there', async () => {
    statuses({ vm1: ['Running'] });
    await expect(waitForPowerState(['vm1'], 'stop', { timeout: 0.05, quiet: true, pollMs: 0 })).rejects.toThrow(
      CliExit,
    );
  });

  it('reports each machine separately in a batch', async () => {
    statuses({ a: ['Running', 'Shutoff'], b: ['Running'] });
    await expect(waitForPowerState(['a', 'b'], 'stop', { timeout: 0.2, quiet: true, pollMs: 0 })).rejects.toThrow(
      CliExit,
    );
  });

  it('warns rather than fails when a fast restart is unobservable under a short timeout', async () => {
    // No departureGraceMs override on purpose: passing one hides this case.
    // The grace is only sampled on a poll boundary, so a --timeout shorter
    // than the grace reaches the deadline branch instead, and failing there
    // fails the machine outright. A restart that worked must not exit non-zero.
    statuses({ vm1: ['Running'] });
    // console.warn, not process.stderr: printWarn goes through console, so
    // a stderr spy silences nothing and sees nothing either, and the line
    // telling the operator the reboot was never observed goes unguarded.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(
      waitForPowerState(['vm1'], 'restart', { timeout: 0.05, quiet: true, pollMs: 0 }),
    ).resolves.toBeUndefined();
    expect(process.exitCode).toBe(0);
    expect(warn.mock.calls.flat().join(' ')).toContain('was not observed');
    warn.mockRestore();
  });

  it('still fails a restart that ends somewhere it should not be', async () => {
    // The forgiving branch is only for a machine sitting at its target. One
    // that ends Shutoff has not restarted, and must still fail.
    statuses({ vm1: ['Shutoff'] });
    await expect(waitForPowerState(['vm1'], 'restart', { timeout: 0.05, quiet: true, pollMs: 0 })).rejects.toThrow(
      CliExit,
    );
  });

  it('accepts a restart that begins and ends in Rescue', async () => {
    // A rescued machine reports Rescue throughout, and the reboot is still
    // performed. Waiting only for Running fails a healthy machine.
    statuses({ vm1: ['Rescue', 'Shutoff', 'Rescue'] });
    await expect(waitForPowerState(['vm1'], 'restart', fastPower)).resolves.toBeUndefined();
    expect(process.exitCode).toBe(0);
  });

  it('does not accept Rescue as a finished start', async () => {
    // The service layer leaves rescue before booting, so a started machine
    // settles at Running. Accepting Rescue here would let `vm start` claim
    // success on a machine that never left rescue.
    statuses({ vm1: ['Rescue'] });
    await expect(waitForPowerState(['vm1'], 'start', { timeout: 0.05, quiet: true, pollMs: 0 })).rejects.toThrow(
      CliExit,
    );
  });

  it('does nothing for an empty list', async () => {
    await expect(waitForPowerState([], 'stop', fastPower)).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });
});
