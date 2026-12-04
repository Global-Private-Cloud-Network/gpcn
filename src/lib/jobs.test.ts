// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Records every line the spinner is given.
 *
 * ora renders on its own timer, so asserting on what reached stderr is a race:
 * the text the wait chose may never have been flushed before the job finished.
 * What matters is which line the wait asked for, and this captures exactly
 * that.
 */
const { spinnerTexts } = vi.hoisted(() => ({ spinnerTexts: [] as string[] }));

vi.mock('ora', () => ({
  default: (label: string) => {
    const spinner = {
      text: label,
      start: () => proxy,
      succeed: () => proxy,
      // The argument, not just `.text`: the closing line is passed straight
      // to fail(), so a mock that drops it cannot see what the wait said.
      fail: (text?: string) => {
        if (text !== undefined) spinnerTexts.push(text);
        return proxy;
      },
    };
    const proxy: typeof spinner = new Proxy(spinner, {
      set(target, prop, value) {
        if (prop === 'text') spinnerTexts.push(String(value));
        return Reflect.set(target, prop, value);
      },
    });
    return proxy;
  },
}));

const post = vi.fn();

// The real ApiError, so an error the real client throws is the class the
// waits test against; `post` is a stand-in unless a test hands it the real one.
vi.mock('../api/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client.js')>();
  return {
    post: (...args: unknown[]) => post(...args),
    ApiError: actual.ApiError,
  };
});

vi.mock('./config.js', () => ({
  getActiveProfile: () => ({ apiKey: 'gpcn_test', baseUrl: 'https://api.test/v1' }),
}));

