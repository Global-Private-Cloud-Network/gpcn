// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { open } from 'fs/promises';

/**
 * Multipart upload of a local file against pre-signed part URLs.
 *
 * The API hands back one pre-signed PUT per part; the bytes never pass through
 * the GPCN API. Two consequences that are easy to get wrong:
 *
 *  - **Never send the GPCN API key to a part URL.** These point at object
 *    storage, not at the API. The signature is already in the query string, and
 *    forwarding the key would disclose it to a host that has no business seeing
 *    it. Part uploads deliberately use `fetch` directly rather than the API
 *    client for exactly this reason.
 *  - **The ETag goes back verbatim, quotes included.** The store returns it quoted and
 *    expects the same string on CompleteMultipartUpload. Stripping the quotes
 *    is a plausible-looking edit that breaks assembly.
 */

export interface PartSpec {
  partNumber: number;
  url: string;
}

export interface UploadedPart {
  partNumber: number;
  etag: string;
}

type UploadErrorCode = 'HTTP_ERROR' | 'NETWORK_ERROR' | 'MISSING_ETAG' | 'ABORTED' | 'SHORT_READ';

export class UploadError extends Error {
  constructor(
    public readonly code: UploadErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'UploadError';
  }
}

/** Backoff before each retry of a failed part. */
const BACKOFF_MS = [250, 1000, 4000];

export const DEFAULT_CONCURRENCY = 4;

/**
 * Watchdog on a single part transfer. Generous — a 16 MiB part on a slow link
 * is minutes, not seconds — but bounded, so a stalled socket fails the part
 * (and retries) instead of hanging the command forever.
 */
const PART_TIMEOUT_MS = 15 * 60 * 1000;

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new UploadError('ABORTED', 'Aborted before backoff'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new UploadError('ABORTED', 'Aborted during backoff'));
      },
      { once: true },
    );
  });
}

/** Byte range of a part, given the server-declared uniform part size. */
export function partRange(partNumber: number, partSize: number, fileSize: number): { start: number; length: number } {
  const start = (partNumber - 1) * partSize;
  const length = Math.max(0, Math.min(start + partSize, fileSize) - start);
  return { start, length };
}

export interface PutPartArgs {
  url: string;
  /**
   * Typed as ArrayBuffer-backed rather than plain Uint8Array: fetch's BodyInit
   * does not accept a SharedArrayBuffer-backed view, which is what
   * `Buffer.allocUnsafe` widens to.
   */
  body: Uint8Array<ArrayBuffer>;
  signal: AbortSignal;
  /** Overridable in tests; defaults to PART_TIMEOUT_MS. */
  timeoutMs?: number;
}

