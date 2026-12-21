// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del, ListParams, ApiError } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  printWarn,
  type OutputFormat,
  printRecord,
} from '../lib/output.js';
import { requireConfirm } from '../lib/confirm.js';
import {
  resolveUserId,
  resolveResourceGroupId,
  resolveRoleId,
  listRoles,
  Role,
  resourceGroupNames,
} from '../lib/resolveIdentity.js';
import { fail } from '../lib/exit.js';
import { isUuid } from '../lib/resolve.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import { redactIdentity } from '../lib/redact.js';
import { positiveInt, outputOption, collectList } from '../lib/options.js';
import { grantedByText } from '../lib/grant.js';
import type {
  LoginUser,
  LoginUserRole,
  UserDetail,
  UserListItem,
  UserListRole,
  UserResourceGroup,
  UserRoleRead,
} from '../api/contract.js';

/**
 * A role grant as either user read sends it, scoped to a group by id, or to
 * the whole tenant when that is null.
 *
 * The group's name is sent by `GET /users` on every role and not by `GET
 * /users/{id}/roles`. Reading the id alone costs the name on the one listing
 * that already has it, and sends a second request for something the response
 * carries.
 */
type UserRoleAssignment = Partial<UserListRole>;

/**
 * Group names, looked up only for a scope the response did not already name.
 *
 * `GET /users` sends `resourceGroupName` on every role and `GET
 * /users/{id}/roles` does not, so the lookup is for the second shape. Asking
 * whenever a scope exists costs a request the list does not need, and the
 * lookup needs `resource-group:read` and swallows its own failure, so a caller
 * holding `user:read` alone sees a UUID where the response supplied the name.
 */
async function namesForScopes(roles: UserRoleAssignment[]): Promise<Map<string, string>> {
  if (!roles.some((r) => r.resourceGroupId && !r.resourceGroupName)) return new Map();
  return resourceGroupNames();
}

/**
 * What a grant covers, for the Scoped to column.
 *
 * Only `GET /users/{id}/roles` omits `resourceGroupName`, and that is a shape
 * this renders, so read alone the field is always undefined there and every
 * scoped grant renders as 'the whole tenant' — the CLI telling an operator
 * that a role confined to one group reaches everything. The name the response
 * sends is preferred, a lookup is next, and the ID is last, since a raw ID is
 * awkward and a wrong answer is worse.
 */
function scopeOf(role: UserRoleAssignment, names: Map<string, string>): string {
  const id = role.resourceGroupId;
  if (!id) return 'the whole tenant';
  return role.resourceGroupName ?? names.get(id) ?? id;
}

function fullName(u: Partial<UserListItem> | Partial<UserDetail>): string {
  const name = [u.firstName, u.lastName].filter(Boolean).join(' ');
  return name.length > 0 ? name : '—';
}

/**
 * A user's roles, each naming the group it is confined to.
 *
 * `user roles` reads an endpoint that sends the id alone, so without the
 * lookup a scoped grant there renders exactly like one held over the whole
 * tenant and the listing cannot tell them apart. `user list` does not depend
 * on the lookup: its response
 * names the group on every role, and the name it sends is preferred here over
 * anything a second request might find.
 */
function roleNames(u: Partial<UserListItem>, names: Map<string, string>): string {
  const roles = u.roles ?? [];
  if (roles.length === 0) return '—';
  return roles
    .map((r: UserRoleAssignment) => {
      const id = r.resourceGroupId;
      if (!id) return r.name ?? '—';
      return `${r.name ?? '—'} (${r.resourceGroupName ?? names.get(id) ?? id})`;
    })
    .join(', ');
}

