// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // `scripts/` holds the conformance harness, which is a dev tool rather
    // than shipped code, so it is not in tsconfig and is not published. It
    // still produces a verdict that can be wrong, so its tests run with
    // everything else.
    include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
    environment: 'node',
  },
});
