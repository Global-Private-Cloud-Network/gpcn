// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { get, ApiError } from '../api/client.js';
import { handleError } from './errors.js';
import { resolveId, isUuid } from './resolve.js';
import { printError } from './output.js';
import { fail } from './exit.js';
import type { HeldBy } from './held.js';
import type { VpcDetail } from '../api/contract.js';

/**
 * Shared shapes and lookups for VPC networking and L2 segments.
 *
 * A VPC is one private address range in exactly one data center, with its own
 * egress address and a default security group. Subnets, security groups and
 * public addresses all belong to that one VPC, so nothing below a VPC is keyed
 * by data center.
 */

/** Subnets and security groups. Public addresses use `acquiring` instead of `creating`. */
type ChildState = 'creating' | 'ready' | 'failed' | 'removing';

/**
 * One set of the delete census, counted by child kind — never a list of names.
 *
 * `nsgs` in `blockers` and `inFlight` is only the caller's own groups: the
 * VPC's own default group goes with the delete and is counted under `removes`.
 */
export interface VpcChildCounts {
  subnets?: number;
  publicIps?: number;
  nsgs?: number;
  /** Site-to-site VPN connections; a live one blocks the delete. */
  vpnConnections?: number;
}

/**
 * How long any VPC-family `--wait` runs before the CLI stops watching.
 *
 * One number for the whole family, long because a create can hold its resource
 * for most of an hour. A wait that stops earlier reports a failure nobody
 * declared, and the resource can then complete, holding the name a retry wants.
 */
export const VPC_WAIT_TIMEOUT = 3000;
/** Whether a VPC can be deleted, and what is holding it if not. */
export interface VpcDeletionVerdict {
  allowed?: boolean;
  blockers?: VpcChildCounts;
  inFlight?: VpcChildCounts;
  removes?: VpcChildCounts;
}

/**
 * "2 subnets, 1 public IP, 1 security group", or '' when there is nothing.
 *
 * One phrasing for the census wherever it is shown, because the delete refusal
 * and the pre-flight in `vpc get` are answering the same question.
 */
