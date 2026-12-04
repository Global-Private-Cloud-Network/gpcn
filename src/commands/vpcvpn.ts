// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { get, post, put, del, ApiError } from '../api/client.js';
import { handleError, refuse } from '../lib/errors.js';
import { getPageOrAll } from '../lib/paginate.js';
import {
  printKeyValue,
  printOutput,
  printSuccess,
  printError,
  printWarn,
  printInfo,
  type OutputFormat,
  printRecord,
  printWriteResult,
} from '../lib/output.js';
import { isTransientPollError, maybeWait, maybeWaitAll } from '../lib/jobs.js';
import { heldByText } from '../lib/held.js';
import { requireConfirm } from '../lib/confirm.js';
import { fail, CliExit } from '../lib/exit.js';
import { parseTimeoutSeconds, positiveInt, outputOption, collectValue } from '../lib/options.js';
import { readSecretOption } from '../lib/secretInput.js';
import { resolveVpcId, VPC_WAIT_TIMEOUT } from '../lib/vpc.js';
import {
  VpnConnection,
  VpnConnectionDetail,
  VPN_DEFAULTS,
  VPN_DH_GROUPS,
  VPN_ENCRYPTIONS,
  VPN_IKE_VERSIONS,
  VPN_INTEGRITIES,
  VPN_MAX_PEER_CIDRS,
  VPN_MAX_PER_VPC,
  VPN_STATES,
  generatePsk,
  isValidPsk,
  parseDhGroupFor,
  parseEncryption,
  parseIkeVersion,
  parseIntegrity,
  parseLifetimeFor,
  parsePeerAddress,
  parsePeerCidr,
  parseYesNo,
  resolveVpnConnectionId,
  PSK_RULE,
} from '../lib/vpn.js';
import type { VpnConnectionAccepted } from '../api/contract.js';
import { registerVpcVpnGateway } from './vpcvpngateway.js';

/**
 * `gpcn vpc vpn` — a VPC's site-to-site IPsec tunnels.
 *
 * A tunnel is a VPC child like a subnet: one VPC, one data center. The
 * platform's side of it is built from the VPC, so the only thing a tunnel
 * describes is the customer's own device — its public address, the networks
 * behind it, and the parameters both ends have to agree on.
 *
 * Two of this group's jobs are worth more than the CRUD. `create` holds a
 * request to what the API accepts on every data center before it sends a key
 * across the wire, and `get` prints the sheet the far side is configured from,
 * because a tunnel is one of the few things a customer sets up on two devices
 * at once and the second device is not this one.
 */

/** The table a list prints. */
const LIST_HEADERS = ['ID', 'NAME', 'STATE', 'PEER', 'PEER NETWORKS', 'APPLIED'];

function listRow(c: VpnConnection): (string | number | null | undefined)[] {
  const networks = c.peerCidrs ?? [];
  return [
    c.id ?? '—',
    c.name ?? '—',
    c.state ?? '—',
    c.peerAddress ?? '—',
    networks.length === 0 ? '—' : networks.length <= 2 ? networks.join(', ') : `${networks[0]} +${networks.length - 1}`,
    c.desiredApplied === false ? 'pending' : 'yes',
  ];
}

/**
 * Prints what the customer configures on their own device.
 *
 * Laid out as the far side asks for it rather than in the row's order: the
 * address to dial, the networks each end announces, then phase 1 and phase 2.
 * `localNetworks` is the one field people get wrong — it is what the peer calls
 * its REMOTE networks, and on some data centers it is the VPC's subnets
 * rather than the VPC's whole range.
 */
