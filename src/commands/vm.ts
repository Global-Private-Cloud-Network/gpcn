// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del } from '../api/client.js';
import { handleError, refuse } from '../lib/errors.js';
import { getPageOrAll, printPageFooter } from '../lib/paginate.js';
import { registerResourceEvents } from '../lib/events.js';
import { printOutput, printSuccess, printError, printInfo, type OutputFormat, printRecord } from '../lib/output.js';
import { maybeWait, maybeWaitAll, collectJobIds } from '../lib/jobs.js';
import { waitForCreatedVms, waitForPowerState } from '../lib/vmReady.js';
import { readSecretOption } from '../lib/secretInput.js';
import { readTextFile } from '../lib/textFile.js';
import { requireConfirm, bulkLabel } from '../lib/confirm.js';
import { isUuid } from '../lib/resolve.js';
import { resolveDatacenterId, resolveImageId, resolveVmSkuId } from '../lib/resolveCatalog.js';
import { resolveResourceGroupId } from '../lib/resolveIdentity.js';
import { resolveVmId, resolveSshKeyId } from '../lib/resolveCompute.js';
import { fail, CliExit } from '../lib/exit.js';
import { reportBulk, assertBatchSize, BulkResponse } from '../lib/bulk.js';
import { isTrue, yesNo } from '../lib/flags.js';
import { resolveVpcId, resolvePublicIpId } from '../lib/vpc.js';
import { parseTimeoutSeconds, positiveInt, outputOption } from '../lib/options.js';
import { heldByText } from '../lib/held.js';
import type { VmAccepted, VmCreateAccepted, VmDetail, VmListRow, VmNic, VolumeListRow } from '../api/contract.js';
import { registerVmRescue } from './vmrescue.js';
import { registerVmNetwork } from './vmnetwork.js';
import { datacenterIdOf, nicNetwork, resolveSubnetArg } from '../lib/vm.js';

/** The API's limits, in bytes of UTF-8. */
const FIRST_BOOT_SCRIPT_MAX_BYTES = 8192;
const USER_DATA_MAX_BYTES = 16384;

