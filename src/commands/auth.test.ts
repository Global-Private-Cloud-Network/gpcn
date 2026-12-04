// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import { readFileSync } from 'fs';
import { TOKEN_PLACEHOLDER } from '../lib/redact.js';

/**
 * Guards for `auth init` and `auth whoami`.
 *
 * Both handle a live credential, and this file pins that neither prints or
 * sends one it should not.
 */

const get = vi.fn();
const saveConfig = vi.fn();
const fetchMock = vi.fn();
const promptMock = vi.fn();

type TestProfile = { apiKey?: string; baseUrl?: string; tenantId?: string } | undefined;
let profiles: Record<string, TestProfile> = {};
/**
 * A copy of the config as it was last saved, or undefined before any save.
 *
 * `loadConfig` hands the command a live object, so reading `profiles` back
 * would show a change the command made in memory and never saved. The real
 * client reads the file, so the double reads only what was saved.
 */
let lastSaved: { activeProfile: string; profiles: Record<string, TestProfile> } | undefined;

vi.mock('../lib/config.js', () => ({
  loadConfig: () => ({ activeProfile: 'default', profiles }),
  saveConfig: (...args: unknown[]) => {
    lastSaved = structuredClone(args[0] as NonNullable<typeof lastSaved>);
    saveConfig(...args);
  },
  // Mirrors the real resolution, because `auth show` exists to report what is
  // actually in effect, and an environment override is where that differs
  // from the stored profile.
  getActiveProfile: () => {
    const p = (lastSaved?.profiles ?? profiles).default ?? {};
    const pick = (name: string) => {
      const v = process.env[name];
      return v !== undefined && v.trim() !== '' ? v : undefined;
    };
    return {
      apiKey: pick('GPCN_API_KEY') ?? p.apiKey,
      tenantId: pick('GPCN_TENANT_ID') ?? p.tenantId,
      baseUrl: pick('GPCN_BASE_URL') ?? p.baseUrl ?? 'https://api.gpcn.com/v1',
    };
  },
  getConfigPath: () => '/example/config.yaml',
  getDefaultBaseUrl: () => 'https://api.gpcn.com/v1',
  endpointOf: (p: NonNullable<TestProfile>) => {
    const v = process.env.GPCN_BASE_URL;
    return (v !== undefined && v.trim() !== '' ? v : undefined) ?? p.baseUrl ?? 'https://api.gpcn.com/v1';
  },
  resolveProfileName: (name?: string) => name ?? 'default',
  // No shell profile in this suite, so later commands read the stored default.
  profileForLaterCommands: () => 'default',
  shellChoosesProfile: () => false,
}));

vi.mock('../lib/prompt.js', () => ({
  prompt: (...args: unknown[]) => promptMock(...args),
  // Commands close the reader when they have their answers, so the double
  // has to offer it. Without this the call throws and takes the command with
  // it, which reads as the command failing rather than the double lacking a
  // function.
  resetPromptReader: () => undefined,
}));

vi.mock('../api/client.js', async () => {
  const actual = await vi.importActual<typeof import('../api/client.js')>('../api/client.js');
  return {
    ...actual,
    get: (...args: unknown[]) => get(...args),
  };
});

vi.mock('../lib/errors.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/errors.js')>()),
  handleError: (err: unknown) => {
    throw err;
  },
}));

const { registerAuth } = await import('./auth.js');

async function run(argv: string[]): Promise<void> {
  const program = new Command();
  program.exitOverride();
  registerAuth(program);
  await program.parseAsync(['node', 'gpcn', 'auth', ...argv]);
}

const logged: string[] = [];

