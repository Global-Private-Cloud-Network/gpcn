// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import chalk from 'chalk';
import { readTextFile } from './textFile.js';
import { CliExit } from './exit.js';

let dir = '';
let errors: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gpcn-text-'));
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  process.exitCode = 0;
});

function fileOf(bytes: Buffer): string {
  const file = path.join(dir, 'script');
  writeFileSync(file, bytes);
  return file;
}

function expectRefusal(file: string, maxBytes: number, sentence: string): void {
  process.exitCode = 0;
  expect(() => readTextFile(file, { flag: 'some-file', maxBytes })).toThrow(CliExit);
  expect(process.exitCode).toBe(1);
  expect(errors).toEqual([`${chalk.red('✗')} ${sentence}`]);
}

describe('a text file a flag names', () => {
  it('keeps the byte-order mark, line endings and trailing whitespace', () => {
    const file = fileOf(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('#!/bin/sh\r\necho hi  \r\n\n')]));
    expect(readTextFile(file, { flag: 'some-file', maxBytes: 100 })).toBe('\uFEFF#!/bin/sh\r\necho hi  \r\n\n');
  });

  it('accepts a file holding only a byte-order mark', () => {
    const file = fileOf(Buffer.from([0xef, 0xbb, 0xbf]));
    expect(readTextFile(file, { flag: 'some-file', maxBytes: 100 })).toBe('\uFEFF');
  });

  it('accepts a file of exactly the limit and refuses one byte over', () => {
    expect(readTextFile(fileOf(Buffer.alloc(10, 'a')), { flag: 'some-file', maxBytes: 10 })).toBe('aaaaaaaaaa');
    const over = fileOf(Buffer.from('zq81aaaaaaa'));
    expectRefusal(over, 10, `The --some-file file ${over} is 11 bytes; the limit is 10.`);
  });

  it('counts bytes, not characters', () => {
    const file = fileOf(Buffer.from('zq81éé'));
    expectRefusal(file, 7, `The --some-file file ${file} is 8 bytes; the limit is 7.`);
  });

  it('refuses an empty file', () => {
    const file = fileOf(Buffer.alloc(0));
    expectRefusal(file, 10, `The --some-file file ${file} is empty.`);
  });

  it('refuses bytes that are not UTF-8', () => {
    const file = fileOf(Buffer.from([0x68, 0x69, 0xff]));
    expectRefusal(file, 10, `The --some-file file ${file} is not valid UTF-8 text.`);
  });

  it('reports a file both invalid UTF-8 and over the limit as invalid UTF-8', () => {
    const file = fileOf(Buffer.concat([Buffer.from('zq81'), Buffer.alloc(8, 0xff)]));
    expectRefusal(file, 10, `The --some-file file ${file} is not valid UTF-8 text.`);
  });

  it('refuses a file it cannot read, with the reason', () => {
    const file = path.join(dir, 'missing');
    expectRefusal(
      file,
      10,
      `Cannot read the --some-file file ${file}: ENOENT: no such file or directory, open '${file}'`,
    );
  });
});
