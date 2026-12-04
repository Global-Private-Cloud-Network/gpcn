// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/** Resolves after `ms` milliseconds. A leaf: the client and the waits both use it. */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
