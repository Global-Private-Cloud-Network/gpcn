// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Line wrapping for everything the CLI prints as help.
 *
 * Its own module because both the help page and the refusal hint need it, and
 * the refusal hint is the one that cannot import the help page: the page is
 * built from the hint's own data, not the other way round.
 */

/**
 * How wide a help line may be: the terminal, or 80 when it will not say.
 *
 * `columns` is undefined when stdout is not a terminal, whatever the type says,
 * which is exactly the case where help is piped into a file or a pager. Capped,
 * because text set to the full width of a very wide terminal is no easier to
 * read than text that runs off a narrow one.
 */
export function lineWidth(): number {
  const columns = process.stdout.columns as number | undefined;
  return Math.min(columns ?? 80, 100);
}

/**
 * Breaks text onto lines of at most `width` characters, never mid-word.
 *
 * Two limits, both deliberate. A single token longer than `width` is left to
 * overrun, because breaking a flag name or a URL gives the reader something
 * they cannot copy. And the length is counted in characters, so an escape
 * sequence or a double-width character would measure short. Help text here is
 * plain ASCII and the guard in `helpLayout.test.ts` holds it that way.
 */
export function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line.length === 0) line = word;
    else if (line.length + 1 + word.length <= width) line += ` ${word}`;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines.length > 0 ? lines : [''];
}

/**
 * `term  description` lines, aligned on the widest term and wrapped with a
 * hanging indent so a long description reads as one entry rather than two.
 */
export function describedList(entries: readonly (readonly [string, string])[]): string {
  const width = entries.reduce((widest, [term]) => Math.max(widest, term.length), 0);
  const indent = 2 + width + 2;
  const available = lineWidth() - indent;

  // A term wide enough to leave no room beside it takes a line of its own,
  // with the description under it. A minimum description width in its place
  // goes on writing into columns the terminal does not have, so the entries
  // with the longest terms are the ones whose text runs off the right edge.
  if (available < 24) {
    return entries
      .map(([term, description]) => {
        if (!description) return `  ${term}`;
        return [`  ${term}`, ...wrap(description, Math.max(lineWidth() - 6, 20)).map((l) => `      ${l}`)].join('\n');
      })
      .join('\n');
  }

  return entries
    .map(([term, description]) => {
      if (!description) return `  ${term}`;
      const lines = wrap(description, available);
      const head = `  ${term.padEnd(width)}  ${lines[0]}`;
      const rest = lines.slice(1).map((l) => `${' '.repeat(indent)}${l}`);
      return [head, ...rest].join('\n');
    })
    .join('\n');
}
