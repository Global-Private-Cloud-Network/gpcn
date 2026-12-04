// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import path from 'path';
import { get, post, patch, del } from '../api/client.js';
import { handleError } from '../lib/errors.js';
import {
  printKeyValue,
  printOutput,
  printSuccess,
  printError,
  printWarn,
  printInfo,
  writeSecretFile,
  assertSecretDestination,
  type OutputFormat,
} from '../lib/output.js';
import { requireConfirm } from '../lib/confirm.js';
import { getActiveProfile, setProfileValue, loadConfig, getDefaultBaseUrl } from '../lib/config.js';
import { fail } from '../lib/exit.js';
import { yesNo } from '../lib/flags.js';
import { positiveInt, outputOption } from '../lib/options.js';
import { getAll, getPageOrAll, printPageFooter } from '../lib/paginate.js';
import type {
  ApiKey,
  ApiKeyAssignableRole,
  ApiKeyCreated,
  ApiKeyExpirationOption,
  ApiKeyRotated,
} from '../api/contract.js';

/**
 * Every key the caller can see, across every page.
 *
 * A key named on the command line can be on any page of the listing, so the
 * lookup reads them all rather than the first.
 */
async function listEveryKey(): Promise<ApiKey[]> {
  const res = await getAll<ApiKey>('auth/api-keys');
  return Array.isArray(res.data) ? res.data : [];
}

/**
 * Resolves a key by id, name, or leading characters.
 *
 * API key ids are not UUIDs, so the generic resolver does not apply. Names are
 * not unique either, hence the ambiguity reporting.
 */
async function resolveApiKey(needle: string): Promise<ApiKey> {
  const keys = await listEveryKey();
  const lower = needle.toLowerCase();

  const byId = keys.find((k) => k.id === needle);
  if (byId) return byId;

  const exact = keys.filter((k) => k.name?.toLowerCase() === lower);
  if (exact.length === 1) return exact[0];

  const partial = keys.filter(
    (k) => (k.name?.toLowerCase().includes(lower) ?? false) || k.start?.toLowerCase() === lower,
  );
  if (partial.length === 1) return partial[0];

  if (exact.length > 1 || partial.length > 1) {
    printError(`Ambiguous API key "${needle}". Did you mean one of:`);
    for (const k of exact.length > 1 ? exact : partial) {
      console.error(`  ${k.id ?? '—'}  ${k.name ?? '—'}  (${k.start ?? '—'}…)`);
    }
    fail();
  }

  printError(`API key not found: "${needle}"`);
  // Every page is searched, so the list can run to hundreds; the first
  // twenty-five say what the names look like, and `auth key list --all` has the rest.
  if (keys.length > 0) {
    console.error('Available:');
    for (const k of keys.slice(0, 25)) console.error(`  ${k.id ?? '—'}  ${k.name ?? '—'}  (${k.start ?? '—'}…)`);
    if (keys.length > 25) console.error(`  … and ${keys.length - 25} more; see 'gpcn auth key list --all'`);
  }
  fail();
}

/** True when the given key is the one this CLI is currently authenticating with. */
function isActiveKey(key: ApiKey): boolean {
  const active = getActiveProfile().apiKey;
  return Boolean(active && key.start && active.startsWith(key.start));
}

/**
 * True when the key belongs to the caller: the owner the key list names
 * against the user `auth/check` says the request authenticates as. A key
 * whose owner is not named counts as someone else's.
 */
async function isOwnKey(key: ApiKey): Promise<boolean> {
  if (!key.userId) return false;
  const res = await get<{ user?: { id?: string } }>('auth/check');
  return res.data?.user?.id === key.userId;
}

/**
 * Hands a freshly minted secret to exactly one destination.
 *
 * The API returns it once and never again, so there is no recovering from a
 * mistake here — but printing it by default would drop a live credential into
 * scrollback, shell history and CI logs. Callers must say where it goes.
 */
