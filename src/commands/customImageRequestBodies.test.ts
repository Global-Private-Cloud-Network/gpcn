// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

// Request-body contract guards for the custom image commands. The fixtures and the runner
// are shared through testSupport/requestBodyHarness.ts.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import nodePath from 'path';
import {
  DC_ID,
  RESCUE_ISO_ID,
  CUSTOM_IMAGE_ID,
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

const { registerCustomImage } = await import('./customimage.js');

const run = runner([registerCustomImage]);

beforeEach(resetHarness);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('custom-image upload', () => {
  let dir: string;
  let isoPath: string;

  /** Routes the three calls an upload makes, in the shapes the API returns. */
  function routeUploadPosts(): void {
    post.mockImplementation((path: string) => {
      if (path === 'resource/custom-images') {
        return Promise.resolve({
          success: true,
          data: {
            imageId: CUSTOM_IMAGE_ID,
            uploadId: 'upload-1',
            partSize: 16 * 1024 * 1024,
            parts: [{ partNumber: 1, url: 'https://store.test/part/1' }],
            expiresAt: '2026-08-22T20:00:00.000Z',
          },
        });
      }
      return Promise.resolve({ success: true, data: { imageId: CUSTOM_IMAGE_ID, state: 'staged' } });
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(nodePath.join(tmpdir(), 'gpcn-contract-'));
    isoPath = nodePath.join(dir, 'example.iso');
    writeFileSync(isoPath, Buffer.alloc(64, 7));
    routeUploadPosts();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('declares the real byte length and the filename the format is inferred from', async () => {
    await run(['custom-image', 'upload', isoPath]);

    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/custom-images');
    expect(body).toMatchObject({
      name: 'example',
      imageType: 'iso',
      osFamily: 'linux',
      filename: 'example.iso',
      contentLength: 64,
    });
    // The API infers the storage format from the extension, so a path here
    // instead of a basename would not resolve.
    expect(body.filename).not.toContain(nodePath.sep);
  });

  it('refuses a --concurrency that is not a whole number, before any request', async () => {
    await expectWholeNumberRefusal(run, ['custom-image', 'upload', isoPath, '--concurrency', '12x'], 'concurrency');
  });

  it('defaults to BIOS and sends the field rather than relying on the API default', async () => {
    // The API defaults to UEFI when the key is absent. BIOS images are the more
    // common case, so the CLI states its choice on every upload.
    await run(['custom-image', 'upload', isoPath]);
    expect((post.mock.calls[0][1] as Record<string, unknown>).uefi).toBe(false);

    post.mockClear();
    routeUploadPosts();
    await run(['custom-image', 'upload', isoPath, '--firmware', 'uefi']);
    expect((post.mock.calls[0][1] as Record<string, unknown>).uefi).toBe(true);
  });

  it.each([
    ['image.img', 'qcow2'],
    ['image.raw', 'qcow2'],
    ['image.qcow2', 'qcow2'],
  ])('sends a QCOW2 file named %s as %s', async (filename, format) => {
    const file = nodePath.join(dir, filename);
    writeFileSync(file, Buffer.concat([Buffer.from([0x51, 0x46, 0x49, 0xfb]), Buffer.alloc(60)]));
    await run(['custom-image', 'upload', file]);
    expect(post.mock.calls[0][1]).toMatchObject({ filename, format, imageType: 'template' });
  });

  it('sends an .img with no QCOW2 signature as raw, one shorter than the signature included', async () => {
    const file = nodePath.join(dir, 'image.img');
    for (const bytes of [Buffer.alloc(64, 7), Buffer.from([0x51, 0x46])]) {
      post.mockClear();
      routeUploadPosts();
      writeFileSync(file, bytes);
      await run(['custom-image', 'upload', file]);
      expect(post.mock.calls[0][1]).toMatchObject({ format: 'raw' });
    }
  });

  it('sends VirtIO hardware unless told otherwise', async () => {
    await run(['custom-image', 'upload', isoPath]);
    expect(post.mock.calls[0][1]).toMatchObject({ diskController: 'virtio', networkAdapter: 'virtio' });

    post.mockClear();
    routeUploadPosts();
    await run(['custom-image', 'upload', isoPath, '--disk-controller', 'sata', '--network-adapter', 'e1000']);
    expect(post.mock.calls[0][1]).toMatchObject({ diskController: 'sata', networkAdapter: 'e1000' });
  });

  it.each([
    ['--disk-controller', 'ide', "Unknown disk controller 'ide'. Use: virtio, sata"],
    ['--network-adapter', 'rtl8139', "Unknown network adapter 'rtl8139'. Use: virtio, e1000"],
  ])('refuses an unknown %s before uploading anything', async (flag, value, message) => {
    await expect(run(['custom-image', 'upload', isoPath, flag, value])).rejects.toThrow();
    expect(errors.join('\n')).toContain(message);
    expect(post).not.toHaveBeenCalled();
  });

  it('finalizes with parts only — the uploadId is not accepted back', async () => {
    // complete-multipart takes `parts` alone; the API tracks the uploadId
    // itself from the image id in the URL.
    await run(['custom-image', 'upload', isoPath]);

    const [path, body] = post.mock.calls[1] as [string, Record<string, unknown>];
    expect(path).toBe(`resource/custom-images/${CUSTOM_IMAGE_ID}/complete-multipart`);
    expect(body).toEqual({ parts: [{ partNumber: 1, etag: '"etag-1"' }] });
    expect(body).not.toHaveProperty('uploadId');
  });

  it('enables hotplug afterwards, because the upload body has nowhere to say so', async () => {
    await run(['custom-image', 'upload', isoPath]);
    expect(put).toHaveBeenCalledWith(`resource/custom-images/${CUSTOM_IMAGE_ID}`, { networkHotplug: true });
  });

  it('leaves hotplug alone when asked not to set it', async () => {
    await run(['custom-image', 'upload', isoPath, '--hotplug', 'no']);
    expect(put).not.toHaveBeenCalled();
  });

  it('rejects a template that is really installer media before uploading anything', async () => {
    await expect(run(['custom-image', 'upload', isoPath, '--type', 'template'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('deletes the pending image when the upload fails', async () => {
    post.mockImplementation((path: string) => {
      if (path === 'resource/custom-images') {
        return Promise.resolve({
          success: true,
          data: { imageId: CUSTOM_IMAGE_ID, uploadId: 'u', partSize: 16, parts: [{ partNumber: 1, url: 'u' }] },
        });
      }
      return Promise.reject(new Error('assembly failed'));
    });

    await expect(run(['custom-image', 'upload', isoPath])).rejects.toThrow();
    // Otherwise the tenant is left with a pending row and a half-written object.
    expect(del).toHaveBeenCalledWith(`resource/custom-images/${CUSTOM_IMAGE_ID}`);
  });

  it('refuses an unknown --output before the upload, not after the image is staged', async () => {
    // Run between the completed multipart upload and the line that clears
    // `imageId`, getOutputFormat's refusal would unwind into the action's
    // catch, which deletes the image a multi-gigabyte upload has just staged.
    // The flag is parsed first, so nothing is sent at all.
    await expect(run(['custom-image', 'upload', isoPath, '--output', 'xml'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('writes one parseable document under --output json, with no prose in front of it', async () => {
    // The part-count line, the upload progress and the completion line must
    // not reach stdout under this flag, or `--output json | jq` fails to parse
    // on every run; the `Custom image staged: <uuid>` line is suppressed under
    // it too, so the document is the only thing to read.
    await run(['custom-image', 'upload', isoPath, '--hotplug', 'no', '--output', 'json']);

    expect(logged).toHaveLength(1);
    const doc = JSON.parse(logged[0]) as { imageId?: string; state?: string };
    expect(doc.imageId).toBe(CUSTOM_IMAGE_ID);
    expect(doc.state).toBe('staged');
  });
});

describe('custom-image deploy', () => {
  it('sends datacenterIds as an array of UUIDs', async () => {
    await run(['custom-image', 'deploy', 'Example Template', '--datacenter', 'CHI-1']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`resource/custom-images/${CUSTOM_IMAGE_ID}/deployments`);
    expect(body).toEqual({ datacenterIds: [DC_ID] });
  });

  it('refuses a missing --datacenter before any request', async () => {
    // Commander names the flag and exits 1; nothing is read or sent.
    await expect(run(['custom-image', 'deploy', 'Example Template'])).rejects.toMatchObject({
      code: 'commander.missingMandatoryOptionValue',
      exitCode: 1,
    });
    expect(getCalls).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses an empty data center list before any request', async () => {
    process.exitCode = 0;

    await expect(run(['custom-image', 'deploy', 'Example Template', '--datacenter', ','])).rejects.toThrow();

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      '--datacenter names no data center: give at least one data center ID, code or name.',
    );
    expect(getCalls).toEqual([]);
    expect(post).not.toHaveBeenCalled();
  });

  it('accepts datacenters comma-separated as well as repeated', async () => {
    await run(['custom-image', 'deploy', 'Example Template', '--datacenter', 'CHI-1,CHI-1']);
    // Both spellings land in the same list; duplicates are the API's to reject.
    expect((post.mock.calls[0][1] as { datacenterIds: string[] }).datacenterIds).toEqual([DC_ID, DC_ID]);
  });

  /** The deploy job the platform starts for CHI-1; no other fixture uses the id. */
  const DEPLOY_JOB_ID = '9a1b2c3d-0005-4000-8000-000000000005';

  /** Answers the deploy with one job for CHI-1, and the job poll with how that job ended. */
  function answerDeploy(ended: { outcome: string; failureReason?: string }): void {
    post.mockImplementation((path: string) =>
      Promise.resolve(
        path === 'resource/jobs'
          ? {
              success: true,
              data: {
                jobs: [
                  {
                    id: DEPLOY_JOB_ID,
                    outcome: ended.outcome,
                    failureReason: ended.failureReason ?? null,
                    resourceId: CUSTOM_IMAGE_ID,
                  },
                ],
                notFound: [],
              },
            }
          : {
              success: true,
              data: { jobs: [{ job: { id: DEPLOY_JOB_ID }, resource: { datacenterId: DC_ID } }], failures: [] },
            },
      ),
    );
  }

  it('with --wait, follows the deploy job the platform started for each data center', async () => {
    answerDeploy({ outcome: 'succeeded' });
    process.exitCode = 0;

    await run(['custom-image', 'deploy', 'Example Template', '--datacenter', 'CHI-1', '--wait']);

    expect(polledFor()).toContainEqual({ jobIds: [DEPLOY_JOB_ID] });
    expect(process.exitCode).toBe(0);
  });

  it('reports the data center whose deploy job failed and exits 1', async () => {
    const { CliExit } = await import('../lib/exit.js');
    answerDeploy({ outcome: 'failed', failureReason: 'registration timed out' });
    process.exitCode = 0;

    await expect(
      run(['custom-image', 'deploy', 'Example Template', '--datacenter', 'CHI-1', '--wait']),
    ).rejects.toThrow(CliExit);

    expect(errors.join('\n')).toContain('Deploying to CHI-1 failed: registration timed out');
    expect(process.exitCode).toBe(1);
  });
});

describe('custom-image update', () => {
  it('sends only the fields given, since the schema is strict', async () => {
    await run(['custom-image', 'update', 'Example Template', '--name', 'renamed']);
    const [path, body] = put.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe(`resource/custom-images/${CUSTOM_IMAGE_ID}`);
    expect(body).toEqual({ name: 'renamed' });
  });

  it('wraps a provisioning choice in the config object the API expects', async () => {
    await run(['custom-image', 'update', 'Example Template', '--config', 'cloud-init']);
    expect(put.mock.calls[0][1]).toEqual({ config: { type: 'cloud-init' } });
  });

  it('sends the hardware settings of one image', async () => {
    await run(['custom-image', 'update', 'Example Template', '--disk-controller', 'sata']);
    expect(put.mock.calls[0][1]).toEqual({ diskController: 'sata' });

    put.mockClear();
    await run(['custom-image', 'update', 'Example Template', '--network-adapter', 'e1000']);
    expect(put.mock.calls[0][1]).toEqual({ networkAdapter: 'e1000' });
  });

  it('refuses to apply a hardware setting to several images at once', async () => {
    await expect(
      run(['custom-image', 'update', 'Example Template', 'Example Rescue ISO', '--disk-controller', 'sata']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('refuses an update with nothing in it', async () => {
    await expect(run(['custom-image', 'update', 'Example Template'])).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it('routes several images through bulk edit', async () => {
    await run(['custom-image', 'update', 'Example Template', 'Example Rescue ISO', '--inactive']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/custom-images/bulk/edit');
    expect(body).toEqual({ ids: [CUSTOM_IMAGE_ID, RESCUE_ISO_ID], data: { active: false } });
  });

  it('refuses to apply a name to several images at once', async () => {
    // bulk/edit carries only operational fields, and one name across many
    // images is a mistake rather than a request.
    await expect(
      run(['custom-image', 'update', 'Example Template', 'Example Rescue ISO', '--name', 'same']),
    ).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('custom-image delete', () => {
  it('deletes one image directly', async () => {
    await run(['custom-image', 'delete', 'Example Template', '--yes']);
    expect(del).toHaveBeenCalledWith(`resource/custom-images/${CUSTOM_IMAGE_ID}`);
    expect(post).not.toHaveBeenCalled();
  });

  it('routes several through bulk delete under an ids key', async () => {
    await run(['custom-image', 'delete', 'Example Template', 'Example Rescue ISO', '--yes']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('resource/custom-images/bulk/delete');
    expect(body).toEqual({ ids: [CUSTOM_IMAGE_ID, RESCUE_ISO_ID] });
  });

  it('deletes images that had no deployments under --wait without a wait', async () => {
    // Only an image with deployments starts a delete job, so a batch of
    // undeployed images answers with every id deleted and no job at all.
    post.mockResolvedValue({
      success: true,
      data: { succeeded: [CUSTOM_IMAGE_ID, RESCUE_ISO_ID], jobs: [], failed: [] },
    });
    process.exitCode = 0;

    await run(['custom-image', 'delete', 'Example Template', 'Example Rescue ISO', '--yes', '--wait']);

    expect(process.exitCode).toBe(0);
    expect(post.mock.calls.some(([path]) => path === 'resource/jobs')).toBe(false);
    expect(logged.join('\n')).toContain('2 custom image(s) deleted.');
  });

  it('undeploy targets one datacenter, not the whole image', async () => {
    await run(['custom-image', 'undeploy', 'Example Template', '--datacenter', 'CHI-1', '--yes']);
    expect(del).toHaveBeenCalledWith(`resource/custom-images/${CUSTOM_IMAGE_ID}/deployments/${DC_ID}`);
  });

  it('refuses to wait on an undeploy the platform accepted without naming a job', async () => {
    const { CliExit } = await import('../lib/exit.js');
    del.mockResolvedValueOnce({ success: true, data: {} });
    process.exitCode = 0;

    await expect(
      run(['custom-image', 'undeploy', 'Example Template', '--datacenter', 'CHI-1', '--yes', '--wait']),
    ).rejects.toThrow(CliExit);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      'The platform accepted the request without naming a job, so --wait cannot follow it.',
    );
    expect(logged.join('\n')).not.toContain('Deployment removed.');
  });
});

describe('custom-image list', () => {
  it('sends its filters under their own names', async () => {
    await run(['custom-image', 'list', '--datacenter', 'CHI-1', '--type', 'iso', '--active']);
    const call = getCalls.find(([path]) => path === 'resource/custom-images');
    expect(call?.[1]).toMatchObject({ datacenterId: DC_ID, imageType: 'iso', active: 'true' });
  });
});

describe('custom-image get', () => {
  it('shows the hardware settings, and says when the data center decides', async () => {
    const path = `resource/custom-images/${CUSTOM_IMAGE_ID}`;
    detailOverrides.set(path, { id: CUSTOM_IMAGE_ID, deployments: [], diskController: 'sata', networkAdapter: null });
    await run(['custom-image', 'get', 'Example Template']);

    const out = plainOutput();
    expect(out).toMatch(/Disk controller\s+sata$/m);
    expect(out).toMatch(/Network adapter\s+data center default$/m);
  });

  it('says which job holds the custom image and why its last job failed', async () => {
    const holder = '0d0d0d0d-0d0d-4d0d-8d0d-0d0d0d0d0d04';
    detailOverrides.set(`resource/custom-images/${CUSTOM_IMAGE_ID}`, {
      id: CUSTOM_IMAGE_ID,
      name: 'Example Template',
      state: 'failed',
      deployments: [],
      ...parkedAndHeld(holder, 'custom_image'),
    });

    await run(['custom-image', 'get', 'Example Template']);

    const out = plainOutput();
    expect(out).toMatch(/Failure reason\s+No capacity left in CHI-1$/m);
    expect(out).toMatch(new RegExp(`Held by\\s+create \\(job ${holder}\\)$`, 'm'));
  });
});

describe('custom-image retry', () => {
  it('posts an empty body to the one deployment, and --wait follows the job it started', async () => {
    answerRetry('9a1b2c3d-0003-4000-8000-000000000003', CUSTOM_IMAGE_ID);

    await run(['custom-image', 'retry', 'Example Template', '--datacenter', 'CHI-1', '--wait']);

    const [path, body] = post.mock.calls[0] as [string, unknown];
    expect(path).toBe(`resource/custom-images/${CUSTOM_IMAGE_ID}/deployments/${DC_ID}/retry`);
    expect(body).toEqual({});
    expect(polledFor()).toContainEqual({ jobIds: ['9a1b2c3d-0003-4000-8000-000000000003'] });
  });
});

describe('complete-multipart resilience', () => {
  it('retries a transient network failure instead of deleting a finished upload', async () => {
    // One dropped response at the finalize step must not trigger the cleanup
    // path, which deletes a pending image whose bytes are fully uploaded.
    let completeCalls = 0;
    post.mockImplementation((p: string) => {
      if (p === 'resource/custom-images') {
        return Promise.resolve({
          success: true,
          data: { imageId: CUSTOM_IMAGE_ID, uploadId: 'u', partSize: 16, parts: [{ partNumber: 1, url: 'u' }] },
        });
      }
      if (p.endsWith('/complete-multipart')) {
        completeCalls += 1;
        if (completeCalls === 1) {
          return Promise.reject(new ApiErrorClass(0, 'Network error on POST: socket hang up'));
        }
        return Promise.resolve({ success: true, data: { imageId: CUSTOM_IMAGE_ID, state: 'staged' } });
      }
      return Promise.resolve({ success: true, data: {} });
    });

    const dir2 = mkdtempSync(nodePath.join(tmpdir(), 'gpcn-f10-'));
    const iso = nodePath.join(dir2, 'retry.iso');
    writeFileSync(iso, Buffer.alloc(16, 3));
    try {
      await run(['custom-image', 'upload', iso, '--hotplug', 'no']);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }

    expect(completeCalls).toBe(2);
    expect(del).not.toHaveBeenCalled();
  });
});