function printParameterSheet(detail: VpnConnectionDetail): void {
  const sheet = detail.parameterSheet ?? {};
  const params = {
    ikeVersion: sheet.ikeVersion ?? detail.ikeVersion,
    encryption: sheet.encryption ?? detail.encryption,
    integrity: sheet.integrity ?? detail.integrity,
    dhGroup: sheet.dhGroup ?? detail.dhGroup,
    pfsGroup: sheet.pfsGroup ?? detail.pfsGroup,
    ikeLifetimeSeconds: sheet.ikeLifetimeSeconds ?? detail.ikeLifetimeSeconds,
    ipsecLifetimeSeconds: sheet.ipsecLifetimeSeconds ?? detail.ipsecLifetimeSeconds,
    dpd: sheet.dpd ?? detail.dpd,
  };
  const local = sheet.localNetworks ?? [];

  console.log('');
  printInfo('Configure your own device with these values:');
  printKeyValue({
    'Remote gateway (dial this)': sheet.localEndpointAddress ?? detail.localEndpointAddress ?? '—',
    'Your networks (local)': (detail.peerCidrs ?? []).join(', ') || '—',
    'GPCN networks (remote)': local.join(', ') || '— (the VPC has no live subnet yet)',
    // Only on the gateway kinds that hold a range, and the sheet is what the
    // far side is configured from, so a value the platform sends belongs on it.
    ...(sheet.reservedGatewayBlock ? { 'Reserved by the gateway': sheet.reservedGatewayBlock } : {}),
    'IKE version': params.ikeVersion ?? '—',
    Encryption: params.encryption ?? '—',
    Integrity: params.integrity ?? '—',
    'DH group (phase 1)': params.dhGroup ?? '—',
    'PFS group (phase 2)': params.pfsGroup ?? '—',
    'IKE lifetime': params.ikeLifetimeSeconds === undefined ? '—' : `${params.ikeLifetimeSeconds}s`,
    'IPsec lifetime': params.ipsecLifetimeSeconds === undefined ? '—' : `${params.ipsecLifetimeSeconds}s`,
    'Dead peer detection':
      params.dpd === undefined ? '—' : params.dpd ? 'on (restart, 30s probe, 120s timeout)' : 'off',
    Mode: 'tunnel, ESP, PFS always on',
    'Pre-shared key': 'not shown — the platform never returns it. Rotate with `update --psk`',
  });

  if (local.length === 0) {
    printWarn(
      'This VPC has no live subnet, so there is nothing for the peer to reach yet. ' +
        'Create a subnet and read this sheet again.',
    );
  }
}

/**
 * The eight IPsec parameters, as flags shared by `create` and `update`.
 *
 * One function so the two cannot drift: a parameter offered on a create and not
 * on an update is a tunnel that can be built and then never corrected.
 */
function withTunnelParams(cmd: Command): Command {
  return cmd
    .option(
      '--ike-version <version>',
      `IKE version: ${VPN_IKE_VERSIONS.join(' or ')} (default ${VPN_DEFAULTS.ikeVersion})`,
      parseIkeVersion,
    )
    .option(
      '--encryption <cipher>',
      `Cipher: ${VPN_ENCRYPTIONS.join(', ')} (default ${VPN_DEFAULTS.encryption})`,
      parseEncryption,
    )
    .option(
      '--integrity <hash>',
      `Integrity hash: ${VPN_INTEGRITIES.join(', ')} (default ${VPN_DEFAULTS.integrity})`,
      parseIntegrity,
    )
    .option(
      '--dh-group <n>',
      `Phase 1 Diffie-Hellman group: ${VPN_DH_GROUPS.join(', ')} (default ${VPN_DEFAULTS.dhGroup}; 2 and 5 are weak)`,
      parseDhGroupFor('dh-group'),
    )
    .option(
      '--pfs-group <n>',
      `Phase 2 PFS group: ${VPN_DH_GROUPS.join(', ')} (default ${VPN_DEFAULTS.pfsGroup}). PFS cannot be turned off`,
      parseDhGroupFor('pfs-group'),
    )
    .option(
      '--ike-lifetime <seconds>',
      `Phase 1 lifetime, a multiple of 60 from 60 to 86400 (default ${VPN_DEFAULTS.ikeLifetimeSeconds})`,
      parseLifetimeFor('ike-lifetime'),
    )
    .option(
      '--ipsec-lifetime <seconds>',
      `Phase 2 lifetime, a multiple of 60 from 60 to 86400 (default ${VPN_DEFAULTS.ipsecLifetimeSeconds})`,
      parseLifetimeFor('ipsec-lifetime'),
    )
    .option(
      '--dpd <yes|no>',
      `Dead peer detection (default ${VPN_DEFAULTS.dpd ? 'yes' : 'no'}). On is restart after 120s, probing every 30s`,
      parseYesNo('dpd'),
    );
}

