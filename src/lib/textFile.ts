// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { isUtf8 } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { printError } from './output.js';
import { fail } from './exit.js';

/**
 * The whole of a text file a flag names, exactly as it is stored.
 *
 * Nothing is trimmed or normalized: a byte-order mark, the line endings and a
 * trailing newline all stay. Bytes that are not UTF-8 are refused, because
 * decoding them puts replacement characters in their place. The limit counts
 * bytes, as the API's does. No refusal quotes the contents.
 */
export function readTextFile(filePath: string, opts: { flag: string; maxBytes: number }): string {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch (err) {
    printError(`Cannot read the --${opts.flag} file ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    fail();
  }
  if (buf.length === 0) {
    printError(`The --${opts.flag} file ${filePath} is empty.`);
    fail();
  }
  if (!isUtf8(buf)) {
    printError(`The --${opts.flag} file ${filePath} is not valid UTF-8 text.`);
    fail();
  }
  if (buf.length > opts.maxBytes) {
    printError(`The --${opts.flag} file ${filePath} is ${buf.length} bytes; the limit is ${opts.maxBytes}.`);
    fail();
  }
  return buf.toString('utf8');
}
