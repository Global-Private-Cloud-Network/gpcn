// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// The fixtures, the mocked-client state and the command runner the request-body
// suites share. Each suite declares its own `vi.mock` calls, which vitest
// hoists per file, and points their factories at what this module exports.
// It imports none of the modules those suites mock, so a factory can read
// its exports when it runs.

import { expect, vi } from 'vitest';
import { Command } from 'commander';

/**
 * Contract guards for the request bodies.
 *
 * The API's request schemas are strict, so a field name it does not accept —
 * `configuration` for `skuId`, `cidr` for `cidrBlock`, `vmId` for
 * `virtualMachineId` — is a 400. The shapes the suites assert are the ones the
 * API accepts; if one drifts, that is a deliberate API change and the suite
 * should be updated alongside it.
 *
 * Fixtures mirror the real catalog responses, so the suites also cover the
 * name-to-UUID resolution the create commands depend on.
 */

const DC_ID = '11111111-1111-4111-8111-111111111111';
const IMAGE_ID = '22222222-2222-4222-8222-222222222222';
const SKU_ID = '33333333-3333-4333-8333-333333333333';
const VOLUME_SKU_ID = '44444444-4444-4444-8444-444444444444';
const SSH_KEY_ID = '55555555-5555-4555-8555-555555555555';
const SUBNET_ID = '66666666-6666-4666-8666-666666666666';
const L2_SEGMENT_ID = '16161616-1616-4161-8161-161616161616';
const SERIES_ID = '88888888-8888-4888-8888-888888888888';
const RESCUE_ISO_ID = '77777777-7777-4777-8777-777777777777';
const CUSTOM_IMAGE_ID = '99999999-9999-4999-8999-999999999999';
const CUSTOM_ROLE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SYSTEM_ROLE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_USER_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const VM_ID = '11111111-2222-3333-4444-555555555555';
const NIC_ID = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const NIC_2_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddd222';
const NIC_3_ID = 'dddddddd-dddd-4ddd-8ddd-ddddddddd333';
const OTHER_VM_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const VOLUME_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const OTHER_VOLUME_ID = '12121212-1212-4121-8121-121212121212';
const OTHER_SSH_KEY_ID = '13131313-1313-4131-8131-131313131313';
const RESOURCE_GROUP_ID = '14141414-1414-4141-8141-141414141414';
const OTHER_RESOURCE_GROUP_ID = '15151515-1515-4151-8151-151515151515';
const BOUND_IP_ID = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';

export {
  DC_ID,
  IMAGE_ID,
  SKU_ID,
  VOLUME_SKU_ID,
  SSH_KEY_ID,
  SUBNET_ID,
  L2_SEGMENT_ID,
  SERIES_ID,
  RESCUE_ISO_ID,
  CUSTOM_IMAGE_ID,
  CUSTOM_ROLE_ID,
  SYSTEM_ROLE_ID,
  USER_ID,
  OTHER_USER_ID,
  VM_ID,
  NIC_ID,
  NIC_2_ID,
  NIC_3_ID,
  OTHER_VM_ID,
  VOLUME_ID,
  OTHER_VOLUME_ID,
  OTHER_SSH_KEY_ID,
  RESOURCE_GROUP_ID,
  OTHER_RESOURCE_GROUP_ID,
  BOUND_IP_ID,
};

/** Every GET the commands make, so query construction can be asserted. */
export const getCalls: [string, unknown][] = [];
/**
 * Detail reads one test answers itself, by path.
 *
 * The shared fixtures describe healthy resources other cases depend on, so a
 * resource a job is holding, or one a failed create parked, is posed here
 * rather than written into them.
 */
export const detailOverrides = new Map<string, unknown>();
/** Lines the commands printed to stdout, for assertions on reported outcomes. */
export const logged: string[] = [];
export const errors: string[] = [];
export const printed = (): string[] => logged;
export const ApiErrorClass = class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
};
export const post = vi.fn();
export const put = vi.fn();
export const del = vi.fn();
export const patch = vi.fn();
export const apiRequest = vi.fn();
/** The hidden prompt, for a secret flag given with no value. */
export const promptMock = vi.fn();

