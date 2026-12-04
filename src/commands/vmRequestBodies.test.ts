// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the VM commands. The fixtures and the runner
// are shared through testSupport/requestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import nodePath from 'path';
import chalk from 'chalk';
import {
  DC_ID,
  IMAGE_ID,
  SKU_ID,
  SSH_KEY_ID,
  SUBNET_ID,
  L2_SEGMENT_ID,
  RESCUE_ISO_ID,
  VM_ID,
  NIC_ID,
  NIC_2_ID,
  NIC_3_ID,
  OTHER_VM_ID,
  VOLUME_ID,
  OTHER_VOLUME_ID,
  BOUND_IP_ID,
  getCalls,
  detailOverrides,
  logged,
  errors,
  ApiErrorClass,
  post,
  put,
  del,
  patch,
  apiRequest,
  promptMock,
  routeGet,
  runner,
  expectWholeNumberRefusal,
  resetHarness,
  answerRetry,
  polledFor,
  plainOutput,
  parkedAndHeld,
} from '../testSupport/requestBodyHarness.js';

vi.mock('../lib/prompt.js', () => ({
  prompt: (...args: unknown[]) => promptMock(...args),
  // Commands close the reader when they have their answers, so the double
  // has to offer it. Without this the call throws and takes the command with
  // it, which reads as the command failing rather than the double lacking a
  // function.
  resetPromptReader: () => undefined,
}));

vi.mock('../api/client.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client.js')>()),
  get: (path: string, params?: unknown) => {
    getCalls.push([path, params]);
    if (detailOverrides.has(path)) return Promise.resolve({ success: true, data: detailOverrides.get(path) });
    return Promise.resolve(routeGet(path));
  },
  post: (...args: unknown[]) => post(...args),
  put: (...args: unknown[]) => put(...args),
  del: (...args: unknown[]) => del(...args),
  patch: (...args: unknown[]) => patch(...args),
  apiRequest: (...args: unknown[]) => apiRequest(...args),
  ApiError: ApiErrorClass,
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

vi.mock('../lib/upload.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/upload.js')>();
  return {
    ...actual,
    // Returns one uploaded part per pre-signed part, with an ETag shaped the
    // way the store reports them: quoted.
    runUpload: (args: { parts: { partNumber: number }[] }) =>
      Promise.resolve(args.parts.map((p) => ({ partNumber: p.partNumber, etag: `"etag-${p.partNumber}"` }))),
  };
});

const { registerVm } = await import('./vm.js');
const { registerVolume } = await import('./volume.js');
const { registerGpu } = await import('./gpu.js');
const { registerSshKey } = await import('./sshkey.js');
const { nicNetwork } = await import('../lib/vm.js');

