// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';

/**
 * Contract guards for the site-to-site VPN verbs.
 *
 * The create and update bodies refuse a key the API does not know, so a key
 * the CLI invents is a 422 rather than a no-op, and the keys are easy to get
 * subtly wrong: `ikeLifetimeSeconds` not `ikeLifetime`, `peerCidrs` not
 * `peerCidr`.
 *
 * The suite also holds one rule that is not about shape: the pre-shared key
 * must never reach stdout. A key printed into the document `--output json`
 * writes is a key in whatever log, pipeline or ticket consumes that document.
 */

const VPC_ID = '44444444-4444-4444-8444-444444444444';
const VPN_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const JOB_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

const ApiErrorClass = vi.hoisted(
  () =>
    class ApiError extends Error {
      constructor(
        public status: number,
        message: string,
        public details?: unknown,
        public retryAfterSeconds?: number,
      ) {
        super(message);
        this.name = 'ApiError';
      }
    },
);

const getCalls: [string, Record<string, unknown> | undefined][] = [];
const post = vi.fn();
const put = vi.fn();
const del = vi.fn();

/** The tunnel the resolver and `get` find. */
const vpnRow = {
  id: VPN_ID,
  name: 'hq',
  description: 'Head office',
  state: 'connected',
  providerState: 'Connected',
  failureReason: null,
  gatewayKind: 'router',
  localEndpointAddress: '198.51.100.20',
  peerAddress: '203.0.113.7',
  peerCidrs: ['192.168.10.0/24'],
  ikeVersion: 'v2',
  encryption: 'aes256',
  integrity: 'sha256',
  dhGroup: 14,
  pfsGroup: 14,
  ikeLifetimeSeconds: 28800,
  ipsecLifetimeSeconds: 3600,
  dpd: true,
  desiredApplied: true,
  heldBy: null,
  acceptedVerbs: ['update', 'reset', 'delete'],
  createdAt: '2026-10-07T00:00:00.000Z',
  updatedAt: '2026-10-07T00:00:00.000Z',
};

/**
 * Flipped by the mocked job wait, so a read taken before the wait sees the
 * state the 202 carried rather than the settled one.
 *
 * Without it the fixture is already settled and a command that reads the row
 * too early passes anyway, which is the shape that leaves readback ordering
 * unpinned.
 */
let jobsWaited = false;

/** The subnets the parameter sheet reports, so a test can empty them. */
let sheetLocalNetworks: string[] = ['10.20.0.0/24'];
/** Null on the gateway kinds that hold no range, which is the default here. */
let sheetReservedBlock: string | null = null;

function routeGet(path: string): unknown {
  if (path === 'resource/vpcs') {
    return { success: true, data: [{ id: VPC_ID, name: 'prod-vpc' }], meta: { total: 1 } };
  }
  if (path === `resource/vpcs/${VPC_ID}`) return { success: true, data: { id: VPC_ID, name: 'prod-vpc' } };
  if (path === `resource/vpcs/${VPC_ID}/vpn-connections`) return { success: true, data: [vpnRow], meta: { total: 1 } };
  if (path === `resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`) {
    return {
      success: true,
      data: {
        ...vpnRow,
        state: jobsWaited ? vpnRow.state : 'creating',
        parameterSheet: {
          // Settable by a test, because the empty case is the one the warning
          // exists for and a fixed fixture can only ever exercise one side.
          localEndpointAddress: '198.51.100.20',
          localNetworks: sheetLocalNetworks,
          ikeVersion: 'v2',
          encryption: 'aes256',
          integrity: 'sha256',
          dhGroup: 14,
          pfsGroup: 14,
          ikeLifetimeSeconds: 28800,
          ipsecLifetimeSeconds: 3600,
          dpd: true,
          // Settable too, because the field is null on the gateway kinds that
          // hold no range and the row has to disappear with it.
          reservedGatewayBlock: sheetReservedBlock,
        },
      },
    };
  }
  return { success: true, data: [] };
}

