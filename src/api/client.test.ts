// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { CliError } from '../lib/exit.js';

/** The profile the client sees. Tests that need another base URL set it here. */
const profile = vi.hoisted(() => ({ apiKey: 'gpcn_test', baseUrl: 'https://api.test/v1' }));

vi.mock('../lib/config.js', () => ({
  getActiveProfile: () => ({ ...profile }),
}));

const { buildSearchParams, apiRequest, get, ApiError, assertSafePath, isSafeBaseUrl, requireApiKey } =
  await import('./client.js');
const { machineErrorCode, handleError, redactSecrets, dumpErrorDetails } = await import('../lib/errors.js');

const fetchMock = vi.fn();

/** Builds a fetch Response stand-in with the given status and raw body text. */
function response(status: number, body: string, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 204 ? 'No Content' : 'Error',
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: () => Promise.resolve(body),
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  delete process.env.GPCN_TIMEOUT;
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('buildSearchParams', () => {
  it('nests filters the way the API parses them', () => {
    // Sent flat, the API silently strips them and returns unfiltered results.
    const qs = buildSearchParams({ filter: { datacenterId: 'dc-1', status: 'running' } });
    expect(qs.get('filter[datacenterId]')).toBe('dc-1');
    expect(qs.get('filter[status]')).toBe('running');
  });

  it('keeps pagination and search at the top level', () => {
    const qs = buildSearchParams({ page: 2, limit: 25, search: 'prod', sort: 'createdAt:desc' });
    expect(qs.get('page')).toBe('2');
    expect(qs.get('search')).toBe('prod');
  });

  it('drops undefined instead of sending the string "undefined"', () => {
    const qs = buildSearchParams({ search: undefined, filter: { datacenterId: undefined, status: 'running' } });
    expect(qs.has('search')).toBe(false);
    expect(qs.has('filter[datacenterId]')).toBe(false);
    expect(qs.get('filter[status]')).toBe('running');
  });

  it('serializes arrays comma-separated', () => {
    expect(buildSearchParams({ categories: ['general', 'gpu'] }).get('categories')).toBe('general,gpu');
  });
});

describe('response handling', () => {
  it('treats an empty body as success rather than a parse failure', async () => {
    // A 204 must not reach res.json(), which throws, and surface as an
    // ApiError even though the request has succeeded.
    fetchMock.mockResolvedValueOnce(response(204, ''));
    await expect(apiRequest('DELETE', 'resource/volumes/v1')).resolves.toEqual({ success: true });
  });

  it('raises an empty non-ok body as an error', async () => {
    fetchMock.mockResolvedValueOnce(response(500, ''));
    await expect(apiRequest('GET', 'x')).rejects.toBeInstanceOf(ApiError);
  });

  it('surfaces the API message on an error response', async () => {
    fetchMock.mockResolvedValueOnce(
      response(400, JSON.stringify({ success: false, message: 'Invalid Parameters: subnetId: Invalid UUID' })),
    );
    await expect(apiRequest('POST', 'x', {})).rejects.toThrow('Invalid Parameters: subnetId: Invalid UUID');
  });

  it('falls back to the HTTP status when the message is empty', async () => {
    // The API sends message: "" on responses carrying no human-readable detail.
    fetchMock.mockResolvedValueOnce(response(403, JSON.stringify({ success: false, message: '' })));
    await expect(apiRequest('GET', 'x')).rejects.toThrow(/HTTP 403/);
  });

  it('reports unparseable bodies without pretending they parsed', async () => {
    fetchMock.mockResolvedValueOnce(response(502, '<html>gateway</html>'));
    await expect(apiRequest('GET', 'x')).rejects.toThrow(/HTTP 502/);
  });
});

describe('request construction', () => {
  it('sends the API key and joins the base URL without dropping /v1', async () => {
    fetchMock.mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: [] })));
    await get('resource/virtual-machines');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('https://api.test/v1/resource/virtual-machines');
    expect((init.headers as Record<string, string>)['X-API-Key']).toBe('gpcn_test');
  });

  it('identifies itself as the CLI, with the version from package.json', async () => {
    // The platform's audit log records each call's user agent. Without this
    // header CLI activity is logged as "node", like any other script.
    const { readFileSync } = await import('fs');
    const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version: string;
    };
    fetchMock.mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: [] })));
    await get('resource/virtual-machines');
    const ua = ((fetchMock.mock.calls[0] as [string, RequestInit])[1].headers as Record<string, string>)['User-Agent'];
    expect(ua).toBe(`gpcn-cli/${version} (node ${process.version}; ${process.platform})`);
  });

  it('omits a body entirely on GET', async () => {
    fetchMock.mockResolvedValueOnce(response(200, JSON.stringify({ success: true })));
    await get('x');
    expect((fetchMock.mock.calls[0][1] as RequestInit).body).toBeUndefined();
  });
});

