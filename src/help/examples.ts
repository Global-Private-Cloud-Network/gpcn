// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import type { Command } from 'commander';
import { type HelpExample, ROOT_EXAMPLES } from './helpExamples.js';
import { usageHintFor } from './usageHint.js';
import { formatHelp, rememberExamples, rememberPath } from './helpLayout.js';
import { describeArgument } from './argumentGlossary.js';

/**
 * A worked example for every command that takes something.
 *
 * A refusal says what is missing but not how to format the call.
 * `vm attach-network` is the clearest case — four interrelated options,
 * exactly one of which is wanted, and refusing with "pass exactly one of ..."
 * tells you nothing about what a correct line looks like.
 *
 * Kept as data, keyed by the command path without the leading `gpcn`, for the
 * same reason `ROOT_EXAMPLES` is: `examples.test.ts` resolves every one of
 * them against the real command tree, so an example that names a flag which
 * has been renamed or removed fails the build rather than misleading someone.
 * The same test holds the coverage rule, so a new command cannot quietly ship
 * without an example.
 *
 * Values are consistent throughout and deliberately concrete — `app-01`,
 * `CHI-1`, `prod-vpc` — because a placeholder like `<name>` only repeats the
 * usage line. Where a command accepts a name or an ID, the example uses a
 * name: that it resolves names at all is the part people do not expect.
 */