vi.mock('../lib/jobs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/jobs.js')>()),
  maybeWaitAll: vi.fn(() => {
    jobsWaited = true;
    return Promise.resolve();
  }),
  waitForJob: vi.fn(() => Promise.resolve(undefined)),
  maybeWait: vi.fn(() => {
    jobsWaited = true;
    return Promise.resolve();
  }),
}));

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: Record<string, unknown>) => {
    getCalls.push([path, params]);
    return Promise.resolve(routeGet(path));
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

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerVpc(program);
  await program.parseAsync(['node', 'gpcn', ...argv]);
}

/** Everything written to stdout, as one string. */
const saidOnStdout = (): string =>
  vi
    .mocked(console.log)
    .mock.calls.map((call) => call.map(String).join(' '))
    .join('\n');

/** Everything written to stderr, as one string. */
const saidOnStderr = (): string =>
  vi
    .mocked(console.error)
    .mock.calls.map((call) => call.map(String).join(' '))
    .join('\n');

/**
 * Everything written through `printWarn`, as one string.
 *
 * Separate from `saidOnStderr` because `printWarn` goes through `console.warn`
 * and `printError` through `console.error`. Both reach stderr in a terminal, so
 * a spy on the wrong one sees nothing and silences nothing.
 */
const saidOnWarn = (): string =>
  vi
    .mocked(console.warn)
    .mock.calls.map((call) => call.map(String).join(' '))
    .join('\n');

/**
 * Everything written straight to the stdout stream.
 *
 * `saidOnStdout` reads the `console.log` mock, and a key written with
 * `process.stdout.write` goes nowhere near it. A mutant doing exactly that
 * stayed green while the key appeared in the test runner's own output.
 */
const stdoutChunks: string[] = [];
const wroteToStdout = (): string => stdoutChunks.join('');

/** The body of the one write a test made. */
const bodyOf = (fn: typeof post): Record<string, unknown> => (fn.mock.calls[0]?.[1] ?? {}) as Record<string, unknown>;

beforeEach(() => {
  jobsWaited = false;
  sheetLocalNetworks = ['10.20.0.0/24'];
  sheetReservedBlock = null;
  getCalls.length = 0;
  post.mockReset();
  put.mockReset();
  del.mockReset();
  post.mockResolvedValue({ success: true, data: { job: { id: JOB_ID }, resource: vpnRow } });
  put.mockResolvedValue({ success: true, data: { job: { id: JOB_ID } } });
  del.mockResolvedValue({ success: true, data: { job: { id: JOB_ID } } });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);

  // Records what reaches the stream and passes it through, so vitest's own
  // reporting still works while the test can see a direct write.
  stdoutChunks.length = 0;
  const realWrite = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown, ...rest: unknown[]) => {
    stdoutChunks.push(String(chunk));
    return realWrite(chunk, ...rest);
  });

  process.exitCode = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.exitCode = 0;
});

