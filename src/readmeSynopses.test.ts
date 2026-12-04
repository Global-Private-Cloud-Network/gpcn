// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { Command, type Option } from 'commander';
import { readFileSync } from 'fs';
import { buildProgram } from './program.js';

/**
 * Every `gpcn ...` line in the README, resolved against the real command tree.
 *
 * The README ships to customers, and a synopsis drifts silently: a command
 * gains a required flag the example omits, or loses one the example still
 * passes. Each of those is a command that cannot run, printed as the way to
 * run it, and reading for them by hand misses some.
 *
 * Read off the built tree rather than maintained as a list, so a flag renamed
 * in a command file fails here without anyone remembering this exists.
 */
const program = buildProgram('0.0.0-test');
const BACKSLASH = String.fromCharCode(92);

/** Lines of the README, with a wrapped synopsis joined back into one. */
function synopses(): string[] {
  const joined: string[] = [];
  for (const raw of readFileSync('README.md', 'utf8').split('\n')) {
    const line = raw.trim();
    const previous = joined.at(-1);
    // Two ways a synopsis wraps. A trailing backslash is one. The other is
    // an indented line aligned under the command above it, which a check of
    // backslashes alone never sees.
    if (
      previous !== undefined &&
      (previous.endsWith(BACKSLASH) ||
        (previous.startsWith('gpcn ') && line.length > 0 && raw !== line && !line.startsWith('gpcn ')))
    ) {
      const head = previous.endsWith(BACKSLASH) ? previous.slice(0, -1).trim() : previous;
      joined[joined.length - 1] = `${head} ${line}`;
    } else {
      joined.push(line);
    }
  }
  return joined.filter((l) => l.startsWith('gpcn '));
}

/** The deepest subcommand a synopsis names, and how many tokens it consumed. */
function leafFor(tokens: string[]): { cmd: Command; used: number } | null {
  let cmd: Command = program;
  let used = 0;
  for (const token of tokens) {
    const next = cmd.commands.find((c) => c.name() === token || c.aliases().includes(token));
    if (!next) {
      // A group followed by a bare word that names none of its subcommands
      // is a misspelling, not the end of the command. Stopping quietly here
      // checks the rest of the line against the group and passes:
      // `gpcn vpc subnett lisst myvpc` is read as `gpcn vpc`.
      // Any word, not only a lower-case one. Every subcommand is lower
      // case, so `gpcn vpc Subnet list myvpc` names none of them — and under a
      // lower-case-only rule it is not even a candidate, so the line is read
      // as `gpcn vpc` and passes.
      const looksLikeSubcommand = cmd.commands.length > 0 && /^[A-Za-z][A-Za-z0-9-]*$/.test(token);
      if (looksLikeSubcommand) return null;
      break;
    }
    cmd = next;
    used++;
  }
  return used === 0 ? null : { cmd, used };
}

/** Placeholder punctuation removed, so what is left is tokens the parser sees. */
function tokenize(line: string): string[] {
  return (
    line
      // A quoted value is one argument however many spaces sit inside it.
      // Split on whitespace alone, `--rule "in tcp 22 0.0.0.0/0"` read as
      // a flag followed by four positional arguments.
      .replace(/"[^"]*"/g, 'VALUE')
      .replace(/'[^']*'/g, 'VALUE')
      .replace(/[[\]|()]/g, ' ')
      .replace(/\.\.\./g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .slice(1)
  );
}

/** Flags written inside square brackets, which a reader takes as optional. */
function bracketedFlags(line: string): Set<string> {
  const found = new Set<string>();
  for (const group of line.match(/\[[^\]]*\]/g) ?? []) {
    for (const token of group.split(/\s+/)) {
      const name = token.replace(/^\[/, '').split('=')[0];
      if (name.startsWith('-')) found.add(name);
    }
  }
  return found;
}

/**
 * The command itself, with everything a shell would not pass to it removed.
 *
 * Counting positionals off the ordinary tokens calls correct lines
 * over-long: an optional group spells its alternatives with a bar
 * (`[--ssh-key my-laptop|none]`), several lines carry a trailing # comment,
 * and one pipes into jq. None of those are arguments.
 */
function commandOnly(line: string): string {
  return line
    .replace(/"[^"]*"|'[^']*'/g, 'VALUE')
    .replace(/\[[^\]]*\]/g, ' ')
    .split('#')[0]
    .split('|')[0];
}

/**
 * The positional arguments a synopsis passes, with option values skipped.
 *
 * A flag that takes a value swallows the token after it, and counting those
 * as positionals would call every correct line over-long.
 */
function positionalsIn(tokens: string[], cmd: Command): string[] {
  const byName = new Map<string, Option>();
  for (let c: Command | null = cmd; c; c = c.parent) {
    for (const option of c.options) {
      if (option.long) byName.set(option.long, option);
      if (option.short) byName.set(option.short, option);
    }
  }
  const passed: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith('-')) {
      passed.push(token);
      continue;
    }
    const option = byName.get(token.split('=')[0]);
    if (option && !token.includes('=') && (option.required || option.optional)) i++;
  }
  return passed;
}

/**
 * The line up to a shell pipe into another program. A bar between spaces,
 * outside brackets and followed by a word, starts the next command
 * (`| jq -r`), whose flags are not this one's; a bar inside brackets
 * (`[--type template | iso]`) or before a flag (`--enable | --disable`) is an
 * alternative.
 */
