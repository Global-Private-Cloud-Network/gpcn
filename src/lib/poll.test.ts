// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./config.js', () => ({
  getActiveProfile: () => ({ apiKey: 'gpcn_test', baseUrl: 'https://api.test/v1' }),
}));

const { ApiError, get } = await import('../api/client.js');
const { pollUntil } = await import('./poll.js');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('pollUntil', () => {
  it('reads first, retries a transient error, and gives up at the deadline', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const onTransient = vi.fn();
    const read = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('pending')
      .mockRejectedValueOnce(new ApiError(503, 'Service unavailable'))
      .mockResolvedValue('pending');

    const result = pollUntil(read, (v) => v === 'done', { intervalMs: 1000, deadline: start + 2500, onTransient });
    // The first read goes out before any wait.
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    // The 503 is reported and the loop carries on to the next interval.
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onTransient).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(3);
    // The sleep that began before the deadline is still followed by its read;
    // only a read that finds the deadline passed ends the wait, with undefined.
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toBeUndefined();
    expect(read).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(4);

    // A settled value is returned as soon as it is read, and a failure that
    // asking again will not fix ends the wait at once.
    await expect(
      pollUntil(
        () => Promise.resolve('done'),
        (v) => v === 'done',
        { intervalMs: 1000, deadline: 0 },
      ),
    ).resolves.toBe('done');
    const refused = new ApiError(403, 'Forbidden');
    await expect(
      pollUntil(
        () => Promise.reject(refused),
        () => true,
        { intervalMs: 1000, deadline: Date.now() + 10_000 },
      ),
    ).rejects.toBe(refused);
  });

  it('ends at once on a read the API rate limits for longer than the client waits', async () => {
    // A wait that polled into this would ask every interval until its
    // deadline and then report nothing about the rate limit.
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      headers: { get: (k: string) => (k.toLowerCase() === 'retry-after' ? '3500' : null) },
      text: () => Promise.resolve(JSON.stringify({ message: 'API key rate limit exceeded' })),
    });
    vi.stubGlobal('fetch', fetchMock);
    const onTransient = vi.fn();

    const outcome = pollUntil(
      () => get('resource/vpcs/v1'),
      () => true,
      { intervalMs: 5000, deadline: Date.now() + 900_000, onTransient },
    ).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(901_000);
    const err = await outcome;

    expect(err).toBeInstanceOf(ApiError);
    expect((err as InstanceType<typeof ApiError>).message).toBe('API key rate limit exceeded');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onTransient).not.toHaveBeenCalled();
  });
});
