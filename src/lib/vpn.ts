// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { get } from '../api/client.js';
import { handleError } from './errors.js';
import { printError } from './output.js';
import { fail } from './exit.js';
import { isUuid } from './resolve.js';
import type { HeldBy } from './held.js';
import { randomBytes } from 'crypto';

/**
 * Site-to-site VPN: the vocabulary the platform offers, and the parsers that
 * hold a request to it before it is sent.
 *
 * Every value here is one that is accepted on every data center, so the set is
 * narrower than any one data center accepts on its own. Refusing locally is not
 * duplication of the API's validation: a tunnel is one of the few things a
 * customer configures on two devices at once, and a round trip that fails after
 * they have already typed the far side costs them the whole sheet.
 */

/** IKE versions. `v1` is offered because older customer appliances need it. */
export const VPN_IKE_VERSIONS = ['v1', 'v2'] as const;
type VpnIkeVersion = (typeof VPN_IKE_VERSIONS)[number];

/** No 3DES: it is withdrawn. */
export const VPN_ENCRYPTIONS = ['aes128', 'aes192', 'aes256'] as const;
type VpnEncryption = (typeof VPN_ENCRYPTIONS)[number];

/** No SHA-1 and no MD5. Both are broken for this purpose and neither is offered. */
export const VPN_INTEGRITIES = ['sha256', 'sha384', 'sha512'] as const;
type VpnIntegrity = (typeof VPN_INTEGRITIES)[number];

/**
 * IANA Diffie-Hellman group numbers.
 *
 * Only these three, because the API takes no other group. Groups 2 and 5 are
 * weak and published as such — 14 is the default and the one to use.
 */
export const VPN_DH_GROUPS = [2, 5, 14] as const;
type VpnDhGroup = (typeof VPN_DH_GROUPS)[number];

/** The states a tunnel row rests in. `creating` and `removing` belong to a job. */
export const VPN_STATES = [
  'creating',
  'connecting',
  'connected',
  'disconnected',
  'error',
  'failed',
  'removing',
] as const;
type VpnState = (typeof VPN_STATES)[number];

/**
 * The states a VPN gateway rests in.
 *
 * `creating` and `removing` belong to a job. `failed` is a create that a
 * failed or cancelled job parked. `gateway retry` runs the same job again from
 * its first step, and the gateway reads `creating` again; `delete` accepts a
 * failed gateway too.
 */
export const VPN_GATEWAY_STATES = ['creating', 'ready', 'failed', 'removing'] as const;
type VpnGatewayState = (typeof VPN_GATEWAY_STATES)[number];

/**
 * How a data center terminates a tunnel, which is the data center's choice and
 * not an option here. `appliance` is the kind that holds a block of the VPC's
 * range for its own leg.
 */
export const VPN_GATEWAY_KINDS = ['router', 'appliance'] as const;
type VpnGatewayKind = (typeof VPN_GATEWAY_KINDS)[number];

/**
 * What the platform fills in for a parameter the create leaves out.
 *
 * Held here as well as at the API so `--help` can print them and so a sheet
 * printed for the far side is complete before the row comes back. They are the
 * API's own defaults, and the contract test holds the two together.
 */
interface VpnTunnelDefaults {
  ikeVersion: VpnIkeVersion;
  encryption: VpnEncryption;
  integrity: VpnIntegrity;
  dhGroup: VpnDhGroup;
  pfsGroup: VpnDhGroup;
  ikeLifetimeSeconds: number;
  ipsecLifetimeSeconds: number;
  dpd: boolean;
}

export const VPN_DEFAULTS: VpnTunnelDefaults = {
  ikeVersion: 'v2',
  encryption: 'aes256',
  integrity: 'sha256',
  dhGroup: 14,
  pfsGroup: 14,
  ikeLifetimeSeconds: 28800,
  ipsecLifetimeSeconds: 3600,
  dpd: true,
};

/** The most tunnels one VPC can hold. */
export const VPN_MAX_PER_VPC = 4;
/** The most peer networks one tunnel can route. */
export const VPN_MAX_PEER_CIDRS = 10;

/** A lifetime is whole minutes: the API refuses one that is not a multiple of 60. */
const LIFETIME_MIN = 60;
const LIFETIME_MAX = 86400;

