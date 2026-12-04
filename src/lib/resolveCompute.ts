// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Named resolvers for the compute resources: machines, GPU machines, volumes,
// SSH keys and a machine's network interfaces. Each turns a name or an ID into
// the UUID the API takes, so a command never spells out the collection path
// and the noun it refuses with.

import { get } from '../api/client.js';
import { handleError } from './errors.js';
import { printError } from './output.js';
import { fail } from './exit.js';
import { isUuid, resolveId } from './resolve.js';
import type { VmNic } from '../api/contract.js';

export async function resolveVmId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/virtual-machines', 'VM');
}

export async function resolveGpuId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/gpu', 'GPU VM');
}

export async function resolveVolumeId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/volumes', 'Volume');
}

export async function resolveSshKeyId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/ssh-keys', 'SSH key');
}

/**
 * Resolves a network interface by id, or by its position in the VM's list.
 *
 * The --nic options offer an index, and this is what resolves one: sent
 * straight into the URL path, a position reaches the API as an invalid UUID
 * and only a full id works.
 *
 * The index is 1-based, because someone reading "1" off a table means the
 * first row. It is a position in the listing, not a number the API prints:
 * `vm nic` shows the API's own interface slot, which is a different thing and
 * need not match the position. Position is the contract, which is why the
 * ordering has a test of its own.
 */
export async function resolveNicId(vmId: string, nicOrIndex: string): Promise<string> {
  const index = Number(nicOrIndex);
  const byIndex = !isUuid(nicOrIndex);
  if (byIndex && (!Number.isInteger(index) || index < 1)) {
    printError(`Invalid --nic "${nicOrIndex}". Use the interface ID, or its position in the list starting at 1.`);
    fail();
  }

  // The listing is read for an id as well as for a position, so `--vm` and
  // `--nic` cannot name different machines: the attach body carries the
  // interface alone, and the API refuses only another tenant or another VPC —
  // an interface on a neighboring machine in the same VPC is accepted, and
  // the address lands on the wrong one.
  let res;
  try {
    res = await get<Partial<VmNic>[]>(`resource/virtual-machines/${vmId}/network-interfaces`);
  } catch (err) {
    handleError(err);
  }
  const nics = Array.isArray(res.data) ? res.data : [];

  if (!byIndex) {
    // Case-insensitively, and the listing’s own spelling is what goes on the
    // wire. isUuid accepts either case, so an id typed in upper case reaches
    // this check, and compared exactly it is refused as belonging to another
    // machine.
    const wanted = nicOrIndex.toLowerCase();
    const owned = nics.find((n) => n.id?.toLowerCase() === wanted);
    if (owned?.id) return owned.id;
    printError(`Interface ${nicOrIndex} is not on this machine. It has ${nics.length}:`);
    nics.forEach((n, i) => console.error(`  ${i + 1}  ${n.id ?? '—'}`));
    fail();
  }
  // .at() rather than [i]: it is genuinely typed as possibly-undefined, and
  // the index is already known to be 1 or more, so it cannot wrap.
  const chosen = nics.at(index - 1);
  if (chosen?.id) return chosen.id;

  printError(`This VM has no interface ${index}. It has ${nics.length}.`);
  fail();
}
