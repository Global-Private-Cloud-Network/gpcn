// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { registerAuth } from './commands/auth.js';
import { registerTenant } from './commands/tenant.js';
import { registerConfig } from './commands/config.js';
import { registerVm } from './commands/vm.js';
import { registerGpu } from './commands/gpu.js';
import { registerVpc } from './commands/vpc.js';
import { registerL2Segment } from './commands/l2segment.js';
import { registerVolume } from './commands/volume.js';
import { registerResourceGroup } from './commands/resourcegroup.js';
import { registerCustomImage } from './commands/customimage.js';
import { registerRole } from './commands/role.js';
import { registerAuditLog } from './commands/auditlog.js';
import { registerUser } from './commands/user.js';
import { registerJob } from './commands/job.js';
import { registerSshKey } from './commands/sshkey.js';
import { registerInventory } from './commands/inventory.js';
import { registerMetrics } from './commands/metrics.js';
import { attachAllExamples } from './help/examples.js';
import { captureShellProfile } from './lib/config.js';

/** The whole command tree, ready to parse. Separate from index.ts so tests can build it. */
export function buildProgram(version: string): Command {
  const program = new Command();

  program
    .name('gpcn')
    .description('GPCN CLI — provision, inspect, and manage GPCN resources')
    .version(version)
    .option('--profile <name>', 'Override active profile (env: GPCN_PROFILE)')
    .option('--tenant <id>', 'Override active tenant ID (env: GPCN_TENANT_ID)')
    .hook('preAction', (thisCommand) => {
      const opts = thisCommand.opts();
      // Before the override below, so a command can still tell which profile
      // the shell itself selects.
      captureShellProfile();
      if (opts.profile) process.env.GPCN_PROFILE = opts.profile;
      if (opts.tenant) process.env.GPCN_TENANT_ID = opts.tenant;
    });

  registerAuth(program);
  registerTenant(program);
  registerConfig(program);
  registerVm(program);
  registerGpu(program);
  registerVpc(program);
  registerL2Segment(program);
  registerVolume(program);
  registerResourceGroup(program);
  registerCustomImage(program);
  registerRole(program);
  registerAuditLog(program);
  registerUser(program);
  registerJob(program);
  registerSshKey(program);
  registerInventory(program);
  registerMetrics(program);

  // Every command gets its worked examples from one place, so the root,
  // a group and a leaf all render them the same way.
  attachAllExamples(program);

  // The root's examples are not repeated here: `attachAllExamples` gives the
  // root the same treatment as every other page, which puts them above the
  // options instead of below the whole page.
  program.addHelpText(
    'after',
    `
Environment variables:
  GPCN_API_KEY      Override API key from profile
  GPCN_TENANT_ID    Override tenant ID from profile
  GPCN_PROFILE      Select a named profile
  GPCN_BASE_URL     Override API base URL
  GPCN_TIMEOUT      Request timeout in seconds (default 60)
  GPCN_DEBUG        Show verbose error details

Config file: ~/.config/gpcn/config.yaml
`,
  );

  return program;
}
