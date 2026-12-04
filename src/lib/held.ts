// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import type { HeldBy } from '../api/contract.js';

/**
 * The job holding a resource, as every resource read names it.
 *
 * Null when nothing holds the resource. A related job can hold it too — a
 * subnet create holding its VPC, a volume attach holding the machine — which
 * is why the holder's own resource type travels with it.
 */
export type { HeldBy };

/**
 * The holder in words, with the job id a caller can follow.
 *
 * The verb is the platform's short word for the work (`resize`, `attach
 * interface`), so it is preferred over the bare operation.
 */
export function heldByText(h: Partial<HeldBy> | null | undefined): string {
  if (h === null || h === undefined) return '—';
  return `${h.verb ?? h.operation ?? 'a job'} (job ${h.jobId})`;
}
