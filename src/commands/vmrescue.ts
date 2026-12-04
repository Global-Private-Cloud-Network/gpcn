// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The rescue commands of `gpcn vm`: rescue-status, rescue, unrescue, and the
// browser console for when SSH is not an option.

import { Command } from 'commander';
import { get, post, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import {
  printJson,
  printYaml,
  printSuccess,
  printError,
  printInfo,
  printWarn,
  type OutputFormat,
  printRecord,
} from '../lib/output.js';
import { maybeWait } from '../lib/jobs.js';
import { openInBrowser } from '../lib/browser.js';
import { requireConfirm } from '../lib/confirm.js';
import { isUuid } from '../lib/resolve.js';
import { resolveRescueIsoId } from '../lib/resolveCatalog.js';
import { resolveVmId } from '../lib/resolveCompute.js';
import { fail } from '../lib/exit.js';
import { parseTimeoutSeconds, outputOption } from '../lib/options.js';
import { datacenterIdOf } from '../lib/vm.js';
import type { VmAccepted, VmConsole, VmDetail, VmRescueState } from '../api/contract.js';

export function registerVmRescue(vm: Command): void {
  vm.command('rescue-status <vm>')
    .description('Show whether a VM is in rescue mode, and which image it booted')
    .addOption(outputOption())
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        // `rescued` is captured intent, not confirmation. It is written before
        // the change has been applied, while the VM's own status flips once it
        // has. How long the two disagree varies, so report both and trust the
        // status.
        const [res, vmRes] = await Promise.all([
          get<VmRescueState>(`resource/virtual-machines/${vmId}/rescue`),
          get<VmDetail>(`resource/virtual-machines/${vmId}`),
        ]);
        const d: VmRescueState = res.data ?? {};
        const vmStatus = vmRes.data?.status;
        const fmt = opts.output as OutputFormat;
        printRecord(
          fmt,
          { ...d, vmStatus },
          {
            Rescued: d.rescued === true ? 'yes' : 'no',
            'VM Status': vmStatus ?? '—',
            'Rescue Image': d.image?.name ?? '—',
            'OS Family': d.image?.osFamily ?? '—',
            'Image ID': d.image?.id ?? '—',
          },
        );
        if (fmt === 'table') {
          if (d.rescued === true && vmStatus !== 'Rescue') {
            printWarn(`Rescue is recorded but the VM reports "${vmStatus ?? 'unknown'}".`);
            printWarn('It is not applied yet. Re-run this command to check again.');
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('rescue <vm>')
    .description('Boot a VM into rescue mode from a recovery image')
    .requiredOption(
      '--image <image>',
      'Rescue ISO name or UUID; with --source catalog, its UUID (see: gpcn inventory rescue-isos)',
    )
    .option(
      '--source <type>',
      "ISO source: custom (your tenant's ISO library, the default) or catalog (the platform's ISO catalog)",
      'custom',
    )
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        const sourceType = String(opts.source).toLowerCase();
        if (sourceType !== 'catalog' && sourceType !== 'custom') {
          printError(`Invalid --source "${opts.source}". Must be "catalog" or "custom".`);
          fail();
        }
        // A name is looked up in the tenant's ISO library only, so with the
        // platform catalog it would resolve against the wrong one.
        if (sourceType === 'catalog' && !isUuid(String(opts.image))) {
          printError('--source catalog takes the ISO by UUID, not by name.');
          fail();
        }

        const vmId = await resolveVmId(vmArg);

        // Rescue boots from an ISO out of the custom-images library, which is
        // why sourceType defaults to 'custom'. These are not the OS templates
        // /virtual-machine-images returns; passing one of those fails with
        // "Source image not found". The library is datacenter-scoped, so the
        // VM is read first to know where to look.
        let sourceImageId: string = opts.image;
        if (!isUuid(sourceImageId)) {
          const current = await get<VmDetail>(`resource/virtual-machines/${vmId}`);
          const datacenterId = datacenterIdOf(current.data);
          if (!datacenterId) {
            printError('Could not determine the VM data center, which is needed to look up rescue ISOs.');
            fail();
          }
          sourceImageId = await resolveRescueIsoId(datacenterId, opts.image);
        }

        await requireConfirm(
          `Boot '${vmArg}' into rescue mode? The VM will be rebooted from the rescue image.`,
          opts.yes,
        );

        const res = await post<Partial<VmAccepted>>(`resource/virtual-machines/${vmId}/rescue`, {
          sourceType,
          sourceImageId,
        });
        printSuccess(`Rescue started for VM ${vmArg}.`);
        printInfo('Your original disk stays attached; connect and repair it, then run: gpcn vm unrescue');
        await maybeWait(res.data?.job?.id, opts.wait, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('unrescue <vm>')
    .description('Return a VM from rescue mode to its normal boot disk')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        await requireConfirm(`Return '${vmArg}' from rescue mode to its normal boot disk?`, opts.yes);
        const vmId = await resolveVmId(vmArg);
        const res = await del<Partial<VmAccepted>>(`resource/virtual-machines/${vmId}/rescue`);
        printSuccess(`Unrescue started for VM ${vmArg}.`);
        await maybeWait(res.data?.job?.id, opts.wait, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('console <vm>')
    .description(
      'Get a browser console URL for a machine, for when SSH is not an option. --open launches it rather than printing it',
    )
    .option('--open', 'Open console URL in browser')
    .addOption(outputOption())
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        const res = await get<VmConsole>(`resource/virtual-machines/${vmId}/console`);
        const url = res.data?.consoleUrl;
        if (!url) {
          printError('No console URL returned.');
          fail();
        }
        // table stays a bare URL, which is what `$(gpcn vm console x)` expects.
        const fmt = opts.output as OutputFormat;
        if (fmt === 'json') printJson(res.data);
        else if (fmt === 'yaml') printYaml(res.data);
        else console.log(url);
        // The URL came from the network. On Windows it must not go through
        // `cmd /c start`, unquoted, where `&` in it runs a command; see
        // lib/browser.ts for why and what is used instead.
        if (opts.open) openInBrowser(url);
      } catch (err) {
        handleError(err);
      }
    });
}
