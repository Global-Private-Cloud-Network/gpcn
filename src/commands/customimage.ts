// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import { printOutput, printSuccess, printError, printInfo, type OutputFormat, printRecord } from '../lib/output.js';
import { requireConfirm } from '../lib/confirm.js';
import { resolveCustomImageId, resolveDatacenterId } from '../lib/resolveCatalog.js';
import { waitForJob, maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { fail } from '../lib/exit.js';
import { isFalse, yesNo } from '../lib/flags.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import type {
  CustomImageDeleteAccepted,
  CustomImageDeploymentAccepted,
  CustomImageDetail,
  CustomImageListItem,
} from '../api/contract.js';
import { hardwareFields } from './customimagehardware.js';
import { registerCustomImageUpload } from './customimageupload.js';
import { deploymentRows, registerCustomImageDeploy } from './customimagedeploy.js';

export function registerCustomImage(program: Command): void {
  const group = program
    .command('custom-image')
    .alias('image')
    .description('Custom image upload, deployment and lifecycle');

  group
    .command('list')
    .description('List custom images, filtered by data center, type, or whether they are active')
    .option('--datacenter <dc>', 'Only images deployed to this data center')
    .option('--type <type>', 'Filter by image type: template, iso')
    .option('--active', 'Only active images')
    .option('--inactive', 'Only inactive images')
    .option('--search <query>', 'Search name and description')
    .option('--sort <field>', 'Sort field, e.g. createdAt:desc')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        if (opts.active && opts.inactive) {
          printError('Pass either --active or --inactive, not both.');
          fail();
        }
        if (opts.type && opts.type !== 'template' && opts.type !== 'iso') {
          printError(`Unknown image type '${opts.type}'. Use: template, iso`);
          fail();
        }

        const datacenterId = opts.datacenter ? await resolveDatacenterId(opts.datacenter) : undefined;
        let active: string | undefined;
        if (opts.active) active = 'true';
        if (opts.inactive) active = 'false';

        const res = await getPageOrAll<Partial<CustomImageListItem>>(
          'resource/custom-images',
          {
            search: opts.search,
            sort: opts.sort,
            page: opts.page,
            limit: opts.limit,
            datacenterId,
            imageType: opts.type,
            active,
          },
          opts.all === true,
        );

        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Type', 'State', 'Active', 'Owner', 'Deployments', 'Created'],
          items.map((i) => [
            i.id ?? '—',
            i.name ?? '—',
            i.imageType ?? '—',
            i.state ?? '—',
            yesNo(i.active),
            isFalse(i.isOwner) ? 'shared' : 'you',
            i.deploymentCount ?? 0,
            i.createdAt ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'custom images');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('get <image>')
    .description('Get a custom image and where it is deployed')
    .addOption(outputOption())
    .action(async (imageArg, opts) => {
      try {
        const imageId = await resolveCustomImageId(imageArg);
        const res = await get<CustomImageDetail>(`resource/custom-images/${imageId}`);
        const d: Partial<CustomImageDetail> = res.data ?? {};
        const fmt = opts.output as OutputFormat;

        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Description: d.description ?? '—',
          Type: d.imageType ?? '—',
          'OS family': d.osFamily ?? '—',
          State: d.state ?? '—',
          'Failure reason': d.failureReason ?? '—',
          'Held by': heldByText(d.heldBy),
          Active: yesNo(d.active),
          Firmware: isFalse(d.uefi) ? 'BIOS (legacy)' : 'UEFI (secure boot)',
          // Null on an image that predates the settings: its VMs get what the
          // data center gives by default.
          'Disk controller': d.diskController ?? 'data center default',
          'Network adapter': d.networkAdapter ?? 'data center default',
          'Network hotplug': yesNo(d.networkHotplug),
          Username: d.username ?? '—',
          Owner: isFalse(d.isOwner) ? 'shared with you' : 'you',
          Deployable: yesNo(d.deployable),
          Created: d.createdAt ?? '—',
          Updated: d.updatedAt ?? '—',
        });
        if (fmt === 'table') {
          const deployments = d.deployments ?? [];
          console.log('\nDeployments:');
          if (deployments.length === 0) {
            printInfo('Not deployed to any data center. Deploy it with: gpcn custom-image deploy');
            return;
          }
          printOutput(
            'table',
            deployments,
            ['Code', 'Data center', 'State', 'Changed', 'Failure'],
            deploymentRows(deployments),
          );
        }
      } catch (err) {
        handleError(err);
      }
    });

  registerCustomImageUpload(group);

  group
    .command('update <image...>')
    .description('Update custom image metadata')
    .option('--name <name>', 'New display name')
    .option('--description <text>', 'New description')
    .option('--active', 'Make the image available for use')
    .option('--inactive', 'Withdraw the image from use')
    .option('--username <name>', 'Default login username for cloud-init provisioning')
    .option('--uefi', 'Boot as UEFI with secure boot')
    .option('--bios', 'Boot as legacy BIOS')
    .option('--disk-controller <type>', 'Root disk controller of new VMs from this image: virtio or sata')
    .option('--network-adapter <type>', 'Network card of new VMs from this image: virtio or e1000')
    .option('--hotplug <yes|no>', 'Whether VMs from this image support network hotplug')
    .option('--config <type>', 'Provisioning config: cloud-init, none')
    .action(async (imageArgs: string[], opts) => {
      try {
        if (opts.active && opts.inactive) {
          printError('Pass either --active or --inactive, not both.');
          fail();
        }
        if (opts.uefi && opts.bios) {
          printError('Pass either --uefi or --bios, not both.');
          fail();
        }
        if (opts.config && opts.config !== 'cloud-init' && opts.config !== 'none') {
          printError(`Unknown config type '${opts.config}'. Use: cloud-init, none`);
          fail();
        }

        // Fields the bulk endpoint accepts. Anything else is per-image only.
        const bulkSafe: Record<string, unknown> = {};
        if (opts.active) bulkSafe.active = true;
        if (opts.inactive) bulkSafe.active = false;
        if (opts.config) bulkSafe.config = { type: opts.config };
        if (opts.hotplug !== undefined) {
          if (opts.hotplug !== 'yes' && opts.hotplug !== 'no') {
            printError(`--hotplug takes yes or no, not '${opts.hotplug}'.`);
            fail();
          }
          bulkSafe.networkHotplug = opts.hotplug === 'yes';
        }

        const perImage: Record<string, unknown> = { ...bulkSafe, ...hardwareFields(opts) };
        if (opts.name) perImage.name = opts.name;
        if (opts.description) perImage.description = opts.description;
        if (opts.username) perImage.username = opts.username;
        if (opts.uefi) perImage.uefi = true;
        if (opts.bios) perImage.uefi = false;

        if (Object.keys(perImage).length === 0) {
          printError('Nothing to update. Pass at least one field.');
          fail();
        }

        const ids = await Promise.all(imageArgs.map((a) => resolveCustomImageId(a)));
        assertBatchSize(ids, 'custom image');

        if (ids.length === 1) {
          await put(`resource/custom-images/${ids[0]}`, perImage);
          printSuccess('Custom image updated.');
          return;
        }

        // The bulk endpoint only carries operational fields; a name or username
        // applied to several images at once is almost certainly a mistake.
        const perImageOnly = Object.keys(perImage).filter((k) => !(k in bulkSafe));
        if (perImageOnly.length > 0) {
          printError(`Cannot apply ${perImageOnly.join(', ')} to several images at once. Update them one at a time.`);
          fail();
        }

        const res = await post<BulkResponse>('resource/custom-images/bulk/edit', { ids, data: bulkSafe });
        reportBulk(res.data, 'updated', 'custom image');
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('delete <image...>')
    .description('Delete custom images, or cancel an upload still in progress')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the deletion job, when deleting a deployed image')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 1800)
    .action(async (imageArgs: string[], opts) => {
      try {
        const label = imageArgs.length === 1 ? `'${imageArgs[0]}'` : `${imageArgs.length} custom images`;
        await requireConfirm(`Delete ${label}? Deployments in every data center are removed too.`, opts.yes);

        const ids = await Promise.all(imageArgs.map((a) => resolveCustomImageId(a)));
        assertBatchSize(ids, 'custom image');

        if (ids.length === 1) {
          // Answers 202 either way: with a job for a deployed image, and with
          // `data: null` for one removed at once, so there is not always
          // something to wait on.
          const res = await del<Partial<CustomImageDeleteAccepted>>(`resource/custom-images/${ids[0]}`);
          const jobId = res.data?.job?.id;
          if (jobId && opts.wait === true) {
            await waitForJob(jobId, { timeout: opts.timeout });
          } else if (jobId) {
            printSuccess(`Deletion started: job ${jobId}  (use 'gpcn job watch ${jobId}' to track)`);
          } else {
            printSuccess('Custom image deleted.');
          }
          return;
        }

        const res = await post<BulkResponse>('resource/custom-images/bulk/delete', { ids });
        const outcome = reportBulk(res.data, 'deleted', 'custom image');
        // Only an image with deployments starts a delete job. With none, the
        // deletes completed on the request and the line above says so, so
        // there is nothing to wait on and nothing to refuse.
        if (opts.wait === true && outcome.jobs.length > 0) {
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

  registerCustomImageDeploy(group);

  group
    .command('retry <image>')
    .description('Re-run the failed deployment to this data center, as the same job')
    .requiredOption('--datacenter <dc>', 'Data center whose deployment failed')
    .option('--wait', 'Wait for the deployment job')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 1800)
    .action(async (imageArg, opts) => {
      try {
        const [imageId, datacenterId] = await Promise.all([
          resolveCustomImageId(imageArg),
          resolveDatacenterId(opts.datacenter),
        ]);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. A deployment is named by its image and its data center. One
        // a job holds, or one whose deploy did not fail, is refused by the API
        // with its own reason.
        const res = await post<Partial<CustomImageDeploymentAccepted>>(
          `resource/custom-images/${imageId}/deployments/${datacenterId}/retry`,
          {},
        );
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('undeploy <image>')
    .description('Remove a custom image from one data center, keeping it in the others')
    .requiredOption('--datacenter <dc>', 'Data center to remove it from')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the removal job')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 1800)
    .action(async (imageArg, opts) => {
      try {
        await requireConfirm(`Remove '${imageArg}' from data center '${opts.datacenter}'?`, opts.yes);
        const [imageId, datacenterId] = await Promise.all([
          resolveCustomImageId(imageArg),
          resolveDatacenterId(opts.datacenter),
        ]);

        const res = await del<Partial<CustomImageDeploymentAccepted>>(
          `resource/custom-images/${imageId}/deployments/${datacenterId}`,
        );
        const jobId = res.data?.job?.id;
        if (jobId && opts.wait === true) {
          await waitForJob(jobId, { timeout: opts.timeout });
        } else if (jobId) {
          printSuccess(`Removal started: job ${jobId}  (use 'gpcn job watch ${jobId}' to track)`);
        } else if (opts.wait === true) {
          // Asked to wait with nothing to follow, "removed" would report the
          // work finished the moment it was accepted.
          printError('The platform accepted the request without naming a job, so --wait cannot follow it.');
          fail();
        } else {
          printSuccess('Deployment removed.');
        }
      } catch (err) {
        handleError(err);
      }
    });
}
