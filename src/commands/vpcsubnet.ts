// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The subnet commands of `gpcn vpc`: list, create, retry, update, delete,
// interfaces and set-nsg.

import { Command } from 'commander';
import { post, put, del } from '../api/client.js';
import { handleError, refuse } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  type OutputFormat,
  printWriteResult,
} from '../lib/output.js';
import { followJob, maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { fail, CliExit } from '../lib/exit.js';
import { yesNo } from '../lib/flags.js';
import { Subnet, resolveVpcId, resolveSubnetId, resolveNsgId, VPC_WAIT_TIMEOUT } from '../lib/vpc.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import type { SubnetAccepted, VpcSubnetInterface } from '../api/contract.js';

export function registerVpcSubnets(vpc: Command): void {
  const subnet = vpc.command('subnet').description('Subnets: address blocks within a VPC, each in one data center');

  subnet
    .command('list <vpc>')
    .description('List the subnets of a VPC')
    .option('--state <state>', 'Only subnets in this state: creating, ready, failed or removing')
    .option('--search <query>', 'Search by name')
    .option('--sort <field>', 'Sort field: name, state or createdAt, e.g. name:asc')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const res = await getPageOrAll<Subnet>(
          `resource/vpcs/${vpcId}/subnets`,
          {
            // Flat keys, not filter[...]: these listings validate their query
            // strictly and name the filters at the top level.
            state: opts.state,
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
          ['ID', 'Name', 'CIDR', 'State', 'Security Group', 'NICs'],
          items.map((s) => [
            s.id ?? '—',
            s.name ?? '—',
            s.cidr ?? '—',
            s.failureReason ? `${s.state ?? '—'} (${s.failureReason})` : (s.state ?? '—'),
            s.nsgName ?? s.nsgId ?? '—',
            s.attachedNicCount ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'subnets');
      } catch (err) {
        handleError(err);
      }
    });

  subnet
    .command('create <vpc>')
    .description("Create a subnet in the VPC's data center")
    .requiredOption('--name <name>', 'Subnet name')
    .option('--cidr <cidr>', 'Exact block inside the VPC range, /22 to /28')
    .option('--prefix <n>', 'Size of an automatically chosen block, 22 to 28 (default 24)', positiveInt('prefix'))
    .option('--nsg <group>', 'Security group ID or name. Without it the subnet is bound to the default group')
    .option('--description <text>', 'Description')
    .option('--wait', 'Wait for the subnet to be ready and print its ID')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        if (opts.cidr && opts.prefix) {
          printError('Pass either --cidr or --prefix, not both.');
          fail();
        }
        const vpcId = await resolveVpcId(vpcArg);
        const body: Record<string, unknown> = { name: opts.name };
        if (opts.description) body.description = opts.description;
        if (opts.cidr) body.cidr = opts.cidr;
        // Parsed to a JSON number at option time: the API refuses the string "24".
        if (opts.prefix !== undefined) body.prefix = opts.prefix;
        if (opts.nsg) body.nsgId = await resolveNsgId(vpcId, opts.nsg);

        const res = await post<Partial<SubnetAccepted>>(`resource/vpcs/${vpcId}/subnets`, body);
        const created = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess(`Subnet creation started.`);
        // The 202 already carries the subnet row it wrote, so the id is known
        // whether or not the caller waits. Discarded, it leaves `--output json`
        // without `--wait` reporting `subnetId: null` for a subnet that plainly
        // exists. The job's own resourceId is preferred when there is one,
        // since it is the API's last word on what the job produced.
        const fromJob = await followJob(created.job?.id, opts.wait === true, opts.timeout, quiet);
        const subnetId = fromJob ?? created.resource?.id ?? null;
        printWriteResult(fmt, { jobId: created.job?.id, subnetId }, () => {
          if (subnetId) printInfo(`Subnet ID: ${subnetId}`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  subnet
    .command('retry <vpc> <subnet>')
    .description("Re-run this subnet's failed create, as the same job")
    .option('--wait', 'Wait for the subnet to be ready')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, subnetArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const subnetId = await resolveSubnetId(vpcId, subnetArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for, on the
        // block the failed create kept reserved. A subnet a job holds, or one
        // whose create did not fail, is refused by the API with its own reason.
        const res = await post<Partial<SubnetAccepted>>(`resource/vpcs/${vpcId}/subnets/${subnetId}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  subnet
    .command('update <vpc> <subnet>')
    .description('Rename a subnet or change its description')
    .option('--name <name>', 'New name')
    .option('--description <text>', "New description, or 'none' to clear it")
    .action(async (vpcArg, subnetArg, opts) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.name) body.name = opts.name;
        if (opts.description !== undefined) body.description = opts.description === 'none' ? null : opts.description;
        if (Object.keys(body).length === 0) {
          printError('Nothing to update. Pass --name or --description.');
          fail();
        }
        const vpcId = await resolveVpcId(vpcArg);
        const subnetId = await resolveSubnetId(vpcId, subnetArg);
        await put(`resource/vpcs/${vpcId}/subnets/${subnetId}`, body);
        printSuccess(`Subnet ${subnetArg} updated.`);
      } catch (err) {
        handleError(err);
      }
    });

  subnet
    .command('delete <vpc> <subnet...>')
    .description(
      "Delete subnets. Nothing may still be attached, and a VPC's last built subnet is refused while VPN connections are live. The VPC itself and its security groups are deleted separately",
    )
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the deletions to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, subnetArgs: string[], opts) => {
      try {
        const label = bulkLabel('subnet', 'subnets', subnetArgs);
        await requireConfirm(`Delete ${label}? This cannot be undone.`, opts.yes);
        const vpcId = await resolveVpcId(vpcArg);
        // Per subnet, not up front and not all-or-nothing. A subnet delete is
        // irreversible the moment it is accepted, and the API refuses one that
        // still has an interface attached — so a refusal must not throw out of
        // the loop, skipping the rest and losing the job ids of the deletions
        // already started. Resolving inside the loop matters for the same
        // reason: after a partial run, one name has stopped resolving, and
        // resolving up front would fail the whole retry on the one subnet that
        // had succeeded.
        const jobIds: (string | undefined)[] = [];
        const failures: string[] = [];
        let accepted = 0;
        for (const arg of subnetArgs) {
          try {
            const subnetId = await resolveSubnetId(vpcId, arg);
            const res = await del<Partial<SubnetAccepted>>(`resource/vpcs/${vpcId}/subnets/${subnetId}`);
            jobIds.push(res.data?.job?.id);
            accepted++;
            printSuccess(`Deletion started for subnet ${arg}.`);
          } catch (err) {
            // A name that does not resolve exits through CliExit, having
            // already printed what was wrong and what the VPC does have. That
            // is this subnet's failure, not the command's: rethrowing it would
            // abort the loop for the remaining subnets, and on the retry path
            // exactly one name is expected to be missing.
            if (!(err instanceof CliExit)) {
              // Through the shared description, so a refusal here keeps the
              // machine error code the house printer appends and the debug
              // body. Written out by hand, the same refusal reads differently
              // depending on how many subnets are named.
              refuse(`Subnet ${arg}`, err);
            }
            failures.push(arg);
          }
        }
        // Waited on before failing, so a partial run still reports what became
        // of the deletions it did start. Counted by acceptance, not by job id,
        // so when every accepted answer lacks a job the wait refuses; the wait
        // is skipped only when every item was refused. The failure below then
        // ends the command, and a wait refusal there would claim an acceptance
        // that never happened.
        if (accepted > 0) await maybeWaitAll(jobIds, opts.wait === true, opts.timeout);
        if (failures.length > 0) fail();
      } catch (err) {
        handleError(err);
      }
    });

  subnet
    .command('interfaces <vpc> <subnet>')
    .description('List the machine interfaces attached to a subnet')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (vpcArg, subnetArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const subnetId = await resolveSubnetId(vpcId, subnetArg);
        // This listing takes no search key; sending one is a 422.
        const res = await getPageOrAll<VpcSubnetInterface>(
          `resource/vpcs/${vpcId}/subnets/${subnetId}/interfaces`,
          { page: opts.page, limit: opts.limit },
          opts.all === true,
        );
        const items = Array.isArray(res.data) ? res.data : [];
        printOutput(
          opts.output as OutputFormat,
          res.data,
          ['NIC ID', 'VM', 'Private IP', 'NIC #', 'Primary', 'State'],
          items.map((n) => [
            n.nicId ?? '—',
            // A NIC still being reclaimed from a deleted machine has no name.
            n.virtualMachineName ?? n.virtualMachineId ?? '(deleted machine)',
            n.privateIp ?? '—',
            n.networkInterface ?? '—',
            yesNo(n.isPrimary),
            n.operationState ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });

  subnet
    .command('set-nsg <vpc> <subnet>')
    .description('Move a subnet to another security group in its VPC')
    .requiredOption('--nsg <group>', 'Security group ID or name')
    .option('--wait', 'Wait for the change to be applied')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, subnetArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const subnetId = await resolveSubnetId(vpcId, subnetArg);
        const nsgId = await resolveNsgId(vpcId, opts.nsg);
        const res = await put<Partial<SubnetAccepted>>(`resource/vpcs/${vpcId}/subnets/${subnetId}/nsg`, { nsgId });
        printSuccess(`Security group change started for subnet ${subnetArg}.`);
        printInfo('Machines already on the subnet move to the new group too.');
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });
}