const run = runner([registerVm, registerVolume, registerGpu, registerSshKey]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('vm create', () => {
  it('refuses a --count that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(
      run,
      [
        'vm',
        'create',
        '--name',
        'app-01',
        '--datacenter',
        'CHI-1',
        '--image',
        'Ubuntu 24.04 LTS',
        '--size',
        'vm-gen-small-1',
        '--subnet',
        SUBNET_ID,
        '--count',
        '12x',
      ],
      'count',
    );
  });

  it('sends skuId and numberOfInstances, not configuration and count', async () => {
    await run([
      'vm',
      'create',
      '--name',
      'app-01',
      '--datacenter',
      'CHI-1',
      '--image',
      'Ubuntu 24.04 LTS',
      '--size',
      'vm-gen-small-1',
      '--subnet',
      SUBNET_ID,
    ]);

    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/virtual-machines');
    expect(body).toMatchObject({
      name: 'app-01',
      datacenterId: DC_ID,
      imageId: IMAGE_ID,
      skuId: SKU_ID,
      numberOfInstances: 1,
      subnetId: SUBNET_ID,
    });
    expect(body).not.toHaveProperty('configuration');
    expect(body).not.toHaveProperty('count');
  });

  const createArgs = [
    'vm',
    'create',
    '--name',
    'app-01',
    '--datacenter',
    'CHI-1',
    '--image',
    'Ubuntu 24.04 LTS',
    '--size',
    'vm-gen-small-1',
    '--subnet',
    SUBNET_ID,
  ];

  it('prompts for the password when --password is given bare', async () => {
    // `--password <value>` sits in the argument list, where ps, the shell
    // history and every CI log can read it. The flag with no value asks
    // for it without echo instead, and the answer goes only into the body.
    promptMock.mockResolvedValue('hunter2');
    await run([...createArgs, '--password']);
    const [, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    // The third argument is what matters: a prompted secret is NOT trimmed,
    // so it agrees with the same value given by flag or read from a file.
    expect(promptMock).toHaveBeenCalledWith('Root password: ', true, false);
    expect(body).toMatchObject({ authMethod: 'password', password: 'hunter2' });
    expect(logged.join('\n')).not.toContain('hunter2');
  });

  it('reads the password from --password-file', async () => {
    const dir = mkdtempSync(nodePath.join(tmpdir(), 'gpcn-pw-'));
    const file = nodePath.join(dir, 'pw');
    writeFileSync(file, 'hunter2\n');
    try {
      await run([...createArgs, '--password-file', file]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const [, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(body).toMatchObject({ authMethod: 'password', password: 'hunter2' });
    expect(promptMock).not.toHaveBeenCalled();
  });

  it('still takes an inline password, and warns where it has ended up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await run([...createArgs, '--password', 'hunter2']);
    const [, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(body).toMatchObject({ authMethod: 'password', password: 'hunter2' });
    const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warned).toMatch(/shell history/);
    expect(warned).not.toContain('hunter2');
    warn.mockRestore();
  });

  it('refuses a machine with no subnet before any request is made', async () => {
    // The API requires subnetId: there is no datacenter default network to
    // fall back on. Asking for it here names the flag that is missing, where the
    // API would name its own field, and spends no lookups on a create that
    // cannot succeed.
    await expect(
      run([
        'vm',
        'create',
        '--name',
        'app-01',
        '--datacenter',
        'CHI-1',
        '--image',
        'Ubuntu 24.04 LTS',
        '--size',
        'vm-gen-small-1',
      ]),
    ).rejects.toThrow(/--subnet/);
    expect(getCalls).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('sends --public-ip as acquirePublicIp, not allocatePublicIp', async () => {
    // The API refuses allocatePublicIp: "allocatePublicIp was renamed — send acquirePublicIp".
    await run([
      'vm',
      'create',
      '--name',
      'app-01',
      '--datacenter',
      'CHI-1',
      '--image',
      'Ubuntu 24.04 LTS',
      '--size',
      'vm-gen-small-1',
      '--subnet',
      SUBNET_ID,
      '--public-ip',
    ]);

    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body.acquirePublicIp).toBe(true);
    expect(body).not.toHaveProperty('allocatePublicIp');
  });

  it('infers authMethod ssh-key and resolves the key name to a UUID', async () => {
    await run([
      'vm',
      'create',
      '--name',
      'app-01',
      '--datacenter',
      'CHI-1',
      '--image',
      'Ubuntu 24.04 LTS',
      '--size',
      'vm-gen-small-1',
      '--subnet',
      SUBNET_ID,
      '--ssh-key',
      'example-ssh-key',
    ]);

    const body = post.mock.calls[0][1] as Record<string, unknown>;
    expect(body.authMethod).toBe('ssh-key');
    expect(body.sshKeyId).toBe(SSH_KEY_ID);
  });

  it('says a public address does not open inbound traffic', async () => {
    await run([...createArgs, '--public-ip']);

    expect(logged.join('\n')).toContain(
      "Inbound traffic from outside the VPC stays blocked until a security group rule allows it: see 'gpcn vpc nsg rule add'.",
    );
  });

  it('--wait follows the VM the job produced, not only the job', async () => {
    // The create job can complete while the VM is still being built, and
    // attaching an interface straight after is then refused.
    post.mockImplementation((path: string) =>
      Promise.resolve(
        path === 'resource/jobs'
          ? {
              success: true,
              data: { jobs: [{ id: 'job-1', outcome: 'succeeded', resourceId: VM_ID }], notFound: [] },
            }
          : { success: true, data: { jobs: [{ job: { id: 'job-1' } }] } },
      ),
    );

    await run([
      'vm',
      'create',
      '--name',
      'app-01',
      '--datacenter',
      'CHI-1',
      '--image',
      'Ubuntu 24.04 LTS',
      '--size',
      'vm-gen-small-1',
      '--subnet',
      SUBNET_ID,
      '--wait',
    ]);

    expect(getCalls.map(([path]) => path)).toContain(`resource/virtual-machines/${VM_ID}`);
  });

  describe('with a first-boot script or user data from a file', () => {
    let dir = '';

    beforeEach(() => {
      dir = mkdtempSync(nodePath.join(tmpdir(), 'gpcn-boot-'));
    });

    afterEach(() => {
      rmSync(dir, { recursive: true, force: true });
      process.exitCode = 0;
    });

    function fileOf(bytes: Buffer | string): string {
      const file = nodePath.join(dir, 'boot');
      writeFileSync(file, bytes);
      return file;
    }

    /** A byte-order mark, CRLF line endings, trailing spaces and a trailing newline. */
    const oddBytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('#!/bin/sh\r\necho zq81  \r\n\n')]);
    const oddText = '\uFEFF#!/bin/sh\r\necho zq81  \r\n\n';

    function sentBody(): Record<string, unknown> {
      expect(post).toHaveBeenCalledTimes(1);
      return post.mock.calls[0][1] as Record<string, unknown>;
    }

    /** Refused with one sentence, before the password prompt and any request, with nothing of the file printed. */
    async function expectRefusal(flags: string[], sentence: string): Promise<void> {
      const { CliExit } = await import('../lib/exit.js');
      process.exitCode = 0;
      await expect(run([...createArgs, ...flags])).rejects.toThrow(CliExit);
      expect(process.exitCode).toBe(1);
      expect(errors).toEqual([`${chalk.red('✗')} ${sentence}`]);
      expect(promptMock).not.toHaveBeenCalled();
      expect(getCalls).toEqual([]);
      expect(post).not.toHaveBeenCalled();
      expect([...logged, ...errors].join('\n')).not.toContain('zq81');
    }

    it('sends the script byte for byte, beside the credential', async () => {
      await run([...createArgs, '--ssh-key', 'example-ssh-key', '--first-boot-script-file', fileOf(oddBytes)]);
      const body = sentBody();
      expect(body.firstBootScript).toBe(oddText);
      expect(body).toMatchObject({ authMethod: 'ssh-key', sshKeyId: SSH_KEY_ID });
    });

    it('sends user data byte for byte, as authMethod custom', async () => {
      await run([...createArgs, '--user-data-file', fileOf(oddBytes)]);
      const body = sentBody();
      expect(body.userData).toBe(oddText);
      expect(body.authMethod).toBe('custom');
    });

    it('takes user data beside an explicit --auth-method custom', async () => {
      await run([...createArgs, '--auth-method', 'custom', '--user-data-file', fileOf('#cloud-config\n')]);
      expect(sentBody()).toMatchObject({ authMethod: 'custom', userData: '#cloud-config\n' });
    });

    it.each(['table', 'json', 'yaml'])('prints nothing of either file under --output %s', async (format) => {
      const file = fileOf(oddBytes);
      await run([...createArgs, '--first-boot-script-file', file, '--output', format]);
      await run([...createArgs, '--user-data-file', file, '--output', format]);
      expect(post.mock.calls.map(([, body]) => body)).toMatchObject([
        { firstBootScript: oddText },
        { userData: oddText },
      ]);
      expect(logged.length).toBeGreaterThan(0);
      expect([...logged, ...errors].join('\n')).not.toContain('zq81');
    });

    it('accepts a script of exactly 8192 bytes and refuses one byte over', async () => {
      await run([...createArgs, '--first-boot-script-file', fileOf('a'.repeat(8192))]);
      expect(sentBody().firstBootScript).toBe('a'.repeat(8192));
      post.mockClear();
      getCalls.length = 0;
      const over = fileOf('zq81' + 'a'.repeat(8189));
      await expectRefusal(
        ['--first-boot-script-file', over],
        `The --first-boot-script-file file ${over} is 8193 bytes; the limit is 8192.`,
      );
    });

    it('accepts user data of exactly 16384 bytes and refuses one byte over', async () => {
      await run([...createArgs, '--user-data-file', fileOf('a'.repeat(16384))]);
      expect(sentBody().userData).toBe('a'.repeat(16384));
      post.mockClear();
      getCalls.length = 0;
      const over = fileOf('zq81' + 'a'.repeat(16381));
      await expectRefusal(
        ['--user-data-file', over],
        `The --user-data-file file ${over} is 16385 bytes; the limit is 16384.`,
      );
    });

    it('counts a script in bytes: 4097 two-byte characters are refused', async () => {
      const file = fileOf('zq81' + 'é'.repeat(4097));
      await expectRefusal(
        ['--first-boot-script-file', file],
        `The --first-boot-script-file file ${file} is 8198 bytes; the limit is 8192.`,
      );
    });

    it('accepts an emoji in a script', async () => {
      await run([...createArgs, '--first-boot-script-file', fileOf('echo \u{1F600}\n')]);
      expect(sentBody().firstBootScript).toBe('echo \u{1F600}\n');
    });

    it.each([
      ['U+10000', '\u{10000}'],
      ['U+1F600', '\u{1F600}'],
      ['U+20000', '\u{20000}'],
      ['U+10FFFF', '\u{10FFFF}'],
    ])('refuses %s in user data', async (_name, character) => {
      const file = fileOf(`zq81 ${character}\n`);
      await expectRefusal(
        ['--user-data-file', file],
        `The --user-data-file file ${file} holds a character above U+FFFF, such as an emoji, which some images cannot read.`,
      );
    });

    it('accepts user data holding U+FFFF itself', async () => {
      await run([...createArgs, '--user-data-file', fileOf('\uFFFF')]);
      expect(sentBody().userData).toBe('\uFFFF');
    });

    it.each([
      ['--first-boot-script-file', 'firstBootScript'],
      ['--user-data-file', 'userData'],
    ])('accepts a %s holding only a byte-order mark', async (flag, field) => {
      await run([...createArgs, flag, fileOf(Buffer.from([0xef, 0xbb, 0xbf]))]);
      expect(sentBody()[field]).toBe('\uFEFF');
    });

    it.each(['--first-boot-script-file', '--user-data-file'])('refuses an unreadable %s', async (flag) => {
      const file = nodePath.join(dir, 'missing');
      await expectRefusal(
        [flag, file],
        `Cannot read the ${flag} file ${file}: ENOENT: no such file or directory, open '${file}'`,
      );
    });

    it.each(['--first-boot-script-file', '--user-data-file'])('refuses an empty path for %s', async (flag) => {
      await expectRefusal([flag, ''], `Cannot read the ${flag} file : ENOENT: no such file or directory, open ''`);
    });

    it.each(['--first-boot-script-file', '--user-data-file'])('refuses an empty %s', async (flag) => {
      const file = fileOf('');
      await expectRefusal([flag, file], `The ${flag} file ${file} is empty.`);
    });

    it.each(['--first-boot-script-file', '--user-data-file'])('refuses a %s that is not UTF-8', async (flag) => {
      const file = fileOf(Buffer.concat([Buffer.from('zq81'), Buffer.from([0xff])]));
      await expectRefusal([flag, file], `The ${flag} file ${file} is not valid UTF-8 text.`);
    });

    it('refuses a script it cannot read before prompting for the password', async () => {
      const file = nodePath.join(dir, 'missing');
      await expectRefusal(
        ['--password', '--first-boot-script-file', file],
        `Cannot read the --first-boot-script-file file ${file}: ENOENT: no such file or directory, open '${file}'`,
      );
    });

    // Each names a file that does not exist, so the combination is refused
    // before the file is read.
    it('refuses both files together', async () => {
      await expectRefusal(
        ['--first-boot-script-file', '/nonexistent/a', '--user-data-file', '/nonexistent/b'],
        'Pass either --first-boot-script-file or --user-data-file, not both.',
      );
    });

    it.each([
      [['--ssh-key', 'example-ssh-key']],
      [['--password']],
      [['--password', 'hunter2']],
      [['--password-file', '/nonexistent/pw']],
      [['--username', 'ops']],
      [['--username', '']],
    ])('refuses user data with %j', async (flags) => {
      await expectRefusal(
        ['--user-data-file', '/nonexistent/b', ...flags],
        "--user-data-file replaces the platform's setup, so it cannot be used with --ssh-key, --password, --password-file or --username.",
      );
    });

    it.each(['ssh-key', 'password'])('refuses user data with --auth-method %s', async (method) => {
      await expectRefusal(
        ['--user-data-file', '/nonexistent/b', '--auth-method', method],
        '--user-data-file needs --auth-method custom, which it implies.',
      );
    });

    it('refuses a script with --auth-method custom', async () => {
      await expectRefusal(
        ['--first-boot-script-file', '/nonexistent/a', '--auth-method', 'custom'],
        "--first-boot-script-file needs the platform's setup, so it cannot be used with --auth-method custom.",
      );
    });
  });
});

describe('vm retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job and then the machine', async () => {
    answerRetry('9a1b2c3d-0001-4000-8000-000000000001', VM_ID);

    await run(['vm', 'retry', 'app-01', '--wait']);

    const [path, body] = post.mock.calls[0] as [string, unknown];
    expect(path).toBe(`resource/virtual-machines/${VM_ID}/retry`);
    expect(body).toEqual({});
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0001-4000-8000-000000000001'] });
    // The create's second leg: the machine read for its status after the job.
    expect(getCalls.map(([p]) => p)).toContain(`resource/virtual-machines/${VM_ID}`);
  });
});

