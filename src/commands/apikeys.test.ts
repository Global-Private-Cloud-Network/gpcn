// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

/**
 * Guards for the API key commands.
 *
 * Create and rotate return a live secret exactly once, so the destination rules
 * and the self-lockout guards are the parts that must not regress.
 */

const ACTIVE_KEY = 'gpcn_exampleactivekey000';
/** The user `auth/check` reports the request as, which owns the active key. */
const ME = '11111111-1111-4111-8111-111111111111';
const COLLEAGUE = '22222222-2222-4222-8222-222222222222';
const KEYS = [
  { id: 'key-active', name: 'Example Admin Key', start: 'gpcn_exam', enabled: true, userId: ME },
  { id: 'key-other', name: 'CI Runner', start: 'gpcn_ZZZZ', enabled: true, userId: COLLEAGUE },
];
/**
 * Who `auth/check` says the caller is; a case that revokes its own CI Runner
 * key sets it, and one that clears it gets a check that names no user id.
 */
let callerId: string | undefined = ME;
/** A key only the second page of the listing carries, for the cases that walk it. */
const SECOND_PAGE_KEY = { id: 'key-paged', name: 'Nightly Backup', start: 'gpcn_PAGE', enabled: true };
/** When set, the listing is two pages: KEYS, then SECOND_PAGE_KEY. */
let twoPages = false;

/** One page of `auth/api-keys`, with the `meta` the endpoint sends beside it. */
function keysPage(params?: Record<string, unknown>): unknown {
  const pageSize = Number(params?.limit ?? 25);
  if (!twoPages) {
    return { success: true, data: KEYS, meta: { total: 2, page: 1, pageSize, totalPages: 1, hasNextPage: false } };
  }
  return Number(params?.page ?? 1) === 1
    ? { success: true, data: KEYS, meta: { total: 3, page: 1, pageSize, totalPages: 2, hasNextPage: true } }
    : {
        success: true,
        data: [SECOND_PAGE_KEY],
        meta: { total: 3, page: 2, pageSize, totalPages: 2, hasNextPage: false },
      };
}

const post = vi.fn();
const del = vi.fn();
const patch = vi.fn();
const setProfileValue = vi.fn();
/** Every read the commands made, with its query, so a test can assert what was asked for. */
const getCalls: [string, Record<string, unknown> | undefined][] = [];

vi.mock('../api/client.js', () => ({
  get: (path: string, params?: Record<string, unknown>) => {
    getCalls.push([path, params]);
    if (path === 'auth/api-keys') return Promise.resolve(keysPage(params));
    if (path === 'auth/check') {
      return Promise.resolve({ success: true, data: { authenticated: true, user: { id: callerId } } });
    }
    if (path === 'auth/api-keys/options/roles') {
      return Promise.resolve({
        success: true,
        data: [
          { id: null, name: 'inherit', displayName: 'Inherit My Roles' },
          { id: 'role-1', name: 'tenant-user' },
        ],
      });
    }
    return Promise.resolve({ success: true, data: [] });
  },
  post: (...args: unknown[]) => post(...args),
  patch: (...args: unknown[]) => patch(...args),
  del: (...args: unknown[]) => del(...args),
  ApiError: class ApiError extends Error {},
}));

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const DEFAULT_URL = 'https://api.example.com/v1';
/** The API the active profile talks to, which is the one that issues a new key. */
let activeUrl = 'https://api.test/v1';

vi.mock('../lib/config.js', () => ({
  getActiveProfile: () => ({ apiKey: ACTIVE_KEY, baseUrl: activeUrl }),
  getDefaultBaseUrl: () => DEFAULT_URL,
  setProfileValue: (...args: unknown[]) => setProfileValue(...args),
  loadConfig: () => ({
    activeProfile: 'default',
    profiles: {
      default: {},
      ci: {},
      same: { baseUrl: 'https://api.test/v1' },
      elsewhere: { baseUrl: 'https://api.elsewhere.test/v1' },
      // Already holds a key, so writing to it destroys the only copy.
      occupied: { apiKey: 'gpcn_OLDSECRET000' },
      // Holds the CI Runner key itself, which is the profile someone
      // rotating that key in place writes back to.
      runner: { apiKey: 'gpcn_ZZZZoldsecret' },
    },
  }),
}));