/** Copies whichever parameters were given onto a request body. */
function applyTunnelParams(body: Record<string, unknown>, opts: Record<string, unknown>): void {
  if (opts.ikeVersion !== undefined) body.ikeVersion = opts.ikeVersion;
  if (opts.encryption !== undefined) body.encryption = opts.encryption;
  if (opts.integrity !== undefined) body.integrity = opts.integrity;
  if (opts.dhGroup !== undefined) body.dhGroup = opts.dhGroup;
  if (opts.pfsGroup !== undefined) body.pfsGroup = opts.pfsGroup;
  if (opts.ikeLifetime !== undefined) body.ikeLifetimeSeconds = opts.ikeLifetime;
  if (opts.ipsecLifetime !== undefined) body.ipsecLifetimeSeconds = opts.ipsecLifetime;
  if (opts.dpd !== undefined) body.dpd = opts.dpd;
}

/**
 * The key, from whichever route the caller chose.
 *
 * `--generate-psk` is the route to recommend: the platform never returns a key
 * once it is saved, so a generated one has to be shown, and showing it on
 * stderr keeps it out of a document `--output json` is about to be parsed from.
 */
async function resolvePsk(opts: Record<string, unknown>, required: boolean): Promise<string | undefined> {
  const generate = opts.generatePsk === true;
  const given = opts.psk !== undefined || opts.pskFile !== undefined;

  if (generate && given) {
    printError('Pass --generate-psk or --psk/--psk-file, not both.');
    fail();
  }

  if (generate) {
    // Made here, announced by `announceGeneratedPsk` once the write has been
    // accepted. Printing 'save this now' during argument resolution tells the
    // customer to keep a key for a request that has not been sent, and a
    // refusal leaves them holding one the platform never stored.
    return generatePsk();
  }

  const psk = await readSecretOption(opts.psk as string | boolean | undefined, opts.pskFile as string | undefined, {
    flag: 'psk',
    label: 'Pre-shared key',
  });

  if (psk === undefined) {
    if (!required) return undefined;
    printError(
      'A pre-shared key is required. Use --generate-psk to have one made, --psk to be prompted, or --psk-file.',
    );
    fail();
  }

  if (!isValidPsk(psk)) {
    printError(`The pre-shared key ${PSK_RULE}.`);
    fail();
  }

  return psk;
}

/**
 * Shows a generated key, once the write it belongs to has been accepted.
 *
 * On stderr, because under `--output json` stdout holds the document and a key
 * printed into it is a key in whatever logs or stores that document. Called
 * after the 2xx rather than during argument resolution: the platform never
 * shows a key again, so 'save this now' has to be true when it is said.
 */
function announceGeneratedPsk(psk: string | undefined, generated: boolean): void {
  if (!generated || psk === undefined) return;
  console.error('');
  console.error('  Pre-shared key (save this now — the platform will not show it again):');
  console.error(`  ${psk}`);
  console.error('');
}

/**
 * Whether a failed write may still have been carried out.
 *
 * A 4xx is the API saying no, and nothing was stored. That includes a 429
 * whose `Retry-After` is over a minute, which carries `retryAfterSeconds`: the
 * API refused it before acting on it. A timeout, a reset, any other 429 or a
 * 5xx is the CLI not knowing: the bytes may have arrived and the row may exist.
 * The client deliberately does not replay a POST that failed without a
 * response, because replaying one the server did receive would create a
 * second resource.
 */
function outcomeIsAmbiguous(err: unknown): boolean {
  return !(err instanceof ApiError) || isTransientPollError(err);
}

/**
 * Shows a generated key after a write whose outcome is unknown.
 *
 * The announcement waits for the 2xx, which leaves one gap: on an ambiguous
 * failure the tunnel can exist, holding a key that was generated once, sent
 * once and shown to nobody. The customer's retry then
 * meets a name conflict with no key in hand. Hedged, because the row may
 * equally not be there, and `save this now` has to stay true wherever it is
 * printed.
 */
