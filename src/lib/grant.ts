// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import type { ResourceGroupMemberRole } from '../api/contract.js';

/**
 * Who made a role grant, in the Cloud Console's words so the two surfaces
 * agree.
 *
 * Every role read carries the same five fields: where the grant came from, the
 * person who made it when the tenant still has them, when, and two flags for
 * the grantors that are never named.
 */
export type RoleGrant = Pick<
  ResourceGroupMemberRole,
  'grantSource' | 'grantedBy' | 'grantedAt' | 'grantedBySystem' | 'grantedByProvider'
>;

/**
 * The grantor of one role, as one word or name.
 *
 * `Automatically` wins over a named grantor because a grant the platform wrote
 * on its own is not a choice anyone made: a creator twin names the group's
 * creator, and a revived twin may name the original grantor, and neither
 * person chose the grant. Showing the name would credit them with it.
 *
 * A row that carries no grant source is read as the Cloud Console reads it,
 * `Automatically`: the two surfaces agree on every row, and a manual grant
 * whose grantor is not recorded or has left reads `Unknown` on both.
 */
export function grantedByText(grant: Partial<RoleGrant>): string {
  if (grant.grantSource !== 'manual') return 'Automatically';
  if (grant.grantedBySystem === true) return 'System';
  if (grant.grantedByProvider === true) return 'Your provider';
  if (grant.grantedBy?.name) return grant.grantedBy.name;
  return 'Unknown';
}