export const COMMAND_EXAMPLES: Record<string, HelpExample[] | undefined> = {
  auth: [
    {
      lines: ['gpcn auth init'],
      description: 'Store an API key in the active profile',
    },
    {
      lines: ['gpcn auth whoami'],
      description: 'Show who the key authenticates as',
    },
    {
      lines: ['gpcn auth key create --name ci-runner --role tenant-power-user --save-to ci'],
      description: 'Issue a key for automation and store it in a profile',
    },
  ],
  tenant: [
    {
      lines: ['gpcn tenant get'],
      description: 'Show the active tenant',
    },
    {
      lines: ['gpcn tenant use 11111111-2222-3333-4444-555555555555'],
      description: 'Switch the active tenant',
    },
  ],
  config: [
    {
      lines: ['gpcn config show'],
      description: 'Show the active profile and where it is stored',
    },
    {
      lines: ['gpcn config profile create staging'],
      description: 'Add a profile',
    },
    {
      lines: ['gpcn config set baseUrl https://api.example.com/v1'],
      description: 'Point a profile at an API',
    },
  ],
  'auth key': [
    {
      lines: ['gpcn auth key list'],
      description: 'List the API keys for your tenant',
    },
    {
      lines: ['gpcn auth key create --name ci-runner --role tenant-power-user --save-to ci'],
      description: 'Issue a key for automation and store it in a profile',
    },
  ],
  'auth key create': [
    {
      lines: ['gpcn auth key create --name ci-runner --role tenant-power-user --expires-in 90 --save-to ci'],
      description: 'Issue a key that expires',
    },
    {
      lines: ['gpcn auth key create --name laptop --save-to work'],
      description: 'Issue one and store it in a profile',
    },
  ],
  'auth key rotate': [
    {
      lines: ['gpcn auth key rotate ci-runner --save-to work'],
      description: 'Replace a key and keep the profile working',
    },
  ],
  'auth key revoke': [
    {
      lines: ['gpcn auth key revoke ci-runner --yes'],
      description: 'Revoke a key without being asked to confirm',
    },
  ],
  'auth key status': [
    {
      lines: ['gpcn auth key status ci-runner --disable'],
      description: 'Suspend a key without revoking it',
    },
  ],
  'auth init': [
    {
      lines: ['gpcn auth init --profile staging'],
      description: 'Store a key in a named profile',
    },
  ],
  'tenant use': [
    {
      lines: ['gpcn tenant use 11111111-2222-3333-4444-555555555555'],
      description: 'Make this tenant the active one',
    },
  ],
  'config profile use': [
    {
      lines: ['gpcn config profile use staging'],
      description: 'Switch profile',
    },
  ],
  'config profile create': [
    {
      lines: ['gpcn config profile create staging'],
      description: 'Add an empty profile, then run auth init for it',
    },
  ],
  'config profile delete': [
    {
      lines: ['gpcn config profile delete staging --yes'],
      description: 'Remove a profile and its stored key from this machine',
    },
  ],
  'config set': [
    {
      lines: ['gpcn config set baseUrl https://api.example.com/v1'],
      description: 'Point the active profile at an API',
    },
    {
      lines: ['gpcn config set tenantId 11111111-2222-3333-4444-555555555555 --profile staging'],
      description: 'Set a value on another profile',
    },
  ],
  vm: [
    {
      lines: ['gpcn vm list --datacenter CHI-1'],
      description: 'List the VMs in one data center',
    },
    {
      lines: [
        'gpcn vm create --name app-01 --datacenter CHI-1',
        '--image "Ubuntu 24.04 LTS" --size vm-gen-small-1',
        '--subnet web --vpc prod-vpc --ssh-key my-key --wait',
      ],
      description: 'Create one and wait until it runs',
    },
    {
      lines: ['gpcn vm console app-01 --open'],
      description: 'Open its console in the browser',
    },
  ],
  'vm list': [
    {
      lines: ['gpcn vm list --datacenter CHI-1 --all'],
      description: 'Every VM in one data center',
    },
    {
      lines: ['gpcn vm list --vpc prod-vpc'],
      description: 'Only the VMs on one VPC',
    },
  ],
  'vm get': [
    {
      lines: ['gpcn vm get app-01'],
      description: 'By name, or by ID',
    },
  ],
  'vm update': [
    {
      lines: ['gpcn vm update app-01 --name web-01'],
      description: 'Rename it',
    },
    {
      lines: ['gpcn vm update app-01 --ssh-key none'],
      description: 'Detach the SSH key it was built with',
    },
  ],
  'vm create': [
    {
      lines: [
        'gpcn vm create --name app-01 --datacenter CHI-1',
        '--image "Ubuntu 24.04 LTS" --size vm-gen-small-1',
        '--subnet web --vpc prod-vpc --ssh-key my-key',
        '--public-ip --wait',
      ],
      description: 'On a VPC subnet, with a new public address',
    },
    {
      lines: [
        'gpcn vm create --name web --datacenter CHI-1',
        '--image "Ubuntu 24.04 LTS" --size vm-gen-small-1',
        '--subnet web --vpc prod-vpc --ssh-key my-key --count 3',
      ],
      description: 'Three at once, named web-1 to web-3',
    },
    {
      lines: [
        'gpcn vm create --name app-01 --datacenter CHI-1',
        '--image "Ubuntu 24.04 LTS" --size vm-gen-small-1',
        '--subnet web --vpc prod-vpc --password',
      ],
      description: 'A root password, prompted for without echo. --password-file reads one from a file',
    },
  ],
  'vm retry': [
    {
      lines: ['gpcn vm retry app-01 --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vm start': [
    {
      lines: ['gpcn vm start app-01'],
      description: 'One VM',
    },
    {
      lines: ['gpcn vm start web-1 web-2 web-3'],
      description: 'Several at once',
    },
    {
      lines: ['gpcn vm start app-01 --wait'],
      description: 'Wait until it is Running, before acting on it',
    },
  ],
  'vm stop': [
    {
      lines: ['gpcn vm stop app-01'],
      description: 'One VM',
    },
    {
      lines: ['gpcn vm stop web-1 web-2 web-3'],
      description: 'Several at once',
    },
    {
      lines: ['gpcn vm stop app-01 --wait'],
      description: 'Wait until it is really off, not just asked to stop',
    },
  ],
  'vm restart': [
    {
      lines: ['gpcn vm restart app-01'],
      description: 'One VM',
    },
    {
      lines: ['gpcn vm restart web-1 web-2'],
      description: 'Several at once',
    },
    {
      lines: ['gpcn vm restart app-01 --wait --timeout 900'],
      description: 'Wait for it to go down and come back up',
    },
  ],
  'vm resize': [
    {
      lines: ['gpcn vm resize app-01 --size vm-gen-medium-1 --wait'],
      description: 'Change its size and wait',
    },
  ],
  'vm delete': [
    {
      lines: ['gpcn vm delete app-01 --yes --wait'],
      description: 'Delete one and wait',
    },
    {
      lines: ['gpcn vm delete web-1 web-2 --release-public-ips --yes'],
      description: 'Delete several and give their addresses back',
    },
  ],
  'vm rescue-status': [
    {
      lines: ['gpcn vm rescue-status app-01'],
      description: 'Whether it is in rescue mode',
    },
  ],
  'vm rescue': [
    {
      lines: ['gpcn vm rescue app-01 --image "openSUSE Leap 16.0" --yes --wait'],
      description: 'Boot it from a rescue image',
    },
  ],
  'vm unrescue': [
    {
      lines: ['gpcn vm unrescue app-01 --yes --wait'],
      description: 'Boot it back from its own disk',
    },
  ],
  'vm console': [
    {
      lines: ['gpcn vm console app-01 --open'],
      description: 'Open the console in the browser',
    },
    {
      lines: ['gpcn vm console app-01'],
      description: 'Print the console URL instead',
    },
  ],
  'vm attach-network': [
    {
      lines: ['gpcn vm attach-network app-01 --subnet web --vpc prod-vpc --wait'],
      description: 'Onto a VPC subnet',
    },
    {
      lines: ['gpcn vm attach-network app-01 --l2-segment lab --wait'],
      description: 'Onto an L2 segment',
    },
  ],
  'vm detach-network': [
    {
      lines: ['gpcn vm detach-network app-01 --nic 2 --release-public-ips --yes'],
      description: 'Remove an interface and release its address',
    },
  ],
  'vm nic': [
    {
      lines: ['gpcn vm nic app-01 --nic 1'],
      description: 'Show one interface',
    },
  ],
  'vm set-primary-nic': [
    {
      lines: ['gpcn vm set-primary-nic app-01 --nic 2'],
      description: 'Make an interface the primary',
    },
  ],
  'vm events': [
    {
      lines: ['gpcn vm events app-01 --limit 20'],
      description: 'The last 20 things done to it',
    },
  ],
  gpu: [
    {
      lines: ['gpcn gpu inventory --datacenter DES-1'],
      description: 'See what is available where',
    },
    {
      lines: [
        'gpcn gpu create --name trainer --datacenter DES-1',
        '--series nvidia-rtx_a6000-series --gpu-count 1',
        '--ssh-key my-key --wait',
      ],
      description: 'Order one and wait',
    },
  ],
  vpc: [
    {
      lines: ['gpcn vpc create --name prod-vpc --cidr 10.20.0.0/16 --datacenter CHI-1'],
      description: 'Create a VPC in one data center',
    },
    {
      lines: ['gpcn vpc subnet create prod-vpc --name web --prefix 24 --wait'],
      description: 'Add a subnet to it',
    },
    {
      lines: ['gpcn vpc nsg create prod-vpc --name web-sg --rule "ingress tcp 443 0.0.0.0/0"'],
      description: 'Add a security group that admits HTTPS',
    },
  ],
  'vpc subnet': [
    {
      lines: ['gpcn vpc subnet create prod-vpc --name web --prefix 24 --wait'],
      description: 'Let the platform pick the block',
    },
    {
      lines: ['gpcn vpc subnet list prod-vpc'],
      description: 'What is already there',
    },
  ],
  'vpc nsg': [
    {
      lines: ['gpcn vpc nsg create prod-vpc --name web-sg --rule "ingress tcp 443 0.0.0.0/0"'],
      description: 'Create a group with a rule in place',
    },
    {
      lines: ['gpcn vpc nsg get prod-vpc web-sg'],
      description: 'Show a group and its rules',
    },
  ],
  'vpc nsg rule': [
    {
      lines: ['gpcn vpc nsg rule add prod-vpc web-sg --protocol tcp --port 22 --cidr 203.0.113.7/32'],
      description: 'Allow SSH from one address',
    },
    {
      lines: ['gpcn vpc nsg rule remove prod-vpc web-sg 22222222-3333-4444-5555-666666666666'],
      description: 'Take a rule away',
    },
  ],
  'vpc public-ip': [
    {
      lines: ['gpcn vpc public-ip acquire prod-vpc --wait'],
      description: 'Take an address into the VPC',
    },
    {
      lines: ['gpcn vpc public-ip attach prod-vpc 198.51.100.4 --vm app-01 --wait'],
      description: 'Point it at a machine',
    },
  ],
  'gpu inventory': [
    {
      lines: ['gpcn gpu inventory --datacenter DES-1'],
      description: 'What one data center offers',
    },
  ],
  'gpu list': [
    {
      lines: ['gpcn gpu list --all'],
      description: 'Every GPU machine you have',
    },
  ],
  'gpu get': [
    {
      lines: ['gpcn gpu get trainer'],
      description: 'By name, or by ID',
    },
  ],
  'gpu update': [
    {
      lines: ['gpcn gpu update trainer --name trainer-01'],
      description: 'Rename it',
    },
  ],
  'gpu create': [
    {
      lines: [
        'gpcn gpu create --name trainer --datacenter DES-1',
        '--series nvidia-rtx_a6000-series --gpu-count 1',
        '--ssh-key my-key --wait',
      ],
      description: 'One card, waiting until it is ready',
    },
    {
      lines: [
        'gpcn gpu create --name trainer --datacenter KAN-1',
        '--series nvidia-rtx_a6000-series --gpu-count 4',
        '--ssh-key my-key --sku-code gpu_4x_a6000_low_ram',
      ],
      description: 'Four cards, naming the exact configuration',
    },
    {
      lines: [
        'gpcn gpu create --name trainer --datacenter DES-1',
        '--series nvidia-rtx_a6000-series --gpu-count 1',
        '--ssh-key my-key --image "Ubuntu 22.04"',
      ],
      description: 'Ubuntu 22.04 instead of the default 24.04',
    },
  ],
  'gpu retry': [
    {
      lines: ['gpcn gpu retry gpu-01 --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'gpu start': [
    {
      lines: ['gpcn gpu start trainer'],
      description: 'One machine',
    },
  ],
  'gpu stop': [
    {
      lines: ['gpcn gpu stop trainer'],
      description: 'One machine',
    },
  ],
  'gpu reset': [
    {
      lines: ['gpcn gpu reset trainer'],
      description: 'Hard restart',
    },
  ],
  'gpu delete': [
    {
      lines: ['gpcn gpu delete trainer --yes --wait'],
      description: 'Delete one and wait',
    },
  ],
  'gpu events': [
    {
      lines: ['gpcn gpu events trainer --limit 20'],
      description: 'The last 20 things done to it',
    },
  ],
  'vpc list': [
    {
      lines: ['gpcn vpc list --datacenter CHI-1'],
      description: 'The VPCs in one data center',
    },
  ],
  'vpc get': [
    {
      lines: ['gpcn vpc get prod-vpc'],
      description: 'Its data center, status, egress address and resolvers',
    },
  ],
  'vpc create': [
    {
      lines: ['gpcn vpc create --name prod-vpc --cidr 10.20.0.0/16 --datacenter CHI-1'],
      description: 'A VPC lives in exactly one data center',
    },
  ],
  'vpc retry': [
    {
      lines: ['gpcn vpc retry prod-vpc --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vpc update': [
    {
      lines: ['gpcn vpc update prod-vpc --description "Production"'],
      description: 'Change its description',
    },
  ],
  'vpc delete': [
    {
      lines: ['gpcn vpc delete prod-vpc --yes --wait'],
      description: 'Empty it first: machines, subnets, then groups',
    },
  ],
  'vpc subnet list': [
    {
      lines: ['gpcn vpc subnet list prod-vpc'],
      description: 'The subnets of one VPC',
    },
  ],
  'vpc subnet create': [
    {
      lines: ['gpcn vpc subnet create prod-vpc --name web --prefix 24 --nsg web-sg --wait'],
      description: 'Pick the size and let the platform choose the block',
    },
    {
      lines: ['gpcn vpc subnet create prod-vpc --name web --cidr 10.20.4.0/24 --wait'],
      description: 'Or name the exact block',
    },
  ],
  'vpc subnet retry': [
    {
      lines: ['gpcn vpc subnet retry prod-vpc web --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vpc subnet update': [
    {
      lines: ['gpcn vpc subnet update prod-vpc web --name frontend'],
      description: 'Rename it',
    },
  ],
  'vpc subnet delete': [
    {
      lines: ['gpcn vpc subnet delete prod-vpc web --yes --wait'],
      description: 'Nothing may still be attached to it',
    },
  ],
  'vpc subnet interfaces': [
    {
      lines: ['gpcn vpc subnet interfaces prod-vpc web'],
      description: 'What is attached to the subnet',
    },
  ],
  'vpc subnet set-nsg': [
    {
      lines: ['gpcn vpc subnet set-nsg prod-vpc web --nsg web-sg --wait'],
      description: 'Machines already on it move to the new group',
    },
  ],
  'vpc nsg list': [
    {
      lines: ['gpcn vpc nsg list prod-vpc'],
      description: 'The security groups of one VPC',
    },
  ],
  'vpc nsg get': [
    {
      lines: ['gpcn vpc nsg get prod-vpc web-sg'],
      description: 'The group and every rule in it',
    },
  ],
  'vpc nsg create': [
    {
      lines: ['gpcn vpc nsg create prod-vpc --name web-sg --rule "ingress tcp 443 0.0.0.0/0"'],
      description: 'With a rule already in place',
    },
    {
      lines: [
        'gpcn vpc nsg create prod-vpc --name web-sg',
        '--rule "ingress tcp 443 0.0.0.0/0"',
        '--rule "ingress tcp 22 203.0.113.7/32" --wait',
      ],
      description: 'Repeat --rule for each one',
    },
    {
      lines: ['gpcn vpc nsg create prod-vpc --name web-sg --rules-file rules.json'],
      description: 'Or take them all from a file',
    },
  ],
  'vpc nsg retry': [
    {
      lines: ['gpcn vpc nsg retry prod-vpc web-sg --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vpc nsg update': [
    {
      lines: ['gpcn vpc nsg update prod-vpc web-sg --name frontend-sg'],
      description: 'Rename it',
    },
  ],
  'vpc nsg delete': [
    {
      lines: ['gpcn vpc nsg delete prod-vpc web-sg --yes --wait'],
      description: 'No subnet may still be bound to it',
    },
  ],
  'vpc nsg rule add': [
    {
      lines: ['gpcn vpc nsg rule add prod-vpc web-sg --protocol tcp --port 22 --cidr 203.0.113.7/32'],
      description: 'SSH from one address',
    },
    {
      lines: [
        'gpcn vpc nsg rule add prod-vpc web-sg --protocol tcp',
        '--port 8000-8100 --cidr 10.20.0.0/16 --direction egress',
      ],
      description: 'A port range, outbound',
    },
  ],
  'vpc nsg rule remove': [
    {
      lines: ['gpcn vpc nsg rule remove prod-vpc web-sg 22222222-3333-4444-5555-666666666666'],
      description: 'Rule IDs come from nsg get',
    },
  ],
  'vpc nsg rule set': [
    {
      lines: ['gpcn vpc nsg rule set prod-vpc web-sg --file rules.json --yes'],
      description: 'Replaces every rule: anything left out is removed',
    },
  ],
  volume: [
    {
      lines: ['gpcn volume create --name data --datacenter CHI-1 --size 256 --wait'],
      description: 'Create a volume',
    },
    {
      lines: ['gpcn volume attach data --vm app-01 --wait'],
      description: 'Attach it to a machine',
    },
  ],
  'resource-group': [
    {
      lines: ['gpcn resource-group create --name platform-team'],
      description: 'Create a resource group',
    },
    {
      lines: ['gpcn resource-group add-member platform-team --user someone@example.com'],
      description: 'Put a user in it',
    },
  ],
  'custom-image': [
    {
      lines: ['gpcn custom-image upload ./disk.iso --name "Alpine 3.20"'],
      description: 'Upload an image and stage it',
    },
    {
      lines: ['gpcn custom-image deploy "Alpine 3.20" --datacenter CHI-1 --wait'],
      description: 'Make it available in a data center',
    },
  ],
  role: [
    {
      lines: ['gpcn role list --assignable'],
      description: 'The roles you can hand out',
    },
    {
      lines: ['gpcn role get tenant-power-user'],
      description: 'What a role actually grants',
    },
  ],
  'audit-log': [
    {
      lines: ['gpcn audit-log events --category rbac --after 2026-09-01'],
      description: 'What changed, and who changed it',
    },
    {
      lines: ['gpcn audit-log events --actor someone@example.com --all'],
      description: 'Everything one person did',
    },
  ],
  user: [
    {
      lines: ['gpcn user invite --email someone@example.com --first-name Sam --last-name Lee'],
      description: 'Invite someone',
    },
    {
      lines: ['gpcn user assign-role someone@example.com --role tenant-power-user'],
      description: 'Give them a role',
    },
  ],
  job: [
    {
      lines: ['gpcn job watch 33333333-4444-5555-6666-777777777777'],
      description: 'Follow an async job to the end',
    },
  ],
  'ssh-key': [
    {
      lines: ['gpcn ssh-key create --name my-key --public-key-file ~/.ssh/id_ed25519.pub'],
      description: 'Upload a key you already have',
    },
  ],
  inventory: [
    {
      lines: ['gpcn inventory vm-sizes --datacenter CHI-1'],
      description: 'The sizes you can build in a data center',
    },
  ],
  metrics: [
    {
      lines: ['gpcn metrics usage --month 2026-09'],
      description: 'Usage for one month',
    },
  ],
  'vpc public-ip list': [
    {
      lines: ['gpcn vpc public-ip list prod-vpc --held'],
      description: 'Only the addresses not attached to anything',
    },
  ],
  'vpc public-ip acquire': [
    {
      lines: ['gpcn vpc public-ip acquire prod-vpc --wait'],
      description: 'Takes an address in the VPC data center',
    },
  ],
  'vpc public-ip retry': [
    {
      lines: ['gpcn vpc public-ip retry prod-vpc 44444444-5555-6666-7777-888888888888 --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vpc public-ip attach': [
    {
      lines: ['gpcn vpc public-ip attach prod-vpc 198.51.100.4 --vm app-01 --wait'],
      description: 'Point an address at a machine',
    },
  ],
  'vpc public-ip detach': [
    {
      lines: ['gpcn vpc public-ip detach prod-vpc 198.51.100.4 --wait'],
      description: 'Keep the address, take it off the machine',
    },
  ],
  'vpc public-ip release': [
    {
      lines: ['gpcn vpc public-ip release prod-vpc 198.51.100.4 --yes --wait'],
      description: 'Give it back for good',
    },
  ],
  'vpc vpn': [
    {
      lines: ['gpcn vpc vpn gateway create prod-vpc --wait'],
      description: 'First, the gateway every tunnel of the VPC terminates on',
    },
    {
      lines: [
        'gpcn vpc vpn create prod-vpc --name hq --peer-address 203.0.113.7',
        '--peer-cidr 192.168.10.0/24 --generate-psk --wait',
      ],
      description: 'Build a tunnel to your own network',
    },
    {
      lines: ['gpcn vpc vpn get prod-vpc hq'],
      description: 'Then read the sheet and configure the far side from it',
    },
  ],
  'vpc vpn gateway': [
    {
      lines: ['gpcn vpc vpn gateway create prod-vpc --wait'],
      description: 'Create it and print the address peers dial',
    },
    {
      lines: ['gpcn vpc vpn gateway get prod-vpc'],
      description: 'Its state and that address, any time after',
    },
  ],
  'vpc vpn gateway get': [
    {
      lines: ['gpcn vpc vpn gateway get prod-vpc'],
      description: 'The gateway, its state and the address peers dial',
    },
  ],
  'vpc vpn gateway create': [
    {
      lines: ['gpcn vpc vpn gateway create prod-vpc --wait'],
      description: 'Create it and wait, so the address is printed',
    },
  ],
  'vpc vpn gateway retry': [
    {
      lines: ['gpcn vpc vpn gateway retry prod-vpc --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vpc vpn gateway delete': [
    {
      lines: ['gpcn vpc vpn gateway delete prod-vpc --yes --wait'],
      description: 'Remove it once the VPC holds no tunnel',
    },
  ],
  'vpc vpn list': [
    {
      lines: ['gpcn vpc vpn list prod-vpc'],
      description: 'Every tunnel on the VPC, with the state of each',
    },
    {
      lines: ['gpcn vpc vpn list prod-vpc --state error'],
      description: 'Only the ones that need attention',
    },
  ],
  'vpc vpn get': [
    {
      lines: ['gpcn vpc vpn get prod-vpc hq'],
      description: 'The tunnel, and the parameter sheet for your own device',
    },
  ],
  'vpc vpn create': [
    {
      lines: [
        'gpcn vpc vpn create prod-vpc --name hq --peer-address 203.0.113.7',
        '--peer-cidr 192.168.10.0/24 --generate-psk --wait',
      ],
      description: 'The key is printed once and never again, so save it',
    },
    {
      lines: [
        'gpcn vpc vpn create prod-vpc --name branch --peer-address 203.0.113.9',
        '--peer-cidr 192.168.20.0/24 --peer-cidr 192.168.21.0/24 --psk',
      ],
      description: 'Repeat --peer-cidr per network; bare --psk prompts instead of using shell history',
    },
    {
      lines: [
        'gpcn vpc vpn create prod-vpc --name legacy --peer-address 203.0.113.11',
        '--peer-cidr 10.50.0.0/16 --ike-version v1 --dh-group 2 --psk-file psk.txt',
      ],
      description: 'Older appliances may need v1 and a weaker group',
    },
  ],
  'vpc vpn update': [
    {
      lines: ['gpcn vpc vpn update prod-vpc hq --generate-psk --wait'],
      description: 'Rotate the key. The tunnel drops until the far side is changed too',
    },
    {
      lines: ['gpcn vpc vpn update prod-vpc hq --peer-cidr 192.168.10.0/24 --peer-cidr 192.168.11.0/24'],
      description: '--peer-cidr replaces the whole list, so name every network you still want',
    },
    {
      lines: ['gpcn vpc vpn update prod-vpc hq --name head-office'],
      description: 'A rename on a healthy connection does not interrupt traffic',
    },
  ],
  'vpc vpn reset': [
    {
      lines: ['gpcn vpc vpn reset prod-vpc hq --wait'],
      description: 'Renegotiate a tunnel stuck in error or disconnected',
    },
  ],
  'vpc vpn retry': [
    {
      lines: ['gpcn vpc vpn retry prod-vpc hq --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'vpc vpn delete': [
    {
      lines: ['gpcn vpc vpn delete prod-vpc hq --yes --wait'],
      description: 'The far side keeps its config and will keep dialing',
    },
  ],
  'l2-segment': [
    {
      lines: ['gpcn l2 create --name lab --datacenter CHI-1 --wait'],
      description: 'Create a segment',
    },
    {
      lines: ['gpcn l2 interfaces lab'],
      description: 'See what is attached',
    },
  ],
  'l2-segment list': [
    {
      lines: ['gpcn l2-segment list --datacenter CHI-1'],
      description: 'The segments in one data center',
    },
  ],
  'l2-segment get': [
    {
      lines: ['gpcn l2-segment get lab'],
      description: 'By name, or by ID',
    },
  ],
  'l2-segment create': [
    {
      lines: ['gpcn l2-segment create --name lab --datacenter CHI-1 --wait'],
      description: 'A segment carries no addresses of its own',
    },
  ],
  'l2-segment retry': [
    {
      lines: ['gpcn l2-segment retry lab --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'l2-segment update': [
    {
      lines: ['gpcn l2-segment update lab --name lab-2'],
      description: 'Rename it',
    },
  ],
  'l2-segment delete': [
    {
      lines: ['gpcn l2-segment delete lab --yes --wait'],
      description: 'Nothing may still be attached',
    },
  ],
  'l2-segment interfaces': [
    {
      lines: ['gpcn l2-segment interfaces lab'],
      description: 'What is attached, with each MAC address',
    },
  ],
  'volume list': [
    {
      lines: ['gpcn volume list --datacenter CHI-1 --all'],
      description: 'Every volume in one data center',
    },
  ],
  'volume get': [
    {
      lines: ['gpcn volume get data'],
      description: 'By name, or by ID',
    },
  ],
  'volume create': [
    {
      lines: ['gpcn volume create --name data --datacenter CHI-1 --size 256 --wait'],
      description: 'Create one and wait',
    },
    {
      lines: [
        'gpcn volume create --name data --datacenter CHI-1 --size 256',
        '--type vol-add-nvme --wait --output json',
      ],
      description: 'Capture the new ID for a script. --type settles a size offered in more than one type',
    },
  ],
  'volume retry': [
    {
      lines: ['gpcn volume retry data --wait'],
      description: 'Re-run a failed create and wait',
    },
  ],
  'volume resize': [
    {
      lines: ['gpcn volume resize data --size 512 --wait'],
      description: 'Volumes grow, they do not shrink',
    },
  ],
  'volume delete': [
    {
      lines: ['gpcn volume delete data --yes --wait'],
      description: 'Detach it first',
    },
  ],
  'volume attach': [
    {
      lines: ['gpcn volume attach data --vm app-01 --wait'],
      description: 'Attach to a machine in the same data center',
    },
  ],
  'volume detach': [
    {
      lines: ['gpcn volume detach data --yes --wait'],
      description: 'Unmount it in the guest first',
    },
  ],
  'volume available-vms': [
    {
      lines: ['gpcn volume available-vms data'],
      description: 'What this volume could attach to',
    },
  ],
  'volume events': [
    {
      lines: ['gpcn volume events data --limit 20'],
      description: 'The last 20 things done to it',
    },
  ],
  'resource-group list': [
    {
      lines: ['gpcn resource-group list --all'],
      description: 'Every resource group',
    },
  ],
  'resource-group get': [
    {
      lines: ['gpcn resource-group get platform-team'],
      description: 'Its members and what it holds',
    },
  ],
  'resource-group create': [
    {
      lines: ['gpcn resource-group create --name platform-team --description "Platform engineering"'],
      description: 'Create one',
    },
    {
      lines: ['gpcn resource-group create --name platform-team --output json'],
      description: 'Capture the new ID for a script',
    },
  ],
  'resource-group update': [
    {
      lines: ['gpcn resource-group update platform-team --name platform'],
      description: 'Rename it',
    },
  ],
  'resource-group delete': [
    {
      lines: ['gpcn resource-group delete platform-team --yes'],
      description: 'Delete one',
    },
  ],
  'resource-group add-member': [
    {
      lines: ['gpcn resource-group add-member platform-team --user someone@example.com'],
      description: 'Add a user',
    },
  ],
  'resource-group remove-member': [
    {
      lines: ['gpcn resource-group remove-member platform-team --user someone@example.com --yes'],
      description: 'Remove a user',
    },
  ],
  'custom-image list': [
    {
      lines: ['gpcn custom-image list --datacenter CHI-1'],
      description: 'The images available in one data center',
    },
  ],
  'custom-image get': [
    {
      lines: ['gpcn custom-image get "Alpine 3.20"'],
      description: 'By name, or by ID',
    },
  ],
  'custom-image upload': [
    {
      lines: ['gpcn custom-image upload ./disk.iso --name "Alpine 3.20"'],
      description: 'Upload and stage it; the command returns once it is staged',
    },
    {
      lines: ['gpcn custom-image upload ./disk.iso --name "Alpine 3.20" --deploy CHI-1 --wait'],
      description: 'Upload, deploy, and wait for the deployment',
    },
    {
      lines: ['gpcn custom-image upload ./disk.qcow2 --disk-controller sata --network-adapter e1000'],
      description: 'Upload an image that has no VirtIO drivers',
    },
  ],
  'custom-image update': [
    {
      lines: ['gpcn custom-image update "Alpine 3.20" --description "Build 42"'],
      description: 'Change its details',
    },
  ],
  'custom-image delete': [
    {
      lines: ['gpcn custom-image delete "Alpine 3.20" --yes --wait'],
      description: 'Remove it everywhere',
    },
  ],
  'custom-image deploy': [
    {
      lines: ['gpcn custom-image deploy "Alpine 3.20" --datacenter CHI-1 --wait'],
      description: 'Copy it into a data center',
    },
  ],
  'custom-image deployments': [
    {
      lines: ['gpcn custom-image deployments "Alpine 3.20"'],
      description: 'Where it is available',
    },
  ],
  'custom-image retry': [
    {
      lines: ['gpcn custom-image retry "Alpine 3.20" --datacenter CHI-1 --wait'],
      description: 'Re-run a failed deployment and wait',
    },
  ],
  'custom-image undeploy': [
    {
      lines: ['gpcn custom-image undeploy "Alpine 3.20" --datacenter CHI-1 --yes'],
      description: 'Remove it from one data center',
    },
  ],
  'role get': [
    {
      lines: ['gpcn role get tenant-power-user'],
      description: 'Every permission the role grants',
    },
  ],
  'role create': [
    {
      lines: [
        'gpcn role create --name deploy-bot --display-name "Deploy Bot"',
        '--permission vm:read --permission vm:create',
      ],
      description: 'Repeat --permission for each grant',
    },
    {
      lines: ['gpcn role create --name deploy-bot --display-name "Deploy Bot"', '--permission vm:read --output json'],
      description: 'Capture the new ID for a script',
    },
  ],
  'role update': [
    {
      lines: ['gpcn role update deploy-bot --permission vm:read'],
      description: 'Replaces the whole set of permissions',
    },
  ],
  'role delete': [
    {
      lines: ['gpcn role delete deploy-bot --yes'],
      description: 'Everyone still holding it loses it',
    },
  ],
  'audit-log events': [
    {
      lines: ['gpcn audit-log events --category rbac --after 2026-09-01'],
      description: 'Role and permission changes since a date',
    },
    {
      lines: ['gpcn audit-log events --outcome failure --privileged --all'],
      description: 'Every failed privileged action',
    },
  ],
  'audit-log get': [
    {
      lines: ['gpcn audit-log get 55555555-6666-7777-8888-999999999999'],
      description: 'One event in full',
    },
  ],
  // The reading form first, because that is what the description promises and
  // what someone opening the help is nearly always after. A setting form with
  // `--yes` under this description would have anyone copying it to find out the
  // current retention silently shorten it instead — and shortening discards
  // every event older than the new limit, which cannot be undone. `--yes` is
  // left off the second line deliberately: without it the command asks first on
  // a terminal, and off one it refuses and says to re-run with `--yes`.
  'audit-log retention': [
    { lines: ['gpcn audit-log retention'], description: 'How long events are kept' },
    {
      lines: ['gpcn audit-log retention --months 24'],
      description: 'Change it — shortening discards every event older than the new limit, and asks first',
    },
  ],
  'audit-log export create': [
    {
      lines: ['gpcn audit-log export create --start 2026-09-01 --end 2026-09-30 --wait'],
      description: 'A month of events, verified on download',
    },
    {
      lines: ['gpcn audit-log export create --start 2026-09-01 --end 2026-09-30', '--out ./export --output json'],
      description: 'The document lists where each file landed',
    },
  ],
  'audit-log export get': [
    {
      lines: ['gpcn audit-log export get 66666666-7777-8888-9999-aaaaaaaaaaaa --out ./export'],
      description: 'Download a finished export',
    },
  ],
  'user list': [
    {
      lines: ['gpcn user list --invite-status pending'],
      description: 'Who has not accepted yet',
    },
  ],
  'user get': [
    {
      lines: ['gpcn user get someone@example.com'],
      description: 'By email, or by ID',
    },
  ],
  'user me': [
    {
      lines: ['gpcn user me --permissions'],
      description: 'Who you are and what you may do',
    },
  ],
  'user invite': [
    {
      lines: ['gpcn user invite --email someone@example.com', '--first-name Sam --last-name Lee', '--role tenant-user'],
      description: 'Invite someone with a role',
    },
  ],
  'user update': [
    {
      lines: ['gpcn user update someone@example.com --first-name Samantha'],
      description: 'Change their details',
    },
  ],
  'user delete': [
    {
      lines: ['gpcn user delete someone@example.com --yes'],
      description: 'Removing a pending user voids their invitation',
    },
  ],
  'user resend-invite': [
    {
      lines: ['gpcn user resend-invite someone@example.com'],
      description: 'Send the invitation again',
    },
  ],
  'user roles': [
    {
      lines: ['gpcn user roles someone@example.com'],
      description: 'What roles they hold',
    },
  ],
  'user assign-role': [
    {
      lines: ['gpcn user assign-role someone@example.com --role tenant-power-user'],
      description: 'Give a role',
    },
  ],
  'user revoke-role': [
    {
      lines: ['gpcn user revoke-role someone@example.com --role tenant-power-user --yes'],
      description: 'Take one away',
    },
  ],
  'user resource-groups': [
    {
      lines: ['gpcn user resource-groups someone@example.com'],
      description: 'Which groups they belong to',
    },
  ],
  'user assign-resource-group': [
    {
      lines: ['gpcn user assign-resource-group someone@example.com --resource-group platform-team'],
      description: 'Put them in a group',
    },
  ],
  'user password-reset': [
    {
      lines: ['gpcn user password-reset someone@example.com'],
      description: 'Send them a reset link',
    },
  ],
  'job list': [
    {
      lines: ['gpcn job list --live'],
      description: 'Every job that has not ended yet',
    },
    {
      lines: ['gpcn job list --completed-after 2026-11-01 --mine'],
      description: 'Your jobs that ended since a date',
    },
  ],
  'job get': [
    {
      lines: ['gpcn job get 33333333-4444-5555-6666-777777777777'],
      description: 'Where a job has got to',
    },
  ],
  'job wait': [
    {
      lines: ['gpcn job wait 33333333-4444-5555-6666-777777777777 --timeout 600'],
      description: 'Block until it finishes',
    },
  ],
  'job watch': [
    {
      lines: ['gpcn job watch 33333333-4444-5555-6666-777777777777'],
      description: 'Follow its progress, then print the result',
    },
  ],
  'ssh-key list': [
    {
      lines: ['gpcn ssh-key list --all'],
      description: 'Every key in the library',
    },
  ],
  'ssh-key get': [
    {
      lines: ['gpcn ssh-key get my-key'],
      description: 'By name, or by ID',
    },
  ],
  'ssh-key create': [
    {
      lines: ['gpcn ssh-key create --name my-key --public-key-file ~/.ssh/id_ed25519.pub'],
      description: 'Upload a key you already have',
    },
    {
      lines: ['gpcn ssh-key create --name my-key --generate --algorithm ed25519'],
      description: 'Or have one generated for you',
    },
    {
      lines: ['gpcn ssh-key create --name my-key --generate --algorithm ed25519 --output json'],
      description: 'The private key still goes to a file; the JSON names the path, never the key',
    },
    {
      lines: [
        'gpcn ssh-key create --name my-key --generate --algorithm ed25519',
        '--passphrase-file ~/.gpcn-passphrase',
      ],
      description: 'Protect the generated key, with the passphrase kept out of the command line',
    },
  ],
  'ssh-key delete': [
    {
      lines: ['gpcn ssh-key delete my-key --yes'],
      description: 'Remove it from the library',
    },
  ],
  'ssh-key rename': [
    {
      lines: ['gpcn ssh-key rename my-key --name laptop'],
      description: 'Rename it',
    },
  ],
  'ssh-key set-default': [
    {
      lines: ['gpcn ssh-key set-default my-key'],
      description: 'Used when a command needs a key and none is named',
    },
  ],
  dc: [
    {
      lines: ['gpcn dc --vpc'],
      description: 'Only the data centers that offer VPCs',
    },
    {
      lines: ['gpcn dc --gpu --country "United States"'],
      description: 'Filter by capability and country',
    },
  ],
  'inventory vm-sizes': [
    {
      lines: ['gpcn inventory vm-sizes --datacenter CHI-1'],
      description: 'Sizes you can build, with the code to pass to --size',
    },
  ],
  'inventory volume-sizes': [
    {
      lines: ['gpcn inventory volume-sizes --datacenter CHI-1'],
      description: 'Volume types and sizes',
    },
  ],
  'inventory rescue-isos': [
    {
      lines: ['gpcn inventory rescue-isos --datacenter CHI-1'],
      description: 'Images a machine can be rescued from',
    },
  ],
  'inventory images': [
    {
      lines: ['gpcn inventory images --datacenter CHI-1 --search ubuntu'],
      description: 'Images you can build from',
    },
  ],
  'metrics usage': [
    {
      lines: ['gpcn metrics usage --month 2026-09'],
      description: 'Usage for one month',
    },
  ],
  'metrics months': [
    {
      lines: ['gpcn metrics months'],
      description: 'Which months have data',
    },
  ],
  'metrics vms': [
    {
      lines: ['gpcn metrics vms --period-start 2026-09-01 --period-end 2026-09-30'],
      description: 'Machine usage over a period',
    },
  ],
};

/**
 * Commands that genuinely need no example, each with the reason.
 *
 * A path mapped to its reason rather than a bare list: a reason kept in prose
 * cannot be checked, so an entry could arrive with no thought at all. The
 * reason is data, and the test requires it to be non-empty.
 */
export const NO_EXAMPLE_NEEDED: Readonly<Record<string, string>> = {};

/**
 * Attaches the examples for one command, and the hint it prints when it is
 * called wrongly.
 *
 * The hint goes on every command, examples or not: a refusal that names the
 * missing argument and stops there is what this answers, and a
 * command with no worked example is no less refusable than one with three.
 */
function attachExamples(command: Command, path: string): void {
  // The root's examples live in ROOT_EXAMPLES, where `gpcn --help` takes them
  // from. Reading them here is what lets the root render through
  // the same formatter as everything else.
  const examples = path === '' ? ROOT_EXAMPLES : COMMAND_EXAMPLES[path];
  // The path and the examples are recorded for the formatter, and the help
  // layout is applied per command rather than once on the root: Commander
  // copies help configuration into a subcommand when it is CREATED, and
  // every subcommand here exists long before this walk runs.
  rememberPath(command, path);
  // Written onto the arguments themselves rather than looked up only at
  // render time. Commander hides the whole Arguments section when no
  // argument carries a description, and the refusal hint reads the same
  // field, so one assignment serves both.
  for (const argument of command.registeredArguments) {
    const described = describeArgument(path, argument.name());
    if (described) argument.description = described;
  }
  command.configureHelp({ formatHelp });
  command.showHelpAfterError(usageHintFor(command, path, examples));
  if (!examples || examples.length === 0) return;
  rememberExamples(command, examples);
}

/**
 * Walks the tree and gives every command its examples.
 *
 * Done in one pass here rather than at each registration site so the rendering
 * is identical everywhere, the root included.
 */
export function attachAllExamples(program: Command): void {
  const walk = (command: Command, path: string): void => {
    for (const child of command.commands) {
      if (child.name() === 'help') continue;
      const childPath = path ? `${path} ${child.name()}` : child.name();
      attachExamples(child, childPath);
      walk(child, childPath);
    }
  };
  // The root as well as its children. Skipped by the walk, `gpcn` keeps
  // Commander's layout with its examples under the options, and a mistyped
  // verb is refused without the list of verbs that every other level prints.
  attachExamples(program, '');
  walk(program, '');
}
