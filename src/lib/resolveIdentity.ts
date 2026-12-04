// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Resolvers for who and where a grant applies: resource groups, users and
// roles. Each turns a name or an email into the ID the API takes.

import { get } from '../api/client.js';
import { handleError } from './errors.js';
import { getPageOrAll } from './paginate.js';
import { ambiguous, includesFold, isUuid, notFound } from './resolve.js';
import type {
  ResourceGroupDetail,
  ResourceGroupListItem,
  ResourceGroupMember as WireResourceGroupMember,
  RoleDetail,
  RolePermission,
  UserListItem,
} from '../api/contract.js';

/** A member of a group, read as the detail may leave it. */
export type ResourceGroupMember = Partial<WireResourceGroupMember>;

/**
 * A resource group as the list or the detail sends it. The detail adds the
 * members, a page of them at the limit that was asked for, and `totalPages`:
 * above one, the members in hand are not all of them and the count has to say
 * so. The tenant default (`isDefault`) holds every live user and cannot be
 * deleted.
 */
export type ResourceGroup = Partial<ResourceGroupListItem & ResourceGroupDetail>;

/**
 * Every resource group by ID, for turning a scope ID into a name.
 *
 * A role assignment carries `resourceGroupId` and no name, so anything showing
 * what a grant covers has to look it up. Read once per command rather than per
 * row, and an empty map on failure, because a caller that cannot list groups
 * should print the ID rather than the command failing over a label.
 */
export async function resourceGroupNames(): Promise<Map<string, string>> {
  try {
    // Every page, not the first hundred. The API clamps `limit` at 100, so a
    // tenant with more groups than that would see the rest as UUIDs — safe,
    // never wrong about what a grant covers, but missing the name for no
    // reason a reader could see.
    const res = await getPageOrAll<ResourceGroup>('resource-groups', {}, true);
    const rows = Array.isArray(res.data) ? res.data : [];
    return new Map(rows.flatMap((g) => (g.id && g.name ? [[g.id, g.name] as [string, string]] : [])));
  } catch {
    return new Map();
  }
}

export async function resolveResourceGroupId(nameOrId: string): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  let res;
  try {
    res = await get<ResourceGroup[]>('resource-groups', { limit: 100 });
  } catch (err) {
    handleError(err);
  }

  const items = Array.isArray(res.data) ? res.data : [];
  const needle = nameOrId.toLowerCase();

  const exact = items.filter((g) => g.name?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = items.filter((g) => includesFold(g.name, needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'resource group',
      nameOrId,
      partial.map((g) => `${g.id ?? '—'}  ${g.name ?? '—'}`),
    );
  }

  notFound(
    'Resource group',
    nameOrId,
    items.map((g) => `${g.id ?? '—'}  ${g.name ?? '—'}`),
  );
}

/** Users are identified by email in practice; names are not unique enough to match on. */
export async function resolveUserId(emailOrId: string): Promise<string> {
  if (isUuid(emailOrId)) return emailOrId;

  let res;
  try {
    res = await get<Partial<UserListItem>[]>('users', { search: emailOrId, limit: 50 });
  } catch (err) {
    handleError(err);
  }

  const items = Array.isArray(res.data) ? res.data : [];
  const needle = emailOrId.toLowerCase();

  const exact = items.filter((u) => u.email?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = items.filter((u) => includesFold(u.email, needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'user',
      emailOrId,
      partial.map((u) => `${u.id ?? '—'}  ${u.email ?? '—'}`),
    );
  }

  notFound(
    'User',
    emailOrId,
    items.map((u) => `${u.id ?? '—'}  ${u.email ?? '—'}`),
  );
}

// ── Roles ──────────────────────────────────────────────────────────────────

/** A role as the list or the single-role read sends it; only the latter carries permissions. */
export type Role = Partial<RoleDetail>;
export type { RolePermission };

/**
 * Whether a role is built in, and therefore immutable.
 *
 * The platform sends `isSystem` as a boolean, so a plain read is the right one;
 * `isTrue` exists for `isPrimary`, which is `0 | 1`.
 */
export function isSystemRole(role: Role): boolean {
  return role.isSystem === true;
}

export async function listRoles(assignable = false): Promise<Role[]> {
  let res;
  try {
    res = await get<Role[]>('roles', assignable ? { assignable: true } : undefined);
  } catch (err) {
    handleError(err);
  }
  return Array.isArray(res.data) ? res.data : [];
}

/**
 * Resolves a role id, name or display name to its id.
 *
 * Resolved client-side rather than through `resolveId`: the roles endpoint
 * takes no `search` parameter, and an unrecognized query key is dropped
 * silently, so a search would quietly return the unfiltered list.
 */
export async function resolveRoleId(nameOrId: string): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  const roles = await listRoles();
  const needle = nameOrId.toLowerCase();

  const exact = roles.filter((r) => r.name?.toLowerCase() === needle || r.displayName?.toLowerCase() === needle);
  if (exact.length === 1 && exact[0].id) return exact[0].id;

  const partial = roles.filter((r) => includesFold(r.name, needle) || includesFold(r.displayName, needle));
  if (partial.length === 1 && partial[0].id) return partial[0].id;
  if (partial.length > 1) {
    ambiguous(
      'role',
      nameOrId,
      partial.map((r) => `${r.name ?? '—'}  ${r.displayName ?? '—'}`),
    );
  }

  notFound(
    'Role',
    nameOrId,
    roles.map((r) => `${r.name ?? '—'}  ${r.displayName ?? '—'}`),
  );
}