describe('vpc vpn create', () => {
  it('sends exactly the required keys and nothing else', async () => {
    // The schema is strict. An `undefined` left on the body by a flag nobody
    // passed serializes away, but a misspelled key does not, and neither does
    // one the CLI adds for its own bookkeeping.
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk-file',
      'nonexistent-is-not-read-because-psk-is-given-below',
    ]).catch(() => undefined);

    // The file route is exercised elsewhere; here the point is the body shape,
    // so run it again with a key the parser accepts.
    post.mockClear();
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'abcdefghijklmnop',
    ]);

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/vpn-connections`);
    expect(bodyOf(post)).toEqual({
      name: 'hq',
      peerAddress: '203.0.113.7',
      peerCidrs: ['192.168.10.0/24'],
      psk: 'abcdefghijklmnop',
    });
  });

  it('spells every parameter the way the schema does', async () => {
    // `ikeLifetimeSeconds`, not `ikeLifetime`: the flag is the short name and
    // the wire key is the long one, which is exactly the kind of mapping that
    // rots silently.
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'abcdefghijklmnop',
      '--ike-version',
      'v1',
      '--encryption',
      'aes128',
      '--integrity',
      'sha384',
      '--dh-group',
      '5',
      '--pfs-group',
      '2',
      '--ike-lifetime',
      '3600',
      '--ipsec-lifetime',
      '1800',
      '--dpd',
      'no',
      '--description',
      'Head office',
    ]);

    expect(bodyOf(post)).toEqual({
      name: 'hq',
      description: 'Head office',
      peerAddress: '203.0.113.7',
      peerCidrs: ['192.168.10.0/24'],
      psk: 'abcdefghijklmnop',
      ikeVersion: 'v1',
      encryption: 'aes128',
      integrity: 'sha384',
      dhGroup: 5,
      pfsGroup: 2,
      ikeLifetimeSeconds: 3600,
      ipsecLifetimeSeconds: 1800,
      dpd: false,
    });
  });

  it('sends every peer network, in the order given', async () => {
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.11.0/24',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'abcdefghijklmnop',
    ]);

    expect(bodyOf(post).peerCidrs).toEqual(['192.168.11.0/24', '192.168.10.0/24']);
  });

  it('refuses more peer networks than one tunnel routes, before sending', async () => {
    const cidrs: string[] = [];
    for (let i = 0; i < 11; i++) cidrs.push('--peer-cidr', `192.168.${i}.0/24`);
    await expect(
      run([
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        ...cidrs,
        '--psk',
        'abcdefghijklmnop',
      ]),
    ).rejects.toThrow();

    expect(post).not.toHaveBeenCalled();
    expect(saidOnStderr()).toMatch(/at most 10/);
  });

  it('refuses a create with no peer network, rather than sending an empty list', async () => {
    await expect(
      run([
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        '--psk',
        'abcdefghijklmnop',
      ]),
    ).rejects.toThrow();

    expect(post).not.toHaveBeenCalled();
    expect(saidOnStderr()).toMatch(/At least one --peer-cidr/);
  });

  it('refuses a key the API does not take, before anything is sent', async () => {
    await expect(
      run([
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        '--peer-cidr',
        '192.168.10.0/24',
        '--psk',
        'has a space in it so it is refused',
      ]),
    ).rejects.toThrow();

    expect(post).not.toHaveBeenCalled();
  });

  it('generates a key, sends it, and prints it only on stderr', async () => {
    // The platform never returns a key, so a generated one has to be shown —
    // and stdout is where `--output json` writes the document. A key in there
    // is a key in whatever parses it.
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--generate-psk',
    ]);

    const sent = bodyOf(post).psk;
    expect(typeof sent).toBe('string');
    expect((sent as string).length).toBe(48);
    expect(saidOnStderr()).toContain(sent as string);
    expect(saidOnStdout()).not.toContain(sent as string);
  });

  it('never writes the key to stdout, whatever the output format or key route', async () => {
    // Both routes, not just `--psk`. A loop over the given-key route only
    // would pass a generated key written into the json document, or straight
    // to the stream: the one key that can never be shown again would be the
    // one the guard does not cover.
    for (const fmt of ['table', 'json', 'yaml']) {
      for (const keyFlags of [['--psk', 'abcdefghijklmnop'], ['--generate-psk']]) {
        post.mockClear();
        vi.mocked(console.log).mockClear();
        stdoutChunks.length = 0;

        await run([
          'vpc',
          'vpn',
          'create',
          'prod-vpc',
          '--name',
          'hq',
          '--peer-address',
          '203.0.113.7',
          '--peer-cidr',
          '192.168.10.0/24',
          ...keyFlags,
          '--output',
          fmt,
        ]);

        // Read the key out of the request rather than trusting the literal,
        // which is the only way to see a generated one.
        const sent = bodyOf(post).psk as string;
        const where = `${fmt} ${keyFlags[0]}`;
        expect(typeof sent, where).toBe('string');
        expect(saidOnStdout(), where).not.toContain(sent);
        expect(wroteToStdout(), where).not.toContain(sent);
      }
    }
  });

  it('never writes a rotated key to stdout either', async () => {
    for (const keyFlags of [['--psk', 'abcdefghijklmnop'], ['--generate-psk']]) {
      put.mockClear();
      vi.mocked(console.log).mockClear();
      stdoutChunks.length = 0;

      await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', ...keyFlags]);

      const sent = bodyOf(put).psk as string;
      expect(typeof sent, keyFlags[0]).toBe('string');
      expect(saidOnStdout(), keyFlags[0]).not.toContain(sent);
      expect(wroteToStdout(), keyFlags[0]).not.toContain(sent);
    }
  });

  it('refuses a generated key and a given one together', async () => {
    await expect(
      run([
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        '--peer-cidr',
        '192.168.10.0/24',
        '--generate-psk',
        '--psk',
        'abcdefghijklmnop',
      ]),
    ).rejects.toThrow();

    expect(post).not.toHaveBeenCalled();
  });
});

describe('vpc vpn update', () => {
  it('sends only the keys it was given', async () => {
    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--name', 'head-office']);

    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`);
    expect(bodyOf(put)).toEqual({ name: 'head-office' });
  });

  it("sends null for a description of 'none', which is how the API clears it", async () => {
    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--description', 'none']);
    expect(bodyOf(put)).toEqual({ description: null });
  });

  it('replaces the whole peer network list rather than adding to it', async () => {
    // The API takes the array as the new list. A CLI that merged it with what
    // the row already held would quietly keep a network the operator removed.
    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--peer-cidr', '192.168.99.0/24']);
    expect(bodyOf(put)).toEqual({ peerCidrs: ['192.168.99.0/24'] });
  });

  it('refuses a body with no keys rather than sending one the API will refuse', async () => {
    await expect(run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq'])).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
    expect(saidOnStderr()).toMatch(/Nothing to change/);
  });

  it('rotates to a generated key without putting it on stdout', async () => {
    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--generate-psk']);
    const sent = bodyOf(put).psk;
    expect(typeof sent).toBe('string');
    expect(saidOnStderr()).toContain(sent as string);
    expect(saidOnStdout()).not.toContain(sent as string);
  });
});