beforeEach(() => {
  get.mockReset();
  saveConfig.mockReset();
  fetchMock.mockReset();
  promptMock.mockReset();
  logged.length = 0;
  profiles = { default: {} };
  lastSaved = undefined;
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logged.push(a.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.GPCN_PROFILE;
});

describe('auth init verifies the new key through the guarded client', () => {
  it('never builds its own request for the key it was just given', async () => {
    // What this guards against: a bare `fetch` carrying X-API-Key, which
    // reaches neither the https rule nor the redirect refusal, so the key the
    // user has just typed travels unguarded.
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: { firstName: 'A', lastName: 'B', entityId: 'e1' } });

    await run(['init']);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(get).toHaveBeenCalledWith('users/me');
  });

  it('points the client at the profile it just wrote, then puts the environment back', async () => {
    // The key is saved to a named profile, which may not be the active one, so
    // the client is aimed at it for the verification and only for that.
    process.env.GPCN_PROFILE = 'somewhere-else';
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockImplementation(() => {
      expect(process.env.GPCN_PROFILE).toBe('lab');
      return Promise.resolve({ success: true, data: {} });
    });

    await run(['init', '--profile', 'lab']);

    expect(get).toHaveBeenCalledTimes(1);
    expect(process.env.GPCN_PROFILE).toBe('somewhere-else');
  });

  it('verifies the key that was just typed, not one left in the environment', async () => {
    // Naming the profile is not enough. `getActiveProfile` reads
    // `GPCN_API_KEY ?? profile.apiKey`, and setting GPCN_PROFILE does not
    // displace that variable — so with one exported, verifying through it
    // checks the environment's key, reports success about a credential the
    // user never typed, and writes that key's tenant into the profile.
    //
    // Asserted through `getActiveProfile`, which is what the client resolves
    // with: a mocked `get` is handed a path and never sees the key at all.
    const { getActiveProfile } = await import('../lib/config.js');
    process.env.GPCN_API_KEY = 'gpcn_leftoverenvkey';
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    let sent: string | undefined;
    get.mockImplementation(() => {
      sent = getActiveProfile().apiKey;
      return Promise.resolve({ success: true, data: { entityId: 'tenant-of-env-key' } });
    });

    await run(['init']);

    expect(sent).toBe('gpcn_brandnewkey');
    // And the environment is left as it was found, not carrying the new key
    // into whatever runs next.
    expect(process.env.GPCN_API_KEY).toBe('gpcn_leftoverenvkey');
    delete process.env.GPCN_API_KEY;
  });

  it('reports a refused base URL instead of swallowing it as a failed verification', async () => {
    // Verification is best-effort, but "the key must not be sent" is not a
    // verification failure: it is the guard working, and saying "Could not
    // verify the key against <baseUrl>: <reason>. Check the key, …" would send
    // the user hunting the wrong bug.
    const { CliExit } = await import('../lib/exit.js');
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockRejectedValue(new CliExit(1));

    await expect(run(['init'])).rejects.toBeInstanceOf(CliExit);
  });

  it('names the endpoint it tried and the reason when the key is refused', async () => {
    // A key from another environment is refused as wrong, so the line has to
    // say which API refused it for the user to see the mismatch.
    const { ApiError } = await import('../api/client.js');
    const { CliExit } = await import('../lib/exit.js');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockRejectedValue(new ApiError(401, 'Failed to authenticate'));

    await expect(run(['init'])).rejects.toBeInstanceOf(CliExit);

    const stderr = errors.join('\n');
    expect(stderr).toContain('Could not verify the key against https://api.gpcn.com/v1: Failed to authenticate');
    expect(stderr).toContain("profile's baseUrl");
    process.exitCode = 0;
  });

  it("names the profile's own endpoint when that is where the key was refused", async () => {
    const { ApiError } = await import('../api/client.js');
    const { CliExit } = await import('../lib/exit.js');
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });
    profiles = { default: { baseUrl: 'https://api.example.test/v1' } };
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('');
    // A message ending in a period, with a machine code after it: the period
    // goes and the code stays inside the sentence.
    get.mockRejectedValue(new ApiError(401, 'Key revoked.', { error: { code: 'KEY_REVOKED' } }));

    await expect(run(['init'])).rejects.toBeInstanceOf(CliExit);
    process.exitCode = 0;

    expect(errors.join('\n')).toContain(
      'Could not verify the key against https://api.example.test/v1: Key revoked (KEY_REVOKED). Check the key',
    );
  });
});

