// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import { registerResourceEvents } from '../lib/events.js';
import {
  printOutput,
  printSuccess,
  printInfo,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { maybeWait, maybeWaitAll, followJob } from '../lib/jobs.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { resolveDatacenterId, resolveVolumeSkuId } from '../lib/resolveCatalog.js';
import { resolveVmId, resolveVolumeId } from '../lib/resolveCompute.js';
import { resolveResourceGroupId } from '../lib/resolveIdentity.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import type { VolumeAccepted, VolumeAvailableVm, VolumeDetail, VolumeListRow } from '../api/contract.js';

export function registerVolume(program: Command): void {
  const volume = program.command('volume').description('Storage volume management');

  volume
    .command('list')
    .description('List volumes, filtered by data center, status, or the machine they are attached to')
    .option('--search <query>', 'Search by name')
    .option('--datacenter <dc>', 'Only volumes in this data center')
    .option('--status <status>', 'Filter by status')
    .option('--vm <vm>', 'Only volumes attached to this VM: VM ID or name')
    .option('--sort <field>', 'Sort field')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = opts.datacenter ? await resolveDatacenterId(opts.datacenter) : undefined;
        const vmId = opts.vm ? await resolveVmId(opts.vm) : undefined;
        const res = await getPageOrAll<Partial<VolumeListRow>>(
          'resource/volumes',
          {
            search: opts.search,
            sort: opts.sort,
            page: opts.page,
            limit: opts.limit,
            filter: {
              datacenterId,
              status: opts.status,
              virtualMachineId: vmId,
            },
          },
          opts.all === true,
        );
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Status', 'Size (GB)', 'Data center', 'Attached VM'],
          items.map((v) => [
            v.id ?? '—',
            v.name ?? '—',
            v.status ?? '—',
            v.sizeGb ?? '—',
            v.datacenter?.name ?? '—',
            v.virtualMachineName ?? v.virtualMachineId ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'volumes');
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('get <volume>')
    .description('Show one volume, by name or ID, including its size, type and whether it is attached')
    .addOption(outputOption())
    .action(async (volArg, opts) => {
      try {
        const volId = await resolveVolumeId(volArg);
        const res = await get<VolumeDetail>(`resource/volumes/${volId}`);
        const d: Partial<VolumeDetail> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Status: d.status ?? '—',
          'Failure reason': d.failureReason ?? '—',
          'Held by': heldByText(d.heldBy),
          'Size (GB)': d.sizeGb ?? '—',
          Type: d.volumeType?.name ?? '—',
          'Data center': d.datacenter?.name ?? '—',
          'Attached VM': d.virtualMachineName ?? d.virtualMachineId ?? '—',
          Created: d.createdAt ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('create')
    .description(
      'Create a volume in a data center. --size has to match a size the API offers, which inventory volume-sizes lists',
    )
    .requiredOption('--name <name>', 'Volume name')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .requiredOption('--size <gb>', 'Volume size in GB (must match an offered SKU size)', positiveInt('size'))
    .option('--type <type>', 'Volume type code or name (e.g. vol-add-ssd, nvme)')
    .option('--resource-group <group>', 'Resource group ID or name')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // Size and type are not separate fields on the wire: the SKU encodes
        // both, and the API rejects a sizeGb outright.
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        const skuId = await resolveVolumeSkuId(datacenterId, opts.size, opts.type);

        const body: Record<string, unknown> = {
          name: opts.name,
          datacenterId,
          skuId,
        };
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);

        const res = await post<Partial<VolumeAccepted>>('resource/volumes', body);
        const jobId = res.data?.job?.id;
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess(`Volume creation started.`);
        // The create answers with its job and the volume row it wrote, so the
        // new id is known as soon as the request returns, waited for or not.
        // After a wait the job's own resourceId is preferred, as the API's
        // last word on what it produced. Without an id here the only way to
        // find the volume would be to list volumes and match on the name,
        // which is a guess as soon as two volumes share one.
        const fromJob = await followJob(jobId, opts.wait === true, opts.timeout, quiet);
        const volumeId = fromJob ?? res.data?.resource?.id;
        printWriteResult(fmt, { jobId: jobId ?? null, volumeId: volumeId ?? null }, () => {
          if (volumeId) printInfo(`Volume ID: ${volumeId}`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('retry <volume>')
    .description("Re-run this volume's failed create, as the same job")
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (volArg, opts) => {
      try {
        const volId = await resolveVolumeId(volArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for. A volume
        // a job holds, or one whose create did not fail, is refused by the
        // API with its own reason.
        const res = await post<Partial<VolumeAccepted>>(`resource/volumes/${volId}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('resize <volume>')
    .description('Grow a volume. Volumes grow and do not shrink, so plan sizes with that in mind')
    .requiredOption('--size <gb>', 'New size in GB', positiveInt('size'))
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (volArg, opts) => {
      try {
        const volId = await resolveVolumeId(volArg);
        const res = await put<Partial<VolumeAccepted>>(`resource/volumes/${volId}/resize`, { newSizeGb: opts.size });
        const jobId = res.data?.job?.id;
        printSuccess(`Volume resize started.`);
        await maybeWait(jobId, opts.wait, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('delete <volume...>')
    .description('Delete one or more volumes')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (volArgs: string[], opts) => {
      try {
        const label = bulkLabel('volume', 'volumes', volArgs);
        await requireConfirm(`Delete ${label}?`, opts.yes);
        const ids = await Promise.all(volArgs.map((a) => resolveVolumeId(a)));
        assertBatchSize(ids, 'volume');

        if (ids.length === 1) {
          const res = await del<Partial<VolumeAccepted>>(`resource/volumes/${ids[0]}`);
          printSuccess('Volume deletion started.');
          await maybeWait(res.data?.job?.id, opts.wait, opts.timeout);
          return;
        }
        const res = await post<BulkResponse>('resource/volumes/bulk/delete', { ids });
        const outcome = reportBulk(res.data, 'queued for deletion', 'volume');
        if (opts.wait === true) {
          await maybeWaitAll(
            outcome.jobs.map((j) => j.job?.id),
            true,
            opts.timeout,
          );
        }
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('attach <volume>')
    .description(
      'Attach a volume to a machine. Both have to be in the same data center, which volume available-vms takes into account',
    )
    .requiredOption('--vm <vm>', 'VM ID or name')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (volArg, opts) => {
      try {
        const volId = await resolveVolumeId(volArg);
        const vmId = await resolveVmId(opts.vm);
        const res = await put<Partial<VolumeAccepted>>(`resource/volumes/${volId}/attach`, { virtualMachineId: vmId });
        const jobId = res.data?.job?.id;
        printSuccess(`Volume attach started.`);
        await maybeWait(jobId, opts.wait, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  volume
    .command('detach <volume...>')
    .description('Detach one or more volumes from their VMs')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (volArgs: string[], opts) => {
      try {
        const label = bulkLabel('volume', 'volumes', volArgs);
        await requireConfirm(`Detach ${label} from their VMs?`, opts.yes);
        const ids = await Promise.all(volArgs.map((a) => resolveVolumeId(a)));
        assertBatchSize(ids, 'volume');

        if (ids.length === 1) {
          const res = await put<Partial<VolumeAccepted>>(`resource/volumes/${ids[0]}/detach`);
          printSuccess('Volume detach started.');
          await maybeWait(res.data?.job?.id, opts.wait, opts.timeout);
          return;
        }
        // Note the verb: single detach is a PUT, the bulk equivalent is a POST.
        const res = await post<BulkResponse>('resource/volumes/bulk/detach', { ids });
        const outcome = reportBulk(res.data, 'queued for detach', 'volume');
        if (opts.wait === true) {
          await maybeWaitAll(
            outcome.jobs.map((j) => j.job?.id),
            true,
            opts.timeout,
          );
        }
      } catch (err) {
        handleError(err);
      }
    });
  volume
    .command('available-vms <volume>')
    .description('VMs this volume can be attached to')
    .addOption(outputOption())
    .action(async (volArg, opts) => {
      try {
        const volId = await resolveVolumeId(volArg);
        const res = await get<Partial<VolumeAvailableVm>[]>(`resource/volumes/${volId}/available-virtual-machines`);
        const vms = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        if (fmt === 'table' && vms.length === 0) {
          printInfo('No VMs are available for this volume — same data center and unattached is the requirement.');
          return;
        }
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Status'],
          vms.map((m) => [m.id ?? '—', m.name ?? '—', m.status ?? '—']),
        );
      } catch (err) {
        handleError(err);
      }
    });

  registerResourceEvents(volume, {
    noun: 'volume',
    argument: 'volume',
    resolve: resolveVolumeId,
    pathFor: (id) => `resource/volumes/${id}/events`,
  });
}
