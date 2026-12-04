// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi } from 'vitest';
import { getOutputFormat, printWriteResult } from './output.js';
import { CliExit } from './exit.js';

describe('getOutputFormat', () => {
  it('recognizes the explicit formats', () => {
    expect(getOutputFormat('json')).toBe('json');
    expect(getOutputFormat('yaml')).toBe('yaml');
    expect(getOutputFormat('table')).toBe('table');
  });

  it('falls back to table when the flag was not given', () => {
    expect(getOutputFormat(undefined)).toBe('table');
  });

  it('refuses a value it does not know instead of quietly printing a table', () => {
    // A script asking for a machine-readable format and getting a rendered
    // table back cannot tell it was misunderstood, so `--output jsonn` would
    // fail at the parsing step, well away from the cause.
    const said: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    try {
      expect(() => getOutputFormat('xml')).toThrow(CliExit);
      expect(() => getOutputFormat('')).toThrow(CliExit);
      expect(said.join('\n')).toMatch(/table, json or yaml/);
    } finally {
      spy.mockRestore();
      process.exitCode = 0;
    }
  });
});

describe('printWriteResult', () => {
  it('prints a write result as a document off the table, and as prose on it', () => {
    const out: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
      out.push(a.map(String).join(' '));
    });
    try {
      const say = vi.fn(() => console.log('Created.'));
      printWriteResult('json', { id: 'a1' }, say);
      expect(out).toEqual(['{\n  "id": "a1"\n}']);
      printWriteResult('yaml', { id: 'a1' }, say);
      expect(out.slice(1)).toEqual(['id: a1\n']);
      expect(say).not.toHaveBeenCalled();
      printWriteResult('table', { id: 'a1' }, say);
      expect(out.slice(2)).toEqual(['Created.']);
      expect(say).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
