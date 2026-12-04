// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, afterEach } from 'vitest';
import { CliExit, fail, succeed } from './exit.js';

afterEach(() => {
  process.exitCode = 0;
});

describe('fail', () => {
  it('throws CliExit rather than exiting the process', () => {
    expect(() => fail()).toThrow(CliExit);
  });

  it('sets the exit code so Node reports it once the loop drains', () => {
    expect(() => fail(2)).toThrow(CliExit);
    expect(process.exitCode).toBe(2);
  });

  it('defaults to 1', () => {
    try {
      fail();
    } catch (err) {
      expect((err as CliExit).code).toBe(1);
    }
    expect(process.exitCode).toBe(1);
  });
});

describe('succeed', () => {
  it('unwinds with a zero exit code', () => {
    expect(() => succeed()).toThrow(CliExit);
    expect(process.exitCode).toBe(0);
  });
});