vi.mock('./errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { waitForJob, waitForJobs, readJobStatus, collectJobIds, maybeWait, maybeWaitAll, followJob } =
  await import('./jobs.js');
const { CliExit } = await import('./exit.js');

/** Shapes a resource-jobs response the way the API returns it. */
function jobResponse(job: Record<string, unknown>) {
  return { success: true, data: { jobs: [job], notFound: [] } };
}

/** The answer for ids the endpoint cannot show: no jobs, every id in `notFound`. */
function notFoundResponse(...ids: string[]) {
  return { success: true, data: { jobs: [], notFound: ids } };
}

beforeEach(() => {
  post.mockReset();
});

describe('readJobStatus', () => {
  it('reads the job out of the jobs array', async () => {
    post.mockResolvedValueOnce(jobResponse({ id: 'j1', stage: 'running', outcome: null }));
    const status = await readJobStatus('j1');
    expect(status?.id).toBe('j1');
    expect(post).toHaveBeenCalledWith('resource/jobs', { jobIds: ['j1'] });
  });

  it('answers null for an id the endpoint lists as not found', async () => {
    post.mockResolvedValueOnce(notFoundResponse('j-missing'));
    expect(await readJobStatus('j-missing')).toBeNull();
  });

  it('finds the job asked for when its id is given in another case', async () => {
    // The API accepts an id in any case and answers with the stored, lower
    // case one, so the answer is matched by id rather than by position.
    const first = '5b2e8c1d-3f4a-4e6b-9c7d-0a1b2c3d4e5f';
    const second = 'a9f3d2c1-7e6b-4a5d-8c4b-3e2f1a0b9c8d';
    post.mockResolvedValueOnce({
      success: true,
      data: {
        jobs: [
          { id: first, stage: 'running', outcome: null },
          { id: second, stage: 'queued', outcome: null },
        ],
        notFound: [],
      },
    });
    const status = await readJobStatus(second.toUpperCase());
    expect(status?.id).toBe(second);
  });
});

describe('waitForJob terminal detection', () => {
  // A failed job never reaches the `completed` stage, so polling for that
  // stage would hang until the timeout instead of reporting the failure. The
  // outcome is set on every ending, so it is what the wait keys on.
  it('reports a failed job instead of polling it forever', async () => {
    post.mockResolvedValue(
      jobResponse({
        id: 'j1',
        stage: 'failed',
        outcome: 'failed',
        failureReason: 'The subnet must have a gateway address.',
      }),
    );

    await expect(waitForJob('j1', { timeout: 60, quiet: true })).rejects.toThrow(
      'Job failed: The subnet must have a gateway address.',
    );
    // One poll, not a loop.
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('returns the status for a successful job', async () => {
    post.mockResolvedValue(jobResponse({ id: 'j1', stage: 'completed', outcome: 'succeeded' }));
    const status = await waitForJob('j1', { timeout: 60, quiet: true });
    expect(status.stage).toBe('completed');
  });

  it('says how the job ended, and offers no reason when it carries none', async () => {
    // The message on an ended job is a generic sentence, not a reason, so it
    // is never offered as one.
    post.mockResolvedValue(jobResponse({ id: 'j1', stage: 'failed', outcome: 'failed', message: 'Failed' }));
    await expect(waitForJob('j1', { timeout: 60, quiet: true })).rejects.toThrow(/^Job failed\.$/);
  });

  it('reports a cancelled job as cancelled, not as a success', async () => {
    // Every ending carries an outcome, and only `succeeded` is a success.
    post.mockResolvedValue(jobResponse({ id: 'j1', stage: 'cancelled', outcome: 'cancelled', message: 'Cancelled' }));
    await expect(waitForJob('j1', { timeout: 60, quiet: true })).rejects.toThrow(/^Job cancelled\.$/);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting on a job that is undoing its steps, which has not ended', async () => {
    // `compensating` reads like an ending and is not one: the job is still
    // running, and its outcome is null until it stops.
    post
      .mockResolvedValueOnce(jobResponse({ id: 'j1', stage: 'compensating', outcome: null }))
      .mockResolvedValue(jobResponse({ id: 'j1', stage: 'failed', outcome: 'failed', failureReason: 'No capacity' }));
    await expect(waitForJob('j1', { timeout: 60, quiet: true })).rejects.toThrow('Job failed: No capacity');
    expect(post).toHaveBeenCalledTimes(2);
  }, 20000);

  it('gives up with a timeout error rather than looping without bound', async () => {
    // A job that never reaches a terminal stage must still end.
    post.mockResolvedValue(jobResponse({ id: 'j1', stage: 'running', outcome: null }));
    await expect(waitForJob('j1', { timeout: 0, quiet: true })).rejects.toThrow(/did not complete within timeout/);
  });
});

describe('polling through a bad connection', () => {
  it('keeps waiting when a single poll fails at the network level', async () => {
    // A wait can run for a quarter of an hour. One dropped connection is not a
    // reason to abandon a job that is still running.
    const { ApiError } = await import('../api/client.js');
    post
      .mockRejectedValueOnce(new ApiError(0, 'Network error on POST resource/jobs: ECONNRESET'))
      .mockResolvedValueOnce(jobResponse({ id: 'j1', outcome: 'succeeded' }));

    const status = await waitForJob('j1', { timeout: 30, quiet: true });
    expect(status.outcome).toBe('succeeded');
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('gives up immediately when the caller will never get an answer', async () => {
    // A revoked key or a job that is gone does not become pollable by waiting
    // longer.
    const { ApiError } = await import('../api/client.js');
    post.mockRejectedValue(new ApiError(403, 'Forbidden'));

    await expect(waitForJob('j1', { timeout: 30, quiet: true })).rejects.toThrow('Forbidden');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('stops a wait at once when the key is rate limited for longer than the client waits', async () => {
    // Every poll would get the same refusal until the deadline, so the wait
    // reports the API's own message rather than a timeout.
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: { get: (k: string) => (k.toLowerCase() === 'retry-after' ? '3500' : null) },
      text: () => Promise.resolve(JSON.stringify({ message: 'API key rate limit exceeded' })),
    });
    vi.stubGlobal('fetch', fetchMock);
    try {
      const actual = await vi.importActual<typeof import('../api/client.js')>('../api/client.js');
      post.mockImplementation(actual.post);

      const outcome = waitForJob('j1', { timeout: 900, quiet: true }).catch((e: unknown) => e);
      // One poll interval at a time, past the deadline: a single advance of
      // the whole span stalls on the wait's chain of sleeps.
      for (let elapsed = 0; elapsed <= 900_000; elapsed += 3000) await vi.advanceTimersByTimeAsync(3000);
      const err = await outcome;

      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toBe('API key rate limit exceeded');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('stops a wait at once when the poll is refused rather than failed', async () => {
    // A refusal the CLI raises itself, such as a redirect it will not follow,
    // answers the same way on every poll, so retrying it only runs out the
    // clock before reporting it.
    const { CliError } = await import('./exit.js');
    post.mockRejectedValue(new CliError('refused'));

    await expect(waitForJob('j1', { timeout: 30, quiet: true })).rejects.toThrow('refused');
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('unknown job ids', () => {
  it('refuses a job the API does not know, rather than polling to timeout', async () => {
    // The jobs endpoint lists an id it cannot show under `notFound`. The
    // grace is zeroed here so this stays a test of the refusal; the case
    // below is what covers the waiting.
    post.mockResolvedValue(notFoundResponse('no-such-job'));
    await expect(waitForJob('no-such-job', { timeout: 30, quiet: true, unregisteredGraceMs: 0 })).rejects.toThrow(
      /not found/i,
    );
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('waits out a job the endpoint has not registered yet', async () => {
    // A job accepted seconds ago may not be readable yet, and `notFound`
    // says the same thing for it as for a typo. Refusing it at once would fail
    // every --wait on a one-resource command for a job the platform had just
    // accepted. Telling the two apart is a matter of how long the id stays
    // unknown.
    post
      .mockResolvedValueOnce(notFoundResponse('late'))
      .mockResolvedValueOnce(notFoundResponse('late'))
      .mockResolvedValue(jobResponse({ id: 'late', outcome: 'succeeded' }));

    const status = await waitForJob('late', { timeout: 30, quiet: true });

    expect(status.id).toBe('late');
    expect(post.mock.calls.length).toBeGreaterThan(2);
  }, 30000);
});

describe('an id the single-job wait has not seen', () => {
  // Every one-resource `--wait` takes this path, so it is held to the same
  // grace rules as the batch wait.
  it('says the job was not seen within the timeout, not that it ran out of time', async () => {
    post.mockResolvedValue(notFoundResponse('ghost'));

    await expect(waitForJob('ghost', { timeout: 1, quiet: true })).rejects.toThrow(/was not seen within/i);
  }, 20000);

  it('does not call an id it never saw a failure, in the closing line', async () => {
    // The reason hedges — it may not exist, or may not be registered yet —
    // and a 'Job failed:' prefix in front of that hedge asserts the thing
    // the hedge declines to assert.
    spinnerTexts.length = 0;
    const isTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      post.mockResolvedValue(notFoundResponse('ghost'));
      const [outcome] = await waitForJobs(['ghost'], { timeout: 0.05 });
      expect(outcome.neverSeen).toBe(true);
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
    }
    const out = spinnerTexts.join('\n');
    expect(out).toContain('Job not seen:');
    expect(out).not.toContain('Job failed:');
  }, 20000);

  it('still reports a timeout for a job that was answered for and did not finish', async () => {
    // The other half: a job the endpoint knows about, which simply never
    // reaches a terminal state, is a timeout and must not be renamed.
    post.mockResolvedValue(jobResponse({ id: 'slow', outcome: null }));

    await expect(waitForJob('slow', { timeout: 1, quiet: true })).rejects.toThrow(/did not complete/i);
  }, 20000);

  it('still calls a job that was answered for and then vanished a timeout', async () => {
    // The guard is on never having been seen. Without it, a job the endpoint
    // answered for and then stopped answering for is reported as one that may
    // not exist, when the platform has already told us it does.
    //
    // The timeout has to outlast a few polls, which are three seconds apart:
    // the job must actually go missing before the deadline, or the branch
    // under test is never reached and the case passes either way.
    post.mockResolvedValueOnce(jobResponse({ id: 'j1', outcome: null })).mockResolvedValue(notFoundResponse('j1'));

    await expect(waitForJob('j1', { timeout: 8, quiet: true })).rejects.toThrow(/did not complete/i);
  }, 30000);
  it('gives each gap its own grace, rather than measuring from the first', async () => {
    post
      .mockResolvedValueOnce(notFoundResponse('j1'))
      .mockResolvedValueOnce(jobResponse({ id: 'j1', outcome: null }))
      .mockResolvedValueOnce(notFoundResponse('j1'))
      .mockResolvedValue(jobResponse({ id: 'j1', outcome: 'succeeded' }));

    const status = await waitForJob('j1', { timeout: 30, quiet: true, unregisteredGraceMs: 2000 });

    expect(status.id).toBe('j1');
  }, 30000);
});
describe('the wording every caller shares', () => {
  // The spinner, the VPC teardown, the VM create wait and the bulk wait all
  // print this line. Worded by each caller for itself, it says 'failed' in
  // front of a reason that says the job may simply not be registered yet.
  // They all call this, so the next caller gets it right by default.
  it('does not call a never-seen job failed', async () => {
    const { outcomeLine } = await import('./jobs.js');
    const line = outcomeLine('VPC vpc-1 teardown', {
      jobId: 'j1',
      ok: false,
      neverSeen: true,
      reason: 'was not seen within 3s, so it may not exist or may not be registered yet',
    });
    expect(line).toMatch(/^VPC vpc-1 teardown not seen: /);
    expect(line).not.toMatch(/failed/);
  });

  it('still calls a job that genuinely failed failed', async () => {
    // The other half: wording everything as 'not seen' would hide a real
    // failure behind a hedge, which is the same defect pointing the other way.
    const { outcomeLine } = await import('./jobs.js');
    const line = outcomeLine('Job j1', { jobId: 'j1', ok: false, reason: 'request refused' });
    expect(line).toBe('Job j1 failed: request refused');
  });

  it('says how a job ended when it ended some other way than failing', async () => {
    // A cancelled or abandoned job is not a failed one, and a job that ended
    // with no reason gets a full stop rather than an invented one.
    const { outcomeLine } = await import('./jobs.js');
    expect(outcomeLine('Job j1', { jobId: 'j1', ok: false, outcome: 'cancelled' })).toBe('Job j1 cancelled.');
    expect(outcomeLine('Job j1', { jobId: 'j1', ok: false, outcome: 'abandoned', reason: 'worker lost' })).toBe(
      'Job j1 abandoned: worker lost',
    );
  });
});

describe('an id the batch endpoint has not registered', () => {
  it('says the job was not seen within the timeout, not that it ran out of time', async () => {
    // The grace outlives a --timeout set below it, so the deadline arrives
    // first, and a wrong id must not then be reported as a job that has not
    // finished — the opposite of the quick failure the grace exists to
    // preserve.
    post.mockResolvedValue(notFoundResponse('no-such-job'));

    const [outcome] = await waitForJobs(['no-such-job'], { timeout: 0.05, quiet: true });

    expect(outcome.ok).toBe(false);
    // Not "job not found": with a deadline shorter than the grace this
    // cannot tell a wrong id from one accepted moments ago.
    expect(outcome.reason).toMatch(/was not seen within/);
  }, 20000);

  it('gives each gap its own grace, rather than measuring from the first', async () => {
    // Left uncleared after the first miss, firstMissedAt makes the grace
    // cover the whole wait: a later gap, the job briefly unknown again, is
    // called a missing job on its very first poll.
    post
      .mockResolvedValueOnce(notFoundResponse('j1'))
      .mockResolvedValueOnce(jobResponse({ id: 'j1', outcome: null }))
      .mockResolvedValueOnce(notFoundResponse('j1'))
      .mockResolvedValue(jobResponse({ id: 'j1', outcome: 'succeeded' }));

    const [outcome] = await waitForJobs(['j1'], { timeout: 30, quiet: true, unregisteredGraceMs: 2000 });

    // The second gap is inside a fresh grace, so the job is still waited for
    // and completes.
    expect(outcome.ok).toBe(true);
  }, 30000);
});
describe('collectJobIds', () => {
  it('reads every job a fan-out response carries, in order', () => {
    // vm create --count 2 answers with one job per instance.
    expect(collectJobIds({ jobs: [{ job: { id: 'a' } }, { job: { id: 'b' } }] })).toEqual(['a', 'b']);
  });

  it('reads the single-job shape the delete endpoints use', () => {
    expect(collectJobIds({ job: { id: 'solo' } })).toEqual(['solo']);
  });

  it('answers empty rather than undefined when there is no job at all', () => {
    expect(collectJobIds(undefined)).toEqual([]);
    expect(collectJobIds({ jobs: [] })).toEqual([]);
  });
});

describe('waitForJobs', () => {
  /** Shapes a multi-job response the way resource/jobs returns it. */
  function jobsResponse(jobs: Record<string, unknown>[], notFound: string[] = []) {
    return { success: true, data: { jobs, notFound } };
  }

  it('polls every job in one request rather than one at a time', async () => {
    post.mockResolvedValue(
      jobsResponse([
        { id: 'j1', outcome: 'succeeded' },
        { id: 'j2', outcome: 'succeeded' },
      ]),
    );

    const outcomes = await waitForJobs(['j1', 'j2'], { timeout: 60, quiet: true });
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith('resource/jobs', { jobIds: ['j1', 'j2'] });
  });

  it('reports the failure of one job without losing the success of the other', async () => {
    // This is the case the whole batch path exists for: a --count create where
    // one instance builds and another does not.
    post.mockResolvedValue(
      jobsResponse([
        { id: 'j1', outcome: 'succeeded' },
        { id: 'j2', outcome: 'failed', failureReason: 'No capacity' },
      ]),
    );

    const outcomes = await waitForJobs(['j1', 'j2'], { timeout: 60, quiet: true });
    expect(outcomes).toEqual([
      { jobId: 'j1', ok: true },
      { jobId: 'j2', ok: false, outcome: 'failed', reason: 'No capacity' },
    ]);
  });

  it('keeps outcomes in the order the jobs were given, not the order they finish', async () => {
    post
      .mockResolvedValueOnce(
        jobsResponse([
          { id: 'j1', outcome: null },
          { id: 'j2', outcome: 'succeeded' },
        ]),
      )
      .mockResolvedValueOnce(jobsResponse([{ id: 'j1', outcome: 'succeeded' }]));

    const outcomes = await waitForJobs(['j1', 'j2'], { timeout: 60, quiet: true });
    expect(outcomes.map((o) => o.jobId)).toEqual(['j1', 'j2']);
    // The second poll asks only for what is still pending.
    expect(post).toHaveBeenLastCalledWith('resource/jobs', { jobIds: ['j1'] });
  });

  it('fails every ending but success, and says which ending it was', async () => {
    post.mockResolvedValue(
      jobsResponse([
        { id: 'j1', outcome: 'succeeded' },
        { id: 'j2', outcome: 'cancelled', message: 'Cancelled' },
        { id: 'j3', outcome: 'abandoned', failureReason: 'The worker stopped answering.' },
      ]),
    );

    const outcomes = await waitForJobs(['j1', 'j2', 'j3'], { timeout: 60, quiet: true });
    expect(outcomes).toEqual([
      { jobId: 'j1', ok: true },
      { jobId: 'j2', ok: false, outcome: 'cancelled' },
      { jobId: 'j3', ok: false, outcome: 'abandoned', reason: 'The worker stopped answering.' },
    ]);
  });

  it('fails an id the endpoint does not answer for instead of polling it to timeout', async () => {
    // Same rule as the single-job wait: the endpoint lists ids it cannot show
    // under `notFound`, and a batch may carry one bad id among good ones.
    post.mockResolvedValue(jobsResponse([{ id: 'j1', outcome: 'succeeded' }], ['ghost']));

    // The grace is zeroed here: this case is about the id being reported as
    // missing at all, not about how long it waits first.
    const outcomes = await waitForJobs(['j1', 'ghost'], { timeout: 60, quiet: true, unregisteredGraceMs: 0 });
    expect(outcomes[1]).toEqual({ jobId: 'ghost', ok: false, reason: 'job not found' });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('gives an unanswered id a grace period before declaring it missing', async () => {
    // An id can be briefly unknown between a 202 and the job first appearing.
    // Declaring a healthy create failed sends someone to tear down a resource
    // that is building; waiting a few seconds on a wrong id costs only those
    // seconds, so the grace is short and bounded.
    let polls = 0;
    post.mockImplementation(() => {
      polls++;
      // The id shows up on the second answer, as it would once the job is readable.
      return Promise.resolve(
        polls === 1
          ? jobsResponse([{ id: 'j1', outcome: 'succeeded' }], ['late'])
          : jobsResponse([
              { id: 'j1', outcome: 'succeeded' },
              { id: 'late', outcome: 'succeeded' },
            ]),
      );
    });

    const outcomes = await waitForJobs(['j1', 'late'], { timeout: 60, quiet: true });

    // Not reported missing: it arrived inside the grace.
    expect(outcomes.find((o) => o.jobId === 'late')).toEqual({ jobId: 'late', ok: true });
    expect(polls).toBeGreaterThan(1);
  });

  it('rides out a transient poll failure', async () => {
    const { ApiError } = await import('../api/client.js');
    post
      .mockRejectedValueOnce(new ApiError(0, 'Network error on POST resource/jobs: ECONNRESET'))
      .mockResolvedValueOnce(jobsResponse([{ id: 'j1', outcome: 'succeeded' }]));

    const outcomes = await waitForJobs(['j1'], { timeout: 60, quiet: true });
    expect(outcomes[0].ok).toBe(true);
  });

  it('gives up on an error the caller can never poll past', async () => {
    const { ApiError } = await import('../api/client.js');
    post.mockRejectedValue(new ApiError(403, 'Forbidden'));
    await expect(waitForJobs(['j1'], { timeout: 60, quiet: true })).rejects.toThrow('Forbidden');
  });

  it('marks whatever is still running as failed when the wait times out', async () => {
    post.mockResolvedValue(jobsResponse([{ id: 'j1', outcome: null }]));
    const outcomes = await waitForJobs(['j1'], { timeout: -1, quiet: true });
    expect(outcomes[0]).toEqual({ jobId: 'j1', ok: false, reason: 'did not complete within timeout' });
    // The timeout is checked before polling, so an expired wait costs no call.
    expect(post).not.toHaveBeenCalled();
  });

  it('splits a batch the endpoint would refuse, and still answers for every id', async () => {
    // The endpoint caps the body at 100 ids and refuses more outright, which
    // is not transient — an unsplit poll would end the wait and exit 1 after
    // every delete had already been issued, leaving the teardowns unwatched.
    // The deletes themselves are separate requests and are not capped, so the
    // split belongs on the poll rather than on the id list. It is made at the
    // bulk bodies' 50, inside that cap.
    const ids = Array.from({ length: 51 }, (_, i) => `j${i + 1}`);
    post.mockImplementation((_path: string, body: { jobIds: string[] }) =>
      Promise.resolve(jobsResponse(body.jobIds.map((id) => ({ id, outcome: 'succeeded' })))),
    );

    const outcomes = await waitForJobs(ids, { timeout: 60, quiet: true });

    expect(post).toHaveBeenCalledTimes(2);
    for (const call of post.mock.calls) {
      expect((call[1] as { jobIds: string[] }).jobIds.length).toBeLessThanOrEqual(50);
    }
    expect(outcomes).toHaveLength(51);
    expect(outcomes.every((o) => o.ok)).toBe(true);
    expect(new Set(outcomes.map((o) => o.jobId)).size).toBe(51);
  });

  it('shows the stage and percentage for a single job rather than a count', async () => {
    // One job has no "n of m" to report. `vm create --wait` reaches this batch
    // wait directly for a single machine, so it shows the same progress line
    // as the single-job wait.
    spinnerTexts.length = 0;
    const isTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      let polls = 0;
      post.mockImplementation(() => {
        polls++;
        return Promise.resolve(
          jobsResponse([
            polls === 1
              ? { id: 'j1', outcome: null, stage: 'queued', progress: 40 }
              : { id: 'j1', outcome: 'succeeded' },
          ]),
        );
      });
      await waitForJobs(['j1'], { timeout: 60 });
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
    }
    const out = spinnerTexts.join('\n');
    expect(out).toContain('queued');
    expect(out).toContain('40%');
    expect(out).not.toContain('of 1 finished');
  });

  it('still reports a count for a real batch', async () => {
    // The fork must not swallow the batch line, which is the only progress a
    // multi-job wait has.
    spinnerTexts.length = 0;
    const isTTY = process.stdout.isTTY;
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    try {
      let polls = 0;
      post.mockImplementation(() => {
        polls++;
        return Promise.resolve(
          jobsResponse([
            { id: 'j1', outcome: 'succeeded' },
            { id: 'j2', outcome: polls > 1 ? 'succeeded' : null },
          ]),
        );
      });
      await waitForJobs(['j1', 'j2'], { timeout: 60 });
    } finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
    }
    expect(spinnerTexts.join('\n')).toContain('of 2 finished');
  });
});

describe('maybeWait', () => {
  it('refuses to wait when the answer named no job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(maybeWait(undefined, true, 60, true)).rejects.toThrow(CliExit);
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'The platform accepted the request without naming a job, so --wait cannot follow it.',
    );
    expect(post).not.toHaveBeenCalled();
    error.mockRestore();
  });
});

describe('maybeWaitAll', () => {
  beforeEach(() => {
    process.exitCode = 0;
  });

  it('exits non-zero when any job in the batch failed', async () => {
    // The guarantee the README makes: a --count create that half-succeeds must
    // not look like success to a script.
    post.mockResolvedValue({
      success: true,
      data: {
        jobs: [
          { id: 'j1', outcome: 'succeeded' },
          { id: 'j2', outcome: 'failed', failureReason: 'No capacity' },
        ],
        notFound: [],
      },
    });

    await expect(maybeWaitAll(['j1', 'j2'], true, 60, true)).rejects.toThrow(CliExit);
    expect(process.exitCode).toBe(1);
  });

  it('exits zero when every job in the batch succeeded', async () => {
    post.mockResolvedValue({
      success: true,
      data: {
        jobs: [
          { id: 'j1', outcome: 'succeeded' },
          { id: 'j2', outcome: 'succeeded' },
        ],
        notFound: [],
      },
    });

    await expect(maybeWaitAll(['j1', 'j2'], true, 60, true)).resolves.toBeUndefined();
    expect(process.exitCode).toBe(0);
  });

  it('names every job when not waiting, rather than only the first', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await maybeWaitAll(['j1', 'j2', 'j3'], false, 60);
    const printed = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(printed).toContain('j1');
    expect(printed).toContain('j2');
    expect(printed).toContain('j3');
    log.mockRestore();
  });

  it('writes nothing to stdout when quiet, so a JSON document stays parseable', async () => {
    // A success line after the document vm create --output json prints
    // leaves captured output that does not JSON.parse.
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await maybeWaitAll(['j1', 'j2'], false, 60, true);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('returns quietly for a missing id when no wait was asked for', async () => {
    await expect(maybeWaitAll([undefined, undefined], false, 60, true)).resolves.toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses to wait when the answer named no job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(maybeWaitAll([], true, 60, true)).rejects.toThrow(CliExit);
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'The platform accepted the request without naming a job, so --wait cannot follow it.',
    );
    expect(process.exitCode).toBe(1);
    error.mockRestore();
  });
});

describe('followJob', () => {
  // Every create that reports a new id goes through this, so it is tested on
  // its own: a `volume create` assertion passes whether an id comes back or
  // not.
  it('returns the id the finished job produced', async () => {
    post.mockResolvedValue(jobResponse({ id: 'job-1', outcome: 'succeeded', resourceId: 'r-1' }));
    await expect(followJob('job-1', true, 60, true)).resolves.toBe('r-1');
  });

  it('returns nothing when the job names no resource', async () => {
    post.mockResolvedValue(jobResponse({ id: 'job-1', outcome: 'succeeded', resourceId: null }));
    await expect(followJob('job-1', true, 60, true)).resolves.toBeUndefined();
  });

  it('does not wait, and returns nothing, when the caller did not ask to', async () => {
    post.mockResolvedValue(jobResponse({ id: 'job-1', outcome: 'succeeded', resourceId: 'r-1' }));
    await expect(followJob('job-1', false, 60, true)).resolves.toBeUndefined();
    // maybeWait short-circuits without polling, so nothing is asked of the API.
    expect(post).not.toHaveBeenCalled();
  });

  it('returns quietly for a missing id when no wait was asked for', async () => {
    await expect(followJob(undefined, false, 60, true)).resolves.toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses to wait when the answer named no job', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(followJob(undefined, true, 60, true)).rejects.toThrow(CliExit);
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
      'The platform accepted the request without naming a job, so --wait cannot follow it.',
    );
    expect(post).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
