// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Option } from 'commander';
import { getOutputFormat, printError, type OutputFormat } from './output.js';
import { fail } from './exit.js';

/**
 * Validates `--timeout` while commander parses it, before the action runs.
 *
 * A raw string reaching the waits through `parseInt` turns a typo into NaN:
 * `NaN ?? 900` is NaN, and every deadline comparison against NaN is false,
 * which silently removes the bound that stops a `--wait` hanging. `10min` is
 * worse than useless — `parseInt` stops at the first non-digit, so it becomes
 * ten seconds and fails a job that is running normally.
 *
 * Parsing here rather than in the handler is the whole point. Every
 * `opts.timeout` sits *after* the write: `vm create` posts the
 * machine and prints "VM creation started" before the flag is read at all, so
 * a handler-level check creates the resource and then exits 1, which a
 * retrying script reads as a failed create.
 *
 * This lives in its own module rather than in `flags.ts`, which is scoped to
 * the booleans the API sends.
 */
export function parseTimeoutSeconds(raw: string): number {
  // Number(), not parseInt(): parseInt('10min') is 10, which accepts a unit
  // the flag does not take. Number.isInteger already excludes NaN and Infinity.
  const seconds = Number(raw);
  // An upper bound as well as a lower one. `1e21` is an integer to
  // Number.isInteger and survives every other check, so a deadline built
  // from it never arrives and the wait it was meant to bound runs forever.
  // A day is longer than any operation this tool waits on.
  const MAX_SECONDS = 86_400;
  // `Number('')` is 0, not NaN, so the `<= 0` clause is what catches an unset
  // environment variable in CI. It must not be dropped.
  if (!Number.isInteger(seconds) || seconds <= 0 || seconds > MAX_SECONDS) {
    printError(`Invalid --timeout '${raw}': give a whole number of seconds between 1 and ${MAX_SECONDS}.`);
    fail();
  }
  return seconds;
}

/**
 * Returns a commander parser for a flag that takes a whole number of 1 or
 * more: a page, a page size, a count, a size in GB, a number of days.
 *
 * `parseInt` stops at the first character that is not a digit, so `100GB`
 * reaches the API as 100 and `3m` as 3, and the request is sent with a value
 * nobody typed. The whole value has to be digits. It is checked while
 * commander parses the flag, before the action runs, for the reason
 * `--timeout` is: a refusal from inside the handler would come after the
 * request it was meant to stop.
 */
export function positiveInt(flag: string): (raw: string) => number {
  return (raw: string): number => {
    // The digit test comes first: Number() reads `1e3`, `0x10` and ` 12 ` as
    // integers, none of which is a whole number as typed.
    const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(value) || value < 1) {
      printError(`Invalid --${flag} '${raw}': give a whole number of 1 or more.`);
      fail();
    }
    return value;
  };
}

/**
 * Validates `--output` while commander parses it, for the same reason
 * `--timeout` is validated here: every command reads the format *after* its
 * request. Refused there, `custom-image upload --output jsonn` finishes a
 * multi-gigabyte upload, stages the image, and then has the refusal roll back
 * into the action's catch and delete it;
 * `ssh-key create --generate --output jsonn` mints a key pair and throws away
 * the private half, which the platform returns exactly once; every create
 * command in between makes its resource and then exits 1, which a retrying
 * script reads as a failed create and repeats.
 *
 * Refusing at parse time puts the check ahead of every request at every call
 * site at once. `getOutputFormat` does the deciding, so there is one spelling
 * of the rule and one wording of the refusal.
 */
export function parseOutputFormat(raw: string): OutputFormat {
  return getOutputFormat(raw);
}

/**
 * The `--output` option. Every command declares the flag through this, so the
 * help line, the default and the parse-time check are the same everywhere,
 * and a handler can read `opts.output` as an `OutputFormat` without checking
 * it again.
 */
export function outputOption(): Option {
  return new Option('--output <fmt>', 'Output format: table, json, yaml').argParser(parseOutputFormat).default('table');
}

/**
 * Commander accumulator for a repeatable option that also takes a
 * comma-separated list: every value, trimmed, empties dropped, in the order
 * given.
 */
export function collectList(value: string, previous: string[] = []): string[] {
  return [
    ...previous,
    ...value
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  ];
}

/** Commander accumulator for a repeatable option whose value is taken whole. */
export function collectValue(value: string, previous: string[]): string[] {
  return [...previous, value];
}
