// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import type { Command } from 'commander';
import { buildProgram } from '../program.js';
import { COMMAND_EXAMPLES, NO_EXAMPLE_NEEDED } from './examples.js';
import { ROOT_EXAMPLES } from './helpExamples.js';

/**
 * Every example the help renders, keyed by where it appears.
 *
 * The guards below walk ROOT_EXAMPLES as well as COMMAND_EXAMPLES: it goes
 * through the same formatter and holds a four-line entry, the shape a doubled
 * continuation shows up in.
 */
const ALL_EXAMPLES: [string, { lines: string[] }[]][] = [
  ...Object.entries(COMMAND_EXAMPLES).map(
    ([path, examples]) => [path, examples ?? []] as [string, { lines: string[] }[]],
  ),
  ['(root help)', ROOT_EXAMPLES],
];

const program = buildProgram('0.0.0-test');

interface Leaf {
  path: string;
  command: Command;
  takesArguments: boolean;
  hasRequiredOption: boolean;
}

/** Every command that actually runs something, with what it needs to be given. */
function leaves(): Leaf[] {
  const found: Leaf[] = [];
  const walk = (command: Command, path: string): void => {
    const children = command.commands.filter((c) => c.name() !== 'help');
    if (children.length === 0) {
      found.push({
        path,
        command,
        takesArguments: command.registeredArguments.length > 0,
        hasRequiredOption: command.options.some((o) => o.mandatory),
      });
      return;
    }
    for (const child of children) walk(child, path ? `${path} ${child.name()}` : child.name());
  };
  walk(program, '');
  return found;
}

/** Splits a command line on spaces, keeping double-quoted arguments whole. */
function tokenize(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m.at(1) ?? m.at(2) ?? '');
}

/**
 * Everything wrong with one example: a command that does not exist, or a flag
 * the command it reaches does not declare.
 *
 * It is the part that keeps these honest — an example naming a renamed flag
 * fails the build instead of sending someone down a path that cannot work.
 * It has a branch for a subcommand that does not exist under a group that
 * does, which a check written only for the root examples lacks.
 */
function problems(line: string): string[] {
  const tokens = tokenize(line);
  const found: string[] = [];
  if (tokens[0] !== 'gpcn') return [`does not start with gpcn: ${line}`];

  let command: Command = program;
  let i = 1;
  while (i < tokens.length) {
    const next = command.commands.find((c) => c.name() === tokens[i] || c.aliases().includes(tokens[i]));
    if (!next) break;
    command = next;
    i++;
  }
  if (command === program) found.push(`no such command: ${line}`);
  // A group takes no positional argument of its own, so a bare token left over
  // under one names a subcommand that does not exist. Without this branch an
  // unknown command is reported only when *nothing* matches, so an example
  // filed under a group and naming a subcommand that is gone resolves against
  // the group and comes back clean.
  //
  // `else if`, not a second `if`: an unknown root command would otherwise be
  // reported twice.
  else if (command.commands.length > 0 && i < tokens.length && !tokens[i].startsWith('-')) {
    found.push(`no subcommand '${tokens[i]}' under '${command.name()}': ${line}`);
  }

  const declared = [...command.options, ...program.options];
  for (; i < tokens.length; i++) {
    if (!tokens[i].startsWith('--')) continue;
    const name = tokens[i].split('=')[0];
    const option = declared.find((o) => o.long === name);
    if (!option) {
      if (name !== '--help') found.push(`'${command.name()}' has no ${name}: ${line}`);
      continue;
    }
    if (option.required && !tokens[i].includes('=')) i++;
  }
  return found;
}

