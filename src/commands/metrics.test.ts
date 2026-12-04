// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The query `metrics vms` sends. The fixtures and the runner are shared
// through testSupport/requestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DC_ID,
  getCalls,
  detailOverrides,
  ApiErrorClass,
  errors,
  routeGet,
  runner,
  resetHarness,
} from '../testSupport/requestBodyHarness.js';

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: unknown) => {
    getCalls.push([path, params]);
    if (detailOverrides.has(path)) return Promise.resolve({ success: true, data: detailOverrides.get(path) });
    return Promise.resolve(routeGet(path));
  },
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { registerMetrics } = await import('./metrics.js');

const run = runner([registerMetrics]);

const OTHER_DC_ID = '18181818-1818-4181-8181-181818181818';

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('metrics vms --datacenters', () => {
  it('resolves every name in the list to its UUID', async () => {
    detailOverrides.set('resource/data-centers', [
      { id: DC_ID, name: 'Chicago 1', code: 'CHI-1' },
      { id: OTHER_DC_ID, name: 'Dallas 1', code: 'DAL-1' },
    ]);
    await run(['metrics', 'vms', '--datacenters', 'Chicago 1, Dallas 1']);
    const sent = getCalls.find(([path]) => path === 'metrics/virtual-machines');
    expect(sent).toEqual(['metrics/virtual-machines', { datacenters: [DC_ID, OTHER_DC_ID] }]);
  });

  it.each([['CHI-1,'], [',CHI-1']])("drops the empty element in '%s' and resolves only CHI-1", async (list) => {
    await run(['metrics', 'vms', '--datacenters', list]);
    const sent = getCalls.find(([path]) => path === 'metrics/virtual-machines');
    expect(sent).toEqual(['metrics/virtual-machines', { datacenters: [DC_ID] }]);
  });

  it('refuses an empty data center list before any request', async () => {
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;

    await expect(run(['metrics', 'vms', '--datacenters', ','])).rejects.toThrow(CliExit);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      '--datacenters names no data center: give at least one data center ID, code or name.',
    );
    expect(getCalls).toEqual([]);
    process.exitCode = 0;
  });
});