export function registerUser(program: Command): void {
  const group = program.command('user').description('Users, invitations and role assignments');

  group
    .command('list')
    .description('List users, filtered by role, resource group, invitation status, or whether they are deleted')
    .option('--search <query>', 'Search name and email')
    .option('--invite-status <status>', 'activated, no_access, pending or expired (repeatable)', collectList, [])
    .option('--role <role>', 'Only users holding this role')
    .option('--no-role', 'Only users holding no role')
    .option('--resource-group <group>', 'Only users in this resource group')
    .option('--deleted <mode>', 'exclude, include or only', 'exclude')
    .option('--sort <field>', 'Sort field')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // --role and --no-role share one option key, so Commander resolves them
        // to a single value: a string when a name was given, false for the
        // negated form, undefined for neither. The API's "cannot specify both"
        // rule is therefore unreachable from here — the last flag wins.
        //
        // There is deliberately no --no-resource-group. The API offers two
        // spellings for it and neither works: the boolean is ignored, and
        // resourceGroupId=0 returns nothing at all where fourteen users
        // qualify. A flag that always answers "none" is worse than no flag.
        if (!['exclude', 'include', 'only'].includes(opts.deleted)) {
          printError(`--deleted takes exclude, include or only, not '${opts.deleted}'.`);
          fail();
        }
        const inviteStatus: string[] = opts.inviteStatus;
        if (opts.deleted === 'only' && inviteStatus.length > 0) {
          printError(
            'Deleted users carry unreliable invite status, so --deleted only cannot be combined with --invite-status.',
          );
          fail();
        }

        const roleId = typeof opts.role === 'string' ? await resolveRoleId(opts.role) : undefined;
        const resourceGroupId =
          typeof opts.resourceGroup === 'string' ? await resolveResourceGroupId(opts.resourceGroup) : undefined;

        // Flat query keys again — this endpoint takes neither the nested
        // `filter[...]` of the resource endpoints nor a single filter object.
        const params: ListParams = {
          search: opts.search,
          sort: opts.sort,
          page: opts.page,
          limit: opts.limit,
          deletedFilter: opts.deleted,
          inviteStatus: inviteStatus.length > 0 ? inviteStatus : undefined,
          // '0' rather than noRole=true: the boolean shorthand is accepted and
          // then ignored, so it returns every user instead of none of them.
          // This spelling reaches the query and answers correctly.
          roleId: opts.role === false ? '0' : roleId,
          resourceGroupId,
        };

        const res = await getPageOrAll<Partial<UserListItem>>('users', params, opts.all === true);
        const users = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        // One lookup for the whole table, only for the table, and only when a
        // grant somewhere in it is actually scoped.
        const names =
          fmt === 'table' ? await namesForScopes(users.flatMap((u) => u.roles ?? [])) : new Map<string, string>();

        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Email', 'Status', 'Roles', 'Last login'],
          users.map((u) => [
            u.id ?? '—',
            fullName(u),
            u.email ?? '—',
            u.deletedAt ? 'deleted' : (u.inviteStatus ?? '—'),
            roleNames(u, names),
            u.lastLoginAt ?? 'never',
          ]),
        );
        printPageFooter(fmt, users.length, res.meta, 'users');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('get <user>')
    .description('Get a user, their roles and their resource groups')
    .addOption(outputOption())
    .action(async (userArg, opts) => {
      try {
        const userId = await resolveUserId(userArg);
        // The detail carries roles and resource groups, and its roles are the
        // richer shape: they name the group, which `users/{id}/roles` does
        // not. The roles endpoint is the fallback for a response without
        // them, and it needs `role:read` where the detail needs only
        // `user:read`, so a caller holding the narrower grant must not lose
        // the whole command to it.
        //
        // `limit` on the groups read because that route paginates at ten by
        // default, so without it a user in eleven groups is shown ten with
        // nothing saying so.
        const [res, rolesRes, groupsRes] = await Promise.all([
          get<UserDetail>(`users/${userId}`),
          get<UserRoleRead[]>(`users/${userId}/roles`).catch((err: unknown) => {
            if (err instanceof ApiError && err.status === 403) return { data: undefined };
            throw err;
          }),
          get<Partial<UserResourceGroup>[]>(`users/${userId}/resource-groups`, { limit: 100 }),
        ]);
        // Each read through its own type, and the record composed from them:
        // the detail's fields, the roles from whichever read carried them, and
        // the groups from their own listing.
        const detail: Partial<UserDetail> = res.data ?? {};
        const detailRoles = detail.roles;
        const heldRoles: UserRoleAssignment[] =
          Array.isArray(detailRoles) && detailRoles.length > 0
            ? detailRoles
            : Array.isArray(rolesRes.data)
              ? rolesRes.data
              : [];
        const resourceGroups: Partial<UserResourceGroup>[] = Array.isArray(groupsRes.data) ? groupsRes.data : [];
        const d = { ...detail, id: detail.id ?? userId, roles: heldRoles, resourceGroups };
        const fmt = opts.output as OutputFormat;

        printRecord(fmt, d, {
          ID: d.id,
          Name: fullName(detail),
          Email: d.email ?? '—',
          Status: d.deletedAt ? 'deleted' : (d.inviteStatus ?? '—'),
          'Invite expires': d.inviteExpiresAt ?? '—',
          'Last login': d.lastLoginAt ?? 'never',
          Created: d.createdAt ?? '—',
        });
        if (fmt === 'table') {
          const roles = heldRoles;
          console.log('\nRoles:');
          if (roles.length === 0) {
            printInfo('None. This user can sign in but do nothing.');
          } else {
            const names = await namesForScopes(roles);
            printOutput(
              'table',
              roles,
              ['Role', 'Display name', 'Scoped to', 'Granted by', 'Granted'],
              roles.map((r) => [
                r.name ?? '—',
                r.displayName ?? '—',
                scopeOf(r, names),
                grantedByText(r),
                r.grantedAt ?? '—',
              ]),
            );
          }

          const groups = resourceGroups;
          if (groups.length > 0) {
            console.log('\nResource groups:');
            printOutput(
              'table',
              groups,
              ['ID', 'Name'],
              groups.map((g) => [g.id ?? '—', g.name ?? '—']),
            );
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('me')
    .description('Show the account this key authenticates as')
    .option('--permissions', 'List every permission you hold')
    .option('--show-tokens', 'Include credential fields in the output')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<LoginUser>('users/me');
        const d: Partial<LoginUser> = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        const roles: Partial<LoginUserRole>[] = d.roles ?? [];
        const permissions = d.permissions ?? [];

        printRecord(fmt, opts.showTokens === true ? d : redactIdentity(d), {
          ID: d.id ?? '—',
          Email: d.email ?? '—',
          Name: `${d.firstName ?? ''} ${d.lastName ?? ''}`.trim() || '—',
          Tenant: d.entityName ?? '—',
          'Parent tenant': d.parentEntityName ?? '—',
          Roles: roles.map((r) => r.name ?? '—').join(', ') || '—',
          Permissions: permissions.length,
        });
        if (fmt === 'table') {
          // The roles and permissions above are the requesting credential's: the
          // user's own, or an API key's role when the key is scoped to one.
          printInfo(
            "These are the roles and permissions of the credential that made this request: your user's, or an API key's role when the key is scoped to one.",
          );

          if (opts.permissions === true) {
            const byResource = new Map<string, string[]>();
            // Each permission is `resource:action`, split at the first colon. A
            // name with no colon is a resource with no action to list.
            for (const p of permissions) {
              const colon = p.indexOf(':');
              const resource = colon === -1 ? p : p.slice(0, colon);
              const action = colon === -1 ? '—' : p.slice(colon + 1);
              byResource.set(resource, [...(byResource.get(resource) ?? []), action]);
            }
            console.log('\nPermissions:');
            printOutput(
              'table',
              permissions,
              ['Resource', 'Actions'],
              [...byResource.entries()]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([resource, actions]) => [resource, [...actions].sort().join(', ')]),
            );
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('invite')
    // An invitation that names no --role does not land inert: the API assigns
    // tenant-viewer when roleNames is empty, which is read access across the
    // tenant, and the description says so.
    .description('Invite a user by email. Without --role they get tenant-viewer, which reads the whole tenant')
    .requiredOption('--email <address>', 'Email address the invitation goes to')
    .requiredOption('--first-name <name>', 'First name')
    .requiredOption('--last-name <name>', 'Last name')
    .option('--role <role>', 'Role to grant on activation (repeatable, or comma-separated)', collectList, [])
    .option('--resource-group <group>', 'Resource group to join (repeatable, or comma-separated)', collectList, [])
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const requested: string[] = opts.role;
        const groups: string[] = opts.resourceGroup;

        // roleNames takes names, not ids, so a display name has to be turned
        // into the identifier rather than a UUID.
        let names: string[] = [];
        if (requested.length > 0) {
          const known = await listRoles();
          names = requested.map((r) => matchRoleName(known, r));
        }

        const resourceGroupIds = await Promise.all(groups.map((g) => resolveResourceGroupId(g)));

        const body: Record<string, unknown> = {
          email: opts.email,
          firstName: opts.firstName,
          lastName: opts.lastName,
          // Stated rather than left to the server's default, since the other
          // value of this field creates an account with a password instead.
          action: 'invite',
        };
        if (names.length > 0) body.roleNames = names;
        if (resourceGroupIds.length > 0) body.resourceGroupIds = resourceGroupIds;

        const res = await post<{ id?: string }>('users', body);
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess(`Invitation sent to ${opts.email}.`);

        // Read the roles back rather than reporting what was asked for: an
        // invitation with no roleNames still lands with a default role, so
        // stating the request would misdescribe the account that now exists.
        const created = res.data?.id;
        let held: string[] = [];
        if (created) {
          if (!quiet) printInfo(`ID: ${created}`);
          const granted = await get<Partial<UserRoleRead>[]>(`users/${created}/roles`);
          held = (Array.isArray(granted.data) ? granted.data : []).map((r) => r.name ?? '—');
          if (held.length > 0) {
            if (!quiet) printInfo(`Roles: ${held.join(', ')}`);
          } else
            printWarn(
              "No role held. Until one is granted this user can sign in and do nothing — 'gpcn user assign-role'.",
            );
        }

        // Without the document the id is reachable only by matching on
        // "ID: <uuid>" in prose. The command is called `invite`, and the guard
        // that requires --output on every create counts it as one.
        if (quiet) printOutput(fmt, { id: created ?? null, email: opts.email, roles: held }, [], []);
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('update <user>')
    .description("Change a user's name, or move them to another tenant")
    .option('--first-name <name>', 'New first name')
    .option('--last-name <name>', 'New last name')
    .option('--move-to <tenant>', 'Move the user to this tenant')
    .action(async (userArg, opts) => {
      try {
        if (!opts.firstName && !opts.lastName && !opts.moveTo) {
          printError('Nothing to update. Pass --first-name, --last-name or --move-to.');
          fail();
        }

        const userId = await resolveUserId(userArg);
        const body: Record<string, unknown> = {};
        if (opts.firstName) body.firstName = opts.firstName;
        if (opts.lastName) body.lastName = opts.lastName;
        if (opts.moveTo) body.entityId = opts.moveTo;

        await put(`users/${userId}`, body);
        printSuccess('User updated.');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('delete <user...>')
    .description('Delete users. Removing one who has not accepted yet voids their invitation')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (userArgs: string[], opts) => {
      try {
        const label = userArgs.length === 1 ? `'${userArgs[0]}'` : `${userArgs.length} users`;
        await requireConfirm(`Delete ${label}?`, opts.yes);
        const ids = await Promise.all(userArgs.map((a) => resolveUserId(a)));
        assertBatchSize(ids, 'user');

        if (ids.length === 1) {
          await del(`users/${ids[0]}`);
          printSuccess('User deleted.');
          return;
        }
        const res = await post<BulkResponse>('users/bulk/delete', { ids });
        reportBulk(res.data, 'deleted', 'user');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('resend-invite <user...>')
    .description('Send the invitation email again')
    .action(async (userArgs: string[]) => {
      try {
        const ids = await Promise.all(userArgs.map((a) => resolveUserId(a)));
        assertBatchSize(ids, 'user');

        if (ids.length === 1) {
          await post(`users/${ids[0]}/resend-invite`);
          printSuccess('Invitation resent.');
          return;
        }
        const res = await post<BulkResponse>('users/bulk/resend-invite', { ids });
        reportBulk(res.data, 'resent', 'invitation');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('roles <user>')
    .description("Show a user's role assignments")
    .addOption(outputOption())
    .action(async (userArg, opts) => {
      try {
        const userId = await resolveUserId(userArg);
        const res = await get<Partial<UserRoleRead>[]>(`users/${userId}/roles`);
        const roles = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;

        if (fmt === 'table' && roles.length === 0) {
          printInfo('This user holds no roles.');
          return;
        }
        // Only for the table: a document keeps the raw ID the API sent.
        const names = fmt === 'table' ? await namesForScopes(roles) : new Map<string, string>();
        printOutput(
          fmt,
          res.data,
          ['Role', 'Display name', 'Scoped to', 'Granted by', 'Granted'],
          roles.map((r) => [
            r.name ?? '—',
            r.displayName ?? '—',
            scopeOf(r, names),
            grantedByText(r),
            r.grantedAt ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('assign-role <user...>')
    .description('Grant a role to one or more users')
    .requiredOption('--role <role>', 'Role ID, name or display name')
    .option('--resource-group <group>', 'Scope the grant to one resource group')
    .action(async (userArgs: string[], opts) => {
      try {
        const known = await listRoles();
        const roleName = matchRoleName(known, opts.role);
        const ids = await Promise.all(userArgs.map((a) => resolveUserId(a)));
        assertBatchSize(ids, 'user');

        if (ids.length > 1) {
          if (opts.resourceGroup) {
            // The bulk endpoint's body has no room for a scope, so a scoped
            // grant would silently become a tenant-wide one.
            printError('A resource-group-scoped grant applies to one user at a time.');
            fail();
          }
          // Note the key: this endpoint takes `userIds`, while bulk delete and
          // bulk resend-invite on the same resource take `ids`.
          const res = await post<BulkResponse>('users/bulk/assign-roles', { userIds: ids, roleName });
          reportBulk(res.data, 'granted the role', 'user');
          return;
        }

        const body: Record<string, unknown> = { roleName };
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);
        await post(`users/${ids[0]}/roles`, body);
        printSuccess(`Granted '${roleName}' to ${userArgs[0]}.`);
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('revoke-role <user>')
    .description('Take a role away from a user')
    .requiredOption('--role <role>', 'Role ID, name or display name')
    .option('--resource-group <group>', 'Revoke only the grant scoped to this group')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (userArg, opts) => {
      try {
        const known = await listRoles();
        const roleName = matchRoleName(known, opts.role);
        await requireConfirm(`Revoke '${roleName}' from '${userArg}'?`, opts.yes);

        const userId = await resolveUserId(userArg);
        const params: ListParams = {};
        if (opts.resourceGroup) params.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);

        await del(`users/${userId}/roles/${roleName}`, params);
        printSuccess(`Revoked '${roleName}' from ${userArg}.`);
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('resource-groups <user>')
    .description('Show the resource groups a user belongs to')
    .addOption(outputOption())
    .action(async (userArg, opts) => {
      try {
        const userId = await resolveUserId(userArg);
        const res = await get<Partial<UserResourceGroup>[]>(`users/${userId}/resource-groups`);
        const groups = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;

        if (fmt === 'table' && groups.length === 0) {
          printInfo('This user is in no resource groups.');
          return;
        }
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name'],
          groups.map((g) => [g.id ?? '—', g.name ?? '—']),
        );
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('assign-resource-group <user...>')
    .description('Put users into resource groups')
    // No default, so commander still refuses a missing --resource-group itself.
    .requiredOption('--resource-group <group>', 'Resource group (repeatable, or comma-separated)', collectList)
    .action(async (userArgs: string[], opts) => {
      try {
        const groups: string[] = opts.resourceGroup;
        // `--resource-group ,` passes commander's check and names no group.
        if (groups.length === 0) {
          printError('--resource-group names no group: give at least one resource group ID or name.');
          fail();
        }
        const [userIds, resourceGroupIds] = await Promise.all([
          Promise.all(userArgs.map((a) => resolveUserId(a))),
          Promise.all(groups.map((g) => resolveResourceGroupId(g))),
        ]);
        assertBatchSize(userIds, 'user');
        assertBatchSize(resourceGroupIds, 'resource group');

        const res = await post<BulkResponse>('users/bulk/assign-resource-groups', { userIds, resourceGroupIds });
        reportBulk(res.data, 'assigned', 'membership');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('password-reset <email>')
    .description('Send a password reset email')
    .action(async (email) => {
      try {
        await post('users/password-reset-request', { email });
        // The endpoint answers the same way for an unknown address, so this
        // deliberately does not claim the account exists.
        printSuccess(`If ${email} has an account, a reset email is on its way.`);
        printInfo('Completing the reset needs the emailed link — that flow lives in the Cloud Console.');
      } catch (err) {
        handleError(err);
      }
    });
}

/**
 * Turns whatever the caller typed into the role's `name`.
 *
 * Role assignment is keyed by name, not id, so `resolveRoleId` is the wrong
 * lookup here — matching a display name and then sending a UUID would be
 * rejected as an unknown role.
 */
function matchRoleName(known: Role[], input: string): string {
  // The endpoint takes a name, but a role id is what `role list` shows and
  // what every other --role-ish flag accepts. Refusing one here sent people
  // back a "not found" for an id that plainly exists.
  if (isUuid(input)) {
    const byId = known.find((r) => r.id === input);
    if (byId?.name) return byId.name;
  }
  const needle = input.toLowerCase();
  const exact = known.filter((r) => r.name?.toLowerCase() === needle || r.displayName?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].name) return exact[0].name;

  // || across both fields, not ??: a name that exists but misses is false,
  // which is not nullish, so a ?? chain never consults the display name.
  const partial = known.filter(
    (r) =>
      (r.name?.toLowerCase().includes(needle) ?? false) || (r.displayName?.toLowerCase().includes(needle) ?? false),
  );
  if (partial.length === 1 && partial[0].name) return partial[0].name;

  printError(`Role not found: "${input}"`);
  console.error('Available:');
  for (const r of known) console.error(`  ${r.name ?? '—'}  ${r.displayName ?? '—'}`);
  fail();
}
