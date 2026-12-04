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
  printError,
  printInfo,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { followJob, maybeWait, maybeWaitAll, collectJobIds } from '../lib/jobs.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { resolveDatacenterId, resolveGpuSeriesId, resolveImageId, listGpuSeries } from '../lib/resolveCatalog.js';
import { resolveResourceGroupId } from '../lib/resolveIdentity.js';
import { resolveGpuId, resolveSshKeyId } from '../lib/resolveCompute.js';
import { fail } from '../lib/exit.js';
import { waitForPowerState } from '../lib/vmReady.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import type { GpuAccepted, GpuCreateAccepted, GpuDetail, GpuListRow } from '../api/contract.js';

export function registerGpu(program: Command): void {
  const gpu = program.command('gpu').description('GPU virtual machine lifecycle and operations');

  gpu
    .command('inventory')
    .description('Show GPU series and live availability, with the series code used by gpu create')
    .option('--datacenter <dc>', 'Only this data center')
    .option('--code <code>', 'Filter by series code (e.g. h100_series)')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = opts.datacenter ? await resolveDatacenterId(opts.datacenter) : undefined;
        const series = await listGpuSeries({ code: opts.code, datacenterId });
        const fmt = opts.output as OutputFormat;

        if (fmt !== 'table') {
          printOutput(fmt, series, [], []);
          return;
        }

        if (series.length === 0) {
          console.log('No GPU series available.');
          return;
        }

        // Availability is nested series -> datacenter -> GPU count -> SKUs, and
        // the useful unit for ordering is one row per (series, dc, count).
        const rows = series.flatMap((sr) =>
          (sr.availability ?? []).flatMap((av) =>
            (av.gpuCounts ?? []).map((gc) => [
              sr.code ?? '—',
              sr.name ?? '—',
              av.datacenterCode ?? av.datacenterName ?? '—',
              gc.count ?? '—',
              gc.specs?.gpuDescription ?? '—',
              gc.specs?.vcpu ?? '—',
              gc.specs?.memoryGiB ?? '—',
              (gc.availableSkus ?? []).map((sk) => sk.skuCode).join(', ') || '—',
            ]),
          ),
        );

        if (rows.length === 0) {
          console.log('GPU series are defined but none currently report available capacity:');
          for (const sr of series) console.log(`  ${sr.code ?? '—'}  ${sr.name ?? '—'}`);
          return;
        }

        printOutput(
          'table',
          series,
          ['Series', 'Name', 'Data center', 'GPUs', 'GPU', 'vCPU', 'Mem (GiB)', 'SKU Codes'],
          rows,
        );
      } catch (err) {
        handleError(err);
      }
    });

  gpu
    .command('list')
    .description('List GPU virtual machines')
    .option('--search <query>', 'Search by name')
    .option('--resource-group <group>', 'Filter by resource group ID or name')
    .option('--sort <field>', 'Sort field')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // The GPU list endpoint takes flat params and offers no datacenter or
        // status filter, so there are no flags for those here.
        const res = await getPageOrAll<Partial<GpuListRow>>(
          'resource/gpu',
          {
            search: opts.search,
            resourceGroupId: opts.resourceGroup ? await resolveResourceGroupId(opts.resourceGroup) : undefined,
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
          ['ID', 'Name', 'Status', 'Data center', 'GPU Type', 'GPUs', 'IP Address'],
          items.map((v) => {
            const cfg = v.configuration;
            return [
              v.id ?? '—',
              v.name ?? '—',
              v.status ?? '—',
              v.datacenter?.name ?? '—',
              cfg?.name ?? cfg?.code ?? '—',
              cfg?.gpuCount ?? '—',
              v.ip ?? '—',
            ];
          }),
        );
        printPageFooter(fmt, items.length, res.meta, 'GPU VMs');
      } catch (err) {
        handleError(err);
      }
    });

  gpu
    .command('get <gpu>')
    .description('Show one GPU VM, by name or ID. The place to read its status after a create or a power action')
    .addOption(outputOption())
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveGpuId(vmArg);
        const res = await get<GpuDetail>(`resource/gpu/${vmId}`);
        const d: Partial<GpuDetail> = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        const cfg = d.configuration;
        const ramGb = cfg?.ram;
        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Status: d.status ?? '—',
          'Failure reason': d.failureReason ?? '—',
          'Held by': heldByText(d.heldBy),
          'Data center': d.datacenter?.name ?? '—',
          Configuration: cfg?.name ?? cfg?.code ?? '—',
          Image: d.image ?? '—',
          'GPU Type': cfg?.name ?? cfg?.code ?? '—',
          GPUs: cfg?.gpuCount ?? '—',
          CPU: cfg?.cpu ? `${cfg.cpu} vCPU` : '—',
          RAM: ramGb ? `${ramGb} GB` : '—',
          Storage: cfg?.disk ? `${cfg.disk} GB` : '—',
          IP: d.ip ?? '—',
          Created: d.createdAt ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  gpu
    .command('update <gpu>')
    .description('Rename a GPU VM or change its SSH key, username or resource group')
    .option('--name <name>', 'New name')
    .option('--ssh-key <key>', 'SSH key ID or name; "none" detaches the current key')
    .option('--username <username>', 'Login username')
    .option('--resource-group <group>', 'Resource group ID or name')
    .action(async (vmArg, opts) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.name) body.name = opts.name;
        if (opts.username) body.username = opts.username;
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);
        if (opts.sshKey) {
          body.sshKeyId = String(opts.sshKey).toLowerCase() === 'none' ? null : await resolveSshKeyId(opts.sshKey);
        }

        // The API body is strict, so an empty update is a 400 rather than a no-op.
        if (Object.keys(body).length === 0) {
          printError('Nothing to update. Pass at least one of --name, --ssh-key, --username or --resource-group.');
          fail();
        }

        const vmId = await resolveGpuId(vmArg);
        await put(`resource/gpu/${vmId}`, body);
        printSuccess(`GPU VM updated: ${Object.keys(body).join(', ')}`);
      } catch (err) {
        handleError(err);
      }
    });

  gpu
    .command('create')
    .description('Create a new GPU virtual machine')
    .requiredOption('--name <name>', 'VM name')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .requiredOption('--series <series>', 'GPU series ID, code or name (see: gpcn gpu inventory)')
    .requiredOption('--gpu-count <n>', 'Number of GPUs', positiveInt('gpu-count'))
    .requiredOption('--ssh-key <key>', 'SSH key ID or name')
    .option('--image <image>', 'Operating system image ID or name (default: Ubuntu 24.04; see: gpcn inventory images)')
    .option('--sku-code <code>', 'Specific SKU code when a series offers more than one')
    .option('--username <username>', 'Login username')
    .option('--resource-group <group>', 'Resource group ID or name')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // GPU VMs are ordered by series plus GPU count, not by a VM-style SKU,
        // and an SSH key is mandatory.
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        const seriesId = await resolveGpuSeriesId(opts.series, datacenterId);

        const body: Record<string, unknown> = {
          name: opts.name,
          datacenterId,
          seriesId,
          gpuCount: opts.gpuCount,
          sshKeyId: await resolveSshKeyId(opts.sshKey),
        };
        if (opts.image) body.imageId = await resolveImageId(datacenterId, opts.image);
        if (opts.skuCode) body.skuCode = opts.skuCode;
        if (opts.username) body.username = opts.username;
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);

        const res = await post<Partial<GpuCreateAccepted>>('resource/gpu', body);
        // A GPU order is always one machine — gpuCount sizes it, it does not
        // multiply it — so this is one job, and only the first is followed.
        // Collected as a list because that is the shape the helper answers
        // in, not because anything here handles a second one.
        const jobIds = collectJobIds(res.data);
        const fmt = opts.output as OutputFormat;
        // quiet in every non-table format: a success line on stdout beside the
        // JSON document makes the document unparseable.
        const quiet = fmt !== 'table';
        if (!quiet) printSuccess(`GPU VM creation started.`);
        // The document is emitted after the wait, not before it. Printed up
        // front, res.data hands a script the job envelope and never the id of
        // the machine that is built, so the next step has to list GPU machines
        // and match on the name — the guess `volume create` spares its caller
        // too. The create answers with the machine row it wrote, so the id
        // is known without a wait; after one, the job's own resourceId is
        // preferred, which is what followJob returns.
        const fromJob = await followJob(jobIds[0], opts.wait === true, opts.timeout, quiet);
        const vmId = fromJob ?? res.data?.jobs?.[0]?.resource?.id;
        printWriteResult(fmt, { jobId: jobIds[0] ?? null, vmId: vmId ?? null }, () => {
          if (vmId) printInfo(`VM ID: ${vmId}`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  gpu
    .command('retry <gpu>')
    .description("Re-run this GPU VM's failed create, as the same job")
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveGpuId(vmArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for. A machine
        // a job holds, or one whose create did not fail, is refused by the API
        // with its own reason.
        const res = await post<Partial<GpuAccepted>>(`resource/gpu/${vmId}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  // A power action is acknowledged at once and settles later, with no job to
  // follow, so --wait reads the machine's own status, as the VM verbs do.
  const powerWait = (ids: string[], action: 'start' | 'stop' | 'restart', timeout: number) =>
    waitForPowerState(ids, action, { timeout, readPath: (id) => `resource/gpu/${id}`, noun: 'GPU VM' });

  for (const action of [
    { cmd: 'start', desc: 'Start a GPU VM' },
    { cmd: 'stop', desc: 'Stop a GPU VM' },
  ] as const) {
    gpu
      .command(`${action.cmd} <gpu...>`)
      .description(`${action.desc} (accepts several)`)
      .option('--wait', 'Wait for the machines to finish powering')
      .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 600)
      .action(async (vmArgs: string[], opts) => {
        try {
          const ids = await Promise.all(vmArgs.map((a) => resolveGpuId(a)));
          assertBatchSize(ids, 'GPU VM');

          if (ids.length === 1) {
            await post(`resource/gpu/${ids[0]}/${action.cmd}`);
            printSuccess(`${action.cmd[0].toUpperCase()}${action.cmd.slice(1)} requested for GPU VM ${vmArgs[0]}.`);
            if (opts.wait) await powerWait(ids, action.cmd, opts.timeout);
            return;
          }
          // Refusals are reported before the wait and the non-zero exit held
          // until after it, so --wait still reports on the machines that
          // accepted.
          const res = await post<BulkResponse>(`resource/gpu/bulk/${action.cmd}`, { ids });
          const outcome = reportBulk(res.data, `sent ${action.cmd}`, 'GPU VM', undefined, {
            deferFail: opts.wait === true,
          });
          if (opts.wait) {
            const refused = new Set(outcome.failures.map((f) => f.id));
            await powerWait(
              ids.filter((id) => !refused.has(id)),
              action.cmd,
              opts.timeout,
            );
            if (outcome.failures.length > 0) fail();
          }
        } catch (err) {
          handleError(err);
        }
      });
  }

  gpu
    .command('reset <gpu...>')
    .description('Reset (hard reset) one or more GPU VMs')
    .option('--wait', 'Wait for the machines to finish powering')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 600)
    .action(async (vmArgs: string[], opts) => {
      try {
        const ids = await Promise.all(vmArgs.map((a) => resolveGpuId(a)));
        assertBatchSize(ids, 'GPU VM');

        // A reset ends where it began, so the wait is the VM restart's: the
        // machine has to be seen leaving Running before Running counts.
        if (ids.length === 1) {
          await post(`resource/gpu/${ids[0]}/reset`);
          printSuccess(`Reset started for GPU VM ${vmArgs[0]}.`);
          if (opts.wait) await powerWait(ids, 'restart', opts.timeout);
          return;
        }
        const res = await post<BulkResponse>('resource/gpu/bulk/reset', { ids });
        const outcome = reportBulk(res.data, 'sent reset', 'GPU VM', undefined, { deferFail: opts.wait === true });
        if (opts.wait) {
          const refused = new Set(outcome.failures.map((f) => f.id));
          await powerWait(
            ids.filter((id) => !refused.has(id)),
            'restart',
            opts.timeout,
          );
          if (outcome.failures.length > 0) fail();
        }
      } catch (err) {
        handleError(err);
      }
    });

  gpu
    .command('delete <gpu...>')
    .description('Delete one or more GPU virtual machines')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArgs: string[], opts) => {
      try {
        const label = bulkLabel('GPU VM', 'GPU VMs', vmArgs);
        await requireConfirm(`Delete ${label}? This cannot be undone.`, opts.yes);
        const ids = await Promise.all(vmArgs.map((a) => resolveGpuId(a)));
        assertBatchSize(ids, 'GPU VM');

        if (ids.length === 1) {
          const res = await del<Partial<GpuAccepted>>(`resource/gpu/${ids[0]}`);
          printSuccess(`GPU VM deletion started: ${vmArgs[0]}`);
          await maybeWait(res.data?.job?.id, opts.wait, opts.timeout);
          return;
        }

        const res = await post<BulkResponse>('resource/gpu/bulk/delete', { ids });
        const outcome = reportBulk(res.data, 'queued for deletion', 'GPU VM');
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
  registerResourceEvents(gpu, {
    noun: 'GPU VM',
    argument: 'gpu',
    resolve: resolveGpuId,
    pathFor: (id) => `resource/gpu/${id}/events`,
  });
}