export function registerVm(program: Command): void {
  const vm = program.command('vm').description('Virtual machine lifecycle and operations');

  vm.command('list')
    .description('List virtual machines, filtered by data center, status, image, VPC or resource group')
    .option('--search <query>', 'Search VMs by name')
    .option('--datacenter <dc>', 'Only VMs in this data center')
    .option('--image <name>', 'Filter by image name')
    .option('--resource-group <group>', 'Filter by resource group ID or name')
    .option('--vpc <vpc>', 'Only VMs with an interface in this VPC')
    .option('--status <status>', 'Filter by status (comma-separated, e.g. Running,Stopped)')
    .option('--sort <field>', 'Sort field (e.g. createdAt:desc)')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const datacenterId = opts.datacenter ? await resolveDatacenterId(opts.datacenter) : undefined;
        const vpcId = opts.vpc ? await resolveVpcId(opts.vpc) : undefined;
        const res = await getPageOrAll<Partial<VmListRow>>(
          'resource/virtual-machines',
          {
            search: opts.search,
            sort: opts.sort,
            page: opts.page,
            limit: opts.limit,
            filter: {
              datacenterId,
              imageName: opts.image,
              resourceGroupId: opts.resourceGroup ? await resolveResourceGroupId(opts.resourceGroup) : undefined,
              vpcId,
              // The listing does take a status filter, so the flag is offered:
              // without it, anyone wanting one has to fetch every page and
              // filter the JSON themselves.
              status: opts.status,
            },
          },
          opts.all === true,
        );
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['ID', 'Name', 'Status', 'Data center', 'Configuration', 'Private IP', 'Public IP'],
          items.map((v) => [
            v.id ?? '—',
            v.name ?? '—',
            v.status ?? '—',
            v.datacenter?.name ?? '—',
            v.configuration?.name ?? v.configuration?.code ?? '—',
            v.primaryPrivateIp ?? '—',
            v.primaryPublicIp ?? '—',
          ]),
        );
        printPageFooter(fmt, items.length, res.meta, 'VMs');
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('get <vm>')
    .description('Get VM details by ID or name')
    .addOption(outputOption())
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        const [res, nicsRes, volsRes] = await Promise.all([
          get<VmDetail>(`resource/virtual-machines/${vmId}`),
          get<Partial<VmNic>[]>(`resource/virtual-machines/${vmId}/network-interfaces`).catch(() => ({
            data: [] as Partial<VmNic>[],
          })),
          get<Partial<VolumeListRow>[]>(`resource/volumes`, { filter: { virtualMachineId: vmId } }).catch(() => ({
            data: [] as Partial<VolumeListRow>[],
          })),
        ]);
        const d: Partial<VmDetail> = res.data ?? {};
        const nics: Partial<VmNic>[] = Array.isArray(nicsRes.data) ? nicsRes.data : [];
        const volumes: Partial<VolumeListRow>[] = Array.isArray(volsRes.data) ? volsRes.data : [];
        // .at(0), not [0]: on an empty list it is typed undefined as well as
        // being undefined, so the guards below stay type-honest.
        const primaryNic = nics.find((n) => isTrue(n.isPrimary)) ?? nics.at(0);

        const cfg = d.configuration;

        const datacenterLabel = d.datacenter?.name ?? '—';
        const configurationLabel = cfg?.name ?? cfg?.code ?? '—';
        const cpu = cfg?.cpu;
        const ramGb = cfg?.ram;
        const storage = cfg?.disk;
        const publicIp = primaryNic?.publicIp ?? '—';
        const privateIp = primaryNic?.privateIp ?? '—';

        const fmt = opts.output as OutputFormat;
        printRecord(
          fmt,
          { ...d, networkInterfaces: nics, volumes },
          {
            ID: d.id ?? '—',
            Name: d.name ?? '—',
            Status: d.status ?? '—',
            'Failure reason': d.failureReason ?? '—',
            'Held by': heldByText(d.heldBy),
            'Data center': datacenterLabel,
            Configuration: configurationLabel,
            Image: d.image ?? '—',
            'Public IP': publicIp,
            'Private IP': privateIp,
            CPU: cpu ? `${cpu} vCPU` : '—',
            RAM: ramGb ? `${ramGb} GB` : '—',
            Storage: storage ? `${storage} GB` : '—',
            Created: d.createdAt ?? '—',
          },
        );
        if (fmt === 'table') {
          if (nics.length > 0) {
            console.log('\nNetwork Interfaces:');
            printOutput(
              'table',
              nics,
              ['ID', 'Kind', 'Network', 'Private IP', 'Public IP', 'Primary'],
              nics.map((n) => {
                const { kind, network } = nicNetwork(n);
                return [n.id ?? '—', kind, network, n.privateIp ?? '—', n.publicIp ?? '—', yesNo(n.isPrimary)];
              }),
            );
          }

          if (volumes.length > 0) {
            console.log('\nAttached Volumes:');
            printOutput(
              'table',
              volumes,
              ['ID', 'Name', 'Status', 'Size', 'Type', 'Device'],
              volumes.map((v) => [
                v.id ?? '—',
                v.name ?? '—',
                v.status ?? '—',
                v.sizeGb ? `${v.sizeGb} GB` : '—',
                v.volumeType?.name ?? '—',
                v.deviceName ?? '—',
              ]),
            );
          }
        }
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('update <vm>')
    .description('Rename a VM or change its SSH key, username or resource group')
    .option('--name <name>', 'New name')
    .option('--ssh-key <key>', 'SSH key ID or name; "none" detaches the current key')
    .option('--username <username>', 'Login username')
    .option('--resource-group <group>', 'Resource group ID or name; "none" removes it from its group')
    .action(async (vmArg, opts) => {
      try {
        const body: Record<string, unknown> = {};
        if (opts.name) body.name = opts.name;
        if (opts.username) body.username = opts.username;
        if (opts.resourceGroup) {
          body.resourceGroupId =
            String(opts.resourceGroup).toLowerCase() === 'none'
              ? null
              : await resolveResourceGroupId(opts.resourceGroup);
        }
        if (opts.sshKey) {
          body.sshKeyId = String(opts.sshKey).toLowerCase() === 'none' ? null : await resolveSshKeyId(opts.sshKey);
        }

        // The API body is strict, so an empty update is a 400 rather than a no-op.
        if (Object.keys(body).length === 0) {
          printError('Nothing to update. Pass at least one of --name, --ssh-key, --username or --resource-group.');
          fail();
        }

        const vmId = await resolveVmId(vmArg);
        await put(`resource/virtual-machines/${vmId}`, body);
        printSuccess(`VM updated: ${Object.keys(body).join(', ')}`);
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('create')
    .description('Create a new virtual machine')
    .requiredOption('--name <name>', 'VM name')
    .requiredOption('--datacenter <dc>', 'Data center ID, code or name')
    .requiredOption('--image <image>', 'Operating system image ID or name (see: gpcn inventory images)')
    .requiredOption('--size <size>', 'VM size: SKU ID, SKU code or display name')
    .option('--hostname <hostname>', 'Guest hostname (derived from --name when omitted)')
    .requiredOption('--subnet <subnet>', 'VPC subnet ID, or its name together with --vpc')
    .option('--vpc <vpc>', 'VPC ID or name, to find --subnet or --held-ip by name')
    .option('--resource-group <group>', 'Resource group ID or name to place the VM in')
    .option('--ssh-key <key>', 'SSH key ID or name (implies --auth-method ssh-key)')
    .option(
      '--password [password]',
      'Root password (implies --auth-method password). Given with no value, prompts for it without echo',
    )
    .option('--password-file <path>', 'Read the root password from the first line of a file')
    .option('--username <username>', 'Login username')
    .option('--auth-method <method>', 'Authentication method: ssh-key, password or custom')
    .option(
      '--first-boot-script-file <path>',
      'Run the script in this file once at the end of first boot (up to 8192 bytes)',
    )
    .option(
      '--user-data-file <path>',
      "Send this file as user data in place of the platform's setup (implies --auth-method custom, up to 16384 bytes)",
    )
    .option('--public-ip', 'Give the VM a new public IP')
    .option('--held-ip <address>', 'Attach a public IP the VPC already holds, by address or ID')
    .option('--count <n>', 'Number of VMs to create (1-10)', positiveInt('count'), 1)
    .option('--wait', 'Wait until the VM is Running, not only until its job completes')
    .option('--timeout <seconds>', 'Wait timeout in seconds, covering the job and the build', parseTimeoutSeconds, 900)
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        // The API enforces all of these too, but in terms of its field names —
        // subnetId, publicIpId — which are not the flags typed here.
        if (opts.publicIp && opts.heldIp) {
          printError('Pass either --public-ip (a new address) or --held-ip (one the VPC holds), not both.');
          fail();
        }
        const scriptFile: string | undefined = opts.firstBootScriptFile;
        const userDataFile: string | undefined = opts.userDataFile;
        if (scriptFile !== undefined && userDataFile !== undefined) {
          printError('Pass either --first-boot-script-file or --user-data-file, not both.');
          fail();
        }
        if (userDataFile !== undefined) {
          if ([opts.sshKey, opts.password, opts.passwordFile, opts.username].some((v) => v !== undefined)) {
            printError(
              "--user-data-file replaces the platform's setup, so it cannot be used with --ssh-key, --password, " +
                '--password-file or --username.',
            );
            fail();
          }
          if (opts.authMethod !== undefined && opts.authMethod !== 'custom') {
            printError('--user-data-file needs --auth-method custom, which it implies.');
            fail();
          }
        }
        if (scriptFile !== undefined && opts.authMethod === 'custom') {
          printError(
            "--first-boot-script-file needs the platform's setup, so it cannot be used with --auth-method custom.",
          );
          fail();
        }

        // Both files travel into the request body and nowhere else, as the
        // password does. Whether the image takes either one is the API's rule.
        const firstBootScript =
          scriptFile !== undefined
            ? readTextFile(scriptFile, { flag: 'first-boot-script-file', maxBytes: FIRST_BOOT_SCRIPT_MAX_BYTES })
            : undefined;
        const userData =
          userDataFile !== undefined
            ? readTextFile(userDataFile, { flag: 'user-data-file', maxBytes: USER_DATA_MAX_BYTES })
            : undefined;
        if (userData !== undefined && /[\u{10000}-\u{10FFFF}]/u.test(userData)) {
          printError(
            `The --user-data-file file ${userDataFile} holds a character above U+FFFF, such as an emoji, ` +
              'which some images cannot read.',
          );
          fail();
        }

        // Every identifier below has to reach the API as a UUID, and the SKU
        // catalog is scoped to a datacenter, so the datacenter resolves first.
        const datacenterId = await resolveDatacenterId(opts.datacenter);
        const [imageId, skuId] = await Promise.all([
          resolveImageId(datacenterId, opts.image),
          resolveVmSkuId(datacenterId, opts.size),
        ]);

        const body: Record<string, unknown> = {
          name: opts.name,
          datacenterId,
          imageId,
          skuId,
          numberOfInstances: opts.count,
        };
        if (opts.hostname) body.hostname = opts.hostname;
        if (opts.resourceGroup) body.resourceGroupId = await resolveResourceGroupId(opts.resourceGroup);
        if (opts.username) body.username = opts.username;

        // A VM is created on one VPC subnet. Further interfaces, on another
        // subnet of the same VPC or on an L2 segment, attach afterwards with
        // `vm attach-network`.
        body.subnetId = await resolveSubnetArg(opts.subnet, opts.vpc);
        if (opts.publicIp) body.acquirePublicIp = true;
        if (opts.heldIp) {
          if (!isUuid(opts.heldIp) && !opts.vpc) {
            printError('--held-ip by address needs --vpc; or pass the address ID.');
            fail();
          }
          body.publicIpId = isUuid(opts.heldIp)
            ? opts.heldIp
            : await resolvePublicIpId(await resolveVpcId(opts.vpc), opts.heldIp);
        }

        // The password may arrive inline, from a file, or from a prompt when
        // the flag is given bare. It travels into the request body and nowhere
        // else — never to stdout, never into a debug line.
        const password = await readSecretOption(opts.password, opts.passwordFile, {
          flag: 'password',
          label: 'Root password',
        });
        const authMethod: string | undefined =
          opts.authMethod ??
          (userData !== undefined ? 'custom' : opts.sshKey ? 'ssh-key' : password ? 'password' : undefined);
        if (authMethod) body.authMethod = authMethod;
        if (opts.sshKey) body.sshKeyId = await resolveSshKeyId(opts.sshKey);
        if (password) body.password = password;
        if (firstBootScript !== undefined) body.firstBootScript = firstBootScript;
        if (userData !== undefined) body.userData = userData;

        const res = await post<Partial<VmCreateAccepted>>('resource/virtual-machines', body);
        // --count fans out to one job per instance, not one job for the batch.
        // Following only the first would exit zero while another instance failed.
        const jobIds = collectJobIds(res.data);
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        if (quiet) {
          printOutput(fmt, res.data, [], []);
        } else {
          printSuccess(`VM creation started${jobIds.length > 1 ? ` (${jobIds.length} instances)` : ''}.`);
          if (opts.publicIp || opts.heldIp) {
            // A public address does not open anything: a VPC's default group
            // admits nothing from outside the VPC.
            printInfo(
              'Inbound traffic from outside the VPC stays blocked until a security group rule allows it: ' +
                "see 'gpcn vpc nsg rule add'.",
            );
          }
        }
        // quiet in every non-table format: a success line on stdout after the
        // JSON document makes the document unparseable.
        if (opts.wait) {
          // A create's job can end before the machine is Running, so the wait
          // reads the machine.
          await waitForCreatedVms(jobIds, opts.timeout, quiet);
        } else {
          await maybeWaitAll(jobIds, false, opts.timeout, quiet);
        }
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('retry <vm>')
    .description("Re-run this VM's failed create, as the same job")
    .option('--wait', 'Wait until the VM is Running, not only until its job completes')
    .option('--timeout <seconds>', 'Wait timeout in seconds, covering the job and the build', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create as it was asked for. A machine
        // a job holds, or one whose create did not fail, is refused by the API
        // with its own reason.
        const res = await post<Partial<VmAccepted>>(`resource/virtual-machines/${vmId}/retry`, {});
        const jobId = res.data?.job?.id;
        if (opts.wait === true) {
          // The same two legs as a create: the job can end before the machine is
          // Running, so the wait reads the machine.
          await waitForCreatedVms(jobId ? [jobId] : [], opts.timeout);
        } else {
          await maybeWait(jobId, false, opts.timeout);
        }
      } catch (err) {
        handleError(err);
      }
    });

  const simpleActions: { cmd: 'start' | 'stop' | 'restart'; path: string; desc: string }[] = [
    { cmd: 'start', path: 'start', desc: 'Start a virtual machine' },
    { cmd: 'stop', path: 'stop', desc: 'Stop a virtual machine' },
    { cmd: 'restart', path: 'reset', desc: 'Restart a virtual machine' },
  ];

  for (const action of simpleActions) {
    vm.command(`${action.cmd} <vm...>`)
      .description(`${action.desc} (accepts several)`)
      // A power action is acknowledged immediately and takes tens of seconds
      // to happen, and these endpoints answer with no job id, so the only
      // signal is the machine's own status. Without this, a script that stops
      // a VM and acts on it next is told "started" and then refused because
      // the machine is still powering off.
      .option('--wait', 'Wait for the machines to finish powering')
      .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 600)
      .action(async (vmArgs: string[], opts) => {
        try {
          const ids = await Promise.all(vmArgs.map((a) => resolveVmId(a)));
          assertBatchSize(ids, 'VM');

          if (ids.length === 1) {
            await post(`resource/virtual-machines/${ids[0]}/${action.path}`);
            printSuccess(`${action.cmd[0].toUpperCase()}${action.cmd.slice(1)} requested for VM ${vmArgs[0]}.`);
            if (opts.wait) await waitForPowerState(ids, action.cmd, { timeout: opts.timeout });
            return;
          }
          // The bulk endpoints report per-VM success, so one machine refusing
          // to stop does not hide the others that did. The refusals are
          // reported before the wait but the non-zero exit is held until
          // after it, so `--wait` still reports on the machines that accepted.
          const res = await post<BulkResponse>(`resource/virtual-machines/bulk/${action.path}`, { ids });
          const outcome = reportBulk(res.data, `sent ${action.cmd}`, 'VM', ids.length, {
            deferFail: opts.wait === true,
          });
          if (opts.wait) {
            const refused = new Set(outcome.failures.map((f) => f.id));
            await waitForPowerState(
              ids.filter((id) => !refused.has(id)),
              action.cmd,
              { timeout: opts.timeout },
            );
            if (outcome.failures.length > 0) fail();
          }
        } catch (err) {
          handleError(err);
        }
      });
  }

  vm.command('resize <vm>')
    .description('Upgrade a virtual machine to a different size')
    .requiredOption('--size <size>', 'New VM size: SKU ID, SKU code or display name')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArg, opts) => {
      try {
        const vmId = await resolveVmId(vmArg);
        // Passing vmId narrows the catalog to upgrade-eligible sizes, so an
        // ineligible target fails here listing the valid choices rather than at the API.
        const current = await get<VmDetail>(`resource/virtual-machines/${vmId}`);
        const datacenterId = datacenterIdOf(current.data);
        if (!datacenterId) {
          printError('Could not determine the VM data center, which is needed to look up sizes.');
          fail();
        }
        const skuId = await resolveVmSkuId(datacenterId, opts.size, vmId);
        const res = await put<Partial<VmAccepted>>(`resource/virtual-machines/${vmId}/size`, { skuId });
        const jobId = res.data?.job?.id;
        printSuccess(`Resize started for VM ${vmArg}.`);
        await maybeWait(jobId, opts.wait, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vm.command('delete <vm...>')
    .description('Delete one or more virtual machines')
    .option('--release-public-ips', "Release the VMs' VPC public IPs instead of returning them to the VPC's holdings")
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the job to complete')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, 900)
    .action(async (vmArgs: string[], opts) => {
      try {
        const label = bulkLabel('VM', 'VMs', vmArgs);
        await requireConfirm(`Delete ${label}? This cannot be undone.`, opts.yes);
        const ids = await Promise.all(vmArgs.map((a) => resolveVmId(a)));
        assertBatchSize(ids, 'VM');

        // A VPC address outlives its machine by default and goes back to the
        // VPC's holdings. The bulk endpoint takes only ids, so releasing them
        // instead means one delete per machine.
        const disposition = opts.releasePublicIps ? { releasePublicIps: true } : undefined;
        if (ids.length === 1 || disposition) {
          const jobIds: (string | undefined)[] = [];
          const failures: string[] = [];
          let accepted = 0;
          // Per machine, because a delete is irreversible the moment it is
          // accepted. A refusal must not throw out of the loop, where the
          // machines after it would never be attempted and the job ids of the
          // deletions already accepted would be lost.
          for (const [i, id] of ids.entries()) {
            try {
              const res = await del<Partial<VmAccepted>>(`resource/virtual-machines/${id}`, undefined, disposition);
              jobIds.push(...collectJobIds(res.data));
              accepted++;
              printSuccess(`VM deletion started: ${vmArgs[i]}`);
            } catch (err) {
              // A CliExit is the command ending itself — no API key, an
              // unsafe base URL — and nothing about that improves by trying
              // the next machine. Counted as a per-machine failure it is
              // retried once per argument and its message repeated once per
              // argument.
              if (err instanceof CliExit) throw err;
              // Formatted through the shared description, so a refusal keeps
              // the machine error code the rest of the CLI appends and the
              // debug body. Written out by hand here, the same refusal reads
              // differently depending on how many machines are named.
              refuse(`VM ${vmArgs[i]}`, err);
              failures.push(vmArgs[i]);
            }
          }
          // Waited on before failing, so a partial run still reports what
          // became of the deletions it did start. Counted by acceptance, not by
          // job id, so when every accepted answer lacks a job the wait refuses;
          // the wait is skipped only when every item was refused. The failure
          // below then ends the command, and a wait refusal there would claim
          // an acceptance that never happened.
          if (accepted > 0) await maybeWaitAll(jobIds, opts.wait === true, opts.timeout);
          if (failures.length > 0) fail();
          return;
        }

        // Bulk delete answers with one job per VM rather than per-item results.
        const res = await post<BulkResponse>('resource/virtual-machines/bulk/delete', { ids });
        const outcome = reportBulk(res.data, 'queued for deletion', 'VM');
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

  registerVmRescue(vm);
  registerVmNetwork(vm);

  registerResourceEvents(vm, {
    noun: 'virtual machine',
    argument: 'vm',
    resolve: resolveVmId,
    pathFor: (id) => `resource/virtual-machines/${id}/events`,
  });
}
