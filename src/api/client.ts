// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { getActiveProfile } from '../lib/config.js';
import { printError, printWarn } from '../lib/output.js';
import { fail, CliError } from '../lib/exit.js';
import { USER_AGENT } from '../lib/version.js';
import { sleep } from '../lib/sleep.js';

export interface ApiResponse<T = unknown> {
  success: boolean;
  message?: string;
  data?: T;
  meta?: {
    total?: number;
    page?: number;
    pageSize?: number;
    totalPages?: number;
    /**
     * Endpoints add their own keys here — resource groups report unassigned
     * counts, audit events report the caller's visibility scope — so the block
     * is open rather than exhaustive.
     */
    [key: string]: unknown;
  };
}

type ParamValue = string | number | boolean | string[] | undefined;

export interface ListParams {
  page?: number;
  limit?: number;
  sort?: string;
  search?: string;
  entityId?: string;
  /**
   * Resource filters. The API parses these as a nested object, so they go on
   * the wire as `filter[datacenterId]=...`. Sending them flat is not an error —
   * unrecognized query keys are stripped — so a flat filter silently returns
   * unfiltered results.
   */
  filter?: Record<string, ParamValue>;
  [key: string]: ParamValue | Record<string, ParamValue> | undefined;
}

export class ApiError extends Error {
  /**
   * @param retryAfterSeconds Set only on a 429 whose `Retry-After` asked for
   *   more than a minute: the delay, rounded up to whole seconds. A wait stops
   *   on such an error rather than polling into it.
   */
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
    public retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 3;
const RATE_LIMIT_MAX_WAIT_MS = 60_000;

/**
 * Whether the API key may be sent to this base URL.
 *
 * The key goes out as a header on every request, so a plain `http://` base
 * would put it on the wire in clear. `config set baseUrl`, `GPCN_BASE_URL` and
 * `--save-to` are all checked here. Loopback is allowed over http for a local
 * API under development, and nothing else is.
 */
export function isSafeBaseUrl(baseUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  if (url.protocol !== 'http:') return false;
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
}

export function requireApiKey(): { apiKey: string; baseUrl: string; tenantId?: string } {
  const profile = getActiveProfile();
  if (!profile.apiKey) {
    printError('No API key configured. Run: gpcn auth init');
    fail();
  }
  const baseUrl = profile.baseUrl ?? 'https://api.gpcn.com/v1';
  if (!isSafeBaseUrl(baseUrl)) {
    printError(
      `Refusing to send the API key to ${baseUrl}: the base URL must be https (http is allowed for localhost only).`,
    );
    printError("Check the profile's baseUrl and GPCN_BASE_URL.");
    fail();
  }
  return {
    apiKey: profile.apiKey,
    baseUrl,
    tenantId: profile.tenantId,
  };
}

/**
 * A path as it can safely be shown, with every control character written out.
 *
 * Paired with `assertSafePath` below: that one decides, this one says so
 * without handing the terminal an escape sequence to act on.
 *
 * The refusals below quote the path they refused, and printError puts that on
 * stderr unaltered. Without the control-character check, the URL parser
 * percent-encodes such a path and the API answers with a server error; with
 * it, ESC and the rest of C0 and C1 reach that sink, so a refusal could hand
 * the terminal an escape sequence to act on.
 */
function renderPath(path: string): string {
  return path.replace(/\p{Cc}/gu, (c) => '\\x' + (c.codePointAt(0) ?? 0).toString(16).padStart(2, '0'));
}

/**
 * Refuses a path that would not stay where it was aimed.
 *
 * Paths are assembled by string interpolation, and several take an identifier
 * straight from the command line — an audit event id, an export id, a job id.
 * `new URL('audit-logs/events/../../users/me', base)` resolves to `/v1/users/me`,
 * and a `?` or `#` in a segment rewrites the query or truncates the path. That
 * is only ever the caller's own key against a different endpoint, but a script
 * that passes an id from somewhere it does not control has been handed a way to
 * forge a request. Checked once here, for every path, instead of at each site.
 */
export function assertSafePath(path: string): void {
  const reject = (why: string): never => {
    throw new CliError(`Refusing to build a request from '${renderPath(path)}': ${why}.`);
  };
  if (path.includes('?') || path.includes('#')) reject('it carries a query or fragment');
  // Three things the WHATWG URL parser does that a split on '/' cannot see: it
  // reads `\` as a path separator for http and https, it deletes ASCII tab, LF
  // and CR from the input, and it trims leading and trailing C0 controls and
  // spaces. Each turns an innocent-looking id into a `..` that resolves back
  // under the API prefix, where the startsWith() belt below cannot see it
  // either — that belt only catches a path that escapes the prefix entirely.
  // Unguarded, an event id of `..\..\users\me` issues GET /v1/users/me
  // through the built CLI and prints the caller's own user record as an
  // audit event, exit 0. Closing only the backslash spelling leaves the other
  // two.
  if (path.includes('\\')) reject('it carries a backslash, which the URL parser reads as a path separator');
  if (/\p{Cc}/u.test(path)) reject('it carries a control character, which the URL parser strips before parsing');
  // Not a blanket ban on spaces: one is legal inside a segment, and the API
  // accepts role names like "Read Only" with no charset constraint.
  if (path !== path.trim()) reject('it begins or ends with whitespace, which the URL parser strips before parsing');
  if (/%2f|%2e|%3f|%23/i.test(path)) reject('it carries an encoded path character');
  for (const segment of path.split('/')) {
    if (segment === '') reject('it has an empty path segment');
    if (segment === '.' || segment === '..') reject('it would leave the endpoint it was aimed at');
  }
}

function timeoutMs(): number {
  const raw = process.env.GPCN_TIMEOUT;
  if (!raw) return DEFAULT_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed * 1000 : DEFAULT_TIMEOUT_MS;
}

function appendParam(search: URLSearchParams, key: string, value: ParamValue): void {
  if (value === undefined) return;
  // Arrays go out comma-separated, which is how the API parses a multi-value filter.
  search.set(key, Array.isArray(value) ? value.join(',') : String(value));
}

export function buildSearchParams(params: ListParams): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    if (key === 'filter') {
      for (const [filterKey, filterValue] of Object.entries(value as Record<string, ParamValue>)) {
        appendParam(search, `filter[${filterKey}]`, filterValue);
      }
      continue;
    }
    appendParam(search, key, value as ParamValue);
  }
  return search;
}

