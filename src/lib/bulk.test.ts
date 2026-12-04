// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { summarizeBulk } from './bulk.js';

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * The bulk endpoints answer in four different shapes. Reading the wrong field
 * reports a successful operation as having done nothing, which is how the user
 * resource-group assignment and the SSH key bulk delete both first appeared.
 */
describe('summarizeBulk', () => {
  it('reads the asynchronous shape, where each entry is a job to poll', () => {
    const out = summarizeBulk({ jobs: [{ job: { id: 'j1' } }, { job: { id: 'j2' } }] });
    expect(out.succeeded).toBe(2);
    expect(out.jobs.map((j) => j.job?.id)).toEqual(['j1', 'j2']);
    expect(out.failures).toEqual([]);
  });

  it('reads the results/summary shape, keeping the per-item reason', () => {
    const out = summarizeBulk({
      results: [
        { id: 'a', success: true },
        { id: 'b', success: false, error: 'User not found' },
      ],
      summary: { total: 2, succeeded: 1, failed: 1 },
    });
    expect(out.succeeded).toBe(1);
    expect(out.failures).toEqual([{ id: 'b', reason: 'User not found' }]);
  });

  it('reads the succeeded/failed shape', () => {
    const out = summarizeBulk({ succeeded: ['a', 'b'], failed: [{ id: 'c', reason: 'not_found_or_forbidden' }] });
    expect(out.succeeded).toBe(2);
    expect(out.failures).toEqual([{ id: 'c', reason: 'not_found_or_forbidden' }]);
  });

  it('falls back to the count sent when the response carries no detail', () => {
    // SSH key bulk delete answers { success: true } and nothing else. Without
    // the fallback this reports "nothing was deleted" for keys that are gone.
    expect(summarizeBulk(undefined, 3).succeeded).toBe(3);
    expect(summarizeBulk({}, 2).succeeded).toBe(2);
  });

  it('does not invent successes when the response says nothing and nothing was sent', () => {
    expect(summarizeBulk(undefined).succeeded).toBe(0);
  });

  it('prefers real per-item detail over the fallback count', () => {
    // A response that does report failures must not be overridden by the
    // optimistic count, or a partial failure reads as a clean run.
    const out = summarizeBulk(
      {
        results: [
          { id: 'a', success: true },
          { id: 'b', success: false },
        ],
        summary: { succeeded: 1, failed: 1 },
      },
      2,
    );
    expect(out.succeeded).toBe(1);
    expect(out.failures).toHaveLength(1);
  });
});

describe('mixed shapes', () => {
  it('counts sync successes and dispatched jobs together', () => {
    // Custom image bulk delete answers with both: sync-deleted ids in
    // succeeded, async ones as jobs. Counting only one half under-reports.
    const out = summarizeBulk({ succeeded: ['a'], jobs: [{ job: { id: 'j1' } }], failed: [] });
    expect(out.succeeded).toBe(2);
    expect(out.jobs).toHaveLength(1);
  });
});
