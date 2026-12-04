// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { readdirSync, readFileSync } from 'fs';
import path from 'path';

/**
 * Whether a file actually calls `.command(`, as opposed to talking about it.
 *
 * Comments are stripped first. A file that only mentions the call in prose
 * registers nothing, and reading it yields a list of subcommands named
 * `(unnamed)` from whatever followed the words.
 */
function callsCommand(source: string): boolean {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/.*$/gm, ' ');
  return withoutComments.includes('.command(');
}

/**
 * The names a subcommand declared under a parameter is registered with, or
 * undefined when its name is written out.
 *
 * One declaration can be registered under several names: a function
 * `declareX(parent: Command, name: string)` holds `.command(name)` or
 * `.command(`${name} <arg>`)`, and each call `declareX(group, 'verb')` in the
 * same file registers it once more. Read literally, every such chunk is named
 * `(unnamed)` or `${name}`, so its ids collide and an exemption for one
 * covers all of them. Each call site becomes its own subcommand instead,
 * named as a user types it, with the same body.
 *
 * A parameterised declaration with no call that names it is refused rather
 * than reported as `(unnamed)`, which would take it out of every scan.
 */
function parameterisedNames(source: string, at: number, chunk: string, file: string): string[] | undefined {
  const bare = /^\s*name\s*\)/.test(chunk);
  const template = /^\s*`\$\{name\}([^`]*)`/.exec(chunk);
  if (!bare && !template) return undefined;
  const suffix = template?.[1] ?? '';

  const declarations = [
    ...source.slice(0, at).matchAll(/function\s+(\w+)\(\s*\w+\s*:\s*Command\s*,\s*name\s*:\s*string\s*\)/g),
  ];
  const fn = declarations.at(-1)?.[1];
  if (!fn) throw new Error(`${file}: a command is declared under a parameter outside a (parent, name) function`);

  // Every call, literal or not: one whose name the scan cannot read would
  // register a command no scan considers, so it is refused rather than
  // skipped. The declaration itself is not a call.
  const everyCall = [...source.matchAll(new RegExp(`\\b${fn}\\(([^)]*)\\)`, 'g'))].filter(
    (c) => !/:\s*Command/.test(c[1]),
  );
  const literal = new RegExp(`^\\s*\\w+\\s*,\\s*'([^']+)'\\s*$`);
  if (everyCall.some((c) => !literal.test(c[1]))) {
    throw new Error(`${file}: ${fn} is called with a name that is not a literal`);
  }
  const calls = everyCall.map((c) => literal.exec(c[1])!);
  if (calls.length === 0) throw new Error(`${file}: ${fn} declares a command under a parameter, and no call names it`);
  return calls.map((c) => `${c[1]}${suffix}`);
}

interface Subcommand {
  file: string;
  name: string;
  body: string;
}

/**
 * Every subcommand in src/commands, as a name and the source that follows it.
 *
 * Commander builds a subcommand by chaining onto `.command(...)`, so the text
 * between one `.command(` and the next is that subcommand's declaration and
 * handler. Splitting on it is crude, but it is exactly the boundary that the
 * defects these scans guard against cross: an option chained onto the
 * subcommand above the one that needs it.
 *
 * This lives outside the tests because two of them read the same surface, and
 * a parser that drifts between copies would quietly stop covering half of it.
 */
export function readSubcommands(commandsDir?: string, libDirOverride?: string): Subcommand[] {
  const dir = commandsDir ?? path.resolve(import.meta.dirname, '..', 'commands');
  const found: Subcommand[] = [];

  // Not only src/commands: a few subcommands are registered from helpers in
  // src/lib, and a scan that misses those leaves their flags unchecked —
  // `events` declares an --output that, missed, nothing holds to the parser
  // rule.
  //
  // Only helpers that register one, recognized by the registration call
  // itself rather than by the name of the export around it: a helper whose
  // export is renamed still registers subcommands, and under a name-keyed
  // rule it would drop out of every scan silently.
  const libDir = libDirOverride ?? path.resolve(import.meta.dirname, '..', 'lib');
  // Scanned by default, and whenever a lib dir is named. A fixture that
  // gives only a commands dir is asking about that dir alone — and one that
  // names a lib dir is how the file rule below is exercised on something
  // other than this repository's own helpers, which all happen to satisfy
  // both the rule and a name-keyed one.
  const scanLib = libDirOverride !== undefined || commandsDir === undefined;
  const registersSubcommands = (from: string, file: string) =>
    callsCommand(readFileSync(path.join(from, file), 'utf8'));
  const files = [
    ...readdirSync(dir).map((f) => ({ dir, file: f })),
    ...(scanLib ? readdirSync(libDir).map((f) => ({ dir: libDir, file: f })) : []),
  ].filter(
    ({ dir: from, file }) =>
      file.endsWith('.ts') && !file.endsWith('.test.ts') && (from === dir || registersSubcommands(from, file)),
  );

  for (const { dir: from, file } of files) {
    const source = readFileSync(path.join(from, file), 'utf8');
    const chunks = source.split('.command(');

    // The first chunk is everything before any subcommand — imports, helpers,
    // and the group declaration. It owns no options.
    let offset = chunks[0].length;
    for (const chunk of chunks.slice(1)) {
      const at = offset;
      offset += '.command('.length + chunk.length;
      const names = parameterisedNames(source, at, chunk, file);
      if (names) {
        for (const name of names) found.push({ file, name, body: chunk });
        continue;
      }
      const name = /^\s*[`'"]([^`'"]+)[`'"]/.exec(chunk)?.[1] ?? '(unnamed)';
      found.push({ file, name, body: chunk });
    }
  }

  return found;
}
