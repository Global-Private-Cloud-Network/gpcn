// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del, ApiError } from '../api/client.js';
import { handleError, refuse, machineErrorCode, describeApiError } from '../lib/errors.js';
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
import { maybeWait, outcomeLine, waitForJobs } from '../lib/jobs.js';
import { pollUntil } from '../lib/poll.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { resolveDatacenterId } from '../lib/resolveCatalog.js';
import { resolveResourceGroupId } from '../lib/resolveIdentity.js';
import { fail, CliExit } from '../lib/exit.js';
import { Vpc, resolveVpcId, errorDetails, VpcChildCounts, describeChildCounts, VPC_WAIT_TIMEOUT } from '../lib/vpc.js';
import { registerVpcNsgs } from './vpcnsg.js';
import { registerVpcPublicIps } from './vpcpublicip.js';
import { registerVpcVpn } from './vpcvpn.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import type { VpcAccepted } from '../api/contract.js';
import { registerVpcSubnets } from './vpcsubnet.js';

/**
 * Waits for whatever is still running inside a VPC to finish.
 *
 * Removing the last of something starts work that returns no job, and the VPC
 * refuses deletion until it finishes. The VPC's own detail carries the answer:
 * `deletion.allowed` is the platform's verdict on whether it would accept a
 * delete right now, so this waits on that rather than inferring it.
 */
async function waitForTeardown(vpcId: string, timeoutSeconds: number): Promise<boolean> {
  // Through the shared loop, which retries the way the job waits do. A bare
  // read abandons the whole delete on one transient failure — a 503 or a
  // dropped connection during a teardown that is proceeding normally — and
  // the error surfaces from the middle of a wait rather than as a refusal.
  const settled = await pollUntil(
    () => get<Vpc>(`resource/vpcs/${vpcId}`),
    (res) => res.data?.deletion?.allowed === true,
    { intervalMs: 5000, deadline: Date.now() + timeoutSeconds * 1000 },
  );
  return settled !== undefined;
}

/**
 * Follows the teardown job a delete starts, and says what actually happened.
 *
 * The endpoint answers 202: the VPC moves to `deleting` and a teardown job is
 * started, so the VPC is still there, still listed, and its name still
 * reserved when the request returns. Reporting "deleted" on that acknowledgment
 * calls a teardown still running — and one that fails outright — a finished
 * deletion, with no job id to follow it up with.
 *
 * `waitForJobs` rather than the throwing waits: a failed teardown here must
 * return false so a bulk delete reports the rest, and a throw inside the
 * caller's try lands in its VPC_NOT_EMPTY catch, which would relay a teardown
 * failure as an exit code with the reason lost.
 */
async function finishVpcDelete(
  jobId: string | undefined,
  name: string,
  wait: boolean,
  timeoutSeconds: number,
): Promise<boolean> {
  if (!jobId) {
    // Asked to wait, refused for the reason given on maybeWait: reporting the
    // start would read as a clean run with nothing followed. The refusal is
    // reported for this VPC rather than ending the batch, and the command
    // exits non-zero once the rest have been tried.
    if (wait) {
      printError('The platform accepted the request without naming a job, so --wait cannot follow it.');
      return false;
    }
    // No job to follow: the VPC is `deleting` and there is no job id to watch
    // it by. Say what was actually established.
    printSuccess(`Deletion started for VPC ${name}.`);
    return true;
  }
  if (!wait) {
    printSuccess(`Deletion started for VPC ${name}.`);
    // Prints the id and the `gpcn job watch` hint, which is the only way to
    // follow this up.
    await maybeWait(jobId, false, timeoutSeconds);
    return true;
  }
  let outcome;
  try {
    [outcome] = await waitForJobs([jobId], { timeout: timeoutSeconds });
  } catch (err) {
    // A CliExit is the command ending itself, not this VPC refusing, so it
    // goes back up rather than being counted against one name and retried
    // against the next.
    if (err instanceof CliExit) throw err;
    // waitForJobs does not throw for a job that failed, but it does rethrow a
    // poll error it cannot retry — 401, 403, 404, 422. This is called outside
    // deleteVpc's try, so that throw is caught here rather than escaping the
    // per-VPC boundary and the delete loop with it: a key whose token expires
    // during the first VPC's teardown wait must not leave the second and
    // third never sent a DELETE at all.
    printError(`VPC ${name}: could not follow the teardown job: ${describeApiError(err)}`);
    return false;
  }
  if (!outcome.ok) {
    printError(outcomeLine(`VPC ${name} teardown`, outcome));
    return false;
  }
  printSuccess(`VPC ${name} deleted.`);
  return true;
}

/**
 * Deletes one VPC, explaining a refusal rather than just relaying it.
 * Returns whether the VPC is gone; never throws for a refusal.
 */