export function describeChildCounts(counts: VpcChildCounts | undefined): string {
  if (!counts) return '';
  const parts: string[] = [];
  const add = (n: number | undefined, one: string, many: string) => {
    if (n && n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(counts.subnets, 'subnet', 'subnets');
  add(counts.publicIps, 'public IP', 'public IPs');
  add(counts.nsgs, 'security group', 'security groups');
  add(counts.vpnConnections, 'VPN connection', 'VPN connections');
  return parts.join(', ');
}

export interface Vpc {
  id?: string;
  name?: string;
  description?: string | null;
  cidr?: string;
  resourceGroupId?: string | null;
  /** Sent beside the id on every read. Prefer it: an id tells a reader nothing. */
  resourceGroupName?: string | null;
  createdAt?: string;
  updatedAt?: string;
  /** The single datacenter this VPC lives in. */
  datacenter?: VpcDetail['datacenter'];
  status?: 'creating' | 'active' | 'failed' | 'deleting';
  failureReason?: string | null;
  egressIp?: string | null;
  heldBy?: HeldBy | null;
  subnetCount?: number;
  /** Detail only. */
  nsgCount?: number;
  publicIpCount?: number;
  dnsNameservers?: string[];
  deletion?: VpcDeletionVerdict;
}

export interface Subnet {
  id?: string;
  name?: string;
  description?: string | null;
  cidr?: string;
  state?: ChildState;
  nsgId?: string;
  nsgName?: string | null;
  attachedNicCount?: number;
  failureReason?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export type RuleDirection = 'ingress' | 'egress';
export type RuleProtocol = 'tcp' | 'udp' | 'icmp' | 'all';

export interface NsgRule {
  id?: string;
  direction: RuleDirection;
  protocol: RuleProtocol;
  portRangeMin?: number | null;
  portRangeMax?: number | null;
  remoteCidr: string;
  description?: string | null;
  /**
   * The site-to-site VPN connection that wrote the rule, when one did.
   * Read-only: the platform ignores it in a write, and `toWireRule` never
   * sends it.
   */
  vpnConnectionId?: string | null;
}

export interface Nsg {
  id?: string;
  name?: string;
  description?: string | null;
  /** A real boolean here, unlike the NIC flags. */
  isDefault?: boolean;
  state?: ChildState;
  failureReason?: string | null;
  heldBy?: HeldBy | null;
  ruleCount?: number;
  subnetCount?: number;
  createdAt?: string;
  updatedAt?: string;
  /** Present on list rows. The single-group GET returns `{ nsg, rules }` instead. */
  rules?: NsgRule[];
}

export interface VpcPublicIp {
  id?: string;
  /** Null until the address is acquired. */
  ipAddress?: string | null;
  state?: 'acquiring' | 'ready' | 'failed' | 'removing';
  failureReason?: string | null;
  virtualMachineId?: string | null;
  virtualMachineName?: string | null;
  /**
   * The interface the address is bound to, which is the id `vm nic --nic` and
   * `vpc public-ip attach --nic` take. Null on a held address.
   */
  interfaceId?: string | null;
  /**
   * An attach, detach or release in flight on the address, or null when none
   * is. It sits beside the binding: `interfaceId` changes only once the job
   * has done so.
   */
  operationState?: 'attaching' | 'detaching' | 'releasing' | null;
  /** In the VPC's holdings rather than attached to a machine. */
  held?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface L2Segment {
  id?: string;
  name?: string;
  description?: string | null;
  datacenterId?: string;
  datacenterName?: string;
  resourceGroupId?: string | null;
  /** Sent beside the id on every read. Prefer it: an id tells a reader nothing. */
  resourceGroupName?: string | null;
  state?: ChildState;
  offering?: string;
  failureReason?: string | null;
  heldBy?: HeldBy | null;
  attachedNicCount?: number;
  createdAt?: string;
  updatedAt?: string;
}

// ── Lookups ────────────────────────────────────────────────────────────────

export async function resolveVpcId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/vpcs', 'VPC');
}

export async function resolveSubnetId(vpcId: string, nameOrId: string): Promise<string> {
  return resolveId(nameOrId, `resource/vpcs/${vpcId}/subnets`, 'Subnet');
}

export async function resolveL2SegmentId(nameOrId: string): Promise<string> {
  return resolveId(nameOrId, 'resource/l2-segments', 'L2 segment');
}

/**
 * Resolves a security group by name within one VPC.
 *
 * Not `resolveId`: the groups live under a VPC rather than at the top level,
 * so the lookup needs the VPC in the path. It takes no datacenter — a VPC is
 * one datacenter, so the listing already covers exactly one, and sending a
 * `datacenterId` is a 422 against that endpoint's strict query.
 */
export async function resolveNsgId(vpcId: string, nameOrId: string): Promise<string> {
  if (isUuid(nameOrId)) return nameOrId;

  let res;
  try {
    res = await get<Nsg[]>(`resource/vpcs/${vpcId}/nsgs`, { search: nameOrId, limit: 100 });
  } catch (err) {
    handleError(err);
  }

  const groups = Array.isArray(res.data) ? res.data : [];
  const needle = nameOrId.toLowerCase();
  const matches = groups.filter((g) => g.name?.toLowerCase() === needle);

  if (matches.length === 1 && matches[0].id) return matches[0].id;

  if (matches.length > 1) {
    // Not expected within one VPC, but a name collision must never resolve to
    // an arbitrary group: that would edit the wrong firewall.
    printError(`More than one security group in this VPC is called "${nameOrId}". Use the ID:`);
    for (const g of matches) console.error(`  ${g.id ?? '—'}  ${g.name ?? '—'}`);
    fail();
  }

  printError(`Security group not found in this VPC: "${nameOrId}"`);
  // `groups` came back from a name-filtered listing, so an empty result means
  // "no group by that name" and says nothing about what the VPC has. Read as
  // the VPC's whole inventory, it produces "This VPC has no security groups
  // yet." for a single mistyped letter — a sentence that can never be true,
  // since every VPC is created with a default group and that group cannot be
  // deleted. Listing the real names turns a dead end into the answer, and
  // costs one request on a path that is already failing.
  try {
    const all = await get<Nsg[]>(`resource/vpcs/${vpcId}/nsgs`, { limit: 100 });
    const names = (Array.isArray(all.data) ? all.data : []).map((g) => `  ${g.id ?? '—'}  ${g.name ?? '—'}`);
    if (names.length > 0) {
      console.error('Available:');
      for (const line of names) console.error(line);
    }
  } catch {
    // The name is still wrong, and that is what the caller needs to know. A
    // second failure here must not replace the message they came for.
  }
  fail();
}

/**
 * Resolves a VPC public address by its ID or by the address itself.
 *
 * The address is what people have in hand — it is what they SSH to — so it is
 * accepted wherever the ID is.
 */
export async function resolvePublicIpId(vpcId: string, addressOrId: string): Promise<string> {
  if (isUuid(addressOrId)) return addressOrId;

  let res;
  try {
    res = await get<VpcPublicIp[]>(`resource/vpcs/${vpcId}/public-ips`, { search: addressOrId, limit: 100 });
  } catch (err) {
    handleError(err);
  }

  const match = (Array.isArray(res.data) ? res.data : []).find((ip) => ip.ipAddress === addressOrId);
  if (match?.id) return match.id;

  printError(`Public IP not found in this VPC: "${addressOrId}"`);
  fail();
}

// ── Security group rules ───────────────────────────────────────────────────
//
// The API replaces a group's rules as a whole set: whatever the PUT omits is
// deleted. Adding or removing one rule is therefore a read, an edit and a
// write, and these helpers keep the edit faithful to what the API considers
// the same rule.

/** Protocols whose rules carry a port range. ICMP and `all` never do. */
export function takesPorts(protocol: RuleProtocol): boolean {
  return protocol === 'tcp' || protocol === 'udp';
}

/**
 * Parses `22` or `8000-8100` into a port range.
 *
 * Returns null for an absent spec, which means every port. Throws with a
 * message fit for the user when the spec is malformed.
 */
export function parsePorts(spec: string | undefined): { min: number; max: number } | null {
  if (spec === undefined || spec === '') return null;
  const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(spec.trim());
  if (!match) throw new Error(`Invalid port "${spec}". Use a single port like 22 or a range like 8000-8100.`);
  const min = Number(match[1]);
  // An optional group is undefined when it did not match; at() is typed to say so.
  const upper = match.at(2);
  const max = upper === undefined ? min : Number(upper);
  for (const port of [min, max]) {
    if (port < 1 || port > 65535) throw new Error(`Port ${port} is out of range; ports run from 1 to 65535.`);
  }
  if (min > max) throw new Error(`Invalid port range "${spec}": the start is after the end.`);
  return { min, max };
}

/**
 * Whether a string is a CIDR the rule endpoints will accept.
 *
 * The same judgment the API makes, because a rule the CLI accepts and the API
 * refuses is a wasted round trip, and — worse — a rule the CLI *changes* on its
 * way through is a firewall that does not say what its author wrote. Shape,
 * then the three refusals that are easy to miss:
 *
 *  - a leading-zero octet, because some parsers read it as octal,
 *    so `010.50.0.0` silently becomes `8.50.0.0` somewhere downstream;
 *  - an octet above 255 or a prefix above 32;
 *  - an address that is not the network address for its prefix, so
 *    `10.0.1.0/16` is refused in favor of `10.0.0.0/16`.
 */
export function isRuleCidr(value: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(value.trim());
  if (!match) return false;
  const octetText = [match[1], match[2], match[3], match[4]];
  if (octetText.some((o) => o.length > 1 && o.startsWith('0'))) return false;
  if (match[5].length > 1 && match[5].startsWith('0')) return false;
  const octets = octetText.map(Number);
  if (octets.some((o) => o > 255)) return false;
  const prefix = Number(match[5]);
  if (prefix > 32) return false;
  const address = ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (address & mask) >>> 0 === address;
}

/**
 * The identity the API uses to call two rules duplicates.
 *
 * The description is deliberately excluded: the API refuses two rules that
 * differ only in their description, so a local check must agree with it. The
 * CIDR is trimmed for the same reason — the API trims before it compares, so
 * `10.0.0.0/8` and ` 10.0.0.0/8 ` are one rule there and must be here.
 */
export function ruleKey(rule: NsgRule): string {
  const cidr = typeof rule.remoteCidr === 'string' ? rule.remoteCidr.trim() : rule.remoteCidr;
  return [rule.direction, rule.protocol, rule.portRangeMin ?? '', rule.portRangeMax ?? '', cidr].join('|');
}

/** A rule as the replace endpoint takes it: no id, and explicit nulls. */
export function toWireRule(rule: NsgRule): NsgRule {
  const ports = takesPorts(rule.protocol);
  return {
    direction: rule.direction,
    protocol: rule.protocol,
    portRangeMin: ports ? (rule.portRangeMin ?? null) : null,
    portRangeMax: ports ? (rule.portRangeMax ?? null) : null,
    // Trimmed because the API trims before it stores and before it judges
    // duplicates. Guarded because this also runs over rules read back from the
    // API on the read-modify-write paths, where a malformed row would
    // otherwise become a TypeError instead of a message.
    remoteCidr: typeof rule.remoteCidr === 'string' ? rule.remoteCidr.trim() : rule.remoteCidr,
    description: rule.description && rule.description.length > 0 ? rule.description : null,
  };
}

export function formatPorts(rule: NsgRule): string {
  if (!takesPorts(rule.protocol)) return '—';
  if (rule.portRangeMin == null) return 'all';
  if (rule.portRangeMax == null || rule.portRangeMax === rule.portRangeMin) return String(rule.portRangeMin);
  return `${rule.portRangeMin}-${rule.portRangeMax}`;
}

// ── Errors ─────────────────────────────────────────────────────────────────

/** The structured detail an API refusal carries, when it carries any. Callers narrow it. */
export function errorDetails(err: unknown): unknown {
  if (!(err instanceof ApiError)) return undefined;
  const body = err.details as { error?: { details?: unknown } } | undefined;
  return body?.error?.details;
}