describe('auth init exits non-zero when the key does not verify', () => {
  it('keeps the profile saved, says why, names the profile in use, then exits 1', async () => {
    // Saved but not shown to work: a script that runs `auth init` and reads
    // exit 0 carries on to fail at its first real call, far from the cause.
    const { ApiError } = await import('../api/client.js');
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;
    const said: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      said.push(a.map(String).join(' '));
    });
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockRejectedValue(new ApiError(401, 'Failed to authenticate'));

    await expect(run(['init', '--profile', 'lab'])).rejects.toBeInstanceOf(CliExit);

    expect(process.exitCode).toBe(1);
    expect(lastSaved?.profiles.lab?.apiKey).toBe('gpcn_brandnewkey');
    const refused = said.findIndex((line) => line.includes('Could not verify the key against https://api.gpcn.com/v1'));
    const switchLine = said.findIndex((line) =>
      line.includes("Commands still use profile 'default'. Switch with: gpcn config profile use lab"),
    );
    expect(refused).toBeGreaterThanOrEqual(0);
    expect(switchLine).toBeGreaterThan(refused);
    process.exitCode = 0;
  });
});

describe('auth init points a new profile at an endpoint', () => {
  const typed = 'https://api.example.test/v1';

  it('asks for the endpoint when the profile has none and saves what was typed', async () => {
    const { getActiveProfile } = await import('../lib/config.js');
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce(typed);
    let usedBaseUrl: string | undefined;
    let savedBaseUrl: string | undefined;
    get.mockImplementation(() => {
      usedBaseUrl = getActiveProfile().baseUrl;
      savedBaseUrl = lastSaved?.profiles.default?.baseUrl;
      return Promise.resolve({ success: true, data: {} });
    });

    await run(['init']);

    expect(promptMock).toHaveBeenCalledTimes(3);
    expect(promptMock.mock.calls[2]?.[0]).toBe('API endpoint (press Enter for https://api.gpcn.com/v1): ');
    expect(savedBaseUrl).toBe(typed);
    expect(usedBaseUrl).toBe(typed);
  });

  it('takes --base-url without asking', async () => {
    const { getActiveProfile } = await import('../lib/config.js');
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('');
    let usedBaseUrl: string | undefined;
    let savedBaseUrl: string | undefined;
    get.mockImplementation(() => {
      usedBaseUrl = getActiveProfile().baseUrl;
      savedBaseUrl = lastSaved?.profiles.default?.baseUrl;
      return Promise.resolve({ success: true, data: {} });
    });

    // Padded as a paste would be; what is saved is the trimmed value.
    await run(['init', '--base-url', '  ' + typed + ' ']);

    expect(promptMock).toHaveBeenCalledTimes(2);
    expect(savedBaseUrl).toBe(typed);
    expect(usedBaseUrl).toBe(typed);
  });

  it('keeps the default when the endpoint prompt is left empty', async () => {
    // What a stdin carrying only the key and the tenant produces: the third
    // read is empty, and the profile goes on resolving to production.
    const { getActiveProfile } = await import('../lib/config.js');
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    let usedBaseUrl: string | undefined;
    get.mockImplementation(() => {
      usedBaseUrl = getActiveProfile().baseUrl;
      return Promise.resolve({ success: true, data: {} });
    });

    await run(['init']);

    expect(promptMock).toHaveBeenCalledTimes(3);
    expect(lastSaved?.profiles.default).toBeDefined();
    expect(lastSaved?.profiles.default).not.toHaveProperty('baseUrl');
    expect(usedBaseUrl).toBe('https://api.gpcn.com/v1');
  });

  it('refuses an empty --base-url before saving anything', async () => {
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });

    await expect(run(['init', '--base-url', '  '])).rejects.toBeInstanceOf(CliExit);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      '--base-url names no endpoint: give the API base URL, for example https://api.gpcn.com/v1.',
    );
    expect(promptMock).not.toHaveBeenCalled();
    expect(saveConfig).not.toHaveBeenCalled();
    expect(profiles).toEqual({ default: {} });
    process.exitCode = 0;
  });

  it.each([
    ['--base-url', 'api.example.test/v1'],
    ['--base-url', 'http://api.example.test/v1'],
    ['the prompt', 'api.example.test/v1'],
    ['the prompt', 'http://api.example.test/v1'],
  ])('refuses an endpoint the key may not be sent to, from %s: %s', async (source, endpoint) => {
    const { CliExit } = await import('../lib/exit.js');
    process.exitCode = 0;
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(' '));
    });
    const asked = source === 'the prompt';
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce(endpoint);

    await expect(run(asked ? ['init'] : ['init', '--base-url', endpoint])).rejects.toBeInstanceOf(CliExit);

    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain(
      `Refusing ${endpoint}: the base URL must be https (http is allowed for localhost only).`,
    );
    expect(promptMock).toHaveBeenCalledTimes(asked ? 3 : 0);
    expect(saveConfig).not.toHaveBeenCalled();
    expect(profiles).toEqual({ default: {} });
    expect(get).not.toHaveBeenCalled();
    process.exitCode = 0;
  });

  it('offers the exported endpoint, which is the one an empty answer uses', async () => {
    vi.stubEnv('GPCN_BASE_URL', 'https://api.exported.test/v1');
    try {
      promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
      get.mockResolvedValue({ success: true, data: {} });

      await run(['init']);

      expect(promptMock.mock.calls[2]?.[0]).toBe('API endpoint (press Enter for https://api.exported.test/v1): ');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('offers the endpoint of the profile being configured, not the active one', async () => {
    profiles = { default: { baseUrl: 'https://api.active.test/v1' } };
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['init', '--profile', 'lab']);

    expect(promptMock.mock.calls[2]?.[0]).toBe('API endpoint (press Enter for https://api.gpcn.com/v1): ');
  });

  it('does not ask when the profile already has an endpoint', async () => {
    const kept = 'https://api.kept.example.test/v1';
    profiles = { default: { baseUrl: kept } };
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['init']);

    expect(promptMock).toHaveBeenCalledTimes(2);
    expect(lastSaved?.profiles.default?.baseUrl).toBe(kept);
  });
});