describe('vpc vpn reset', () => {
  it('posts to the reset path with an empty body', async () => {
    // The reset works from what the platform already holds, so it takes no
    // parameters. A body carrying keys is refused by the strict schema.
    await run(['vpc', 'vpn', 'reset', 'prod-vpc', 'hq']);

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}/reset`);
    expect(bodyOf(post)).toEqual({});
  });
});

describe('vpc vpn retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job the 202 carried', async () => {
    const retryJob = '9a1b2c3d-0202-4000-8000-000000000202';
    post.mockResolvedValueOnce({ success: true, data: { job: { id: retryJob }, resource: vpnRow } });
    const { maybeWait } = await import('../lib/jobs.js');

    await run(['vpc', 'vpn', 'retry', 'prod-vpc', 'hq', '--wait']);

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}/retry`);
    expect(bodyOf(post)).toEqual({});
    // The jobs module is replaced in this file, so the follow is asserted
    // where the command hands the job over: the id the 202 carried, waited on.
    expect(vi.mocked(maybeWait)).toHaveBeenCalledWith(retryJob, true, 3000);
  });
});

describe('vpc vpn delete', () => {
  it('deletes by ID, resolved from the name', async () => {
    await run(['vpc', 'vpn', 'delete', 'prod-vpc', 'hq', '--yes']);
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`);
  });

  it('resolves each name as it reaches it, deleting the first before looking up the second', async () => {
    // Counted at each delete: how many list reads, which is how a name is
    // looked up, have happened so far. Resolving every name up front would
    // read the list twice before the first delete.
    const list = `resource/vpcs/${VPC_ID}/vpn-connections`;
    const listReadsAtDelete: number[] = [];
    del.mockImplementation(() => {
      listReadsAtDelete.push(getCalls.filter(([path]) => path === list).length);
      return Promise.resolve({ success: true, data: { job: { id: JOB_ID } } });
    });

    await run(['vpc', 'vpn', 'delete', 'prod-vpc', 'hq', 'hq', '--yes']);

    expect(listReadsAtDelete).toEqual([1, 2]);
  });

  it('carries on past the API refusing one name, deletes the rest, and exits 1', async () => {
    // Three names, the API refusing the second: the refusal is reported, the
    // first and third are still deleted, and the exit status says one was not.
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;
    del.mockImplementationOnce(() => Promise.resolve({ success: true, data: { job: { id: JOB_ID } } }));
    del.mockImplementationOnce(() => Promise.reject(new ApiErrorClass(409, 'Deletion already in progress')));

    await expect(run(['vpc', 'vpn', 'delete', 'prod-vpc', 'hq', VPN_ID, VPN_ID, '--yes'])).rejects.toThrow(CliExit);

    expect(process.exitCode).toBe(1);
    expect(del).toHaveBeenCalledTimes(3);
    expect(saidOnStderr()).toContain(`VPN connection ${VPN_ID}: Deletion already in progress`);
    expect(saidOnStdout()).toContain('Deletion started for hq.');
  });

  it('reports a name it cannot find, still deletes the rest, and exits 1', async () => {
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;

    await expect(run(['vpc', 'vpn', 'delete', 'prod-vpc', 'gone', 'hq', '--yes'])).rejects.toThrow(CliExit);

    expect(process.exitCode).toBe(1);
    expect(saidOnStderr()).toContain('VPN connection not found in this VPC: "gone"');
    expect(del).toHaveBeenCalledTimes(1);
    expect(del.mock.calls[0][0]).toBe(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`);
    expect(saidOnStdout()).toContain('Deletion started for hq.');
  });
});