describe('vm get', () => {
  it('says which job holds the VM and why its create failed', async () => {
    const holder = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d01';
    detailOverrides.set(`resource/virtual-machines/${VM_ID}`, {
      id: VM_ID,
      name: 'app-01',
      status: 'Error',
      ...parkedAndHeld(holder, 'virtual_machine'),
    });

    await run(['vm', 'get', 'app-01']);

    const out = plainOutput();
    expect(out).toMatch(/Failure reason\s+No capacity left in CHI-1$/m);
    expect(out).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });
});

describe('vm resize', () => {
  it('sends skuId rather than a configuration string', async () => {
    await run(['vm', 'resize', '11111111-2222-3333-4444-555555555555', '--size', 'vm-gen-small-1']);
    const [path, body] = put.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toMatch(/\/size$/);
    expect(body).toEqual({ skuId: SKU_ID });
  });

  it('reads the sizes of the data center the machine is in', async () => {
    // The catalog is per data center, and the machine's own detail says which.
    await run(['vm', 'resize', '11111111-2222-3333-4444-555555555555', '--size', 'vm-gen-small-1']);
    expect(getCalls.map(([path]) => path)).toContain(`resource/data-centers/${DC_ID}/virtual-machine-sizes`);
  });
});

describe('--nic is checked against the machine it was named with', () => {
  it('refuses an interface id that belongs to another machine', async () => {
    // A UUID handed straight back unchecked would let --vm and --nic name
    // different machines with nothing to say so. The platform cannot catch it
    // either: the attach body carries the interface alone, and the API refuses
    // only another tenant or another VPC, so an interface on a neighbor in the
    // same VPC is accepted and the address lands on the wrong machine.
    await expect(run(['vm', 'nic', 'app-01', '--nic', OTHER_VM_ID])).rejects.toThrow();
    expect(errors.join('\n')).toContain('is not on this machine');
  });

  it('takes that id in either case, as the id check itself does', async () => {
    // The shape check accepts either case, so an id typed or pasted in upper
    // case reaches the ownership lookup, and compared exactly there it is
    // refused as belonging to another machine. The listing's own
    // spelling is what goes on the wire.
    await run(['vm', 'nic', 'app-01', '--nic', NIC_ID.toUpperCase()]);
    const path = getCalls.map(([p]) => p).find((p) => p.includes('/network-interfaces/'));
    expect(path).toBe(`resource/virtual-machines/${VM_ID}/network-interfaces/${NIC_ID}`);
  });
  it('still takes an interface id the machine does have', async () => {
    // The other half: a guard that refused every id would pass the case
    // above and break the flag.
    await run(['vm', 'nic', 'app-01', '--nic', NIC_ID]);
    const path = getCalls.map(([p]) => p).find((p) => p.endsWith(NIC_ID));
    expect(path).toBe(`resource/virtual-machines/${VM_ID}/network-interfaces/${NIC_ID}`);
  });
});