describe('command examples', () => {
  const all = leaves();

  it('finds the command tree', () => {
    // If the walk ever stops matching, every check below would pass vacuously.
    expect(all.length).toBeGreaterThan(100);
  });

  it('resolves every example against the real command tree', () => {
    const broken: string[] = [];
    for (const [path, examples] of Object.entries(COMMAND_EXAMPLES)) {
      for (const example of examples ?? []) {
        // A wrapped example is one command line split for display.
        broken.push(...problems(example.lines.join(' ')).map((p) => `${path}: ${p}`));
      }
    }
    expect(broken).toEqual([]);
  });

  it('catches a subcommand that does not exist under a group that does', () => {
    // A check reporting an unknown command only when nothing matches at all
    // resolves `gpcn vm nonesuch` as far as `vm` and calls it clean. Every
    // example is filed under a path, and most of those paths are groups, so
    // this is the likeliest way for a stale example to survive a rename.
    expect(problems('gpcn vm list')).toEqual([]);
    // Reported without a flag in play, so the flag check cannot be what fires.
    expect(problems('gpcn vm nonesuch')).toEqual(["no subcommand 'nonesuch' under 'vm': gpcn vm nonesuch"]);
    // An unknown root command is still reported exactly once, which is why the
    // branch is an `else if`.
    expect(problems('gpcn nonesuch')).toEqual(['no such command: gpcn nonesuch']);
  });

  it('never teaches a unit suffix a flag does not accept', () => {
    // `--expires-in` is a whole number of days. `90d` worked only because
    // parsing stops at the first letter, and it taught a grammar that does not
    // exist: someone extrapolating to `3m` for three months gets three days,
    // silently, and the key dies 72 hours later.
    const bad: string[] = [];
    for (const [path, examples] of ALL_EXAMPLES) {
      for (const example of examples) {
        const tokens = tokenize(example.lines.join(' '));
        const at = tokens.indexOf('--expires-in');
        if (at !== -1 && !/^\d+$/.test(tokens[at + 1] ?? '')) bad.push(`${path}: ${tokens[at + 1]}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('leaves line continuation to the formatter', () => {
    // Two examples carried their own trailing backslash and a two-space
    // indent on the next line. The formatter adds its own, so the help
    // rendered a doubled marker and a line that could not be pasted.
    const bad: string[] = [];
    for (const [path, examples] of ALL_EXAMPLES) {
      for (const example of examples) {
        for (const line of example.lines) {
          // trimEnd first: a line ending backslash-then-space renders the
          // same doubled marker and slipped past an endsWith on its own.
          if (line.trimEnd().endsWith(String.fromCharCode(92))) bad.push(`${path}: trailing continuation in ${line}`);
          if (line !== line.trimStart()) bad.push(`${path}: leading indent in ${line}`);
        }
      }
    }
    expect(bad).toEqual([]);
  });

  it('never shows a secret-bearing command without the destination it requires', () => {
    // A command offering both --out and --show requires one of them: the
    // secret is returned once and printing it by default drops a live
    // credential into scrollback and CI logs. An example showing the bare
    // form is an invocation that always exits 1.
    const offenders: string[] = [];
    for (const leaf of all) {
      const longs = leaf.command.options.map((o) => o.long);
      if (!longs.includes('--out') || !longs.includes('--show')) continue;
      // --save-to counts, where the command offers it: the secret goes into
      // a profile rather than to a file or the terminal.
      const destinations = ['--out', '--show', '--save-to'].filter((f) => longs.includes(f));
      for (const example of COMMAND_EXAMPLES[leaf.path] ?? []) {
        const tokens = tokenize(example.lines.join(' '));
        if (!destinations.some((flag) => tokens.includes(flag))) {
          offenders.push(`${leaf.path}: ${example.lines.join(' ')}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
  it('gives an example to every command that takes something', () => {
    const missing = all
      .filter((l) => l.takesArguments || l.hasRequiredOption)
      .filter((l) => !COMMAND_EXAMPLES[l.path] && !Object.hasOwn(NO_EXAMPLE_NEEDED, l.path))
      .map((l) => l.path);

    expect(missing).toEqual([]);
  });

  it('keeps the exemption list to commands that really need nothing', () => {
    // An exemption is a decision, so it cannot be used to skip a command that
    // does take arguments. That would leave a command that takes something
    // with no example and nothing asking for one.
    const wrong = Object.keys(NO_EXAMPLE_NEEDED).filter((path) => {
      const leaf = all.find((l) => l.path === path);
      return !leaf || leaf.takesArguments || leaf.hasRequiredOption;
    });
    expect(wrong).toEqual([]);
  });

  it('makes every exemption state its reason', () => {
    // The reason is data, not prose in a shared comment that nothing can
    // check, and the type is what enforces it — an entry without a reason
    // does not compile.
    //
    // Said plainly: the list is empty today, so this case iterates nothing and
    // cannot fail. It guards the one thing the type cannot, an empty string,
    // and starts biting the moment an exemption is added.
    const unexplained = Object.entries(NO_EXAMPLE_NEEDED)
      .filter(([, reason]) => reason.trim().length === 0)
      .map(([path]) => path);
    expect(unexplained).toEqual([]);
  });

  it('never ships a --yes example for a command whose bare form only reads', () => {
    // A command that takes no argument and has no required option does
    // something harmless when run bare. Where such a command also declares
    // `--yes`, the flag belongs to a writing form reached by an option, and an
    // example carrying it is a copyable way to skip the only confirmation
    // there is. `audit-log retention` has that shape: with such an example
    // under the description of the reading form, someone opening the help to
    // see how long events are kept would shorten the retention instead, and
    // the purge that follows cannot be undone.
    //
    // The shape is the test, not the wording. A rule reading the description
    // for words like delete or revoke flags thirteen sound
    // entries, `vm rescue` and `user revoke-role` among them.
    const readWhenBare = all.filter(
      (l) => !l.takesArguments && !l.hasRequiredOption && l.command.options.some((o) => o.long === '--yes'),
    );
    const discovered = readWhenBare.map((l) => l.path);
    // One leaf has this shape today. Pinning the list means the next command
    // that acquires it has to be looked at rather than inherited silently.
    expect(discovered.sort()).toEqual(['audit-log retention']);

    // Both spellings, and the joined form: commander accepts -y wherever
    // --yes is declared and reads --yes=true as the same flag, and a copyable
    // way round the only confirmation there is does not become acceptable for
    // being spelled differently.
    const skipsConfirmation = (line: string) =>
      tokenize(line).some((t) => t === '--yes' || t === '-y' || t.startsWith('--yes=') || t.startsWith('-y='));

    const offenders: string[] = [];
    for (const leaf of readWhenBare) {
      // Every place the help renders an example, not only the per-command
      // table: a root-help line naming this command carries the same flag to
      // the same reader.
      for (const [where, examples] of ALL_EXAMPLES) {
        for (const example of examples) {
          const line = example.lines.join(' ');
          const namesThisLeaf =
            where === leaf.path || line.startsWith(`gpcn ${leaf.path} `) || line === `gpcn ${leaf.path}`;
          if (namesThisLeaf && skipsConfirmation(line)) offenders.push(`${where}: ${line}`);
        }
      }
    }
    expect(offenders).toEqual([]);

    // And the reading form is actually offered, so the help answers the
    // question that brought the reader to it.
    const retention = COMMAND_EXAMPLES['audit-log retention'] ?? [];
    expect(retention.some((e) => e.lines.length === 1 && e.lines[0] === 'gpcn audit-log retention')).toBe(true);
  });

  it('points every example at the command it is filed under', () => {
    const wrong: string[] = [];
    for (const [path, examples] of Object.entries(COMMAND_EXAMPLES)) {
      for (const example of examples ?? []) {
        const line = example.lines.join(' ');
        if (!line.startsWith(`gpcn ${path} `) && line !== `gpcn ${path}`) {
          // A group may illustrate its own subcommands, so only leaves are held
          // to this. Filing a leaf's example under the wrong command would put
          // it in help output nobody reading that command would see.
          if (all.some((l) => l.path === path)) wrong.push(`${path}: ${line}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('coverage of the command groups', () => {
  it('gives every command group at least one example', () => {
    // A group's help lists its commands, and an example beneath it is what
    // shows how one of them is called. A group with no example anywhere
    // beneath it leaves a reader with the list alone, so every group needs
    // one, on itself or on one of its commands.
    const groups: string[] = [];
    const walk = (cmd: Command, prefix: string): void => {
      for (const sub of cmd.commands) {
        const full = prefix ? `${prefix} ${sub.name()}` : sub.name();
        if (sub.commands.length > 0) groups.push(full);
        walk(sub, full);
      }
    };
    walk(program, '');
    const keys = Object.keys(COMMAND_EXAMPLES);
    const uncovered = groups.filter((g) => !keys.some((k) => k === g || k.startsWith(`${g} `)));

    expect(groups.length).toBeGreaterThan(20);
    expect(uncovered).toEqual([]);
  });
});