describe('vpc vpn list', () => {
  it('refuses a --page that is not a whole number, before any request', async () => {
    const { CliExit } = await import('../lib/exit.js');
    await expect(run(['vpc', 'vpn', 'list', 'prod-vpc', '--page', '12x'])).rejects.toThrow(CliExit);
    expect(process.exitCode).toBe(1);
    expect(saidOnStderr()).toContain("Invalid --page '12x': give a whole number of 1 or more.");
    expect(getCalls).toEqual([]);
    for (const sent of [post, put, del]) expect(sent).not.toHaveBeenCalled();
  });

  it('sends only the query keys the schema admits', async () => {
    // The list query is strict too, so a misspelled filter is a 422 rather
    // than an unfiltered page.
    await run(['vpc', 'vpn', 'list', 'prod-vpc', '--state', 'error', '--sort', 'state:asc']);

    const call = getCalls.find(([path]) => path === `resource/vpcs/${VPC_ID}/vpn-connections`);
    expect(call).toBeDefined();
    const params = call?.[1] ?? {};
    expect(Object.keys(params).sort()).toEqual(['limit', 'page', 'search', 'sort', 'state']);
    expect(params.state).toBe('error');
    expect(params.sort).toBe('state:asc');
  });
});

describe('vpc vpn get', () => {
  it('prints the parameter sheet the far side is configured from', async () => {
    await run(['vpc', 'vpn', 'get', 'prod-vpc', 'hq']);
    const out = saidOnStdout();

    // The address to dial, and both halves of the routing. `localNetworks` is
    // the field people get wrong, and it is the VPC's live subnets here rather
    // than its whole range.
    expect(out).toContain('198.51.100.20');
    expect(out).toContain('192.168.10.0/24');
    expect(out).toContain('10.20.0.0/24');
    expect(out).toMatch(/aes256/);
    expect(out).toMatch(/sha256/);
    expect(out).toMatch(/28800/);
  });

  it('prints the range the gateway holds, on the kinds that hold one', async () => {
    // A gateway of kind `appliance` takes a block out of the VPC's own range. The
    // sheet is what the far side is configured from, so a value the platform
    // sends belongs on it.
    sheetReservedBlock = '10.20.15.240/28';
    await run(['vpc', 'vpn', 'get', 'prod-vpc', 'hq']);
    expect(saidOnStdout()).toContain('10.20.15.240/28');
  });

  it('leaves the row out where the gateway holds no range', async () => {
    // Null on kind `router`, and a dash against a label nothing explains
    // reads as a value that failed to load.
    expect(sheetReservedBlock).toBeNull();
    await run(['vpc', 'vpn', 'get', 'prod-vpc', 'hq']);
    expect(saidOnStdout()).not.toContain('Reserved by the gateway');
  });

  it('says the key cannot be read back, rather than leaving a blank', async () => {
    // A blank field reads as "not set", and someone will go looking for where
    // to find it. The platform does not return it at all.
    await run(['vpc', 'vpn', 'get', 'prod-vpc', 'hq']);
    expect(saidOnStdout()).toMatch(/never returns it/);
  });

  it('says nothing about a missing subnet when the VPC has one', async () => {
    // Half of the rule. The warning goes through `printWarn`, which is
    // `console.warn`, so this reads the warn stream: reading `console.error`
    // would see nothing whatever the code did. The other half is the next
    // case, with a VPC that has no live subnet.
    await run(['vpc', 'vpn', 'get', 'prod-vpc', VPN_ID]);

    expect(saidOnWarn()).not.toMatch(/no live subnet/);
  });

  it('warns when the VPC has no live subnet for the peer to reach', async () => {
    // A tunnel can be up with nothing behind it. The sheet shows an empty
    // remote-networks line, which reads as a rendering fault until something
    // says otherwise.
    const original = sheetLocalNetworks;
    sheetLocalNetworks = [];
    try {
      await run(['vpc', 'vpn', 'get', 'prod-vpc', VPN_ID]);

      expect(saidOnWarn()).toMatch(/no live subnet/);
    } finally {
      sheetLocalNetworks = original;
    }
  });
});

