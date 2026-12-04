// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// What the VM commands share across their files: the network an interface is
// on, a subnet named by ID or by name within a VPC, and the data center a
// machine is in.

import { printError } from './output.js';
import { fail } from './exit.js';
import { isUuid } from './resolve.js';
import { resolveVpcId, resolveSubnetId } from './vpc.js';
import type { VmDetail, VmNic } from '../api/contract.js';

/** What an interface is attached to, in the terms of its own kind of network. */
export function nicNetwork(nic: Partial<VmNic>): { kind: string; network: string } {
  // Widened on purpose: the switch narrows `nic.world` to nothing in its
  // default arm, which is exactly the arm a world added later lands in.
  const world: string | undefined = nic.world;
  switch (nic.world) {
    // Each arm falls back to the id that sits on the interface row itself —
    // the subnet, the L2 segment. A name is a convenience
    // the API does not always fill in, a network still building has none, and
    // an em dash tells the reader nothing and gives a script nothing to act
    // on, while those ids are always there and are what every other command
    // accepts.
    //
    // The VPC is the exception and has no id fallback: its name and its id
    // both come by the same route from the subnet, so they are null together
    // and an `?? nic.vpcId` could never fire.
    case 'vpc':
      return {
        kind: 'VPC',
        network: `${nic.vpcName ?? '—'} / ${nic.subnetName ?? nic.vpcSubnetId ?? '—'}`,
      };
    case 'l2':
      return { kind: 'L2', network: nic.l2SegmentName ?? nic.l2SegmentId ?? '—' };
    default:
      // A world this build does not know is shown as the API names it, never
      // mapped onto one of the known kinds.
      return { kind: world ?? '—', network: '—' };
  }
}

/**
 * A subnet by ID alone, or by name within a VPC.
 *
 * Subnet IDs are unique across the tenant, but names only within one
 * VPC — and there is no endpoint to look a subnet up without its VPC.
 */
export async function resolveSubnetArg(subnet: string, vpc: string | undefined): Promise<string> {
  if (isUuid(subnet)) return subnet;
  if (!vpc) {
    printError('--subnet by name needs --vpc; or pass the subnet ID.');
    fail();
  }
  return resolveSubnetId(await resolveVpcId(vpc), subnet);
}

/** The data center the machine is in, as its detail carries it. */
export function datacenterIdOf(vm: Partial<VmDetail> | undefined): string | undefined {
  return vm?.datacenter?.id;
}
