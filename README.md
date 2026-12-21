# GPCN CLI

[![License: MPL-2.0](https://img.shields.io/badge/license-MPL--2.0-brightgreen)](LICENSE)

Provision, inspect and manage GPCN™ resources from the command line.

- **Command reference:** this README, under [Commands](#commands).
- **Platform guides:** the Cloud Console, the API and end-to-end how-tos on the [GPCN™ Hub](https://hub.gpcn.com).
- **Changes:** [CHANGELOG.md](CHANGELOG.md), with what changed in each version.

## Contents

- [What this is](#what-this-is)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [Commands](#commands)
- [Output formats](#output-formats)
- [Examples](#examples)
- [Getting help](#getting-help)
- [Contributing](#contributing)
- [Development](#development)
- [License](#license)

## What this is

[GPCN™](https://gpcn.com) is a cloud platform, and this is its command-line interface. It covers the
resources you can manage through the Cloud Console — virtual machines, GPU instances, VPC
networking, L2 segments, volumes, custom images, SSH keys, users, roles, resource groups and the
audit log — and is built for scripting and automation as much as for interactive use.

Authentication is by API key — see [Configuration](#configuration).

Output is a table by default. Most commands that read or create something take `--output json` or
`--output yaml` for machine-readable output to pipe; a command's `--help` lists it where it applies.
Every command exits non-zero on failure, including partial failure of a bulk operation, so a script
can rely on the exit status.

### Behavior to know about

Not obvious from the API reference:

- **An attached volume blocks VM deletion. An attached NIC does not.** Detach volumes first. Network
  interfaces are torn down with the machine.
- **`vm resize` is upgrade-only.** The size catalog is filtered to configurations at least as large
  as the current one, and the current size is excluded. Downsizing is refused locally, listing the
  valid targets.
- **Volume sizes are fixed catalog tiers**, not arbitrary. The smallest is 256 GB. Type and size
  together are a single SKU, so `--size` must match a tier the catalog offers for that type.
- **Some GPU slots expose several SKUs at different prices.** Pass `--sku-code` to pin one rather
  than letting the API choose.
- **A deploy job ends when the image is usable.** The deploy job holds the deployment through the
  transfer to the data center and ends with it, so `custom-image deploy --wait` follows the job.
  The deployment's own state — `registering`, `ready`, `failed` — says the same thing, and
  `custom-image deployments` lists it.
- **A finished create job does not always mean a running machine.** The job can end before the VM is
  running. Until then the VM refuses changes: attaching an interface fails while it is still
  building. `vm create --wait` therefore waits for the VM to reach `Running` as well as for its job,
  within the same `--timeout`.
- **Write access is scoped by the API key's own role, not your user's.** A `tenant-power-user` key
  cannot create resource groups even when the user behind it is a tenant admin.
  `gpcn role get <role>` prints the grants, so you can check before you script against a key.

### Known limitations

Some of these are API characteristics; the rest are CLI behavior worth knowing before you script
against it.

- **`gpu list` has no data center or status filter.** That endpoint takes flat parameters only.
  (`vm list` does have `--status`.)
- **The tenant ID is used by only some commands.** Listing, reading and deleting resource groups,
  listing roles, listing and reading users with their roles and resource groups, `user revoke-role`,
  and `metrics usage` and `metrics months` take it; everything else acts in the tenant of the API
  key's user.
- `tenant list` shows the tenant your key acts in; the API offers no cross-tenant listing.
- Name lookups fall back to a partial match when nothing matches exactly. With an unlucky name that
  can resolve to the wrong resource. Pass a UUID when it matters.

## Installation

Requires Node.js 24.22.1 or newer.

```bash
npm install -g @gpcn/cli
```

That puts the `gpcn` command on your `PATH`.

To build from source instead:

```bash
git clone https://github.com/Global-Private-Cloud-Network/gpcn && cd gpcn
npm ci
npm run build
npm link
```

`npm ci` installs the pinned dependencies, `npm run build` compiles the CLI into `dist/`, and
`npm link` puts the `gpcn` command on your `PATH` through npm's global directory.

## Quick start

You need a GPCN account. Sign in to the Cloud Console at https://gpcn.com, create an API key, then
run `gpcn auth init` and paste it.

```bash
gpcn auth init
gpcn auth whoami
gpcn vm list
```

## Configuration

Config is stored at `~/.config/gpcn/config.yaml`, created owner-only (`0600`) where POSIX
permissions apply. On Windows it inherits its directory's ACLs.

Environment variable overrides:

| Variable         | Description                                                        |
| ---------------- | ------------------------------------------------------------------ |
| `GPCN_API_KEY`   | Override API key from profile                                      |
| `GPCN_TENANT_ID` | Override tenant ID from profile                                    |
| `GPCN_PROFILE`   | Select a named profile                                             |
| `GPCN_BASE_URL`  | Override API base URL (must be `https`; `http` only for localhost) |
| `GPCN_TIMEOUT`   | Request timeout in seconds (default 60)                            |
| `GPCN_DEBUG`     | Show verbose error details                                         |

### Multiple profiles

```bash
gpcn config show
gpcn config profile list
gpcn config profile create lab
gpcn config set apiKey gpcn_xxx --profile lab
gpcn config profile use lab
gpcn vm list --profile lab
gpcn config profile delete lab [--yes]
```

A profile is a named set of three things: `apiKey`, `tenantId` and `baseUrl`, so switching
environments is switching profiles. `--profile <name>` overrides the active one for a single
command, so a one-off call against another environment never leaves the wrong profile selected
afterwards.

Keep one profile per environment rather than editing one in place. The usual arrangement is a
profile for each API the key is valid against, since a key is issued by one environment and means
nothing to another.

`config show` names the active profile, the stored default and every profile on this machine.
`config profile list` lists the profiles and marks the active one. `config profile delete` removes
a profile and the key stored in it from this machine; the key keeps working until
`auth key revoke` revokes it.

## Commands

### Authentication

```bash
gpcn auth init
gpcn auth whoami
gpcn auth check
gpcn auth show
gpcn auth two-factor
```

Everything here authenticates with an API key, and `auth init` is the only command you run before
the key exists: it asks for one, verifies it against the API, and stores it in the active profile
along with the tenant to work in. A profile that has no API endpoint yet is asked for one,
with production as the default, and `--base-url` sets it without asking; a key issued for another
GPCN environment needs its own endpoint. When verification fails the key stays saved, the
message names the endpoint it tried, and the command exits non-zero. Once it succeeds nothing else
needs doing — the key is read from the profile on every call. With `--profile`, it configures a
named profile instead, and commands keep using the active one until `config profile use` switches
to it, so `auth init` says which profile is in effect when the two differ. When the shell exports
`GPCN_PROFILE`, that variable picks the profile instead, so the line names it and gives the
`export GPCN_PROFILE=` that switches.

The rest of the group manages keys rather than using them, under `auth key`. `auth key create`
issues a key for yourself, `auth key rotate` replaces the secret while keeping the name, role and
limits, `auth key status` disables one without destroying it, and `auth key revoke` destroys it for
good. `auth key roles` and `auth key expiration-options` list what the API will accept for those,
which is worth reading before a create rather than guessing and being refused.

`auth whoami` shows the user the key acts as, with its tenant and roles and the profile and config
file in use. `auth check` asks only whether the key authenticates, and names the user by email and
ID. `user me` shows the account in full, with the permissions it holds under `--permissions`.

`auth two-factor` (alias `2fa`) shows whether two-factor authentication is enabled on your account.
Enrolling, disabling and regenerating backup codes are Cloud Console flows.

### API keys

```bash
gpcn auth key list [--page <n>] [--limit <n>] [--all]
gpcn auth key roles
gpcn auth key expiration-options
gpcn auth key create --name ci-runner --role tenant-user --expires-in 90 --save-to ci
gpcn auth key rotate <key> --save-to ci
gpcn auth key revoke <key> [--yes] [--force]
gpcn auth key status <key> --enable | --disable
```

Keys resolve by id, name, or their `gpcn_xxxx` prefix, and the one this CLI is currently using is
marked `(active)` in the list.

**A new secret is returned exactly once**, so `key create` and `key rotate` require an explicit
destination — `--save-to <profile>` writes it straight into a CLI profile, `--out <path>` writes it
to a file, `--show` prints it. Without one the command refuses. It will not default to stdout.
`key rotate --save-to` updates a profile in place, so a rotation costs no downtime and no clipboard.
A key only authenticates against the API that issued it, so `--save-to` also points the profile at
that API when it names a different one, and says so.

`key revoke` refuses to revoke the key the CLI is authenticating with unless you pass `--force`.

Note the flag is `--save-to`, not `--profile`: the root command already owns `--profile` for
_which key to authenticate with_, which is a different question from _where to put the new one_.

### Tenant context

```bash
gpcn tenant list
gpcn tenant get
gpcn tenant use <tenant>
gpcn tenant clear
```

A tenant ID recorded in a profile is sent with the commands that take one (see
[Known limitations](#known-limitations)). `tenant use` records one in the active profile and
`tenant clear` removes it, so this is a stored setting rather than a flag you repeat.

The customer API exposes no cross-tenant listing, so `tenant list` shows the tenant your own user
record names rather than a directory to choose from. `tenant get` is the fuller view of the same
thing. If you need to act in a different tenant, that is a different key.

### Virtual machines

```bash
gpcn vm list [--search prod] [--datacenter CHI-1] [--image ubuntu] [--resource-group <id>] [--vpc <vpc>]
gpcn vm get <vm>
gpcn vm create --name app-01 --datacenter CHI-1 --image "Ubuntu 24.04 LTS" \
               --size vm-gen-small-1 --subnet web --vpc <vpc> --ssh-key my-laptop \
               --public-ip --wait
gpcn vm retry <vm> [--wait]
gpcn vm start <vm> [--wait]
gpcn vm stop <vm> [--wait]
gpcn vm restart <vm> [--wait]
gpcn vm update <vm> [--name new-name] [--ssh-key my-laptop|none] [--resource-group <id>|none]
gpcn vm resize <vm> --size vm-gen-medium-1 [--wait]
gpcn vm delete <vm> [--release-public-ips] [--yes] [--wait]
gpcn vm rescue-status <vm>
gpcn vm rescue <vm> --image "openSUSE Leap 16.0" [--yes] [--wait]
gpcn vm unrescue <vm> [--yes] [--wait]
gpcn vm console <vm> [--open]
gpcn vm attach-network <vm> --subnet <subnet> [--vpc <vpc>] [--wait]
gpcn vm attach-network <vm> --l2-segment <segment> [--wait]
gpcn vm detach-network <vm> --nic <nic> [--release-public-ips] [--wait]
```

`--size` takes a SKU code, a display name, or a SKU ID. List them with
`gpcn inventory vm-sizes --datacenter <dc>`.

**A VM is created on one VPC subnet**, and `--subnet` is required. A subnet can be given by ID
alone, or by name with `--vpc`, since subnet names are only unique within a VPC. Further interfaces
attach afterwards with `vm attach-network --subnet` or `vm attach-network --l2-segment`.

A machine's routed interfaces are all in the same VPC. L2 segments sit alongside them. `vm get`
shows each interface's kind and what it is attached to.

`retry` re-runs the VM's create when it failed, as the same job. It is refused while a job holds
the VM, and when the create did not fail.

`--public-ip` gives the machine a new address. `--held-ip` attaches one the VPC already holds
instead, by address or ID. **Neither opens anything**: a VPC's default security group admits
nothing from outside the VPC, unless a VPN tunnel admits its peer networks, so the machine is
unreachable until a rule allows it. See the security group commands below.

`--first-boot-script-file` runs a script once at the end of first boot, on an image the platform
sets up. `--user-data-file` sends your own user data in place of that setup and implies
`--auth-method custom`. Both files are sent byte for byte, so save a Linux script without a
byte-order mark and with Unix line endings. Nothing reads either one back.

Deleting a VM returns its VPC addresses to the VPC's holdings, where they can be attached to another
machine. `--release-public-ips` gives them up instead. Addresses belong to the VPC, so they are
managed afterwards with `vpc public-ip`.

`--count` builds up to ten instances from one command, named `app-01-1`, `app-01-2` and so on.
Each instance is a separate job, so `--wait` follows all of them and the command exits non-zero if
any one instance fails to build.

`--image` accepts **catalog and custom images alike**, by name or UUID — no separate flag. The
data center's image endpoint returns both, and `gpcn inventory images` shows a Source column marking
which is which. A custom image is deployed exactly like a catalog one.

Rescue ISOs are a separate catalog and cannot be used here. See `vm rescue` below.

Rescue boots the VM from an ISO while leaving its original disk attached, so you can repair a
system you can no longer SSH into. The OS images that `inventory images` lists are **not** ISOs,
and passing one fails with "Source image not found". By default the ISO comes from your tenant's
ISO library, which `gpcn inventory rescue-isos --datacenter <dc>` lists; `--source catalog` selects
the platform's ISO catalog instead, and takes the ISO's ID rather than its name.

`rescue-status` reports the VM's own status alongside the rescue flag, because they answer different
questions. The flag records captured intent. The API writes it before the change has been applied,
and the VM status flips to `Rescue` only once it has. How long the two disagree depends on the
location, so the command warns whenever they do and you should treat the VM status as the answer.

`update` changes metadata in place — no reboot, no job. `--ssh-key none` detaches the key, and
`--resource-group none` removes the VM from its group. An update with no flags is refused rather
than sent as an empty body. `gpu update` is the same minus `--resource-group none`.

### GPU VMs

```bash
gpcn gpu inventory [--datacenter DES-1] [--code nvidia-rtx_a6000-series]
gpcn gpu list [--resource-group <id>]
gpcn gpu get <gpu>
gpcn gpu create --name gpu-01 --datacenter DES-1 --series nvidia-rtx_a6000-series \
                --gpu-count 1 --sku-code gpu_1x_a6000 --ssh-key my-laptop \
                [--image "Ubuntu 24.04 LTS"] [--wait]
gpcn gpu retry <gpu> [--wait]
gpcn gpu update <gpu> [--name new-name] [--ssh-key my-laptop|none] [--resource-group <id>]
gpcn gpu start <gpu> [--wait] [--timeout <seconds>]
gpcn gpu stop <gpu> [--wait] [--timeout <seconds>]
gpcn gpu reset <gpu> [--wait] [--timeout <seconds>]
gpcn gpu delete <gpu> [--yes] [--wait]
```

GPU VMs are ordered by series and GPU count, not by a VM-style size, and an SSH key is
required. `gpcn gpu inventory` lists the series codes, available GPU counts and SKU codes.

**Pin the SKU.** A series and GPU count can map to several SKUs at different price points.
`--sku-code` is optional, and omitting it lets the API choose. Pass it explicitly for anything you
care about the cost of.

Only GPU-enabled data centers can host these. `gpcn dc --gpu` lists them.

`retry` re-runs the GPU VM's create when it failed, as the same job. It is refused while a job
holds the GPU VM, and when the create did not fail.

### VPC networking

```bash
gpcn vpc list
gpcn vpc get <vpc>
gpcn vpc create --name prod-vpc --cidr 10.150.0.0/16 --datacenter CHI-1 [--resource-group <group>] \
                [--allow-overlap] [--dns 1.1.1.1,9.9.9.9] [--wait]
gpcn vpc retry <vpc> [--wait]
gpcn vpc update <vpc> [--name new-name] [--description <text>|none] [--resource-group <group>|none]
gpcn vpc delete <vpc...> [--yes] [--wait]

gpcn vpc subnet list <vpc> [--state ready]
gpcn vpc subnet create <vpc> --name web [--prefix 24 | --cidr 10.150.4.0/24] \
                       [--nsg web-sg] [--wait]
gpcn vpc subnet retry <vpc> <subnet> [--wait]
gpcn vpc subnet update <vpc> <subnet> [--name new-name] [--description <text>|none]
gpcn vpc subnet delete <vpc> <subnet...> [--yes] [--wait]
gpcn vpc subnet interfaces <vpc> <subnet>
gpcn vpc subnet set-nsg <vpc> <subnet> --nsg web-sg [--wait]

gpcn vpc nsg list <vpc>
gpcn vpc nsg get <vpc> <nsg>
gpcn vpc nsg create <vpc> --name web-sg [--rule "ingress tcp 443 0.0.0.0/0"]... | [--rules-file rules.json] \
                        [--wait]
gpcn vpc nsg retry <vpc> <nsg> [--wait]
gpcn vpc nsg update <vpc> <nsg> [--name new-name] [--description <text>|none]
gpcn vpc nsg delete <vpc> <nsg...> [--yes] [--wait]
gpcn vpc nsg rule add <vpc> <nsg> --protocol tcp --port 22 --cidr 203.0.113.7/32 [--direction ingress]
gpcn vpc nsg rule remove <vpc> <nsg> <rule-id...>
gpcn vpc nsg rule set <vpc> <nsg> --file rules.json

gpcn vpc public-ip list <vpc> [--held | --attached]
gpcn vpc public-ip acquire <vpc> [--wait]
gpcn vpc public-ip retry <vpc> <address> [--wait]
gpcn vpc public-ip attach <vpc> <address> --vm <vm> [--nic <nic>]
gpcn vpc public-ip detach <vpc> <address>
gpcn vpc public-ip release <vpc> <address...> [--yes]
```

**The order is VPC, then subnet, then machines.** A VPC is a private address range in exactly one
data center, named with `--datacenter` when it is created and fixed thereafter. It has its own
egress address and a security group called `default` from the moment it exists, and its subnets,
security groups and public addresses all belong to it — none of them take a data center of their
own. `gpcn dc --vpc` lists the data centers that support VPCs. The GPU-only sites do not.

`public-ip list` names the interface an attached address is bound to, and `vm nic` names the
address bound to an interface, so the two can be read either way round.

`retry` re-runs the VPC, subnet, security group or public IP's create when it failed, as the same
job. It is refused while a job holds it, and when the create did not fail.

`--resource-group` decides who can see a VPC and everything inside it. A VPC's range can overlap
another of yours only if you pass `--allow-overlap`, and overlapping VPCs can never be connected
to each other.

Every VPC-family wait defaults to 3000 seconds (50 minutes). A wait that times out says nothing
about the work: the job may still be running, so read the resource before retrying. The subnet's ID
is printed as soon as the create request returns; `--wait` waits for the subnet itself to become
usable.

**Security groups apply to subnets**, and their rules are allow-only: anything no rule matches is
denied. Every VPC is created with a `default` group that cannot be deleted, and a group is named
within its own VPC, which is the first argument to every `nsg` command. Rule IDs are shown by
`nsg get`. A rule a site-to-site VPN connection wrote carries that connection's id in the VPN
connection column; the connection removes the rule when it is deleted, and a `rule remove` or
`rule set` that drops such a rule takes it away from the connection for good.

The API only replaces a group's rules as a whole set. So `rule add` and `rule remove` read the
group, edit it, and read it again just before writing. If anyone changed the rules in between,
nothing is written and the command asks you to run it again. Adding a rule that already exists
changes nothing. `rule set` takes a file holding a JSON array of rules, each with `direction`,
`protocol`, `remoteCidr` and, for tcp and udp, `portRangeMin` and `portRangeMax`. A file saved
from `nsg get --output json` is accepted as it is: its `id` and `vpnConnectionId` fields are
ignored on write. A file that leaves out a rule a VPN connection wrote is warned about before the
write, as `rule remove` warns.

A group can also be created with its rules in one call. `nsg create --rule` takes
`"<direction> <protocol> <port> <cidr>"` and is repeatable, so
`--rule "ingress tcp 443 0.0.0.0/0" --rule "ingress tcp 22 203.0.113.4/32"` opens two ports at
creation. Use `any` as the port for icmp, for `all`, or to cover every port. `--rules-file` takes
the same JSON array `rule set` does. The two are exclusive, and passing both is refused.
Either way the rules are checked before anything is created: a duplicate
rule, an unknown field, a port outside 1 to 65535, or a CIDR whose address is not the network
address are all refused locally, with the same rules the API applies.

Public addresses are held by the VPC. `attach` by `--vm` uses the machine's interface in that VPC,
and asks for `--nic` when there is more than one. Detaching keeps the address in the VPC's
holdings. Releasing gives it up.

A subnet, security group or address still being created or removed holds the VPC, and each of
those operations returns a job of its own. `vpc delete --wait` waits them out by watching the
VPC's own deletion verdict, which is the platform's answer to whether a delete would be accepted
right now. Without `--wait`, the refusal tells you what is still in the way.

### Site-to-site VPN

```bash
gpcn vpc vpn gateway create <vpc> [--wait]
gpcn vpc vpn gateway retry <vpc> [--wait]
gpcn vpc vpn gateway get <vpc>
gpcn vpc vpn gateway delete <vpc> [--yes] [--wait]
gpcn vpc vpn list <vpc> [--state connected] [--search hq] [--sort state:asc]
gpcn vpc vpn get <vpc> <connection>
gpcn vpc vpn create <vpc> --name hq --peer-address 203.0.113.7 \
    --peer-cidr 192.168.10.0/24 --generate-psk [--wait]
gpcn vpc vpn update <vpc> <connection> [--peer-cidr 192.168.10.0/24] [--generate-psk] [--wait]
gpcn vpc vpn reset <vpc> <connection> [--wait]
gpcn vpc vpn retry <vpc> <connection> [--wait]
gpcn vpc vpn delete <vpc> <connection...> [--yes] [--wait]
```

A tunnel needs its VPC's VPN gateway first: a create on a VPC without one is refused with
`VPN_GATEWAY_REQUIRED`, so build it with `gpcn vpc vpn gateway create`, then read the address the
peer dials with `gpcn vpc vpn gateway get`. Each `--peer-cidr` is admitted into every security group
bound to a subnet in the VPC, which is why `create` and `update` need `vpc-nsg:update`.

### L2 segments

```bash
gpcn l2-segment list [--datacenter CHI-1]        # alias: gpcn l2
gpcn l2-segment get <segment>
gpcn l2-segment create --name lab --datacenter CHI-1 [--resource-group <group>] [--wait]
gpcn l2-segment retry <segment> [--wait]
gpcn l2-segment update <segment> [--name new-name] [--description <text>|none]
gpcn l2-segment delete <segment...> [--yes] [--wait]
gpcn l2-segment interfaces <segment>
gpcn vm attach-network <vm> --l2-segment lab
```

An L2 segment is a plain layer-2 network in one data center. The platform assigns no addresses on
it: no subnet, no gateway, no DHCP. Machines on a segment are addressed by whatever runs on it,
which is why a segment can sit beside a VPC interface on the same machine. A segment's
resource group is set when it is created and cannot be changed. `gpcn dc --l2` lists where segments
are available.

`l2-segment list` takes a data center filter, unlike `gpu list`.

`retry` re-runs the L2 segment's create when it failed, as the same job. It is refused while a job
holds the L2 segment, and when the create did not fail.

### Volumes

```bash
gpcn volume list [--datacenter CHI-1] [--status available] [--vm <vm>]
gpcn volume get <volume>
gpcn volume create --name data-01 --datacenter CHI-1 --size 256 [--type vol-add-ssd] [--wait]
gpcn volume retry <volume> [--wait]
gpcn volume resize <volume> --size 512 [--wait]
gpcn volume delete <volume> [--yes] [--wait]
gpcn volume attach <volume> --vm <vm> [--wait]
gpcn volume detach <volume> [--yes] [--wait]
```

A volume's type and size are a single SKU, so `--size` must match a size the catalog offers.
List them with `gpcn inventory volume-sizes --datacenter <dc>`.

Block volumes are created in a data center, attached to one VM at a time, and billed while they
exist whether or not anything is attached to them.

`--size` is not free-form: it has to match a size the API offers, which `gpcn inventory
volume-sizes` lists along with the type codes `--type` takes. A size between two offerings is
refused, so read the list first rather than rounding.

Volumes grow and do not shrink.

`retry` re-runs the volume's create when it failed, as the same job. It is refused while a job
holds the volume, and when the create did not fail.

`available-vms` answers the question `attach` will otherwise refuse: which machines this volume can
actually be attached to, which is narrower than every VM you own — a volume and its VM have to be
in the same data center. `detach` takes several volumes at once, and `delete` refuses a volume that
is still attached, so a teardown goes detach then delete.

`events` shows the audit trail for one volume, which is the fastest way to answer "who resized
this" without reading the whole tenant's audit log.

### Async jobs

```bash
gpcn job list [--live|--completed-after <when>] [--mine] [--resource-type <type>] [--resource-id <id>] [--all]
gpcn job get <job-id>
gpcn job wait <job-id> [--timeout 300]
gpcn job watch <job-id>
```

A job is done once its outcome is set, and `job get` shows that outcome (`succeeded`, `failed`,
`cancelled` or `abandoned`), the reason a job failed, and whether a failed create can be retried.

`job list` shows the jobs you can see, newest first, with each one's resource, operation, stage,
outcome and progress. `--live` lists the jobs that have not ended and `--completed-after` the
ones that ended after a time; the two are exclusive, and with neither every job is listed.
Visibility follows resource groups: you see the jobs on resources in groups you belong to and on
resources that belong to no group, such as custom images; a key that bypasses resource groups sees
every job.

Commands that start an async operation accept `--wait` to block until completion and
`--timeout <seconds>`. The default is 900 seconds, with three exceptions: the power actions
(`vm start`, `vm stop`, `vm restart`, `gpu start`, `gpu stop`, `gpu reset`) use 600; the five
`custom-image` waits use 1800; and every VPC, subnet, security group, public address and L2 segment
wait uses 3000, so there is one number to remember for that family. Each command's `--help` prints
its own.

The power actions return no job to follow, so `--wait` polls the machine's own status instead.
`vpc delete` does return one, and `--wait` follows it — but when a teardown from earlier work is
still running it waits for that first, and both legs share the one timeout.

### SSH keys

```bash
gpcn ssh-key algorithms
gpcn ssh-key list
gpcn ssh-key get <key>
gpcn ssh-key create --name my-laptop --public-key-file ~/.ssh/id_ed25519.pub
gpcn ssh-key create --name ci-key --generate --algorithm ed25519
gpcn ssh-key rename <key> --name <new-name>
gpcn ssh-key set-default <key>
gpcn ssh-key delete <key> [--yes]
```

`rename` changes only the label; the key material is untouched. `set-default` makes a key the
tenant's default SSH key.

`--generate` has the server create the key pair. The private key is returned once and written to
`<name>.pem`, owner-only (`0600`) where POSIX permissions apply. On Windows the file inherits its
directory's ACLs, and the command says so. It is never printed.

The file is created exclusively, and the destination is checked before the request that mints the
key, so `ssh-key create` refuses rather than overwriting an existing `<name>.pem` or following a
symlink planted at that path.

### Resource groups

Aliased as `rg`.

```bash
gpcn resource-group list [--search prod]
gpcn resource-group get <group>
gpcn resource-group create --name platform-team [--description "..."]
gpcn resource-group update <group> [--name new-name] [--description "..."]
gpcn resource-group delete <group> [--yes]
gpcn resource-group add-member <group> --user someone@example.com
gpcn resource-group remove-member <group...> --user <user> [--yes]
```

Groups resolve by name and users by email, so `--resource-group` on `vm` and `gpu` accepts a group
name as well as a UUID.

`update` requires a name at the API level even when you are only changing the description, so a
description-only edit reads the current name first and sends it back unchanged.

**Write operations need `resource-group:create` / `update` / `delete` on the API key's own role**,
which is scoped separately from your user's role — the API checks the key's role, not yours. A
`tenant-power-user` key gets `You do not have permission to perform this action` on everything but
list and get, even when the user behind it is a tenant admin. `tenant-admin` keys work.

### Roles

```bash
gpcn role list [--assignable]
gpcn role get <role>
gpcn role create --name custom-viewer --display-name "Custom Viewer" [--description "..."] [--permission vm:read,vpc:read] [--permission volume:read]
gpcn role update <role> [--display-name ...] [--description ...] [--permission ...]
gpcn role delete <role> [--yes]
```

`role get` shows the permissions a role grants. `role list` shows names and descriptions only, so
run `get` on the role your key holds before you script against it. A role's description summarizes
its intent, and the grant list is the authority on what a request will be allowed to do.

Custom roles created here can be assigned to users through the Cloud Console.

Built-in roles are immutable, and the CLI declines to modify or delete one without sending a request
that would be refused.

**`--permission` replaces the whole grant set on update. It does not add to it.** The CLI warns with
the count it is about to discard.

**`--assignable` is computed from your user's privilege level, not the API key's role** — unlike
every write permission check, which reads the key's role. It is also advisory and not
authoritative: the assign endpoint does its own check, refusing to grant a permission the assigner
does not itself hold, so a role appearing in this list is not a guarantee it can be assigned.

### Reading what happened, and what can attach to what

```bash
gpcn vm events <vm> [--after 2026-08-01] [--limit 50]
gpcn gpu events <gpu>
gpcn volume events <volume>

gpcn volume available-vms <volume>
gpcn vm nic <vm> --nic <interface-id>
gpcn vm set-primary-nic <vm> --nic <interface-id>
```

`events` is the audit log narrowed to one resource — the same records
`audit-log events --target-id` returns, which is why they render identically. **It requires the
resource to still exist:** after a delete it answers 404, and the history is only reachable through
`audit-log events --target-id`.

The lookup commands answer the questions the attach flows raise: `volume available-vms` names the
machines a volume can attach to, and `vm nic` shows one interface in full.

### Pagination

Every paged list command takes `--all`, which walks the pages instead of returning one:

```bash
gpcn vm list --all
gpcn gpu list --all
gpcn ssh-key list --all
gpcn user list --all
gpcn audit-log events --all --category rbac
```

The commands that do not take it — `role list`, `tenant list`, `config profile list` — return
everything they have in one response and have no pages to walk.

Without it you get one page: 25 rows, or whatever `--limit` says, with no indication that
more exist. **`--all` overrides `--page` and `--limit`** instead of combining with them. "Every
record" and "the second page of twenty-five" are different requests. It stops early, with a warning,
if an endpoint ignores pagination and starts repeating itself.

### Bulk operations

Commands that act on a resource take several of them and switch to the API's bulk endpoint
automatically:

```bash
gpcn vm stop app-01 app-02 app-03
gpcn vm delete app-01 app-02 --yes --wait
gpcn gpu start gpu-01 gpu-02
gpcn volume detach data-01 data-02 --yes
gpcn ssh-key delete old-laptop old-desktop --yes
gpcn resource-group delete team-a team-b --yes
gpcn resource-group add-member team-a team-b --user someone@example.com
gpcn user delete a@example.com b@example.com --yes
gpcn custom-image delete image-a image-b --yes
```

One argument uses the single-resource endpoint. More than one uses the bulk route, capped at 50 per
request. **A partial failure exits non-zero** and names what failed — a script that read partial
success as success would carry on with resources it never touched.

Some bulk operations complete immediately and some return a job per resource. The CLI reports which
happened, and `--wait` follows any jobs through to completion.

`resource-group add-member` with several groups is a cross product — every user named joins every
group named.

### Custom images

Aliased as `image`. These are your own templates and installer ISOs — a different collection from
the platform OS catalog that `inventory images` lists.

```bash
gpcn custom-image list [--type template|iso] [--datacenter CHI-1] [--active|--inactive] [--search x]
gpcn custom-image get <image>
gpcn custom-image upload <file> [--name ...] [--description ...] [--type template|iso] \
                                [--os-family linux|windows|other] [--firmware bios|uefi] \
                                [--disk-controller virtio|sata] [--network-adapter virtio|e1000] \
                                [--hotplug yes|no] [--concurrency 4] \
                                [--deploy CHI-1,DES-1] [--wait] [--keep-failed]
gpcn custom-image update <image...> [--name ...] [--description ...] [--active|--inactive] \
                                    [--username ...] [--uefi|--bios] [--hotplug yes|no] \
                                    [--disk-controller virtio|sata] \
                                    [--network-adapter virtio|e1000] [--config cloud-init|none]
gpcn custom-image delete <image...> [--yes] [--wait]
gpcn custom-image deploy <image> --datacenter CHI-1[,DES-1] [--wait]
gpcn custom-image deployments <image>
gpcn custom-image retry <image> --datacenter CHI-1 [--wait]
gpcn custom-image undeploy <image> --datacenter CHI-1 [--yes] [--wait]
```

An image is uploaded once at the tenant level and then deployed to each data center you want to
build VMs in. Uploading alone makes it available nowhere.

`retry` re-runs a deployment that failed, as the same job. It is refused while a job holds the
deployment, and when the deployment did not fail.

`upload` sends the file to a storage host rather than to the API, and then finalizes. The API checks
the assembled file's magic bytes at that last step, so a mislabeled file fails at the _end_ of the
upload, not the start. A failed upload removes its own pending image unless you pass
`--keep-failed`. A QCOW2 file named `.img` or `.raw` is recognized by its content and sent as QCOW2.

These defaults are set by the CLI, and each can be overridden:

- **`--firmware bios`.** BIOS images are the more common case, so the CLI states the firmware on
  every upload instead of letting a default apply. Pass `--firmware uefi` for UEFI with secure boot.
- **`--disk-controller virtio` and `--network-adapter virtio`.** They need the VirtIO drivers in the
  image, which Windows does not include. For an image without them, pass `--disk-controller sata` and
  `--network-adapter e1000`. `update` changes either one later, for the VMs created after it.
- **`--hotplug yes`.** Network hotplug is enabled once the image is staged. Enabling it needs
  `custom-image:manage`. A key without that permission still uploads the image and gets a warning
  that the setting was not applied.

`update` and `delete` take several images and switch to the bulk endpoints automatically. Bulk edit
carries only operational fields, so a per-image field like `--name` across several images is
refused instead of applied to all of them.

Images shared with you by another tenant show as `shared` in `list`. You can rename your own copy,
but deploying, deleting and changing firmware are refused — those belong to the owner.

### Users

```bash
gpcn user list [--search jane] [--invite-status pending] [--role tenant-admin] [--no-role] \
               [--resource-group platform-team] [--deleted exclude|include|only]
gpcn user get <user>
gpcn user me [--permissions] [--show-tokens]
gpcn user invite --email someone@example.com --first-name A --last-name B \
                 [--role tenant-user] [--resource-group platform-team]
gpcn user update <user> [--first-name ...] [--last-name ...] [--move-to <tenant>]
gpcn user delete <user...> [--yes]
gpcn user resend-invite <user...>
gpcn user roles <user>
gpcn user assign-role <user...> --role tenant-user [--resource-group platform-team]
gpcn user revoke-role <user> --role tenant-user [--yes]
gpcn user resource-groups <user>
gpcn user assign-resource-group <user...> --resource-group platform-team
gpcn user password-reset <email>
```

Users resolve by email everywhere a `<user>` is taken.

`user me --permissions` prints every permission held by the credential that made the request: your
user's, or an API key's role when the key is scoped to one. `role get` shows what any one role
grants.

`invite` reads the granted roles back instead of reporting what it asked for. An invitation with no
`--role` still lands with a default role, so stating the request would misdescribe the account that
now exists.

`get` and `roles` say who made each grant, in the Cloud Console's words: the person's name,
`System` when the platform granted it, `Your provider` when someone in a parent tenant did,
`Automatically` for a grant the platform wrote on its own (a group's creator is made Tenant
Operator on the group this way when their own role can grant it), and `Unknown` when the grantor
is not recorded or has left the tenant.
`resource-group get` says the same beside each member's roles.

**Some things this deliberately does not do:**

- **There is no `--no-resource-group`.** The CLI offers filters it can answer accurately, and the
  API gives this one no accurate answer. Use `--resource-group` to list the members of a group.
- **No password commands beyond `password-reset`.** Setting or changing a password means putting a
  secret in `argv`, where it lands in shell history and process listings. Completing a reset or
  confirming an email also needs a token that only arrives by email. Those flows belong in the
  Cloud Console. `password-reset` asks only for the email to be sent.

`update` cannot change an email address. The only editable fields are the names and the tenant.

### Audit log

Aliased as `activity`.

```bash
gpcn audit-log events [--category rbac] [--action vm.create.succeeded] [--outcome failure] \
                      [--actor someone@example.com] [--target-type virtual_machine] [--target-id ...] \
                      [--job <id>] [--after 2026-08-01] [--before ...] [--search text] \
                      [--privileged] [--data-exposure] [--sort occurredAt:desc] [--limit 50]
gpcn audit-log get <event-id>
gpcn audit-log summary
gpcn audit-log retention [--months 12|18|24|36|72] [--yes]
gpcn audit-log export create --start 2026-08-01 --end 2026-09-01 [--format jsonl_bundle|pdf_summary] \
                             [--wait] [--out ./dir] [--show-urls]
gpcn audit-log export list
gpcn audit-log export get <export-id> [--out ./dir] [--show-urls]
```

**These filters are flat, not nested.** `category=rbac`, not `filter[category]=rbac`, which is the
opposite of the resource endpoints. The CLI sends the right form for each, and this matters only if
you are calling the API directly.

`--search` requires `--after`, and the window may not exceed 92 days. Sorting by `outcome` or actor
email also needs `--after`.

`events` reports your visibility: an `audit-log:self` role sees only its own events and an
`audit-log:read` role sees a subset of categories, neither of which is otherwise apparent from the
results.

**An action recorded as `succeeded` describes the operation the platform ran, which can end before
the resource is usable.** A finished create job does not always mean a running machine: it can end
before the VM is running. Correlate with `--job <id>` and confirm against the resource itself.

Exports:

- `--start` and `--end` accept a bare `YYYY-MM-DD` and expand it to midnight UTC. The export
  endpoint itself requires a full offset datetime, unlike `events`, which takes a bare date.
- **Filters apply to `pdf_summary` only.** A `jsonl_bundle` is verified against signed daily
  manifests, so it has to contain every row in the window.
- `--out` downloads the files and then checks them against the bundle's own `checksums.txt`. A
  mismatch fails the command — a truncated download is otherwise a plausible-looking file.
- Download URLs are presigned and act as bearer credentials for that file, so they are redacted
  from output unless you ask with `--show-urls`.

`retention` shows the current period, or sets it to one of 12, 18, 24, 36 or 72 months. Shortening
it discards events older than the new period, so it confirms first.

### Inventory

```bash
gpcn dc [--region "US East"] [--country "United States"] [--gpu] [--vpc] [--l2] [--vpn] [--search CHI]
gpcn inventory vm-sizes --datacenter CHI-1 [--vm <vm>]
gpcn inventory volume-sizes --datacenter CHI-1
gpcn inventory rescue-isos --datacenter CHI-1
gpcn inventory images --datacenter CHI-1 --search ubuntu
```

These are the lookup commands: they surface the SKU IDs, image IDs and data center codes that the
`create` commands accept. `--datacenter` takes an ID, a code, or a name everywhere.

These are the lookups whose answers other commands require as input, and they are per data center
because the catalogs genuinely differ between them: an image or a size present in one is not
necessarily present in another, so run these against the data center you are about to build in
rather than reusing an ID that worked elsewhere.

`vm-sizes` gives the SKU ID and SKU code that `vm create --size` and the upgrade path take.
`volume-sizes` does the same for volumes, and is what tells you which `--size` values exist at all.
`images` lists the OS images for `vm create --image`.

`rescue-isos` lists the ISOs `vm rescue` boots from. They are not OS images, and `vm create --image`
does not take one.

### Metrics

```bash
gpcn metrics usage [--tenant <id>] [--month 2026-03]
gpcn metrics months [--tenant <id>]
gpcn metrics vms [--period-start ...] [--compare-start ...]
```

Usage metrics are reported by calendar month, not as a live counter, so there is a lag and the
current month is partial until it ends.

`months` is the command to run first: it lists the months that actually have data for the
tenant, which saves asking for one that has none and reading an empty result as zero usage.
`usage` then reports a single month. `vms` is the fuller view — a breakdown by category and tier,
and optionally one period compared against another, which is what to reach for when the question is
"what changed" rather than "what was it".

All three take `--output json`, for a spreadsheet or a script.

## Output formats

Most commands that read or create something take `--output`; a command's `--help` lists it where it
applies. `auth key create` and `auth key rotate`, whose output is a secret, do not:

```bash
--output table
--output json
--output yaml
```

## Examples

### Find running VMs

```bash
gpcn vm list --status Running
```

`vm list --status` sends the filter to the API, so it applies across every page rather
than to the one already fetched.

### Open the console when SSH is broken

```bash
gpcn vm console app-01 --open
```

### Use in CI/CD scripts

```bash
export GPCN_API_KEY=gpcn_xxx
export GPCN_TENANT_ID=<tenant-id>
gpcn vm list --status Running --all --output json | jq -r '.[].id'
```

Destructive commands refuse to run without a terminal. Pass `--yes` explicitly in automation.

## Getting help

- Something does not work as documented: open a [bug report](https://github.com/Global-Private-Cloud-Network/gpcn/issues/new?template=bug_report.yml).
- The CLI is missing something: open a [feature request](https://github.com/Global-Private-Cloud-Network/gpcn/issues/new?template=feature_request.yml).
- A security problem: follow [SECURITY.md](SECURITY.md). Please do not open a public issue.

## Contributing

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers the development setup, how to run the unit tests and the conformance harness, the commit conventions and the review process. Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md).

## Development

`npm run coverage:api` diffs the fetched spec against every call the CLI makes and prints what is
not covered, grouped by tag. It reads `spec/`, so run `npm run spec:refresh` first. Paths built from
a variable are matched by wildcard, so a group whose paths are assembled at runtime reads as
covered without the literal appearing anywhere.

The development setup, the tests and the review process are described in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Mozilla Public License 2.0](LICENSE)