describe('what a tunnel admits into the security groups', () => {
  /**
   * The API inserts an ingress rule for each peer CIDR into every security
   * group bound to a live subnet, the `default` group included, covering all
   * protocols and all ports. The Cloud Console says so before the customer
   * commits, and so does the CLI, because the API accepts public space and a
   * silent tunnel could widen every group to an internet range without a word.
   *
   * On stderr, because `--output json` writes its document to stdout and a
   * notice in that document is a parse error for whatever consumes it.
   */
  it('names each peer network on create, on stderr and not on stdout', async () => {
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--peer-cidr',
      '10.50.0.0/16',
      '--psk',
      'a-key-that-is-long-enough',
    ]).catch(() => undefined);

    const warned = saidOnWarn();
    expect(warned).toMatch(/security group/i);
    expect(warned).toContain('192.168.10.0/24');
    expect(warned).toContain('10.50.0.0/16');
    expect(saidOnStdout()).not.toContain('192.168.10.0/24');
  });

  it('says so when the peer network is outside the private ranges', async () => {
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '8.0.0.0/8',
      '--psk',
      'a-key-that-is-long-enough',
    ]).catch(() => undefined);

    expect(saidOnWarn()).toMatch(/outside the private ranges/i);
  });

  it('stays quiet about the ranges a private peer network covers', async () => {
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '172.16.4.0/22',
      '--psk',
      'a-key-that-is-long-enough',
    ]).catch(() => undefined);

    expect(saidOnWarn()).not.toMatch(/outside the private ranges/i);
  });

  it('names them again on an update that replaces the list', async () => {
    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--peer-cidr', '192.168.20.0/24']).catch(() => undefined);

    expect(saidOnWarn()).toContain('192.168.20.0/24');
    expect(saidOnStdout()).not.toContain('192.168.20.0/24');
  });

  it('says nothing on an update that does not touch the peer networks', async () => {
    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--name', 'head-office']).catch(() => undefined);

    expect(saidOnWarn()).not.toMatch(/security group/i);
  });
});

describe('a generated key is announced only once the write is accepted', () => {
  /**
   * Printed while `resolvePsk` is still resolving arguments — before the VPC
   * is resolved and before anything is sent — "save this now — the platform
   * will not show it again" leaves a refused customer holding a key that was
   * never stored, with nothing saying so.
   */
  it('says nothing when the create is refused', async () => {
    post.mockRejectedValueOnce(new ApiErrorClass(409, 'A VPN connection named hq already exists'));

    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--generate-psk',
    ]).catch(() => undefined);

    expect(saidOnStderr()).not.toMatch(/save this now/i);
  });

  it('shows the key once when the create is accepted', async () => {
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--generate-psk',
    ]).catch(() => undefined);

    const sent = bodyOf(post).psk as string;
    const stderr = saidOnStderr();
    expect(stderr).toMatch(/save this now/i);
    // Once, which is what the title claims: a key shown twice is a key in
    // twice as many places.
    expect(stderr.split(sent).length - 1).toBe(1);
    expect(saidOnStdout()).not.toContain(sent);
    expect(wroteToStdout()).not.toContain(sent);
  });

  it('says nothing when the update is refused', async () => {
    put.mockRejectedValueOnce(new ApiErrorClass(409, 'The tunnel is not in a state that accepts an update'));

    await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--generate-psk']).catch(() => undefined);

    expect(saidOnStderr()).not.toMatch(/save this now/i);
  });
});

