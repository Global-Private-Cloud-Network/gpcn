// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { printOutput, printSuccess, printInfo, printError, type OutputFormat, printRecord } from '../lib/output.js';
import { fail } from '../lib/exit.js';
import { loadConfig, saveConfig, setProfileValue, resolveProfileName } from '../lib/config.js';
import { outputOption } from '../lib/options.js';
import type { LoginUser } from '../api/contract.js';

interface Tenant {
  id?: string;
  name?: string;
  entityTypeCode?: string;
  parentName?: string | null;
  notificationFromEmail?: string;
}

export function registerTenant(program: Command): void {
  const tenant = program.command('tenant').description('Tenant management and context');

  tenant
    .command('list')
    .description('Show your tenant context (the customer API exposes no cross-tenant listing)')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<LoginUser>('users/me');
        const d: Partial<LoginUser> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        const tenantData: Tenant = {
          id: d.entityId,
          name: d.entityName,
          entityTypeCode: d.entityTypeCode,
          parentName: d.parentEntityName,
          notificationFromEmail: d.notificationFromEmail,
        };
        printOutput(
          fmt,
          tenantData,
          ['ID', 'Name', 'Type', 'Parent'],
          [
            [
              tenantData.id ?? '—',
              tenantData.name ?? '—',
              tenantData.entityTypeCode ?? '—',
              tenantData.parentName ?? '—',
            ],
          ],
        );
      } catch (err) {
        handleError(err);
      }
    });

  tenant
    .command('get')
    .description('Show your tenant details, from your user record')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<LoginUser>('users/me');
        const d: Partial<LoginUser> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        const tenantData: Tenant = {
          id: d.entityId,
          name: d.entityName,
          entityTypeCode: d.entityTypeCode,
          parentName: d.parentEntityName,
          notificationFromEmail: d.notificationFromEmail,
        };
        printRecord(fmt, tenantData, {
          ID: tenantData.id ?? '—',
          Name: tenantData.name ?? '—',
          Type: tenantData.entityTypeCode ?? '—',
          Parent: tenantData.parentName ?? '—',
          Email: tenantData.notificationFromEmail ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  tenant
    .command('use <tenant>')
    .description('Set the active tenant ID for the current profile')
    .action((tenantArg) => {
      // The profile in effect, not the stored default: under `--profile lab`
      // or GPCN_PROFILE=lab, `lab` is the profile this command runs as.
      const profileName = resolveProfileName();
      // The write creates a profile that does not exist yet, which a mistyped
      // GPCN_PROFILE names, so the creation is said as `config set` says it.
      const isNew = !Object.hasOwn(loadConfig().profiles, profileName);
      setProfileValue('tenantId', tenantArg, profileName);
      if (isNew) printInfo(`Created profile '${profileName}'.`);
      printSuccess(`Active tenant set to: ${tenantArg}`);
      console.log(`  Profile: ${profileName}`);
    });

  tenant
    .command('clear')
    .description('Clear the active tenant from the current profile')
    .action(() => {
      const config = loadConfig();
      // The profile in effect, as `tenant use` writes it.
      const profileName = resolveProfileName();
      const profile = config.profiles[profileName];
      // A mistyped --profile or GPCN_PROFILE names no profile, so there is
      // nothing to clear, and saying otherwise leaves the real one's tenant
      // in use while the reader believes it gone.
      if (!profile) {
        printError(`Profile '${profileName}' does not exist, so it has no tenant to clear.`);
        fail();
      }
      delete profile.tenantId;
      saveConfig(config);
      printSuccess("Active tenant cleared. Commands use your API key's tenant.");
      console.log(`  Profile: ${profileName}`);
    });
}
