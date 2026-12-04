// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The network-interface commands of `gpcn vm`: attach-network,
// detach-network, nic and set-primary-nic.

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { printSuccess, printError, type OutputFormat, printRecord } from '../lib/output.js';
import { maybeWaitAll, collectJobIds } from '../lib/jobs.js';
import { requireConfirm } from '../lib/confirm.js';
import { resolveNicId, resolveVmId } from '../lib/resolveCompute.js';
import { fail } from '../lib/exit.js';
import { yesNo } from '../lib/flags.js';
import { resolveL2SegmentId } from '../lib/vpc.js';
import { parseTimeoutSeconds, outputOption } from '../lib/options.js';
import { nicNetwork, resolveSubnetArg } from '../lib/vm.js';
import type { VmAccepted, VmNic } from '../api/contract.js';

export function registerVmNetwork(vm: Command): void {
  vm.command('attach-network <vm>')
    .description('Add a network interface on a VPC subnet or an L2 segment')
    .option('--subnet <subnet>', 'VPC subnet ID, or its name together with --vpc')
    .option('--vpc <vpc>', 'VPC ID or name, to find --subnet by name')
    .option('--l2-segment <segment>', 'L2 segment ID or name')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        // Exactly one, as the API requires. A VM's routed interfaces are all in
        // one VPC; L2 segments sit alongside them. The API explains a refusal
        // of those rules.
        const chosen = [opts.subnet, opts.l2Segment].filter((v) => v !== undefined);
        if (chosen.length !== 1) {
          printError('Pass exactly one of --subnet or --l2-segment.');
          fail();
        }

        const vmId = await resolveVmId(vmArg);
        const body: Record<string, string> = {};
        // Every one of these takes a UUID; passing a name straight through is a
        // guaranteed refusal for anyone who does not already know the id.
        if (opts.subnet) body.subnetId = await resolveSubnetArg(opts.subnet, opts.vpc);
        if (opts.l2Segment) body.l2SegmentId = await resolveL2SegmentId(opts.l2Segment);

        const res = await post<Partial<VmAccepted>>(`resource/virtual-machines/${vmId}/network-interfaces`, body);
        printSuccess(`Network attachment started.`);
        await maybeWaitAll(collectJobIds(res.data), opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('detach-network <vm>')
    .description('Remove a network interface from a VM')
    .requiredOption('--nic <nic>', 'Interface ID, or its position in the list starting at 1')
    .option(
      '--release-public-ips',
      "Release the interface's VPC public IP instead of returning it to the VPC's holdings",
    )
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        await requireConfirm(`Detach NIC '${opts.nic}' from VM '${vmArg}'?`, opts.yes);
        const vmId = await resolveVmId(vmArg);
        const nicId = await resolveNicId(vmId, opts.nic);
        const res = await del<Partial<VmAccepted>>(
          `resource/virtual-machines/${vmId}/network-interfaces/${nicId}`,
          undefined,
          opts.releasePublicIps ? { releasePublicIps: true } : undefined,
        );
        printSuccess(`Network detachment started.`);
        await maybeWaitAll(collectJobIds(res.data), opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('nic <vm>')
    .description('Show one network interface')
    .requiredOption('--nic <nic>', 'Interface ID, or its position in the list starting at 1')
    .addOption(outputOption())
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        const nicId = await resolveNicId(vmId, opts.nic);
        const res = await get<VmNic>(`resource/virtual-machines/${vmId}/network-interfaces/${nicId}`);
        const d: Partial<VmNic> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        const { kind, network } = nicNetwork(d);
        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Interface: d.networkInterface ?? '—',
          Primary: yesNo(d.isPrimary),
          Kind: kind,
          Network: network,
          CIDR: d.cidrBlock ?? '—',
          'Private IP': d.privateIp ?? '—',
          'Public IP': d.publicIp ?? '—',
          'Public IP ID': d.publicIpId ?? '—',
          'Operation state': d.operationState ?? '—',
          'Operation error': d.operationError ?? '—',
          'Public IP state': d.publicIpOperationState ?? '—',
          MAC: d.macAddress ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('set-primary-nic <vm>')
    .description('Make one network interface the primary')
    .requiredOption('--nic <nic>', 'Interface ID, or its position in the list starting at 1')
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        const nicId = await resolveNicId(vmId, opts.nic);
        // The body carries only setPrimary; the interface is identified by the
        // path, and there is no way to unset a primary — one is always primary.
        await put(`resource/virtual-machines/${vmId}/network-interfaces/${nicId}`, { setPrimary: true });
        printSuccess('Primary network interface updated.');
      } catch (err) {
        handleError(err);
      }
    });
}