describe('what the API would refuse is refused here, before the key is sent', () => {
  /**
   * Every parameter is refused locally, because an API refusal has already
   * carried the pre-shared key over the wire. That covers the IPsec parameters
   * and the name, the description and a padded address: unchecked, each goes
   * as a POST carrying the key, and comes back 422.
   */
  const CASES: [string, string[]][] = [
    ['a name the API rejects', ['--name', 'bad_name!']],
    ['a name past 63 characters', ['--name', 'n'.repeat(64)]],
    ['a description past 500 characters', ['--description', 'd'.repeat(501)]],
    ['a padded octet in the peer address', ['--peer-address', '203.0.113.07']],
    ['a padded octet in a peer network', ['--peer-cidr', '192.168.010.0/24']],
    ['a padded prefix', ['--peer-cidr', '10.0.0.0/08']],
  ];

  for (const [what, flags] of CASES) {
    it(`refuses ${what} without sending anything`, async () => {
      const argv = [
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        '--peer-cidr',
        '192.168.10.0/24',
        '--generate-psk',
        ...flags,
      ];

      await run(argv).catch(() => undefined);

      expect(post).not.toHaveBeenCalled();
      expect(saidOnStderr()).not.toMatch(/save this now/i);
      expect(process.exitCode).not.toBe(0);
    });
  }
});

