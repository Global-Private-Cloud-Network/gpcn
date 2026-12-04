// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the GPU commands. The fixtures and the runner
// are shared through testSupport/requestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DC_ID,
  SSH_KEY_ID,
  SERIES_ID,
  VM_ID,
  getCalls,
  detailOverrides,
  logged,
  ApiErrorClass,
  post,
  put,
  del,
  patch,
  apiRequest,
  promptMock,
  routeGet,
  runner,
  expectWholeNumberRefusal,
  resetHarness,
  answerRetry,
  polledFor,
  plainOutput,
  parkedAndHeld,
} from '../testSupport/requestBodyHarness.js';

vi.mock('../lib/prompt.js', () => ({
  prompt: (...args: unknown[]) => promptMock(...args),
  // Commands close the reader when they have their answers, so the double
  // has to offer it. Without this the call throws and takes the command with
  // it, which reads as the command failing rather than the double lacking a
  // function.
  resetPromptReader: () => undefined,
}));

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: unknown) => {
    getCalls.push([path, params]);
    if (detailOverrides.has(path)) return Promise.resolve({ success: true, data: detailOverrides.get(path) });
    return Promise.resolve(routeGet(path));
  },
  post: (...args: unknown[]) => post(...args),
  put: (...args: unknown[]) => put(...args),
  del: (...args: unknown[]) => del(...args),
  patch: (...args: unknown[]) => patch(...args),
  apiRequest: (...args: unknown[]) => apiRequest(...args),
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

vi.mock('../lib/upload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/upload.js')>();
  return {
    ...actual,
    // Returns one uploaded part per pre-signed part, with an ETag shaped the
    // way the store reports them: quoted.
    runUpload: (args: { parts: { partNumber: number }[] }) =>
      Promise.resolve(args.parts.map((p) => ({ partNumber: p.partNumber, etag: `"etag-${p.partNumber}"` }))),
  };
});

const { registerGpu } = await import('./gpu.js');

const run = runner([registerGpu]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('gpu create', () => {
  it('refuses a --gpu-count that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(
      run,
      [
        'gpu',
        'create',
        '--name',
        'gpu-01',
        '--datacenter',
        'CHI-1',
        '--series',
        'nvidia-rtx_a6000-series',
        '--gpu-count',
        '12x',
        '--ssh-key',
        'example-ssh-key',
      ],
      'gpu-count',
    );
  });

  it('sends seriesId, gpuCount and a resolved sshKeyId', async () => {
    await run([
      'gpu',
      'create',
      '--name',
      'gpu-01',
      '--datacenter',
      'CHI-1',
      '--series',
      'nvidia-rtx_a6000-series',
      '--gpu-count',
      '1',
      '--ssh-key',
      'example-ssh-key',
    ]);

    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/gpu');
    expect(body).toMatchObject({
      name: 'gpu-01',
      datacenterId: DC_ID,
      seriesId: SERIES_ID,
      gpuCount: 1,
      sshKeyId: SSH_KEY_ID,
    });
    expect(body).not.toHaveProperty('configuration');
    expect(body).not.toHaveProperty('networkId');
  });

  it('emits the id of the machine it built, not the job envelope', async () => {
    // A document printed from the create response before the wait would carry
    // the job and never the machine, so a script wanting to attach a volume
    // next would have to list GPU machines and match on the name.
    post.mockImplementation((path: string) => {
      if (path === 'resource/jobs') {
        return Promise.resolve({
          success: true,
          data: { jobs: [{ id: 'job-1', outcome: 'succeeded', resourceId: 'gpu-vm-9' }], notFound: [] },
        });
      }
      // The answer's row carries a different id, so the assertion below pins
      // that the job's own resourceId wins once the wait has followed it.
      return Promise.resolve({
        success: true,
        data: { jobs: [{ job: { id: 'job-1' }, resource: { id: '7e1a2b3c-4d5e-4f60-8a1b-2c3d4e5f6a7b' } }] },
      });
    });

    await run([
      'gpu',
      'create',
      '--name',
      'gpu-01',
      '--datacenter',
      'CHI-1',
      '--series',
      'nvidia-rtx_a6000-series',
      '--gpu-count',
      '1',
      '--ssh-key',
      'example-ssh-key',
      '--wait',
      '--output',
      'json',
    ]);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc).toEqual({ jobId: 'job-1', vmId: 'gpu-vm-9' });
  });

  it('carries the id of the machine row the create wrote, without waiting', async () => {
    post.mockResolvedValue({
      success: true,
      data: { jobs: [{ job: { id: 'job-1' }, resource: { id: 'gpu-vm-9', name: 'gpu-01' } }] },
    });

    await run([
      'gpu',
      'create',
      '--name',
      'gpu-01',
      '--datacenter',
      'CHI-1',
      '--series',
      'nvidia-rtx_a6000-series',
      '--gpu-count',
      '1',
      '--ssh-key',
      'example-ssh-key',
      '--output',
      'json',
    ]);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc).toEqual({ jobId: 'job-1', vmId: 'gpu-vm-9' });
    // Read off the answer, not the job: nothing was polled.
    expect(post.mock.calls.some(([p]) => p === 'resource/jobs')).toBe(false);
  });
});