/** Seconds from a Retry-After header, which may be a delay or an HTTP date. */
function retryAfterMs(header: string | null, attempt: number): number {
  const fallback = Math.min(2 ** attempt * 1000, 30_000);
  if (!header) return fallback;
  const seconds = Number.parseInt(header, 10);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? fallback : Math.max(0, date - Date.now());
}

/**
 * The operations that take an `entityId` query parameter, exactly as the spec
 * declares them. The profile's active tenant is sent to these and nowhere else.
 *
 * Not on every request. Most endpoints ignore a query key they do not know,
 * but some do not: the VPC and L2 listings refuse an unrecognized key with a
 * 422, which would fail every listing and every name lookup built on one. The
 * tenant for everything else comes from the API key, so there is nothing to
 * lose.
 *
 * `GET users/{id}` is here because the single-user read and the roles read
 * below have to answer about the same tenant. Left off, the detail would fall
 * back to the key's own tenant while the roles read honored the profile's, so
 * the roles table could describe a tenant the caller had not asked about.
 *
 * `tenantScope.test.ts` holds this list to the spec in both directions.
 */
export const TENANT_SCOPED_OPERATIONS: readonly string[] = [
  'GET resource-groups',
  'GET resource-groups/{id}',
  'DELETE resource-groups/{id}',
  'GET roles',
  'GET users',
  'GET users/{id}',
  'GET users/{userId}/roles',
  // The single-user view assembles roles from several reads, and they have to
  // answer about one tenant (as noted on GET users/{id} above).
  'GET users/{userId}/resource-groups',
  'DELETE users/{userId}/roles/{roleName}',
];