describe('what --wait prints', () => {
  it('reads the tunnel back rather than printing the accepted document', async () => {
    // The 202 carries the row at `creating`. Printing it after waiting for the
    // job reports a state the tunnel left while the command was watching it.
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'a-key-that-is-long-enough',
      '--wait',
      '--output',
      'json',
    ]).catch(() => undefined);

    const printed = JSON.parse(saidOnStdout()) as { state?: string };
    expect(printed.state).toBe('connected');
    expect(getCalls.map(([p]) => p)).toContain(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`);
  });
});

describe('a parameter outside its enum is refused before anything is sent', () => {
  /**
   * A parser tested as a unit passes whether or not it is wired to its
   * option: removing `parseEncryption` from `--encryption` leaves such a test
   * green, and the value then goes to the API in a request carrying the
   * pre-shared key. These drive the command.
   */
  const BAD: [string, string][] = [
    ['--encryption', 'aes999'],
    ['--integrity', 'sha1'],
    ['--ike-version', 'v3'],
    ['--dh-group', '16'],
    ['--pfs-group', '16'],
    ['--ike-lifetime', '3601'],
  ];

  for (const [flag, value] of BAD) {
    it(`refuses ${flag} ${value} on create`, async () => {
      await run([
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        '--peer-cidr',
        '192.168.10.0/24',
        '--generate-psk',
        flag,
        value,
      ]).catch(() => undefined);

      expect(post, `${flag} ${value}`).not.toHaveBeenCalled();
      expect(process.exitCode, `${flag} ${value}`).not.toBe(0);
    });

    it(`refuses ${flag} ${value} on update`, async () => {
      // The option builder is shared, so both verbs need the guard.
      await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', flag, value]).catch(() => undefined);

      expect(put, `${flag} ${value}`).not.toHaveBeenCalled();
      expect(process.exitCode, `${flag} ${value}`).not.toBe(0);
    });
  }
});

describe('a generated key when the write fails without an answer', () => {
  /**
   * Announcing the key only on a 2xx loses it on the one path where the row
   * may exist anyway: a timeout, a reset, a 429 or a 5xx after the bytes
   * have left. The client does not replay a POST that failed without a response,
   * so the tunnel can be holding a key that was shown to nobody, and the
   * customer's retry meets a name conflict with nothing in hand.
   */
  const AMBIGUOUS: [string, InstanceType<typeof ApiErrorClass>][] = [
    ['a connection that never answered', new ApiErrorClass(0, 'fetch failed')],
    ['a gateway timeout', new ApiErrorClass(504, 'Gateway Timeout')],
    ['a service unavailable', new ApiErrorClass(503, 'Service Unavailable')],
    ['a rate limit', new ApiErrorClass(429, 'Too Many Requests')],
  ];

  for (const [what, err] of AMBIGUOUS) {
    it(`shows the key on create after ${what}`, async () => {
      post.mockRejectedValueOnce(err);

      await run([
        'vpc',
        'vpn',
        'create',
        'prod-vpc',
        '--name',
        'hq',
        '--peer-address',
        '203.0.113.7',
        '--peer-cidr',
        '192.168.10.0/24',
        '--generate-psk',
      ]).catch(() => undefined);

      const sent = bodyOf(post).psk as string;
      const stderr = saidOnStderr();
      expect(stderr, what).toContain(sent);
      expect(stderr, what).toMatch(/may have stored it/i);
      expect(saidOnStdout(), what).not.toContain(sent);
    });

    it(`shows the rotated key on update after ${what}`, async () => {
      put.mockRejectedValueOnce(err);

      await run(['vpc', 'vpn', 'update', 'prod-vpc', 'hq', '--generate-psk']).catch(() => undefined);

      const sent = bodyOf(put).psk as string;
      expect(saidOnStderr(), what).toContain(sent);
    });
  }

  it('says nothing on a definite refusal, which stored nothing', async () => {
    post.mockRejectedValueOnce(new ApiErrorClass(409, 'A VPN connection named hq already exists'));

    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--generate-psk',
    ]).catch(() => undefined);

    const sent = bodyOf(post).psk as string;
    const stderr = saidOnStderr();
    expect(stderr).not.toMatch(/save this now/i);
    expect(stderr).not.toMatch(/may have stored it/i);
    expect(stderr).not.toContain(sent);
  });

  it('says nothing after a rate limit longer than the client waits, which the API refused before acting', async () => {
    // A 429 carrying `retryAfterSeconds` is the API refusing the key for an
    // hour, not a write whose outcome is unknown.
    post.mockRejectedValueOnce(new ApiErrorClass(429, 'Too Many Requests', undefined, 3600));

    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--generate-psk',
    ]).catch(() => undefined);

    const sent = bodyOf(post).psk as string;
    const stderr = saidOnStderr();
    expect(stderr).not.toMatch(/may have stored it/i);
    expect(stderr).not.toContain(sent);
  });

  it('points at the command that reads the tunnel back', async () => {
    post.mockRejectedValueOnce(new ApiErrorClass(0, 'fetch failed'));

    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--generate-psk',
    ]).catch(() => undefined);

    expect(saidOnStderr()).toContain('gpcn vpc vpn get prod-vpc hq');
  });
});

describe('what --wait reports in each format', () => {
  it('prints the settled state in table format too', async () => {
    // Without the readback in table format, a person who waits is told the
    // creation has started and nothing else.
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'a-key-that-is-long-enough',
      '--wait',
    ]).catch(() => undefined);

    expect(saidOnStdout()).toMatch(/State:\s*connected/);
    expect(getCalls.map(([p]) => p)).toContain(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`);
  });

  it('says the state could not be read when the 202 carries no id', async () => {
    post.mockResolvedValueOnce({ success: true, data: { job: { id: JOB_ID }, resource: {} } });

    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'a-key-that-is-long-enough',
      '--wait',
    ]).catch(() => undefined);

    expect(saidOnWarn()).toMatch(/could not be read back/i);
  });

  it('reads nothing back without --wait', async () => {
    await run([
      'vpc',
      'vpn',
      'create',
      'prod-vpc',
      '--name',
      'hq',
      '--peer-address',
      '203.0.113.7',
      '--peer-cidr',
      '192.168.10.0/24',
      '--psk',
      'a-key-that-is-long-enough',
      '--output',
      'json',
    ]).catch(() => undefined);

    expect(getCalls.map(([p]) => p)).not.toContain(`resource/vpcs/${VPC_ID}/vpn-connections/${VPN_ID}`);
  });
});
