// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the VM networking commands and the VPC side of them. The fixtures and the
// helpers are shared through testSupport/vpcRequestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  VPC_ID,
  SUBNET_ID,
  IP_ID,
  L2_ID,
  VM_ID,
  OTHER_VM_ID,
  NIC_ID,
  ApiErrorClass,
  getCalls,
  post,
  put,
  del,
  fixtureState,
  routeGet,
  runner,
  lastBody,
  resetHarness,
} from '../testSupport/vpcRequestBodyHarness.js';

vi.mock('../api/client.js', async (importOriginal) => ({
  // The real helpers travel with the stubbed requests, so a command that
  // formats an error itself renders it the way the rest of the CLI does.
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: Record<string, unknown>) => {
    getCalls.push([path, params]);
    if (path === `resource/vpcs/${VPC_ID}` && fixtureState.vpcReadOverride) {
      // Resolved through a thenable rather than try/catch plus
      // Promise.reject: the lint rule wants a rejection reason it can prove is
      // an Error, and letting the override's own throw escape gives that.
      const override = fixtureState.vpcReadOverride;
      return Promise.resolve().then(() => ({ success: true, data: override() }));
    }
    return Promise.resolve(routeGet(path, params));
  },
  post: (...args: unknown[]) => post(...args),
  put: (...args: unknown[]) => put(...args),
  del: (...args: unknown[]) => del(...args),
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { registerVpc } = await import('./vpc.js');
const { registerVm } = await import('./vm.js');

const run = runner([registerVpc, registerVm]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('vm and VPC networking', () => {
  const create = [
    'vm',
    'create',
    '--name',
    'app-01',
    '--datacenter',
    'CHI-1',
    '--image',
    'Ubuntu 24.04 LTS',
    '--size',
    'vm-gen-micro-1',
  ];

  it('places a VM on a subnet by name and attaches a held address by its address', async () => {
    await run([...create, '--subnet', 'web', '--vpc', 'prod-vpc', '--held-ip', '203.0.113.10']);
    const body = lastBody(post);
    expect(body.subnetId).toBe(SUBNET_ID);
    expect(body.publicIpId).toBe(IP_ID);
    // Mutually exclusive with publicIpId on the API.
    expect(body).not.toHaveProperty('acquirePublicIp');
    expect(body).not.toHaveProperty('networkInterfaces');
  });

  it('asks for --vpc rather than guessing which VPC a subnet name belongs to', async () => {
    await expect(run([...create, '--subnet', 'web'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('attaches exactly one kind of network interface', async () => {
    await run(['vm', 'attach-network', 'app-01', '--l2-segment', 'lab']);
    expect(lastBody(post)).toEqual({ l2SegmentId: L2_ID });

    post.mockClear();
    await expect(
      run(['vm', 'attach-network', 'app-01', '--l2-segment', 'lab', '--subnet', SUBNET_ID]),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('releases addresses one machine at a time, since the bulk delete takes only ids', async () => {
    await run(['vm', 'delete', VM_ID, OTHER_VM_ID, '--release-public-ips', '--yes']);
    expect(post).not.toHaveBeenCalled();
    expect(del.mock.calls).toEqual([
      [`resource/virtual-machines/${VM_ID}`, undefined, { releasePublicIps: true }],
      [`resource/virtual-machines/${OTHER_VM_ID}`, undefined, { releasePublicIps: true }],
    ]);
  });

  it('carries the disposition on an interface removal', async () => {
    await run(['vm', 'detach-network', 'app-01', '--nic', NIC_ID, '--release-public-ips', '--yes']);
    expect(del.mock.calls[0]).toEqual([
      `resource/virtual-machines/${VM_ID}/network-interfaces/${NIC_ID}`,
      undefined,
      { releasePublicIps: true },
    ]);
  });
});
