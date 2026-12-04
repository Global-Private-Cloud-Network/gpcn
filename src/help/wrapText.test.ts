// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { describedList, lineWidth, wrap } from './wrapText.js';

/**
 * The wrapping itself, tested where the help pages cannot reach it.
 *
 * `describedList` has a branch for a term so wide that nothing fits beside it.
 * No command declares one, so breaking that branch leaves every help page
 * unchanged and the suite green. A unit test is the only honest pin for a
 * branch the command surface does not currently exercise.
 */

describe('describedList', () => {
  it('keeps a normal entry inside the line', () => {
    // Real words, because `wrap` never breaks one: a single 200-character
    // token has nowhere to go and is left whole on purpose.
    const rendered = describedList([['--name <name>', 'word '.repeat(60).trim()]]);

    for (const line of rendered.split('\n')) expect(line.length).toBeLessThanOrEqual(lineWidth());
  });

  it('puts a term with no room beside it on its own line', () => {
    // Writing the description beside such a term would run into columns the
    // terminal does not have, so the widest terms would be the ones whose text
    // runs off the edge. The term itself can still be longer than the line,
    // which nothing can fix.
    const wide = `--${'a'.repeat(70)} <value>`;
    const rendered = describedList([[wide, 'word '.repeat(60).trim()]]);
    const lines = rendered.split('\n');

    expect(lines[0].trim()).toBe(wide);
    for (const line of lines.slice(1)) expect(line.length, line).toBeLessThanOrEqual(lineWidth());
  });

  it('leaves an entry with no description as the term alone', () => {
    expect(describedList([['--flag', '']])).toBe('  --flag');
  });
});

describe('wrap', () => {
  it('never breaks a word', () => {
    const word = 'z'.repeat(30);
    expect(wrap(`${word} ${word}`, 40)).toEqual([word, word]);
  });

  it('gives back a single line that already fits', () => {
    expect(wrap('short enough', 40)).toEqual(['short enough']);
  });
});
