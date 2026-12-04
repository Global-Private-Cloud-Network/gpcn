// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { isUuid } from './resolve.js';

describe('isUuid', () => {
  it('accepts canonical UUIDs in either case', () => {
    expect(isUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
  });

  it('rejects resource names and malformed input', () => {
    expect(isUuid('app-01')).toBe(false);
    expect(isUuid('')).toBe(false);
    expect(isUuid('550e8400-e29b-41d4-a716')).toBe(false);
    expect(isUuid('550e8400-e29b-41d4-a716-446655440000-extra')).toBe(false);
    expect(isUuid('g50e8400-e29b-41d4-a716-446655440000')).toBe(false);
  });
});