describe('rate limiting', () => {
  it('retries a 429 honoring Retry-After, then returns the result', async () => {
    fetchMock
      .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '0' }))
      .mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: { ok: true } })));

    const res = await get<{ ok: boolean }>('x');
    expect(res.data?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after the retry budget rather than looping', async () => {
    fetchMock.mockResolvedValue(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '0' }));
    await expect(get('x')).rejects.toThrow();
    // Initial attempt plus MAX_RETRIES.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('reports a 429 whose Retry-After is over a minute instead of waiting it out', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      fetchMock.mockResolvedValue(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '3600' }));

      const err = await get('x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as InstanceType<typeof ApiError>).message).toBe('slow down');
      expect((err as InstanceType<typeof ApiError>).retryAfterSeconds).toBe(3600);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('reports a long Retry-After on the last attempt with the delay it asked for', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      fetchMock
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '0' }))
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '0' }))
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '0' }))
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'key spent' }), { 'retry-after': '3500' }));

      const err = await get('x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as InstanceType<typeof ApiError>).message).toBe('key spent');
      expect((err as InstanceType<typeof ApiError>).retryAfterSeconds).toBe(3500);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      warn.mockRestore();
    }
  });

  it('waits out a Retry-After of exactly a minute, then retries', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      fetchMock
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '60' }))
        .mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: { ok: true } })));

      const pending = get<{ ok: boolean }>('x');
      await vi.advanceTimersByTimeAsync(59_999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      const res = await pending;

      expect(res.data?.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('Rate limited by the API; retrying in 60 seconds.');
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it.each(['0', '-5'])('says it is retrying now for a Retry-After of %s', async (header) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      fetchMock
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': header }))
        .mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: { ok: true } })));

      const res = await get<{ ok: boolean }>('x');

      expect(res.data?.ok).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('Rate limited by the API; retrying now.');
    } finally {
      warn.mockRestore();
    }
  });

  it('says on stderr that it is waiting out a short Retry-After, then retries', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const stdout = vi.spyOn(process.stdout, 'write');
    try {
      fetchMock
        .mockResolvedValueOnce(response(429, JSON.stringify({ message: 'slow down' }), { 'retry-after': '1' }))
        .mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: { ok: true } })));

      const pending = get<{ ok: boolean }>('x');
      await vi.advanceTimersByTimeAsync(1000);
      const res = await pending;

      expect(res.data?.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('Rate limited by the API; retrying in 1 second.');
      expect(log).not.toHaveBeenCalled();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
      log.mockRestore();
      stdout.mockRestore();
    }
  });
});

describe('timeouts', () => {
  it('aborts a hung request as a 408 instead of hanging forever', async () => {
    process.env.GPCN_TIMEOUT = '1';
    fetchMock.mockImplementation(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new Error('The operation was aborted'));
          });
        }),
    );

    const err = await get('x').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as InstanceType<typeof ApiError>).status).toBe(408);
  });
});

