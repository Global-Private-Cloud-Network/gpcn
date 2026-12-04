// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for VPCs, their subnets, security groups and
// public addresses. The fixtures and the helpers are shared through
// testSupport/vpcRequestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  DC_ID,
  VPC_ID,
  SUBNET_ID,
  NSG_ID,
  IP_ID,
  NIC_ID,
  RESOURCE_GROUP_ID,
  VPN_CONNECTION_ID,
  ApiErrorClass,
  getCalls,
  errors,
  saidOnStdout,
  post,
  put,
  del,
  fixtureState,
  routeGet,
  runner,
  mockJobPolls,
  answerRetry,
  polledFor,
  lastBody,
  queryFor,
  expectWholeNumberRefusal,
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
const { registerL2Segment } = await import('./l2segment.js');
const { registerVm } = await import('./vm.js');
const { validateRules } = await import('./vpcnsg.js');
const { ruleKey } = await import('../lib/vpc.js');

const run = runner([registerVpc, registerL2Segment, registerVm]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('public-ip attach --nic', () => {
  it('resolves a position within the named machine', async () => {
    // A value sent straight into the body would send a position as though it
    // were an id, to be refused, and accept an id belonging to another machine
    // without question.
    post.mockClear();
    await run(['vpc', 'public-ip', 'attach', VPC_ID, '203.0.113.10', '--vm', 'app-01', '--nic', '1']);
    expect(lastBody(post)).toMatchObject({ nicId: NIC_ID });
  });

  it('refuses --nic without --vm, before anything is sent', async () => {
    // An interface is resolved within one machine, so there is nothing to
    // resolve against on its own.
    post.mockClear();
    await expect(run(['vpc', 'public-ip', 'attach', VPC_ID, '203.0.113.10', '--nic', '1'])).rejects.toThrow();
    expect(errors.join('\n')).toMatch(/--nic needs --vm/);
    expect(post).not.toHaveBeenCalled();
  });
});

describe('vpc nsg create --rule', () => {
  it('refuses two identical rules, as a rules file already does', async () => {
    // Repeated --rule specs go through the validator as a file does, so
    // duplicates are caught locally with a message naming both rather than
    // going to the API and being refused there.
    post.mockClear();
    await expect(
      run([
        'vpc',
        'nsg',
        'create',
        VPC_ID,
        '--name',
        'web-sg',
        '--rule',
        'ingress tcp 443 0.0.0.0/0',
        '--rule',
        'ingress tcp 443 0.0.0.0/0',
      ]),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('vpc list', () => {
  it('refuses a --page that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['vpc', 'list', '--page', '12x'], 'page');
  });
});

describe('vpc nsg list', () => {
  it('refuses a --limit that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['vpc', 'nsg', 'list', 'prod-vpc', '--limit', '12x'], 'limit');
  });
});

describe('vpc list --status', () => {
  it('sends the status as a flat key, which is what this listing takes', async () => {
    // Unlike the resource endpoints, this one does not take filter[...], so
    // the status goes as a flat key.
    getCalls.length = 0;
    await run(['vpc', 'list', '--status', 'active']);
    const params = queryFor('resource/vpcs');
    expect(params?.status).toBe('active');
    expect(params).not.toHaveProperty('filter');
  });
});

describe('vpc create --dns', () => {
  it('sends the resolvers as an array', async () => {
    // Create-only on the API: a VPC's resolvers cannot be changed afterwards,
    // so create is the only time to set them.
    await run([
      'vpc',
      'create',
      '--name',
      'n',
      '--cidr',
      '10.0.0.0/16',
      '--datacenter',
      'CHI-1',
      '--dns',
      '1.1.1.1,9.9.9.9',
    ]);
    expect(lastBody(post)).toMatchObject({ dnsNameservers: ['1.1.1.1', '9.9.9.9'] });
  });

  it('refuses more than two, before anything is created', async () => {
    post.mockClear();
    await expect(
      run([
        'vpc',
        'create',
        '--name',
        'n',
        '--cidr',
        '10.0.0.0/16',
        '--datacenter',
        'CHI-1',
        '--dns',
        '1.1.1.1,9.9.9.9,8.8.8.8',
      ]),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses two that are the same', async () => {
    post.mockClear();
    await expect(
      run([
        'vpc',
        'create',
        '--name',
        'n',
        '--cidr',
        '10.0.0.0/16',
        '--datacenter',
        'CHI-1',
        '--dns',
        '1.1.1.1,1.1.1.1',
      ]),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('sends no resolvers key when the flag is absent', async () => {
    await run(['vpc', 'create', '--name', 'n', '--cidr', '10.0.0.0/16', '--datacenter', 'CHI-1']);
    expect(lastBody(post)).not.toHaveProperty('dnsNameservers');
  });
});

describe('vpc create', () => {
  it('sends the range and resolves the resource group, with nothing extra', async () => {
    await run([
      'vpc',
      'create',
      '--name',
      'prod-vpc',
      '--cidr',
      '10.150.0.0/16',
      '--description',
      'production',
      '--resource-group',
      'example-group',
      '--datacenter',
      'CHI-1',
    ]);
    expect(post.mock.calls[0][0]).toBe('resource/vpcs');
    expect(lastBody(post)).toEqual({
      name: 'prod-vpc',
      cidr: '10.150.0.0/16',
      datacenterId: DC_ID,
      description: 'production',
      resourceGroupId: RESOURCE_GROUP_ID,
    });
  });

  it('follows its create job when asked to wait, rather than calling a 202 "created"', async () => {
    // POST /resource/vpcs answers 202: the row exists at status `creating` and
    // a job is building it. Announcing "created." on that acknowledgment
    // claims a VPC the job is still building.
    mockJobPolls({ outcome: 'succeeded' }, { job: { id: 'job-1' }, resource: { id: VPC_ID, name: 'x' } });
    await run(['vpc', 'create', '--name', 'x', '--cidr', '10.150.0.0/16', '--datacenter', 'CHI-1', '--wait']);
    expect(post.mock.calls.some(([p]) => p === 'resource/jobs')).toBe(true);
    expect(saidOnStdout()).toContain('created.');
  });

  it('says the VPC is building, not created, when it has not waited', async () => {
    post.mockResolvedValueOnce({ success: true, data: { job: { id: 'job-1' }, resource: { id: VPC_ID, name: 'x' } } });
    await run(['vpc', 'create', '--name', 'x', '--cidr', '10.150.0.0/16', '--datacenter', 'CHI-1']);
    const said = saidOnStdout();
    expect(said).toContain('building');
    expect(said).not.toContain('created.');
  });

  it('acknowledges an overlap only when asked to', async () => {
    await run(['vpc', 'create', '--name', 'x', '--cidr', '10.150.0.0/16', '--datacenter', 'CHI-1', '--allow-overlap']);
    expect(lastBody(post).acknowledgeOverlap).toBe(true);
  });

  it('names the flag a user can type when the range overlaps', async () => {
    // The API says to re-send `acknowledgeOverlap: true`, which no CLI user can.
    post.mockRejectedValueOnce(
      new ApiErrorClass(409, 'CIDR overlaps existing VPC(s)', {
        error: {
          code: 'VPC_CIDR_OVERLAP_UNCONFIRMED',
          details: { overlapping: [{ name: 'other', cidr: '10.150.0.0/16' }] },
        },
      }),
    );
    await expect(
      run(['vpc', 'create', '--name', 'x', '--cidr', '10.150.0.0/20', '--datacenter', 'CHI-1']),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('--allow-overlap');
    expect(errors.join('\n')).toContain('other');
  });

  it('names the id even when the build fails, which is when it is needed', async () => {
    // A failed create job throws from inside the wait, so an id printed
    // afterwards is withheld at the one moment the caller needs it — to clean
    // up a VPC that did not finish building.
    mockJobPolls(
      { outcome: 'failed', failureReason: 'anchor create failed' },
      {
        job: { id: 'job-1' },
        resource: { id: VPC_ID, name: 'x' },
      },
    );

    await expect(
      run(['vpc', 'create', '--name', 'x', '--cidr', '10.150.0.0/16', '--datacenter', 'CHI-1', '--wait']),
    ).rejects.toThrow();

    expect(saidOnStdout()).toContain(VPC_ID);
  });
  it('puts the new id where every sibling create puts it', async () => {
    // `vpcId` sits beside the body the API returned, so a script reading the
    // new id finds a flat field, the way it reads `<thing>Id` elsewhere.
    post.mockResolvedValueOnce({ success: true, data: { job: { id: 'job-1' }, resource: { id: VPC_ID, name: 'x' } } });
    await run(['vpc', 'create', '--name', 'x', '--cidr', '10.150.0.0/16', '--datacenter', 'CHI-1', '--output', 'json']);
    const printed = JSON.parse(
      vi
        .mocked(console.log)
        .mock.calls.map((call) => String(call[0]))
        .join('\n'),
    );
    expect(printed.vpcId).toBe(VPC_ID);
    // The body stays as the API returned it, with the row under `resource`.
    expect(printed.resource.id).toBe(VPC_ID);
  });
});

describe('vpc update', () => {
  it("clears the description and the group with 'none'", async () => {
    await run(['vpc', 'update', VPC_ID, '--description', 'none', '--resource-group', 'none']);
    expect(lastBody(put)).toEqual({ description: null, resourceGroupId: null });
  });
});

/**
 * A VPC_NOT_EMPTY refusal, in the shape the API sends it.
 *
 * Typed and built here rather than written out per case. An untyped fixture
 * can leave `inFlight` out entirely, which the wire never does — so a case
 * can describe a state the platform cannot produce and still look like
 * evidence.
 */
interface ChildCounts {
  subnets: number;
  publicIps: number;
  nsgs: number;
  vpnConnections: number;
}
function notEmpty(
  blockers: ChildCounts,
  inFlight: ChildCounts = { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
) {
  return new ApiErrorClass(409, 'VPC is not empty', {
    error: { code: 'VPC_NOT_EMPTY', details: { blockers, inFlight } },
  });
}
describe('vpc delete', () => {
  it('explains a teardown still in progress instead of relaying the counts', async () => {
    del.mockRejectedValueOnce(
      notEmpty(
        { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      ),
    );
    await expect(run(['vpc', 'delete', VPC_ID, '--yes'])).rejects.toThrow();
    const said = errors.join('\n');
    expect(said).toContain('finishing earlier work');
    expect(said).toContain('--wait');
  });

  it('with --wait, waits for the teardown and then deletes', async () => {
    // The earlier teardown has no job to follow. Its signal is the VPC's own
    // deletion verdict, which this fixture reports as already allowed. The
    // delete that follows it does have a job, and is waited on.
    mockJobPolls({ outcome: 'succeeded' });
    del.mockRejectedValueOnce(
      notEmpty(
        { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      ),
    );
    await run(['vpc', 'delete', VPC_ID, '--yes', '--wait']);
    expect(del).toHaveBeenCalledTimes(2);
    expect(getCalls.some(([p]) => p === `resource/vpcs/${VPC_ID}`)).toBe(true);
    // The retry delete is followed like any other, so the job it started is
    // polled and the outcome is reported as a deletion rather than as a
    // dispatch. Without this, dropping the follow on this second call site
    // leaves the suite green.
    expect(post.mock.calls.some(([p]) => p === 'resource/jobs')).toBe(true);
    expect(saidOnStdout()).toContain('deleted.');
    expect(process.exitCode).toBe(0);
  });

  it('reports a failed teardown on the retry path rather than a deletion', async () => {
    // The other half: the same call site must not claim success when the
    // job it started failed.
    mockJobPolls({ outcome: 'failed', failureReason: 'data center rejected the teardown' });
    del.mockRejectedValueOnce(
      notEmpty(
        { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      ),
    );

    await expect(run(['vpc', 'delete', VPC_ID, '--yes', '--wait'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(2);
    expect(saidOnStdout()).not.toContain('deleted.');
    expect(errors.join('\n')).toContain('data center rejected the teardown');
  });

  it('rides out a transient read while waiting for an earlier teardown', async () => {
    // The wait polls the VPC's own deletion verdict, and a bare read gives the
    // whole delete up on one 503 during a teardown that is proceeding
    // normally, surfacing the error from inside the wait rather than as a
    // refusal.
    mockJobPolls({ outcome: 'succeeded' });
    del.mockRejectedValueOnce(
      notEmpty(
        { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      ),
    );
    let reads = 0;
    fixtureState.vpcReadOverride = () => {
      reads++;
      if (reads === 1) throw new ApiErrorClass(503, 'Service Unavailable');
      return { id: VPC_ID, deletion: { allowed: true } };
    };

    // The retry waits five seconds between reads, which is longer than the
    // default test timeout, so the clock is driven rather than waited on.
    vi.useFakeTimers();
    try {
      const done = run(['vpc', 'delete', VPC_ID, '--yes', '--wait']);
      await vi.advanceTimersByTimeAsync(6000);
      await done;
    } finally {
      vi.useRealTimers();
    }

    expect(reads).toBeGreaterThanOrEqual(2);
    expect(del).toHaveBeenCalledTimes(2);
    expect(process.exitCode).toBe(0);
  });

  it('gives up at once on a read failure that will not clear', async () => {
    // The other half: a 403 will not become a 200 by asking again, so the wait
    // must not sit there retrying until the timeout.
    del.mockRejectedValueOnce(
      notEmpty(
        { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      ),
    );
    let reads = 0;
    fixtureState.vpcReadOverride = () => {
      reads++;
      throw new ApiErrorClass(403, 'Forbidden');
    };

    // A non-transient read is fatal: it leaves the command, rather than being
    // swallowed into a per-VPC outcome.
    await expect(run(['vpc', 'delete', VPC_ID, '--yes', '--wait'])).rejects.toThrow();

    expect(reads).toBe(1);
    // Only the first delete was issued: the wait never reached the retry.
    expect(del).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBe(1);
  });

  it('follows the teardown job the 202 returns, rather than claiming the VPC is gone', async () => {
    // The endpoint answers 202: the VPC moves to `deleting` and a teardown job
    // is started. Reporting "deleted" on that acknowledgment calls a
    // teardown still running — and one that fails outright — a finished
    // deletion, and leaves --wait a no-op on this path: byte-identical output
    // and not one extra call, with it and without it.
    mockJobPolls({ outcome: 'succeeded' });
    await run(['vpc', 'delete', VPC_ID, '--yes', '--wait']);
    expect(
      post.mock.calls.some(
        ([p, body]) => p === 'resource/jobs' && (body as { jobIds: string[] }).jobIds.includes('job-1'),
      ),
    ).toBe(true);
    expect(process.exitCode).toBe(0);
  });

  it('reports a failed teardown as a failure, not as a deletion', async () => {
    mockJobPolls({ outcome: 'failed', failureReason: 'data center rejected the teardown' });
    await expect(run(['vpc', 'delete', VPC_ID, '--yes', '--wait'])).rejects.toThrow();
    const said = errors.join('\n');
    expect(said).toContain('teardown failed');
    expect(said).toContain('data center rejected');
    expect(saidOnStdout()).not.toContain('deleted.');
  });

  it('without --wait, names the job instead of claiming the deletion finished', async () => {
    // There is no other way to follow this up: the id is the whole handle.
    await run(['vpc', 'delete', VPC_ID, '--yes']);
    const said = saidOnStdout();
    expect(said).toContain('Deletion started');
    expect(said).not.toContain('deleted.');
    expect(said).toContain('job-1');
  });

  it('with --wait, does not wait on blockers only the caller can remove', async () => {
    del.mockRejectedValueOnce(notEmpty({ subnets: 1, publicIps: 0, nsgs: 1, vpnConnections: 0 }));
    await expect(run(['vpc', 'delete', VPC_ID, '--yes', '--wait'])).rejects.toThrow();
    expect(del).toHaveBeenCalledTimes(1);
  });

  it('names the job holding the VPC under the refusal', async () => {
    const HOLDER = 'f1cad9c0-d2c4-4ba3-a2a6-a7ada01289e7';
    del.mockRejectedValueOnce(
      new ApiErrorClass(409, 'prod-vpc is busy: create in progress.', {
        error: {
          code: 'RESOURCE_BUSY',
          statusCode: 409,
          details: {
            resourceType: 'vpc',
            resourceId: VPC_ID,
            heldBy: { jobId: HOLDER, resourceType: 'vpc', operation: 'create', verb: 'create' },
          },
        },
      }),
    );
    // The hint is a warning line, and stderr carries warnings as well as errors.
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });

    await expect(run(['vpc', 'delete', VPC_ID, '--yes'])).rejects.toThrow();

    const onStderr = [...errors, ...warned].join('\n');
    expect(onStderr).toContain('prod-vpc is busy: create in progress.');
    expect(onStderr).toContain(`Follow it with 'gpcn job wait ${HOLDER}' and retry once it ends.`);
  });

  it('refuses to wait on a VPC delete the platform accepted without naming a job', async () => {
    const { CliExit } = await import('../lib/exit.js');
    del.mockResolvedValueOnce({ success: true, data: {} });

    // The refusal counts against this VPC, and the loop's own failure after the
    // batch ends the command.
    await expect(run(['vpc', 'delete', VPC_ID, '--yes', '--wait'])).rejects.toThrow(CliExit);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      'The platform accepted the request without naming a job, so --wait cannot follow it.',
    );
    expect(saidOnStdout()).not.toContain('Deletion started');
  });

  it('names the holder when the retry after a teardown is refused', async () => {
    // The first delete meets a teardown still in flight, which the VPC's own
    // verdict then reports finished; the retry finds the VPC held by a job.
    const HOLDER = 'd2e72e07-dcc1-4fd5-96e9-25c9ad73beae';
    del
      .mockRejectedValueOnce(
        notEmpty(
          { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
          { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        ),
      )
      .mockRejectedValueOnce(
        new ApiErrorClass(409, 'prod-vpc is busy: delete in progress.', {
          error: {
            code: 'RESOURCE_BUSY',
            statusCode: 409,
            details: {
              resourceType: 'vpc',
              resourceId: VPC_ID,
              heldBy: { jobId: HOLDER, resourceType: 'vpc', operation: 'delete', verb: 'delete' },
            },
          },
        }),
      );
    fixtureState.vpcReadOverride = () => ({ id: VPC_ID, deletion: { allowed: true } });
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });

    await expect(run(['vpc', 'delete', VPC_ID, '--yes', '--wait'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(2);
    const onStderr = [...errors, ...warned].join('\n');
    expect(onStderr).toContain('prod-vpc is busy: delete in progress.');
    expect(onStderr).toContain(`Follow it with 'gpcn job wait ${HOLDER}' and retry once it ends.`);
  });

  it('names what the caller still has to remove', async () => {
    del.mockRejectedValueOnce(notEmpty({ subnets: 2, publicIps: 1, nsgs: 2, vpnConnections: 0 }));
    await expect(run(['vpc', 'delete', VPC_ID, '--yes'])).rejects.toThrow();
    // `nsgs` is already only the caller's own groups: the VPC's own default
    // group is counted under `removes` and goes with the delete job. The
    // fixture carries only keys the wire sends, so it can fail on the bug it
    // is written for.
    expect(errors.join('\n')).toContain('2 subnets, 1 public IP, 2 security groups');
  });

  it('names a security group as the blocker it is, rather than waiting out the timeout', async () => {
    // What this guards, in one case. `nsgs: 1` with everything else clear is the
    // state a tenant reaches by the only legal teardown order — subnets and
    // addresses go first, because a group cannot be deleted while a subnet
    // references it. Reading a key the wire does not send describes nothing, so
    // the command would fall through to "still finishing earlier work" and then
    // poll `deletion.allowed` until the timeout expired. That wait can never
    // succeed: the platform treats a blocker as blocking, so the one fact the
    // user needs would be the one thing never printed.
    del.mockRejectedValueOnce(notEmpty({ subnets: 0, publicIps: 0, nsgs: 1, vpnConnections: 0 }));
    // Caught rather than asserted on, so the assertions below still run under
    // a revert. Opened with `rejects.toThrow()`, this case would die on the
    // first line against a revert and pass only because an unmocked job poll
    // never terminates — nothing it asserts would be reached.
    //
    // The teardown wait and the job poll are both answered, for the same
    // reason: a revert must fail on what this asserts, in milliseconds, and
    // not by sitting in a poll nothing answers.
    fixtureState.vpcReadOverride = () => ({ id: VPC_ID, deletion: { allowed: true } });
    mockJobPolls({ outcome: 'succeeded' });
    await run(['vpc', 'delete', VPC_ID, '--yes', '--wait']).catch(() => undefined);
    expect(process.exitCode).toBe(1);
    // Refused outright, not retried: exactly one DELETE was sent.
    expect(del).toHaveBeenCalledTimes(1);
    const said = errors.join('\n');
    expect(said).toContain('1 security group');
    expect(said).toContain('Remove them first');
    expect(said).not.toContain('finishing earlier work');
    // And it must not have started polling for a teardown that is not running.
    expect(getCalls.some(([p]) => p === `resource/vpcs/${VPC_ID}`)).toBe(false);
  });

  it('spends --timeout once across both waits, not once in each', async () => {
    // The VPC_NOT_EMPTY path waits twice: once for the teardown already
    // running, then once for the job the retry DELETE starts. Both legs share
    // the one budget, so the flag names the real worst case rather than half
    // of it.
    del.mockRejectedValueOnce(
      notEmpty(
        { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      ),
    );
    // The teardown clears half way through the budget, and the job that
    // follows never reaches a terminal state, so what is left decides when
    // the command gives up.
    let reads = 0;
    fixtureState.vpcReadOverride = () => {
      reads++;
      return { id: VPC_ID, deletion: { allowed: reads > 10 } };
    };
    post.mockImplementation((path: string) =>
      Promise.resolve(
        path === 'resource/jobs'
          ? { success: true, data: { jobs: [{ id: 'job-1', outcome: null }], notFound: [] } }
          : { success: true, data: { job: { id: 'job-1' } } },
      ),
    );

    let settled = false;
    vi.useFakeTimers();
    try {
      const done = run(['vpc', 'delete', VPC_ID, '--yes', '--wait', '--timeout', '100']).catch(() => undefined);
      void done.then(() => {
        settled = true;
      });
      // A little past the whole budget. Spent twice it would still be
      // waiting here, with another 100 seconds to go.
      await vi.advanceTimersByTimeAsync(105_000);
      // Asserted before the await, so a budget spent twice fails here rather
      // than by hanging until the test runner gives up.
      expect(settled).toBe(true);
      await done;
    } finally {
      vi.useRealTimers();
    }

    expect(del).toHaveBeenCalledTimes(2);
  });
  it('stops the batch when the first delete itself is refused command-wide', async () => {
    // A CliExit from the DELETE is rethrown, as on the job-poll leg. Recorded
    // as that VPC failing, it sends the loop on to the next one, repeating a
    // refusal that cannot improve.
    const { CliExit } = await import('../lib/exit.js');
    const SECOND = '44444444-4444-4444-8444-444444444445';
    del.mockReset();
    del.mockRejectedValue(new CliExit(1));

    await expect(run(['vpc', 'delete', VPC_ID, SECOND, '--yes'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(1);
  });

  it('stops the batch when the retry leg is refused command-wide', async () => {
    // The third leg: a VPC refused for VPC_NOT_EMPTY waits for the earlier
    // teardown and deletes again, and a command-wide refusal there is not
    // counted against the VPC either.
    const { CliExit } = await import('../lib/exit.js');
    const SECOND = '44444444-4444-4444-8444-444444444445';
    del.mockReset();
    del
      .mockRejectedValueOnce(
        notEmpty(
          { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
          { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
        ),
      )
      .mockRejectedValue(new CliExit(1));
    fixtureState.vpcReadOverride = () => ({ id: VPC_ID, deletion: { allowed: true } });

    await expect(run(['vpc', 'delete', VPC_ID, SECOND, '--yes', '--wait'])).rejects.toThrow();

    // The first VPC: refused, waited, retried. Nothing for the second.
    expect(del).toHaveBeenCalledTimes(2);
  });
  it('stops the batch on a command-wide refusal, rather than blaming one VPC', async () => {
    // Were the catch that contains a poll error unconditional, a fail()
    // arriving through the poll — no API key, an unsafe base URL — would be
    // recorded as one VPC's problem and the loop would try the next.
    const { CliExit } = await import('../lib/exit.js');
    const SECOND = '44444444-4444-4444-8444-444444444445';
    post.mockImplementation((path: string) =>
      path === 'resource/jobs'
        ? Promise.reject(new CliExit(1))
        : Promise.resolve({ success: true, data: { job: { id: 'job-1' } } }),
    );

    await expect(run(['vpc', 'delete', VPC_ID, SECOND, '--yes', '--wait'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(1);
  });
  it('still deletes the rest of a batch when one job poll cannot be retried', async () => {
    // waitForJobs does not throw for a job that failed, but it does rethrow a
    // poll error it cannot retry. finishVpcDelete is called outside
    // deleteVpc's try, so uncontained that throw escapes the per-VPC boundary
    // and the delete loop with it: a key whose token expires during the first
    // VPC's teardown wait leaves the second and third never sent a DELETE at
    // all.
    const SECOND = '44444444-4444-4444-8444-444444444445';
    const THIRD = '44444444-4444-4444-8444-444444444446';
    post.mockImplementation((path: string) =>
      path === 'resource/jobs'
        ? Promise.reject(new ApiErrorClass(403, 'Forbidden'))
        : Promise.resolve({ success: true, data: { job: { id: 'job-1' } } }),
    );

    await expect(run(['vpc', 'delete', VPC_ID, SECOND, THIRD, '--yes', '--wait'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(3);
    expect(errors.join('\n')).toContain('could not follow the teardown job');
  });

  it('says a VPN connection blocks the delete when the refusal names only that', async () => {
    del.mockRejectedValueOnce(notEmpty({ subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 1 }));
    await expect(run(['vpc', 'delete', VPC_ID, '--yes'])).rejects.toThrow();
    expect(errors.join('\n')).toContain('1 VPN connection');
    expect(process.exitCode).toBe(1);
  });
});

describe('vpc subnet delete, part way through', () => {
  it('reports the deletions it started when a later one is refused', async () => {
    // A subnet delete is irreversible the moment it is accepted, and the API
    // refuses one that still has an interface attached. A refusal does not
    // end the loop: the remaining subnets are still attempted, and the job ids
    // of the deletions already started are reported rather than lost.
    del
      .mockResolvedValueOnce({ success: true, data: { job: { id: 'job-web' } } })
      .mockRejectedValueOnce(new ApiErrorClass(409, 'Cannot delete a subnet with 1 attached network interface(s).'))
      .mockResolvedValueOnce({ success: true, data: { job: { id: 'job-db' } } });

    await expect(run(['vpc', 'subnet', 'delete', VPC_ID, 'web', 'app', 'db', '--yes'])).rejects.toThrow();

    // Every subnet was attempted, not just the ones before the refusal.
    expect(del).toHaveBeenCalledTimes(3);
    const said = saidOnStdout();
    expect(said).toContain('Deletion started for subnet web');
    expect(said).toContain('Deletion started for subnet db');
    // And the refused one is not announced as started, which is the half a
    // hoisted success line would slip past.
    expect(said).not.toContain('Deletion started for subnet app');
    // In the order they were named, each against its own path.
    expect(del.mock.calls.map((c) => c[0])).toEqual([
      `resource/vpcs/${VPC_ID}/subnets/${SUBNET_ID}`,
      `resource/vpcs/${VPC_ID}/subnets/subnet-app`,
      `resource/vpcs/${VPC_ID}/subnets/subnet-db`,
    ]);
    // The refusal is reported, and names the subnet it belongs to.
    expect(errors.join('\n')).toContain('app');
    // Partial success is still a failure overall.
    expect(process.exitCode).toBe(1);
  });

  it('deletes the subnets named before an unrecognized one, deliberately', async () => {
    // The trade that comes with resolving inside the loop: a typo is that
    // subnet's failure rather than a refusal before anything is sent, so it
    // does not stop the names after it and does not spare the names before
    // it. A plain typo can therefore leave a partly applied destructive
    // change, which is recorded here so the semantics is a choice rather than
    // an accident.
    del.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });
    await expect(run(['vpc', 'subnet', 'delete', VPC_ID, 'web', 'app', 'dbb', '--yes'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(2);
    expect(errors.join('\n')).toContain('dbb');
    expect(process.exitCode).toBe(1);
  });
  it('keeps the machine error code on a per-subnet refusal', async () => {
    // An in-loop catch that prints the message alone loses what the house
    // printer adds: the code the API sent, and the redacted body under
    // GPCN_DEBUG. The details ride on the local double, the class the command
    // sees, so `describeApiError` reads the code off them.
    del.mockReset();
    del.mockRejectedValue(
      Object.assign(new ApiErrorClass(409, 'Cannot delete a subnet with 1 attached network interface(s).'), {
        details: { error: { code: 'SUBNET_IN_USE' } },
      }),
    );

    await expect(run(['vpc', 'subnet', 'delete', VPC_ID, 'web', '--yes'])).rejects.toThrow();

    expect(errors.join('\n')).toContain('(SUBNET_IN_USE)');
  });
  it('keeps going when one name has stopped resolving, which is the retry case', async () => {
    // After a partial run the caller repeats the same command. Resolving every
    // argument up front would fail the whole retry on the one subnet that had
    // already succeeded, so the ones still to do would never be touched.
    del.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });
    await expect(run(['vpc', 'subnet', 'delete', VPC_ID, 'gone', 'web', '--yes'])).rejects.toThrow();
    // 'gone' does not resolve; 'web' still does and is deleted.
    expect(del).toHaveBeenCalledTimes(1);
    expect(saidOnStdout()).toContain('Deletion started for subnet web');
    expect(process.exitCode).toBe(1);
  });
});

describe('every route to a rule is held to the same CIDR', () => {
  // `--rule` goes through the file validator, which checks this, and so does
  // `rule add --cidr`. A route that sends the same malformed value straight
  // to the API gives one mistake two different answers.
  it('refuses a host address given to --rule, before anything is sent', async () => {
    await expect(
      run(['vpc', 'nsg', 'create', VPC_ID, '--name', 'web', '--rule', 'ingress tcp 443 10.0.1.0/16']),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('10.0.1.0/16');
    expect(post).not.toHaveBeenCalled();
  });

  it('answers a malformed --rule once, not twice', async () => {
    // parseRuleSpec reports its own error and ends the command. Catching
    // that sentinel as though it were a validation failure prints its
    // message again, so every malformed rule gets a second line saying
    // nothing.
    await expect(
      run(['vpc', 'nsg', 'create', VPC_ID, '--name', 'web', '--rule', 'sideways tcp 443 0.0.0.0/0']),
    ).rejects.toThrow();

    const said = errors.filter((line) => line.trim().length > 0);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('sideways');
  });
  it('refuses one given to rule add, before reading the group', async () => {
    await expect(
      run([
        'vpc',
        'nsg',
        'rule',
        'add',
        VPC_ID,
        'web-sg',
        '--direction',
        'ingress',
        '--protocol',
        'tcp',
        '--port',
        '443',
        '--cidr',
        '10.0.1.0/16',
      ]),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('10.0.1.0/16');
    expect(put).not.toHaveBeenCalled();
  });
});
describe('a security group name that does not match', () => {
  it('never claims the VPC has no security groups', async () => {
    // The lookup searches by name, so an empty result means "no group called
    // that" and says nothing about what the VPC holds. Reading it as the whole
    // inventory produced "This VPC has no security groups yet." for a single
    // mistyped letter — a sentence that cannot be true, because every VPC is
    // created with a default group and that group cannot be deleted.
    await expect(run(['vpc', 'nsg', 'get', VPC_ID, 'web-sq'])).rejects.toThrow();
    const said = errors.join('\n');
    expect(said).toContain('Security group not found in this VPC: "web-sq"');
    expect(said).not.toContain('no security groups yet');
  });

  it('lists the groups the VPC does have, so the typo is obvious', async () => {
    await expect(run(['vpc', 'nsg', 'get', VPC_ID, 'web-sq'])).rejects.toThrow();
    const said = errors.join('\n');
    expect(said).toContain('Available:');
    expect(said).toContain('web-sg');
  });

  it('lists every group, not only the ones a partial match happened to find', async () => {
    // A re-query guarded on the first result being empty is not enough.
    // `web` matches web-sg, so the listing is never refreshed and `default` —
    // the group every VPC is created with and cannot delete — is missing from
    // the very list that is meant to make the typo obvious.
    await expect(run(['vpc', 'nsg', 'get', VPC_ID, 'web'])).rejects.toThrow();
    const said = errors.join('\n');
    expect(said).toContain('web-sg');
    expect(said).toContain('default');
  });
});

describe('vpc get deletion pre-flight', () => {
  it('shows what is holding the VPC', async () => {
    // The verdict's sets are counts by child kind, not lists of names. Read as
    // arrays, `.length` is undefined on each and `undefined > 0` is false, so
    // this section never prints — the CLI's only pre-flight answer to "why
    // will a delete be refused" shows nothing at all.
    fixtureState.vpcDeletionVerdict = {
      allowed: false,
      blockers: { subnets: 2, publicIps: 1, nsgs: 1, vpnConnections: 0 },
      inFlight: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
    };
    await run(['vpc', 'get', VPC_ID]);
    const said = saidOnStdout();
    expect(said).toContain('Deletion:');
    expect(said).toContain('blocked by  2 subnets, 1 public IP, 1 security group');
  });

  it('separates what must be waited for from what can be removed', async () => {
    fixtureState.vpcDeletionVerdict = {
      allowed: false,
      blockers: { subnets: 1, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      inFlight: { subnets: 0, publicIps: 2, nsgs: 0, vpnConnections: 0 },
    };
    await run(['vpc', 'get', VPC_ID]);
    const said = saidOnStdout();
    expect(said).toContain('blocked by  1 subnet');
    expect(said).toContain('in flight   2 public IPs');
  });

  it('says why a delete is refused when no child is holding it', async () => {
    // Every count zero and still refused means the VPC's own status refuses:
    // a job owns it. Saying nothing there leaves the refusal unexplained.
    fixtureState.vpcDeletionVerdict = {
      allowed: false,
      blockers: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
      inFlight: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
    };
    await run(['vpc', 'get', VPC_ID]);
    expect(saidOnStdout()).toContain('work already running on this VPC');
  });

  it('stays quiet when the VPC can simply be deleted', async () => {
    await run(['vpc', 'get', VPC_ID]);
    expect(saidOnStdout()).not.toContain('Deletion:');
  });

  it('names a VPN connection as the blocker when it is the only one', async () => {
    fixtureState.vpcDeletionVerdict = {
      allowed: false,
      blockers: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 1 },
      inFlight: { subnets: 0, publicIps: 0, nsgs: 0, vpnConnections: 0 },
    };
    await run(['vpc', 'get', VPC_ID]);
    expect(saidOnStdout()).toContain('blocked by  1 VPN connection');
  });
});

describe('vpc get', () => {
  it('says which job holds the VPC', async () => {
    const holder = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
    fixtureState.vpcReadOverride = () => ({
      id: VPC_ID,
      status: 'creating',
      heldBy: { jobId: holder, resourceType: 'vpc', operation: 'create', verb: 'create' },
    });

    await run(['vpc', 'get', VPC_ID]);

    const plain = saidOnStdout().replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
    expect(plain).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });
});

describe('vpc retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0101-4000-8000-000000000101');

    await run(['vpc', 'retry', 'prod-vpc', '--wait']);

    expect(post.mock.calls[0]).toEqual([`resource/vpcs/${VPC_ID}/retry`, {}]);
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0101-4000-8000-000000000101'] });
  });
});

describe('vpc subnet', () => {
  it('sends --prefix as a JSON number', async () => {
    // The string "24" is a 422 on the live API.
    await run(['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'web', '--prefix', '24']);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/subnets`);
    expect(lastBody(post)).toEqual({ name: 'web', prefix: 24 });
  });

  it('sends an exact block as cidr, with no prefix', async () => {
    await run(['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'web', '--cidr', '10.150.4.0/24']);
    expect(lastBody(post)).toEqual({ name: 'web', cidr: '10.150.4.0/24' });
  });

  it('reports the subnet the 202 already returned, without waiting for the job', async () => {
    // The create answers with the subnet row beside the job, so the id exists
    // as soon as the request returns. Discarded, it leaves `--output json`
    // without `--wait` reporting `subnetId: null` for a subnet that is plainly
    // there, which a script reads as "nothing was made".
    post.mockResolvedValueOnce({
      success: true,
      data: { job: { id: 'job-1' }, resource: { id: SUBNET_ID, name: 'web', state: 'creating' } },
    });
    await run(['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'web', '--prefix', '24', '--output', 'json']);
    const doc = JSON.parse(saidOnStdout()) as { jobId: string; subnetId: string | null };
    expect(doc.subnetId).toBe(SUBNET_ID);
    expect(doc.jobId).toBe('job-1');
  });

  it('refuses a --prefix that is not a whole number as typed, before sending anything', async () => {
    await expectWholeNumberRefusal(
      run,
      ['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'w', '--prefix', '12x'],
      'prefix',
    );
    for (const raw of ['0x18', '2.4e1', ' 24 ', '', '1.5', '24x']) {
      await expect(run(['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'w', '--prefix', raw])).rejects.toThrow();
    }
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses --cidr with --prefix before sending anything', async () => {
    await expect(
      run(['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'w', '--cidr', '10.150.4.0/24', '--prefix', '24']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('resolves a security group by name without naming a datacenter', async () => {
    // A VPC is one datacenter, and that listing rejects an unknown query key,
    // so sending datacenterId here would be a 422 rather than a filter.
    await run(['vpc', 'subnet', 'create', 'prod-vpc', '--name', 'web', '--nsg', 'web-sg']);
    expect(queryFor(`resource/vpcs/${VPC_ID}/nsgs`)).not.toHaveProperty('datacenterId');
    expect(lastBody(post).nsgId).toBe(NSG_ID);
  });

  it('filters the listing with flat keys, not filter[...]', async () => {
    await run(['vpc', 'subnet', 'list', 'prod-vpc', '--state', 'ready']);
    const query = queryFor(`resource/vpcs/${VPC_ID}/subnets`);
    expect(query?.state).toBe('ready');
    expect(query).not.toHaveProperty('filter');
  });

  it('retries by posting an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0102-4000-8000-000000000102');

    await run(['vpc', 'subnet', 'retry', 'prod-vpc', 'web', '--wait']);

    expect(post.mock.calls[0]).toEqual([`resource/vpcs/${VPC_ID}/subnets/${SUBNET_ID}/retry`, {}]);
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0102-4000-8000-000000000102'] });
  });
});

describe('vpc nsg retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0103-4000-8000-000000000103');

    await run(['vpc', 'nsg', 'retry', 'prod-vpc', 'web-sg', '--wait']);

    expect(post.mock.calls[0]).toEqual([`resource/vpcs/${VPC_ID}/nsgs/${NSG_ID}/retry`, {}]);
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0103-4000-8000-000000000103'] });
  });
});

describe('vpc nsg rule', () => {
  const ssh = {
    id: 'rule-ssh',
    direction: 'ingress',
    protocol: 'tcp',
    portRangeMin: 22,
    portRangeMax: 22,
    remoteCidr: '203.0.113.7/32',
    description: 'admin',
  };

  it('adds to the existing set, sending every rule without its id', async () => {
    fixtureState.groupRules = [ssh];
    await run([
      'vpc',
      'nsg',
      'rule',
      'add',
      'prod-vpc',
      'web-sg',
      '--protocol',
      'tcp',
      '--port',
      '8000-8100',
      '--cidr',
      '0.0.0.0/0',
    ]);
    expect(put.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/nsgs/${NSG_ID}/rules`);
    expect(lastBody(put)).toEqual({
      rules: [
        {
          direction: 'ingress',
          protocol: 'tcp',
          portRangeMin: 22,
          portRangeMax: 22,
          remoteCidr: '203.0.113.7/32',
          description: 'admin',
        },
        {
          direction: 'ingress',
          protocol: 'tcp',
          portRangeMin: 8000,
          portRangeMax: 8100,
          remoteCidr: '0.0.0.0/0',
          description: null,
        },
      ],
    });
  });

  it('sends null ports for a portless protocol', async () => {
    await run(['vpc', 'nsg', 'rule', 'add', 'prod-vpc', 'web-sg', '--protocol', 'icmp', '--cidr', '0.0.0.0/0']);
    const [rule] = (lastBody(put).rules as Record<string, unknown>[]).slice(-1);
    expect(rule.portRangeMin).toBeNull();
    expect(rule.portRangeMax).toBeNull();
  });

  it('writes nothing when the rule is already there, whatever its description', async () => {
    fixtureState.groupRules = [ssh];
    await run([
      'vpc',
      'nsg',
      'rule',
      'add',
      'prod-vpc',
      'web-sg',
      '--protocol',
      'tcp',
      '--port',
      '22',
      '--cidr',
      '203.0.113.7/32',
      '--description',
      'other words',
    ]);
    expect(put).not.toHaveBeenCalled();
  });

  it('writes nothing if the rules changed while the command ran', async () => {
    // The replace endpoint has no version check; without the re-read this
    // silently deletes the rule a colleague just added.
    fixtureState.groupRules = [ssh];
    fixtureState.rulesOnReread = [ssh, { ...ssh, id: 'rule-new', portRangeMin: 443, portRangeMax: 443 }];
    await expect(
      run([
        'vpc',
        'nsg',
        'rule',
        'add',
        'prod-vpc',
        'web-sg',
        '--protocol',
        'udp',
        '--port',
        '53',
        '--cidr',
        '0.0.0.0/0',
      ]),
    ).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('counts a description-only edit as a change', async () => {
    fixtureState.groupRules = [ssh];
    fixtureState.rulesOnReread = [{ ...ssh, description: 'edited by someone else' }];
    await expect(
      run([
        'vpc',
        'nsg',
        'rule',
        'add',
        'prod-vpc',
        'web-sg',
        '--protocol',
        'udp',
        '--port',
        '53',
        '--cidr',
        '0.0.0.0/0',
      ]),
    ).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('removes by id and keeps the rest', async () => {
    fixtureState.groupRules = [ssh, { ...ssh, id: 'rule-https', portRangeMin: 443, portRangeMax: 443 }];
    await run(['vpc', 'nsg', 'rule', 'remove', 'prod-vpc', 'web-sg', 'rule-ssh']);
    const rules = lastBody(put).rules as Record<string, unknown>[];
    expect(rules).toHaveLength(1);
    expect(rules[0].portRangeMin).toBe(443);
  });

  /** A rule a site-to-site VPN connection wrote into the group. */
  const tunnel = {
    id: 'rule-vpn',
    direction: 'ingress',
    protocol: 'all',
    portRangeMin: null,
    portRangeMax: null,
    remoteCidr: '10.20.0.0/16',
    description: null,
    vpnConnectionId: VPN_CONNECTION_ID,
  };

  /**
   * The cell under a header, on the line that holds the needle.
   *
   * A row read as a whole could not tell a value under the right header from
   * the same value under the wrong one: the connection id and the description
   * swapped would still put both on the line.
   */
  const cellUnder = (header: string, needle: string): string => {
    // The header is colored; the cells are compared as plain text. The
    // escape is built rather than written, which the lint rule forbids.
    const color = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
    // Table lines only: the key-value block above the table has a
    // Description row of its own, and it carries no column rule.
    const lines = saidOnStdout()
      .replace(color, '')
      .split('\n')
      .filter((l) => l.includes('│'));
    const headerLine = lines.find((l) => l.includes(header));
    const row = lines.find((l) => l.includes(needle));
    expect(headerLine, `a header line containing ${header}`).toBeDefined();
    expect(row, `a row containing ${needle}`).toBeDefined();
    const headers = (headerLine ?? '').split('│').map((h) => h.trim());
    const cells = (row ?? '').split('│').map((c) => c.trim());
    return cells[headers.indexOf(header)] ?? '';
  };

  it('shows the VPN connection that wrote a rule, and a dash for one a person wrote', async () => {
    fixtureState.groupRules = [ssh, tunnel];
    await run(['vpc', 'nsg', 'get', 'prod-vpc', 'web-sg']);
    expect(cellUnder('VPN connection', 'rule-ssh')).toBe('—');
    expect(cellUnder('Description', 'rule-ssh')).toBe('admin');
    expect(cellUnder('VPN connection', 'rule-vpn')).toBe(VPN_CONNECTION_ID);
  });

  it('accepts a rules file saved from nsg get, dropping id and vpnConnectionId on write', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpcn-rules-'));
    try {
      const file = path.join(dir, 'rules.json');
      fs.writeFileSync(file, JSON.stringify({ nsg: { id: NSG_ID, name: 'web-sg' }, rules: [ssh, tunnel] }));
      await run(['vpc', 'nsg', 'rule', 'set', 'prod-vpc', 'web-sg', '--file', file, '--yes']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(lastBody(put)).toEqual({
      rules: [
        {
          direction: 'ingress',
          protocol: 'tcp',
          portRangeMin: 22,
          portRangeMax: 22,
          remoteCidr: '203.0.113.7/32',
          description: 'admin',
        },
        {
          direction: 'ingress',
          protocol: 'all',
          portRangeMin: null,
          portRangeMax: null,
          remoteCidr: '10.20.0.0/16',
          description: null,
        },
      ],
    });
  });

  it('warns before removing a rule a VPN connection owns', async () => {
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });
    fixtureState.groupRules = [ssh, tunnel];
    await run(['vpc', 'nsg', 'rule', 'remove', 'prod-vpc', 'web-sg', 'rule-vpn']);
    expect(warned.join('\n')).toContain(
      `Rule rule-vpn belongs to VPN connection ${VPN_CONNECTION_ID}; removing it takes the rule away from that connection for good.`,
    );
    expect(lastBody(put).rules).toHaveLength(1);
  });

  it('warns only for the owned rule being removed, not for one that stays', async () => {
    const OTHER_VPN_CONNECTION_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });
    const kept = {
      ...tunnel,
      id: 'rule-vpn-2',
      remoteCidr: '10.30.0.0/16',
      vpnConnectionId: OTHER_VPN_CONNECTION_ID,
    };
    fixtureState.groupRules = [ssh, tunnel, kept];
    await run(['vpc', 'nsg', 'rule', 'remove', 'prod-vpc', 'web-sg', 'rule-vpn']);
    expect(warned).toEqual([
      expect.stringContaining(
        `Rule rule-vpn belongs to VPN connection ${VPN_CONNECTION_ID}; removing it takes the rule away from that connection for good.`,
      ),
    ]);
    expect(lastBody(put).rules).toContainEqual({
      direction: 'ingress',
      protocol: 'all',
      portRangeMin: null,
      portRangeMax: null,
      remoteCidr: '10.30.0.0/16',
      description: null,
    });
  });

  /** Writes a rules file into a directory of its own, runs `rule set` on it, and removes it. */
  async function setRulesFrom(rules: Record<string, unknown>[]): Promise<void> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpcn-rules-'));
    try {
      const file = path.join(dir, 'rules.json');
      fs.writeFileSync(file, JSON.stringify({ nsg: { id: NSG_ID, name: 'web-sg' }, rules }));
      await run(['vpc', 'nsg', 'rule', 'set', 'prod-vpc', 'web-sg', '--file', file, '--yes']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  const sshWire = {
    direction: 'ingress',
    protocol: 'tcp',
    portRangeMin: 22,
    portRangeMax: 22,
    remoteCidr: '203.0.113.7/32',
    description: 'admin',
  };

  it('warns before a rules file drops a rule a VPN connection owns', async () => {
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });
    fixtureState.groupRules = [ssh, tunnel];
    await setRulesFrom([ssh]);
    expect(warned).toEqual([
      expect.stringContaining(
        `Rule rule-vpn belongs to VPN connection ${VPN_CONNECTION_ID}; removing it takes the rule away from that connection for good.`,
      ),
    ]);
    expect(lastBody(put)).toEqual({ rules: [sshWire] });
  });

  it('stays quiet when the rules file keeps the owned rule', async () => {
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });
    fixtureState.groupRules = [ssh, tunnel];
    await setRulesFrom([ssh, tunnel]);
    expect(warned).toEqual([]);
    expect(lastBody(put)).toEqual({
      rules: [
        sshWire,
        {
          direction: 'ingress',
          protocol: 'all',
          portRangeMin: null,
          portRangeMax: null,
          remoteCidr: '10.20.0.0/16',
          description: null,
        },
      ],
    });
  });
});

describe('a VPC belongs to one datacenter', () => {
  it('filters the VPC listing by datacenter, the one place that filter survives', async () => {
    // Of the four VPC listings this is the only one whose query still accepts
    // a datacenter. The other three reject it as an unknown key.
    await run(['vpc', 'list', '--datacenter', 'CHI-1']);
    expect(queryFor('resource/vpcs')?.datacenterId).toBe(DC_ID);
  });

  it('sends no datacenter on the listings that would refuse one', async () => {
    await run(['vpc', 'nsg', 'list', 'prod-vpc']);
    expect(queryFor(`resource/vpcs/${VPC_ID}/nsgs`)).not.toHaveProperty('datacenterId');

    await run(['vpc', 'public-ip', 'list', 'prod-vpc']);
    expect(queryFor(`resource/vpcs/${VPC_ID}/public-ips`)).not.toHaveProperty('datacenterId');
  });

  it('acquires an address with no body at all', async () => {
    // The VPC decides the site, so the acquire takes no fields; a datacenterId
    // is an unknown key.
    await run(['vpc', 'public-ip', 'acquire', 'prod-vpc']);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/public-ips`);
    expect(lastBody(post)).toEqual({});
  });
});

describe('nsg create --rule', () => {
  it('turns a rule spec into the wire shape', async () => {
    await run(['vpc', 'nsg', 'create', 'prod-vpc', '--name', 'web', '--rule', 'ingress tcp 443 0.0.0.0/0']);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/nsgs`);
    expect(lastBody(post)).toEqual({
      name: 'web',
      rules: [
        {
          direction: 'ingress',
          protocol: 'tcp',
          portRangeMin: 443,
          portRangeMax: 443,
          remoteCidr: '0.0.0.0/0',
          description: null,
        },
      ],
    });
  });

  it('takes several rules and keeps their order', async () => {
    await run([
      'vpc',
      'nsg',
      'create',
      'prod-vpc',
      '--name',
      'web',
      '--rule',
      'ingress tcp 8000-8100 10.0.0.0/8',
      '--rule',
      'egress all any 0.0.0.0/0',
    ]);
    const rules = lastBody(post).rules as Record<string, unknown>[];
    expect(rules).toHaveLength(2);
    expect(rules[0]).toMatchObject({ portRangeMin: 8000, portRangeMax: 8100, remoteCidr: '10.0.0.0/8' });
    expect(rules[1]).toMatchObject({ direction: 'egress', protocol: 'all', portRangeMin: null, portRangeMax: null });
  });

  it('refuses a spec that is not four fields, rather than guessing', async () => {
    // "ingress tcp 443" and "ingress icmp 0.0.0.0/0" have the same shape, so a
    // shorter form would have to guess which field was left out. Guessing
    // wrong here writes the wrong firewall rule.
    await expect(
      run(['vpc', 'nsg', 'create', 'prod-vpc', '--name', 'web', '--rule', 'ingress tcp 443']),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('<direction> <protocol> <port> <cidr>');
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses a port on a protocol that has none', async () => {
    await expect(
      run(['vpc', 'nsg', 'create', 'prod-vpc', '--name', 'web', '--rule', 'ingress icmp 22 0.0.0.0/0']),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('tcp and udp only');
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses an unknown direction or protocol', async () => {
    await expect(
      run(['vpc', 'nsg', 'create', 'prod-vpc', '--name', 'web', '--rule', 'sideways tcp 443 0.0.0.0/0']),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('ingress or egress');
  });

  it('refuses --rule together with --rules-file', async () => {
    await expect(
      run([
        'vpc',
        'nsg',
        'create',
        'prod-vpc',
        '--name',
        'web',
        '--rule',
        'ingress tcp 443 0.0.0.0/0',
        '--rules-file',
        'rules.json',
      ]),
    ).rejects.toThrow();
    expect(errors.join('\n')).toContain('not both');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('validateRules', () => {
  it('refuses two rules that differ only in description, as the API does', () => {
    const rule = { direction: 'ingress', protocol: 'tcp', portRangeMin: 22, portRangeMax: 22, remoteCidr: '0.0.0.0/0' };
    expect(() => validateRules([rule, { ...rule, description: 'again' }])).toThrow(/same rule/);
  });

  it('refuses ports on a portless protocol', () => {
    expect(() =>
      validateRules([
        { direction: 'ingress', protocol: 'icmp', portRangeMin: 1, portRangeMax: 1, remoteCidr: '0.0.0.0/0' },
      ]),
    ).toThrow(/tcp and udp/);
  });

  it('accepts the object form the API itself uses', () => {
    expect(validateRules({ rules: [{ direction: 'egress', protocol: 'all', remoteCidr: '0.0.0.0/0' }] })).toHaveLength(
      1,
    );
  });

  it('refuses a rule naming the port anything but portRangeMin/Max', () => {
    // The worst kind of defect: the rules the CLI sends are rebuilt from the
    // fields it knows, so an unrefused `port: 22` is dropped and the rule goes
    // out with both port bounds null — every TCP port from that CIDR —
    // reported as a success. The API's own schema is strict and refuses the
    // file, so the CLI would widen a firewall that curl would not.
    for (const key of ['port', 'ports', 'portRange', 'fromPort', 'porRangeMin']) {
      expect(() =>
        validateRules([{ direction: 'ingress', protocol: 'tcp', remoteCidr: '203.0.113.7/32', [key]: 22 }]),
      ).toThrow(new RegExp(`unknown field "${key}"`));
    }
  });

  it('names the offending key so the reader is sent to the right field', () => {
    // A user writes the flag names they know; a message naming only the
    // missing remoteCidr gets exactly that fixed, and the port vanishes
    // unremarked. The message points at the field that is actually wrong.
    const err = (() => {
      try {
        validateRules([{ direction: 'ingress', protocol: 'tcp', port: 22, cidr: '0.0.0.0/0' }]);
        return '';
      } catch (e) {
        return (e as Error).message;
      }
    })();
    expect(err).toContain('"port"');
    expect(err).toContain('"cidr"');
    expect(err).toContain('portRangeMin');
  });

  it('keeps the id the API tolerates, so a group read back can be sent back', () => {
    // `nsg get --output json` emits an id per rule, and the API accepts it on
    // write. Rejecting unknown fields must not break that round trip.
    const read = {
      id: '6c8e1e0e-1111-4111-8111-111111111111',
      direction: 'egress',
      protocol: 'all',
      portRangeMin: null,
      portRangeMax: null,
      remoteCidr: '10.0.0.0/8',
      description: null,
    };
    const [out] = validateRules([read]);
    expect(out.remoteCidr).toBe('10.0.0.0/8');
    // The id is dropped on the way to the wire, which is what the replace
    // endpoint expects; it is accepted on the way in, which is the point.
    expect(out).not.toHaveProperty('id');
  });

  it('judges ports the way the API does', () => {
    const base = { direction: 'ingress', protocol: 'tcp', remoteCidr: '0.0.0.0/0' };
    expect(() => validateRules([{ ...base, portRangeMin: 443 }])).toThrow(/together/);
    expect(() => validateRules([{ ...base, portRangeMax: 443 }])).toThrow(/together/);
    expect(() => validateRules([{ ...base, portRangeMin: 0, portRangeMax: 0 }])).toThrow(/1 to 65535/);
    expect(() => validateRules([{ ...base, portRangeMin: 70000, portRangeMax: 70000 }])).toThrow(/1 to 65535/);
    expect(() => validateRules([{ ...base, portRangeMin: 22.5, portRangeMax: 22.5 }])).toThrow(/whole number/);
    expect(() => validateRules([{ ...base, portRangeMin: '443', portRangeMax: '443' }])).toThrow(/whole number/);
    expect(() => validateRules([{ ...base, portRangeMin: 100, portRangeMax: 50 }])).toThrow(/above portRangeMax/);
    // Both omitted is the legitimate "every port" form, and stays legitimate.
    expect(validateRules([base])).toHaveLength(1);
  });

  it('judges a CIDR the way the API does', () => {
    const base = { direction: 'ingress', protocol: 'tcp' };
    for (const bad of ['not-a-cidr', '203.0.113.7/24', '10.0.1.0/16', '999.999.999.999/32', '10.0.0.0/33']) {
      expect(() => validateRules([{ ...base, remoteCidr: bad }]), bad).toThrow(/network address/);
    }
    // A leading zero is octal to some parsers downstream, so 010.0.0.0 would
    // quietly become 8.0.0.0. The API refuses it and so does this. The case has
    // to be one that passes every other rule, or it proves nothing:
    // 010.50.0.0/8 is rejected by the network-address rule on its own, so with
    // it the leading-zero check could be deleted and the test still pass.
    expect(() => validateRules([{ ...base, remoteCidr: '010.0.0.0/8' }])).toThrow(/network address/);
    expect(() => validateRules([{ ...base, remoteCidr: '192.168.001.0/24' }])).toThrow(/network address/);
    for (const good of ['0.0.0.0/0', '203.0.113.0/24', '10.0.0.0/8', '192.168.1.1/32']) {
      expect(validateRules([{ ...base, remoteCidr: good }]), good).toHaveLength(1);
    }
  });

  it('agrees with the API on whitespace, which it trims before comparing', () => {
    const rule = { direction: 'ingress', protocol: 'tcp', remoteCidr: '10.0.0.0/8' };
    expect(() => validateRules([rule, { ...rule, remoteCidr: ' 10.0.0.0/8 ' }])).toThrow(/same rule/);
    expect(validateRules([{ ...rule, remoteCidr: ' 10.0.0.0/8 ' }])[0].remoteCidr).toBe('10.0.0.0/8');
  });

  it('gives the same identity to rules that differ only in whitespace', () => {
    // ruleKey is asserted directly, not through validateRules, because that
    // path trims in toWireRule first and so passes whatever ruleKey does.
    //
    // What this protects is the duplicate check: the API trims before it
    // compares, so two rules differing only in whitespace are one rule there
    // and have to be one rule here. Not the concurrency fingerprint: both
    // sides of that comparison come from the API through the same reader and
    // are trimmed alike, so they cannot disagree.
    const untrimmed = { direction: 'ingress' as const, protocol: 'tcp' as const, remoteCidr: ' 10.0.0.0/8 ' };
    const trimmed = { ...untrimmed, remoteCidr: '10.0.0.0/8' };
    expect(ruleKey(untrimmed)).toBe(ruleKey(trimmed));
  });

  it('holds a description to the length the API allows', () => {
    const base = { direction: 'ingress', protocol: 'tcp', remoteCidr: '0.0.0.0/0' };
    expect(() => validateRules([{ ...base, description: 'x'.repeat(256) }])).toThrow(/255/);
    expect(() => validateRules([{ ...base, description: 42 }])).toThrow(/must be text/);
    expect(validateRules([{ ...base, description: 'x'.repeat(255) }])).toHaveLength(1);
  });
});

describe('vpc public-ip', () => {
  it('detaches with no body at all', async () => {
    // The detach schema refuses any key.
    await run(['vpc', 'public-ip', 'detach', 'prod-vpc', '203.0.113.10']);
    expect(post.mock.calls[0]).toEqual([`resource/vpcs/${VPC_ID}/public-ips/${IP_ID}/detach`]);
  });

  it("attaches to a machine's interface in this VPC, by address", async () => {
    await run(['vpc', 'public-ip', 'attach', 'prod-vpc', '203.0.113.10', '--vm', 'app-01']);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/public-ips/${IP_ID}/attach`);
    expect(lastBody(post)).toEqual({ nicId: NIC_ID });
  });

  it('refuses a list --limit that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['vpc', 'public-ip', 'list', 'prod-vpc', '--limit', '12x'], 'limit');
  });

  it('filters held addresses with the string the API parses', async () => {
    await run(['vpc', 'public-ip', 'list', 'prod-vpc', '--held']);
    expect(queryFor(`resource/vpcs/${VPC_ID}/public-ips`)?.held).toBe('true');
  });

  it('names the interface an attached address is bound to', async () => {
    await run(['vpc', 'public-ip', 'list', 'prod-vpc']);
    const row = saidOnStdout()
      .split('\n')
      .find((l) => l.includes('203.0.113.11'));
    expect(row).toBeDefined();
    expect(row).toContain(NIC_ID);
  });

  it('shows no interface for a held address', async () => {
    await run(['vpc', 'public-ip', 'list', 'prod-vpc']);
    const row = saidOnStdout()
      .split('\n')
      .find((l) => l.includes('203.0.113.10'));
    expect(row).toBeDefined();
    expect(row).toContain('(held)');
    expect(row).toMatch(/\(held\)\s+.*—/);
    expect(row).not.toContain(NIC_ID);
  });

  it('shows the operation in flight on an address beside its binding', async () => {
    await run(['vpc', 'public-ip', 'list', 'prod-vpc']);
    const row = saidOnStdout()
      .split('\n')
      .find((l) => l.includes('203.0.113.11'));
    expect(row).toBeDefined();
    const cells = (row ?? '').split('│').map((c) => c.trim());
    // State, operation, machine, interface: still bound while the detach
    // runs, because the binding changes only once the job has done so.
    expect(cells.slice(3, 7)).toEqual(['ready', 'detaching', 'app-01', NIC_ID]);
  });

  it('retries by posting an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0104-4000-8000-000000000104');

    await run(['vpc', 'public-ip', 'retry', 'prod-vpc', IP_ID, '--wait']);

    expect(post.mock.calls[0]).toEqual([`resource/vpcs/${VPC_ID}/public-ips/${IP_ID}/retry`, {}]);
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0104-4000-8000-000000000104'] });
  });
});