describe('gpu get', () => {
  it('says which job holds the GPU VM and why its create failed', async () => {
    const holder = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d03';
    detailOverrides.set(`resource/gpu/${VM_ID}`, {
      id: VM_ID,
      name: 'gpu-01',
      status: 'Error',
      ...parkedAndHeld(holder, 'gpu_vm'),
    });

    await run(['gpu', 'get', VM_ID]);

    const out = plainOutput();
    expect(out).toMatch(/Failure reason\s+No capacity left in CHI-1$/m);
    expect(out).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });
});

describe('gpu retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0004-4000-8000-000000000004', VM_ID);

    await run(['gpu', 'retry', VM_ID, '--wait']);

    const [path, body] = post.mock.calls[0] as [string, unknown];
    expect(path).toBe(`resource/gpu/${VM_ID}/retry`);
    expect(body).toEqual({});
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0004-4000-8000-000000000004'] });
  });
});

describe('gpu power --wait', () => {
  /**
   * Runs a power verb with --wait while the machine reads `before` on the first
   * poll and `after` on every one that follows, and returns the paths it read.
   *
   * The wait sleeps five seconds between reads, longer than the default test
   * timeout, so the clock is driven rather than waited on.
   */
  async function runPowerWait(verb: string, before: string, after: string): Promise<string[]> {
    process.exitCode = 0;
    const path = `resource/gpu/${VM_ID}`;
    detailOverrides.set(path, { name: 'gpu-01', status: before });
    vi.useFakeTimers();
    try {
      const done = run(['gpu', verb, VM_ID, '--wait']);
      await vi.advanceTimersByTimeAsync(0);
      detailOverrides.set(path, { name: 'gpu-01', status: after });
      await vi.advanceTimersByTimeAsync(6000);
      await done;
    } finally {
      vi.useRealTimers();
    }
    return getCalls.map(([p]) => p);
  }

  it('start --wait polls the GPU VM until it is Running', async () => {
    const reads = await runPowerWait('start', 'Starting', 'Running');

    expect(post.mock.calls[0]?.[0]).toBe(`resource/gpu/${VM_ID}/start`);
    // Read through the GPU endpoint, twice: the first reading was not Running.
    expect(reads).toEqual([`resource/gpu/${VM_ID}`, `resource/gpu/${VM_ID}`]);
    expect(process.exitCode).toBe(0);
  });

  it('stop --wait polls until it is Stopped', async () => {
    const reads = await runPowerWait('stop', 'Stopping', 'Stopped');

    expect(post.mock.calls[0]?.[0]).toBe(`resource/gpu/${VM_ID}/stop`);
    expect(reads).toEqual([`resource/gpu/${VM_ID}`, `resource/gpu/${VM_ID}`]);
    expect(process.exitCode).toBe(0);
  });
});