function announceGeneratedPskAfterAmbiguousFailure(
  psk: string | undefined,
  generated: boolean,
  err: unknown,
  readBack: string,
): void {
  if (!generated || psk === undefined || !outcomeIsAmbiguous(err)) return;
  console.error('');
  console.error('  The request failed without an answer, so the platform may have stored it.');
  console.error(`  If ${readBack} shows the tunnel, the key below is its key. Save it now.`);
  console.error(`  ${psk}`);
  console.error('');
}

/** The name rule the API applies, so a refusal does not cost a round trip with the key on it. */
const VPN_NAME_MAX = 63;
const VPN_NAME_PATTERN = /^[a-zA-Z0-9]([a-zA-Z0-9 .-]*[a-zA-Z0-9])?$/;
const VPN_DESCRIPTION_MAX = 500;

/**
 * Checks the two free-text fields before anything is sent.
 *
 * Every IPsec parameter is refused locally, and so are these two: unchecked, a
 * bad name or an over-long description reaches the API as a 422 — carrying the
 * pre-shared key with it, and with a generated key already printed.
 */
function assertNameAndDescription(opts: Record<string, unknown>): void {
  const name = opts.name as string | undefined;
  if (name !== undefined) {
    const trimmed = name.trim();
    if (trimmed.length === 0 || trimmed.length > VPN_NAME_MAX) {
      printError(`The name must be 1 to ${VPN_NAME_MAX} characters.`);
      fail();
    }
    if (!VPN_NAME_PATTERN.test(trimmed)) {
      printError('The name may hold letters, numbers, spaces, periods and hyphens, and must start and end with one.');
      fail();
    }
  }

  const description = opts.description as string | undefined;
  if (description !== undefined && description !== 'none' && description.trim().length > VPN_DESCRIPTION_MAX) {
    printError(`The description must be at most ${VPN_DESCRIPTION_MAX} characters.`);
    fail();
  }
}

/** Parses and checks the repeatable `--peer-cidr`, and refuses an empty list on a create. */
function resolvePeerCidrs(opts: Record<string, unknown>, required: boolean): string[] | undefined {
  const given = (opts.peerCidr ?? []) as string[];
  if (given.length === 0) {
    if (!required) return undefined;
    printError(
      'At least one --peer-cidr is required: the networks behind your device that should be reachable through the tunnel.',
    );
    fail();
  }
  if (given.length > VPN_MAX_PEER_CIDRS) {
    printError(`Too many peer networks: ${given.length}. One tunnel routes at most ${VPN_MAX_PEER_CIDRS}.`);
    fail();
  }
  // Parsed for shape only. Overlap — between these, with the VPC, or with
  // another tunnel on the VPC — is judged by the platform, and guessing at it
  // here would be a second opinion that can disagree.
  for (const cidr of given) parsePeerCidr(cidr);
  return given;
}

/** RFC1918 and the carrier-grade range, which is what a peer network usually is. */
function isPrivateCidr(cidr: string): boolean {
  const [a = 0, b = 0] = cidr.split('/')[0].split('.').map(Number);
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return true;
  return a === 100 && b >= 64 && b <= 127;
}

/**
 * Says what a tunnel does to the VPC's security groups, on stderr.
 *
 * Creating a tunnel, or any update that re-applies one, inserts an ingress rule
 * for every peer CIDR into every security group bound to a live subnet, the
 * `default` group included, covering all protocols and all ports. The Cloud
 * Console tells the customer before they commit, and so does this, which
 * matters most because the API accepts public space: `--peer-cidr 8.0.0.0/8`
 * admits that range to any machine in the VPC holding a public address.
 *
 * stderr rather than stdout, so `--output json` stays parseable.
 */
function warnPeerCidrsAdmitted(cidrs: string[]): void {
  if (cidrs.length === 0) return;
  printWarn(
    `Every security group bound to a subnet in this VPC will admit ${cidrs.join(', ')} ` +
      'on all protocols and all ports.',
  );
  const public_ = cidrs.filter((c) => !isPrivateCidr(c));
  if (public_.length > 0) {
    printWarn(`${public_.join(', ')} ${public_.length === 1 ? 'is' : 'are'} outside the private ranges.`);
  }
}

