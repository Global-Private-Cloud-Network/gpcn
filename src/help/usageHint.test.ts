// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { Command } from 'commander';
import { requiredOf, subcommandsOf, usageHintFor } from './usageHint.js';
import { buildProgram } from '../program.js';

/**
 * What a command says when it is called wrongly.
 *
 * Commander's own refusal is one line naming the first thing that was missing,
 * and it says nothing else: not what the argument is for, not what else the
 * command needs, not what a correct call looks like. Every case here is a
 * thing that line does not carry.
 */

describe('what counts as required', () => {
  it('lists a required option with its description', () => {
    // The usage line shows required options only as `[options]`, so this is
    // the one place they appear at all.
    const cmd = new Command('create')
      .requiredOption('--name <name>', 'Network name')
      .option('--cidr <cidr>', 'Address range');

    const lines = requiredOf(cmd);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('--name <name>');
    expect(lines[0]).toContain('Network name');
  });

  it('leaves out an optional one', () => {
    const cmd = new Command('create').option('--cidr <cidr>', 'Address range');
    expect(requiredOf(cmd)).toEqual([]);
  });

  it('leaves out a required argument that carries no description', () => {
    // Most are declared inline as `.command('get <network>')`, which gives
    // Commander no text for them. Listing a bare `<network>` under Required
    // repeats the usage line one line above it and adds nothing.
    const cmd = new Command('get').argument('<network>');
    expect(requiredOf(cmd)).toEqual([]);
  });

  it('includes a required argument that does carry one', () => {
    const cmd = new Command('get').argument('<network>', 'Network ID or name');
    const lines = requiredOf(cmd);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('<network>');
    expect(lines[0]).toContain('Network ID or name');
  });

  it('leaves out an optional argument', () => {
    const cmd = new Command('get').argument('[network]', 'Network ID or name');
    expect(requiredOf(cmd)).toEqual([]);
  });
});

describe('the hint itself', () => {
  const build = (): Command =>
    new Command('create')
      .description('Create a network')
      .argument('<vpc>')
      .requiredOption('--name <name>', 'Network name')
      .requiredOption('--datacenter <dc>', 'Data center');

  it('names the full path, not the leaf, so the line can be retyped', () => {
    // `create` is not something anyone can run.
    const hint = usageHintFor(build(), 'vpc vpn create', undefined);
    expect(hint).toContain('Usage: gpcn vpc vpn create');
    expect(hint).toContain("Try 'gpcn vpc vpn create --help'");
  });

  it('lists every required option rather than only the first', () => {
    // Commander names one missing thing and exits, so a caller fixes one and
    // is refused again for the next.
    const hint = usageHintFor(build(), 'network create', undefined);
    expect(hint).toContain('--name <name>');
    expect(hint).toContain('--datacenter <dc>');
    // Plainly 'Required', not 'all of these', which is wrong wherever one of
    // the entries is itself a choice between flags.
    expect(hint).toContain('Required:');
    expect(hint).not.toContain('all of these');
  });

  it('names what the action enforces, not only what Commander knows', () => {
    // `requiredOf` reads Commander's mandatory options, so a command checking
    // something in its own action listed fewer requirements than it has, and
    // the reader met the one-at-a-time loop these hints exist to end.
    const hint = usageHintFor(build(), 'vpc vpn create', undefined);

    expect(hint).toContain('--peer-cidr');
    expect(hint).toMatch(/--generate-psk.*--psk-file/);
  });

  it('says Required, singular, when there is one', () => {
    const cmd = new Command('create').requiredOption('--name <name>', 'Network name');
    const hint = usageHintFor(cmd, 'network create', undefined);
    expect(hint).toContain('Required:');
    expect(hint).not.toContain('all of these');
  });

  it('shows one example, not the whole set', () => {
    // A refusal is orientation. Four worked examples is the manual, and burying
    // the one thing that was wrong in all of it is its own kind of unhelpful.
    const hint = usageHintFor(build(), 'network create', [
      { lines: ['gpcn network create --name a'], description: 'First' },
      { lines: ['gpcn network create --name b'], description: 'Second' },
      { lines: ['gpcn network create --name c'], description: 'Third' },
    ]);
    expect(hint).toContain('First');
    expect(hint).not.toContain('Second');
    expect(hint).not.toContain('Third');
  });

  it('works for a command with no examples at all', () => {
    // The hint goes on every command. One with no worked example is no less
    // refusable than one with three.
    const hint = usageHintFor(build(), 'network create', undefined);
    expect(hint).toContain('Usage: gpcn network create');
    expect(hint).not.toContain('Example:');
  });

  it('lists the subcommands of a group, which is what a wrong verb needs', () => {
    const group = new Command('vpc');
    group.command('list');
    group.command('create');
    const hint = usageHintFor(group, 'vpc', undefined);
    expect(hint).toContain('Commands:');
    expect(hint).toContain('list, create');
  });

  it('points a group at its commands, and a command at its options', () => {
    // A group has no option list to send anyone to, so 'every option' sends
    // the reader looking for one that is not there.
    const group = new Command('vpc');
    group.command('list');
    expect(usageHintFor(group, 'vpc', undefined)).toContain("--help' for every command.");

    const leaf = new Command('create');
    leaf.option('--name <name>', 'A name');
    expect(usageHintFor(leaf, 'vpc create', undefined)).toContain("--help' for every option.");
  });

  it('does not offer commander’s own help subcommand as a choice', () => {
    const group = new Command('vpc');
    group.command('list');
    expect(subcommandsOf(group)).toEqual(['list']);
  });
});

describe('every command in the real tree', () => {
  const program = buildProgram('0.0.0-test');

  /** Every command, with the path a user would type. */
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

  it('finds the commands to check', () => {
    // Guards the rest: a walk that stopped matching would pass by checking
    // nothing at all.
    expect(all.length).toBeGreaterThan(100);
  });

  it('carries a hint, so none can be refused with one bare line', () => {
    // The coverage rule. A command added without one is what this file exists
    // to catch, and it would otherwise ship silently.
    const missing = all
      .filter(({ cmd }) => {
        const hint = (cmd as unknown as { _showHelpAfterError?: string | boolean })._showHelpAfterError;
        return typeof hint !== 'string' || hint.length === 0;
      })
      .map(({ path }) => path);

    expect(missing).toEqual([]);
  });

  it('keeps every line inside a terminal', () => {
    // The argument descriptions are long enough to wrap, and the refusal is
    // read on the narrowest terminal anyone has: it is what greets a mistake.
    const tooWide: string[] = [];
    for (const { cmd, path } of all) {
      const hint = (cmd as unknown as { _showHelpAfterError?: string })._showHelpAfterError ?? '';
      for (const line of hint.split('\n')) {
        if (line.length > 100) tooWide.push(`${path}: ${line}`);
      }
    }
    expect(tooWide).toEqual([]);
  });

  it('names its own path in its own hint, rather than another command’s', () => {
    // The hint is built during a tree walk, so an off-by-one in that walk would
    // give every command the previous one's usage line, which reads as correct
    // until someone follows it.
    const wrong = all
      .filter(({ cmd, path }) => {
        const hint = (cmd as unknown as { _showHelpAfterError?: string })._showHelpAfterError ?? '';
        return !hint.includes(`Usage: gpcn ${path}`);
      })
      .map(({ path }) => path);

    expect(wrong).toEqual([]);
  });
});
