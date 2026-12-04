// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { runUpload, putPart, partRange, UploadError, type PartSpec, type PutPartArgs } from './upload.js';

const PART_SIZE = 8;
let dir: string;
let filePath: string;

/** A file of `size` bytes whose contents identify each byte's position. */
function writeFixture(size: number): string {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i % 251;
  const p = path.join(dir, 'image.raw');
  writeFileSync(p, bytes);
  return p;
}

function specs(count: number): PartSpec[] {
  return Array.from({ length: count }, (_, i) => ({ partNumber: i + 1, url: `https://store.test/part/${i + 1}` }));
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'gpcn-upload-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('partRange', () => {
  it('gives the final part only the bytes that remain', () => {
    // 20 bytes at a part size of 8 is 8 + 8 + 4, not 8 + 8 + 8. Reading a full
    // part size off the end pads the object and corrupts the image.
    expect(partRange(1, 8, 20)).toEqual({ start: 0, length: 8 });
    expect(partRange(3, 8, 20)).toEqual({ start: 16, length: 4 });
  });

  it('handles a file smaller than one part', () => {
    expect(partRange(1, 16, 5)).toEqual({ start: 0, length: 5 });
  });
});

describe('runUpload', () => {
  it('sends each part its own byte range and returns parts in order', async () => {
    filePath = writeFixture(20);
    const seen = new Map<number, number[]>();

    const parts = await runUpload({
      filePath,
      fileSize: 20,
      partSize: PART_SIZE,
      parts: specs(3),
      concurrency: 3,
      signal: new AbortController().signal,
      refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
      putPartImpl: ({ url, body }: PutPartArgs) => {
        const partNumber = Number(url.split('/').pop());
        seen.set(partNumber, Array.from(body));
        return Promise.resolve(`"etag-${partNumber}"`);
      },
    });

    expect(parts).toEqual([
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
      { partNumber: 3, etag: '"etag-3"' },
    ]);
    expect(seen.get(1)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(seen.get(3)).toEqual([16, 17, 18, 19]);
  });

  it('passes each ETag through untouched', async () => {
    // Whatever putPart reports is what complete-multipart must receive; the
    // verbatim-header guarantee itself is asserted against putPart below.
    filePath = writeFixture(4);
    const parts = await runUpload({
      filePath,
      fileSize: 4,
      partSize: PART_SIZE,
      parts: specs(1),
      signal: new AbortController().signal,
      refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
      putPartImpl: () => Promise.resolve('"d41d8cd98f00b204e9800998ecf8427e"'),
    });
    expect(parts[0].etag).toBe('"d41d8cd98f00b204e9800998ecf8427e"');
  });

  it('re-signs a part once when its URL has expired', async () => {
    filePath = writeFixture(4);
    const refresh = vi.fn().mockResolvedValue('https://store.test/part/1?fresh');
    const attempts: string[] = [];

    const parts = await runUpload({
      filePath,
      fileSize: 4,
      partSize: PART_SIZE,
      parts: specs(1),
      signal: new AbortController().signal,
      refreshPartUrl: refresh,
      putPartImpl: ({ url }: PutPartArgs) => {
        attempts.push(url);
        if (attempts.length === 1) throw new UploadError('HTTP_ERROR', 'expired', 403);
        return Promise.resolve('"etag-1"');
      },
    });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(attempts[1]).toContain('fresh');
    expect(parts).toHaveLength(1);
  });

  it('retries a transient failure and then succeeds', async () => {
    filePath = writeFixture(4);
    let calls = 0;

    const parts = await runUpload({
      filePath,
      fileSize: 4,
      partSize: PART_SIZE,
      parts: specs(1),
      signal: new AbortController().signal,
      refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
      backoffMs: [0],
      putPartImpl: () => {
        calls += 1;
        if (calls === 1) throw new UploadError('NETWORK_ERROR', 'socket hang up');
        return Promise.resolve('"etag-1"');
      },
    });

    expect(calls).toBe(2);
    expect(parts).toHaveLength(1);
  });

  it('gives up rather than retrying a doomed part forever', async () => {
    filePath = writeFixture(4);
    let calls = 0;

    await expect(
      runUpload({
        filePath,
        fileSize: 4,
        partSize: PART_SIZE,
        parts: specs(1),
        signal: new AbortController().signal,
        refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
        backoffMs: [0, 0, 0],
        putPartImpl: () => {
          calls += 1;
          throw new UploadError('HTTP_ERROR', 'boom', 500);
        },
      }),
    ).rejects.toBeInstanceOf(UploadError);

    // Initial attempt plus the three backoff steps.
    expect(calls).toBe(4);
  });

  it('stops the siblings once one part fails for good, and reports the real reason', async () => {
    // Without the abort, a doomed upload keeps pushing megabytes from its
    // sibling workers while the command is already going to fail. The siblings
    // then reject with ABORTED, which must not replace the actual failure.
    filePath = writeFixture(80);
    let started = 0;

    const err = await runUpload({
      filePath,
      fileSize: 80,
      partSize: PART_SIZE,
      parts: specs(10),
      concurrency: 3,
      signal: new AbortController().signal,
      refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
      backoffMs: [0, 0, 0],
      putPartImpl: ({ url, signal }: PutPartArgs) => {
        started += 1;
        if (url.endsWith('/1')) throw new UploadError('HTTP_ERROR', 'the real reason', 500);
        // Settles only when the failure aborts the run, standing in for a part
        // still streaming when the bad one gives up.
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            reject(new UploadError('ABORTED', 'Aborted'));
          });
        });
      },
    }).catch((e: unknown) => e);

    expect((err as UploadError).message).toBe('the real reason');
    expect(started).toBeLessThan(10);
  });

  it('does not start when the caller has already aborted', async () => {
    filePath = writeFixture(4);
    const controller = new AbortController();
    controller.abort();
    const put = vi.fn();

    await expect(
      runUpload({
        filePath,
        fileSize: 4,
        partSize: PART_SIZE,
        parts: specs(1),
        signal: controller.signal,
        refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
        putPartImpl: put,
      }),
    ).rejects.toBeInstanceOf(UploadError);
    expect(put).not.toHaveBeenCalled();
  });
});

