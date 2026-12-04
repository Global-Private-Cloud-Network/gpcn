// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { get, ApiResponse, ListParams } from '../api/client.js';
import { printWarn, type OutputFormat } from './output.js';
import type { PaginationMeta } from '../api/contract.js';

/**
 * The largest page most endpoints allow. Asking for more is clamped server-side
 * rather than rejected, so this is a ceiling, not a promise.
 */
const MAX_PAGE_SIZE = 100;

/**
 * Stops a runaway loop against an endpoint that ignores paging.
 *
 * 200 pages at 100 rows is 20,000 records — far past anything a terminal should
 * be rendering, and far enough that hitting it means something is wrong rather
 * than that the tenant is large.
 */
const MAX_PAGES = 200;

/** The meta keys that describe one page; every other key describes the list. */
const PAGE_KEYS = new Set(['total', 'page', 'pageSize', 'totalPages', 'hasNextPage', 'hasPreviousPage']);

/**
 * Reads every page of a list endpoint.
 *
 * `--limit` is capped at 100 by the API, so a single request silently truncates
 * any tenant larger than that — the list looks complete and is not. This walks
 * the pages instead, and refuses to guess: if an endpoint reports no pagination
 * at all, the first page is what there is.
 */
export async function getAll<T>(
  path: string,
  params: ListParams = {},
  pageSize = MAX_PAGE_SIZE,
): Promise<ApiResponse<T[]>> {
  const items: T[] = [];
  let meta: Partial<PaginationMeta> | undefined;
  let listMeta: Record<string, unknown> = {};
  let seenFirstId: string | undefined;

  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await get<T[]>(path, { ...params, page, limit: pageSize });
    const batch = Array.isArray(res.data) ? res.data : [];
    meta = res.meta;

    // An endpoint that ignores page/limit returns the same rows forever. The
    // first record repeating is the cheapest way to notice.
    const firstId = (batch[0] as { id?: string } | undefined)?.id;
    if (page > 1 && firstId !== undefined && firstId === seenFirstId) {
      printWarn(`${path} ignored pagination; showing the first page only.`);
      break;
    }
    if (page === 1) {
      seenFirstId = firstId;
      // Keys such as audit events' visibility scope describe the whole list,
      // and a caller reads them as it would from a single page.
      listMeta = Object.fromEntries(Object.entries(res.meta ?? {}).filter(([key]) => !PAGE_KEYS.has(key)));
    }

    items.push(...batch);

    if (batch.length === 0) break;
    const hasSignals = meta?.hasNextPage !== undefined || meta?.totalPages !== undefined;
    const morePages = meta?.hasNextPage ?? (meta?.totalPages !== undefined && page < meta.totalPages);
    if (!morePages) {
      // A full page with no pagination signals gives no way to know whether it
      // is everything. Stopping is right; stopping silently would make an
      // incomplete result look complete.
      if (!hasSignals && batch.length === pageSize) {
        printWarn(`${path} reported no pagination; there may be more than the ${items.length} shown.`);
      }
      break;
    }

    if (page === MAX_PAGES) {
      printWarn(`Stopped after ${MAX_PAGES} pages; results may be incomplete.`);
    }
  }

  return {
    success: true,
    data: items,
    // Report what was actually gathered rather than echoing the last page's
    // meta, which describes one page of a walk the caller does not see.
    meta: { ...listMeta, total: meta?.total ?? items.length, page: 1, pageSize: items.length, totalPages: 1 },
  };
}

/**
 * Chooses between one page and all of them.
 *
 * `--all` overrides `--page` and `--limit` rather than combining with them:
 * "every record" and "the second page of twenty-five" are different requests,
 * and silently honoring both would answer neither.
 */
export async function getPageOrAll<T>(path: string, params: ListParams, all: boolean): Promise<ApiResponse<T[]>> {
  if (!all) return get<T[]>(path, params);
  // page and limit are dropped rather than passed through: getAll sets its own.
  const rest = { ...params };
  delete rest.page;
  delete rest.limit;
  return getAll<T>(path, rest);
}

/**
 * The "Showing n of total" line under a list.
 *
 * Only on the table: the footer is prose, and printing it after JSON or YAML
 * makes the document unparseable by anything downstream. Only with a total:
 * an endpoint that reports none, or reports zero, has nothing to count.
 */
export function printPageFooter(fmt: OutputFormat, shown: number, meta: ApiResponse['meta'], noun: string): void {
  if (fmt === 'table' && meta?.total) console.log(`\nShowing ${shown} of ${meta.total} ${noun}`);
}