const { registerApiKeys } = await import('./apikeys.js');

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  const auth = program.command('auth');
  registerApiKeys(auth);
  await program.parseAsync(['node', 'gpcn', 'auth', ...argv]);
}

beforeEach(() => {
  activeUrl = 'https://api.test/v1';
  getCalls.length = 0;
  twoPages = false;
  callerId = ME;
  post.mockReset();
  del.mockReset();
  patch.mockReset();
  setProfileValue.mockReset();
  post.mockResolvedValue({ success: true, data: { key: 'gpcn_NEWSECRET', id: 'key-new', start: 'gpcn_NEWS' } });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('auth key create destination', () => {
  it('refuses to mint a key with nowhere to put it', async () => {
    // The secret is returned once. Printing it by default would drop a live
    // credential into scrollback and CI logs.
    await expect(run(['key', 'create', '--name', 'ci'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('writes the secret into a profile rather than printing it', async () => {
    await run(['key', 'create', '--name', 'ci', '--save-to', 'ci']);
    expect(setProfileValue).toHaveBeenCalledWith('apiKey', 'gpcn_NEWSECRET', 'ci');
    expect(vi.mocked(console.log)).not.toHaveBeenCalledWith(expect.stringContaining('gpcn_NEWSECRET'));
  });

  it('prints the secret only when --show is explicit', async () => {
    await run(['key', 'create', '--name', 'ci', '--show']);
    expect(vi.mocked(console.log)).toHaveBeenCalledWith('gpcn_NEWSECRET');
  });
});

describe('auth key create --save-to base URL', () => {
  // A key only authenticates against the API that issued it. Saved into a new
  // profile that inherited the default URL, a key issued by a non-default
  // environment would land in a profile that points somewhere else and fail
  // to authenticate.
  const baseUrlWrites = () => setProfileValue.mock.calls.filter(([key]) => key === 'baseUrl');

  it('points a new profile at the API that issued the key', async () => {
    await run(['key', 'create', '--name', 'ci', '--save-to', 'ci']);
    expect(baseUrlWrites()).toEqual([['baseUrl', 'https://api.test/v1', 'ci']]);
  });

  it('repoints a profile that named a different API, since the key cannot work there', async () => {
    await run(['key', 'create', '--name', 'ci', '--save-to', 'elsewhere']);
    expect(baseUrlWrites()).toEqual([['baseUrl', 'https://api.test/v1', 'elsewhere']]);
  });

  it('leaves a profile alone that already points at the issuing API', async () => {
    await run(['key', 'create', '--name', 'ci', '--save-to', 'same']);
    expect(baseUrlWrites()).toEqual([]);
  });

  it('warns before replacing a key a profile already holds', async () => {
    // A key is returned once and kept in one place, so writing over a profile
    // that holds one destroys the only copy. The write succeeds either way,
    // so nothing but the warning says so, and the old key stays valid on
    // the platform until it is revoked there.
    await run(['key', 'create', '--name', 'ci', '--save-to', 'occupied']);
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).toMatch(/already held a key/);
    expect(warned).toMatch(/still valid until revoked/);
    // Never the key itself, in either direction.
    expect(warned).not.toContain('gpcn_OLDSECRET000');
    expect(warned).not.toContain('gpcn_NEWSECRET');
  });

  it('does not call a rotated secret still valid, one line after saying it is not', async () => {
    // `auth key rotate <key> --save-to <the profile holding that key>` is what the
    // command recommends when the key in use is the one being rotated. A
    // replacement test that cannot tell a create from a rotation in place
    // prints "still valid until revoked" about a secret the line above has
    // just reported as dead.
    await run(['key', 'rotate', 'CI Runner', '--save-to', 'runner', '--yes']);
    expect(setProfileValue).toHaveBeenCalledWith('apiKey', 'gpcn_NEWSECRET', 'runner');
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).not.toMatch(/already held a key/);
  });

  it('still warns when a rotation writes over a different key', async () => {
    // The other half: suppressing it whenever a rotation is in flight would
    // hide the case the warning exists for.
    await run(['key', 'rotate', 'CI Runner', '--save-to', 'occupied', '--yes']);
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).toMatch(/already held a key/);
  });

  it('says nothing about replacement when the profile held no key', async () => {
    // The other half: warning every time would train the reader to ignore it.
    await run(['key', 'create', '--name', 'ci', '--save-to', 'ci']);
    const warned = vi
      .mocked(console.warn)
      .mock.calls.map((c) => String(c[0]))
      .join('\n');
    expect(warned).not.toMatch(/already held a key/);
  });

  it('writes nothing when the key came from the default API and the profile follows the default', async () => {
    // Pinning the default URL into the profile would stop it following a
    // future change to the default.
    activeUrl = DEFAULT_URL;
    await run(['key', 'create', '--name', 'ci', '--save-to', 'ci']);
    expect(baseUrlWrites()).toEqual([]);
  });

  it('applies to auth key rotate --save-to as well', async () => {
    post.mockResolvedValue({ success: true, data: { key: 'gpcn_ROTATED', id: 'key-other', start: 'gpcn_ROTA' } });
    await run(['key', 'rotate', 'CI Runner', '--save-to', 'ci', '--yes']);
    expect(setProfileValue).toHaveBeenCalledWith('apiKey', 'gpcn_ROTATED', 'ci');
    expect(baseUrlWrites()).toEqual([['baseUrl', 'https://api.test/v1', 'ci']]);
  });
});

describe('auth key create body', () => {
  it('resolves a role name to a roleId and sends expiresInDays', async () => {
    await run(['key', 'create', '--name', 'ci', '--role', 'tenant-user', '--expires-in', '30', '--save-to', 'ci']);
    const [path, body] = post.mock.calls[0] as [string, Record<string, unknown>];
    expect(path).toBe('auth/api-keys/me');
    expect(body).toEqual({ name: 'ci', roleId: 'role-1', expiresInDays: 30 });
  });

  it('creates an inheriting key with --role inherit, sending only the name', async () => {
    // The inherit row's id is null, and the API reads a body without a roleId
    // as a request for a key that carries the caller's own roles.
    await run(['key', 'create', '--name', 'ci', '--role', 'inherit', '--save-to', 'ci']);
    expect(post.mock.calls).toEqual([['auth/api-keys/me', { name: 'ci' }]]);
  });

  it('rejects a non-numeric expiry before calling the API', async () => {
    await expect(run(['key', 'create', '--name', 'ci', '--expires-in', 'soon', '--save-to', 'ci'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });

  it('rejects an unknown role rather than sending a bad body', async () => {
    await expect(run(['key', 'create', '--name', 'ci', '--role', 'wizard', '--save-to', 'ci'])).rejects.toThrow();
    expect(post).not.toHaveBeenCalled();
  });
});

describe('self-lockout guards', () => {
  it('refuses to revoke the key the CLI is authenticating with', async () => {
    await expect(run(['key', 'revoke', 'Example Admin Key', '--yes'])).rejects.toThrow();
    expect(del).not.toHaveBeenCalled();
  });

  it('allows revoking it with --force', async () => {
    del.mockResolvedValue({ success: true });
    await run(['key', 'revoke', 'Example Admin Key', '--yes', '--force']);
    expect(del).toHaveBeenCalledWith('auth/api-keys/me/key-active');
  });

  it('revokes a different key without needing --force', async () => {
    del.mockResolvedValue({ success: true });
    await run(['key', 'revoke', 'CI Runner', '--yes']);
    expect(del).toHaveBeenCalledWith('auth/api-keys/key-other');
  });
});

describe('auth key revoke route', () => {
  // The admin route revokes any key in the tenant and needs the right to
  // manage keys; a caller without it is refused there even for a key of
  // their own, which the self route lets every role revoke.
  it('revokes your own key through the self route', async () => {
    callerId = COLLEAGUE;
    del.mockResolvedValue({ success: true });
    await run(['key', 'revoke', 'CI Runner', '--yes']);
    expect(del.mock.calls).toEqual([['auth/api-keys/me/key-other']]);
  });

  it("revokes someone else's key through the admin route", async () => {
    del.mockResolvedValue({ success: true });
    await run(['key', 'revoke', 'CI Runner', '--yes']);
    expect(del.mock.calls).toEqual([['auth/api-keys/key-other']]);
  });

  it('revokes a key with no owner through the admin route when the check names no user', async () => {
    twoPages = true;
    callerId = undefined;
    del.mockResolvedValue({ success: true });
    await run(['key', 'revoke', 'Nightly Backup', '--yes']);
    expect(del.mock.calls).toEqual([['auth/api-keys/key-paged']]);
  });
});

describe('auth key status', () => {
  it('requires exactly one of --enable or --disable', async () => {
    await expect(run(['key', 'status', 'CI Runner'])).rejects.toThrow();
    await expect(run(['key', 'status', 'CI Runner', '--enable', '--disable'])).rejects.toThrow();
    expect(patch).not.toHaveBeenCalled();
  });

  it('sends a boolean enabled flag', async () => {
    patch.mockResolvedValue({ success: true });
    await run(['key', 'status', 'CI Runner', '--disable']);
    expect(patch).toHaveBeenCalledWith('auth/api-keys/key-other/status', { enabled: false });
  });
});

describe('auth key list', () => {
  const printed = (): string =>
    vi
      .mocked(console.log)
      .mock.calls.map((call) => call.map(String).join(' '))
      .join('\n');

  it('sends the page and limit it was given, 1 and 25 by default, and says how many there are', async () => {
    await run(['key', 'list']);
    expect(getCalls).toEqual([['auth/api-keys', { page: 1, limit: 25 }]]);
    expect(printed()).toContain('Showing 2 of 2 API keys');

    getCalls.length = 0;
    await run(['key', 'list', '--page', '2', '--limit', '10']);
    expect(getCalls).toEqual([['auth/api-keys', { page: 2, limit: 10 }]]);
  });

  it('walks every page with --all', async () => {
    twoPages = true;
    await run(['key', 'list', '--all', '--output', 'json']);
    expect(getCalls.map(([, params]) => params?.page)).toEqual([1, 2]);
    const ids = (JSON.parse(printed()) as { id: string }[]).map((k) => k.id);
    expect(ids).toEqual(['key-active', 'key-other', 'key-paged']);
  });
});

describe('key resolution', () => {
  it('finds a key on the second page of the listing', async () => {
    twoPages = true;
    await run(['key', 'rotate', 'Nightly Backup', '--show', '--yes']);
    expect(post).toHaveBeenCalledWith('auth/api-keys/key-paged/rotate');
  });

  it('matches on the key prefix as well as the name', async () => {
    del.mockResolvedValue({ success: true });
    await run(['key', 'revoke', 'gpcn_ZZZZ', '--yes']);
    expect(del).toHaveBeenCalledWith('auth/api-keys/key-other');
  });

  it('fails clearly on an unknown key instead of guessing', async () => {
    await expect(run(['key', 'revoke', 'no-such-key', '--yes'])).rejects.toThrow();
    expect(del).not.toHaveBeenCalled();
  });
});

describe('auth key create --out is checked before the key exists', () => {
  it('refuses a taken path without minting anything', async () => {
    // The API returns a key once. A write refused after the request would
    // leave a live key that was returned and went nowhere. So the path is
    // checked first, and a taken one stops the command before any request.
    const dir = mkdtempSync(path.join(tmpdir(), 'gpcn-apikey-'));
    const taken = path.join(dir, 'key.txt');
    writeFileSync(taken, 'ORIGINAL\n');
    try {
      await expect(run(['key', 'create', '--name', 'ci', '--out', taken])).rejects.toThrow();
      expect(post).not.toHaveBeenCalled();
      expect(readFileSync(taken, 'utf8')).toBe('ORIGINAL\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