function deliverSecret(
  created: ApiKeyCreated | ApiKeyRotated,
  opts: { saveTo?: string; out?: string; show?: boolean },
  replaces?: ApiKey,
): void {
  const key = created.key;
  if (!key) {
    printError('The API did not return a key.');
    fail();
  }

  if (opts.saveTo) {
    // A key authenticates only against the API that issued it. A new profile
    // falls back to the default URL, so a key issued anywhere else, saved
    // alone, lands in a profile it can never work from.
    const issuedBy = getActiveProfile().baseUrl ?? getDefaultBaseUrl();
    const existing = loadConfig().profiles[opts.saveTo] ?? {};
    const stored = existing.baseUrl;
    // Read before the write. A key is returned once and kept in one place, so
    // writing over a profile that already holds one destroys the only copy,
    // and the write succeeds either way, so nothing else says so. The
    // warning names the profile, never the key, and says what is still owed:
    // the old key keeps working on the platform until it is revoked there.
    //
    // `replaces` is the key a rotation just invalidated. Without it this
    // cannot tell a create from a rotation in place, so
    // `auth key rotate <key> --save-to <the profile holding that key>` — which
    // this command recommends — prints a warning saying the replaced
    // secret is still valid, one line after the command says it is not.
    // Matched on the key prefix, the same predicate `isActiveKey` uses.
    const rotatedInPlace = Boolean(replaces?.start && existing.apiKey?.startsWith(replaces.start));
    const replaced = Boolean(existing.apiKey) && existing.apiKey !== key && !rotatedInPlace;
    setProfileValue('apiKey', key, opts.saveTo);
    if ((stored ?? getDefaultBaseUrl()) !== issuedBy) {
      setProfileValue('baseUrl', issuedBy, opts.saveTo);
    }
    printSuccess(`Key written to profile '${opts.saveTo}'.`);
    if (replaced) {
      printWarn(
        `Profile '${opts.saveTo}' already held a key. It has been replaced and the old one is gone from this ` +
          'machine, but is still valid until revoked: gpcn auth key list',
      );
    }
    if (stored && stored !== issuedBy) {
      printWarn(`Its base URL was ${stored}. It is now ${issuedBy}, where this key was issued.`);
    }
    printInfo(`Use it with: gpcn --profile ${opts.saveTo} auth whoami`);
    return;
  }

  if (opts.out) {
    // Exclusive create, the same as every other secret written to disk: a
    // plain write follows a planted symlink and overwrites its target. The
    // destination was checked before the key was minted, so a refusal here
    // is a race lost, not a key lost.
    writeSecretFile(path.resolve(opts.out), key + '\n', false, 'Key');
    return;
  }

  // --show was explicit, so the caller has accepted the exposure.
  console.log(key);
  printWarn('This key will not be shown again. It is now in your terminal scrollback.');
}

function requireDestination(opts: { saveTo?: string; out?: string; show?: boolean }): void {
  // Checked before the request that mints the key: a write refused afterwards
  // would mean a key that exists, was returned once, and went nowhere.
  if (opts.out) assertSecretDestination(path.resolve(opts.out));
  if (opts.saveTo || opts.out || opts.show) return;
  printError('Choose where the new key should go — it is returned only once.');
  printError('  --save-to <profile>  write it straight into a CLI profile (recommended)');
  printError('  --out <path>         write it to a file');
  printError('  --show               print it to stdout');
  fail();
}

