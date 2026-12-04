// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The deployment commands of `gpcn custom-image`: deploy a staged image to
// data centers, and list where it is deployed.

import { Command } from 'commander';
import { get, post } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { printOutput, printSuccess, printError, printInfo, printWarn, type OutputFormat } from '../lib/output.js';
import { resolveCustomImageId, resolveDatacenterId } from '../lib/resolveCatalog.js';
import { waitForJobs, outcomeLine } from '../lib/jobs.js';
import { fail } from '../lib/exit.js';
import { parseTimeoutSeconds, outputOption, collectList } from '../lib/options.js';
import type { CustomImageDeployAccepted, CustomImageDeployment } from '../api/contract.js';

export function deploymentRows(deployments: Partial<CustomImageDeployment>[]): (string | number)[][] {
  return deployments.map((d) => [
    d.datacenterCode ?? d.datacenterId ?? '—',
    d.datacenterName ?? '—',
    d.state ?? '—',
    d.stateChangedAt ?? '—',
    d.failureReason ?? '—',
  ]);
}

export function registerCustomImageDeploy(group: Command): void {
  group
    .command('deploy <image>')
    .description('Deploy a staged image to one or more data centers')
    // No default, so commander still refuses a missing --datacenter itself.
    .requiredOption('--datacenter <dc>', 'Data center (repeatable, or comma-separated)', collectList)
    .option('--wait', 'Wait for the deployment jobs')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 1800)
    .action(async (imageArg, opts) => {
      try {
        // `--datacenter ,` passes commander's check and names no data center.
        if ((opts.datacenter as string[]).length === 0) {
          printError('--datacenter names no data center: give at least one data center ID, code or name.');
          fail();
        }
        const imageId = await resolveCustomImageId(imageArg);
        await deployImage(imageId, opts.datacenter, { wait: opts.wait === true, timeout: opts.timeout });
      } catch (err) {
        handleError(err);
      }
    });

  group
    .command('deployments <image>')
    .description('List the data centers a custom image is deployed to')
    .addOption(outputOption())
    .action(async (imageArg, opts) => {
      try {
        const imageId = await resolveCustomImageId(imageArg);
        const res = await get<Partial<CustomImageDeployment>[]>(`resource/custom-images/${imageId}/deployments`);
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;

        if (fmt === 'table' && items.length === 0) {
          printInfo('Not deployed to any data center.');
          return;
        }
        printOutput(fmt, res.data, ['Code', 'Data center', 'State', 'Changed', 'Failure'], deploymentRows(items));
      } catch (err) {
        handleError(err);
      }
    });
}

/** Deploys one image to several datacenters and optionally waits for the jobs. */
export async function deployImage(
  imageId: string,
  datacenters: string[],
  opts: { wait: boolean; timeout: number; quiet?: boolean },
): Promise<{ datacenterId: string; jobId: string }[]> {
  // `quiet` silences the progress prose only. Warnings and failures still
  // speak, because those go to stderr and never sit inside the document.
  const quiet = opts.quiet === true;
  const resolved = await Promise.all(datacenters.map(async (d) => ({ label: d, id: await resolveDatacenterId(d) })));
  // The API answers with ids; report back the name the user actually typed.
  const labelFor = (id: string) => resolved.find((r) => r.id === id)?.label ?? id;
  const datacenterIds = resolved.map((r) => r.id);

  const res = await post<CustomImageDeployAccepted>(`resource/custom-images/${imageId}/deployments`, { datacenterIds });
  const jobs = res.data?.jobs ?? [];
  const failures = res.data?.failures ?? [];

  for (const j of jobs) {
    if (!quiet) printSuccess(`Deploying to ${labelFor(j.resource.datacenterId)}: job ${j.job.id}`);
  }
  // Each datacenter is started independently, so some can start while
  // others fail. Reporting only the jobs would hide the rest.
  if (failures.length > 0) {
    printWarn(`${failures.length} data center(s) could not be started:`);
    for (const f of failures) console.error(`  ${labelFor(f.datacenterId)}  ${f.reason}`);
  }

  if (opts.wait && jobs.length > 0) {
    // The deploy job holds the deployment through the transfer and ends with
    // it, so following the job is following the registration; the
    // deployment's own state says the same thing and `custom-image
    // deployments` lists it.
    const datacenterIdOf = new Map(jobs.map((j) => [j.job.id, j.resource.datacenterId]));
    const outcomes = await waitForJobs(
      jobs.map((j) => j.job.id),
      { timeout: opts.timeout, quiet },
    );
    const failed = outcomes.filter((o) => !o.ok);
    for (const outcome of failed) {
      printError(outcomeLine(`Deploying to ${labelFor(datacenterIdOf.get(outcome.jobId) ?? outcome.jobId)}`, outcome));
    }
    if (failed.length > 0) fail();
  } else if (jobs.length > 0 && !quiet) {
    printInfo(`Track progress with: gpcn custom-image deployments ${imageId}`);
  }

  if (failures.length > 0) fail();
  return jobs.map((j) => ({ datacenterId: j.resource.datacenterId, jobId: j.job.id }));
}