/** Routes a GET to the catalog fixture the resolvers expect. */
export function routeGet(path: string): unknown {
  if (path === 'resource/data-centers') {
    return { success: true, data: [{ id: DC_ID, name: 'Chicago 1', code: 'CHI-1', gpuEnabled: false }] };
  }
  if (path.endsWith('/virtual-machine-images')) {
    return {
      success: true,
      data: [{ id: 1, name: 'Linux', images: [{ id: IMAGE_ID, name: 'Ubuntu 24.04 LTS', source: 'catalog' }] }],
    };
  }
  if (path.endsWith('/virtual-machine-sizes')) {
    return {
      success: true,
      data: {
        datacenterId: DC_ID,
        categories: [
          {
            code: 'general-purpose',
            name: 'General Purpose',
            sizes: [{ skuId: SKU_ID, name: 'G-Small-1', skuCode: 'vm-gen-small-1', cpu: 4, ram: 8, disk: 100 }],
          },
        ],
      },
    };
  }
  if (path.endsWith('/volume-sizes')) {
    return {
      success: true,
      data: {
        datacenterId: DC_ID,
        volumeTypes: [
          {
            componentCode: 'vol-add-ssd',
            name: '1GB Additional SSD Storage',
            availableSizes: [{ skuId: VOLUME_SKU_ID, sizeGb: 256, displayName: 'Additional 256GB SSD Volume' }],
          },
        ],
      },
    };
  }
  if (path === 'resource/ssh-keys') {
    return { success: true, data: [{ id: SSH_KEY_ID, name: 'example-ssh-key' }], meta: { total: 1 } };
  }
  if (path === 'resource/l2-segments') {
    return { success: true, data: [{ id: L2_SEGMENT_ID, name: 'lab' }], meta: { total: 1 } };
  }
  // vm resize reads the VM first to learn which datacenter's catalog to search,
  // and vm create --wait reads it for its status.
  if (/^resource\/virtual-machines\/[0-9a-f-]{36}$/i.test(path)) {
    return {
      success: true,
      data: {
        id: '11111111-2222-3333-4444-555555555555',
        name: 'app-01',
        status: 'Running',
        datacenter: { id: DC_ID, name: 'Chicago 1' },
      },
    };
  }
  // Rescue ISOs come from custom-images behind an imageType filter, not from
  // the VM image catalog.
  if (path === 'resource/custom-images') {
    return {
      success: true,
      data: [
        { id: RESCUE_ISO_ID, name: 'Example Rescue ISO', imageType: 'iso' },
        { id: CUSTOM_IMAGE_ID, name: 'Example Template', imageType: 'template' },
      ],
    };
  }
  // The platform sends isSystem as a boolean.
  if (path === 'roles') {
    return {
      success: true,
      data: [
        { id: SYSTEM_ROLE_ID, name: 'tenant-admin', displayName: 'Tenant Administrator', isSystem: true },
        { id: CUSTOM_ROLE_ID, name: 'example-viewer', displayName: 'Example Viewer', isSystem: false },
      ],
    };
  }
  if (path === `roles/${CUSTOM_ROLE_ID}`) {
    return {
      success: true,
      data: {
        id: CUSTOM_ROLE_ID,
        name: 'example-viewer',
        isSystem: false,
        permissions: [
          { resource: 'vm', action: 'read' },
          { resource: 'vpc', action: 'read' },
        ],
      },
    };
  }
  if (path === `roles/${SYSTEM_ROLE_ID}`) {
    return { success: true, data: { id: SYSTEM_ROLE_ID, name: 'tenant-admin', isSystem: true, permissions: [] } };
  }
  // Every list fixture carries meta.total: the row-count footer is only printed
  // when the API reports one, so a fixture without it cannot catch a footer
  // that is missing its table-only guard.
  if (['resource/virtual-machines', 'resource/gpu', 'resource/volumes'].includes(path)) {
    return { success: true, data: [{ id: VM_ID, name: 'app-01' }], meta: { total: 1 } };
  }
  if (path === 'resource-groups') {
    return { success: true, data: [{ id: RESOURCE_GROUP_ID, name: 'example-group' }] };
  }
  if (path === 'users') {
    return { success: true, data: [{ id: USER_ID, email: 'someone@example.com', name: 'Someone' }] };
  }
  if (path === 'users/me') {
    return {
      success: true,
      data: {
        id: 'u-1',
        email: 'someone@example.com',
        firstName: 'Some',
        lastName: 'One',
        entityId: '17171717-1717-4171-8171-171717171717',
        entityName: 'Example',
        roles: [],
        permissions: ['vm:read', 'vm:create', 'volume:read'],
      },
    };
  }
  if (path === 'audit-logs/events') {
    return { success: true, data: [], meta: { total: 0 } };
  }
  if (path === 'audit-logs/retention') {
    return { success: true, data: { retentionMonths: 12 } };
  }
  if (path === 'resource/gpu/inventory') {
    return {
      success: true,
      data: { series: [{ id: SERIES_ID, name: 'NVIDIA RTX A6000 Series', code: 'nvidia-rtx_a6000-series' }] },
    };
  }
  if (path === `resource/virtual-machines/${VM_ID}/network-interfaces`) {
    // Three, with distinct ids. A one-element fixture cannot fail on the
    // contract that gives an index its meaning: with one interface, selecting
    // by position, by reversed position or by a zero-based offset all return
    // the same row, so any re-ordering inside the resolver stayed green.
    return {
      success: true,
      data: [{ id: NIC_ID, isPrimary: true }, { id: NIC_2_ID }, { id: NIC_3_ID }],
    };
  }
  if (path === `resource/virtual-machines/${VM_ID}/network-interfaces/${NIC_ID}`) {
    return {
      success: true,
      data: {
        id: NIC_ID,
        networkInterface: 1,
        isPrimary: 1,
        world: 'vpc',
        vpcName: 'prod-vpc',
        subnetName: 'web',
        cidrBlock: '10.0.0.0/24',
        privateIp: '10.0.0.5',
        publicIp: '203.0.113.11',
        publicIpId: BOUND_IP_ID,
        macAddress: '02:00:17:ab:cd:ef',
        operationState: 'attached',
        operationError: null,
        // The bound address on its way off the interface, still named on it.
        publicIpOperationState: 'detaching',
      },
    };
  }
  return { success: true, data: [] };
}

