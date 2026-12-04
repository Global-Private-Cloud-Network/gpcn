// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * What each positional argument means, keyed by the name it is declared under.
 *
 * An argument declared without a description makes `--help` render a bare
 * `<vm>` and leaves the reader to infer what it accepts. The thing they are
 * most likely to get wrong is also the thing a bare name does not say: most of
 * these take a NAME as readily as an ID, and that is not something anyone
 * assumes about a cloud CLI.
 *
 * Keyed by name rather than written per command because the same noun means the
 * same thing everywhere: `<vm>` and `<vpc>` each appear in many commands, and a
 * short list of names covers every argument. Where one genuinely differs, `OVERRIDES` takes the command's
 * full path and wins.
 *
 * The coverage test refuses an argument with no entry, so a new command cannot
 * reintroduce a bare one.
 */

/**
 * The sentence shared by arguments whose resolver accepts a partial name.
 *
 * A UUID is passed straight through. Anything else is matched against the
 * listing: an exact name wins, ignoring case, and failing that a name that
 * contains what was typed is used when exactly one does. Several matches are
 * refused with the candidates rather than resolved to an arbitrary one.
 *
 * The partial step is `resolveId` (lib/resolve.ts) and the group, user, role and
 * API-key resolvers, which is most of them. Saying "matched exactly" here would
 * tell the reader that `vm delete app` could not reach `app-01`, and it can.
 */
const resolved = (thing: string): string =>
  `${thing}, by name or ID. An exact name wins, ignoring case, and otherwise a name containing what you type is used when only one does. Several matches are refused with the candidates`;

/**
 * The same sentence for the two resolvers that really are exact.
 *
 * `resolveNsgId` (lib/vpc.ts) and `resolveVpnConnectionId` (lib/vpn.ts) compare
 * the whole name and nothing else, so for these the stronger promise is true.
 */
const resolvedExact = (thing: string): string =>
  `${thing}, by name or ID. A name is matched exactly, ignoring case, and an ambiguous one is refused with the candidates`;

/** For arguments that are an ID only, because the thing carries no name. */
const idOnly = (thing: string, why: string): string => `${thing} ID. ${why}`;

export const ARGUMENT_GLOSSARY: Readonly<Record<string, string | undefined>> = {
  vm: resolved('Virtual machine'),
  gpu: resolved('GPU virtual machine'),
  vpc: resolved('VPC'),
  volume: resolved('Volume'),
  nsg: resolvedExact('Security group, within the VPC named before it'),
  subnet: resolved('Subnet, within the VPC named before it'),
  connection: resolvedExact('VPN connection, within the VPC named before it'),
  segment: resolved('L2 segment'),
  image: resolved('Custom image'),
  key: `API key, by name or ID. An exact name wins, and otherwise a name containing what you type, or the key's leading characters, when only one matches`,
  group: resolved('Resource group'),
  role: resolved('Role'),
  user: `User, by email address or ID. An exact address wins, ignoring case, and otherwise an address containing what you type when only one does. Users are not matched by name`,
  address: `Public IP address or its ID. The address itself is usually easier to read off a listing`,
  tenant: idOnly('Tenant', 'The customer API exposes no cross-tenant listing, so there is no name to resolve'),
  email: `Email address. It is the user's login, and invitations are sent to it`,
  name: `Profile name, as it appears in 'gpcn config profile list'. Local to this machine and never sent anywhere`,
  value: `The value to store. Quote it if it contains spaces`,
  file: `Path to a file on this machine`,
  'job-id': idOnly('Job', 'Jobs carry no name. Every async command prints the ID it started'),
  'rule-id': idOnly('Rule', "Rules carry no name. 'gpcn vpc nsg get' lists the ID of each"),
  'event-id': idOnly('Audit event', 'Events carry no name'),
  'export-id': idOnly('Audit export', "Exports carry no name. 'gpcn audit-log export list' lists them"),
};

/** For a command that takes several users at once. */
const REPEATABLE_USERS = `Users to act on, by email address or ID. Repeatable, and all are resolved before anything changes`;

/** For a command that takes several custom images at once. */
const REPEATABLE_IMAGES = `Custom images to act on, by name or ID. Repeatable, and all are resolved before anything changes`;

/**
 * Where a shared noun means something different under one command.
 *
 * Keyed by the full path so it reads as the command a user types. `<key>` is
 * the reason this exists: it is an API key under `auth`, a setting name under
 * `config set`, and an SSH key under four `ssh-key` commands, so a shared
 * sentence tells five commands they take an API key when they do not.
 */
const OVERRIDES: Readonly<Record<string, Readonly<Record<string, string | undefined>> | undefined>> = {
  // These take several at once and resolve every one before the first change,
  // which the shared singular sentence does not say.
  'user delete': { user: REPEATABLE_USERS },
  'user resend-invite': { user: REPEATABLE_USERS },
  'user assign-role': { user: REPEATABLE_USERS },
  'user assign-resource-group': { user: REPEATABLE_USERS },
  'custom-image update': { image: REPEATABLE_IMAGES },
  'custom-image delete': { image: REPEATABLE_IMAGES },
  'config set': { key: 'Setting to change: apiKey, tenantId or baseUrl' },
  'ssh-key get': { key: resolved('SSH key') },
  'ssh-key rename': { key: resolved('SSH key') },
  'ssh-key set-default': { key: resolved('SSH key') },
  'ssh-key delete': { key: resolved('SSH key') },
};

/** The description for one argument of one command, or undefined when none is written. */
export function describeArgument(path: string, argumentName: string): string | undefined {
  return OVERRIDES[path]?.[argumentName] ?? ARGUMENT_GLOSSARY[argumentName];
}