describe('putPart', () => {
  function response(status: number, headers: Record<string, string> = {}) {
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    };
  }

  it('never sends the GPCN API key to the storage host', async () => {
    // These URLs point at object storage, not the API. The signature is in the
    // query string; forwarding the key would disclose it to a third party.
    const fetchMock = vi.fn().mockResolvedValue(response(200, { etag: '"e"' }));
    vi.stubGlobal('fetch', fetchMock);

    await putPart({
      url: 'https://store.test/part/1?X-Amz-Signature=abc',
      body: new Uint8Array([1, 2, 3]),
      signal: new AbortController().signal,
    });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const headers = (init.headers ?? {}) as Record<string, string>;
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('x-api-key');
    expect(Object.keys(headers).map((h) => h.toLowerCase())).not.toContain('authorization');
  });

  it('returns the ETag exactly as the header carried it, quotes and all', async () => {
    // The store expects the quoted form back on complete-multipart. Trimming
    // the quotes looks tidier here and breaks assembly there — and a stubbed
    // uploader cannot catch it, so the assertion belongs on this function.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200, { etag: '"d41d8cd98f00b204e9800998ecf8427e"' })));

    const etag = await putPart({
      url: 'https://store.test/part/1',
      body: new Uint8Array([1]),
      signal: new AbortController().signal,
    });
    expect(etag).toBe('"d41d8cd98f00b204e9800998ecf8427e"');
  });

  it('reports a missing ETag rather than completing with an empty one', async () => {
    // complete-multipart with a blank etag fails inside the store as an opaque
    // error; catching it here names the actual problem.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(200)));

    await expect(
      putPart({ url: 'https://store.test/part/1', body: new Uint8Array([1]), signal: new AbortController().signal }),
    ).rejects.toThrow(/ETag/);
  });

  it('carries the status through so an expired URL can be recognized', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response(403)));

    const err = await putPart({
      url: 'https://store.test/part/1',
      body: new Uint8Array([1]),
      signal: new AbortController().signal,
    }).catch((e: unknown) => e);

    expect((err as UploadError).status).toBe(403);
  });
});

describe('short reads', () => {
  it('refuses to upload a part shorter than its declared range', async () => {
    // The file is 20 bytes but the declared size is 30, standing in for a file
    // truncated after it was stat'd — or any short positional read. Shipping
    // whatever was read would let a short middle part assemble into a corrupt
    // image that still passes the server's magic-byte check.
    filePath = writeFixture(20);
    const sent: number[] = [];

    await expect(
      runUpload({
        filePath,
        fileSize: 30,
        partSize: PART_SIZE,
        parts: specs(4),
        concurrency: 1,
        signal: new AbortController().signal,
        refreshPartUrl: () => Promise.reject(new Error('should not refresh')),
        backoffMs: [],
        putPartImpl: ({ body }: PutPartArgs) => {
          sent.push(body.length);
          return Promise.resolve('"e"');
        },
      }),
    ).rejects.toThrow(/short|declared/i);

    // Nothing shorter than its declared range may have been transferred.
    expect(sent.every((n) => n === PART_SIZE)).toBe(true);
  });
});

describe('stall protection', () => {
  it('times out a part transfer that never completes', async () => {
    // Without a watchdog on fetch, a stalled socket hangs the command forever.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(
        (_url: string, init: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new Error('This operation was aborted'));
            });
          }),
      ),
    );

    const err = await putPart({
      url: 'https://store.test/part/1',
      body: new Uint8Array([1]),
      signal: new AbortController().signal,
      timeoutMs: 25,
    }).catch((e: unknown) => e);

    expect((err as UploadError).code).toBe('NETWORK_ERROR');
    expect((err as UploadError).message).toMatch(/timed out/i);
  });
});
