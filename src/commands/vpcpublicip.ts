// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getAll, getPageOrAll } from '../lib/paginate.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  type OutputFormat,
  printWriteResult,
} from '../lib/output.js';
import { maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { requireConfirm } from '../lib/confirm.js';
import { resolveNicId, resolveVmId } from '../lib/resolveCompute.js';
import { fail } from '../lib/exit.js';
import { VpcPublicIp, resolveVpcId, resolvePublicIpId, VPC_WAIT_TIMEOUT } from '../lib/vpc.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import type { PublicIpAccepted, VmNic } from '../api/contract.js';

/**
 * Picks the interface to attach an address to when the caller named a machine.
 *
 * Only an interface in this VPC can take one of its addresses, and a machine
 * can have several. When the choice is not obvious, the caller is shown the
 * candidates rather than having one picked for them.
 */
async function nicForVm(vpcId: string, vmArg: string): Promise<string> {
  const vmId = await resolveVmId(vmArg);
  const res = await get<Partial<VmNic>[]>(`resource/virtual-machines/${vmId}/network-interfaces`);
  const nics = Array.isArray(res.data) ? res.data : [];
  const candidates = nics.filter((n) => n.world === 'vpc' && n.vpcId === vpcId);
  if (candidates.length === 1 && candidates[0].id) return candidates[0].id;
  if (candidates.length === 0) {
    printError(`VM ${vmArg} has no interface in this VPC.`);
    fail();
  }
  printError(`VM ${vmArg} has ${candidates.length} interfaces in this VPC. Pass --nic to choose:`);
  // The position is the one --nic takes, which counts the machine’s whole
  // interface list. Numbering this filtered listing from one instead would
  // hand the reader a number that selects a different interface on any
  // machine that also has an L2 one.
  for (const n of candidates) {
    const position = nics.indexOf(n) + 1;
    console.error(`  ${position}  ${n.id ?? '—'}  ${n.subnetName ?? '—'}  ${n.privateIp ?? '—'}`);
  }
  fail();
}

export function registerVpcPublicIps(vpc: Command): void {
  const ip = vpc.command('public-ip').description('Public addresses held by a VPC and attached to its machines');

  ip.command('list <vpc>')
    .description('List the public addresses of a VPC')
    .option('--state <state>', 'Only addresses in this state: acquiring, ready, failed or removing')
    .option('--held', 'Only addresses not attached to a machine')
    .option('--attached', 'Only addresses attached to a machine')
    .option('--search <query>', 'Search by address or machine name')
    .option('--sort <field>', 'Sort field: ipAddress, state or createdAt')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        if (opts.held && opts.attached) {
          printError('Pass either --held or --attached, not both.');
          fail();
        }
        const vpcId = await resolveVpcId(vpcArg);
        const res = await getPageOrAll<VpcPublicIp>(
          `resource/vpcs/${vpcId}/public-ips`,
          {
            state: opts.state,
            // Parsed server-side from the strings "true" and "false".
            held: opts.held ? 'true' : opts.attached ? 'false' : undefined,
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
          ['ID', 'Address', 'State', 'Operation', 'Attached To', 'Interface'],
          items.map((p) => [
            p.id ?? '—',
            p.ipAddress ?? '(pending)',
            p.failureReason ? `${p.state ?? '—'} (${p.failureReason})` : (p.state ?? '—'),
            // An attach, detach or release in flight. The binding beside it
            // changes only once that job has done so.
            p.operationState ?? '—',
            p.held ? '(held)' : (p.virtualMachineName ?? p.virtualMachineId ?? '—'),
            p.interfaceId ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  ip.command('acquire <vpc>')
    .description('Acquire a public address into the VPC')
    .option('--wait', 'Wait for the address to be assigned and print it')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        // No body: an address is acquired in the VPC's own datacenter.
        const res = await post<Partial<PublicIpAccepted>>(`resource/vpcs/${vpcId}/public-ips`, {});
        const publicIpId = res.data?.resource?.id;
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) {
          printSuccess('Public IP acquisition started.');
          printInfo(`ID: ${publicIpId ?? '—'}`);
        }
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout, quiet);

        // The address itself is only known once the job has assigned one.
        let address: string | null = null;
        if (opts.wait && publicIpId) {
          const all = await getAll<VpcPublicIp>(`resource/vpcs/${vpcId}/public-ips`, {});
          address = (all.data ?? []).find((p) => p.id === publicIpId)?.ipAddress ?? null;
        }
        printWriteResult(fmt, { ...res.data, ipAddress: address }, () => {
          if (address) printInfo(`Address: ${address}`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  ip.command('retry <vpc> <address>')
    .description("Re-run this public IP's failed create, as the same job")
    .option('--wait', 'Wait for the address to be assigned')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, addressArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        // A failed acquire may never have been given an address, so its ID,
        // which `public-ip list` shows, is what finds it.
        const ipId = await resolvePublicIpId(vpcId, addressArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. An address a job holds, or one whose acquire did not fail,
        // is refused by the API with its own reason.
        const res = await post<Partial<PublicIpAccepted>>(`resource/vpcs/${vpcId}/public-ips/${ipId}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  ip.command('attach <vpc> <address>')
    .description("Attach a held address to a machine's interface")
    .option('--vm <vm>', 'Machine ID or name; its interface in this VPC is used')
    .option('--nic <nic>', 'Interface ID or position, with --vm, when the machine has more than one in this VPC')
    .option('--wait', 'Wait for the address to be attached')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, addressArg, opts) => {
      try {
        if (!opts.vm && !opts.nic) {
          printError('Pass --vm or --nic to say where the address goes.');
          fail();
        }
        const vpcId = await resolveVpcId(vpcArg);
        const ipId = await resolvePublicIpId(vpcId, addressArg);
        // `--nic` is resolved rather than passed through untouched, where a
        // position would be sent as though it were an id and refused by the
        // API, and an id belonging to another machine accepted without
        // question. Resolving it needs the machine, which is why --vm is
        // required alongside it.
        let nicId: string;
        if (opts.nic) {
          if (!opts.vm) {
            printError('--nic needs --vm: an interface is resolved within one machine.');
            fail();
          }
          const vmId = await resolveVmId(String(opts.vm));
          nicId = await resolveNicId(vmId, String(opts.nic));
        } else {
          nicId = await nicForVm(vpcId, opts.vm);
        }
        const res = await post<Partial<PublicIpAccepted>>(`resource/vpcs/${vpcId}/public-ips/${ipId}/attach`, {
          nicId,
        });
        printSuccess(`Attaching ${addressArg}.`);
        printInfo("Inbound traffic still needs a security group rule; see 'gpcn vpc nsg rule add'.");
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  ip.command('detach <vpc> <address>')
    .description('Detach an address from its machine. It stays held by the VPC')
    .option('--wait', 'Wait for the address to be detached')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, addressArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const ipId = await resolvePublicIpId(vpcId, addressArg);
        // No body at all: this endpoint refuses any key.
        const res = await post<Partial<PublicIpAccepted>>(`resource/vpcs/${vpcId}/public-ips/${ipId}/detach`);
        printSuccess(`Detaching ${addressArg}. It stays held by the VPC.`);
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  ip.command('release <vpc> <address...>')
    .description('Release addresses, giving them up. An attached address is detached first')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the releases to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, addressArgs: string[], opts) => {
      try {
        const label = addressArgs.length === 1 ? addressArgs[0] : `${addressArgs.length} addresses`;
        await requireConfirm(`Release ${label}? The address cannot be recovered.`, opts.yes);
        const vpcId = await resolveVpcId(vpcArg);
        const ids = await Promise.all(addressArgs.map((a) => resolvePublicIpId(vpcId, a)));
        const jobIds: (string | undefined)[] = [];
        for (const ipId of ids) {
          const res = await del<Partial<PublicIpAccepted>>(`resource/vpcs/${vpcId}/public-ips/${ipId}`);
          jobIds.push(res.data?.job?.id);
        }
        printSuccess(`Release started for ${label}.`);
        await maybeWaitAll(jobIds, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });
}
