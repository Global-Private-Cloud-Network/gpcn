// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

/**
 * Guards for `gpcn vpc vpn gateway`.
 *
 * The gateway is why this group exists at all: the API refuses a tunnel with
 * `VPN_GATEWAY_REQUIRED` until the VPC has one, and without these commands the
 * CLI has no way to create it — a tunnel can be described but never built.
 * So the first thing asserted here is simply that the three verbs are
 * reachable, because without them no tunnel can be built.
 *
 * The create's body is empty: the kind comes from the data center and the
 * address is assigned, so a key invented here is a 422 rather than a no-op.
 *
 * The one behavior worth more than the shapes is the re-read after `--wait`.
 * A create answers 202 with `address: null`, and the address is the single
 * field the far side cannot be configured without: the create returns null
 * and the gateway reports its address once ready.
 */

const VPC_ID = '55555555-5555-4555-8555-555555555555';
const GATEWAY_ID = '66666666-6666-4666-8666-666666666666';
const JOB_ID = '77777777-7777-4777-8777-777777777777';

const getCalls: string[] = [];
const post = vi.fn();
const del = vi.fn();
const maybeWaitAll = vi.fn(() => Promise.resolve(undefined));
const requireConfirm = vi.fn((_message: string, _yes: boolean) => Promise.resolve(undefined));

/** The gateway as a read returns it once ready. */
let gatewayRow: Record<string, unknown> = {
  id: GATEWAY_ID,
  vpcId: VPC_ID,
  kind: 'router',
  state: 'ready',
  address: '203.0.113.124',
  reservedBlock: null,
  failureReason: null,
  heldBy: null,
  createdAt: '2026-10-14T15:30:29.000Z',
  updatedAt: '2026-10-14T15:30:35.000Z',
};

function routeGet(path: string): unknown {
  if (path === 'resource/vpcs') {
    return { success: true, data: [{ id: VPC_ID, name: 'prod-vpc' }], meta: { total: 1 } };
  }
  if (path === `resource/vpcs/${VPC_ID}`) return { success: true, data: { id: VPC_ID, name: 'prod-vpc' } };
  if (path === `resource/vpcs/${VPC_ID}/vpn-gateway`) return { success: true, data: gatewayRow };
  return { success: true, data: [] };
}

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string) => {
    getCalls.push(path);
    return Promise.resolve(routeGet(path));
  },
  post: (...args: unknown[]) => post(...args),
  del: (...args: unknown[]) => del(...args),
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

vi.mock('../lib/jobs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/jobs.js')>()),
  maybeWaitAll: (...args: unknown[]) => maybeWaitAll(...(args as [])),
}));

vi.mock('../lib/confirm.js', () => ({
  requireConfirm: (...args: unknown[]) => requireConfirm(...(args as [string, boolean])),
}));

const { registerVpc } = await import('./vpc.js');

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerVpc(program);
  await program.parseAsync(['node', 'gpcn', ...argv]);
}

const saidOnStdout = (): string =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => call.map(String).join(' '))
    .join('\n');

/** The text a reader sees, whether or not the terminal was given color codes. */
const withoutColor = (text: string): string =>
  text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');

const saidOnStderr = (): string =>
  vi
    .mocked(console.warn)
    .mock.calls.map((call) => call.map(String).join(' '))
    .join('\n');

/** The gateway subcommands the program actually exposes. */
function gatewayVerbs(): string[] {
  const program = new Command();
  registerVpc(program);
  const vpc = program.commands.find((c) => c.name() === 'vpc');
  const vpn = vpc?.commands.find((c) => c.name() === 'vpn');
  const gateway = vpn?.commands.find((c) => c.name() === 'gateway');
  return (gateway?.commands ?? []).map((c) => c.name()).sort();
}

/**
 * Puts the gateway where a create leaves it, and makes the wait what settles it.
 *
 * Both `--wait` tests exist to pin that the row is read after the job, and a
 * fixture that is already ready with an address agrees with a command that
 * reads it first. With this, moving the read above the wait prints the
 * creating row and the test fails.
 */
