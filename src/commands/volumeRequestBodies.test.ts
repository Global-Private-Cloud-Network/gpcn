// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the volume commands. The fixtures and the runner
// are shared through testSupport/requestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  DC_ID,
  VM_ID,
  VOLUME_SKU_ID,
  VOLUME_ID,
  RESOURCE_GROUP_ID,
  getCalls,
  detailOverrides,
  logged,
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

const { registerVolume } = await import('./volume.js');
const { registerVm } = await import('./vm.js');
const { registerInventory } = await import('./inventory.js');

const run = runner([registerVolume, registerVm, registerInventory]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('volume create', () => {
  it('refuses a --size that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(
      run,
      ['volume', 'create', '--name', 'data-01', '--datacenter', 'CHI-1', '--size', '12x'],
      'size',
    );
  });

  it('resolves size and type to a skuId and never sends sizeGb', async () => {
    // The API rejects sizeGb outright: the SKU is the single source of truth
    // for size, so sending both could mismatch billing and provisioning.
    await run(['volume', 'create', '--name', 'data-01', '--datacenter', 'CHI-1', '--size', '256']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/volumes');
    expect(body).toEqual({ name: 'data-01', datacenterId: DC_ID, skuId: VOLUME_SKU_ID });
    expect(body).not.toHaveProperty('sizeGb');
  });

  it('resolves a --resource-group name to its UUID', async () => {
    await run([
      'volume',
      'create',
      '--name',
      'data-01',
      '--datacenter',
      'CHI-1',
      '--size',
      '256',
      '--resource-group',
      'example-group',
    ]);
    const [, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(body).toEqual({
      name: 'data-01',
      datacenterId: DC_ID,
      skuId: VOLUME_SKU_ID,
      resourceGroupId: RESOURCE_GROUP_ID,
    });
  });

  it('prints the new ID as JSON, not a sentence', async () => {
    // The create answers with its job and the volume row it wrote. This
    // answer carries no row, so without --wait there is no id to print, and
    // the document says so with null rather than leaving the key out.
    // Without --output the only way to recover an id would be to list
    // volumes and match on the name, which stops being an answer the moment
    // two volumes share one.
    await run(['volume', 'create', '--name', 'data-01', '--datacenter', 'CHI-1', '--size', '256', '--output', 'json']);
    const printed = JSON.parse(logged.join('\n'));
    expect(printed).toHaveProperty('jobId', 'job-1');
    // Explicitly null, not merely present: `toHaveProperty('volumeId')` passes
    // on null, so it could not tell an answer that carried no row from one
    // that did, and the cases around this one exist to tell those apart.
    expect(printed.volumeId).toBeNull();
  });

  it('carries the volume id once --wait has followed the job', async () => {
    // After a wait the job's own resourceId is the API's last word on what
    // it produced, and it wins over the row the answer carried. Without this
    // case the no-wait assertions above are the only coverage, and they pass
    // whether or not a wait ever recovers an id.
    post.mockImplementation((path: string) => {
      if (path === 'resource/jobs') {
        return Promise.resolve({
          success: true,
          data: { jobs: [{ id: 'job-1', outcome: 'succeeded', resourceId: VOLUME_ID }], notFound: [] },
        });
      }
      // The answer's row carries a different id, so the assertion below pins
      // that the job's own resourceId wins once the wait has followed it.
      return Promise.resolve({
        success: true,
        data: { job: { id: 'job-1' }, resource: { id: 'd4c3b2a1-6f5e-4d8c-9b7a-1e2f3a4b5c6d' } },
      });
    });

    await run([
      'volume',
      'create',
      '--name',
      'data-01',
      '--datacenter',
      'CHI-1',
      '--size',
      '256',
      '--wait',
      '--output',
      'json',
    ]);
    const printed = JSON.parse(logged.join('\n'));
    expect(printed.volumeId).toBe(VOLUME_ID);
  });

  it('carries the id of the row the create wrote, without waiting', async () => {
    post.mockResolvedValue({
      success: true,
      data: { job: { id: 'job-1' }, resource: { id: VOLUME_ID, name: 'data-01' } },
    });

    await run(['volume', 'create', '--name', 'data-01', '--datacenter', 'CHI-1', '--size', '256', '--output', 'json']);

    const printed = JSON.parse(logged.join('\n'));
    expect(printed).toEqual({ jobId: 'job-1', volumeId: VOLUME_ID });
    // Read off the answer, not the job: nothing was polled.
    expect(post.mock.calls.some(([p]) => p === 'resource/jobs')).toBe(false);
  });

  it('says nothing but the document when the output is machine-readable', async () => {
    // "Volume creation started." on stdout ahead of the JSON is what makes a
    // caller's JSON.parse fail somewhere else entirely.
    await run(['volume', 'create', '--name', 'data-01', '--datacenter', 'CHI-1', '--size', '256', '--output', 'json']);
    expect(logged.join('\n')).not.toContain('started');
  });
});

describe('volume get', () => {
  it('says which job holds the volume and why its create failed', async () => {
    const holder = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d02';
    detailOverrides.set(`resource/volumes/${VOLUME_ID}`, {
      id: VOLUME_ID,
      name: 'data-01',
      status: 'error',
      ...parkedAndHeld(holder, 'volume'),
    });

    await run(['volume', 'get', VOLUME_ID]);

    const out = plainOutput();
    expect(out).toMatch(/Failure reason\s+No capacity left in CHI-1$/m);
    expect(out).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });
});

describe('volume retry', () => {
  it('posts an empty body to the retry path, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0002-4000-8000-000000000002', VOLUME_ID);

    await run(['volume', 'retry', VOLUME_ID, '--wait']);

    const [path, body] = post.mock.calls[0] as [string, unknown];
    expect(path).toBe(`resource/volumes/${VOLUME_ID}/retry`);
    expect(body).toEqual({});
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0002-4000-8000-000000000002'] });
  });
});

describe('--vm takes a name', () => {
  it('volume list filters on the UUID of the VM it names', async () => {
    await run(['volume', 'list', '--vm', 'app-01']);
    const [, params] = getCalls.find(([path]) => path === 'resource/volumes') as [string, { filter?: unknown }];
    expect(params.filter).toMatchObject({ virtualMachineId: VM_ID });
  });

  it('inventory vm-sizes asks for the upgrades of the UUID of the VM it names', async () => {
    await run(['inventory', 'vm-sizes', '--datacenter', 'CHI-1', '--vm', 'app-01']);
    const sizes = getCalls.find(([path]) => path.endsWith('/virtual-machine-sizes'));
    expect(sizes).toEqual([`resource/data-centers/${DC_ID}/virtual-machine-sizes`, { vmId: VM_ID }]);
  });
});

describe('volume attach and resize', () => {
  it('attaches with virtualMachineId, not vmId', async () => {
    await run([
      'volume',
      'attach',
      '77777777-2222-3333-4444-555555555555',
      '--vm',
      '88888888-2222-3333-4444-555555555555',
    ]);
    const body = put.mock.calls[0][1] as Record<string, unknown>;
    expect(body).toHaveProperty('virtualMachineId');
    expect(body).not.toHaveProperty('vmId');
  });

  it('resizes with newSizeGb, not sizeGb', async () => {
    await run(['volume', 'resize', '77777777-2222-3333-4444-555555555555', '--size', '512']);
    const body = put.mock.calls[0][1] as Record<string, unknown>;
    expect(body).toEqual({ newSizeGb: 512 });
  });
});
