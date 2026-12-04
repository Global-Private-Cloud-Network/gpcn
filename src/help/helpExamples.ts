// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * The help-example type, the root examples and the renderer for both.
 *
 * In their own module because program.ts and examples.ts each needed the
 * other: program.ts imported attachAllExamples, examples.ts imported
 * HelpExample and formatExamples. A cycle resolves at runtime here only
 * because the uses are deferred, which is luck rather than design.
 */
import { lineWidth, wrap } from './wrapText.js';

export interface HelpExample {
  /** The command, split where the help output wraps it. */
  lines: string[];
  description: string;
}

/**
 * The examples at the foot of `gpcn --help`.
 *
 * Kept as data so a test can resolve each one against the real command tree,
 * so an example naming a filter that does not exist or a flag that has been
 * renamed fails the suite instead of being advertised.
 */
export const ROOT_EXAMPLES: HelpExample[] = [
  { lines: ['gpcn auth init'], description: 'Configure your API key' },
  { lines: ['gpcn auth whoami'], description: 'Show who the active key authenticates as' },
  { lines: ['gpcn dc --vpc'], description: 'List data centers that offer VPCs' },
  { lines: ['gpcn vm list --datacenter CHI-1'], description: 'List the VMs in one data center' },
  {
    lines: ['gpcn vpc create --name prod-vpc --cidr 10.20.0.0/16 --datacenter CHI-1'],
    description: 'Create a VPC',
  },
  {
    lines: ['gpcn vpc subnet create prod-vpc --name web --wait'],
    // Not "deploy it to a data center": a VPC belongs to exactly one, named on
    // the line above, and this carves a subnet out of it. That wording would
    // send readers looking for a `vpc deploy` that does not exist.
    description: 'Carve a subnet out of it',
  },
  {
    lines: [
      'gpcn vm create --name app-01 --datacenter CHI-1',
      '--image "Ubuntu 24.04 LTS" --size vm-gen-small-1',
      '--subnet web --vpc prod-vpc --ssh-key my-key',
      '--wait',
    ],
    description: 'Create a VM and wait until it runs',
  },
  { lines: ['gpcn vm console app-01 --open'], description: 'Open a VM console in the browser' },
  { lines: ['gpcn job watch <job-id>'], description: 'Watch an async job' },
];

/**
 * Renders examples as a description followed by the command it describes.
 *
 * Not at the end of the command line, padded to a fixed column: across the
 * whole command surface a third of the descriptions overrun any such column
 * and land wherever the line happens to end, and the longest commands run
 * past eighty characters before the description even begins. Putting the
 * description first cannot misalign: it reads the same whatever the command
 * length, which is the point of having one format for the root, a group and a
 * leaf alike.
 */
export function formatExamples(examples: HelpExample[]): string {
  return examples
    .map(({ lines, description }) => {
      // Continuations sit one step deeper, so a wrapped command reads as one
      // line rather than three separate ones.
      const command = lines
        .map((line, i) => {
          const indent = i === 0 ? '    ' : '      ';
          return i < lines.length - 1 ? `${indent}${line} \\` : `${indent}${line}`;
        })
        .join('\n');
      // The description wraps. The command lines do not, because a command
      // broken across lines is one a reader cannot copy.
      const wrapped = wrap(description, lineWidth() - 2)
        .map((line) => `  ${line}`)
        .join('\n');
      return `${wrapped}\n${command}`;
    })
    .join('\n\n');
}