async function deleteVpc(vpcId: string, name: string, wait: boolean, timeoutSeconds: number): Promise<boolean> {
  let accepted = false;
  let jobId: string | undefined;
  try {
    jobId = (await del<Partial<VpcAccepted>>(`resource/vpcs/${vpcId}`)).data?.job?.id;
    accepted = true;
  } catch (err) {
    // The command ending itself, not this VPC refusing.
    if (err instanceof CliExit) throw err;
    if (machineErrorCode(err instanceof ApiError ? err.details : undefined) !== 'VPC_NOT_EMPTY') {
      // The refusal keeps the batch going, so it cannot end through
      // `handleError`, and the lines `handleError` would print go here.
      refuse(`VPC ${name}`, err);
      return false;
    }
    // The 409's census of what is still holding the VPC: the four counts the
    // API sends, phrased by the one renderer both this and
    // `vpc get`'s pre-flight use. Reading a key the wire does not send fails
    // silently — `undefined` is simply never printed.
    //
    // `nsgs` is already only the caller's own groups. The API sorts a VPC's
    // children into what you can act on now, what you must wait for, and
    // what goes with the delete, and the VPC's own default group is in that
    // last set, never a blocker.
    const blockers = (errorDetails(err) as { blockers?: VpcChildCounts } | undefined)?.blockers ?? {};
    const remaining = describeChildCounts(blockers);
    if (remaining) {
      printError(`VPC ${name} still has ${remaining}. Remove them first.`);
      return false;
    }
    // Nothing the caller can remove is left, so what the VPC is still holding
    // is work the platform has not finished: a child deletion accepted moments
    // ago and not yet settled.
    //
    // Removing the last subnet does not start a teardown of the VPC. A VPC
    // whose only subnet has gone stays `active` and is deleted in its own
    // right, which is why this path cannot assume one is already running.
    if (!wait) {
      printError(`VPC ${name} is still finishing earlier work. Retry shortly, or pass --wait.`);
      return false;
    }
  }

  // The delete was accepted: the row is at `deleting` and the teardown job is
  // running. Outside the try, so a failed teardown is reported as one rather
  // than falling into the VPC_NOT_EMPTY catch above.
  if (accepted) return finishVpcDelete(jobId, name, wait, timeoutSeconds);

  printInfo(`Waiting for VPC ${name} to finish tearing down...`);
  // The remainder, not the whole budget again. Both legs of this path share
  // the one --timeout, so the flag names the real worst case; a full budget
  // for each leg would double it, to an hour and forty minutes at the
  // 50-minute default.
  const started = Date.now();
  let retryJobId: string | undefined;
  try {
    if (!(await waitForTeardown(vpcId, timeoutSeconds))) {
      printError(`VPC ${name} was still tearing down after ${timeoutSeconds}s.`);
      return false;
    }
    retryJobId = (await del<Partial<VpcAccepted>>(`resource/vpcs/${vpcId}`)).data?.job?.id;
  } catch (err) {
    if (err instanceof CliExit) throw err;
    // The same lines as the first refusal above, so a VPC busy on the retry
    // is diagnosed the same way.
    refuse(`VPC ${name}`, err);
    return false;
  }
  const budgetLeft = Math.max(0, timeoutSeconds - (Date.now() - started) / 1000);
  return finishVpcDelete(retryJobId, name, wait, budgetLeft);
}

