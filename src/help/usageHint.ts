// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import type { Command } from 'commander';
import { HelpExample, formatExamples } from './helpExamples.js';
import { describedList, lineWidth, wrap } from './wrapText.js';

/**
 * What a command prints after refusing the way it was called.
 *
 * Commander's own refusal is one line — `error: missing required argument
 * 'vm'` — which names what was missing and nothing else: not what the
 * argument is, not what else the command needs, not what a correct call looks
 * like. Someone who mistyped a command they already know then has to ask for
 * help separately to find out what they were supposed to type.
 *
 * So each command carries its own hint, built here and handed to
 * `showHelpAfterError`. It is deliberately NOT the full help: the option list
 * for something like `vm create` runs past twenty lines, and burying the one
 * thing that was wrong in all of it is its own kind of unhelpful. What it shows
 * is the usage line, the things that are actually required, one worked example,
 * and where to get the rest.
 */

/** How many examples a refusal shows. One is orientation; four is the manual. */
const EXAMPLES_ON_ERROR = 1;

/**
 * Requirements a command enforces in its action rather than through Commander.
 *
 * Keyed by the path a user types. `requiredOf` can only see what Commander
 * knows, so for a command checking something itself it lists fewer
 * requirements than the command has, and the reader fixes one, is refused for
 * the next, and meets the one-at-a-time loop these hints exist to end. A
 * repeatable option cannot be declared mandatory without losing its own
 * refusal, and a key that may arrive three ways is not one flag at all.
 */
const ALSO_REQUIRED: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  'vpc vpn create': [
    ['--peer-cidr <cidr>', 'At least one network behind your device. Repeatable'],
    ['--generate-psk, --psk or --psk-file', 'The pre-shared key, by one of these three routes'],
  ],
};

/**
 * The arguments and options the command cannot run without.
 *
 * Commander spells a required option `mandatory` and a required argument
 * `required`, and the two live in different places, which is part of why the
 * default refusal can only ever name one of them at a time.
 */
export function requiredOf(command: Command, path?: string): (readonly [string, string])[] {
  const lines: (readonly [string, string])[] = [];

  // A required argument only when it carries a description. Most are declared
  // inline as `.command('get <vm>')`, which gives Commander no text for
  // them, and listing a bare `<vm>` under Required repeats the usage line
  // one line above it without adding a word.
  for (const argument of command.registeredArguments) {
    if (!argument.required || !argument.description) continue;
    lines.push([`<${argument.name()}>`, argument.description] as const);
  }

  for (const option of command.options) {
    if (!option.mandatory) continue;
    lines.push([option.flags, option.description] as const);
  }

  for (const extra of path ? (ALSO_REQUIRED[path] ?? []) : []) lines.push(extra);

  return lines;
}

/**
 * The full path a user would type, so the closing line is copy-pasteable.
 *
 * Built from the walk rather than from `command.name()`, which gives the leaf
 * alone — `create` is not something anyone can run.
 */
/** The subcommands a group offers, which is what a wrong one needs to be told. */
export function subcommandsOf(command: Command): string[] {
  return command.commands.map((c) => c.name()).filter((n) => n !== 'help');
}

export function usageHintFor(command: Command, path: string, examples: HelpExample[] | undefined): string {
  const parts: string[] = [''];

  // The root's path is empty, and joining on it blindly gives 'gpcn  --help'
  // with two spaces, so the spelling is built from the parts that exist.
  const spelled = ['gpcn', path].filter((part) => part.length > 0).join(' ');

  // `usage()` is the argument and option summary without the name, which is
  // why the name is prepended here.
  parts.push(`Usage: ${spelled} ${command.usage()}`.trimEnd());

  // On a group the answer to 'what was expected' is the list of subcommands, not
  // a list of options: `gpcn vpc bogus` is a wrong verb, and naming the right
  // ones is the whole of the help it needs.
  const subcommands = subcommandsOf(command);
  if (subcommands.length > 0) {
    parts.push('');
    parts.push('Commands:');
    // Wrapped: `vm` has 22 of them, which is 200 characters on one line.
    for (const line of wrap(subcommands.join(', '), lineWidth() - 2)) parts.push(`  ${line}`);
  }

  const required = requiredOf(command, path);
  if (required.length > 0) {
    parts.push('');
    // Plain 'Required', not 'all of these', which is wrong where one of the
    // entries is itself a choice between three flags.
    parts.push('Required:');
    parts.push(describedList(required));
  }

  if (examples && examples.length > 0) {
    parts.push('');
    parts.push('Example:');
    parts.push(formatExamples(examples.slice(0, EXAMPLES_ON_ERROR)));
  }

  parts.push('');
  // A group's help is its command list, so pointing at 'every option' sends
  // the reader looking for a flag list it does not have.
  parts.push(`Try '${spelled} --help' for ${subcommands.length > 0 ? 'every command' : 'every option'}.`);

  return parts.join('\n');
}