describe('auth init says when the profile it wrote is not the one in effect', () => {
  const warned: string[] = [];
  beforeEach(() => {
    warned.length = 0;
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '));
    });
    promptMock.mockResolvedValueOnce('gpcn_brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });
  });

  it('names the active profile and the command that switches to the new one', async () => {
    // `auth init --profile lab` verifies the key against that profile's API
    // and reports success, while `vm list` still runs against the active
    // profile and, there, says only "Failed to authenticate".
    await run(['init', '--profile', 'lab']);

    expect(warned.join('\n')).toContain(
      "Commands still use profile 'default'. Switch with: gpcn config profile use lab",
    );
  });

  it('stays quiet when the active profile is the one configured', async () => {
    await run(['init']);

    expect(warned.join('\n')).not.toContain('Switch with');
  });
});

describe('auth init with a key that does not look like one', () => {
  it('warns, rather than reporting an error, and carries on to save it', async () => {
    // The command goes on to save and verify the key, so the line is a
    // warning; printed as an error it reads as the reason for a failure.
    const warned: string[] = [];
    const errored: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation((...a: unknown[]) => {
      warned.push(a.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
      errored.push(a.map(String).join(' '));
    });
    promptMock.mockResolvedValueOnce('brandnewkey').mockResolvedValueOnce('').mockResolvedValueOnce('');
    get.mockResolvedValue({ success: true, data: {} });

    await run(['init']);

    expect(warned.join('\n')).toContain("API keys start with 'gpcn_'; check that this is the whole key.");
    expect(errored.join('\n')).not.toContain('gpcn_');
    expect(lastSaved?.profiles.default?.apiKey).toBe('brandnewkey');
  });
});

describe('auth whoami keeps credentials out of its output', () => {
  it('redacts the credential fields the identity endpoint returns', async () => {
    // The credential fields in users/me, emitted whole under --output json,
    // would go to stdout, into pipes and CI logs.
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJl';
    get.mockResolvedValue({
      success: true,
      data: { firstName: 'Jane', entityName: 'Example', intercomJwt: jwt, roles: [{ displayName: 'Admin' }] },
    });

    await run(['whoami', '--output', 'json']);

    const out = logged.join('\n');
    expect(out).not.toContain(jwt);
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    const doc = JSON.parse(out);
    expect(doc.intercomJwt).toBe(TOKEN_PLACEHOLDER);
    // The fields the command exists to report are untouched.
    expect(doc.entityName).toBe('Example');
    expect(doc.firstName).toBe('Jane');
  });

  it('withholds the same fields as user me, and keeps everything else intact', async () => {
    // Two commands render one endpoint, and they must agree in both
    // directions. The debug dump's substring pattern over field names misses
    // `resetKey` and catches `password` — so it would blank
    // `forcePasswordReset`, an integer flag, replacing 0 with a truthy string
    // and telling a script the user had to reset their password.
    const { registerUser } = await import('./user.js');
    const body = {
      id: 'u-1',
      email: 'someone@example.com',
      intercomJwt: 'JWT-SENTINEL',
      resetKey: 'RESET-SENTINEL',
      forcePasswordReset: 0,
    };

    for (const argv of [
      ['auth', 'whoami', '--output', 'json'],
      ['user', 'me', '--output', 'json'],
    ]) {
      logged.length = 0;
      get.mockResolvedValue({ success: true, data: body });
      const program = new Command();
      program.exitOverride();
      registerAuth(program);
      registerUser(program);
      await program.parseAsync(['node', 'gpcn', ...argv]);

      const out = logged[0] ?? '';
      expect(out).not.toContain('JWT-SENTINEL');
      expect(out).not.toContain('RESET-SENTINEL');
      const doc = JSON.parse(out) as Record<string, unknown>;
      expect(doc.intercomJwt).toBe(TOKEN_PLACEHOLDER);
      expect(doc.resetKey).toBe(TOKEN_PLACEHOLDER);
      // An integer flag is not a credential. Blanked, 0 arrives as a truthy
      // string and inverts every branch taken on it.
      expect(doc.forcePasswordReset).toBe(0);
      expect(doc.id).toBe('u-1');
      expect(doc.email).toBe('someone@example.com');
    }
  });
});

describe('what the identity payload may grow', () => {
  it('recognizes a credential name wherever the word sits', async () => {
    // `key$`, which keeps a resetKey from slipping through, joins the two
    // mid-word spellings rather than replacing them: alone, it stops matching
    // an apiKeyId or a privateKeyPem. Over-matching costs one entry in the
    // reviewed list. Under-matching ships a credential.
    const { CREDENTIAL_SHAPED } = await import('../lib/redact.js');

    for (const field of ['apiKeyId', 'privateKeyPem', 'resetKey', 'intercomJwt', 'refreshToken']) {
      expect(CREDENTIAL_SHAPED.test(field)).toBe(true);
    }
    for (const field of ['email', 'entityId', 'keyboard', 'firstName']) {
      expect(CREDENTIAL_SHAPED.test(field)).toBe(false);
    }
  });
  it('classifies every credential-shaped field the endpoint offers', async () => {
    // The withheld list is exact, which is what makes it safe — and silent
    // when the endpoint grows a field nobody has looked at. This walks the
    // committed spec so a new one has to be classified: withheld, or named as
    // reviewed and not a credential.
    const { IDENTITY_TOKEN_FIELDS, CREDENTIAL_SHAPED, REVIEWED_NOT_CREDENTIALS } = await import('../lib/redact.js');
    const spec = JSON.parse(readFileSync('spec/gpcn-openapi.json', 'utf8')) as {
      components?: { schemas?: Record<string, { properties?: Record<string, unknown> }> };
    };
    const identity = spec.components?.schemas?.LoginUserModel;
    expect(identity).toBeDefined();

    const unclassified = Object.keys(identity?.properties ?? {}).filter(
      (field) =>
        CREDENTIAL_SHAPED.test(field) &&
        !(IDENTITY_TOKEN_FIELDS as readonly string[]).includes(field) &&
        !(REVIEWED_NOT_CREDENTIALS as readonly string[]).includes(field),
    );

    expect(unclassified).toEqual([]);
  });
});
describe('auth show reports what is in effect', () => {
  it('gives no origin to a value that has none', async () => {
    // Suppressing the suffix only for 'profile' makes an unset value read
    // '— (from unset)' — an origin for something that is not there.
    profiles = { default: {} };

    await run(['show']);

    const out = logged.join('\n');
    expect(out).toContain('not set');
    expect(out).not.toContain('from unset');
  });

  // A list rather than a keyed object: the lint refuses a dynamically
  // computed `delete`, and restoring by replaying the list avoids one.
  let saved: [string, string | undefined][] = [];
  const setEnv = (name: string, value: string) => {
    saved.push([name, process.env[name]]);
    process.env[name] = value;
  };

  afterEach(() => {
    for (const [name, value] of saved.reverse()) {
      // Deleted, not blanked. Writing the empty string leaves the next test
      // running with the variable set, so the case named "nothing overrides
      // it" never exercises the genuinely unset state it names — and passes
      // only because of the empty-is-unset rule this file sits next to.
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
    saved = [];
  });

  it('reports the environment value rather than the stored one', async () => {
    // Read from the profile file directly, the output describes, with an
    // override exported, a configuration that is not the one being used —
    // and this is the command someone runs to find out exactly that.
    profiles = { default: { apiKey: 'gpcn_stored000000', tenantId: 'tenant-stored' } };
    setEnv('GPCN_TENANT_ID', 'tenant-from-env');

    await run(['show', '--output', 'json']);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc.tenantId).toBe('tenant-from-env');
    expect(doc.sources.tenantId).toBe('environment');
  });

  it('says a value came from the profile when nothing overrides it', async () => {
    // Asserted, because a leftover empty string from the case above would
    // make this one pass for the wrong reason.
    expect(process.env.GPCN_TENANT_ID).toBeUndefined();
    profiles = { default: { apiKey: 'gpcn_stored000000', tenantId: 'tenant-stored' } };

    await run(['show', '--output', 'json']);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc.tenantId).toBe('tenant-stored');
    expect(doc.sources.tenantId).toBe('profile');
  });

  it('names the built-in default as the source of an unset base URL', async () => {
    profiles = { default: { apiKey: 'gpcn_stored000000' } };

    await run(['show', '--output', 'json']);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc.sources.baseUrl).toBe('default');
    // And never the key itself, in any format.
    expect(logged.join('\n')).not.toContain('gpcn_stored000000');
  });

  it('shows only the last four characters of the key', async () => {
    profiles = { default: { apiKey: 'gpcn_stored000000abcd' } };

    await run(['show', '--output', 'json']);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc.apiKey).toBe('…abcd');
  });

  it('reports a profile with no key as unset, which the conformance harness refuses on', async () => {
    expect(process.env.GPCN_API_KEY).toBeUndefined();
    profiles = { default: {} };

    await run(['show', '--output', 'json']);

    const doc = JSON.parse(logged.join('\n'));
    expect(doc.apiKey).toBe('not set');
    expect(doc.sources.apiKey).toBe('unset');
  });
});
