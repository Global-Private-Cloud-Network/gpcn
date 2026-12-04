// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

/**
 * `job list` and `job get`, against the API's own shapes.
 *
 * The list endpoint names its filters at the top level and refuses a key it
 * does not know, so what goes on the wire is asserted key by key. The single
 * read is asserted by path, because the batch read answers a
 * missing id with an empty list rather than the API's own refusal.
 */

const JOB_ID = '4d0db0e8-ca12-4f9e-9df8-39f54e2c3eac';
const VM_ID = '11111111-2222-4333-8444-555555555555';

const get = vi.fn();
const post = vi.fn();

vi.mock('../api/client.js', async () => {
  const actual = await vi.importActual<typeof import('../api/client.js')>('../api/client.js');
  return {
    ...actual,
    get: (...args: unknown[]) => get(...args),
    post: (...args: unknown[]) => post(...args),
  };
});

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { registerJob } = await import('./job.js');

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerJob(program);
  await program.parseAsync(['node', 'gpcn', 'job', ...argv]);
}

const logged: string[] = [];
const errors: string[] = [];

/** A job as the API sends it, with the fields a test cares about overridden. */
function job(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: JOB_ID,
    datacenterId: '11111111-1111-4111-8111-111111111111',
    operation: 'create',
    resourceType: 'virtual_machine',
    resourceId: VM_ID,
    resourceName: 'app-01',
    stage: 'running',
    outcome: null,
    progress: 40,
    message: 'Building the machine',
    failureReason: null,
    retryable: false,
    createdAt: '2026-11-06T10:00:00.000Z',
    startedAt: '2026-11-06T10:00:01.000Z',
    lastProgressAt: '2026-11-06T10:00:30.000Z',
    completedAt: null,
    version: 3,
    ...overrides,
  };
}

/** The query `job list` sent with its one GET. */
function sentQuery(): Record<string, unknown> {
  expect(get).toHaveBeenCalledTimes(1);
  const [path, params] = get.mock.calls[0] as [string, Record<string, unknown>];
  expect(path).toBe('resource/jobs');
  return params;
}

beforeEach(() => {
  get.mockReset();
  post.mockReset();
  get.mockResolvedValue({ success: true, data: [], meta: { total: 0 } });
  logged.length = 0;
  errors.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logged.push(a.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errors.push(a.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('job list', () => {
  it('refuses a --page that is not a whole number, before any request', async () => {
    const { CliExit } = await import('../lib/exit.js');
    await expect(run(['list', '--page', '12x'])).rejects.toThrow(CliExit);
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain("Invalid --page '12x': give a whole number of 1 or more.");
    expect(get).not.toHaveBeenCalled();
  });

  it('sends its filters as the flat query keys the endpoint takes', async () => {
    await run([
      'list',
      '--live',
      '--mine',
      '--resource-type',
      'virtual_machine',
      '--resource-id',
      VM_ID,
      '--page',
      '2',
      '--limit',
      '10',
    ]);

    expect(sentQuery()).toEqual({
      live: 'true',
      mine: 'true',
      completedAfter: undefined,
      resourceType: 'virtual_machine',
      resourceId: VM_ID,
      page: 2,
      limit: 10,
    });
  });

  it('expands a bare --completed-after date to midnight UTC, which this endpoint requires', async () => {
    await run(['list', '--completed-after', '2026-11-01']);

    const query = sentQuery();
    expect(query.completedAfter).toBe('2026-11-01T00:00:00.000Z');
    expect(query.live).toBeUndefined();
  });

  it('refuses --live with --completed-after before any request is made', async () => {
    await expect(run(['list', '--live', '--completed-after', '2026-11-01'])).rejects.toThrow();

    expect(get).not.toHaveBeenCalled();
    expect(errors.join('\n')).toContain('Pass --live or --completed-after, not both.');
  });

  it('shows a dash for the outcome of a running job and the outcome of one that ended', async () => {
    const running = job({ id: '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a', outcome: null, stage: 'running' });
    const ended = job({
      id: '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b',
      outcome: 'succeeded',
      stage: 'completed',
      progress: 100,
    });
    get.mockResolvedValue({ success: true, data: [running, ended], meta: { total: 2 } });

    await run(['list']);

    const row = (id: string) =>
      logged
        .join('\n')
        .split('\n')
        .find((line) => line.includes(id)) ?? '';
    const runningCells = row('0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a');
    const endedCells = row('0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b');
    expect(runningCells).toContain('running');
    expect(runningCells).toContain('—');
    expect(runningCells).not.toContain('succeeded');
    expect(endedCells).toContain('succeeded');
    expect(endedCells).toContain('100%');
  });
});

describe('job get', () => {
  it('reads the single-job path and says whether a failed create can be retried', async () => {
    get.mockResolvedValue({
      success: true,
      data: job({ outcome: 'failed', stage: 'failed', failureReason: 'No capacity left', retryable: true }),
    });

    await run(['get', JOB_ID]);

    expect(get).toHaveBeenCalledWith(`resource/jobs/${JOB_ID}`);
    // Nothing read through the batch endpoint the waits use.
    expect(post).not.toHaveBeenCalled();
    const out = logged.join('\n');
    expect(out).toMatch(/Retryable\s+Yes/);
    expect(out).toContain('No capacity left');

    // And the other answer, so a cell that always said Yes could not pass.
    logged.length = 0;
    get.mockResolvedValue({ success: true, data: job({ outcome: 'failed', stage: 'failed', retryable: false }) });

    await run(['get', JOB_ID]);

    expect(logged.join('\n')).toMatch(/Retryable\s+No/);
  });
});