export function acceptsTenantId(method: string, path: string): boolean {
  return TENANT_SCOPED_OPERATIONS.some((operation) => {
    const [opMethod, template] = operation.split(' ');
    if (opMethod !== method.toUpperCase()) return false;
    const pattern = new RegExp(`^${template.replace(/\{[^}]+\}/g, '[^/]+')}$`);
    return pattern.test(path);
  });
}

export async function apiRequest<T = unknown>(
  method: string,
  path: string,
  body?: unknown,
  params?: ListParams,
): Promise<ApiResponse<T>> {
  const { apiKey, baseUrl, tenantId } = requireApiKey();

  if (path.startsWith('/')) {
    // new URL('/users', '.../v1/') resolves against the host root and silently
    // drops the /v1 prefix. Every path in this codebase is relative; a leading
    // slash is a programming error worth catching before it ships a request.
    throw new CliError(`API paths must be relative, got '${path}'.`);
  }
  assertSafePath(path);
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const url = new URL(path, base);
  // Belt and braces for the check above: whatever the segments looked like,
  // the resolved request must still sit under the API's own path.
  if (!url.pathname.startsWith(base.pathname)) {
    throw new CliError(`Refusing to build a request from '${renderPath(path)}': it resolved outside ${base.pathname}.`);
  }

  const merged: ListParams = { ...params };
  if (tenantId && merged.entityId === undefined && acceptsTenantId(method, path)) merged.entityId = tenantId;
  url.search = buildSearchParams(merged).toString();

  const headers: Record<string, string> = {
    'X-API-Key': apiKey,
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': USER_AGENT,
  };

  let res: Response | undefined;
  let text = '';
  let retryAfterSeconds: number | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    // Deliberately an owned timer rather than AbortSignal.timeout(): that keeps a
    // libuv handle alive for the full timeout, which keeps the event loop busy
    // after the request has settled. Clearing an owned timer lets the process
    // exit promptly once the command is done.
    const controller = new AbortController();
    const ms = timeoutMs();
    const timer = setTimeout(() => {
      controller.abort();
    }, ms);

    let retryDelay: number | undefined;
    try {
      const response = await fetch(url.toString(), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
        // A redirect is followed with the API key still attached: the Fetch
        // standard strips `Authorization` on a cross-origin hop and nothing
        // else, and `X-API-Key` is something else. A local server redirecting
        // to a second one receives the key intact, so following a redirect
        // hands the key to wherever it points.
        // A JSON API has no honest reason to redirect a call, so any redirect
        // is treated as the error it is.
        redirect: 'error',
      });

      // A 429 is waited out and retried when Retry-After asks for a minute or
      // less, or is absent, in which case the wait is the backoff. Over a
      // minute it is reported at once: the API key's limit is a fixed hourly
      // window, so a longer Retry-After means the key is spent for most of an
      // hour, and a command that sleeps that long looks hung. That response is
      // final, its message is the error the command reports, and the error
      // carries the delay so that a wait stops there too instead of polling
      // into the same refusal until its deadline. The delay is read on every
      // 429, the last attempt's too, so a long one is reported the same way
      // whether or not retries remain; a short one with the retries spent is
      // handed back without it.
      const delay = response.status === 429 ? retryAfterMs(response.headers.get('retry-after'), attempt) : undefined;
      if (delay !== undefined && delay <= RATE_LIMIT_MAX_WAIT_MS && attempt < MAX_RETRIES) {
        const seconds = Math.ceil(delay / 1000);
        printWarn(
          seconds === 0
            ? 'Rate limited by the API; retrying now.'
            : `Rate limited by the API; retrying in ${seconds} second${seconds === 1 ? '' : 's'}.`,
        );
        retryDelay = delay;
      } else {
        if (delay !== undefined && delay > RATE_LIMIT_MAX_WAIT_MS) retryAfterSeconds = Math.ceil(delay / 1000);
        text = await response.text();
        res = response;
      }
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ApiError(408, `Request timed out after ${ms / 1000}s: ${method} ${path}`);
      }

      // A refused redirect surfaces as a failed fetch, and it would be retried
      // below as if the network had blinked. It has not: the API answered, and
      // the answer was to send us somewhere else. Say so once and stop.
      const failureCause = (err as { cause?: { message?: string } }).cause?.message;
      if (failureCause === 'unexpected redirect') {
        throw new CliError(
          `The API at ${url.origin} answered ${method} ${path} with a redirect, which is refused: ` +
            'following it would send the API key to wherever it pointed. Check the base URL.',
        );
      }

      // No HTTP response at all — DNS, connection reset, TLS. Retry reads
      // only: replaying a POST the server did receive would create a second
      // resource, which is worse than reporting the failure.
      if ((method === 'GET' || method === 'HEAD') && attempt < MAX_RETRIES) {
        retryDelay = Math.min(2 ** attempt * 1000, 30_000);
      } else {
        // `fetch failed` on its own names nothing. The cause carries the real
        // reason, and the message should say which request it was. A host with
        // several addresses fails with a cause whose message is empty and
        // whose code is not, so an empty message reads as none.
        const cause = (err as { cause?: { message?: string; code?: string } }).cause;
        const detail = err instanceof Error ? err.message : String(err);
        const reason = [cause?.message, cause?.code].find(Boolean) ?? detail;
        throw new ApiError(0, `Network error on ${method} ${path}: ${reason}`);
      }
    } finally {
      clearTimeout(timer);
    }

    if (retryDelay === undefined) break;
    await sleep(retryDelay);
  }

  // `res` is always assigned: the loop runs to completion or throws.
  const response = res!;

  // 204s and other empty bodies are legitimate successes, not parse failures.
  if (text.length === 0) {
    if (!response.ok) {
      throw new ApiError(
        response.status,
        `HTTP ${response.status}: ${response.statusText}`,
        undefined,
        retryAfterSeconds,
      );
    }
    return { success: true };
  }

  let json: ApiResponse<T>;
  try {
    json = JSON.parse(text) as ApiResponse<T>;
  } catch {
    throw new ApiError(response.status, `HTTP ${response.status}: ${response.statusText}`, text, retryAfterSeconds);
  }

  if (!response.ok) {
    // Falls through on an empty string too: the API sends `message: ""` on
    // responses that carry no human-readable detail.
    const msg =
      json.message && json.message.length > 0 ? json.message : `HTTP ${response.status}: ${response.statusText}`;
    throw new ApiError(response.status, msg, json, retryAfterSeconds);
  }

  return json;
}

export async function get<T = unknown>(path: string, params?: ListParams): Promise<ApiResponse<T>> {
  return apiRequest<T>('GET', path, undefined, params);
}

export async function post<T = unknown>(path: string, body?: unknown, params?: ListParams): Promise<ApiResponse<T>> {
  return apiRequest<T>('POST', path, body, params);
}

export async function put<T = unknown>(path: string, body?: unknown, params?: ListParams): Promise<ApiResponse<T>> {
  return apiRequest<T>('PUT', path, body, params);
}

export async function patch<T = unknown>(path: string, body?: unknown, params?: ListParams): Promise<ApiResponse<T>> {
  return apiRequest<T>('PATCH', path, body, params);
}

export async function del<T = unknown>(path: string, params?: ListParams, body?: unknown): Promise<ApiResponse<T>> {
  return apiRequest<T>('DELETE', path, body, params);
}