function settleOnlyAfterTheWait(): void {
  gatewayRow = {
    ...gatewayRow,
    state: 'creating',
    address: null,
    heldBy: { jobId: JOB_ID, resourceType: 'vpc_vpn_gateway', operation: 'create', verb: 'create' },
  };
  maybeWaitAll.mockImplementation(() => {
    gatewayRow = { ...gatewayRow, state: 'ready', address: '203.0.113.124', heldBy: null };
    return Promise.resolve(undefined);
  });
}

beforeEach(() => {
  getCalls.length = 0;
  post.mockReset();
  del.mockReset();
  maybeWaitAll.mockReset();
  requireConfirm.mockReset();
  post.mockResolvedValue({
    success: true,
    data: { job: { id: JOB_ID }, resource: { id: GATEWAY_ID, address: null } },
  });
  del.mockResolvedValue({ success: true, data: { job: { id: JOB_ID }, resource: { id: GATEWAY_ID } } });
  gatewayRow = {
    id: GATEWAY_ID,
    vpcId: VPC_ID,
    kind: 'router',
    state: 'ready',
    address: '203.0.113.124',
    reservedBlock: null,
    failureReason: null,
    heldBy: null,
    createdAt: '2026-10-14T15:30:29.000Z',
    updatedAt: '2026-10-14T15:30:35.000Z',
  };
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the gateway group exists', () => {
  it('exposes get, create, retry and delete under `vpc vpn gateway`', () => {
    // The whole point of the change: without the group, a VPC built by this
    // CLI could never carry a tunnel.
    expect(gatewayVerbs()).toEqual(['create', 'delete', 'get', 'retry']);
  });
});

describe('vpc vpn gateway create', () => {
  it('posts to the VPC-scoped gateway path with an empty body', async () => {
    await run(['vpc', 'vpn', 'gateway', 'create', 'prod-vpc']);
    expect(post).toHaveBeenCalledTimes(1);
    const [path, body] = post.mock.calls[0];
    expect(path).toBe(`resource/vpcs/${VPC_ID}/vpn-gateway`);
    // Empty, not undefined: the API refuses any key here.
    expect(body).toEqual({});
  });

  it('re-reads the gateway after --wait and prints the address peers dial', async () => {
    settleOnlyAfterTheWait();

    await run(['vpc', 'vpn', 'gateway', 'create', 'prod-vpc', '--wait']);

    // The create's own answer carries address: null, so the address can only
    // come from a read after the job. Reverting the re-read makes this fail.
    const reads = getCalls.filter((p) => p === `resource/vpcs/${VPC_ID}/vpn-gateway`);
    expect(reads.length).toBe(1);
    expect(saidOnStdout()).toContain('203.0.113.124');
  });

  it('does not claim an address without --wait, and names the command that shows one', async () => {
    await run(['vpc', 'vpn', 'gateway', 'create', 'prod-vpc']);

    expect(getCalls.filter((p) => p === `resource/vpcs/${VPC_ID}/vpn-gateway`)).toEqual([]);
    const out = saidOnStdout();
    expect(out).not.toContain('203.0.113.124');
    expect(out).toContain('vpc vpn gateway get');
  });

  it('writes the ready gateway, not the 202, under --output json --wait', async () => {
    // A script wants the address for the same reason a person does. The 202
    // carries address: null, so printing it would hand the caller a document
    // that cannot configure anything.
    settleOnlyAfterTheWait();

    await run(['vpc', 'vpn', 'gateway', 'create', 'prod-vpc', '--wait', '--output', 'json']);
    const parsed = JSON.parse(saidOnStdout());
    expect(parsed.address).toBe('203.0.113.124');
    expect(parsed.state).toBe('ready');
  });

  it('writes the 202 under --output json without --wait, and no prose', async () => {
    await run(['vpc', 'vpn', 'gateway', 'create', 'prod-vpc', '--output', 'json']);
    const out = saidOnStdout();
    const parsed = JSON.parse(out);
    expect(parsed.job.id).toBe(JOB_ID);
    // Prose on stdout would corrupt the document.
    expect(out).not.toMatch(/creation started/i);
  });

  it('warns rather than inventing one when a waited gateway still reports no address', async () => {
    gatewayRow = { ...gatewayRow, state: 'creating', address: null };
    await run(['vpc', 'vpn', 'gateway', 'create', 'prod-vpc', '--wait']);
    expect(saidOnStderr()).toContain('no address yet');
  });
});

