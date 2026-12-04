// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The fixtures, the mocked-client state and the helpers the VPC-family
// request-body suites share: VPCs and their children, L2 segments, and the
// VM networking commands. Each suite declares its own `vi.mock` calls and
// points their factories at what this module exports; it imports none of
// the modules those suites mock.

import { expect, vi } from 'vitest';

export { runner } from './requestBodyHarness.js';

/**
 * Contract guards for VPC networking, L2 segments and the VM settings that
 * use them.
 *
 * Every body and query the suites assert is one the API accepts. Its query schemas
 * are strict — an unknown key is a 422, not a no-op — so a stray key in a
 * listing matters as much as a wrong field in a create.
 */

const DC_ID = '11111111-1111-4111-8111-111111111111';
const IMAGE_ID = '22222222-2222-4222-8222-222222222222';
const SKU_ID = '33333333-3333-4333-8333-333333333333';
const VPC_ID = '44444444-4444-4444-8444-444444444444';
const SUBNET_ID = '55555555-5555-4555-8555-555555555555';
const NSG_ID = '66666666-6666-4666-8666-666666666666';
const IP_ID = '77777777-7777-4777-8777-777777777777';
const L2_ID = '88888888-8888-4888-8888-888888888888';
const VM_ID = '99999999-9999-4999-8999-999999999999';
const OTHER_VM_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NIC_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const RESOURCE_GROUP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const ATTACHED_IP_ID = '5c7048f7-0be4-46d4-bede-7e272c51d549';
const VPN_CONNECTION_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

export {
  DC_ID,
  IMAGE_ID,
  SKU_ID,
  VPC_ID,
  SUBNET_ID,
  NSG_ID,
  IP_ID,
  L2_ID,
  VM_ID,
  OTHER_VM_ID,
  NIC_ID,
  RESOURCE_GROUP_ID,
  ATTACHED_IP_ID,
  VPN_CONNECTION_ID,
};

export const ApiErrorClass = class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
};

export const getCalls: [string, Record<string, unknown> | undefined][] = [];
export const errors: string[] = [];
/** Everything the commands wrote to stdout, as one string. */
export const saidOnStdout = (): string =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => String(call[0]))
    .join('\n');
export const post = vi.fn();
export const put = vi.fn();
export const del = vi.fn();

/**
 * The fixture state a case may replace. One object, because a suite cannot
 * assign to a binding it imports, and the router reads these on every call.
 */
export const fixtureState: {
  /**
   * Lets one test answer the single-VPC read itself, including by throwing.
   *
   * The router below always resolves, so without this there is no way to
   * exercise a read that fails part way through a teardown wait — which is
   * exactly the case that must not abandon the whole delete.
   */
  vpcReadOverride: (() => unknown) | undefined;
  /** The deletion verdict `vpc get` reads. Tests replace it to pose a blocked VPC. */
  vpcDeletionVerdict: {
    allowed: boolean;
    blockers: { subnets: number; publicIps: number; nsgs: number; vpnConnections: number };
    inFlight: { subnets: number; publicIps: number; nsgs: number; vpnConnections: number };
  };
  /** The rules the security group fixture holds. Tests replace it to simulate edits. */
  groupRules: Record<string, unknown>[];
  /** When set, the second read of the group returns this instead — a concurrent edit. */
  rulesOnReread: Record<string, unknown>[] | undefined;
  groupReads: number;
} = {
  vpcReadOverride: undefined,
  vpcDeletionVerdict: {
    allowed: true,
    blockers: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
    inFlight: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
  },
  groupRules: [],
  rulesOnReread: undefined,
  groupReads: 0,
};