export function registerVpc(program: Command): void {
  const vpc = program.command('vpc').description('VPC networking: private address spaces, subnets and security groups');

  vpc
    .command('list')
    .description('List VPCs, filtered by data center or status. A VPC lives in exactly one data center')
    .option('--datacenter <dc>', 'Only VPCs in this data center')
    .option('--status <status>', 'Filter by status: creating, active, failed or deleting')
    .option('--search <query>', 'Search by name')
    .option('--sort <field>', 'Sort field: name, cidr or createdAt, e.g. name:asc')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await getPageOrAll<Vpc>(
          'resource/vpcs',
          {
            datacenterId: opts.datacenter ? await resolveDatacenterId(opts.datacenter) : undefined,
            // Flat, not nested under filter[...]: this listing takes a flat
            // key, unlike the resource endpoints.
            status: opts.status,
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
          ['ID', 'Name', 'CIDR', 'Data center', 'Status', 'Subnets', 'Resource Group', 'Created'],
          items.map((v) => [
            v.id ?? '—',
            v.name ?? '—',
            v.cidr ?? '—',
            v.datacenter?.code ?? v.datacenter?.name ?? '—',
            v.failureReason ? `${v.status ?? '—'} (${v.failureReason})` : (v.status ?? '—'),
            v.subnetCount ?? '—',
            v.resourceGroupName ?? v.resourceGroupId ?? '—',
            v.createdAt ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'VPCs');
      } catch (err) {
        handleError(err);
      }
    });

  vpc
    .command('get <vpc>')
    .description('Show a VPC, its data center and its addressing')
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const res = await get<Vpc>(`resource/vpcs/${vpcId}`);
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        printRecord(fmt, d, {
          ID: d.id ?? '—',
          Name: d.name ?? '—',
          Description: d.description ?? '—',
          CIDR: d.cidr ?? '—',
          'Data center': d.datacenter?.code ?? d.datacenter?.name ?? '—',
          Status: d.failureReason ? `${d.status ?? '—'} (${d.failureReason})` : (d.status ?? '—'),
          'Held by': heldByText(d.heldBy),
          'Egress IP': d.egressIp ?? '—',
          DNS: (d.dnsNameservers ?? []).join(', ') || '—',
          'Resource Group': d.resourceGroupName ?? d.resourceGroupId ?? '—',
          Subnets: d.subnetCount ?? '—',
          'Security Groups': d.nsgCount ?? '—',
          'Public IPs': d.publicIpCount ?? '—',
          Created: d.createdAt ?? '—',
        });
        if (fmt === 'table') {
          // The verdict's three sets are counts by child kind, not lists of
          // names. Read as arrays, `.length` is undefined on every one of them
          // and `undefined > 0` is false, so this section never prints — the
          // one pre-flight answer to "why will a delete be refused" shows
          // nothing at all.
          const verdict = d.deletion;
          const blocked = describeChildCounts(verdict?.blockers);
          const inFlight = describeChildCounts(verdict?.inFlight);
          // A refusal with every count at zero is the VPC's own status refusing:
          // a job owns it. Saying nothing there would leave the same gap.
          const busy = verdict?.allowed === false && !blocked && !inFlight;
          if (blocked || inFlight || busy) {
            console.log('\nDeletion:');
            if (blocked) console.log(`  blocked by  ${blocked}`);
            if (inFlight) console.log(`  in flight   ${inFlight}`);
            if (busy) console.log('  blocked by  work already running on this VPC');
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  vpc
    .command('create')
    .description('Create a VPC in one data center')
    .requiredOption('--name <name>', 'VPC name, unique within this data center')
    .requiredOption('--cidr <cidr>', 'Private address range, /16 to /24 within 10/8, 172.16/12 or 192.168/16')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name. A VPC lives in exactly one')
    .option('--description <text>', 'Description')
    .option(
      '--dns <addresses>',
      'One or two DNS resolvers, comma-separated. Set only at creation and never changed afterwards',
    )
    .option('--resource-group <group>', 'Resource group ID or name')
    .option('--allow-overlap', 'Create it even if its range overlaps another VPC of yours')
    .option('--wait', 'Wait for the VPC to finish building')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const body: Record<string, unknown> = {
          name: opts.name,
          cidr: opts.cidr,
          datacenterId: await resolveDatacenterId(opts.datacenter),
        };
        if (opts.description) body.description = opts.description;
        if (opts.dns) {
          // Create-only on the API: there is no `vpc update --dns`, because a
          // VPC's resolvers cannot be changed once it exists. Refused here
          // rather than relayed, so a third address fails before the VPC is
          // built with the wrong two.
          const servers = String(opts.dns)
            .split(',')
            .map((s) => s.trim())
            .filter((s) => s.length > 0);
          if (servers.length === 0 || servers.length > 2) {
            printError(`--dns takes one or two addresses, not ${servers.length}.`);
            fail();
          }
          if (servers.length === 2 && servers[0] === servers[1]) {
            printError('--dns addresses must differ from each other.');
            fail();
          }
          body.dnsNameservers = servers;
        }
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);
        if (opts.allowOverlap) body.acknowledgeOverlap = true;

        let res;
        try {
          res = await post<Partial<VpcAccepted>>('resource/vpcs', body);
        } catch (err) {
          if (machineErrorCode(err instanceof ApiError ? err.details : undefined) === 'VPC_CIDR_OVERLAP_UNCONFIRMED') {
            // The API asks for a flag the caller cannot type. Name the one they can.
            const details = errorDetails(err) as
              { overlapping?: { name?: string; cidr?: string }[]; hiddenOverlapCount?: number } | undefined;
            const shown = details?.overlapping ?? [];
            const hidden = details?.hiddenOverlapCount ?? 0;
            // Not "of yours": the API counts overlaps the caller cannot see,
            // outside their resource groups, and a message promising a list it
            // then prints nothing for reads as a broken command rather than as
            // a permission boundary.
            printError(`${opts.cidr} overlaps ${shown.length === 1 ? 'an existing VPC' : 'existing VPCs'}:`);
            for (const v of shown) console.error(`  ${v.name ?? '—'}  ${v.cidr ?? '—'}`);
            if (hidden > 0) console.error(`  ${hidden} VPC(s) outside your resource groups`);
            console.error(
              'Overlapping VPCs can never be connected to each other. Pass --allow-overlap to create it anyway.',
            );
            fail();
          }
          throw err;
        }

        const created = res.data ?? {};
        const d: Partial<NonNullable<VpcAccepted['resource']>> = created.resource ?? {};
        const fmt = opts.output as OutputFormat;
        // A 202: the row exists at status `creating` and a job is building it.
        // Saying "created." on that acknowledgment would be a claim the API
        // has not made, so it says "building", and `--wait` waits for the real
        // thing.
        //
        // The id goes out before the wait. A failed create job throws from
        // inside maybeWait, so printing it afterwards would mean the one moment
        // the caller needs the id — to clean up a build that did not finish —
        // is the one moment it is never shown.
        if (fmt === 'table') {
          printInfo(`VPC '${d.name ?? opts.name}' is building.`);
          printInfo(`ID: ${d.id ?? '—'}`);
        }
        await maybeWait(created.job?.id, opts.wait === true, opts.timeout, fmt !== 'table');
        // The five creates — this one, subnet, nsg, public-ip and
        // l2-segment — agree on the wire: each answers its job under `job`
        // and the row it wrote under `resource`. `vpcId` stays beside the
        // body as well, so a script that reads `vpcId` keeps finding it.
        printWriteResult(fmt, { ...created, vpcId: d.id ?? null }, () => {
          if (opts.wait === true) printSuccess(`VPC '${d.name ?? opts.name}' created.`);
          printInfo(`Next: gpcn vpc subnet create ${d.id ?? '<vpc>'} --name <name>`);
        });
      } catch (err) {
        handleError(err);
      }
    });

  vpc
    .command('retry <vpc>')
    .description("Re-run this VPC's failed create, as the same job")
    .option('--wait', 'Wait for the VPC to finish building')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for. A VPC a
        // job holds, or one whose create did not fail, is refused by the API
        // with its own reason.
        const res = await post<Partial<VpcAccepted>>(`resource/vpcs/${vpcId}/retry`, {});
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vpc
    .command('update <vpc>')
    .description('Rename a VPC, change its description, or move it between resource groups')
    .option('--name <name>', 'New name')
    .option('--description <text>', "New description, or 'none' to clear it")
    .option('--resource-group <group>', "Resource group ID or name, or 'none' to unassign")
    .action(async (vpcArg, opts) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.name) body.name = opts.name;
        if (opts.description !== undefined) body.description = opts.description === 'none' ? null : opts.description;
        if (opts.resourceGroup !== undefined) {
          body.resourceGroupId =
            opts.resourceGroup === 'none' ? null : await resolveResourceGroupId(opts.resourceGroup);
        }
        if (Object.keys(body).length === 0) {
          printError('Nothing to update. Pass --name, --description or --resource-group.');
          fail();
        }
        const vpcId = await resolveVpcId(vpcArg);
        await put(`resource/vpcs/${vpcId}`, body);
        printSuccess(`VPC ${vpcArg} updated.`);
      } catch (err) {
        handleError(err);
      }
    });

  vpc
    .command('delete <vpc...>')
    .description('Delete one or more empty VPCs')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the teardown to finish, including an earlier one still running')
    .option(
      '--timeout <seconds>',
      "How long --wait waits in total: an earlier teardown still running, then the delete's own job",
      parseTimeoutSeconds,
      VPC_WAIT_TIMEOUT,
    )
    .action(async (vpcArgs: string[], opts) => {
      try {
        const label = bulkLabel('VPC', 'VPCs', vpcArgs);
        await requireConfirm(`Delete ${label}? This cannot be undone.`, opts.yes);
        const ids = await Promise.all(vpcArgs.map((a) => resolveVpcId(a)));

        // No bulk endpoint, so one at a time, and a refusal of one does not
        // stop the others. Deletion is asynchronous: the endpoint starts a
        // teardown job, which is what --wait follows.
        //
        // Serial with --wait, which costs wall-clock: N VPCs take up to N
        // times --timeout where the platform would tear them down at once.
        // Accepting every delete first and waiting on the jobs together would
        // fix that, but the VPC_NOT_EMPTY path waits for an earlier teardown
        // before it can send its own DELETE, so the two phases do not
        // separate cleanly, and concurrent waits would fight over one
        // spinner. Left serial deliberately.
        let failed = 0;
        for (const [i, vpcId] of ids.entries()) {
          const deleted = await deleteVpc(vpcId, vpcArgs[i], opts.wait === true, opts.timeout);
          if (!deleted) failed++;
        }
        if (failed > 0) fail();
      } catch (err) {
        handleError(err);
      }
    });

  registerVpcSubnets(vpc);
  registerVpcNsgs(vpc);
  registerVpcPublicIps(vpc);
  registerVpcVpn(vpc);
}
