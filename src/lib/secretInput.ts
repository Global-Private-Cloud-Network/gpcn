// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import fs from 'fs';
import { prompt } from './prompt.js';
import { printError, printWarn } from './output.js';
import { fail } from './exit.js';

/**
 * A secret a command needs, taken from wherever the caller chose to put it.
 *
 * `vm create --password <value>` and `ssh-key create --passphrase <value>`
 * put a secret in the argument list, where `ps`, the shell history and every
 * CI log can read it. The flag still accepts a value, because scripts exist,
 * but three things guard it: a bare flag prompts for the value without echo, a
 * `--<flag>-file` reads it from a file, and a value given inline draws one
 * warning on stderr saying where it has ended up.
 *
 * Commander gives an optional-value flag the value `true` when it is present
 * without one, which is how "prompt me" is told apart from "here it is".
 */
export async function readSecretOption(
  inline: string | boolean | undefined,
  file: string | undefined,
  names: { flag: string; label: string },
): Promise<string | undefined> {
  if (inline !== undefined && file !== undefined) {
    printError(`Pass --${names.flag} or --${names.flag}-file, not both.`);
    fail();
  }

  if (file !== undefined) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      printError(`Could not read --${names.flag}-file ${file}: ${err instanceof Error ? err.message : String(err)}`);
      fail();
    }
    // The first line: an editor adds a trailing newline, and a file that
    // holds one secret holds it on one line.
    const value = raw.split(/\r?\n/)[0];
    if (value.length === 0) {
      printError(`--${names.flag}-file ${file} is empty.`);
      fail();
    }
    return value;
  }

  if (inline === true) {
    // Not trimmed, so all three routes agree. The flag and the file keep what
    // they are given, and a passphrase that begins or ends with a space is
    // still the passphrase — trimming it here produces a key the same tool
    // cannot unlock afterwards, with nothing on screen to say why.
    const value = await prompt(`${names.label}: `, true, false);
    if (value.length === 0) {
      printError(`No ${names.label.toLowerCase()} entered.`);
      fail();
    }
    return value;
  }

  if (typeof inline === 'string') {
    printWarn(
      `--${names.flag} was given on the command line, where process listings and shell history can read it. ` +
        `Use --${names.flag} with no value to be prompted, or --${names.flag}-file.`,
    );
    return inline;
  }

  return undefined;
}