export function routeGet(path: string, params?: Record<string, unknown>): unknown {
  if (path === 'resource/data-centers') {
    return { success: true, data: [{ id: DC_ID, name: 'Chicago 1', code: 'CHI-1' }] };
  }
  if (path.endsWith('/virtual-machine-images')) {
    return { success: true, data: [{ id: 1, name: 'Linux', images: [{ id: IMAGE_ID, name: 'Ubuntu 24.04 LTS' }] }] };
  }
  if (path.endsWith('/virtual-machine-sizes')) {
    return {
      success: true,
      data: {
        datacenterId: DC_ID,
        categories: [{ code: 'gp', name: 'General', sizes: [{ skuId: SKU_ID, skuCode: 'vm-gen-micro-1' }] }],
      },
    };
  }
  if (path === 'resource-groups') {
    return { success: true, data: [{ id: RESOURCE_GROUP_ID, name: 'example-group' }] };
  }
  if (path === 'resource/vpcs') return { success: true, data: [{ id: VPC_ID, name: 'prod-vpc' }], meta: { total: 1 } };
  if (path === `resource/vpcs/${VPC_ID}`)
    // Counts by child kind, which is what the API sends. A fixture of empty
    // arrays would encode a misreading rather than the wire, and could not
    // fail on a guard that tested `.length` of an object.
    return {
      success: true,
      data: {
        id: VPC_ID,
        deletion: {
          allowed: fixtureState.vpcDeletionVerdict.allowed,
          blockers: fixtureState.vpcDeletionVerdict.blockers,
          inFlight: fixtureState.vpcDeletionVerdict.inFlight,
          removes: { subnets: 0, publicIps: 0, nsgs: 1, vpnConnections: 0 },
        },
      },
    };
  if (path === `resource/vpcs/${VPC_ID}/subnets`) {
    // Narrowed by `search`, as the API narrows it, so a name that matches
    // nothing resolves to nothing — which is what the retry path depends on.
    const subnets = [
      { id: SUBNET_ID, name: 'web' },
      { id: 'subnet-app', name: 'app' },
      { id: 'subnet-db', name: 'db' },
    ];
    const term = typeof params?.search === 'string' ? params.search.toLowerCase() : undefined;
    const matched = term === undefined ? subnets : subnets.filter((s) => s.name.toLowerCase().includes(term));
    return { success: true, data: matched, meta: { total: matched.length } };
  }
  if (path === `resource/vpcs/${VPC_ID}/nsgs`) {
    // The listing really does narrow by `search`, to the names containing the
    // term. A fixture that ignores it cannot tell a name-filtered empty page
    // from a VPC with no groups, which is the whole of what the cases below
    // guard.
    // Every VPC owns an undeletable `default` group.
    const groups = [
      { id: 'default-nsg', name: 'default' },
      { id: NSG_ID, name: 'web-sg' },
    ];
    const term = typeof params?.search === 'string' ? params.search.toLowerCase() : undefined;
    const matched = term === undefined ? groups : groups.filter((g) => g.name.toLowerCase().includes(term));
    return { success: true, data: matched };
  }
  if (path === `resource/vpcs/${VPC_ID}/nsgs/${NSG_ID}`) {
    fixtureState.groupReads++;
    const rules =
      fixtureState.groupReads > 1 && fixtureState.rulesOnReread ? fixtureState.rulesOnReread : fixtureState.groupRules;
    return { success: true, data: { nsg: { id: NSG_ID, name: 'web-sg' }, rules } };
  }
  if (path === `resource/vpcs/${VPC_ID}/public-ips`) {
    return {
      success: true,
      data: [
        { id: IP_ID, ipAddress: '203.0.113.10', held: true },
        {
          id: ATTACHED_IP_ID,
          ipAddress: '203.0.113.11',
          state: 'ready',
          held: false,
          interfaceId: NIC_ID,
          virtualMachineId: VM_ID,
          virtualMachineName: 'app-01',
          operationState: 'detaching',
        },
      ],
    };
  }
  if (path === 'resource/l2-segments') return { success: true, data: [{ id: L2_ID, name: 'lab' }] };
  if (path === 'resource/virtual-machines') {
    return { success: true, data: [{ id: VM_ID, name: 'app-01' }], meta: { total: 1 } };
  }
  if (path === `resource/virtual-machines/${VM_ID}/network-interfaces`) {
    return {
      success: true,
      data: [
        { id: NIC_ID, world: 'vpc', vpcId: VPC_ID, subnetName: 'web', privateIp: '10.0.0.5' },
        { id: 'l2-nic', world: 'l2', vpcId: null },
      ],
    };
  }
  return { success: true, data: [] };
}

/**
 * Answers the job-status poll, so a command that follows its job can finish.
 *
 * `post` serves both the writes and `resource/jobs`, so it has to discriminate
 * on the path. Without this, a command that follows its job polls until the
 * test times out, while a command that never follows anything passes without
 * one because it never needs an answer.
 */
export function mockJobPolls(
  ended: { outcome: 'succeeded' | 'failed'; failureReason?: string },
  writeData?: Record<string, unknown>,
) {
  post.mockImplementation((path: string) =>
    Promise.resolve(
      path === 'resource/jobs'
        ? {
            success: true,
            data: {
              jobs: [{ id: 'job-1', outcome: ended.outcome, failureReason: ended.failureReason ?? null }],
              notFound: [],
            },
          }
        : { success: true, data: writeData ?? { job: { id: 'job-1' } } },
    ),
  );
}

/**
 * Answers a retry's 202 with a job, and the poll for that job with its end.
 *
 * The job id is one no other fixture uses, so a case can assert that the
 * poll asked for the id the 202 carried rather than a default.
 */
export function answerRetry(jobId: string): void {
  post.mockImplementation((path: string) =>
    Promise.resolve(
      path === 'resource/jobs'
        ? { success: true, data: { jobs: [{ id: jobId, outcome: 'succeeded' }], notFound: [] } }
        : { success: true, data: { job: { id: jobId } } },
    ),
  );
}

/** The bodies of every job poll the command made. */
export const polledFor = (): unknown[] =>
  post.mock.calls.filter(([p]) => p === 'resource/jobs').map(([, body]) => body);

export const lastBody = (mock: typeof post): Record<string, unknown> =>
  mock.mock.calls[mock.mock.calls.length - 1][1] as Record<string, unknown>;
export const queryFor = (path: string) => getCalls.find(([p]) => p === path)?.[1];

/**
 * Runs a command whose numeric flag carries a stray character, and asserts
 * that it is refused where it is typed: the sentence naming the flag and the
 * value, a non-zero exit, and nothing sent.
 */
export async function expectWholeNumberRefusal(
  run: (argv: string[]) => Promise<void>,
  argv: string[],
  flag: string,
): Promise<void> {
  const { CliExit } = await import('../lib/exit.js');
  await expect(run(argv)).rejects.toThrow(CliExit);
  expect(process.exitCode).toBe(1);
  expect(errors.join('\n')).toContain(`Invalid --${flag} '12x': give a whole number of 1 or more.`);
  expect(getCalls).toEqual([]);
  for (const sent of [post, put, del]) expect(sent).not.toHaveBeenCalled();
}

/** Clears what the last case recorded and posed, and captures stderr afresh. */
export function resetHarness(): void {
  getCalls.length = 0;
  fixtureState.vpcReadOverride = undefined;
  errors.length = 0;
  fixtureState.groupRules = [];
  fixtureState.rulesOnReread = undefined;
  fixtureState.groupReads = 0;
  fixtureState.vpcDeletionVerdict = {
    allowed: true,
    blockers: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
    inFlight: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
  };
  for (const mock of [post, put, del]) {
    mock.mockReset();
    mock.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });
  }
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
}
