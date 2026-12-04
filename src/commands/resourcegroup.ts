// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError, refuse } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { resolveResourceGroupId, resolveUserId, ResourceGroup, ResourceGroupMember } from '../lib/resolveIdentity.js';
import { fail } from '../lib/exit.js';
import type { ResourceGroupMemberRole } from '../api/contract.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import { positiveInt, outputOption, collectList } from '../lib/options.js';
import { grantedByText } from '../lib/grant.js';

/**
 * The group name, marked when it is the tenant default.
 *
 * Marked in the name rather than in a column of its own, since exactly one
 * group carries it and a column would be a field of dashes with one entry. The
 * tenant default is usually called Default, so the marker is left off when the
 * name already says it and the cell would read 'Default (default)'.
 */
function displayName(g: ResourceGroup): string {
  const name = g.name ?? '—';
  if (g.isDefault !== true) return name;
  return name.trim().toLowerCase() === 'default' ? name : `${name} (default)`;
}

/**
 * What a group holds, as one short phrase.
 *
 * The API counts five kinds, and all five are summarised: showing one of them,
 * a group holding nine VPCs and five L2 segments reads as empty. Kinds at zero
 * are left out instead of printed as noughts, so what is there stands out.
 */
function countsSummary(g: ResourceGroup): string {
  const c = g.resourceCounts;
  if (!c) return '—';
  const parts: string[] = [];
  const add = (n: number | undefined, one: string, many: string) => {
    if (n) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(c.virtualMachines, 'VM', 'VMs');
  add(c.gpuVirtualMachines, 'GPU VM', 'GPU VMs');
  add(c.volumes, 'volume', 'volumes');
  add(c.vpcs, 'VPC', 'VPCs');
  add(c.l2Segments, 'L2 segment', 'L2 segments');
  return parts.length > 0 ? parts.join(', ') : 'nothing yet';
}

export function registerResourceGroup(program: Command): void {
  const group = program.command('resource-group').alias('rg').description('Resource group management and membership');

  group
    .command('list')
    .description('List resource groups. They scope which resources a user or key can reach')
    .option('--search <query>', 'Search by name')
    .option('--sort <field>', 'Sort field')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await getPageOrAll<ResourceGroup>(
          'resource-groups',
          {
            search: opts.search,
            sort: opts.sort,
            page: opts.page,
            limit: opts.limit,
          },
          opts.all === true,
        );
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Description', 'Users', 'Holds', 'Created'],
          items.map((g) => [
            g.id ?? '—',
            displayName(g),
            g.description ?? '—',
            g.userCount ?? 0,
            countsSummary(g),
            g.createdAt ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'resource groups');
        if (fmt === 'table' && res.meta?.total) {
          // The API reports these alongside the list; they are the reason to
          // care about groups at all, so surface them rather than dropping them.
          const meta = res.meta as { unassignedUsers?: number; unassignedVMs?: number };
          if (meta.unassignedUsers !== undefined || meta.unassignedVMs !== undefined) {
            printInfo(`Unassigned: ${meta.unassignedUsers ?? 0} users, ${meta.unassignedVMs ?? 0} VMs`);
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('get <group>')
    .description('Get a resource group and its members')
    .addOption(outputOption())
    .action(async (groupArg, opts) => {
      try {
        const groupId = await resolveResourceGroupId(groupArg);
        // The members list inside the detail paginates at ten, so read at that
        // default the count says ten for a tenant default group the listing
        // counts as eighteen, next to a row saying every live user belongs to
        // it.
        const res = await get<ResourceGroup>(`resource-groups/${groupId}`, { limit: 100 });
        const d = res.data ?? {};
        const memberPages = d.totalPages ?? 1;
        const fmt = opts.output as OutputFormat;

        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Description: d.description ?? '—',
          'Tenant default':
            d.isDefault === true ? 'yes — every live user belongs to it, and it cannot be deleted' : 'no',
          Members:
            memberPages > 1
              ? `${d.members?.length ?? 0}+ — the group holds more than one page of members`
              : (d.members?.length ?? 0),
          Holds: countsSummary(d),
          Created: d.createdAt ?? '—',
        });
        if (fmt === 'table') {
          const members: ResourceGroupMember[] = d.members ?? [];
          if (members.length > 0) {
            console.log('\nMembers:');
            printOutput(
              'table',
              members,
              ['ID', 'Name', 'Email', 'Roles', 'Granted by'],
              members.map((m) => [
                m.id ?? '—',
                m.name ?? '—',
                m.email ?? '—',
                // One line per role, so the grantor beside it is read on the
                // same line. Joined with commas, a display name holding one
                // read as two roles and shifted every grantor after it.
                (m.roles ?? [])
                  .map((r: Partial<ResourceGroupMemberRole>) => r.displayName ?? r.name ?? '—')
                  .join('\n') || '—',
                (m.roles ?? []).map(grantedByText).join('\n') || '—',
              ]),
            );
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('create')
    .description(
      'Create a resource group. If you are a user of this tenant and your own role can grant it, you are added as a Tenant Operator scoped to the new group, so it starts with one member',
    )
    .requiredOption('--name <name>', 'Group name')
    .option('--description <text>', 'Group description')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const body: Record<string, unknown> = { name: opts.name };
        if (opts.description) body.description = opts.description;
        // Create returns { resourceGroupId }, not the group object — the id is
        // under a different key here than everywhere else.
        const res = await post<{ resourceGroupId?: string }>('resource-groups', body);
        const fmt = opts.output as OutputFormat;
        printWriteResult(fmt, res.data ?? {}, () => {
          printSuccess(`Resource group '${opts.name}' created.`);
          if (res.data?.resourceGroupId) printInfo(`ID: ${res.data.resourceGroupId}`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('update <group>')
    .description('Rename a resource group or change its description')
    .option('--name <name>', 'New name')
    .option('--description <text>', 'New description')
    .action(async (groupArg, opts) => {
      try {
        if (!opts.name && !opts.description) {
          printError('Nothing to update. Pass --name or --description.');
          fail();
        }

        const groupId = await resolveResourceGroupId(groupArg);

        // `name` is required on update, not optional, so a description-only edit
        // still has to carry the existing name or the API rejects the body.
        let name: string | undefined = opts.name;
        if (!name) {
          const current = await get<ResourceGroup>(`resource-groups/${groupId}`);
          name = current.data?.name;
          if (!name) {
            printError('Could not read the current group name, which the API requires on update.');
            fail();
          }
        }

        const body: Record<string, unknown> = { name };
        if (opts.description) body.description = opts.description;

        await put(`resource-groups/${groupId}`, body);
        printSuccess('Resource group updated.');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('delete <group...>')
    .description('Delete one or more resource groups')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (groupArgs: string[], opts) => {
      try {
        const label = bulkLabel('resource group', 'resource groups', groupArgs);
        await requireConfirm(`Delete ${label}?`, opts.yes);
        const ids = await Promise.all(groupArgs.map((a) => resolveResourceGroupId(a)));
        assertBatchSize(ids, 'resource group');

        if (ids.length === 1) {
          await del(`resource-groups/${ids[0]}`);
          printSuccess('Resource group deleted.');
          return;
        }
        const res = await post<BulkResponse>('resource-groups/bulk/delete', { ids });
        reportBulk(res.data, 'deleted', 'resource group');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('add-member <group...>')
    .description('Add users to resource groups')
    // No default, so commander still refuses a missing --user itself.
    .requiredOption('--user <user>', 'User ID or email address (repeatable, or comma-separated)', collectList)
    .action(async (groupArgs: string[], opts) => {
      try {
        const userArgs: string[] = opts.user;
        // `--user ,` passes commander's check and names no one.
        if (userArgs.length === 0) {
          printError('--user names no one: give at least one user ID or email address.');
          fail();
        }
        const [groupIds, userIds] = await Promise.all([
          Promise.all(groupArgs.map((g) => resolveResourceGroupId(g))),
          Promise.all(userArgs.map((u) => resolveUserId(u))),
        ]);
        assertBatchSize(groupIds, 'resource group');
        assertBatchSize(userIds, 'user');

        if (groupIds.length === 1 && userIds.length === 1) {
          await post(`resource-groups/${groupIds[0]}/members`, { userId: userIds[0] });
          printSuccess(`Added ${userArgs[0]} to '${groupArgs[0]}'.`);
          return;
        }
        // The bulk route is a cross product: every user joins every group.
        const res = await post<BulkResponse>('resource-groups/bulk/add-members', {
          userIds,
          resourceGroupIds: groupIds,
        });
        reportBulk(res.data, 'added', 'membership');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('remove-member <group...>')
    .description('Remove users from resource groups')
    // No default, so commander still refuses a missing --user itself.
    .requiredOption('--user <user>', 'User ID or email address (repeatable, or comma-separated)', collectList)
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (groupArgs: string[], opts) => {
      try {
        const userArgs: string[] = opts.user;
        // `--user ,` passes commander's check and names no one.
        if (userArgs.length === 0) {
          printError('--user names no one: give at least one user ID or email address.');
          fail();
        }
        if (groupArgs.length === 1 && userArgs.length === 1) {
          await requireConfirm(`Remove ${userArgs[0]} from '${groupArgs[0]}'?`, opts.yes);
          const [groupId, userId] = await Promise.all([
            resolveResourceGroupId(groupArgs[0]),
            resolveUserId(userArgs[0]),
          ]);
          await del(`resource-groups/${groupId}/members/${userId}`);
          printSuccess(`Removed ${userArgs[0]} from '${groupArgs[0]}'.`);
          return;
        }

        // Every name is resolved before the prompt and before any change, so
        // a bad one stops the command with nothing removed.
        const [groupIds, userIds] = await Promise.all([
          Promise.all(groupArgs.map((g) => resolveResourceGroupId(g))),
          Promise.all(userArgs.map((u) => resolveUserId(u))),
        ]);
        assertBatchSize(groupIds, 'resource group');
        assertBatchSize(userIds, 'user');
        await requireConfirm(
          `Remove ${bulkLabel('user', 'users', userArgs)} from ${bulkLabel('group', 'groups', groupArgs)}?`,
          opts.yes,
        );

        // The API has no bulk removal, so each membership is its own request.
        // A refused one is reported and the rest still run; the exit status
        // says whether all of them went through.
        let refused = 0;
        for (const [g, groupId] of groupIds.entries()) {
          for (const [u, userId] of userIds.entries()) {
            try {
              await del(`resource-groups/${groupId}/members/${userId}`);
              printSuccess(`Removed ${userArgs[u]} from '${groupArgs[g]}'.`);
            } catch (err) {
              refuse(`Could not remove ${userArgs[u]} from '${groupArgs[g]}'`, err);
              refused++;
            }
          }
        }
        if (refused > 0) fail();
      } catch (err) {
        handleError(err);
      }
    });
}
