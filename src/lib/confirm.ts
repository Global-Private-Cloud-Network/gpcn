// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import readline from 'readline';
import { printError } from './output.js';
import { fail, succeed } from './exit.js';

export async function confirm(message: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(`${message} [y/N] `, (answer) => {
      rl.close();
      resolve(answer.trim().toLowerCase() === 'y');
    });
  });
}

/**
 * Names what a bulk command is about to act on: the one item by what was
 * typed, or several by their count.
 */
export function bulkLabel(one: string, many: string, items: string[]): string {
  return items.length === 1 ? `${one} '${items[0]}'` : `${items.length} ${many}`;
}

export async function requireConfirm(message: string, yes: boolean): Promise<void> {
  if (yes) return;
  if (!process.stdin.isTTY) {
    printError('Refusing to continue without confirmation: no interactive terminal.');
    printError('Re-run with --yes if you intend to proceed.');
    fail();
  }
  const ok = await confirm(message);
  if (!ok) {
    console.log('Aborted.');
    succeed();
  }
}
