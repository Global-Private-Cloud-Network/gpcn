// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import type { Command } from 'commander';
import { buildProgram } from '../program.js';
import { ARGUMENT_GLOSSARY, describeArgument } from './argumentGlossary.js';
import { SEE_ALSO, seeAlsoFor } from './helpLinks.js';
import { formatExamples } from './helpExamples.js';

/**
 * The help page, as a whole rather than as its parts.
 *
 * Two of these guard a reference into something else, an argument name and a
 * related command, and a reference that has gone stale is worse than its
 * absence: it reads as the tool being wrong rather than the page being
 * missing. There is no documentation-page guard, because nothing here links to
 * one.
 */

const program = buildProgram('0.0.0-test');

/** Every command, with the path a user would type to reach it. */
const all: { cmd: Command; path: string }[] = [];
const walk = (command: Command, path: string): void => {
  for (const child of command.commands) {
    if (child.name() === 'help') continue;
    const childPath = path ? `${path} ${child.name()}` : child.name();
    all.push({ cmd: child, path: childPath });
    walk(child, childPath);
  }
};
walk(program, '');

const paths = new Set(all.map(({ path }) => path));

/**
 * Renders a command's help the way a terminal would see it.
 *
 * The empty path is the root page, `gpcn --help`, which is not in `all`
 * because that walk starts at the root's children. It renders through the same
 * formatter and belongs in the guards that walk every page.
 */
const helpOf = (path: string): string => {
  if (path === '') return program.helpInformation();
  const found = all.find((c) => c.path === path);
  if (!found) throw new Error(`no such command: ${path}`);
  return found.cmd.helpInformation();
};

/** Every page a reader can reach, the root included. */
const pages: string[] = ['', ...all.map(({ path }) => path)];

/**
 * The lines of one page that run past the width help is wrapped to.
 *
 * Only a command line inside Examples is exempt. Keying on the text alone
 * exempted every option row too, because those begin with `--`, and the rows
 * with the longest terms are exactly the ones that overran.
 */
const linesOver80 = (page: string): string[] => {
  const over: string[] = [];
  let inExamples = false;
  for (const line of helpOf(page).split('\n')) {
    if (/^\S.*:$/.test(line)) inExamples = line.startsWith('Examples:');
    const isExampleCommand = inExamples && /^\s{4,}\S/.test(line);
    if (!isExampleCommand && line.length > 80)
      over.push(`${page === '' ? '(root)' : page} [${line.length}]: ${line.trim()}`);
  }
  return over;
};

describe('every argument says what it accepts', () => {
  it('finds the arguments to check', () => {
    const count = all.reduce((n, { cmd }) => n + cmd.registeredArguments.length, 0);
    expect(count).toBeGreaterThan(100);
  });

  it('leaves none of them bare', () => {
    // This is what the glossary exists for: an argument with no description
    // makes `--help` print a bare `<vm>` and leaves the reader to guess
    // whether it wants a name.
    const bare = all.flatMap(({ cmd, path }) =>
      cmd.registeredArguments.filter((a) => !a.description).map((a) => `${path} <${a.name()}>`),
    );

    expect(bare).toEqual([]);
  });

  it('has no glossary entry that nothing uses', () => {
    // The other half. An entry for an argument no command declares is a
    // description of something that does not exist, and it would survive a
    // rename silently.
    const used = new Set(all.flatMap(({ cmd }) => cmd.registeredArguments.map((a) => a.name())));
    const unused = Object.keys(ARGUMENT_GLOSSARY).filter((name) => !used.has(name));

    expect(unused).toEqual([]);
  });

  it('says plainly which arguments take a name and which cannot', () => {
    // The single most useful fact about these, and the one a bare argument
    // does not say.
    expect(describeArgument('vm get', 'vm')).toMatch(/name or ID/);
    // A job has no name to resolve, and saying so stops someone hunting for one.
    expect(describeArgument('job watch', 'job-id')).toMatch(/carry no name/);
  });
});

describe('what each command says it does', () => {
  /** Short enough that it only restates the command name. */
  const THIN = 24;

  it('gives every runnable command a description worth reading', () => {
    // A description that restates the path - 'List volumes', 'Get network
    // details' - makes --help read as a repeat of the usage line rather than
    // an explanation of it. A
    // description earns its line by saying something the path does not.
    const thin = all
      .filter(({ cmd }) => cmd.commands.length === 0)
      .filter(({ cmd }) => (cmd.description() || '').length < THIN)
      .map(({ path, cmd }) => `${path}: ${cmd.description()}`);

    expect(thin).toEqual([]);
  });

  it('does not let one run past a paragraph either', () => {
    // The other half. The aim is useful information, not books of it.
    const bloated = all.filter(({ cmd }) => (cmd.description() || '').length > 190).map(({ path }) => path);

    expect(bloated).toEqual([]);
  });
});