/** `auth key list`. */
function declareKeys(parent: Command, name: string): void {
  parent
    .command(name)
    .description('List API keys for your tenant')
    .option('--page <n>', 'Page number', positiveInt('page'), 1)
    .option('--limit <n>', 'Items per page', positiveInt('limit'), 25)
    .option('--all', 'Fetch every page, not just the first')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await getPageOrAll<ApiKey>(
          'auth/api-keys',
          { page: opts.page, limit: opts.limit },
          opts.all === true,
        );
        const keys = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          keys,
          ['ID', 'Name', 'Key', 'Enabled', 'Role', 'Expires', 'Last Used', 'Owner'],
          keys.map((k) => [
            k.id ?? '—',
            k.name ?? '—',
            `${k.start ?? '—'}…${isActiveKey(k) ? ' (active)' : ''}`,
            yesNo(k.enabled),
            (k.roles ?? []).map((r) => r.name).join(', ') || '—',
            k.expiresAt ?? 'never',
            k.lastUsedAt ?? 'never',
            k.userEmail ?? '—',
          ]),
        );
        printPageFooter(fmt, keys.length, res.meta, 'API keys');
      } catch (err) {
        handleError(err);
      }
    });
}

/** `auth key roles`. */
function declareKeyRoles(parent: Command, name: string): void {
  parent
    .command(name)
    .description('List roles that can be assigned to an API key')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<ApiKeyAssignableRole[]>('auth/api-keys/options/roles');
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['Name', 'Display Name', 'Description'],
          items.map((r) => [r.name ?? '—', r.displayName ?? '—', r.description ?? '—']),
        );
      } catch (err) {
        handleError(err);
      }
    });
}

/** `auth key expiration-options`. */
function declareKeyExpirationOptions(parent: Command, name: string): void {
  parent
    .command(name)
    .description('List the expiry periods the API offers')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<ApiKeyExpirationOption[]>('auth/api-keys/options/expiration');
        const items = Array.isArray(res.data) ? res.data : [];
        const fmt = opts.output as OutputFormat;
        printOutput(
          fmt,
          res.data,
          ['Label', 'Days'],
          items.map((o) => [o.label ?? '—', o.days ?? 'never']),
        );
      } catch (err) {
        handleError(err);
      }
    });
}

/** `auth key create`. */
function declareCreateKey(parent: Command, name: string): void {
  parent
    .command(name)
    .description('Create an API key for yourself')
    .requiredOption('--name <name>', 'Key name')
    .option('--role <role>', 'Role name or ID to scope the key (see: gpcn auth key roles)')
    .option('--expires-in <days>', 'Days until the key expires (omit for no expiry)', positiveInt('expires-in'))
    .option('--save-to <profile>', 'Write the new key straight into this CLI profile')
    .option('--out <path>', 'Write the new key to a file')
    .option('--show', 'Print the new key to stdout')
    .action(async (opts) => {
      try {
        requireDestination(opts);

        const body: Record<string, unknown> = { name: opts.name };

        if (opts.role) {
          const roles = await get<ApiKeyAssignableRole[]>('auth/api-keys/options/roles');
          const items = Array.isArray(roles.data) ? roles.data : [];
          const match = items.find(
            (r) => r.id === opts.role || r.name?.toLowerCase() === String(opts.role).toLowerCase(),
          );
          if (!match) {
            printError(`Role not found: "${opts.role}"`);
            console.error('Assignable roles:');
            for (const r of items) console.error(`  ${r.name ?? '—'}  ${r.displayName ?? ''}`);
            fail();
          }
          // The row that inherits the caller's roles has no id, and a body
          // without a roleId is how the API is asked for an inheriting key. A
          // role-scoped key may not mint one, and the API leaves that row out
          // of the role list it gives such a key, so the lookup above refuses
          // `--role inherit` with "Role not found" before anything is sent.
          if (match.id) body.roleId = match.id;
        }

        if (opts.expiresIn !== undefined) body.expiresInDays = opts.expiresIn;

        const res = await post<ApiKeyCreated>('auth/api-keys/me', body);
        printSuccess(`API key '${opts.name}' created.`);
        deliverSecret(res.data ?? {}, opts);
      } catch (err) {
        handleError(err);
      }
    });
}

