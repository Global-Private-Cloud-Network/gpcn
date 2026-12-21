# Changelog

Notable changes to the GPCN CLI, listed under the version `gpcn --version` prints.

## 1.7.0 — 2026-12-21

- `gpcn custom-image upload` recognizes a QCOW2 file named `.img` or `.raw` by its content and sends it as QCOW2. The API used to refuse it at the end of the upload.
- `gpcn custom-image upload` and `gpcn custom-image update` take `--disk-controller virtio|sata` and `--network-adapter virtio|e1000`, for images without VirtIO drivers, and `gpcn custom-image get` shows both.
- `gpcn user list --invite-status` lists `no_access` in its help: users who have activated but cannot sign in now. The API no longer counts them as `activated`.
- List filters go to the API under their plain names, such as `status=`, in place of `filter[status]=`. What each command returns is unchanged.

## 1.6.1 — 2026-12-04

- Releases are published from CI, and each version on npm carries a provenance statement linking it to the commit and the run that built it.
- Development dependencies updated.

## 1.6.0 — 2026-12-03

The first public release.
Versions before 1.6.0 were released privately.

- `gpcn auth` stores an API key and shows who it authenticates as, and `gpcn auth key` lists, creates, rotates and revokes keys, and disables or re-enables one.
- `gpcn config` manages named profiles, and `gpcn tenant` shows the tenant your key acts in and stores one for the commands that take it.
- `gpcn vm` creates, updates, resizes, starts, stops, restarts and deletes virtual machines, opens a console, boots into rescue mode, and attaches and detaches network interfaces.
- `gpcn gpu` lists GPU offerings, and creates, updates, starts, stops, resets and deletes GPU virtual machines.
- `gpcn vpc` manages VPCs, subnets, security groups and their rules, and public addresses.
- `gpcn vpc vpn` manages VPN gateways and site-to-site tunnels, and prints the parameters for the far side.
- `gpcn l2-segment` creates, updates, lists and deletes L2 segments, and shows the interfaces on one.
- `gpcn volume` creates, resizes, attaches, detaches and deletes block volumes.
- `gpcn custom-image` uploads your own templates and ISOs, deploys them to data centers and removes them.
- `gpcn ssh-key` creates, lists, renames and deletes SSH keys, and sets the default one.
- `gpcn job` lists asynchronous jobs, shows one, and waits for or watches its progress.
- `gpcn user`, `gpcn role` and `gpcn resource-group` manage people, the permissions they hold and the resources they reach.
- `gpcn audit-log` searches events, shows a summary, sets the retention period and exports the log.
- `gpcn dc`, `gpcn inventory` and `gpcn metrics` list data centers, the sizes and images they offer, and usage.
