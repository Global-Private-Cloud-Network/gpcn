// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The gateway commands of `gpcn vpc vpn`: get, create, retry and delete of the
// VPC's VPN gateway, the public address its tunnels terminate on.

import { Command } from 'commander';
import { get, post, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import {
  printSuccess,
  printError,
  printWarn,
  printInfo,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { heldByText } from '../lib/held.js';
import { requireConfirm } from '../lib/confirm.js';
import { parseTimeoutSeconds, outputOption } from '../lib/options.js';
import { resolveVpcId, VPC_WAIT_TIMEOUT } from '../lib/vpc.js';
import { VpnGateway } from '../lib/vpn.js';
import type { VpnGatewayAccepted } from '../api/contract.js';

export function registerVpcVpnGateway(vpn: Command): void {
  const gateway = vpn
    .command('gateway')
    .description(
      "The VPC's VPN gateway: the public address its tunnels terminate on. " +
        'A VPC needs one before its first tunnel, and holds at most one',
    );

  gateway
    .command('get <vpc>')
    .description("Show the VPC's VPN gateway, its state, and the address a peer dials")
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const res = await get<VpnGateway>(`resource/vpcs/${vpcId}/vpn-gateway`);
        const gw = res.data ?? {};

        const fmt = opts.output as OutputFormat;
        printRecord(fmt, gw, {
          ID: gw.id ?? '—',
          VPC: gw.vpcId ?? '—',
          Kind: gw.kind ?? '—',
          State: gw.state ?? '—',
          // Named as an instruction rather than "Address": this is the one
          // field the far side cannot be configured without, and `vpn get`
          // labels the same value the same way on its sheet.
          'Address (peers dial this)': gw.address ?? '— not assigned yet',
          'Reserved block': gw.reservedBlock ?? '—',
          'Held by': heldByText(gw.heldBy),
          Created: gw.createdAt ?? '—',
          Updated: gw.updatedAt ?? '—',
        });
        if (fmt === 'table') {
          if (gw.failureReason) {
            console.log('');
            printError(gw.failureReason);
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  gateway
    .command('create <vpc>')
    .description(
      "Create the VPC's VPN gateway, which every tunnel of the VPC then terminates on. " +
        'It takes a public address, so create it when the first tunnel is about to be built',
    )
    .option('--wait', 'Wait for the gateway to be ready and print the address peers dial')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        // No body. The gateway has nothing to configure: its kind comes from
        // the data center and its address is assigned, so passing anything
        // here would be a choice the platform does not offer.
        const res = await post<Partial<VpnGatewayAccepted>>(`resource/vpcs/${vpcId}/vpn-gateway`, {});

        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';

        if (!quiet) printSuccess('VPN gateway creation started.');
        // Reaching past this on a failed job is impossible: maybeWaitAll calls
        // fail() when the job does not succeed, which unwinds.
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout, quiet);

        // The address is null in the create's own answer and is what the far
        // side has to be configured with, so a wait that does not end by
        // reporting it has not finished the job the operator asked for. That
        // holds for a script too, which is why the document printed after a
        // wait is the gateway itself and not the 202.
        if (opts.wait === true) {
          const after = await get<VpnGateway>(`resource/vpcs/${vpcId}/vpn-gateway`);
          const address = after.data?.address;
          printWriteResult(fmt, { ...after.data }, () => {
            if (address) printInfo(`Peers dial ${address}.`);
            else printWarn('The gateway reported no address yet. Read it again with `vpc vpn gateway get`.');
          });
          return;
        }

        printWriteResult(fmt, res.data ?? {}, () =>
          printInfo('The address peers dial appears once it is ready: `gpcn vpc vpn gateway get <vpc>`.'),
        );
      } catch (err) {
        handleError(err);
      }
    });

  gateway
    .command('retry <vpc>')
    .description("Re-run this VPN gateway's failed create, as the same job")
    .option('--wait', 'Wait for the gateway to be ready')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. A VPC holds at most one gateway, so the VPC names it. A
        // gateway a job holds, or one whose create did not fail, is refused by
        // the API with its own reason.
        const res = await post<Partial<VpnGatewayAccepted>>(`resource/vpcs/${vpcId}/vpn-gateway/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  gateway
    .command('delete <vpc>')
    .description(
      "Remove the VPC's VPN gateway and release its public address. " + 'Refused while the VPC still holds a tunnel',
    )
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the removal to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        await requireConfirm(
          "Remove this VPC's VPN gateway? Its public address is released, so a tunnel built later " +
            'is dialed at a different address and every peer has to be reconfigured.',
          opts.yes === true,
        );
        const res = await del<Partial<VpnGatewayAccepted>>(`resource/vpcs/${vpcId}/vpn-gateway`);

        printSuccess('VPN gateway removal started.');
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });
}
