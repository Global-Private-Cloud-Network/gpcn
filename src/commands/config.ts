// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { Command } from 'commander';
import {
  loadConfig,
  saveConfig,
  setActiveProfile,
  listProfiles,
  getConfigPath,
  resolveProfileName,
} from '../lib/config.js';
import {
  printSuccess,
  printError,
  printWarn,
  printInfo,
  printRecord,
  printJson,
  printYaml,
  type OutputFormat,
} from '../lib/output.js';
import { isSafeBaseUrl } from '../api/client.js';
import { requireConfirm } from '../lib/confirm.js';
import { fail } from '../lib/exit.js';
import { outputOption } from '../lib/options.js';
import { shellArg } from '../lib/shellArg.js';

export function registerConfig(program: Command): void {
  const config = program.command('config').description('Manage CLI profiles and configuration');

  config
    .command('show')
    .description('Show current configuration')
    .addOption(outputOption())
    .action((opts) => {
      const cfg = loadConfig();
      // Two different facts, reported under their own names. `--profile` and
      // GPCN_PROFILE override the stored default for one command, so
      // `--profile demo-admin config show` reporting the stored default
      // "staging-admin" as active would be the opposite of what it was asked,
      // and the opposite of what `auth whoami` says in the same invocation.
      const active = resolveProfileName();
      const stored = cfg.activeProfile;
      const overridden = active !== stored;
      printRecord(
        opts.output as OutputFormat,
        {
          activeProfile: active,
          defaultProfile: stored,
          overridden,
          profiles: listProfiles(),
          configFile: getConfigPath(),
        },
        {
          'Active Profile': overridden ? `${active} (overridden for this command)` : active,
          'Default Profile': stored,
          Profiles: listProfiles().join(', '),
          'Config File': getConfigPath(),
        },
      );
    });

  const profile = config.command('profile').description('Manage named profiles');

  profile
    .command('list')
    .description(
      'List the profiles on this machine and mark the active one. A profile holds an API key, a tenant and a base URL',
    )
    .addOption(outputOption())
    .action((opts) => {
      const cfg = loadConfig();
      const names = Object.keys(cfg.profiles);
      const fmt = opts.output as OutputFormat;
      // Same distinction as `config show`: the profile in effect for this
      // command, which --profile and GPCN_PROFILE change, and the one stored
      // as the default. Marking only the stored one "active" contradicts the
      // --profile the caller just passed.
      const active = resolveProfileName();
      // The plain indented list is kept for table, rather than routed through
      // printOutput, so a human's output does not change shape.
      if (fmt === 'json' || fmt === 'yaml') {
        const rows = names.map((name) => ({
          name,
          active: name === active,
          default: name === cfg.activeProfile,
        }));
        if (fmt === 'json') printJson(rows);
        else printYaml(rows);
        return;
      }
      for (const name of names) {
        const marks = [name === active ? 'active' : null, name === cfg.activeProfile ? 'default' : null].filter(
          Boolean,
        );
        console.log(`  ${name}${marks.length > 0 ? ` (${marks.join(', ')})` : ''}`);
      }
    });

  profile
    .command('use <name>')
    .description('Switch to a named profile')
    .action((name: string) => {
      // Switching to a name that does not exist is refused: it would leave the
      // CLI pointed at an empty profile, so the next command would fail for
      // want of an API key rather than for the typo that caused it.
      const cfg = loadConfig();
      // Object.hasOwn, not `in`: `in` walks the prototype chain, so
      // `toString`, `constructor`, `valueOf` and the rest of
      // Object.prototype pass as profiles that exist. The switch then
      // succeeds, nothing is created, and every later command in that shell
      // reports no API key — the exact failure this guard exists to
      // prevent.
      if (!Object.hasOwn(cfg.profiles, name)) {
        printError(`Profile '${name}' does not exist. Create it with: gpcn config profile create ${shellArg(name)}`);
        const names = Object.keys(cfg.profiles);
        if (names.length > 0) printError(`Profiles: ${names.join(', ')}`);
        fail();
      }
      setActiveProfile(name);
      printSuccess(`Switched to profile: ${name}`);
    });

  profile
    .command('create <name>')
    .description('Create a new empty profile')
    .action((name: string) => {
      const cfg = loadConfig();
      if (cfg.profiles[name]) {
        printError(`Profile '${name}' already exists.`);
        fail();
      }
      cfg.profiles[name] = {};
      saveConfig(cfg);
      printSuccess(`Profile '${name}' created.`);
    });

  profile
    .command('delete <name>')
    .description(
      'Delete a profile and the key stored in it from this machine. The key itself keeps working — revoke it with auth key revoke',
    )
    .option('--yes', 'Skip the confirmation prompt')
    .action(async (name: string, opts) => {
      const cfg = loadConfig();
      // Filtering a name that is not there rewrites the file unchanged and
      // still reports a deletion, so a typo would look like a success.
      if (!Object.hasOwn(cfg.profiles, name)) {
        printError(`Profile '${name}' not found.`);
        fail();
      }
      if (name === cfg.activeProfile) {
        // Names the profile and the remedy. "The active profile" means a
        // different thing elsewhere in this command group: with --profile or
        // GPCN_PROFILE in play, `config show` calls the overriding one active
        // and this one the default — so a refusal calling it "the active
        // profile" contradicts what the tool printed seconds earlier.
        printError(`Cannot delete '${name}': it is the stored default profile.`);
        printError('Switch the default first: gpcn config profile use <other>');
        fail();
      }
      // The profile in effect is guarded too, not only the stored default.
      // `config profile list` calls this one "active", and the key it holds is
      // what this shell is using — so deleting it takes the configuration out
      // from under the command that is running. (Not always the key itself:
      // with GPCN_API_KEY exported that one wins over any profile. The
      // refusal does not try to tell the two apart, because the tenant and
      // base URL still come from here.)
      //
      // The escape is printed because it has to be: the override often comes
      // from a GPCN_PROFILE exported in a shell profile, and without a way out
      // that would make the named profile undeletable until someone edited
      // their environment. `--profile` sets the override for this invocation,
      // so pointing it at another profile makes this one deletable.
      const inEffect = resolveProfileName();
      if (name === inEffect) {
        printError(`Cannot delete '${name}': it is the profile in effect for this command.`);
        printError(
          `Run it against another one: gpcn --profile ${shellArg(cfg.activeProfile)} config profile delete ${shellArg(name)}`,
        );
        fail();
      }
      // The key is only removed from this machine. It stays valid on the
      // platform until it is revoked there, which this cannot do.
      const holdsKey = Boolean(cfg.profiles[name]?.apiKey);
      const warning = holdsKey ? ' Its stored API key is removed from this machine, not revoked.' : '';
      await requireConfirm(`Delete profile '${name}'?${warning}`, opts.yes);

      cfg.profiles = Object.fromEntries(Object.entries(cfg.profiles).filter(([key]) => key !== name));
      saveConfig(cfg);
      printSuccess(`Profile '${name}' deleted.`);
      // Said here as well as in the prompt, because --yes skips the prompt
      // entirely and that is the path where nobody is watching.
      if (holdsKey) {
        printWarn(
          `The API key it held is gone from this machine but still valid on the platform. Find it with 'gpcn auth key list' from a profile that still has a key, then 'gpcn auth key revoke <name-or-id>'.`,
        );
      }
    });

  config
    .command('set <key> <value>')
    .description('Set a config value in the active profile (keys: apiKey, tenantId, baseUrl)')
    .option('--profile <name>', 'Target profile')
    .action((key: string, value: string, opts) => {
      // Only the three keys a profile has. Anything else lands in the file,
      // is read by nothing, and looks like it has worked.
      if (key !== 'apiKey' && key !== 'tenantId' && key !== 'baseUrl') {
        printError(`Unknown config key '${key}'. Use apiKey, tenantId or baseUrl.`);
        fail();
      }
      // The key rides every request as a header. A plain http base puts it on
      // the wire in clear, and this is one of the three places that refuse one.
      if (key === 'baseUrl' && !isSafeBaseUrl(value)) {
        printError(`Refusing ${value}: the base URL must be https (http is allowed for localhost only).`);
        fail();
      }
      if (key === 'apiKey') {
        printWarn(
          'The key was given on the command line, where process listings and shell history can read it. ' +
            "'gpcn auth init' prompts for it without echo, and GPCN_API_KEY supplies it to a script.",
        );
      }
      const cfg = loadConfig();
      const profileName = resolveProfileName(opts.profile);
      // Creating on write is deliberate — it is how the multi-profile recipe
      // in the README reads — but it has to be visible, because otherwise a
      // mistyped --profile is indistinguishable from writing to an existing
      // one, and the value lands somewhere nothing will ever read it.
      const isNew = !Object.hasOwn(cfg.profiles, profileName);
      // Taken by own property too, so a profile named after something on
      // Object.prototype cannot pick that up as its starting value.
      const profile = Object.hasOwn(cfg.profiles, profileName) ? (cfg.profiles[profileName] ?? {}) : {};
      profile[key] = value;
      cfg.profiles[profileName] = profile;
      saveConfig(cfg);
      if (isNew) printInfo(`Created profile '${profileName}'.`);
      printSuccess(`Set ${key} in profile '${profileName}'.`);
    });
}