/** A runner over a fresh command tree holding the given groups, so each suite installs what it exercises. */
export function runner(registers: ((program: Command) => void)[]): (argv: string[]) => Promise<void> {
  return async (argv: string[]): Promise<void> => {
    const program = new Command();
    program.exitOverride();
    for (const register of registers) register(program);
    await program.parseAsync(['node', 'gpcn', ...argv]);
  };
}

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
  process.exitCode = 0;
  await expect(run(argv)).rejects.toThrow(CliExit);
  expect(process.exitCode).toBe(1);
  expect(errors.join('\n')).toContain(`Invalid --${flag} '12x': give a whole number of 1 or more.`);
  expect(getCalls).toEqual([]);
  for (const sent of [post, put, del, patch, apiRequest]) expect(sent).not.toHaveBeenCalled();
}

/** Clears what the last case recorded and captures stdout and stderr afresh. */
export function resetHarness(): void {
  getCalls.length = 0;
  detailOverrides.clear();
  post.mockReset();
  patch.mockReset();
  apiRequest.mockReset();
  apiRequest.mockResolvedValue({ success: true });
  put.mockReset();
  del.mockReset();
  promptMock.mockReset();
  post.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });
  put.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });
  del.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });
  logged.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(' '));
  });
  errors.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
}

/**
 * Answers a retry's 202 with a job, and the poll for that job with its end.
 *
 * Each retry case asserts the poll asked for the id the 202 carried, so the
 * job is given an id no other fixture uses.
 */
export function answerRetry(jobId: string, resourceId: string): void {
  post.mockImplementation((path: string) =>
    Promise.resolve(
      path === 'resource/jobs'
        ? { success: true, data: { jobs: [{ id: jobId, outcome: 'succeeded', resourceId }], notFound: [] } }
        : { success: true, data: { job: { id: jobId } } },
    ),
  );
}

/** The bodies of every job poll the command made. */
export function polledFor(): unknown[] {
  return post.mock.calls.filter(([path]) => path === 'resource/jobs').map(([, body]) => body);
}

/** Stdout as a reader sees it, whether or not the terminal was given color codes. */
export function plainOutput(): string {
  return logged.join('\n').replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
}

/** What a detail read carries for a row a failed create parked and a job now holds. */
export function parkedAndHeld(holder: string, resourceType: string): Record<string, unknown> {
  return {
    failureReason: 'No capacity left in CHI-1',
    heldBy: { jobId: holder, resourceType, operation: 'create', verb: 'create' },
  };
}