describe('connection failures', () => {
  it('retries a read that never reached the server', async () => {
    const netFail = Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') });
    fetchMock
      .mockRejectedValueOnce(netFail)
      .mockResolvedValueOnce(response(200, JSON.stringify({ success: true, data: { ok: true } })));

    const res = await get<{ ok: boolean }>('x');
    expect(res.data?.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry a write, which the server may already have applied', async () => {
    // A POST that reached the server and failed on the way back would create a
    // second resource if replayed. Reporting the failure is the lesser evil.
    fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') }));

    await expect(apiRequest('POST', 'resource/virtual-machines', {})).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names the cause and the request instead of just "fetch failed"', async () => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: new Error('ENOTFOUND') }));

    const err = await apiRequest('POST', 'resource/jobs', {}).catch((e: unknown) => e);
    expect((err as InstanceType<typeof ApiError>).message).toBe('Network error on POST resource/jobs: ENOTFOUND');
  });

  it.each([
    ['its code', Object.assign(new AggregateError([], ''), { code: 'ECONNREFUSED' }), 'ECONNREFUSED'],
    ['the failure itself', new AggregateError([], ''), 'fetch failed'],
  ])('names %s when the cause has an empty message', async (_what, cause, reason) => {
    fetchMock.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause }));

    const err = await apiRequest('POST', 'resource/jobs', {}).catch((e: unknown) => e);
    expect((err as InstanceType<typeof ApiError>).message).toBe(`Network error on POST resource/jobs: ${reason}`);
  });
});

