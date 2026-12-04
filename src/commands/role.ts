// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  printWarn,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { requireConfirm } from '../lib/confirm.js';
import { resolveRoleId, listRoles, isSystemRole, Role, RolePermission } from '../lib/resolveIdentity.js';
import { fail } from '../lib/exit.js';
import { outputOption } from '../lib/options.js';

/**
 * Parses `resource:action` grants, repeatable and comma-separated.
 *
 * Kept as a Commander reducer so `--permission vm:read --permission vm:create`
 * and `--permission vm:read,vm:create` mean the same thing.
 */
function collectPermissions(value: string, previous: RolePermission[]): RolePermission[] {
  const parsed = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((entry) => {
      const [resource, action, ...rest] = entry.split(':');
      if (!resource || !action || rest.length > 0) {
        printError(`Permissions are written resource:action — '${entry}' is not.`);
        fail();
      }
      return { resource, action };
    });
  return [...previous, ...parsed];
}

/**
 * Shortens a description for table output.
 *
 * The built-in roles carry sentence-long descriptions, and a column sized to
 * the longest of them pushes the table past any terminal. JSON and YAML output
 * keep the full text.
 */
function truncate(text: string, max = 72): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Groups a role's grants by resource so the actions on each read together. */
function permissionRows(permissions: RolePermission[]): string[][] {
  const byResource = new Map<string, string[]>();
  for (const p of permissions) {
    const resource = p.resource ?? '—';
    byResource.set(resource, [...(byResource.get(resource) ?? []), p.action ?? '—']);
  }
  return [...byResource.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([resource, actions]) => [resource, [...actions].sort().join(', ')]);
}

export function registerRole(program: Command): void {
  const group = program.command('role').description('Roles and the permissions they grant');

  group
    .command('list')
    .description('List roles by name and description; role get shows what one grants')
    .option('--assignable', 'Only roles you can assign to a user')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const roles = await listRoles(opts.assignable === true);
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          roles,
          // The id is a column, not a JSON-only field. The flags that take a
          // role say they also take an id and name this listing as where to
          // find one.
          ['ID', 'Name', 'Display Name', 'Kind', 'Description'],
          roles.map((r) => [
            r.id ?? '—',
            r.name ?? '—',
            r.displayName ?? '—',
            isSystemRole(r) ? 'built-in' : 'custom',
            r.description ? truncate(r.description) : '—',
          ]),
        );
        if (fmt === 'table') {
          // The list endpoint omits permissions, so the only way to see what a
          // role actually grants is to ask for it by name.
          printInfo("Run 'gpcn role get <role>' to see what a role grants.");
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('get <role>')
    .description('Show a role and every permission it grants')
    .addOption(outputOption())
    .action(async (roleArg, opts) => {
      try {
        const roleId = await resolveRoleId(roleArg);
        const res = await get<Role>(`roles/${roleId}`);
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          'Display name': d.displayName ?? '—',
          Description: d.description ?? '—',
          Kind: isSystemRole(d) ? 'built-in (immutable)' : 'custom',
          Scope: d.entityId ?? 'all tenants',
          Permissions: d.permissions?.length ?? 0,
        });
        if (fmt === 'table') {
          const permissions = d.permissions ?? [];
          if (permissions.length === 0) {
            printInfo('This role grants nothing.');
            return;
          }
          console.log('\nPermissions:');
          printOutput('table', permissions, ['Resource', 'Actions'], permissionRows(permissions));
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('create')
    .description('Create a custom role from a set of permissions. Repeat --permission once per grant')
    .requiredOption('--name <name>', 'Identifier, lowercase with hyphens')
    .requiredOption('--display-name <text>', 'Human-readable name')
    .option('--description <text>', 'What the role is for')
    .option('--permission <resource:action>', 'Grant (repeatable, or comma-separated)', collectPermissions, [])
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const body: Record<string, unknown> = { name: opts.name, displayName: opts.displayName };
        if (opts.description) body.description = opts.description;
        if (opts.permission.length > 0) body.permissions = opts.permission;

        const res = await post<{ id?: string }>('roles', body);
        const fmt = opts.output as OutputFormat;
        // The warning below is left in place for every format: printWarn goes
        // to stderr, so it cannot land inside the document on stdout.
        printWriteResult(fmt, res.data ?? {}, () => {
          printSuccess(`Role '${opts.name}' created.`);
          if (res.data?.id) printInfo(`ID: ${res.data.id}`);
        });
        if (opts.permission.length === 0) {
          // A role with no grants is legal and useless; say so now rather than
          // leaving someone to discover it after assigning it to a user.
          printWarn("This role grants nothing yet. Add grants with 'gpcn role update'.");
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('update <role>')
    .description('Change a custom role. --permission replaces the whole set rather than adding to it')
    .option('--display-name <text>', 'New human-readable name')
    .option('--description <text>', 'New description')
    .option('--permission <resource:action>', 'Grant (repeatable, or comma-separated)', collectPermissions, [])
    .action(async (roleArg, opts) => {
      try {
        if (!opts.displayName && !opts.description && opts.permission.length === 0) {
          printError('Nothing to update. Pass --display-name, --description or --permission.');
          fail();
        }

        const roleId = await resolveRoleId(roleArg);
        const current = await get<Role>(`roles/${roleId}`);
        if (current.data && isSystemRole(current.data)) {
          printError(`'${roleArg}' is a built-in role and cannot be modified.`);
          fail();
        }

        const body: Record<string, unknown> = {};
        if (opts.displayName) body.displayName = opts.displayName;
        if (opts.description) body.description = opts.description;
        if (opts.permission.length > 0) {
          // The API replaces the permission set wholesale rather than adding to
          // it, so anything omitted here is revoked.
          const existing = current.data?.permissions?.length ?? 0;
          if (existing > 0) {
            printWarn(`Replacing all ${existing} existing grant(s) with the ${opts.permission.length} given.`);
          }
          body.permissions = opts.permission;
        }

        await put(`roles/${roleId}`, body);
        printSuccess('Role updated.');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('delete <role>')
    // The delete is not refused while anyone holds the role. The API
    // removes every live assignment and then the role, with no holder
    // check, so the one case a reader would want a refusal for is the case
    // that silently strips access. The API sends no holder count, so the
    // sentence has to carry the warning.
    .description('Delete a custom role. Every user and API key still holding it loses it')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (roleArg, opts) => {
      try {
        await requireConfirm(`Delete role '${roleArg}'? Anyone holding it loses it.`, opts.yes);
        const roleId = await resolveRoleId(roleArg);
        const current = await get<Role>(`roles/${roleId}`);
        if (current.data && isSystemRole(current.data)) {
          printError(`'${roleArg}' is a built-in role and cannot be deleted.`);
          fail();
        }

        await del(`roles/${roleId}`);
        printSuccess('Role deleted.');
      } catch (err) {
        handleError(err);
      }
    });
}
