// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import type { Command, Help } from 'commander';
import { HelpExample, formatExamples } from './helpExamples.js';
import { describeArgument } from './argumentGlossary.js';
import { seeAlsoFor } from './helpLinks.js';
import { describedList, lineWidth, wrap } from './wrapText.js';

/**
 * The order a help page is rendered in, and the sections Commander has none of.
 *
 * Commander renders usage, description, arguments, options, subcommands, and
 * then whatever `addHelpText('after')` adds — which puts our worked examples
 * below the flag list. On `vm create` that is twenty-odd options between the
 * reader and the one thing research says they are actually looking for:
 * clig.dev is blunt about it, "users tend to use examples over other forms of
 * documentation, so show them first in the help page".
 *
 * So examples sit directly under the description, and the page ends with where
 * to go next rather than with a flag nobody reads twice. The order is:
 *
 *   Usage -> Description -> Examples -> Arguments -> Options -> Commands
 *   -> See also
 *
 * Arguments come after examples rather than before because an example shows
 * what one looks like in place, which is most of what the reader wanted; the
 * section then says what it accepts, which is the part an example cannot carry.
 */

/**
 * The path a user types to reach a command, by command.
 *
 * A `Command` knows its own name and its parent, but rebuilding the path from
 * that inside the formatter would rebuild it on every render; the walk that
 * attaches everything else already knows it, so it records it here.
 */
const PATHS = new WeakMap<Command, string>();

export function rememberPath(command: Command, path: string): void {
  PATHS.set(command, path);
}

function pathOf(command: Command): string {
  const known = PATHS.get(command);
  if (known !== undefined) return known;
  // A command built outside the walk — a test's throwaway, or the root. Its own
  // name is the best available answer and is right for the root.
  return command.name();
}

/** Examples by path, set by the walk so the formatter need not import the data. */
const EXAMPLES = new WeakMap<Command, HelpExample[]>();

export function rememberExamples(command: Command, examples: HelpExample[]): void {
  EXAMPLES.set(command, examples);
}

/** A section, rendered only when it has something in it. */
function section(title: string, body: string | undefined): string[] {
  if (!body) return [];
  return ['', title, body];
}

/**
 * Renders one help page.
 *
 * Installed with `configureHelp` on the root, which every subcommand inherits,
 * so one function governs every page and they cannot drift apart. The count is
 * left out on purpose: a number here goes stale and nothing fails.
 */
export function formatHelp(command: Command, helper: Help): string {
  const path = pathOf(command);
  const out: string[] = [];

  out.push(`Usage: ${helper.commandUsage(command)}`);

  const description = helper.commandDescription(command);
  if (description) out.push('', ...wrap(description, lineWidth()));

  const examples = EXAMPLES.get(command);
  if (examples && examples.length > 0) {
    out.push(...section('Examples:', formatExamples(examples)));
  }

  const args = helper.visibleArguments(command);
  if (args.length > 0) {
    const described = args.map((a) => [`<${a.name()}>`, describeArgument(path, a.name()) ?? ''] as const);
    out.push(...section('Arguments:', describedList(described)));
  }

  const options = helper.visibleOptions(command);
  if (options.length > 0) {
    const described = options.map((o) => [helper.optionTerm(o), helper.optionDescription(o)] as const);
    out.push(...section('Options:', describedList(described)));
  }

  const subcommands = helper.visibleCommands(command);
  if (subcommands.length > 0) {
    const described = subcommands.map((c) => [helper.subcommandTerm(c), helper.subcommandDescription(c)] as const);
    out.push(...section('Commands:', describedList(described)));
  }

  const related = seeAlsoFor(path);
  if (related.length > 0) {
    out.push(...section('See also:', describedList(related)));
  }

  return `${out.join('\n')}\n`;
}