/** `auth key rotate`. */
function declareRotateKey(parent: Command, name: string): void {
  parent
    .command(`${name} <key>`)
    .description('Replace a key with a new secret, keeping its name, role and limits')
    .option('--save-to <profile>', 'Write the new key straight into this CLI profile')
    .option('--out <path>', 'Write the new key to a file')
    .option('--show', 'Print the new key to stdout')
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (keyArg, opts) => {
      try {
        requireDestination(opts);
        const key = await resolveApiKey(keyArg);

        if (isActiveKey(key) && !opts.saveTo) {
          // Rotating the key in use immediately invalidates it, so unless the
          // replacement is being written back to a profile the caller is about
          // to lock themselves out of this CLI.
          printWarn(`'${key.name ?? keyArg}' is the key this CLI is currently using.`);
          printWarn('Rotating it invalidates the old secret immediately. Consider --save-to to update it in place.');
        }

        await requireConfirm(`Rotate API key '${key.name ?? keyArg}' (${key.start ?? '—'}…)?`, opts.yes);

        const res = await post<ApiKeyRotated>(`auth/api-keys/${key.id}/rotate`);
        printSuccess('API key rotated. The previous secret is no longer valid.');
        deliverSecret(res.data ?? {}, opts, key);
      } catch (err) {
        handleError(err);
      }
    });
}

/** `auth key revoke`. */
function declareRevokeKey(parent: Command, name: string): void {
  parent
    .command(`${name} <key>`)
    .description('Permanently revoke an API key')
    .option('--yes', 'Skip the confirmation prompt')
    .option('--force', 'Allow revoking the key this CLI is currently using')
    .action(async (keyArg, opts) => {
      try {
        const key = await resolveApiKey(keyArg);

        if (isActiveKey(key) && !opts.force) {
          printError(`'${key.name ?? keyArg}' is the key this CLI is currently authenticating with.`);
          printError('Revoking it would lock you out of this profile. Re-run with --force if that is intended.');
          fail();
        }

        // Your own key goes through the route every role may use on its own
        // keys; anyone else's through the one that revokes any key in the
        // tenant, which takes the right to manage keys.
        const own = await isOwnKey(key);

        printKeyValue({
          Name: key.name ?? '—',
          Key: `${key.start ?? '—'}…`,
          Owner: key.userEmail ?? '—',
          'Last Used': key.lastUsedAt ?? 'never',
        });
        await requireConfirm('Revoke this key? It cannot be restored.', opts.yes);

        await del(own ? `auth/api-keys/me/${key.id}` : `auth/api-keys/${key.id}`);
        printSuccess(`API key '${key.name ?? keyArg}' revoked.`);
      } catch (err) {
        handleError(err);
      }
    });
}

/** `auth key status`. */
function declareKeyStatus(parent: Command, name: string): void {
  parent
    .command(`${name} <key>`)
    .description('Enable or disable an API key without revoking it')
    .option('--enable', 'Enable the key')
    .option('--disable', 'Disable the key')
    .action(async (keyArg, opts) => {
      try {
        if (opts.enable === opts.disable) {
          printError('Pass exactly one of --enable or --disable.');
          fail();
        }
        const enabled = Boolean(opts.enable);
        const key = await resolveApiKey(keyArg);

        if (isActiveKey(key) && !enabled) {
          printWarn(`'${key.name ?? keyArg}' is the key this CLI is currently using; disabling it ends this session.`);
        }

        await patch(`auth/api-keys/${key.id}/status`, { enabled });
        printSuccess(`API key '${key.name ?? keyArg}' ${enabled ? 'enabled' : 'disabled'}.`);
      } catch (err) {
        handleError(err);
      }
    });
}

/** The API-key commands, under `auth key`. */
export function registerApiKeys(auth: Command): void {
  const key = auth
    .command('key')
    .description('API keys: list, create, rotate, revoke, status, roles and expiration options');
  declareKeys(key, 'list');
  declareKeyRoles(key, 'roles');
  declareKeyExpirationOptions(key, 'expiration-options');
  declareCreateKey(key, 'create');
  declareRotateKey(key, 'rotate');
  declareRevokeKey(key, 'revoke');
  declareKeyStatus(key, 'status');
}
