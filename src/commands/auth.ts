// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import { registerApiKeys } from './apikeys.js';
import {
  loadConfig,
  saveConfig,
  getActiveProfile,
  getConfigPath,
  getDefaultBaseUrl,
  endpointOf,
  resolveProfileName,
  profileForLaterCommands,
  shellChoosesProfile,
} from '../lib/config.js';
import { prompt } from '../lib/prompt.js';
import { get, isSafeBaseUrl } from '../api/client.js';
import { describeApiError, handleError } from '../lib/errors.js';
import {
  printSuccess,
  printError,
  printWarn,
  printKeyValue,
  printInfo,
  printRecord,
  type OutputFormat,
} from '../lib/output.js';
import { isTrue, yesNo } from '../lib/flags.js';
import { fail, CliExit } from '../lib/exit.js';
import { redactIdentity } from '../lib/redact.js';
import { outputOption } from '../lib/options.js';
import { shellArg } from '../lib/shellArg.js';
import type { LoginUser, LoginUserRole } from '../api/contract.js';

/**
 * Refuses an endpoint the client would never send the key to.
 *
 * Saved, it would leave a profile every later command refuses, so it is
 * stopped with the sentence `config set baseUrl` uses, before anything is
 * written.
 */
function requireSafeEndpoint(endpoint: string): void {
  if (isSafeBaseUrl(endpoint)) return;
  printError(`Refusing ${endpoint}: the base URL must be https (http is allowed for localhost only).`);
  fail();
}