describe('vpc vpn gateway retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job it started', async () => {
    const retryJob = '9a1b2c3d-0201-4000-8000-000000000201';
    post.mockImplementation((path: string) =>
      Promise.resolve(
        path === 'resource/jobs'
          ? { success: true, data: { jobs: [{ id: retryJob, outcome: 'succeeded' }], notFound: [] } }
          : { success: true, data: { job: { id: retryJob }, resource: gatewayRow } },
      ),
    );

    await run(['vpc', 'vpn', 'gateway', 'retry', 'prod-vpc', '--wait']);

    expect(post.mock.calls[0]).toEqual([`resource/vpcs/${VPC_ID}/vpn-gateway/retry`, {}]);
    expect(post.mock.calls.filter(([p]) => p === 'resource/jobs').map(([, body]) => body)).toContainEqual({
      jobIds: [retryJob],
    });
  });
});

describe('vpc vpn gateway delete', () => {
  it('confirms before removing, and deletes the VPC-scoped gateway path', async () => {
    await run(['vpc', 'vpn', 'gateway', 'delete', 'prod-vpc', '--yes']);

    expect(requireConfirm).toHaveBeenCalledTimes(1);
    // The prompt has to say the address is released: a tunnel rebuilt later is
    // dialed somewhere else, and every peer has to be reconfigured.
    expect(requireConfirm.mock.calls[0][0]).toMatch(/address is released/i);
    expect(del).toHaveBeenCalledWith(`resource/vpcs/${VPC_ID}/vpn-gateway`);
  });
});

describe('vpc vpn gateway get', () => {
  it('labels the address as the one a peer dials', async () => {
    await run(['vpc', 'vpn', 'gateway', 'get', 'prod-vpc']);
    const out = saidOnStdout();
    expect(out).toMatch(/peers dial/i);
    expect(out).toContain('203.0.113.124');
    expect(out).toContain('router');
    // Nothing holds a ready gateway, and the row says so with a dash.
    expect(withoutColor(out)).toMatch(/Held by\s+—$/m);
  });

  it('says which job holds the gateway', async () => {
    // The job is what a caller can follow with `gpcn job wait`, so the row
    // names it beside the work it is doing.
    const holder = 'c1d7f0a2-5b3e-4f69-a8d4-2e7b9c6f1a35';
    gatewayRow = {
      ...gatewayRow,
      state: 'creating',
      address: null,
      heldBy: { jobId: holder, resourceType: 'vpc_vpn_gateway', operation: 'create', verb: 'create' },
    };
    await run(['vpc', 'vpn', 'gateway', 'get', 'prod-vpc']);
    expect(withoutColor(saidOnStdout())).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });

  it('says an address is not assigned yet rather than printing a bare dash', async () => {
    // A dash reads as "no address, ever". While the create is still running the
    // truthful answer is "not yet", and that difference decides whether the
    // operator waits or starts debugging.
    gatewayRow = { ...gatewayRow, state: 'creating', address: null };
    await run(['vpc', 'vpn', 'gateway', 'get', 'prod-vpc']);
    expect(saidOnStdout()).toMatch(/not assigned yet/i);
  });

  it('prints a failure reason when the gateway failed', async () => {
    gatewayRow = { ...gatewayRow, state: 'failed', address: null, failureReason: 'no floating IP available' };
    await run(['vpc', 'vpn', 'gateway', 'get', 'prod-vpc']);
    const errs = vi
      .mocked(console.error)
      .mock.calls.map((c) => c.map(String).join(' '))
      .join('\n');
    expect(errs).toContain('no floating IP available');
  });

  it('writes the row unchanged under --output json', async () => {
    await run(['vpc', 'vpn', 'gateway', 'get', 'prod-vpc', '--output', 'json']);
    const parsed = JSON.parse(saidOnStdout());
    expect(parsed.id).toBe(GATEWAY_ID);
    expect(parsed.address).toBe('203.0.113.124');
  });
});