describe('the fixture identifiers themselves', () => {
  it('gives every constant an id no other constant shares', () => {
    // Two constants holding the same id make a whole class of defect
    // invisible: a command that reaches for the wrong one still produces the
    // right path, so swapping them leaves the suite green. Read out of the
    // harness that declares them, so a constant added later is covered
    // without anyone remembering to list it.
    const source = readFileSync(new URL('../testSupport/requestBodyHarness.ts', import.meta.url), 'utf8');
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    const declaration =
      /^const ([A-Z][A-Z0-9_]*) = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})';$/gm;
    for (const [, name, id] of source.matchAll(declaration)) {
      const first = seen.get(id);
      if (first) clashes.push(`${first} and ${name} share ${id}`);
      else seen.set(id, name);
    }

    expect(clashes).toEqual([]);
    // And the scan found the constants, rather than passing by matching none.
    expect(seen.size).toBeGreaterThan(20);
  });
});

describe('--nic takes an index as well as an id', () => {
  it('resolves a position to the interface id', async () => {
    // Every --nic option says "NIC ID or index", and a value sent straight
    // into the URL path reaches the API as an invalid UUID when it is an
    // index, so only a full id works unresolved.
    await run(['vm', 'nic', 'app-01', '--nic', '1']);
    const path = getCalls.map(([p]) => p).find((p) => p.includes('/network-interfaces/'));
    expect(path).toBe(`resource/virtual-machines/${VM_ID}/network-interfaces/${NIC_ID}`);
    // The position itself was not sent as the id. Written as a substring
    // match this goes red whenever the fixture id merely begins with that
    // digit, which is a property of the fixture and not of the command.
    expect(path).not.toBe(`resource/virtual-machines/${VM_ID}/network-interfaces/1`);
  });

  it('counts positions from one, in the order the listing gives them', async () => {
    // The contract an index rests on. Without every position asserted, a
    // resolver that dropped rows, reversed them, or hoisted the primary to the
    // front would keep the suite green while `--nic 2` silently began
    // selecting a different interface — and two of the commands that take one
    // destroy something.
    for (const [index, expected] of [
      ['1', NIC_ID],
      ['2', NIC_2_ID],
      ['3', NIC_3_ID],
    ] as const) {
      getCalls.length = 0;
      await run(['vm', 'nic', 'app-01', '--nic', index]);
      const used = getCalls.map(([p]) => p).find((p) => p.includes('/network-interfaces/'));
      expect(used, `--nic ${index}`).toBe(`resource/virtual-machines/${VM_ID}/network-interfaces/${expected}`);
    }
  });

  it('refuses a position past the end rather than selecting nothing', async () => {
    await expect(run(['vm', 'nic', 'app-01', '--nic', '4'])).rejects.toThrow();
    expect(errors.join('\n')).toMatch(/no interface 4/i);
  });

  it('passes an id straight through', async () => {
    await run(['vm', 'nic', 'app-01', '--nic', NIC_ID]);
    const path = getCalls.map(([p]) => p).find((p) => p.includes('/network-interfaces/'));
    expect(path).toBe(`resource/virtual-machines/${VM_ID}/network-interfaces/${NIC_ID}`);
  });

  it('shows the id of the public address bound to the interface', async () => {
    await run(['vm', 'nic', 'app-01', '--nic', NIC_ID]);
    const out = logged.join('\n');
    expect(out).toContain(BOUND_IP_ID);
    expect(out).toContain('Public IP ID');
  });

  it('shows the state of the interface and of the address bound to it', async () => {
    await run(['vm', 'nic', 'app-01', '--nic', NIC_ID]);
    const out = logged.join('\n').replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
    expect(out).toMatch(/Operation state\s+attached$/m);
    expect(out).toMatch(/Operation error\s+—$/m);
    expect(out).toMatch(/Public IP state\s+detaching$/m);
  });

  it('refuses something that is neither, rather than sending it', async () => {
    await expect(run(['vm', 'nic', 'app-01', '--nic', 'banana'])).rejects.toThrow();
    expect(errors.join('\n')).toContain('position in the list');
  });
});

