// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { readSubcommands } from './commandSource.js';

/**
 * The scan two flag-surface suites read the command tree through.
 *
 * Both of those assert about the subcommands this returns, so a scan that
 * quietly stopped reaching a file would take its flags out of their reach
 * and leave them green. The one thing it does that is easy to get wrong is
 * deciding which files to read, and that turns on what the file does rather
 * than on the name of an export.
 */
describe('the subcommand scan', () => {
  let root: string;
  let fixtureCommands: string;
  let fixtureLib: string;

  beforeAll(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'gpcn-scan-'));
    fixtureCommands = path.join(root, 'commands');
    fixtureLib = path.join(root, 'lib');
    mkdirSync(fixtureCommands);
    mkdirSync(fixtureLib);
    // Registers a subcommand; exports nothing called `register`.
    writeFileSync(
      path.join(fixtureLib, 'widgets.ts'),
      [
        'export function attachWidgets(p: Command) {',
        '  p.command(' + JSON.stringify('widget') + ').option(' + JSON.stringify('--x <x>') + ');',
        '}',
      ].join('\n'),
    );
    // Registers nothing, and says so in prose that names the call.
    writeFileSync(path.join(fixtureLib, 'bystander.ts'), '// Nothing here calls .command( on anything.');
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads the helpers in src/lib that register a command', () => {
    // `events` is registered from src/lib, not src/commands, and its
    // --output goes unchecked whenever this scan misses it.
    const files = new Set(readSubcommands().map((c) => c.file));
    expect(files.has('events.ts')).toBe(true);
  });

  it('reads a helper by the registration call, not by the name of its export', () => {
    // Every helper in this repository satisfies both this rule and one keyed
    // on the export's name, so asserting against the real tree cannot tell
    // them apart: keyed on the name, the rest of the suite stays green. The
    // fixture is a helper that
    // registers a subcommand and exports nothing called `register`, which is
    // the case the two rules disagree about.
    const found = readSubcommands(fixtureCommands, fixtureLib);
    expect(found.map((c) => c.name)).toContain('widget');
  });

  it('leaves alone a lib file that registers nothing', () => {
    // The other half: a rule that read every file would satisfy the case
    // above by doing no selection at all.
    const found = readSubcommands(fixtureCommands, fixtureLib);
    expect(found.map((c) => c.file)).not.toContain('bystander.ts');
  });

  it('reads src/commands whether or not those files match the helper rule', () => {
    // The helper rule applies to src/lib alone. Narrowing it must never
    // narrow the directory the scan exists for.
    const files = new Set(readSubcommands().map((c) => c.file));
    expect(files.has('vpc.ts')).toBe(true);
    expect(files.size).toBeGreaterThan(10);
  });

  it('refuses a verb whose registration the scan cannot name', () => {
    // One call names the verb and the other passes a variable. Reading only
    // the literal one would report one command where two are registered, and
    // the second would sit outside every scan.
    const dir = path.join(root, 'unnamed');
    mkdirSync(dir);
    const Q = String.fromCharCode(39);
    writeFileSync(
      path.join(dir, 'gizmos.ts'),
      [
        'function declareSpin(parent: Command, name: string): void {',
        '  parent.command(name).option(' + Q + '--yes' + Q + ');',
        '}',
        'export function registerGizmos(g: Command, verb: string): void {',
        '  declareSpin(g, ' + Q + 'spin' + Q + ');',
        '  declareSpin(g, verb);',
        '}',
      ].join('\n'),
    );

    expect(() => readSubcommands(dir)).toThrow('gizmos.ts: declareSpin is called with a name that is not a literal');
  });
});
