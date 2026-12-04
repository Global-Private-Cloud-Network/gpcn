// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const get = vi.fn();
const printWarn = vi.fn();

vi.mock('../api/client.js', () => ({ get: (...a: unknown[]) => get(...a) }));
vi.mock('./output.js', () => ({ printWarn: (...a: unknown[]) => printWarn(...a) }));

const { getAll, printPageFooter } = await import('./paginate.js');

const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `id-${from + i}` }));

beforeEach(() => {
  get.mockReset();
  printWarn.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('getAll', () => {
  it('walks pages until the API reports the end', async () => {
    get
      .mockResolvedValueOnce({ success: true, data: rows(100), meta: { total: 150, hasNextPage: true } })
      .mockResolvedValueOnce({ success: true, data: rows(50, 100), meta: { total: 150, hasNextPage: false } });
    const res = await getAll('resource/things');
    expect(res.data).toHaveLength(150);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the list-wide meta of the first page, such as a visibility scope', async () => {
    const auditScope = { tier: 'self' };
    get
      .mockResolvedValueOnce({ success: true, data: rows(100), meta: { total: 150, hasNextPage: true, auditScope } })
      .mockResolvedValueOnce({ success: true, data: rows(50, 100), meta: { total: 150, hasNextPage: false } });
    const res = await getAll('audit-logs/events');
    expect(res.meta).toEqual({ auditScope, total: 150, page: 1, pageSize: 150, totalPages: 1 });
  });

  it('warns when a full page arrives with no pagination signals', async () => {
    // An endpoint that reports neither hasNextPage nor totalPages gives no way
    // to know whether the full page is everything. Stopping is right; stopping
    // silently makes an incomplete result look complete — the exact failure
    // this tool exists to avoid.
    get.mockResolvedValueOnce({ success: true, data: rows(100), meta: {} });
    const res = await getAll('resource/things');
    expect(res.data).toHaveLength(100);
    expect(printWarn).toHaveBeenCalledWith(expect.stringMatching(/no pagination|may be more/i));
  });

  it('does not warn when a short page arrives with no signals', async () => {
    // Fewer rows than the page size is its own end-of-data signal.
    get.mockResolvedValueOnce({ success: true, data: rows(7), meta: {} });
    await getAll('resource/things');
    expect(printWarn).not.toHaveBeenCalled();
  });

  it('stops with a warning when an endpoint ignores pagination', async () => {
    get.mockResolvedValue({ success: true, data: rows(100), meta: { hasNextPage: true } });
    const res = await getAll('resource/things');
    expect(res.data).toHaveLength(100);
    expect(printWarn).toHaveBeenCalledWith(expect.stringMatching(/ignored pagination/i));
  });
});

describe('printPageFooter', () => {
  it('prints the page footer only for a table with a total', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    printPageFooter('table', 2, { total: 5 }, 'volumes');
    expect(log.mock.calls).toEqual([['\nShowing 2 of 5 volumes']]);
    // Off the table the footer would land after the document; with no total,
    // or a total of zero, there is nothing to count.
    printPageFooter('json', 2, { total: 5 }, 'volumes');
    printPageFooter('yaml', 2, { total: 5 }, 'volumes');
    printPageFooter('table', 0, { total: 0 }, 'volumes');
    printPageFooter('table', 2, {}, 'volumes');
    printPageFooter('table', 2, undefined, 'volumes');
    expect(log).toHaveBeenCalledTimes(1);
  });
});
