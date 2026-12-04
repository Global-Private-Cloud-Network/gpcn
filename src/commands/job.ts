// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import { printOutput, printSuccess, printError, type OutputFormat, printRecord } from '../lib/output.js';
import { Job, waitForJob, watchJob } from '../lib/jobs.js';
import { fail } from '../lib/exit.js';
import { toIsoDatetime } from '../lib/when.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';

/** The resource types a job can act on, exactly as the API spells them. */
const JOB_RESOURCE_TYPES = [
  'virtual_machine',
  'gpu_vm',
  'volume',
  'custom_image',
  'custom_image_deployment',
  'vpc',
  'vpc_subnet',
  'vpc_nsg',
  'vpc_public_ip',
  'l2_segment',
  'vpc_vpn_connection',
  'vpc_vpn_gateway',
];

export function registerJob(program: Command): void {
  const job = program.command('job').description('Async job status tracking');

  job
    .command('list')
    .description('List the jobs you can see, newest first: those still running, or those that ended after a time')
    .option('--live', 'Only jobs that have not ended')
    .option('--mine', 'Only jobs you started')
    .option(
      '--completed-after <when>',
      'Only jobs that ended after this: an ISO-8601 datetime with an offset, or YYYY-MM-DD (midnight UTC)',
    )
    .option('--resource-type <type>', `Only jobs on one kind of resource: ${JOB_RESOURCE_TYPES.join(', ')}`)
    .option('--resource-id <uuid>', 'Only jobs on this resource')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // The API answers both together with a validation error. Refused here
        // first, in the terms of the flags rather than its field names.
        if (opts.live && opts.completedAfter) {
          printError('Pass --live or --completed-after, not both.');
          fail();
        }
        // Flat query keys, not the nested `filter[...]` the resource lists
        // take: this endpoint names its filters at the top level and refuses
        // any key it does not know.
        const res = await getPageOrAll<Job>(
          'resource/jobs',
          {
            // Sent as the string the API's enum accepts, not as a boolean.
            live: opts.live === true ? 'true' : undefined,
            mine: opts.mine === true ? 'true' : undefined,
            // The API wants an offset on this one, so a bare date is taken as
            // the start of that day in UTC.
            completedAfter: opts.completedAfter ? toIsoDatetime(opts.completedAfter) : undefined,
            resourceType: opts.resourceType,
            resourceId: opts.resourceId,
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
          ['ID', 'Resource', 'Type', 'Operation', 'Stage', 'Outcome', 'Progress', 'Created'],
          items.map((j) => [
            j.id ?? '—',
            j.resourceName ?? j.resourceId ?? '—',
            j.resourceType ?? '—',
            j.operation ?? '—',
            j.stage ?? '—',
            // Null until the job has ended, so a dash here means still running.
            j.outcome ?? '—',
            `${j.progress ?? 0}%`,
            j.createdAt ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'jobs');
      } catch (err) {
        handleError(err);
      }
    });

  job
    .command('get <job-id>')
    .description('Get the current status of a job')
    .addOption(outputOption())
    .action(async (jobId, opts) => {
      try {
        // The single-job read, so an id that does not exist, or a job you
        // cannot see, is refused in the API's own words.
        const res = await get<Job>(`resource/jobs/${jobId}`);
        const status = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        printRecord(fmt, status, {
          'Job ID': status.id ?? jobId,
          Resource: status.resourceName ?? status.resourceId ?? '—',
          Type: status.resourceType ?? '—',
          Operation: status.operation ?? '—',
          Stage: status.stage ?? '—',
          // Null until the job has ended, so a dash here means still running.
          Outcome: status.outcome ?? '—',
          Progress: `${status.progress ?? 0}%`,
          Message: status.message ?? '—',
          'Failure reason': status.failureReason ?? '—',
          Retryable: status.retryable ? 'Yes' : 'No',
          Created: status.createdAt ?? '—',
          Started: status.startedAt ?? '—',
          Completed: status.completedAt ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  job
    .command('wait <job-id>')
    .description('Wait for a job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .option('--quiet', 'Suppress spinner output')
    .action(async (jobId, opts) => {
      try {
        // waitForJob throws on every ending but success, with the line that
        // says how it ended, so reaching the next line means it succeeded.
        await waitForJob(jobId, {
          timeout: opts.timeout,
          quiet: opts.quiet,
        });
        printSuccess(`Job ${jobId} completed successfully.`);
      } catch (err) {
        handleError(err);
      }
    });

  job
    .command('watch <job-id>')
    .description('Watch a job until completion and print final status')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (jobId, opts) => {
      try {
        await watchJob(jobId, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });
}
