// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Expands a bare `YYYY-MM-DD` to midnight UTC.
 *
 * Some endpoints accept a bare date and others require a full ISO-8601
 * datetime with an offset. Rather than make the caller remember which
 * command is which, a date given to any of them means the start of that day
 * in UTC. Anything else is passed through for the API to judge.
 */
export function toIsoDatetime(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00.000Z` : value;
}