describe('vm attach-network', () => {
  it('sends a subnet as subnetId and nothing else', async () => {
    await run(['vm', 'attach-network', VM_ID, '--subnet', SUBNET_ID]);
    expect(post.mock.calls[0]).toEqual([
      `resource/virtual-machines/${VM_ID}/network-interfaces`,
      { subnetId: SUBNET_ID },
    ]);
  });

  it('resolves an L2 segment name to l2SegmentId rather than passing the name through', async () => {
    await run(['vm', 'attach-network', VM_ID, '--l2-segment', 'lab']);
    expect(post.mock.calls[0][1]).toEqual({ l2SegmentId: L2_SEGMENT_ID });
  });

  it('refuses no network at all before any request is made', async () => {
    // Exactly one of the two, as the API requires; with neither the API would
    // answer in terms of its own fields rather than the flags typed here.
    await expect(run(['vm', 'attach-network', VM_ID])).rejects.toThrow();
    expect(errors.join('\n')).toContain('Pass exactly one of --subnet or --l2-segment.');
    expect(post).not.toHaveBeenCalled();
  });
});

describe('vm update', () => {
  it('clears the resource group with an explicit null on "none"', async () => {
    await run(['vm', 'update', '11111111-2222-3333-4444-555555555555', '--resource-group', 'none']);
    expect(put.mock.calls[0][1]).toEqual({ resourceGroupId: null });
  });

  it('refuses an empty update rather than sending a body the strict schema rejects', async () => {
    await expect(run(['vm', 'update', '11111111-2222-3333-4444-555555555555'])).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });
});

