// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Where a command sends the reader next.
 *
 * It is deliberately sparse. "See also" is hand-written and only where there
 * is a genuine next step — a list of a command's own siblings under every
 * command would be filler, since `list, create, update, delete` is not news to
 * anyone reading `delete --help`.
 */

/**
 * Related commands, as `path` to a list of `[command, why]`.
 *
 * Only where the next step is not obvious from the command's own group. The
 * test for an entry: would someone who just ran this command, successfully, now
 * need the other one? If the honest answer is "they would already know", it
 * does not go in.
 */
export const SEE_ALSO: Readonly<Record<string, readonly (readonly [string, string])[]>> = {
  'vpc create': [
    ['gpcn vpc subnet create', 'a VPC needs a subnet before anything can run in it'],
    ['gpcn dc', 'which data centers offer VPCs, L2 and VPN'],
  ],
  'vpc delete': [['gpcn vpc get', 'see what is still holding the VPC']],
  'vpc subnet create': [
    [
      'gpcn vpc nsg create',
      'without --nsg a subnet is bound to the default group, which admits nothing from outside the VPC unless a VPN tunnel adds its peers',
    ],
    ['gpcn vm create --subnet', 'build a machine on it'],
  ],
  'vpc nsg create': [['gpcn vpc subnet set-nsg', 'a group does nothing until a subnet is bound to it']],
  'vpc nsg rule add': [['gpcn vpc nsg get', 'read the rules back, with the ID of each']],
  'vpc vpn create': [
    ['gpcn vpc vpn gateway create', 'a VPC needs one before its first tunnel'],
    ['gpcn vpc vpn get', 'the parameter sheet for configuring the far side'],
    ['gpcn dc', 'which data centers offer VPN'],
  ],
  'vpc vpn get': [['gpcn vpc vpn reset', 'renegotiate one that is stuck']],
  'vpc vpn gateway create': [['gpcn vpc vpn create', 'build the first tunnel on it once it is ready']],
  'vpc vpn gateway delete': [['gpcn vpc vpn list', 'a remaining tunnel refuses the removal']],
  'vpc public-ip acquire': [['gpcn vpc public-ip attach', 'point it at a machine']],
  'vm create': [
    ['gpcn inventory vm-sizes', 'the sizes and SKU IDs a data center offers'],
    ['gpcn inventory images', 'the images it offers, which differ by data center'],
    ['gpcn ssh-key list', 'the keys a machine can be built with'],
  ],
  'vm get': [['gpcn vm events', 'what has happened to this machine']],
  'vm delete': [['gpcn volume detach', 'an attached volume refuses the delete, so detach it first']],
  'volume create': [['gpcn volume attach', 'a volume does nothing until it is attached']],
  'volume attach': [['gpcn volume available-vms', 'which machines this volume can attach to']],
  'volume delete': [['gpcn volume detach', 'an attached volume cannot be deleted']],
  'ssh-key create': [['gpcn vm create --ssh-key', 'build a machine that trusts it']],
  'auth init': [['gpcn auth whoami', 'confirm which key and tenant you are using']],
  'auth key revoke': [['gpcn auth key status', 'disable a key without destroying it']],
  'user invite': [['gpcn user assign-role', 'grant a role beyond the tenant-viewer an invitation gets by default']],
  'resource-group create': [['gpcn resource-group add-member', 'put the people who should reach the group in it']],
  'job watch': [['gpcn job get', 'read a job once rather than following it']],
  'custom-image upload': [['gpcn custom-image deploy', 'an image is only usable in data centers it is deployed to']],
  'audit-log export create': [['gpcn audit-log export get', 'check it, and download it once it is ready']],
  'vm retry': [['gpcn vm get', 'read the failure reason the create left']],
  'gpu retry': [['gpcn gpu get', 'read the failure reason the create left']],
  'volume retry': [['gpcn volume get', 'read the failure reason the create left']],
  'l2-segment retry': [['gpcn l2-segment get', 'read the failure reason the create left']],
  'custom-image retry': [['gpcn custom-image deployments', 'read the failure reason the deployment left']],
  'vpc retry': [['gpcn vpc get', 'read the failure reason the create left']],
  'vpc subnet retry': [['gpcn vpc subnet list', 'read the failure reason the create left']],
  'vpc nsg retry': [['gpcn vpc nsg get', 'read the failure reason the create left']],
  'vpc public-ip retry': [['gpcn vpc public-ip list', 'read the failure reason the create left']],
  'vpc vpn retry': [['gpcn vpc vpn get', 'read the failure reason the create left']],
  'vpc vpn gateway retry': [['gpcn vpc vpn gateway get', 'read the failure reason the create left']],
};

/** The related commands for a path, or an empty list. */
export function seeAlsoFor(path: string): readonly (readonly [string, string])[] {
  return SEE_ALSO[path] ?? [];
}
