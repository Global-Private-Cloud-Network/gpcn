// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import fs from 'fs';
import path from 'path';
import Table from 'cli-table3';
import { dump as yamlDump } from 'js-yaml';
import chalk from 'chalk';
import { fail } from './exit.js';

export type OutputFormat = 'table' | 'json' | 'yaml';

export function getOutputFormat(fmt: string | undefined): OutputFormat {
  if (fmt === undefined || fmt === 'table') return 'table';
  if (fmt === 'json') return 'json';
  if (fmt === 'yaml') return 'yaml';
  // Anything else is refused rather than falling through to a table and exit
  // 0, where `--output jsonn` in a script produces a rendered table that the
  // next step tries to parse as JSON. A typo in a machine-readable flag has to
  // be an error.
  printError(`Unknown output format '${fmt}'. Use table, json or yaml.`);
  fail();
}

export function printJson(data: unknown): void {
  console.log(JSON.stringify(data, null, 2));
}

export function printYaml(data: unknown): void {
  console.log(yamlDump(data));
}

/** The rendered table, for a caller that needs to choose the stream. */
export function formatTable(headers: string[], rows: (string | number | null | undefined)[][]): string {
  const t = new Table({
    head: headers.map((h) => chalk.cyan(h)),
    style: { head: [], border: [] },
  });
  for (const row of rows) {
    t.push(row.map((c) => (c == null ? '' : String(c))));
  }
  return t.toString();
}

function printTable(headers: string[], rows: (string | number | null | undefined)[][]): void {
  console.log(formatTable(headers, rows));
}

export function printSuccess(msg: string): void {
  console.log(chalk.green('✓') + ' ' + msg);
}

export function printError(msg: string): void {
  console.error(chalk.red('✗') + ' ' + msg);
}

export function printWarn(msg: string): void {
  console.warn(chalk.yellow('!') + ' ' + msg);
}

export function printInfo(msg: string): void {
  console.log(chalk.dim(msg));
}

export function printKeyValue(pairs: Record<string, string | number | null | undefined>): void {
  const maxLen = Math.max(...Object.keys(pairs).map((k) => k.length));
  for (const [k, v] of Object.entries(pairs)) {
    const label = chalk.cyan(k.padEnd(maxLen));
    console.log(`  ${label}  ${v ?? chalk.dim('—')}`);
  }
}

/**
 * A single record: key/value for a person, the underlying object for a machine.
 *
 * The sibling of printOutput for commands that show one thing rather than a
 * table. Without --output, "who am I" and "which profiles exist" can be looked
 * at but not parsed.
 *
 * The machine form takes the data object, not the display pairs, so the JSON
 * carries real field names and types rather than the padded, em-dashed strings
 * the table view shows.
 */
export function printRecord(
  fmt: OutputFormat,
  data: unknown,
  pairs: Record<string, string | number | null | undefined>,
): void {
  if (fmt === 'json') printJson(data);
  else if (fmt === 'yaml') printYaml(data);
  else printKeyValue(pairs);
}

/**
 * The answer to a write: the document for a machine, a sentence for a person.
 *
 * Off the table the caller's document goes to stdout as JSON or YAML and
 * nothing else does, so a script can parse what the command printed. On the
 * table `say` prints the prose instead.
 */
export function printWriteResult(fmt: OutputFormat, doc: Record<string, unknown>, say: () => void): void {
  if (fmt !== 'table') printOutput(fmt, doc, [], []);
  else say();
}

export function printOutput(
  fmt: OutputFormat,
  data: unknown,
  tableHeaders: string[],
  tableRows: (string | number | null | undefined)[][],
): void {
  if (fmt === 'json') {
    printJson(data);
  } else if (fmt === 'yaml') {
    printYaml(data);
  } else {
    printTable(tableHeaders, tableRows);
  }
}

/**
 * Writes a secret to disk and reports the permissions it actually ended up with.
 *
 * chmod is a no-op on Windows, so claiming 0600 there would be a false
 * assurance — report the real mode and say what governs access instead.
 *
 * `quiet` suppresses the report, not the write: the confirmation goes to
 * stdout, so under --output json it would sit inside the document the caller
 * is about to parse. A quiet caller is expected to put the path in that
 * document instead. The Windows warning goes to stderr and is left alone.
 */
export function writeSecretFile(
  outPath: string,
  contents: string,
  quiet = false,
  label = 'Private key',
): { path: string; mode: string } {
  // `wx`: create, and fail if anything is already there. A plain write follows
  // a symlink someone else has planted at the path and overwrites whatever it
  // points at, with the secret. `wx` refuses a symlink as it refuses a file,
  // because to the exclusive-create check an existing link is an existing path.
  try {
    fs.writeFileSync(outPath, contents, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === 'EEXIST') {
      printError(`${outPath} already exists. Choose another --out path, or remove it first.`);
      fail();
    }
    throw err;
  }
  try {
    fs.chmodSync(outPath, 0o600);
  } catch {
    // Best effort; the mode check below reports what was actually achieved.
  }

  let mode = '';
  try {
    mode = (fs.statSync(outPath).mode & 0o777).toString(8);
  } catch {
    // If we cannot stat it we simply omit the mode from the message.
  }

  if (!quiet) printSuccess(`${label} written to ${outPath}${mode ? ` (mode ${mode})` : ''}.`);
  if (process.platform === 'win32') {
    printWarn('POSIX permissions do not apply on Windows; the file inherits its directory ACLs.');
  }
  // The achieved mode is returned on the quiet path too: dropped there, a
  // caller emitting a document has nothing to report but the path it already
  // knows. Returned so it can say what was actually achieved rather than what
  // was asked for, which differs on Windows.
  return { path: outPath, mode };
}

/**
 * Refuses a destination for a secret before the secret exists.
 *
 * The API returns a new key or a generated private key once. If the write
 * fails afterwards because the path was taken, the secret has been minted and
 * is already gone. So the check that `writeSecretFile` enforces at write time
 * is also made here, ahead of the request that mints the thing to write.
 */
export function assertSecretDestination(outPath: string, advice = 'Choose another path, or remove it first.'): void {
  let exists = false;
  try {
    fs.lstatSync(outPath);
    exists = true;
  } catch {
    // Nothing there, which is what is wanted.
  }
  if (exists) {
    // The advice is the caller's, because a generic "choose another path"
    // names an option some callers do not have: `ssh-key create` derives its
    // destination from --name and has no --out to point at.
    printError(`${outPath} already exists. ${advice}`);
    fail();
  }
  if (!fs.existsSync(path.dirname(outPath))) {
    printError(`The directory for ${outPath} does not exist.`);
    fail();
  }
}
