// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

// Single source of truth for the version: read it off package.json rather than
// duplicating the literal, where it drifts. This file sits two levels below
// the package root both as src/lib/version.ts and as dist/lib/version.js.
const pkg = JSON.parse(
  readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'),
) as { version: string };

export const CLI_VERSION = pkg.version;

/**
 * Identifies the CLI on every API request. The platform's audit log records
 * the user agent of each call, and without this one CLI activity is logged as
 * `node`, which cannot be told apart from any other script.
 */
export const USER_AGENT = `gpcn-cli/${CLI_VERSION} (node ${process.version}; ${process.platform})`;
