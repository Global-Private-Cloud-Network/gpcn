// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import {
  printOutput,
  printSuccess,
  printError,
  printInfo,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { followJob, maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { resolveDatacenterId } from '../lib/resolveCatalog.js';
import { resolveResourceGroupId } from '../lib/resolveIdentity.js';
import { fail } from '../lib/exit.js';
import { yesNo } from '../lib/flags.js';
import { L2Segment, resolveL2SegmentId, VPC_WAIT_TIMEOUT } from '../lib/vpc.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import type { L2SegmentAccepted, L2SegmentInterface } from '../api/contract.js';

/**
 * L2 segments are plain layer-2 networks in one datacenter. The platform does
 * no addressing on them — no subnet, gateway or DHCP — so machines on a segment
 * are addressed by whatever the customer runs there. That is also why they can
 * sit alongside a VPC interface on the same machine.
 */
export function registerL2Segment(program: Command): void {
  const l2 = program
    .command('l2-segment')
    .alias('l2')
    .description('L2 segments: unaddressed layer-2 networks within one data center');

  l2.command('list')
    .description('List L2 segments, filtered by data center. A segment lives in exactly one data center')
    .option('--datacenter <dc>', 'Only segments in this data center')
    .option('--search <query>', 'Search by name')
    .option('--sort <field>', 'Sort field: name, state or createdAt, e.g. name:asc')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = opts.datacenter ? await resolveDatacenterId(opts.datacenter) : undefined;
        const res = await getPageOrAll<L2Segment>(
          'resource/l2-segments',
          {
            datacenterId,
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
          ['ID', 'Name', 'Data center', 'State', 'NICs', 'Resource Group', 'Created'],
          items.map((s) => [
            s.id ?? '—',
            s.name ?? '—',
            s.datacenterName ?? s.datacenterId ?? '—',
            s.failureReason ? `${s.state ?? '—'} (${s.failureReason})` : (s.state ?? '—'),
            s.attachedNicCount ?? '—',
            s.resourceGroupName ?? s.resourceGroupId ?? '—',
            s.createdAt ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'L2 segments');
      } catch (err) {
        handleError(err);
      }
    });

  l2.command('get <segment>')
    .description('Show one L2 segment, by name or ID, and the data center it lives in')
    .addOption(outputOption())
    .action(async (segmentArg, opts) => {
      try {
        const id = await resolveL2SegmentId(segmentArg);
        const res = await get<L2Segment>(`resource/l2-segments/${id}`);
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Description: d.description ?? '—',
          'Data center': d.datacenterName ?? d.datacenterId ?? '—',
          State: d.failureReason ? `${d.state ?? '—'} (${d.failureReason})` : (d.state ?? '—'),
          'Held by': heldByText(d.heldBy),
          'Attached NICs': d.attachedNicCount ?? '—',
          'Resource Group': d.resourceGroupName ?? d.resourceGroupId ?? '—',
          Created: d.createdAt ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  l2.command('create')
    .description(
      'Create an unaddressed layer-2 segment in one data center. It carries no addresses of its own, so machines on it need their own',
    )
    .requiredOption('--name <name>', 'Segment name')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .option('--description <text>', 'Description')
    .option('--resource-group <group>', 'Resource group ID or name. It cannot be changed later')
    .option('--wait', 'Wait for the segment to be ready and print its ID')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const body: Record<string, unknown> = {
          name: opts.name,
          datacenterId: await resolveDatacenterId(opts.datacenter),
        };
        if (opts.description) body.description = opts.description;
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);

        const res = await post<Partial<L2SegmentAccepted>>('resource/l2-segments', body);
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess('L2 segment creation started.');
        // The answer carries the segment row it wrote, so the id is known
        // without a wait; after one, the job's own resourceId is preferred.
        const fromJob = await followJob(res.data?.job?.id, opts.wait === true, opts.timeout, quiet);
        const segmentId = fromJob ?? res.data?.resource?.id;
        printWriteResult(fmt, { jobId: res.data?.job?.id, segmentId: segmentId ?? null }, () => {
          if (segmentId) printInfo(`Segment ID: ${segmentId}`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  l2.command('retry <segment>')
    .description("Re-run this L2 segment's failed create, as the same job")
    .option('--wait', 'Wait for the segment to be ready')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (segmentArg, opts) => {
      try {
        const id = await resolveL2SegmentId(segmentArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for. A segment
        // a job holds, or one whose create did not fail, is refused by the API
        // with its own reason.
        const res = await post<Partial<L2SegmentAccepted>>(`resource/l2-segments/${id}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  l2.command('update <segment>')
    .description('Rename an L2 segment or change its description')
    .option('--name <name>', 'New name')
    .option('--description <text>', "New description, or 'none' to clear it")
    .action(async (segmentArg, opts) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.name) body.name = opts.name;
        if (opts.description !== undefined) body.description = opts.description === 'none' ? null : opts.description;
        if (Object.keys(body).length === 0) {
          printError('Nothing to update. Pass --name or --description.');
          fail();
        }
        const id = await resolveL2SegmentId(segmentArg);
        await put(`resource/l2-segments/${id}`, body);
        printSuccess(`L2 segment ${segmentArg} updated.`);
      } catch (err) {
        handleError(err);
      }
    });

  l2.command('delete <segment...>')
    .description('Delete L2 segments. A segment with machines attached cannot be deleted')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the deletions to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (segmentArgs: string[], opts) => {
      try {
        const label = bulkLabel('L2 segment', 'L2 segments', segmentArgs);
        await requireConfirm(`Delete ${label}? This cannot be undone.`, opts.yes);
        const ids = await Promise.all(segmentArgs.map((a) => resolveL2SegmentId(a)));
        const jobIds: (string | undefined)[] = [];
        for (const id of ids) {
          const res = await del<Partial<L2SegmentAccepted>>(`resource/l2-segments/${id}`);
          jobIds.push(res.data?.job?.id);
        }
        printSuccess(`Deletion started for ${label}.`);
        await maybeWaitAll(jobIds, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  l2.command('interfaces <segment>')
    .description('List the machine interfaces attached to an L2 segment')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (segmentArg, opts) => {
      try {
        const id = await resolveL2SegmentId(segmentArg);
        const res = await getPageOrAll<L2SegmentInterface>(
          `resource/l2-segments/${id}/interfaces`,
          { page: opts.page, limit: opts.limit },
          opts.all === true,
        );
        const items = Array.isArray(res.data) ? res.data : [];
        printOutput(
          opts.output as OutputFormat,
          res.data,
          ['NIC ID', 'VM', 'NIC #', 'MAC', 'Primary', 'State'],
          items.map((n) => [
            n.nicId ?? '—',
            n.virtualMachineName ?? n.virtualMachineId ?? '(deleted machine)',
            n.networkInterface ?? '—',
            n.macAddress ?? '—',
            yesNo(n.isPrimary),
            n.operationState ?? '—',
          ]),
        );
      } catch (err) {
        handleError(err);
      }
    });
}