function beforePipe(line: string): string {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '[' || c === '(' || c === '<') depth++;
    else if ((c === ']' || c === ')' || c === '>') && depth > 0) depth--;
    else if (depth === 0 && line.startsWith(' | ', i) && /[a-z]/.test(line[i + 3] ?? '')) return line.slice(0, i);
  }
  return line;
}

/**
 * What is wrong with each synopsis, as a list of plain sentences.
 *
 * Taken out of the case below so a fixture can exercise it. Fed only the
 * README, which is correct, the check passes with its rule for a misspelled
 * subcommand removed.
 */
export function problemsIn(candidates: string[]): string[] {
  const problems: string[] = [];
  for (const line of candidates.map(beforePipe)) {
    const inBrackets = bracketedFlags(line);
    const tokens = tokenize(line);
    const found = leafFor(tokens);
    if (!found) {
      problems.push(`no such command: ${line}`);
      continue;
    }
    const { cmd, used } = found;
    const declared = new Set<string>();
    for (let c: Command | null = cmd; c; c = c.parent) {
      for (const option of c.options) {
        if (option.long) declared.add(option.long);
        if (option.short) declared.add(option.short);
      }
    }
    for (const token of tokens.slice(used)) {
      if (!token.startsWith('-')) continue;
      const name = token.split('=')[0];
      if (!declared.has(name)) problems.push(`${cmd.name()}: undeclared ${name} in: ${line}`);
    }
    for (const option of cmd.options) {
      // `mandatory` is commander's own word for a required option, as opposed
      // to `required`, which describes the option's argument.
      if (option.mandatory && !tokens.includes(option.long ?? '')) {
        problems.push(`${cmd.name()}: missing required ${option.long} in: ${line}`);
      }
      // Present but bracketed reads as optional, which is the same wrong
      // instruction as leaving it out — and it satisfied the rule above,
      // because the brackets are stripped before the tokens are compared.
      if (option.mandatory && option.long !== undefined && inBrackets.has(option.long)) {
        problems.push(`${cmd.name()}: required ${option.long} shown as optional in: ${line}`);
      }
    }
    // Positional arguments: a synopsis can omit the VPC a command operates
    // on, or carry words left over from an edit, and the flag rules above
    // have nothing to say about either.
    const passed = positionalsIn(tokenize(commandOnly(line)).slice(used), cmd);
    const declaredArgs = cmd.registeredArguments;
    const needed = declaredArgs.filter((a) => a.required).length;
    if (passed.length < needed) {
      problems.push(`${cmd.name()}: missing required argument in: ${line}`);
    }
    if (!declaredArgs.some((a) => a.variadic) && passed.length > declaredArgs.length) {
      problems.push(`${cmd.name()}: too many arguments in: ${line}`);
    }
  }
  return problems;
}

/**
 * Every leaf command of a tree that no README synopsis names, as `a b c`.
 *
 * The other direction of the check: a command added without a README entry
 * passes every synopsis check, because nothing in the README mentions it.
 */
export function missingFromReadme(root: Command, lines: string[]): string[] {
  const missing: string[] = [];
  const walk = (cmd: Command, path: string[]): void => {
    if (cmd.commands.length === 0) {
      const named = `gpcn ${path.join(' ')}`;
      if (!lines.some((l) => l === named || l.startsWith(`${named} `))) missing.push(path.join(' '));
      return;
    }
    for (const child of cmd.commands) {
      if (child.name() !== 'help') walk(child, [...path, child.name()]);
    }
  };
  walk(root, []);
  return missing;
}

describe('the synopses in the README', () => {
  it('finds the lines to check', () => {
    // Guards the rest: a README that stopped matching would pass by checking
    // nothing at all.
    expect(synopses().length).toBeGreaterThan(150);
  });

  it('names only commands and flags that exist, and omits no required one', () => {
    expect(problemsIn(synopses())).toEqual([]);
  });

  it('names every command the CLI has', () => {
    expect(missingFromReadme(program, synopses())).toEqual([]);
  });

  it('reports a command the README does not name', () => {
    const tree = new Command('gpcn');
    const widget = tree.command('widget');
    widget.command('make');
    widget.command('break');

    expect(missingFromReadme(tree, ['gpcn widget make --size 1'])).toEqual(['widget break']);
  });

  it('reports each shape it exists to catch, one line at a time', () => {
    // The README is correct, so feeding it alone proves only that the check
    // says nothing. Each line below is a defect a README synopsis can carry,
    // including shapes a looser check reads as correct.
    const shapes: [string, RegExp][] = [
      ['gpcn vpc subnett lisst myvpc', /no such command/],
      ['gpcn vpc Subnet list myvpc', /no such command/],
      ['gpcn vpc create --name x --cidr 10.0.0.0/16 --datacenter CHI-1 --dnz 1.1.1.1', /undeclared --dnz/],
      ['gpcn vpc create --name x --cidr 10.0.0.0/16', /missing required --datacenter/],
      ['gpcn vpc create --name x --cidr 10.0.0.0/16 [--datacenter CHI-1]', /required --datacenter shown as optional/],
      ['gpcn vpc get', /missing required argument/],
      ['gpcn vpc get myvpc extra words here', /too many arguments/],
      ['gpcn custom-image list [--type template | iso] --bogus', /undeclared --bogus/],
      ['gpcn vm list --bogus | jq -r .', /undeclared --bogus/],
    ];

    // One at a time, so a failure names the line rather than a count.
    for (const [line, expected] of shapes) {
      expect(problemsIn([line]).join(' | ')).toMatch(expected);
    }
  });
});
