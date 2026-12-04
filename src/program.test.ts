// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import type { Command } from 'commander';
import { buildProgram } from './program.js';
import { ROOT_EXAMPLES, formatExamples } from './help/helpExamples.js';

/** Splits a command line on spaces, keeping double-quoted arguments whole. */
function tokenize(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m.at(1) ?? m.at(2) ?? '');
}

/**
 * Everything wrong with one example: a subcommand that does not exist, or a
 * flag the command it reaches does not declare. Positional arguments are not
 * checked; placeholders like <job-id> stand in for them.
 */
function problems(program: Command, line: string): string[] {
  const tokens = tokenize(line);
  if (tokens[0] !== 'gpcn') return [`does not start with gpcn: ${line}`];

  let command = program;
  let i = 1;
  while (i < tokens.length) {
    const next = command.commands.find((c) => c.name() === tokens[i] || c.aliases().includes(tokens[i]));
    if (!next) break;
    command = next;
    i++;
  }

  const found: string[] = [];
  if (command === program) found.push(`no such command: ${line}`);
  if (command.commands.length > 0 && i < tokens.length && !tokens[i].startsWith('-')) {
    found.push(`no subcommand '${tokens[i]}' under '${command.name()}'`);
  }

  // Global options are declared on the root, and every command answers --help.
  const declared = [...command.options, ...program.options];
  for (; i < tokens.length; i++) {
    if (!tokens[i].startsWith('--')) continue;
    const name = tokens[i].split('=')[0];
    const option = declared.find((o) => o.long === name);
    if (!option) {
      if (name !== '--help') found.push(`'${command.name()}' has no ${name}`);
      continue;
    }
    // A flag that takes a value consumes the next token, so a value is never
    // read as a flag of its own.
    if ((option.required || option.optional) && !tokens[i].includes('=')) i++;
  }
  return found;
}

describe('gpcn --help examples', () => {
  const program = buildProgram('0.0.0-test');

  it('resolves every example to a real command using only flags it declares', () => {
    const all = ROOT_EXAMPLES.flatMap((e) => problems(program, e.lines.join(' ')));
    expect(all).toEqual([]);
  });

  it('catches an example naming a flag the command does not have', () => {
    // An invented flag, and a renamed one: `vm create` takes `--size`, not
    // `--configuration`, and an example still spelling the old name cannot
    // run.
    expect(problems(program, 'gpcn vm list --frobnicate running')).toEqual(["'list' has no --frobnicate"]);
    expect(
      problems(program, 'gpcn vm create --name app-01 --datacenter yyz --image ubuntu-24.04 --configuration g-small-1'),
    ).toEqual(["'create' has no --configuration"]);
  });

  it('catches a subcommand that does not exist', () => {
    expect(problems(program, 'gpcn vm frobnicate app-01')).toEqual(["no subcommand 'frobnicate' under 'vm'"]);
  });

  it('prints every example, wrapped lines continued with a backslash', () => {
    const text = formatExamples(ROOT_EXAMPLES);
    for (const example of ROOT_EXAMPLES) expect(text).toContain(example.description);
    expect(text).toContain('--image "Ubuntu 24.04 LTS" --size vm-gen-small-1 \\');
  });

  it('puts the description above its command, so length cannot misalign it', () => {
    const text = formatExamples([
      { lines: ['gpcn vm get app-01'], description: 'Short' },
      {
        lines: ['gpcn vm create --name a --datacenter CHI-1 --image "Ubuntu 24.04 LTS" --size vm-gen-small-1'],
        description: 'Long enough to have overrun the old fixed column',
      },
    ]);
    const lines = text.split('\n').filter((l) => l.trim().length > 0);

    // Descriptions at one depth, commands at another, whatever their length.
    const descriptions = lines.filter((l) => !l.trimStart().startsWith('gpcn'));
    const commands = lines.filter((l) => l.trimStart().startsWith('gpcn'));
    expect(descriptions.every((l) => l.startsWith('  ') && !l.startsWith('   '))).toBe(true);
    expect(commands.every((l) => l.startsWith('    gpcn'))).toBe(true);
  });
});