/** PUTs one part and returns the ETag exactly as the store reported it. */
export async function putPart({ url, body, signal, timeoutMs = PART_TIMEOUT_MS }: PutPartArgs): Promise<string> {
  // Own controller chained to the caller's, plus a watchdog. An owned timer is
  // cleared on settle, so it does not hold the event loop open afterwards.
  const controller = new AbortController();
  const onParentAbort = () => {
    controller.abort();
  };
  if (signal.aborted) controller.abort();
  else signal.addEventListener('abort', onParentAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  let response: Response;
  try {
    // No Authorization and no X-API-Key: the signature is in the URL, and this
    // host is not the GPCN API.
    response = await fetch(url, { method: 'PUT', body, signal: controller.signal });
  } catch (err) {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- assigned in the timer callback, which control-flow narrowing cannot see
    if (timedOut) {
      // Reported as a network failure, which is what a stall is — and what the
      // caller's retry-with-backoff already knows how to handle.
      throw new UploadError('NETWORK_ERROR', `Part transfer timed out after ${timeoutMs / 1000}s`);
    }
    if (signal.aborted) throw new UploadError('ABORTED', 'Aborted');
    throw new UploadError('NETWORK_ERROR', err instanceof Error ? err.message : String(err));
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
  }

  if (!response.ok) {
    throw new UploadError('HTTP_ERROR', `Part upload failed: HTTP ${response.status}`, response.status);
  }

  const etag = response.headers.get('etag');
  if (!etag) {
    throw new UploadError('MISSING_ETAG', 'Part upload succeeded but returned no ETag header');
  }
  return etag;
}

interface RunUploadArgs {
  filePath: string;
  fileSize: number;
  partSize: number;
  parts: PartSpec[];
  concurrency?: number;
  signal: AbortSignal;
  /** Re-issues a pre-signed URL for one part. Called when a URL has expired. */
  refreshPartUrl: (partNumber: number) => Promise<string>;
  /** Called with the number of bytes just transferred, not a running total. */
  onBytes?: (delta: number) => void;
  /** Delay before each retry. Overridable so tests do not sit through it. */
  backoffMs?: number[];
  /** Injected in tests. */
  putPartImpl?: (args: PutPartArgs) => Promise<string>;
}

/**
 * Uploads every part, retrying transient failures and refreshing an expired
 * URL once. Resolves with the parts in ascending order, ready for
 * complete-multipart.
 */
export async function runUpload(args: RunUploadArgs): Promise<UploadedPart[]> {
  const put = args.putPartImpl ?? putPart;
  const backoff = args.backoffMs ?? BACKOFF_MS;
  const concurrency = Math.max(1, Math.min(args.concurrency ?? DEFAULT_CONCURRENCY, args.parts.length));

  // Chained to the caller's signal so one fatal part failure stops the sibling
  // workers immediately instead of pushing megabytes at a doomed upload.
  const controller = new AbortController();
  const onExternalAbort = () => {
    controller.abort();
  };
  if (args.signal.aborted) controller.abort();
  else args.signal.addEventListener('abort', onExternalAbort, { once: true });

  const queue = [...args.parts].sort((a, b) => a.partNumber - b.partNumber);
  const results: UploadedPart[] = [];
  let firstError: unknown = null;

  const handle = await open(args.filePath, 'r');

  const uploadOne = async (spec: PartSpec): Promise<UploadedPart> => {
    const { start, length } = partRange(spec.partNumber, args.partSize, args.fileSize);
    const buffer = new Uint8Array(length);
    // Positional reads, so the shared handle is safe across concurrent workers.
    // Loop until the range is full: a single read may legally return fewer
    // bytes, and shipping a short part assembles a corrupt image that still
    // passes the server's magic-byte check.
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
      if (bytesRead === 0) break; // end of file: it is shorter than declared
      offset += bytesRead;
    }
    if (offset !== length) {
      throw new UploadError(
        'SHORT_READ',
        `Part ${spec.partNumber} read ${offset} of its declared ${length} bytes — the file changed after it was measured.`,
      );
    }
    const body = buffer;

    let url = spec.url;
    let refreshed = false;
    let attempt = 0;

    for (;;) {
      try {
        const etag = await put({ url, body, signal: controller.signal });
        args.onBytes?.(body.length);
        return { partNumber: spec.partNumber, etag };
      } catch (err) {
        const e = err as UploadError;
        if (e.code === 'ABORTED') throw e;

        // An expired pre-signed URL reads as a 403. Re-sign once before
        // treating the part as genuinely failing.
        if (e.status === 403 && !refreshed) {
          refreshed = true;
          url = await args.refreshPartUrl(spec.partNumber);
          if (controller.signal.aborted) throw new UploadError('ABORTED', 'Aborted during URL refresh');
          continue;
        }

        if (attempt >= backoff.length) throw e;
        await sleepUnlessAborted(backoff[attempt], controller.signal);
        attempt += 1;
      }
    }
  };

  const worker = async (): Promise<void> => {
    while (queue.length > 0 && firstError === null && !controller.signal.aborted) {
      const spec = queue.shift();
      if (!spec) return;
      try {
        results.push(await uploadOne(spec));
      } catch (err) {
        // Keep the first real failure; the ABORTED rejections it triggers in
        // sibling workers must not overwrite it.
        firstError ??= err;
        controller.abort();
        return;
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    args.signal.removeEventListener('abort', onExternalAbort);
    await handle.close();
  }

  if (firstError !== null) throw firstError;
  if (args.signal.aborted) throw new UploadError('ABORTED', 'Upload aborted');

  results.sort((a, b) => a.partNumber - b.partNumber);
  return results;
}