const PSK_MIN = 16;
const PSK_MAX = 64;

/**
 * The key rule, and it is the API's rather than a preference: a key with a
 * space, a double quote, a backslash or a non-ASCII character is refused.
 */
export const PSK_RULE = 'must be 16-64 printable ASCII characters with no spaces, double quotes or backslashes';

/** Printable ASCII, space excluded: 0x21 to 0x7E. */
const PRINTABLE_ASCII = /^[\x21-\x7E]+$/;

export function isValidPsk(psk: string): boolean {
  if (psk.length < PSK_MIN || psk.length > PSK_MAX) return false;
  if (!PRINTABLE_ASCII.test(psk)) return false;
  return !psk.includes('"') && !psk.includes('\\');
}

/**
 * The alphabet a generated key is drawn from.
 *
 * Deliberately not every printable character: `"` and `\` are refused outright,
 * and the rest of the shell's punctuation is left out so a generated key can be
 * pasted into a configuration file, an environment variable or another vendor's
 * web form without anyone having to think about quoting. 67 characters is just
 * over 6 bits each, so the 48 below is about 291 bits.
 */
export const PSK_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-_+=';

/** A generated key's length: 48 characters of the alphabet above, about 290 bits. */
const GENERATED_PSK_LENGTH = 48;

/**
 * A fresh pre-shared key.
 *
 * Rejection sampling rather than a modulo of each byte, so every character of
 * the alphabet is equally likely; a modulo would favor the first
 * `256 % 67` of them. `randomBytes` is the CSPRNG, never `Math.random`.
 */
export function generatePsk(length = GENERATED_PSK_LENGTH): string {
  const limit = Math.floor(256 / PSK_ALPHABET.length) * PSK_ALPHABET.length;
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(length)) {
      if (byte >= limit) continue;
      out += PSK_ALPHABET[byte % PSK_ALPHABET.length];
      if (out.length === length) break;
    }
  }
  return out;
}

/**
 * A Commander option parser for an enumerated parameter.
 *
 * At parse time, which is before the action runs, so a misspelled cipher is one
 * sentence naming what is accepted rather than a 422 from the far end of a
 * request that also carried the key.
 */
function parseChoice<T extends string>(name: string, allowed: readonly T[]): (value: string) => T {
  return (value: string): T => {
    const lowered = value.toLowerCase();
    const found = allowed.find((a) => a === lowered);
    if (found !== undefined) return found;
    printError(`Invalid --${name}: "${value}". Use one of: ${allowed.join(', ')}`);
    return fail();
  };
}

export const parseIkeVersion = parseChoice('ike-version', VPN_IKE_VERSIONS);
export const parseEncryption = parseChoice('encryption', VPN_ENCRYPTIONS);
export const parseIntegrity = parseChoice('integrity', VPN_INTEGRITIES);

/** A DH or PFS group number. Named, so the refusal says which flag was wrong. */
export function parseDhGroupFor(flag: string): (value: string) => VpnDhGroup {
  return (value: string): VpnDhGroup => {
    const n = Number(value);
    const found = VPN_DH_GROUPS.find((g) => g === n);
    if (found !== undefined) return found;
    printError(
      `Invalid --${flag}: "${value}". Use one of: ${VPN_DH_GROUPS.join(', ')} (IANA group numbers; 14 is the default)`,
    );
    return fail();
  };
}

/**
 * A lifetime in seconds: a whole number of minutes from one minute to one day.
 *
 * The multiple-of-60 rule is the API's, so 3601 is not a lifetime it accepts,
 * and saying so here is cheaper than a 422 that arrives after the key has been
 * sent.
 */
export function parseLifetimeFor(flag: string): (value: string) => number {
  return (value: string): number => {
    if (!/^\d+$/.test(value)) {
      printError(`Invalid --${flag}: "${value}". Give a whole number of seconds`);
      return fail();
    }
    const n = Number(value);
    if (n < LIFETIME_MIN || n > LIFETIME_MAX) {
      printError(`Invalid --${flag}: ${n}. Give between ${LIFETIME_MIN} and ${LIFETIME_MAX} seconds`);
      return fail();
    }
    if (n % 60 !== 0) {
      printError(`Invalid --${flag}: ${n}. Give a whole number of minutes, so a multiple of 60`);
      return fail();
    }
    return n;
  };
}

