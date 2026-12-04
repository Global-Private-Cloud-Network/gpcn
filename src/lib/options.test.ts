// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { collectList, outputOption, parseTimeoutSeconds, positiveInt } from './options.js';
import { CliExit } from './exit.js';

beforeEach(() => {
  process.exitCode = 0;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('parseTimeoutSeconds', () => {
  it('accepts a whole number of seconds', () => {
    expect(parseTimeoutSeconds('600')).toBe(600);
    expect(parseTimeoutSeconds('1')).toBe(1);
  });

  it.each([
    // The two spellings that do damage if they reach the waits. `abc` arrives
    // as NaN, and every deadline comparison against NaN is false, which
    // removes the bound that stops a --wait hanging. `10min` is worse than
    // rejected: parseInt stops at the first non-digit, so it becomes ten
    // seconds and fails a job that is running normally.
    ['a word', 'abc'],
    ['a unit suffix the flag does not take', '10min'],
    // Number('') is 0, not NaN, so only the `<= 0` clause catches an unset
    // environment variable in CI.
    ['an empty string', ''],
    ['zero', '0'],
    ['a negative', '-5'],
    ['a fraction', '1.5'],
    ['whitespace', '   '],
  ])('refuses %s', (_label, raw) => {
    expect(() => parseTimeoutSeconds(raw)).toThrow(CliExit);
    expect(process.exitCode).toBe(1);
  });

  it('says what a good value looks like', () => {
    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    expect(() => parseTimeoutSeconds('10min')).toThrow(CliExit);
    const out = said.join('\n');
    expect(out).toContain('10min');
    expect(out).toMatch(/whole number of seconds/);
  });

  it('refuses a number too large to be a deadline', () => {
    // `1e21` is an integer to Number.isInteger and passes every other check,
    // so a deadline built from it never arrives and the wait it was meant to
    // bound runs forever. Read by a bare parseInt instead, it becomes 1 and
    // the command fails in about a second.
    expect(() => parseTimeoutSeconds('1e21')).toThrow();
    expect(() => parseTimeoutSeconds('999999999')).toThrow();
    // And the ordinary values are untouched.
    expect(parseTimeoutSeconds('1800')).toBe(1800);
    expect(parseTimeoutSeconds('86400')).toBe(86400);
  });
});

describe('positiveInt', () => {
  it('accepts a whole number of 1 or more and refuses anything else, naming the flag', () => {
    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    const parse = positiveInt('limit');
    expect(parse('12')).toBe(12);
    // `12x` is the one `parseInt` reads as 12. `0` is a whole number but not
    // a count of anything; `1.5` and `abc` are not whole numbers at all.
    for (const raw of ['0', '1.5', 'abc', '12x', '1e3', '0x10', ' 12 ']) {
      process.exitCode = 0;
      expect(() => parse(raw)).toThrow(CliExit);
      expect(process.exitCode).toBe(1);
      expect(said.at(-1)).toContain(`Invalid --limit '${raw}': give a whole number of 1 or more.`);
    }
  });
});

describe('outputOption', () => {
  it('declares --output the same way for every command', () => {
    const option = outputOption();
    expect(option.flags).toBe('--output <fmt>');
    expect(option.description).toBe('Output format: table, json, yaml');
    expect(option.defaultValue).toBe('table');
    expect(option.parseArg?.('json', 'table')).toBe('json');
    expect(() => option.parseArg?.('bogus', 'table')).toThrow(CliExit);
    expect(process.exitCode).toBe(1);
  });
});

describe('collectList', () => {
  it('splits a repeatable list option on commas and keeps repeats in order', () => {
    let acc: string[] = [];
    acc = collectList('alice@example.com, bob@example.com', acc);
    acc = collectList(' carol@example.com ,,', acc);
    acc = collectList('alice@example.com', acc);
    expect(acc).toEqual(['alice@example.com', 'bob@example.com', 'carol@example.com', 'alice@example.com']);
  });
});