describe('vm rescue', () => {
  it('sends sourceType custom, which is where rescue ISOs actually live', async () => {
    // 'catalog' is also accepted, but it reads a different source and fails
    // with "Source image not found" for a rescue ISO, which lives in the
    // custom-images library.
    await run(['vm', 'rescue', '11111111-2222-3333-4444-555555555555', '--image', 'Example Rescue ISO', '--yes']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toMatch(/\/rescue$/);
    expect(body).toEqual({ sourceType: 'custom', sourceImageId: RESCUE_ISO_ID });
  });

  it('resolves the ISO name against custom-images, not the OS image catalog', async () => {
    await run(['vm', 'rescue', '11111111-2222-3333-4444-555555555555', '--image', 'Example Rescue ISO', '--yes']);
    // IMAGE_ID is the OS template; using it here is the bug this guards.
    expect((post.mock.calls[0][1] as Record<string, unknown>).sourceImageId).not.toBe(IMAGE_ID);
  });

  it('rejects a source type the API does not accept', async () => {
    await expect(
      run(['vm', 'rescue', '11111111-2222-3333-4444-555555555555', '--image', 'x', '--source', 'floppy', '--yes']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses a catalog ISO named rather than given by UUID, before any request', async () => {
    const { CliExit } = await import('../lib/exit.js');
    const err = await run([
      'vm',
      'rescue',
      '11111111-2222-3333-4444-555555555555',
      '--image',
      'Example Rescue ISO',
      '--source',
      'catalog',
      '--yes',
    ]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(CliExit);
    expect(process.exitCode).toBe(1);
    expect(post).not.toHaveBeenCalled();
    process.exitCode = 0;
  });

  it('unrescue takes no body', async () => {
    await run(['vm', 'unrescue', '11111111-2222-3333-4444-555555555555', '--yes']);
    expect(del).toHaveBeenCalledWith(expect.stringMatching(/\/rescue$/));
  });
});

describe('bulk routing', () => {
  it('sends one VM through the per-VM endpoint', async () => {
    await run(['vm', 'stop', VM_ID]);
    const [path] = post.mock.calls[0] as [string];
    expect(path).toBe(`resource/virtual-machines/${VM_ID}/stop`);
  });

  it('sends several VMs through the bulk endpoint under an ids key', async () => {
    await run(['vm', 'stop', VM_ID, OTHER_VM_ID]);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/virtual-machines/bulk/stop');
    expect(body).toEqual({ ids: [VM_ID, OTHER_VM_ID] });
  });

  it('maps restart to the reset endpoint in both forms', async () => {
    // The command is `restart`; the API calls it reset.
    await run(['vm', 'restart', VM_ID]);
    expect((post.mock.calls[0] as [string])[0]).toMatch(/\/reset$/);

    post.mockClear();
    await run(['vm', 'restart', VM_ID, OTHER_VM_ID]);
    expect((post.mock.calls[0] as [string])[0]).toBe('resource/virtual-machines/bulk/reset');
  });

  it('uses DELETE for one VM and the bulk POST for several', async () => {
    await run(['vm', 'delete', VM_ID, '--yes']);
    expect((del.mock.calls[0] as [string])[0]).toBe(`resource/virtual-machines/${VM_ID}`);
    // No disposition asked for, so no body: the API returns the addresses to holdings.
    expect((del.mock.calls[0] as unknown[])[2]).toBeUndefined();
    expect(post).not.toHaveBeenCalled();

    del.mockClear();
    await run(['vm', 'delete', VM_ID, OTHER_VM_ID, '--yes']);
    expect(del).not.toHaveBeenCalled();
    expect((post.mock.calls[0] as [string])[0]).toBe('resource/virtual-machines/bulk/delete');
  });

  it('keeps the volume detach verb difference straight', async () => {
    // A single detach is a PUT; the bulk equivalent is a POST.
    await run(['volume', 'detach', VOLUME_ID, '--yes']);
    expect((put.mock.calls[0] as [string])[0]).toBe(`resource/volumes/${VOLUME_ID}/detach`);

    put.mockClear();
    await run(['volume', 'detach', VOLUME_ID, OTHER_VOLUME_ID, '--yes']);
    expect(put).not.toHaveBeenCalled();
    expect((post.mock.calls[0] as [string])[0]).toBe('resource/volumes/bulk/detach');
  });

  it('refuses a batch larger than the API accepts, before calling', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    await expect(run(['vm', 'stop', ...many])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('vm delete part way through a batch', () => {
  // UUIDs, so each resolves to itself: the listing fixture holds one machine,
  // and resolving three names would fail before the delete loop is reached.
  const A = '11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const B = '22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const C = '33333333-cccc-4ccc-8ccc-cccccccccccc';

  it('keeps going after one machine is refused, and still fails', async () => {
    // With --release-public-ips each machine is its own request. A refusal
    // must not throw out of the loop, where the machines after it would never
    // be attempted and the job ids of the deletions already accepted would be
    // lost. A delete is irreversible the moment it is accepted.
    del.mockReset();
    del
      .mockResolvedValueOnce({ success: true, data: { job: { id: 'job-1' } } })
      .mockRejectedValueOnce(new ApiErrorClass(409, 'VM has an attached volume'))
      .mockResolvedValueOnce({ success: true, data: { job: { id: 'job-3' } } });

    // The command still fails, and does so after the loop rather than during
    // it — which is what lets the other two be attempted at all.
    await expect(run(['vm', 'delete', A, B, C, '--release-public-ips', '--yes'])).rejects.toThrow();

    // All three attempted, not one.
    expect(del).toHaveBeenCalledTimes(3);
    expect(process.exitCode).toBe(1);
  });

  it('keeps the machine error code on a batch refusal, as a single delete does', async () => {
    // Formatted by hand in the in-loop catch, every refusal here — one
    // machine or several — loses the code the rest of the CLI appends and
    // the debug body. The details ride on the local double, the class the
    // command sees, so `describeApiError` reads the code off them.
    del.mockReset();
    del.mockRejectedValue(
      Object.assign(new ApiErrorClass(409, 'VM has an attached volume'), {
        details: { error: { code: 'VOLUME_ATTACHED' } },
      }),
    );

    await expect(run(['vm', 'delete', A, B, '--release-public-ips', '--yes'])).rejects.toThrow();

    expect(errors.join('\n')).toContain('(VOLUME_ATTACHED)');
  });

  it('stops the batch on a command-wide refusal instead of retrying it per machine', async () => {
    // A CliExit is the command ending itself — no API key, an unsafe base
    // URL. Counted as one machine failing, it is retried once per argument
    // and its message repeated once per argument, for a condition that
    // cannot improve.
    process.exitCode = 0;
    const { CliExit } = await import('../lib/exit.js');
    del.mockReset();
    del.mockRejectedValue(new CliExit(1));

    await expect(run(['vm', 'delete', A, B, C, '--release-public-ips', '--yes'])).rejects.toThrow();

    expect(del).toHaveBeenCalledTimes(1);
  });
  it('names the job holding a machine under its refusal', async () => {
    const HOLDER = 'd559d1ae-1579-43ba-8b0d-0ad8fe4f2dbc';
    del.mockReset();
    // The file's double takes no details, so the body is set on it: the command
    // checks the error against the double, and reads the hint off this body.
    del.mockRejectedValueOnce(
      Object.assign(new ApiErrorClass(409, 'app-01 is busy: resize in progress.'), {
        details: {
          error: {
            code: 'RESOURCE_BUSY',
            statusCode: 409,
            details: {
              resourceType: 'virtual_machine',
              resourceId: A,
              heldBy: { jobId: HOLDER, resourceType: 'virtual_machine', operation: 'resize', verb: 'resize' },
            },
          },
        },
      }),
    );
    const warned: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(' '));
    });

    await expect(run(['vm', 'delete', A, '--yes'])).rejects.toThrow();

    const onStderr = [...errors, ...warned].join('\n');
    expect(onStderr).toContain('app-01 is busy: resize in progress.');
    expect(onStderr).toContain(`Follow it with 'gpcn job wait ${HOLDER}' and retry once it ends.`);
  });

  it('waits on the machines it did delete when another was refused', async () => {
    // The second delete is accepted with no job in its answer, so the wait it
    // asked for has nothing to follow; the refusal of the first must not hide
    // that.
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;
    del.mockReset();
    del
      .mockRejectedValueOnce(new ApiErrorClass(409, 'VM has an attached volume'))
      .mockResolvedValueOnce({ success: true, data: {} });

    await expect(run(['vm', 'delete', A, B, '--release-public-ips', '--yes', '--wait'])).rejects.toThrow(CliExit);

    expect(process.exitCode).toBe(1);
    const said = errors.join('\n');
    expect(said).toContain(`VM ${A}: VM has an attached volume`);
    expect(said).toContain('The platform accepted the request without naming a job, so --wait cannot follow it.');
  });

  it('succeeds when every machine is accepted', async () => {
    // The other half: a loop that always failed would pass the case above.
    // The exit code is reset explicitly because it is process-wide and the
    // previous case deliberately leaves it non-zero.
    process.exitCode = 0;
    del.mockReset();
    del.mockResolvedValue({ success: true, data: { job: { id: 'job-1' } } });

    await run(['vm', 'delete', A, B, C, '--release-public-ips', '--yes']);

    expect(del).toHaveBeenCalledTimes(3);
    expect(process.exitCode).toBe(0);
  });
});

describe('vm events', () => {
  it('refuses a --limit that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['vm', 'events', 'app-01', '--limit', '12x'], 'limit');
  });
});

describe('vm list --status', () => {
  it('sends the status through the listing filter the API actually takes', async () => {
    // This endpoint has a status filter, and without the flag anyone wanting
    // one has to fetch every page and filter the JSON themselves.
    getCalls.length = 0;
    await run(['vm', 'list', '--status', 'Running,Stopped']);
    const call = getCalls.find(([p]) => p === 'resource/virtual-machines');
    const params = call?.[1] as { filter?: Record<string, unknown>; status?: unknown } | undefined;
    expect(params?.filter).toMatchObject({ status: 'Running,Stopped' });
    // Nested under `filter`, like every other filter on this endpoint, rather
    // than as a flat key the API would ignore.
    expect(params?.status).toBeUndefined();
  });

  it('sends no status key when the flag is absent', async () => {
    getCalls.length = 0;
    await run(['vm', 'list']);
    const call = getCalls.find(([p]) => p === 'resource/virtual-machines');
    const params = call?.[1] as { filter?: Record<string, unknown> } | undefined;
    expect(params?.filter?.status).toBeUndefined();
  });
});

describe('what an interface says it is attached to', () => {
  it('falls back to the id when the API has not filled in a name', () => {
    // A name is a convenience the API does not always supply — a network still
    // building has none — and an em dash tells the reader nothing and gives a
    // script nothing to act on.
    expect(nicNetwork({ world: 'l2', l2SegmentName: null, l2SegmentId: 'l2-1' }).network).toBe('l2-1');
    // The VPC has no id fallback, and the reachable shape is why: the name
    // and the id are null together, so one without the other does not exist.
    expect(
      nicNetwork({ world: 'vpc', vpcName: null, vpcId: null, subnetName: null, vpcSubnetId: 'sub-1' }).network,
    ).toBe('— / sub-1');
  });

  it('still prefers the name when there is one', () => {
    expect(nicNetwork({ world: 'l2', l2SegmentName: 'lab', l2SegmentId: 'l2-1' }).network).toBe('lab');
  });

  it('shows a kind of network it does not know as the API names it', () => {
    // A world added after this build is none of the known kinds, and naming
    // it something it is not would mislead more than showing it raw.
    const unknown = { world: 'transit' } as unknown as Parameters<typeof nicNetwork>[0];
    expect(nicNetwork(unknown)).toEqual({ kind: 'transit', network: '—' });
  });
});

describe('machine-readable output', () => {
  it('keeps the row-count footer out of JSON, which has to stay parseable', async () => {
    // The footer is prose. Printed after the document it makes `--output json`
    // unusable by anything downstream.
    for (const argv of [
      ['vm', 'list'],
      ['gpu', 'list'],
      ['volume', 'list'],
      ['ssh-key', 'list'],
    ]) {
      logged.length = 0;
      await run([...argv, '--output', 'json']);
      expect(() => JSON.parse(logged.join('\n'))).not.toThrow();
    }
  });
});