/**
 * Reads a yes/no flag into a boolean.
 *
 * Not `yesNo` from `flags.ts`, which is the formatter that turns a boolean
 * into `yes`, `no` or an em dash for a table. Passed as an option parser, it
 * sends the em dash to the API as the value of `dpd`, which the strict schema
 * refuses.
 */
export function parseYesNo(flag: string): (value: string) => boolean {
  return (value: string): boolean => {
    const lowered = value.trim().toLowerCase();
    if (['yes', 'y', 'true', 'on', '1'].includes(lowered)) return true;
    if (['no', 'n', 'false', 'off', '0'].includes(lowered)) return false;
    printError(`Invalid --${flag}: "${value}". Use yes or no`);
    return fail();
  };
}

/**
 * The ranges that can never hold a public peer.
 *
 * The documentation ranges are deliberately absent: `192.0.2.0/24`,
 * `198.51.100.0/24` and `203.0.113.0/24` are what the examples and the test
 * suites use as a stand-in peer, and the API admits them.
 */
const NON_PUBLIC_PEER_BLOCKS: readonly [string, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

/** An IPv4 address as a 32-bit number, or null when it is not one. */
export function ipv4ToInt(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    // No leading zeros. Parsed here as 7, `203.0.113.07` goes to the API,
    // which refuses it, so the request carries the pre-shared key to a 422 the
    // CLI can answer itself.
    if (!/^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(part)) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/** Whether an address sits outside every range a peer may not be in. */
export function isPublicPeerAddress(address: string): boolean {
  const host = ipv4ToInt(address);
  if (host === null) return false;
  return !NON_PUBLIC_PEER_BLOCKS.some(([base, prefix]) => {
    const start = ipv4ToInt(base);
    if (start === null) return false;
    // A /8 mask as an unsigned number: shifting by 32 is undefined in JS, and a
    // /0 block does not appear above, so the shift is always 1..31.
    const size = 2 ** (32 - prefix);
    return host >= start && host < start + size;
  });
}

/**
 * The peer's public address.
 *
 * Checked here as well as at the API because this is the single value a
 * customer is most likely to fill in from the wrong side of their own NAT, and
 * "must be a public IPv4 address" reads better before the request than after.
 */
export function parsePeerAddress(value: string): string {
  if (ipv4ToInt(value) === null) {
    printError(`Invalid --peer-address: "${value}". Give one IPv4 address, e.g. 203.0.113.7`);
    return fail();
  }
  if (!isPublicPeerAddress(value)) {
    printError(
      `Invalid --peer-address: ${value} is not a public address. ` +
        'The peer is dialed across the internet, so give the public address of your device, not its LAN address',
    );
    return fail();
  }
  return value;
}

/**
 * One peer network, as `a.b.c.d/prefix`.
 *
 * Host bits are left alone rather than refused: the API rewrites each entry to
 * its network address before anything sees it and returns the rewritten form,
 * so `192.168.10.7/24` is a valid way to say `192.168.10.0/24`. Rewriting here
 * too would be a second opinion about the same input.
 */
export function parsePeerCidr(value: string): { address: string; prefix: number } {
  const parts = value.split('/');
  if (parts.length !== 2) {
    printError(`Invalid peer network "${value}". Give an IPv4 CIDR, e.g. 192.168.10.0/24`);
    return fail();
  }
  const [address, prefixText] = parts;
  // `/08` is not `/8`: the API refuses a padded prefix, so it is refused here
  // before the key is sent with it.
  if (!/^(3[0-2]|[12]\d|\d)$/.test(prefixText)) {
    printError(`Invalid peer network "${value}". Give an IPv4 CIDR, e.g. 192.168.10.0/24`);
    return fail();
  }
  if (ipv4ToInt(address) === null) {
    printError(`Invalid peer network "${value}". "${address}" is not an IPv4 address`);
    return fail();
  }
  const prefix = Number(prefixText);
  if (prefix < 8 || prefix > 32) {
    printError(`Invalid peer network "${value}". The prefix must be between /8 and /32`);
    return fail();
  }
  return { address, prefix };
}

/** One tunnel as the list returns it. */
export interface VpnConnection {
  id?: string;
  name?: string;
  description?: string | null;
  state?: VpnState;
  providerState?: string | null;
  failureReason?: string | null;
  /**
   * Which kind of gateway terminates this tunnel.
   *
   * Guarded by the contract, because nothing reads it yet: a rename would
   * leave no blank column to notice — which is exactly the gap a guard
   * closes.
   */
  gatewayKind?: VpnGatewayKind;
  localEndpointAddress?: string | null;
  peerAddress?: string;
  peerCidrs?: string[];
  ikeVersion?: VpnIkeVersion;
  encryption?: VpnEncryption;
  integrity?: VpnIntegrity;
  dhGroup?: number;
  pfsGroup?: number;
  ikeLifetimeSeconds?: number;
  ipsecLifetimeSeconds?: number;
  dpd?: boolean;
  desiredApplied?: boolean;
  heldBy?: HeldBy | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * What the far side has to be configured with.
 *
 * `localNetworks` is what the peer must name as its REMOTE networks, and it is
 * not the VPC's range on every data center: on some it is the VPC's live
 * subnets instead. It is read fresh on every request rather than saved, so it
 * follows a subnet added after the tunnel was built.
 */
interface VpnParameterSheet {
  localEndpointAddress?: string | null;
  localNetworks?: string[];
  ikeVersion?: VpnIkeVersion;
  encryption?: VpnEncryption;
  integrity?: VpnIntegrity;
  dhGroup?: number;
  pfsGroup?: number;
  ikeLifetimeSeconds?: number;
  ipsecLifetimeSeconds?: number;
  dpd?: boolean;
  /**
   * The range the gateway holds out of the VPC's own, on the kinds that hold
   * one. Null on the kinds that do not, which is why it is printed only when
   * the platform sends a value.
   */
  reservedGatewayBlock?: string | null;
}

export interface VpnConnectionDetail extends VpnConnection {
  parameterSheet?: VpnParameterSheet;
}

/**
 * The VPC's one VPN gateway: the public address every tunnel of that VPC
 * terminates on, and the thing a VPC needs before its first tunnel.
 *
 * `address` is null until the create has finished, so it is the reason to wait
 * on one — the far side cannot be configured without it. `reservedBlock` is the
 * slice of the VPC's range that a gateway of kind `appliance` keeps for its leg,
 * which no subnet can then take; it is null on kind `router`.
 */
export interface VpnGateway {
  id?: string;
  vpcId?: string;
  kind?: VpnGatewayKind;
  state?: VpnGatewayState;
  address?: string | null;
  reservedBlock?: string | null;
  failureReason?: string | null;
  heldBy?: HeldBy | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * A tunnel's ID from a name or an ID.
 *
 * Same shape as the VPC's other children: a UUID passes through, a name is
 * looked up within the VPC, and an ambiguous name is refused with the
 * candidates rather than resolved to one of them. Editing the wrong tunnel
 * changes which networks a peer can reach.
 */
export async function resolveVpnConnectionId(vpcId: string, nameOrId: string): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  let res;
  try {
    res = await get<VpnConnection[]>(`resource/vpcs/${vpcId}/vpn-connections`, { search: nameOrId, limit: 100 });
  } catch (err) {
    handleError(err);
  }

  const rows = Array.isArray(res.data) ? res.data : [];
  const needle = nameOrId.toLowerCase();
  const matches = rows.filter((r) => r.name?.toLowerCase() === needle);

  if (matches.length === 1 && matches[0].id) return matches[0].id;

  if (matches.length > 1) {
    printError(`More than one VPN connection in this VPC is called "${nameOrId}". Use the ID:`);
    for (const r of matches) console.error(`  ${r.id ?? '—'}  ${r.name ?? '—'}  ${r.peerAddress ?? '—'}`);
    return fail();
  }

  // The listing was filtered by name, so an empty result says nothing about
  // what the VPC holds — only that nothing answers to this name.
  printError(`VPN connection not found in this VPC: "${nameOrId}"`);
  return fail();
}