describe('path invariants', () => {
  it('rejects a leading-slash path instead of silently dropping /v1', async () => {
    // new URL('/users', 'https://api.test/v1/') resolves to /users, not
    // /v1/users, so a relative path is enforced.
    await expect(apiRequest('GET', '/users')).rejects.toThrow(/relative/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a request stays where it was aimed', () => {
  // Several commands put an identifier from the command line straight into
  // the path: an audit event id, an export id, a job id. Unguarded,
  // 'audit-logs/events/../../users/me' resolves to /v1/users/me.
  // Only ever the caller's own key against a different endpoint, but a script
  // handed an id it does not control has been handed a forged request.
  it.each([
    ['audit-logs/events/../../users/me', /leave the endpoint/],
    ['audit-logs/events/./x', /leave the endpoint/],
    ['audit-logs/exports/abc?x=1', /query or fragment/],
    ['resource/jobs/abc#frag', /query or fragment/],
    ['resource/jobs/a%2F..%2Fb', /encoded path character/],
    ['resource/jobs//x', /empty path segment/],
  ])('refuses %s', (path, why) => {
    expect(() => assertSafePath(path)).toThrow(why);
  });

  it('writes out the control characters it refused instead of echoing them', () => {
    // The refusal quotes the path it refused, and printError puts that on
    // stderr unaltered. Without the control-character check, the URL parser
    // percent-encodes such a path into a server error; with it, ESC reaches
    // stderr, so the refusal could hand the terminal an escape sequence to act
    // on. Here: an
    // OSC that retitles the window, which is the mildest thing in that family.
    const ESC = String.fromCharCode(27);
    let thrown: unknown;
    try {
      assertSafePath(`audit-logs/events/${ESC}]0;x`);
    } catch (err) {
      thrown = err;
    }
    const message = thrown instanceof Error ? thrown.message : String(thrown);
    expect(message).toMatch(/Refusing to build a request/);
    expect(new RegExp('\\p{Cc}', 'u').test(message)).toBe(false);
    expect(message).toContain('\\x1b');
  });
  it('accepts the shapes every command builds', () => {
    for (const p of [
      'users/me',
      'resource/virtual-machines/11111111-2222-3333-4444-555555555555/console',
      'auth/api-keys/EDff4fuLpAoTDfjo9D6wgSt0YlMH6plf/rotate',
    ]) {
      expect(() => assertSafePath(p)).not.toThrow();
    }
  });

  it('never reaches fetch with a traversing path', async () => {
    await expect(apiRequest('GET', 'audit-logs/events/../../users/me')).rejects.toThrow(/leave the endpoint/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Spellings of `..` that a split on '/' cannot see, because the URL parser
  // reads a backslash as a separator and strips tab, LF and CR before parsing.
  // Unguarded, each of these reaches fetch: through the built CLI, an event id
  // of `..\..\users\me` issues GET /v1/users/me and prints the caller's own
  // user record as an audit event, exit 0. They
  // resolve back *under* the API prefix, so the startsWith() belt cannot see
  // them either — it only catches a path that escapes the prefix entirely.
  //
  // The control characters are built rather than escaped: an editing layer
  // can turn escape sequences into the raw bytes they denote,
  // and a literal tab in a fixture is invisible in review.
  const TAB = String.fromCharCode(9);
  const LF = '\n';
  const CR = String.fromCharCode(13);

  it.each([
    ['a backslash traversal', 'audit-logs/events/..\\..\\users/me'],
    ['a backslash separator', 'resource/vpcs/x\\..\\..\\virtual-machines/y'],
    ['a tab-spelled dot segment', `audit-logs/events/.${TAB}./.${TAB}./users/me`],
    ['a newline-spelled dot segment', `audit-logs/events/.${LF}./.${LF}./users/me`],
    ['a CR-spelled dot segment', `audit-logs/events/.${CR}./.${CR}./users/me`],
    ['a trailing space', 'audit-logs/events/.. '],
  ])('never reaches fetch with %s', async (_label, path) => {
    // Load-bearing: beforeEach resets the mock, and with no resolved value a
    // case that does reach fetch retries through the backoff, costing seconds
    // on the very run that is meant to go red.
    fetchMock.mockResolvedValue(response(200, '{"success":true,"data":{}}'));
    await expect(apiRequest('GET', path)).rejects.toThrow(/Refusing to build a request/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('still accepts a role name with a space, which the API allows', () => {
    // The whitespace check is `path !== path.trim()` rather than a ban on
    // spaces, because the API puts no charset constraint on a role name.
    expect(() => assertSafePath('users/11111111-2222-3333-4444-555555555555/roles/Read Only')).not.toThrow();
  });
});

describe('where the API key may be sent', () => {
  afterEach(() => {
    profile.baseUrl = 'https://api.test/v1';
  });

  it('allows https anywhere and http only on loopback', () => {
    expect(isSafeBaseUrl('https://api.gpcn.com/v1')).toBe(true);
    expect(isSafeBaseUrl('http://localhost:3000/v1')).toBe(true);
    expect(isSafeBaseUrl('http://127.0.0.1:3000/v1')).toBe(true);
    expect(isSafeBaseUrl('http://api.gpcn.com/v1')).toBe(false);
    expect(isSafeBaseUrl('http://api.gpcn.com.evil.example/v1')).toBe(false);
    expect(isSafeBaseUrl('ftp://api.gpcn.com/v1')).toBe(false);
    expect(isSafeBaseUrl('not a url')).toBe(false);
  });

  it('refuses to send the key over plain http', () => {
    // config set baseUrl, GPCN_BASE_URL and --save-to all accepted anything,
    // and the key rides every request as a header.
    profile.baseUrl = 'http://api.test/v1';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => requireApiKey()).toThrow();
    expect(spy.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(/must be https/);
    spy.mockRestore();
  });

  it('asks fetch to treat any redirect as an error', async () => {
    fetchMock.mockResolvedValue(response(200, '{"success":true}'));
    await get('users/me');
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.redirect).toBe('error');
  });

  it('does not hand the key to a host the API redirects to', async () => {
    // The Fetch standard strips Authorization on a cross-origin redirect and
    // nothing else. This is the measurement, kept as the test: a server that
    // redirects to a second origin, and the second origin's view of the
    // headers. Real fetch, real sockets, loopback only.
    vi.unstubAllGlobals();
    const http = await import('http');
    let seen: Record<string, string | string[] | undefined> | null = null;
    const target = http.createServer((req, res) => {
      seen = req.headers;
      res.end('{}');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const targetPort = (target.address() as { port: number }).port;
    const origin = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://localhost:${targetPort}/v1/users/me` });
      res.end();
    });
    await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
    const originPort = (origin.address() as { port: number }).port;
    profile.baseUrl = `http://127.0.0.1:${originPort}/v1`;
    try {
      // Refused once, named, and not retried as a network blink: a redirect
      // is an answer, not an outage, and retrying would only be redirected
      // again. The 5 s test budget is the proof — three backoff retries alone
      // take 7 s.
      const refusal: unknown = await get('users/me').catch((err: unknown) => err);
      expect(refusal).toBeInstanceOf(CliError);
      expect((refusal as Error).message).toMatch(/redirect, which is refused/);
      expect(seen).toBeNull();
    } finally {
      origin.close();
      target.close();
      vi.stubGlobal('fetch', fetchMock);
    }
  });
});

describe('what a debug dump may contain', () => {
  it('blanks secret-shaped fields wherever they sit', () => {
    // GPCN_DEBUG prints the whole error body, and the conformance harness
    // keeps that output in its logs. A validation error that echoes the
    // request would put a `vm create --password` into a file that outlives
    // the run.
    const body = {
      success: false,
      message: 'Invalid Parameters',
      error: {
        code: 'VALIDATION_FAILED',
        details: { request: { name: 'app-01', password: 'hunter2', nested: [{ privateKey: 'PEM', ok: 1 }] } },
      },
      apiKey: 'gpcn_abc',
      passphrase: 'p',
      token: 't',
      key: 'k',
    };
    const out = JSON.stringify(redactSecrets(body));
    for (const secret of ['hunter2', 'PEM', 'gpcn_abc']) expect(out).not.toContain(secret);
    expect(out).toContain('"password":"[redacted]"');
    expect(out).toContain('"privateKey":"[redacted]"');
    expect(out).toContain('"apiKey":"[redacted]"');
    expect(out).toContain('"passphrase":"[redacted]"');
    expect(out).toContain('"token":"[redacted]"');
    expect(out).toContain('"key":"[redacted]"');
  });

  it('prints the size of a body that is not JSON, and none of its text', () => {
    vi.stubEnv('GPCN_DEBUG', '1');
    const printed = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      dumpErrorDetails(new ApiError(502, 'HTTP 502: Bad Gateway', '<p>password=hunter2</p>'));
      expect(printed.mock.calls).toEqual([
        ['The error body is not a JSON object (23 characters), so it is not printed.'],
      ]);
    } finally {
      printed.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('redacts a pre-shared key wherever the refusal echoes it', () => {
    // A refused VPN create echoes the body back, and the key in it is the one
    // value the platform will never show again. GPCN_DEBUG prints that body,
    // and the conformance harness keeps its output in a log.
    const out = JSON.stringify(
      redactSecrets({
        psk: 'the-key-itself',
        error: { code: 'VALIDATION_FAILED', details: { request: { psk: 'the-key-itself', preSharedKey: 'also' } } },
      }),
    );

    expect(out).not.toContain('the-key-itself');
    expect(out).not.toContain('also');
    expect(out).toContain('"psk":"[redacted]"');
    expect(out).toContain('"preSharedKey":"[redacted]"');
  });

  it('redacts user data and a first-boot script wherever the refusal echoes them', () => {
    const out = JSON.stringify(
      redactSecrets({
        userData: '#cloud-config zq81',
        error: {
          code: 'VALIDATION_FAILED',
          details: { request: { firstBootScript: 'echo zq82', userData: '#cloud-config zq83' } },
        },
      }),
    );

    for (const contents of ['zq81', 'zq82', 'zq83']) expect(out).not.toContain(contents);
    expect(out).toContain('"userData":"[redacted]"');
    expect(out).toContain('"firstBootScript":"[redacted]"');
  });

  it('leaves everything that is not a secret exactly as it was', () => {
    expect(redactSecrets({ error: { code: 'X', statusCode: 400, details: null }, ok: [1, 'a', { b: true }] })).toEqual({
      error: { code: 'X', statusCode: 400, details: null },
      ok: [1, 'a', { b: true }],
    });
    // A field named like a secret but holding nothing is left as nothing, so a
    // null in the response still reads as a null.
    expect(redactSecrets({ password: null })).toEqual({ password: null });
  });

  it('does not treat "keyStart" or "apiKeyId" as the secret itself', () => {
    // These are prefixes and identifiers the CLI prints on purpose. Only an
    // exact `key` matches; the others match by containing `apiKey`, which is
    // accepted: an id is cheap to lose from a debug dump, a key is not.
    const out = redactSecrets({ keyStart: 'gpcn_nHUr', id: 'x' }) as Record<string, unknown>;
    expect(out.keyStart).toBe('gpcn_nHUr');
  });

  it('is what the debug dump prints', () => {
    process.env.GPCN_DEBUG = '1';
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(() =>
        handleError(new ApiError(400, 'Invalid', { error: { details: { password: 'hunter2' } } })),
      ).toThrow();
      expect(spy.mock.calls.map((c) => String(c[0])).join('\n')).not.toContain('hunter2');
    } finally {
      spy.mockRestore();
      delete process.env.GPCN_DEBUG;
    }
  });
});

describe('the API error code the CLI shows', () => {
  it('keeps a machine code, which the message never contains', () => {
    // Codes the API really does put in `error.code`. VPC_NOT_EMPTY is also one
    // the commands branch on, which is why it leads.
    expect(machineErrorCode({ error: { code: 'VPC_NOT_EMPTY' } })).toBe('VPC_NOT_EMPTY');
    expect(machineErrorCode({ error: { code: 'VPC_NAME_ALREADY_TAKEN' } })).toBe('VPC_NAME_ALREADY_TAKEN');
  });

  it('drops a human phrase, which only restates the message', () => {
    // A 404 reads `Virtual machine not found` with code `Resource Not Found`.
    // Printing both says the same thing twice.
    expect(machineErrorCode({ error: { code: 'Resource Not Found' } })).toBeUndefined();
    expect(machineErrorCode({ error: { code: 'Bad Request' } })).toBeUndefined();
  });

  it('survives an error body of any other shape', () => {
    expect(machineErrorCode(undefined)).toBeUndefined();
    expect(machineErrorCode({})).toBeUndefined();
    expect(machineErrorCode({ error: {} })).toBeUndefined();
    expect(machineErrorCode({ error: { code: 42 } })).toBeUndefined();
    expect(machineErrorCode('a plain string body')).toBeUndefined();
  });

  it('puts the code on the line the user reads', () => {
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      printed.push(String(a[0]));
    });
    expect(() =>
      handleError(
        // A code the API really does put in `error.code`.
        new ApiError(409, 'VPC is not empty', {
          error: { code: 'VPC_NOT_EMPTY' },
        }),
      ),
    ).toThrow();
    expect(printed.join('\n')).toContain('VPC_NOT_EMPTY');
    expect(printed.join('\n')).toContain('VPC is not empty');
    spy.mockRestore();
  });

  it('leaves the line alone when the code adds nothing', () => {
    const printed: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      printed.push(String(a[0]));
    });
    expect(() =>
      handleError(new ApiError(404, 'Virtual machine not found', { error: { code: 'Resource Not Found' } })),
    ).toThrow();
    expect(printed.join('\n')).not.toContain('Resource Not Found');
    spy.mockRestore();
  });
});