export function registerAuth(program: Command): void {
  const auth = program.command('auth').description('Authentication and API key management');

  registerApiKeys(auth);

  auth
    .command('init')
    .description('Configure the API key, default tenant and API endpoint for the active profile')
    .option('--profile <name>', 'Profile to configure (default: active profile)')
    .option('--base-url <url>', `API endpoint for this profile (default: ${getDefaultBaseUrl()})`)
    .action(async (opts) => {
      try {
        // An empty value would be saved as the endpoint and refused by every
        // later command, so it is refused here, before anything is asked or
        // written. Trimmed first: a pasted URL carries the same stray
        // whitespace a pasted key does.
        const givenBaseUrl = (opts.baseUrl as string | undefined)?.trim();
        if (givenBaseUrl === '') {
          printError('--base-url names no endpoint: give the API base URL, for example https://api.gpcn.com/v1.');
          fail();
        }
        if (givenBaseUrl !== undefined) requireSafeEndpoint(givenBaseUrl);
        const config = loadConfig();
        const profileName = resolveProfileName(opts.profile);

        console.log(`Configuring profile: ${profileName}`);
        console.log(`Config file: ${getConfigPath()}\n`);

        const apiKey = await prompt('GPCN API key (gpcn_...): ', true);
        // Saving an empty key writes a profile that cannot authenticate and
        // says nothing about why. It is also what an exhausted stdin
        // produces: a pipe that ended before the question was asked.
        if (!apiKey) {
          printError('No API key entered. The profile was left unchanged.');
          // A piped key does work — one reader takes both answers from the
          // same stdin — so the advice names that first and the flag second.
          printError('Pipe the key and the tenant ID on stdin, or set it directly with: gpcn config set apiKey <key>');
          fail();
        }
        if (!apiKey.startsWith('gpcn_')) {
          printWarn("API keys start with 'gpcn_'; check that this is the whole key.");
        }

        const tenantId = await prompt('Default tenant ID (optional, press Enter to skip): ');

        const profile = config.profiles[profileName] ?? {};
        // A key is issued by one environment and means nothing to another, so a
        // profile without an endpoint is asked for one rather than verified
        // against production by default. Asked last, so a stdin that carries
        // only the key and the tenant reads an empty answer here and the
        // default stands.
        let baseUrl: string | undefined = givenBaseUrl;
        if (baseUrl === undefined && !profile.baseUrl) {
          baseUrl = (await prompt(`API endpoint (press Enter for ${endpointOf(profile)}): `)) || undefined;
          if (baseUrl !== undefined) requireSafeEndpoint(baseUrl);
        }
        profile.apiKey = apiKey;
        if (tenantId) profile.tenantId = tenantId;
        // Saved before the verification below, so the key is checked against
        // the endpoint it belongs to.
        if (baseUrl !== undefined) profile.baseUrl = baseUrl;
        config.profiles[profileName] = profile;
        saveConfig(config);

        printSuccess(`Profile '${profileName}' configured.`);

        let verifyData: Partial<LoginUser> | null = null;
        let verifiedAgainst = '';
        let verifyError: unknown;
        // Through the ordinary client, not a bare fetch. This command handles
        // the one thing most worth protecting — a key the user has just typed —
        // and a hand-rolled request here reaches neither the https rule nor the
        // redirect refusal, so the new key goes out in clear to a plain http
        // base and follows a 3xx to wherever it points. The key is already
        // saved above, so pointing the client at this profile is all it takes.
        const previousProfile = process.env.GPCN_PROFILE;
        const previousKey = process.env.GPCN_API_KEY;
        process.env.GPCN_PROFILE = profileName;
        // The key too, not only the profile. `getActiveProfile` reads
        // `GPCN_API_KEY ?? profile.apiKey`, and naming the profile does not
        // displace that variable — so with one exported, the environment's
        // key is the one verified, success is reported about a credential the
        // user never typed, and that key's tenant is written into the profile.
        process.env.GPCN_API_KEY = apiKey;
        try {
          // Read while the environment points at the new profile, so an
          // exported GPCN_BASE_URL shows as the endpoint it is.
          verifiedAgainst = getActiveProfile().baseUrl ?? getDefaultBaseUrl();
          const res = await get<LoginUser>('users/me');
          verifyData = res.data ?? null;
        } catch (err) {
          // The key is saved either way, and a failed verification is reported
          // below and ends the command non-zero. A refused base URL is not a
          // failed verification, though — it means the key was not sent and
          // must not be, so that one is reported as itself rather than as
          // "Could not verify".
          if (err instanceof CliExit) throw err;
          verifyError = err;
        } finally {
          if (previousProfile === undefined) delete process.env.GPCN_PROFILE;
          else process.env.GPCN_PROFILE = previousProfile;
          if (previousKey === undefined) delete process.env.GPCN_API_KEY;
          else process.env.GPCN_API_KEY = previousKey;
        }

        if (verifyData) {
          if (!tenantId && verifyData.entityId) {
            config.profiles[profileName].tenantId = verifyData.entityId;
            saveConfig(config);
          }
          printSuccess('API key verified successfully.');
          const d = verifyData;
          printKeyValue({
            User: [d.firstName, d.lastName].filter(Boolean).join(' ') || '—',
            Tenant: d.entityName ?? (tenantId || '—'),
            'Tenant ID': d.entityId ?? (tenantId || '—'),
          });
        } else {
          // A key for another environment is refused as wrong, so the line
          // names the endpoint that refused it as well as the reason.
          // The reason is spliced mid-sentence, so its own closing period goes,
          // including the one before a machine code: `Key revoked. (CODE)`.
          const reason = (
            verifyError === undefined ? 'the API returned no user' : describeApiError(verifyError)
          ).replace(/\.( \([A-Z0-9_]+\))?$/, '$1');
          printError(
            `Could not verify the key against ${verifiedAgainst}: ${reason}. Check the key, and the profile's baseUrl if the key is for another environment.`,
          );
        }

        // The key goes into the profile that was named, which is not always
        // the one the next command reads. A key saved to a named profile that
        // is not the active one is otherwise sent by the next command to
        // whatever the active profile points at, which fails with "Failed to
        // authenticate", and nothing in that message points back here.
        //
        // Compared with what the next command reads, not the profile in
        // effect: the root `--profile` has already made the named profile the
        // one in effect for this command, and the next command without it
        // reads the shell's GPCN_PROFILE, or the stored default when the shell
        // exports none.
        //
        // While the shell exports GPCN_PROFILE, `config profile use` changes
        // the stored default and nothing the shell runs, so the line names
        // the variable and the export that switches it.
        const laterProfile = profileForLaterCommands();
        if (laterProfile !== profileName) {
          printWarn(
            shellChoosesProfile()
              ? `Commands in this shell use profile '${laterProfile}' (GPCN_PROFILE). Switch with: export GPCN_PROFILE=${shellArg(profileName)}`
              : `Commands still use profile '${laterProfile}'. Switch with: gpcn config profile use ${shellArg(profileName)}`,
          );
        }

        // Saved, but not shown to work: a script that runs `auth init` and
        // carries on would otherwise go on to fail at its first real call.
        if (!verifyData) fail();
      } catch (err) {
        handleError(err);
      }
    });

  auth
    .command('whoami')
    .description('Show current authenticated identity')
    .option('--show-tokens', 'Include credential fields in the output')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<LoginUser>('users/me');
        const d: Partial<LoginUser> = res.data ?? {};
        const profile = getActiveProfile();
        const roleNames = (d.roles ?? []).map((r: Partial<LoginUserRole>) => r.displayName ?? r.name).filter(Boolean);
        const roleDisplay = roleNames.length > 0 ? roleNames.join(', ') : '—';
        // The credential fields in `users/me` are withheld, or JSON output would
        // put them on stdout, into pipes and CI logs. `redactIdentity` names
        // them exactly; the debug dump's substring pattern would blank the
        // integer flag `forcePasswordReset` and miss `resetKey`. `user me` uses
        // the same helper, so both withhold the same fields and `--show-tokens`
        // works the same way in both.
        //
        // `entityId` falls back to the profile's tenant, as the table row below
        // does, so the document and the table name the same tenant.
        const document: Record<string, unknown> = {
          ...d,
          entityId: d.entityId ?? profile.tenantId ?? null,
          profile: resolveProfileName(),
          configFile: getConfigPath(),
        };
        printRecord(opts.output as OutputFormat, opts.showTokens === true ? document : redactIdentity(document), {
          User: [d.firstName, d.lastName].filter(Boolean).join(' ') || '—',
          'Tenant Name': d.entityName ?? '—',
          'Tenant ID': d.entityId ?? profile.tenantId ?? '—',
          'Tenant Type': d.entityTypeCode ?? '—',
          Role: roleDisplay,
          // The effective profile, not the stored default: --profile and
          // GPCN_PROFILE both override it for the current command.
          Profile: resolveProfileName(),
          'Config File': getConfigPath(),
        });
      } catch (err) {
        handleError(err);
      }
    });

  auth
    .command('check')
    .description('Confirm the active key authenticates, and as whom')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<{ authenticated?: boolean; user?: { id?: string; email?: string } }>('auth/check');
        const d = res.data ?? {};
        if (!isTrue(d.authenticated)) {
          printError('Not authenticated.');
          fail();
        }
        printRecord(opts.output as OutputFormat, d, {
          Authenticated: 'yes',
          User: d.user?.email ?? '—',
          'User ID': d.user?.id ?? '—',
        });
      } catch (err) {
        handleError(err);
      }
    });

  auth
    .command('two-factor')
    .alias('2fa')
    .description('Show whether two-factor authentication is enabled on your account')
    .addOption(outputOption())
    .action(async (opts) => {
      try {
        const res = await get<{ enabled?: boolean; hasTOTP?: boolean; hasBackupCodes?: boolean }>(
          'auth/two-factor/status',
        );
        const d = res.data ?? {};
        const fmt = opts.output as OutputFormat;
        printRecord(fmt, d, {
          Enabled: yesNo(d.enabled),
          'Authenticator app': isTrue(d.hasTOTP) ? 'configured' : 'not configured',
          'Backup codes': isTrue(d.hasBackupCodes) ? 'generated' : 'none',
        });
        // Enrolling hands back a shared secret and takes a verification code,
        // and disabling weakens the account. Both belong in the Cloud Console.
        // The note goes to stdout, so it would sit inside the JSON a script
        // parses.
        if (fmt === 'table') printInfo('Enrolling, disabling and regenerating backup codes are Cloud Console flows.');
      } catch (err) {
        handleError(err);
      }
    });

  auth
    .command('show')
    .description('Show current profile configuration (redacts API key)')
    .addOption(outputOption())
    .action((opts) => {
      const profileName = resolveProfileName();
      // What is in effect, not what is stored. Read from the profile file
      // directly, the output describes, with GPCN_API_KEY, GPCN_TENANT_ID or
      // GPCN_BASE_URL exported, a configuration that is not the one being
      // used — and this is the command someone runs to find out exactly
      // that. Each value says where it came from, because a base URL has
      // three possible origins and a tenant may simply be unset.
      const effective = getActiveProfile();
      const stored = loadConfig().profiles[profileName] ?? {};
      // Takes whether a value is stored, never the value: where a key came
      // from needs no part of the key.
      const from = (envName: string, isStored: boolean, fallback: string) => {
        const raw = process.env[envName];
        if (raw !== undefined && raw.trim() !== '') return 'environment';
        if (isStored) return 'profile';
        return fallback;
      };
      // The last four characters, enough to tell two keys apart; no more of
      // the key is printed.
      const apiKey = effective.apiKey;
      const masked = apiKey ? (apiKey.length > 12 ? `…${apiKey.slice(-4)}` : '***') : 'not set';
      const sources = {
        apiKey: from('GPCN_API_KEY', stored.apiKey !== undefined, 'unset'),
        tenantId: from('GPCN_TENANT_ID', stored.tenantId !== undefined, 'unset'),
        baseUrl: from('GPCN_BASE_URL', stored.baseUrl !== undefined, 'default'),
      };
      // Nothing is said for a value that came from the profile, which is the
      // ordinary case, and nothing for one that is absent: the row already
      // reads '—' or 'not set', and '(from unset)' gives an origin to a
      // value that has none.
      const note = (key: keyof typeof sources) =>
        sources[key] === 'profile' || sources[key] === 'unset' ? '' : ` (from ${sources[key]})`;
      printRecord(
        opts.output as OutputFormat,
        // The key itself is redacted in every format. A profile dump that
        // leaks it into a log or a pipe is worse than one that is awkward.
        {
          profile: profileName,
          apiKey: masked,
          tenantId: effective.tenantId ?? null,
          baseUrl: effective.baseUrl,
          sources,
          configFile: getConfigPath(),
        },
        {
          Profile: profileName,
          'API Key': `${masked}${note('apiKey')}`,
          'Tenant ID': `${effective.tenantId ?? '—'}${note('tenantId')}`,
          'Base URL': `${effective.baseUrl}${note('baseUrl')}`,
          'Config File': getConfigPath(),
        },
      );
    });
}