describe('see also', () => {
  it('is attached to commands that exist', () => {
    const unknown = Object.keys(SEE_ALSO).filter((path) => !paths.has(path));
    expect(unknown).toEqual([]);
  });

  it('points at commands that exist', () => {
    // A suggestion naming a command that was renamed or removed sends the
    // reader somewhere that refuses them, which is worse than no suggestion.
    const broken: string[] = [];
    for (const [from, related] of Object.entries(SEE_ALSO)) {
      for (const [command] of related) {
        // The flag on the end of a suggestion like `gpcn vm create --subnet`
        // is part of the advice, not part of the path.
        const tokens = command.replace(/^gpcn /, '').split(' ');
        const target = tokens.filter((token) => !token.startsWith('-')).join(' ');
        if (!paths.has(target)) {
          broken.push(`${from} -> ${command}`);
          continue;
        }

        // The flags are checked as well as the command: unchecked, a
        // suggestion can name a real command through an option it does not
        // have, and a reader typing what it says meets an unknown-option
        // refusal.
        const cmd = all.find((c) => c.path === target)?.cmd;
        const known = new Set(
          (cmd?.options ?? []).flatMap((o) => [o.long, o.short].filter((f): f is string => Boolean(f))),
        );
        for (const flag of tokens.filter((token) => token.startsWith('-'))) {
          if (!known.has(flag)) broken.push(`${from} -> ${command} (${target} has no ${flag})`);
        }
      }
    }
    expect(broken).toEqual([]);
  });

  it('never suggests the command the reader is already reading', () => {
    const selfReferential = Object.entries(SEE_ALSO)
      .filter(([path, related]) => related.some(([c]) => c.replace(/^gpcn /, '') === path))
      .map(([path]) => path);
    expect(selfReferential).toEqual([]);
  });

  it('gives a reason beside every suggestion', () => {
    // A bare command name is a riddle. The reason is the part that makes it
    // a next step rather than a list.
    const reasonless = Object.entries(SEE_ALSO).flatMap(([path, related]) =>
      related.filter(([, why]) => !why || why.length < 10).map(([c]) => `${path} -> ${c}`),
    );
    expect(reasonless).toEqual([]);
  });
});

describe('the order of the page', () => {
  it('puts the examples above the options', () => {
    // The research is blunt about this: people reach for examples over every
    // other form of documentation, and placed below the options they would sit
    // under a flag list of more than twenty entries on `vm create`.
    const help = helpOf('vm create');
    expect(help.indexOf('Examples:')).toBeGreaterThan(-1);
    expect(help.indexOf('Options:')).toBeGreaterThan(-1);
    expect(help.indexOf('Examples:')).toBeLessThan(help.indexOf('Options:'));
  });

  it('puts the arguments above the options too', () => {
    const help = helpOf('vm get');
    expect(help.indexOf('Arguments:')).toBeLessThan(help.indexOf('Options:'));
  });

  it('ends on where to go next', () => {
    const help = helpOf('vm get');
    expect(help.indexOf('See also:')).toBeGreaterThan(help.indexOf('Options:'));
  });

  it('keeps every line inside the narrowest terminal it assumes', () => {
    // 80, which is what `lineWidth()` returns when stdout is not a terminal:
    // piped help, a pager, CI. A guard allowing 100 while the formatter wraps
    // to 80 leaves the lines between the two numbers with nothing to catch
    // them.
    //
    // An example's command lines are exempt and have to be: breaking one
    // leaves the reader something they cannot copy.
    expect(pages.flatMap(linesOver80)).toEqual([]);
  });

  it('keeps the root page inside it too, which the walk from its children would skip', () => {
    // `all` starts at the root's children, so the root page is in none of these
    // guards unless added. Asserted on its own as well as through the walk,
    // since a walk that quietly stopped covering it would otherwise break
    // nothing.
    expect(pages).toContain('');
    expect(linesOver80('')).toEqual([]);
    expect(helpOf('')).toContain('Examples:');
  });

  it('wraps an example description rather than letting it run', () => {
    // `formatExamples` wrapped nothing, so a long description ran off the
    // edge on the part of the page people read first.
    const long = `${'w'.repeat(40)} ${'x'.repeat(40)} ${'y'.repeat(20)}`;
    const rendered = formatExamples([{ lines: ['gpcn vm list'], description: long }]);

    for (const line of rendered.split('\n')) {
      if (line.includes('gpcn ')) continue;
      expect(line.length).toBeLessThanOrEqual(80);
    }
    expect(rendered.split('\n').length).toBeGreaterThan(2);
  });

  it('renders a group as its commands, not as a bare usage line', () => {
    const help = helpOf('vpc');
    expect(help).toContain('Commands:');
    expect(help).toContain('subnet');
    expect(help).toContain('vpn');
  });
});

describe('what a command with nothing extra still shows', () => {
  it('needs neither see-also nor learn-more to render', () => {
    // Most commands have neither, and the page has to read as finished rather
    // than as one with sections missing.
    const help = helpOf('config set');
    expect(seeAlsoFor('config set')).toEqual([]);
    expect(help).toContain('Usage: gpcn config set');
    expect(help).not.toContain('See also:');
  });
});

describe('the root page gets what every other page gets', () => {
  /**
   * `attachAllExamples` walks the root as well as the children. Skipped,
   * `gpcn` keeps Commander's layout: examples under the options rather than
   * above them, and a wrong verb refused without the list of verbs.
   */
  it('puts its examples above the options', () => {
    const help = program.helpInformation();

    expect(help.indexOf('Examples:')).toBeGreaterThan(-1);
    expect(help.indexOf('Examples:')).toBeLessThan(help.indexOf('Commands:'));
  });

  it('answers a wrong verb with the verbs that exist', async () => {
    // Driven through a parse, because that is the only way to see what
    // showHelpAfterError actually prints. Without it on the root, a mistyped
    // verb gets a bare usage line while every group lists its commands.
    const fresh = buildProgram('0.0.0-test');
    let stderr = '';
    fresh.exitOverride();
    fresh.configureOutput({
      writeErr: (text) => {
        stderr += text;
      },
      writeOut: () => undefined,
    });

    await fresh.parseAsync(['node', 'gpcn', 'bogus']).catch(() => undefined);

    expect(stderr).toContain('Commands:');
    expect(stderr).toContain('vpc');
    // The root's path is empty, so joining it gave 'gpcn  --help'.
    expect(stderr).not.toMatch(/gpcn {2}/);
  });
});
