#!/usr/bin/env node
// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { buildProgram } from './program.js';
import { CliExit } from './lib/exit.js';
import { CLI_VERSION } from './lib/version.js';

buildProgram(CLI_VERSION)
  .parseAsync(process.argv)
  .catch((err: unknown) => {
    // Commands end via fail()/succeed(), which set process.exitCode and unwind.
    // The message was already printed, so just let Node exit on its own — calling
    // process.exit() here produces bogus exit codes on Windows.
    if (err instanceof CliExit) return;
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
