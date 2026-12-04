// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import fs from 'fs';
import path from 'path';
import os from 'os';
import { load as yamlLoad, dump as yamlDump } from 'js-yaml';
import { printError } from './output.js';
import { fail } from './exit.js';

export interface Profile {
  apiKey?: string;
  tenantId?: string;
  baseUrl?: string;
}

/** A profile as the file may hold it, with the tenant under `entityId`. */
type StoredProfile = Profile & { entityId?: string };

/**
 * Stored profiles under the key names the CLI writes.
 *
 * A profile that holds `entityId` is read as holding that tenant, and since
 * every save writes what this returns, the next save stores `tenantId` and
 * drops `entityId`. A profile holding both keeps its `tenantId`.
 */
function normalizeProfiles(profiles: Record<string, StoredProfile | undefined>): Record<string, Profile | undefined> {
  // Read as unknown: a hand-edited file can hold anything under a profile name.
  for (const value of Object.values(profiles) as unknown[]) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, 'entityId')) continue;
    const stored = value as StoredProfile;
    // An empty `entityId:` carries nothing, so it is dropped rather than
    // written back as a null tenant.
    if (stored.entityId != null) stored.tenantId ??= stored.entityId;
    delete stored.entityId;
  }
  return profiles;
}

export interface Config {
  activeProfile: string;
  // The value union admits undefined so an index miss is checked, not assumed.
  profiles: Record<string, Profile | undefined>;
}

const CONFIG_DIR = path.join(os.homedir(), '.config', 'gpcn');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.yaml');
const DEFAULT_BASE_URL = 'https://api.gpcn.com/v1';

function ensureConfigDir(): void {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  }
}

export function loadConfig(): Config {
  ensureConfigDir();
  if (!fs.existsSync(CONFIG_FILE)) {
    return { activeProfile: 'default', profiles: { default: {} } };
  }
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  // An empty file holds nothing worth protecting; treat it as a fresh config.
  if (raw.trim().length === 0) {
    return { activeProfile: 'default', profiles: { default: {} } };
  }

  // Parsed as Partial: a YAML file the user edited can be missing anything.
  let parsed: Partial<Config> | undefined;
  try {
    parsed = yamlLoad(raw) as Partial<Config>;
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined || typeof parsed !== 'object') {
    // Refuse rather than default: returning a fresh config here means the next
    // save overwrites the file, silently destroying every stored profile and
    // API key. A corrupt file is the user's to repair or remove.
    printError(`Could not parse ${CONFIG_FILE} — it is not valid YAML.`);
    printError('Fix the file, or delete it to start over. Nothing has been changed.');
    fail();
  }
  return {
    activeProfile: parsed.activeProfile ?? 'default',
    profiles: normalizeProfiles(parsed.profiles ?? {}),
  };
}

export function saveConfig(config: Config): void {
  ensureConfigDir();
  fs.writeFileSync(CONFIG_FILE, yamlDump(config), { encoding: 'utf8', mode: 0o600 });
  // writeFileSync only applies mode on creation; chmod covers pre-existing files.
  // No-op on Windows, where ACLs already restrict the user profile directory.
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch {
    // chmod is a no-op on Windows, where the user profile directory is already
    // ACL-restricted. Not being able to tighten the mode is not fatal.
  }
}

/**
 * An environment variable's value, or undefined when it is set but empty.
 *
 * `??` falls through only on null and undefined, so an exported-but-empty
 * variable counts as a value. `GPCN_PROFILE=` — which is what
 * `GPCN_PROFILE="$SOMETHING"` produces when `SOMETHING` is unset, and what CI
 * gives for a variable that was never populated — therefore selects a profile
 * literally named "", finds nothing behind it, and the CLI reports no API key
 * on a machine where one is plainly configured. The three below it have the
 * same shape and the same problem.
 */
function env(name: string): string | undefined {
  const value = process.env[name];
  return value !== undefined && value.trim() !== '' ? value : undefined;
}

/**
 * Resolves which profile a write should target.
 *
 * The root command and several subcommands both declare `--profile`, and the
 * root one wins the parse, leaving the subcommand's `opts.profile` undefined.
 * The root hook mirrors its value into GPCN_PROFILE, so honor that here —
 * otherwise `config set apiKey <key> --profile lab` silently writes to the
 * active profile instead.
 */
export function resolveProfileName(explicit?: string): string {
  return explicit ?? env('GPCN_PROFILE') ?? loadConfig().activeProfile;
}

/** GPCN_PROFILE as the shell exported it, before the root `--profile` replaced it. */
let shellProfile: string | undefined;

/**
 * Records the shell's GPCN_PROFILE. The root hook calls this before it mirrors
 * `--profile` into the variable, so the value survives the override.
 */
export function captureShellProfile(): void {
  shellProfile = env('GPCN_PROFILE');
}

/**
 * The profile a later command run from the same shell uses: the shell's
 * GPCN_PROFILE when it exported one, otherwise the stored active profile.
 */
export function profileForLaterCommands(): string {
  return shellProfile ?? loadConfig().activeProfile;
}

/** True when the shell exported GPCN_PROFILE, so it, not the stored default, picks later commands' profile. */
export function shellChoosesProfile(): boolean {
  return shellProfile !== undefined;
}

/** The API endpoint a command run under this profile uses. */
export function endpointOf(profile: Profile): string {
  return env('GPCN_BASE_URL') ?? profile.baseUrl ?? DEFAULT_BASE_URL;
}

export function getActiveProfile(): Profile {
  const envApiKey = env('GPCN_API_KEY');
  const envTenantId = env('GPCN_TENANT_ID');
  const envProfile = env('GPCN_PROFILE');

  const config = loadConfig();
  const profileName = envProfile ?? config.activeProfile;
  const profile = config.profiles[profileName] ?? {};

  return {
    apiKey: envApiKey ?? profile.apiKey,
    tenantId: envTenantId ?? profile.tenantId,
    baseUrl: endpointOf(profile),
  };
}

export function setProfileValue(key: keyof Profile, value: string, profileName?: string): void {
  const config = loadConfig();
  const name = profileName ?? config.activeProfile;
  const profile = config.profiles[name] ?? {};
  profile[key] = value;
  config.profiles[name] = profile;
  saveConfig(config);
}

export function setActiveProfile(name: string): void {
  const config = loadConfig();
  config.profiles[name] ??= {};
  config.activeProfile = name;
  saveConfig(config);
}

export function listProfiles(): string[] {
  const config = loadConfig();
  return Object.keys(config.profiles);
}

export function getConfigPath(): string {
  return CONFIG_FILE;
}

export function getDefaultBaseUrl(): string {
  return DEFAULT_BASE_URL;
}