export function registerVpcVpn(vpc: Command): void {
  const vpn = vpc
    .command('vpn')
    .description(
      'Site-to-site IPsec: join a VPC to your own network. ' +
        `One VPC holds up to ${VPN_MAX_PER_VPC} tunnels, each to a different peer address`,
    );

  // The gateway group sits above the tunnel verbs because that is the order a
  // VPC is built in: no tunnel can be created until the gateway is ready, and
  // the API refuses the tunnel with VPN_GATEWAY_REQUIRED until it is.
  registerVpcVpnGateway(vpn);

  vpn
    .command('list <vpc>')
    .description('List the site-to-site VPN connections of a VPC')
    .option('--state <state>', `Filter by state: ${VPN_STATES.join(', ')}`)
    .option('--search <query>', 'Search by name')
    .option('--sort <field>', 'Sort field: name, state, peerAddress or createdAt, e.g. state:asc')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const res = await getPageOrAll<VpnConnection>(
          `resource/vpcs/${vpcId}/vpn-connections`,
          {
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
        printOutput(fmt, res.data, LIST_HEADERS, items.map(listRow));
      } catch (err) {
        handleError(err);
      }
    });

  vpn
    .command('get <vpc> <connection>')
    .description('Show a VPN connection and the parameter sheet for configuring the far side')
    .addOption(outputOption())
    .action(async (vpcArg, connectionArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const id = await resolveVpnConnectionId(vpcId, connectionArg);
        const res = await get<VpnConnectionDetail>(`resource/vpcs/${vpcId}/vpn-connections/${id}`);
        const detail = res.data ?? {};

        const fmt = opts.output as OutputFormat;
        printRecord(fmt, detail, {
          ID: detail.id ?? '—',
          Name: detail.name ?? '—',
          Description: detail.description ?? '—',
          State: detail.state ?? '—',
          'Tunnel state': detail.providerState ?? '—',
          'Parameters applied': detail.desiredApplied === false ? 'no — a change is waiting' : 'yes',
          'Held by': heldByText(detail.heldBy),
          Created: detail.createdAt ?? '—',
          Updated: detail.updatedAt ?? '—',
        });
        if (fmt === 'table') {
          if (detail.failureReason) {
            console.log('');
            printError(detail.failureReason);
          }

          printParameterSheet(detail);
        }
      } catch (err) {
        handleError(err);
      }
    });

  withTunnelParams(
    vpn
      .command('create <vpc>')
      .description(
        'Create a site-to-site VPN connection from a VPC to your own network. ' +
          'Every --peer-cidr is admitted into each security group in the VPC, so this needs vpc-nsg:update too',
      )
      .requiredOption('--name <name>', 'Connection name, unique among the live tunnels of the VPC')
      .requiredOption('--peer-address <ip>', 'The public IPv4 address of your own device', parsePeerAddress)
      .option(
        '--peer-cidr <cidr>',
        'A network behind your device, e.g. 192.168.10.0/24. Repeatable, ' +
          `up to ${VPN_MAX_PEER_CIDRS}. Host bits are accepted and read as the network address`,
        collectValue,
        [] as string[],
      )
      .option('--generate-psk', 'Generate a strong pre-shared key and print it once on stderr')
      .option('--psk [psk]', 'The pre-shared key. With no value you are prompted, which keeps it out of shell history')
      .option('--psk-file <path>', 'Read the pre-shared key from the first line of a file')
      .option('--description <text>', 'What the tunnel is for'),
  )
    .option('--wait', 'Wait for the tunnel to finish building')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .addOption(outputOption())
    .action(async (vpcArg, opts) => {
      try {
        assertNameAndDescription(opts);
        const peerCidrs = resolvePeerCidrs(opts, true);
        const psk = await resolvePsk(opts, true);
        const vpcId = await resolveVpcId(vpcArg);
        // After the VPC resolves, so a mistyped name prints "not found" alone.
        // Announcing what a tunnel would admit, and then failing to find the
        // VPC it would admit it to, reads as though something happened.
        warnPeerCidrsAdmitted(peerCidrs ?? []);

        const body: Record<string, unknown> = {
          name: opts.name,
          peerAddress: opts.peerAddress,
          peerCidrs,
          psk,
        };
        if (opts.description) body.description = opts.description;
        applyTunnelParams(body, opts);

        let res;
        try {
          res = await post<Partial<VpnConnectionAccepted>>(`resource/vpcs/${vpcId}/vpn-connections`, body);
        } catch (err) {
          announceGeneratedPskAfterAmbiguousFailure(
            psk,
            opts.generatePsk === true,
            err,
            `gpcn vpc vpn get ${vpcArg} ${opts.name as string}`,
          );
          throw err;
        }
        announceGeneratedPsk(psk, opts.generatePsk === true);
        const fmt = opts.output as OutputFormat;
        const quiet = fmt !== 'table';
        const created = res.data?.resource;

        if (!quiet) {
          printSuccess('VPN connection creation started.');
          printInfo(`ID: ${created?.id ?? '—'}`);
          printInfo(`Peer: ${created?.peerAddress ?? opts.peerAddress}`);
          printInfo(
            `Read the sheet for your own device with: gpcn vpc vpn get ${vpcArg} ${created?.id ?? (opts.name as string)}`,
          );
        }

        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout, quiet);

        // The 202 carries the row as it was accepted, at `creating`. Having
        // waited for the job, that document reports a state the tunnel left
        // while the command was watching it, so the row is read back — in
        // every format, because a person waiting wants the state as much as a
        // script does. `gateway create` already works this way.
        let settled: VpnConnectionDetail | undefined;
        if (opts.wait === true && created?.id) {
          settled = (await get<VpnConnectionDetail>(`resource/vpcs/${vpcId}/vpn-connections/${created.id}`)).data;
        }

        printWriteResult(fmt, { ...(settled ?? res.data) }, () => {
          if (opts.wait !== true) return;
          if (settled) printInfo(`State: ${settled.state ?? '—'}`);
          // Without an id there is nothing to read back, and saying so beats
          // printing the accepted state as though it were current.
          else if (!created?.id) printWarn('The tunnel was accepted, and its state could not be read back.');
        });
      } catch (err) {
        handleError(err);
      }
    });

  withTunnelParams(
    vpn
      .command('update <vpc> <connection>')
      .description(
        'Change a VPN connection. Needs vpc-nsg:update too. Relabeling a healthy one is safe. Any other change ' +
          'interrupts it briefly and re-admits every --peer-cidr into each security group',
      )
      .option('--name <name>', 'New name')
      .option('--description <text>', "New description, or 'none' to clear it")
      .option('--peer-address <ip>', 'A new public IPv4 address for your device', parsePeerAddress)
      .option(
        '--peer-cidr <cidr>',
        'A network behind your device. Repeatable, and REPLACES the whole list rather than adding to it',
        collectValue,
        [] as string[],
      )
      .option('--generate-psk', 'Rotate to a freshly generated key and print it once on stderr')
      .option('--psk [psk]', 'Rotate the pre-shared key. With no value you are prompted')
      .option('--psk-file <path>', 'Rotate to the key on the first line of a file'),
  )
    .option('--wait', 'Wait for the change to be applied')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, connectionArg, opts) => {
      try {
        assertNameAndDescription(opts);
        const peerCidrs = resolvePeerCidrs(opts, false);
        const psk = await resolvePsk(opts, false);

        const body: Record<string, unknown> = {};
        if (opts.name !== undefined) body.name = opts.name;
        // 'none' clears it, which is the spelling `nsg update` and `vpc update`
        // already use; the API takes an explicit null.
        if (opts.description !== undefined) body.description = opts.description === 'none' ? null : opts.description;
        if (opts.peerAddress !== undefined) body.peerAddress = opts.peerAddress;
        if (peerCidrs !== undefined) body.peerCidrs = peerCidrs;
        if (psk !== undefined) body.psk = psk;
        applyTunnelParams(body, opts);

        if (Object.keys(body).length === 0) {
          printError(
            'Nothing to change. Pass at least one of --name, --description, --peer-address, --peer-cidr, a key rotation, or a parameter.',
          );
          fail();
        }

        const vpcId = await resolveVpcId(vpcArg);
        const id = await resolveVpnConnectionId(vpcId, connectionArg);
        // Same ordering as create: say what will be admitted once both names
        // have resolved, so a refusal is not preceded by a sentence about
        // something that is not going to happen.
        if (peerCidrs !== undefined) warnPeerCidrsAdmitted(peerCidrs);
        let res;
        try {
          res = await put<Partial<VpnConnectionAccepted>>(`resource/vpcs/${vpcId}/vpn-connections/${id}`, body);
        } catch (err) {
          announceGeneratedPskAfterAmbiguousFailure(
            psk,
            opts.generatePsk === true,
            err,
            `gpcn vpc vpn get ${vpcArg} ${connectionArg as string}`,
          );
          throw err;
        }
        announceGeneratedPsk(psk, opts.generatePsk === true);

        printSuccess('VPN connection update started.');
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vpn
    .command('reset <vpc> <connection>')
    .description(
      'Renegotiate a tunnel from what the platform already holds. ' +
        'The first thing to try on a connection stuck in error or disconnected',
    )
    .option('--wait', 'Wait for the renegotiation to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, connectionArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const id = await resolveVpnConnectionId(vpcId, connectionArg);
        // No body. The reset works from the platform's saved parameters, never
        // from anything passed here, which is why it cannot repair a tunnel
        // whose parameters are wrong — that is what `update` is for.
        const res = await post<Partial<VpnConnectionAccepted>>(
          `resource/vpcs/${vpcId}/vpn-connections/${id}/reset`,
          {},
        );

        printSuccess('VPN connection reset started.');
        printInfo('The tunnel drops and renegotiates. Traffic through it stops until it comes back up.');
        await maybeWaitAll([res.data?.job?.id], opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vpn
    .command('retry <vpc> <connection>')
    .description("Re-run this VPN connection's failed create, as the same job")
    .option('--wait', 'Wait for the connection to be built')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, connectionArg, opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        const id = await resolveVpnConnectionId(vpcId, connectionArg);
        // The endpoint takes no body; an empty object goes out, as its siblings
        // send one. The retry re-runs the create from the parameters already
        // saved. A connection a job holds, or one whose create did not fail,
        // is refused by the API with its own reason. A connection that failed
        // after it had connected is retried with `reset` or `update` instead.
        const res = await post<Partial<VpnConnectionAccepted>>(
          `resource/vpcs/${vpcId}/vpn-connections/${id}/retry`,
          {},
        );
        await maybeWait(res.data?.job?.id, opts.wait === true, opts.timeout);
      } catch (err) {
        handleError(err);
      }
    });

  vpn
    .command('delete <vpc> <connection...>')
    .description('Delete VPN connections. The far side keeps its configuration and will keep trying to dial')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--wait', 'Wait for the deletions to finish')
    .option('--timeout <seconds>', 'Wait timeout in seconds', parseTimeoutSeconds, VPC_WAIT_TIMEOUT)
    .action(async (vpcArg, connectionArgs: string[], opts) => {
      try {
        const vpcId = await resolveVpcId(vpcArg);
        await requireConfirm(
          `Delete ${connectionArgs.length} VPN connection(s) from this VPC? Traffic through them stops.`,
          opts.yes === true,
        );

        // Resolved as each is reached, so a retry after a partial run works and
        // an unrecognized name is that tunnel's failure rather than a refusal
        // before anything is sent. A name that cannot be found, or one the API
        // refuses to delete, is reported; the remaining names are still
        // deleted, and the exit status says that one was not.
        const jobIds: (string | undefined)[] = [];
        const failures: string[] = [];
        for (const arg of connectionArgs) {
          try {
            const id = await resolveVpnConnectionId(vpcId, arg);
            const res = await del<Partial<VpnConnectionAccepted>>(`resource/vpcs/${vpcId}/vpn-connections/${id}`);
            printSuccess(`Deletion started for ${arg}.`);
            jobIds.push(res.data?.job?.id);
          } catch (err) {
            // A name that does not resolve exits through CliExit, having
            // already printed what was wrong. Anything else is the API's
            // refusal of this one tunnel, described the way the house printer
            // describes it.
            if (!(err instanceof CliExit)) refuse(`VPN connection ${arg}`, err);
            failures.push(arg);
          }
        }

        // Waited on before failing, so a partial run still reports what became
        // of the deletions it did start.
        if (jobIds.length > 0) await maybeWaitAll(jobIds, opts.wait === true, opts.timeout);
        if (failures.length > 0) fail();
      } catch (err) {
        handleError(err);
      }
    });
}
