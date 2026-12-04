// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the L2 segment commands. The fixtures and the
// helpers are shared through testSupport/vpcRequestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DC_ID,
  VPC_ID,
  L2_ID,
  RESOURCE_GROUP_ID,
  ApiErrorClass,
  getCalls,
  saidOnStdout,
  post,
  put,
  del,
  fixtureState,
  routeGet,
  runner,
  answerRetry,
  polledFor,
  lastBody,
  expectWholeNumberRefusal,
  resetHarness,
} from '../testSupport/vpcRequestBodyHarness.js';

vi.mock('../api/client.js', async (importOriginal) => ({
  // The real helpers travel with the stubbed requests, so a command that
  // formats an error itself renders it the way the rest of the CLI does.
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: Record<string, unknown>) => {
    getCalls.push([path, params]);
    if (path === `resource/vpcs/${VPC_ID}` && fixtureState.vpcReadOverride) {
      // Resolved through a thenable rather than try/catch plus
      // Promise.reject: the lint rule wants a rejection reason it can prove is
      // an Error, and letting the override's own throw escape gives that.
      const override = fixtureState.vpcReadOverride;
      return Promise.resolve().then(() => ({ success: true, data: override() }));
    }
    return Promise.resolve(routeGet(path, params));
  },
  post: (...args: unknown[]) => post(...args),
  put: (...args: unknown[]) => put(...args),
  del: (...args: unknown[]) => del(...args),
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { registerL2Segment } = await import('./l2segment.js');

const run = runner([registerL2Segment]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('l2-segment list', () => {
  it('refuses a --page that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['l2', 'list', '--page', '12x'], 'page');
  });
});

describe('l2-segment create', () => {
  it('sends only the fields the strict schema takes', async () => {
    // The API refuses addressing fields rather than ignoring them.
    await run(['l2', 'create', '--name', 'lab', '--datacenter', 'CHI-1', '--resource-group', 'example-group']);
    expect(post.mock.calls[0][0]).toBe('resource/l2-segments');
    expect(lastBody(post)).toEqual({ name: 'lab', datacenterId: DC_ID, resourceGroupId: RESOURCE_GROUP_ID });
  });

  it('carries the id of the row the create wrote, without waiting', async () => {
    const SEGMENT_ID = '99999999-1111-4111-8111-111111111111';
    post.mockResolvedValueOnce({
      success: true,
      data: { job: { id: 'job-1' }, resource: { id: SEGMENT_ID, name: 'lab', state: 'creating' } },
    });

    await run(['l2', 'create', '--name', 'lab', '--datacenter', 'CHI-1', '--output', 'json']);

    const doc = JSON.parse(saidOnStdout()) as { jobId: string; segmentId: string | null };
    expect(doc).toEqual({ jobId: 'job-1', segmentId: SEGMENT_ID });
    // Read off the answer, not the job: nothing was polled.
    expect(post.mock.calls.some(([p]) => p === 'resource/jobs')).toBe(false);
  });

  it('carries the id the job names once --wait has followed it', async () => {
    const SEGMENT_ID = '99999999-1111-4111-8111-111111111111';
    post.mockImplementation((path: string) =>
      Promise.resolve(
        path === 'resource/jobs'
          ? {
              success: true,
              data: { jobs: [{ id: 'job-1', outcome: 'succeeded', resourceId: SEGMENT_ID }], notFound: [] },
            }
          : // The row carries a different id, so the document can only hold
            // SEGMENT_ID if the job's own resourceId wins after the wait.
            {
              success: true,
              data: { job: { id: 'job-1' }, resource: { id: '3f6c1d2e-8a4b-4c5d-9e7f-0a1b2c3d4e5f' } },
            },
      ),
    );

    await run(['l2', 'create', '--name', 'lab', '--datacenter', 'CHI-1', '--wait', '--output', 'json']);

    const doc = JSON.parse(saidOnStdout()) as { jobId: string; segmentId: string | null };
    expect(doc.segmentId).toBe(SEGMENT_ID);
  });
});

describe('l2-segment retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0105-4000-8000-000000000105');

    await run(['l2', 'retry', 'lab', '--wait']);

    expect(post.mock.calls[0]).toEqual([`resource/l2-segments/${L2_ID}/retry`, {}]);
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0105-4000-8000-000000000105'] });
  });
});
