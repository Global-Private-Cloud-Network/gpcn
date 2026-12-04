#!/usr/bin/env node
// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

/**
 * Exercises the CLI against a live API and reports what actually worked.
 *
 * The unit tests all mock HTTP, and `coverage:api` is a static scan of which
 * operations the source references. Neither says whether a command works when
 * it is run. This does: it invokes the built CLI as a child process, so
 * argument parsing, name resolution, rendering and exit codes are all on the
 * path, and it records a result for every command it touches.
 *
 * Rules it follows:
 *  - Everything runs in the foreground, one at a time, so no two commands act
 *    on the tenant at once.
 *  - Resources are addressed by id, never by name.
 *  - Every create is asserted to have returned an id before anything waits on
 *    it, so a failed create fails fast instead of waiting out a timeout.
 *  - It snapshots the tenant first and compares afterwards, to prove it
 *    removed everything it made and nothing it did not.
 *
 * Usage:
 *   node scripts/conformance.mjs --tier 1         read-only sweep
 *   node scripts/conformance.mjs --tier 2         plus resource lifecycles
 *   node scripts/conformance.mjs --tier 3         plus users, roles, keys
 *   node scripts/conformance.mjs --tier 3 --gpu   plus a real GPU order
 *   node scripts/conformance.mjs --tier 2 --keep  leave what it made behind
 */
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { commandPath, firstJobId, scoreRun } from './conformanceLib.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(root, 'dist', 'index.js');

const argv = process.argv.slice(2);

const USAGE = `
Exercises the built CLI against a live API and reports what worked.

  node scripts/conformance.mjs --tier 1         read-only sweep
  node scripts/conformance.mjs --tier 2         plus resource lifecycles
  node scripts/conformance.mjs --tier 3         plus users, roles, keys
  node scripts/conformance.mjs --tier 3 --gpu   plus a real GPU order

  --gpu needs tier 2 or above: tier 1 is read-only and an order is not.

  --profile <name>   profile to run as (required for tier 2 and above)
  --target <url>     confirm a destructive run against this endpoint
  --dc <code>        data center for the resources it makes (default CHI-1)
  --gpu-dc <code>    data center for the GPU order (default DES-1)
  --gpu-series <id>  GPU series (default nvidia-rtx_a6000-series)
  --gpu-sku <code>   GPU SKU; required with --gpu, no safe default
  --gpu-ssh-key <id> SSH key id for the GPU order; required with --gpu
  --test-email <a>   where tier 3's invitations go; required for tier 3
  --volume-type <t>  volume type (default vol-add-nvme)
  --keep             leave what it made behind

Tier 2 and above create and delete real resources, which cost money while
they exist, and --gpu places an order. Run 'gpcn auth whoami' first if you
are unsure which tenant a profile points at.
`;

// Asking how to run this must not run it: with no --help handling the tier
// parses as NaN and falls back to 1, and the sweep goes out against whichever
// profile happens to be active. A harness that acts when asked a question
// is worse than one with no help at all.
if (argv.includes('--help') || argv.includes('-h') || argv.length === 0) {
  process.stdout.write(USAGE);
  process.exit(0);
}

const tierArg = argv.includes('--tier') ? argv[argv.indexOf('--tier') + 1] : '1';
const tier = Number(tierArg);
if (!Number.isInteger(tier) || tier < 1 || tier > 3) {
  process.stderr.write(`\n  --tier must be 1, 2 or 3, not ${JSON.stringify(tierArg)}\n${USAGE}`);
  process.exit(2);
}
const withGpu = argv.includes('--gpu');
/**
 * The profile to run as. Given explicitly rather than inherited: the active
 * profile is ambient state, and a run that creates and deletes resources
 * should never depend on which one someone happened to leave selected.
 */
const profile = argv.includes('--profile') ? argv[argv.indexOf('--profile') + 1] : null;
const keep = argv.includes('--keep');

const flag = (name, fallback) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : fallback);

const DC = flag('--dc', 'CHI-1');
const GPU_DC = flag('--gpu-dc', 'DES-1');
const GPU_SERIES = flag('--gpu-series', 'nvidia-rtx_a6000-series');
/**
 * Required: a series offers several SKUs at the same GPU count, and the SKU
 * codes differ between environments, so there is no safe default to guess.
 */
const GPU_SKU = flag('--gpu-sku', null);
/** A size alone can be ambiguous when one site offers it in several types. */
const VOLUME_TYPE = flag('--volume-type', 'vol-add-nvme');
const STAMP = Date.now().toString().slice(-6);
const TAG = `clicheck-${STAMP}`;
/**
 * Where tier 3's invitations go. Required, with no default: tier 3 sends real
 * invitations, and a default address would land them in a real mailbox.
 */
const TEST_EMAIL_BASE = flag('--test-email', null);
const TEST_EMAIL = TEST_EMAIL_BASE ? TEST_EMAIL_BASE.replace('@', `+${TAG}@`) : null;
/**
 * The key a GPU order is placed with. Required with `--gpu`, with no
 * fallback: a shared key addressed by *name* breaks this file's own rule that
 * resources are addressed by id, and its lookup fails in any tenant that has
 * no key by that name.
 */
const GPU_SSH_KEY = flag('--gpu-ssh-key', null);

/**
 * Everything wrong with the command line, refused together and before
 * anything is created.
 *
 * Found later, each of these would be found more quietly. The profile is
 * required from tier 2, and is checked here, before anything is created,
 * rather than when a destructive call first needs it. A missing GPU SKU
 * noticed inside the lifecycle could only print a line and return, which
 * records no failure and leaves the exit code at 0 — so a requested GPU run
 * would silently not happen and the harness would call it a pass.
 */
const argErrors = [];
if (tier >= 2 && !profile) {
  argErrors.push('--profile is required for tier 2 and above: it creates and deletes real resources.');
}
if (withGpu && tier < 2) {
  // Tier 1 is documented as read-only, and a GPU order is the most expensive
  // create in the harness.
  argErrors.push('--gpu needs --tier 2 or above: tier 1 is read-only and a GPU order is not.');
}
if (withGpu && !profile) {
  argErrors.push('--profile is required with --gpu: it places a real order.');
}
if (withGpu && !GPU_SKU) {
  argErrors.push('--gpu needs --gpu-sku: a series offers several SKUs at one GPU count.');
}
if (withGpu && !GPU_SSH_KEY) {
  argErrors.push('--gpu needs --gpu-ssh-key: the order is placed with a key addressed by id.');
}
if (tier >= 3 && !TEST_EMAIL_BASE) {
  argErrors.push('--test-email is required for tier 3: it invites a real user and mails that address.');
}
if (tier >= 3 && TEST_EMAIL_BASE && !TEST_EMAIL_BASE.includes('@')) {
  argErrors.push(`--test-email must be an address, not ${JSON.stringify(TEST_EMAIL_BASE)}.`);
}
if (argErrors.length > 0) {
  // Before the key directory is created below, so a refusal leaves nothing
  // behind.
  process.stderr.write(`\n${argErrors.map((e) => `  ${e}`).join('\n')}\n${USAGE}`);
  process.exit(2);
}
/**
 * Where the issued API key lands. `auth key create` refuses to run without a
 * destination, because the key is returned once and nowhere else, and with no
 * destination this tier aborts on an undefined id — taking the rest of tier 3
 * with it, so key status, local profiles and the audit-log export go
 * unexercised. A file outside the repo, rather than
 * `--save-to`, which would write a live credential into the real config.
 *
 * In a directory of its own, created 0700, rather than loose in the shared
 * temp directory, and removed by cleanup and again on a normal exit. A signal
 * death runs neither, which is why the name carries a prefix and every run
 * sweeps the ones earlier runs left. The key's name is printed when it is
 * issued, never the key, so an interrupted run leaves the operator something
 * to revoke it by.
 */
const KEY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gpcn-conformance-'));
const KEY_OUT = path.join(KEY_DIR, `${TAG}-key.txt`);
const removeKeyDir = () => {
  try {
    fs.rmSync(KEY_DIR, { recursive: true, force: true });
  } catch {
    // The directory may already be gone; that is the wanted state.
  }
};
process.on('exit', removeKeyDir);
// No SIGINT or SIGTERM handler, deliberately. One can never run: this
// harness is synchronous top-level code around blocking spawnSync calls, so
// the event loop never turns between registering a handler and process.exit
// at the end. Registering one only overrides the default terminate
// disposition, which makes the run impossible to stop — Ctrl-C kills the
// child CLI, one command records a failure and the run carries on creating
// and deleting resources, with SIGKILL the only way out. Without the handlers
// the default disposition stops the run at once.
//
// Nor can a handler remove the key directory: a signal death runs no 'exit'
// listener, so the key directory outlives the run. Rather than pretend
// otherwise, the directory is named so it can be found, and every run sweeps
// the ones that earlier runs left.
for (const name of fs.readdirSync(os.tmpdir())) {
  if (!name.startsWith('gpcn-conformance-')) continue;
  const stale = path.join(os.tmpdir(), name);
  if (stale === KEY_DIR) continue;
  try {
    // An hour is comfortably longer than a tier-3 run and short enough that
    // a key from a killed run does not sit there until the next reboot.
    if (Date.now() - fs.statSync(stale).mtimeMs < 60 * 60 * 1000) continue;
    fs.rmSync(stale, { recursive: true, force: true });
  } catch {
    // Another run may own it, or it may already be gone. Either is fine.
  }
}

const results = [];
const created = [];
let currentGroup = 'setup';

const ESC = String.fromCharCode(27);
const c = (n, s) => `${ESC}[${n}m${s}${ESC}[0m`;
const green = (s) => c(32, s);
const red = (s) => c(31, s);
const dim = (s) => c(90, s);

function cli(args, { expectFail = false, label = null, quiet = false, path: explicitPath = null } = {}) {
  const full = profile ? ['--profile', profile, ...args] : args;
  const res = spawnSync(process.execPath, [CLI, ...full], {
    encoding: 'utf8',
    timeout: 25 * 60 * 1000,
    // GPCN_DEBUG prints the whole API error body, on stderr, so stdout stays
    // parseable. It is on because a failure here is often the only sighting of
    // a rare one: a refused VM restart can print "An error occurred while
    // attempting to reset virtual machine" and nothing else. Without the body
    // there is no way to tell that apart from the CLI dropping it.
    env: { ...process.env, GPCN_DEBUG: '1' },
  });
  const ran = typeof res.status === 'number';
  const ok = scoreRun(res.status, expectFail);
  // The command path only: walk until the first flag, keeping every level.
  // Not the first three non-flag tokens, which would sweep up ids and flag
  // values, so `distinct commands` would count arguments rather than commands
  // and overstate the sweep.
  const commandName = explicitPath ?? commandPath(args);
  const name = label ?? commandName;

  results.push({
    group: currentGroup,
    command: name,
    path: commandName,
    args: args.join(' '),
    ok,
    status: res.status,
    // A pass keeps two lines; a failure keeps everything, because the error
    // body is the whole reason for reading this file afterwards. Capped so one
    // pathological response cannot bloat the JSON log.
    stderr: (res.stderr ?? '')
      .trim()
      .split('\n')
      .slice(0, ok ? 2 : 200)
      .join(ok ? ' | ' : '\n'),
  });

  if (!quiet) {
    process.stdout.write(`${ok ? green('  ok  ') : red(' FAIL ')} ${name}\n`);
    if (!ok) {
      // A run that never started has no exit code and no stderr worth
      // quoting; say what actually went wrong instead.
      const why = ran
        ? `exit ${res.status}: ${(res.stderr ?? '').trim().split('\n')[0]}`
        : `did not run: ${res.error?.message ?? 'no exit status'}`;
      process.stdout.write(dim(`        ${why}\n`));
    }
  }
  return { ok, stdout: res.stdout ?? '', stderr: res.stderr ?? '', status: res.status };
}

function json(args) {
  const r = cli([...args, '--output', 'json'], { quiet: true });
  if (!r.ok) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}

/** Records a create, refusing to continue if it produced no id. */
function track(kind, id, extra = {}) {
  if (!id) throw new Error(`${kind}: create returned no id — refusing to wait on nothing`);
  created.push({ kind, id, ...extra });
  process.stdout.write(dim(`        created ${kind} ${id}\n`));
  return id;
}

function group(name) {
  currentGroup = name;
  process.stdout.write(`\n${c(36, `── ${name} `.padEnd(66, '─'))}\n`);
}

/**
 * Refuses to run anything destructive against an API this was not pointed at
 * on purpose.
 *
 * The profile is named on the command line — every destructive tier requires
 * it — but naming one says nothing about where it points. Tier 2 creates and
 * deletes resources and tier 3 invites users and revokes keys, so a profile
 * whose baseUrl is not the one the operator had in mind is the difference
 * between exercising a test tenant and rearranging a real one.
 * The endpoint is read back from the CLI, resolved as every request resolves
 * it: the environment over the profile over the default.
 */
function confirmTarget() {
  // `auth show` reports the base URL in effect: the profile's, the
  // environment's or the default, which is where the requests will go.
  const shown = json(['auth', 'show']);
  const endpoint = typeof shown?.baseUrl === 'string' ? shown.baseUrl : undefined;
  if (!endpoint) {
    // Loudly, rather than carrying a placeholder into the guard and the log.
    process.stderr.write(red('\n  Could not read the endpoint back from `auth show`.\n'));
    process.exit(2);
  }
  // tenant get rather than auth whoami: it names the tenant, which is the
  // thing being confirmed.
  const who = json(['tenant', 'get']) ?? {};
  // `indexOf` returns -1 when the flag is absent, and argv[0] is then the
  // first positional — so, read that way, pasting the endpoint back without
  // the flag name matches it and opens the guard. `null` never equals the
  // endpoint.
  const expected = argv.includes('--target') ? argv[argv.indexOf('--target') + 1] : null;

  process.stdout.write(`  endpoint  ${endpoint}\n`);
  process.stdout.write(`  tenant    ${who.name ?? who.id ?? '(unknown)'} (${who.entityTypeCode ?? '?'})\n`);

  if (tier === 1 && !withGpu) return endpoint; // reads nothing can harm

  // Without a key nothing authenticates, so every case would fail and the
  // run would read as an outage of the whole tenant.
  if (shown.sources?.apiKey === 'unset') {
    process.stdout.write(
      red(`\n  Refusing to run tier ${tier}: the profile has no API key. Run gpcn auth init for it first.\n`),
    );
    process.exit(2);
  }

  const isTestEndpoint = /staging|test|dev/i.test(endpoint);
  if (!isTestEndpoint && expected !== endpoint) {
    process.stdout.write(
      red(
        `\n  Refusing to run tier ${tier}${withGpu ? ' with --gpu' : ''} against ${endpoint}.\n` +
          `  This tier creates and deletes real resources. That endpoint does not look\n` +
          `  like a test environment, and no --target was given to say it was meant.\n\n` +
          `  Point the CLI at a test profile, or re-run with:\n    --target ${endpoint}\n`,
      ),
    );
    process.exit(2);
  }
  if (!isTestEndpoint) {
    // Names the value that was actually compared, so the message cannot
    // outrun the check it reports on.
    process.stdout.write(red(`  running destructively against ${endpoint} because --target ${expected} named it\n`));
  }
  return endpoint;
}

/** Counts of everything the tenant holds, so the run can be proved clean. */
function snapshot() {
  // `null` when the read failed or answered something unparseable, never 0.
  // Scoring "could not look" as "nothing there" blinds the drift detector to
  // exactly the envelope change that triggers an abort: both sides read 0,
  // the row says `same`, and the run reports clean.
  const count = (args) => {
    const d = json(args);
    if (Array.isArray(d)) return d.length;
    if (Array.isArray(d?.data)) return d.data.length;
    return null;
  };
  return {
    vm: count(['vm', 'list', '--all']),
    gpu: count(['gpu', 'list', '--all']),
    vpc: count(['vpc', 'list', '--all']),
    volume: count(['volume', 'list', '--all']),
    l2: count(['l2-segment', 'list', '--all']),
    resourceGroup: count(['resource-group', 'list', '--all']),
    sshKey: count(['ssh-key', 'list', '--all']),
    customImage: count(['custom-image', 'list', '--all']),
    role: count(['role', 'list']),
    user: count(['user', 'list', '--all']),
    // Tier 3 issues an API key, the most sensitive thing this harness
    // creates. Without this counter the cleanliness proof cannot see a key
    // left behind.
    apiKey: count(['auth', 'key', 'list', '--all']),
  };
}

// ───────────────────────────────────────────────────────────────── tier 1 ──
function tier1() {
  group('tier 1 — authentication and identity');
  cli(['auth', 'whoami']);
  cli(['auth', 'check']);
  cli(['auth', 'show']);
  cli(['auth', 'two-factor']);
  cli(['auth', 'key', 'list']);
  cli(['auth', 'key', 'roles']);
  cli(['auth', 'key', 'expiration-options']);
  cli(['tenant', 'list']);
  cli(['tenant', 'get']);
  cli(['config', 'show']);
  cli(['config', 'profile', 'list']);

  group('tier 1 — catalog');
  cli(['dc']);
  cli(['dc', '--vpc']);
  cli(['dc', '--gpu']);
  cli(['dc', '--l2']);
  cli(['inventory', 'vm-sizes', '--datacenter', DC]);
  cli(['inventory', 'volume-sizes', '--datacenter', DC]);
  cli(['inventory', 'images', '--datacenter', DC]);
  cli(['inventory', 'rescue-isos', '--datacenter', DC]);
  cli(['gpu', 'inventory']);

  group('tier 1 — listings');
  cli(['vm', 'list']);
  cli(['vm', 'list', '--all']);
  cli(['gpu', 'list']);
  cli(['vpc', 'list']);
  cli(['vpc', 'list', '--datacenter', DC]);
  cli(['volume', 'list']);
  cli(['l2-segment', 'list']);
  cli(['resource-group', 'list']);
  cli(['ssh-key', 'list', '--all']);
  cli(['ssh-key', 'algorithms']);
  cli(['custom-image', 'list']);
  cli(['role', 'list']);
  cli(['role', 'list', '--assignable']);
  cli(['user', 'list']);
  cli(['user', 'me']);
  cli(['user', 'me', '--permissions']);

  group('tier 1 — audit and metrics');
  cli(['audit-log', 'events', '--limit', '5']);
  cli(['audit-log', 'summary']);
  cli(['audit-log', 'export', 'list']);
  cli(['metrics', 'months']);
  cli(['metrics', 'usage']);

  group('tier 1 — detail views, resolved by name');
  const keys = json(['ssh-key', 'list']);
  const key = Array.isArray(keys) ? keys[0] : keys?.data?.[0];
  if (key?.name) cli(['ssh-key', 'get', key.name], { label: 'ssh-key get (by name)', path: 'ssh-key get' });
  const roles = json(['role', 'list']);
  const role = Array.isArray(roles) ? roles[0] : roles?.data?.[0];
  if (role?.name) cli(['role', 'get', role.name], { label: 'role get (by name)', path: 'role get' });

  group('tier 1 — failure paths report cleanly');
  cli(['vm', 'get', 'no-such-vm-anywhere'], {
    expectFail: true,
    label: 'vm get (unknown name fails)',
    path: 'vm get',
  });
  cli(['job', 'get', '00000000-0000-4000-8000-000000000000'], {
    expectFail: true,
    label: 'job get (unknown id fails)',
  });
}

// ───────────────────────────────────────────────────────────────── tier 2 ──
function tier2() {
  group('tier 2 — ssh key lifecycle');
  const pub = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDpiC7mUZciOtCcSe2CJTfz0h0qbfAw3WkgYO3Wk/Lg8 conformance';
  // In the private key directory, not the repository root. Written beside the
  // source, any abort before its removal — and the id lookup right after it
  // is the harness's own fail-fast — would leave a `.clicheck-<stamp>.pub` in
  // a working tree.
  const keyFile = path.join(KEY_DIR, `${TAG}.pub`);
  fs.writeFileSync(keyFile, pub + '\n');
  cli(['ssh-key', 'create', '--name', `${TAG}-key`, '--public-key-file', keyFile]);
  const keyList = json(['ssh-key', 'list', '--search', `${TAG}-key`]);
  const keyId = (Array.isArray(keyList) ? keyList : (keyList?.data ?? [])).find((k) => k.name === `${TAG}-key`)?.id;
  track('ssh-key', keyId);
  fs.rmSync(keyFile, { force: true });
  cli(['ssh-key', 'rename', keyId, '--name', `${TAG}-key2`]);
  cli(['ssh-key', 'get', keyId]);

  group('tier 2 — resource group lifecycle');
  cli(['resource-group', 'create', '--name', `${TAG}-rg`, '--description', 'CLI conformance run']);
  const rgs = json(['resource-group', 'list', '--search', `${TAG}-rg`]);
  const rgId = (Array.isArray(rgs) ? rgs : (rgs?.data ?? [])).find((g) => g.name === `${TAG}-rg`)?.id;
  track('resource-group', rgId);
  cli(['resource-group', 'get', rgId]);
  cli(['resource-group', 'update', rgId, '--description', 'updated']);

  group('tier 2 — vpc, subnet and security group');
  cli(['vpc', 'create', '--name', `${TAG}-vpc`, '--cidr', '10.99.0.0/16', '--datacenter', DC, '--wait']);
  const vpcs = json(['vpc', 'list', '--search', `${TAG}-vpc`]);
  const vpcId = track(
    'vpc',
    (Array.isArray(vpcs) ? vpcs : (vpcs?.data ?? [])).find((v) => v.name === `${TAG}-vpc`)?.id,
  );
  cli(['vpc', 'get', vpcId]);
  cli(['vpc', 'update', vpcId, '--description', 'CLI conformance run']);

  cli(['vpc', 'nsg', 'create', vpcId, '--name', `${TAG}-sg`, '--rule', 'ingress tcp 443 0.0.0.0/0', '--wait']);
  const nsgs = json(['vpc', 'nsg', 'list', vpcId]);
  const nsgId = (Array.isArray(nsgs) ? nsgs : (nsgs?.data ?? [])).find((g) => g.name === `${TAG}-sg`)?.id;
  track('nsg', nsgId, { vpcId });
  cli(['vpc', 'nsg', 'get', vpcId, nsgId]);
  cli([
    'vpc',
    'nsg',
    'rule',
    'add',
    vpcId,
    nsgId,
    '--protocol',
    'tcp',
    '--port',
    '22',
    '--cidr',
    '10.99.0.0/16',
    '--wait',
  ]);
  const nsgDetail = json(['vpc', 'nsg', 'get', vpcId, nsgId]);
  const ruleId = nsgDetail?.rules?.[0]?.id;
  if (ruleId) cli(['vpc', 'nsg', 'rule', 'remove', vpcId, nsgId, ruleId, '--wait']);

  cli(['vpc', 'subnet', 'create', vpcId, '--name', `${TAG}-sn`, '--prefix', '24', '--nsg', nsgId, '--wait']);
  const subnets = json(['vpc', 'subnet', 'list', vpcId]);
  const subnetId = (Array.isArray(subnets) ? subnets : (subnets?.data ?? [])).find((s) => s.name === `${TAG}-sn`)?.id;
  track('subnet', subnetId, { vpcId });
  cli(['vpc', 'subnet', 'update', vpcId, subnetId, '--description', 'conformance']);
  cli(['vpc', 'subnet', 'interfaces', vpcId, subnetId]);

  // Rebinding needs a different group: the platform refuses a no-op rebind,
  // and rightly so. Asking to move the subnet to the group it is already on
  // draws that refusal, which reads as a CLI failure.
  cli(['vpc', 'nsg', 'create', vpcId, '--name', `${TAG}-sg2`, '--wait']);
  const nsgs2 = json(['vpc', 'nsg', 'list', vpcId]);
  const nsg2Id = (Array.isArray(nsgs2) ? nsgs2 : (nsgs2?.data ?? [])).find((g) => g.name === `${TAG}-sg2`)?.id;
  track('nsg', nsg2Id, { vpcId });
  cli(['vpc', 'subnet', 'set-nsg', vpcId, subnetId, '--nsg', nsg2Id, '--wait']);

  group('tier 2 — public address lifecycle');
  const ip = json(['vpc', 'public-ip', 'acquire', vpcId, '--wait']);
  track('publicip', ip?.resource?.id ?? ip?.id, { vpcId });
  cli(['vpc', 'public-ip', 'list', vpcId]);

  group('tier 2 — l2 segment lifecycle');
  cli(['l2-segment', 'create', '--name', `${TAG}-l2`, '--datacenter', DC, '--wait']);
  const l2s = json(['l2-segment', 'list', '--search', `${TAG}-l2`]);
  const l2Id = (Array.isArray(l2s) ? l2s : (l2s?.data ?? [])).find((s) => s.name === `${TAG}-l2`)?.id;
  track('l2', l2Id);
  cli(['l2-segment', 'get', l2Id]);
  cli(['l2-segment', 'update', l2Id, '--description', 'conformance']);
  cli(['l2-segment', 'interfaces', l2Id]);

  group('tier 2 — volume lifecycle');
  // The type is named because one site can offer the same size in more than
  // one, and the CLI rightly refuses to guess which was meant.
  cli([
    'volume',
    'create',
    '--name',
    `${TAG}-vol`,
    '--datacenter',
    DC,
    '--size',
    '256',
    '--type',
    VOLUME_TYPE,
    '--wait',
  ]);
  const vols = json(['volume', 'list', '--search', `${TAG}-vol`]);
  const volId = (Array.isArray(vols) ? vols : (vols?.data ?? [])).find((v) => v.name === `${TAG}-vol`)?.id;
  track('volume', volId);
  cli(['volume', 'get', volId]);
  cli(['volume', 'available-vms', volId]);
  cli(['volume', 'events', volId, '--limit', '5']);

  group('tier 2 — virtual machine lifecycle');
  const image = 'Ubuntu 24.04 LTS';
  const vm = json([
    'vm',
    'create',
    '--name',
    `${TAG}-vm`,
    '--datacenter',
    DC,
    '--image',
    image,
    '--size',
    'vm-gen-micro-1',
    '--subnet',
    subnetId,
    '--ssh-key',
    keyId,
    '--wait',
  ]);
  const vmId = track('vm', vm?.jobs?.[0]?.resource?.id ?? vm?.jobs?.[0]?.job?.resourceId ?? findVmId(`${TAG}-vm`));
  cli(['vm', 'get', vmId]);
  cli(['vm', 'nic', vmId, '--nic', '1']);
  cli(['vm', 'events', vmId, '--limit', '5']);
  cli(['vm', 'update', vmId, '--name', `${TAG}-vm2`]);
  cli(['vm', 'console', vmId]);
  cli(['vm', 'rescue-status', vmId]);
  // Recorded on a successful attach and dropped again on a successful detach,
  // so cleanup can undo it. `cli()` records a failure and returns rather than
  // throwing, so without this a detach that timed out would leave the volume
  // attached — and an attached volume blocks the machine delete, which blocks
  // the subnet, the group and the VPC. One failed detach would strand the
  // whole run.
  if (cli(['volume', 'attach', volId, '--vm', vmId, '--wait']).ok) {
    created.push({ kind: 'attachment', id: volId, vmId });
  }
  if (cli(['volume', 'detach', volId, '--yes', '--wait']).ok) {
    const at = created.findIndex((r) => r.kind === 'attachment' && r.id === volId);
    if (at !== -1) created.splice(at, 1);
  }
  // --wait on the power commands, rather than a status poller of this
  // harness's own. Without it, start is sent while the machine is still
  // powering off and the attach is then refused because the machine is still
  // powering off.
  cli(['vm', 'stop', vmId, '--wait']);
  cli(['vm', 'start', vmId, '--wait']);
  cli(['vm', 'restart', vmId, '--wait']);
  cli(['vm', 'attach-network', vmId, '--l2-segment', l2Id, '--wait']);
  const nics = json(['vm', 'get', vmId]);
  const extraNic = nics?.networkInterfaces?.find((n) => !n.isPrimary && !n.primary);
  if (extraNic?.id) cli(['vm', 'detach-network', vmId, '--nic', extraNic.id, '--yes', '--wait']);

  group('tier 2 — jobs');
  const events = json(['audit-log', 'events', '--limit', '25']);
  const jobId = firstJobId(events);
  if (jobId) {
    cli(['job', 'get', jobId]);
    cli(['job', 'wait', jobId, '--timeout', '60', '--quiet']);
  } else {
    process.stdout.write(dim('        no job id among the newest audit events; job probes skipped\n'));
  }
}

function findVmId(name) {
  const vms = json(['vm', 'list', '--search', name]);
  return (Array.isArray(vms) ? vms : (vms?.data ?? [])).find((v) => v.name === name)?.id;
}

// ───────────────────────────────────────────────────────────────── tier 3 ──
function tier3() {
  group('tier 3 — roles');
  cli(['role', 'create', '--name', `${TAG}-role`, '--display-name', 'CLI conformance', '--permission', 'vm:read']);
  const roles = json(['role', 'list']);
  const roleId = (Array.isArray(roles) ? roles : (roles?.data ?? [])).find((r) => r.name === `${TAG}-role`)?.id;
  track('role', roleId);
  cli(['role', 'get', roleId]);
  cli(['role', 'update', roleId, '--description', 'conformance run']);

  group('tier 3 — users and invitations');
  cli(['user', 'invite', '--email', TEST_EMAIL, '--first-name', 'Conformance', '--last-name', 'Run']);
  const users = json(['user', 'list', '--search', TEST_EMAIL]);
  const userId = (Array.isArray(users) ? users : (users?.data ?? [])).find((u) => u.email === TEST_EMAIL)?.id;
  track('user', userId, { email: TEST_EMAIL });
  cli(['user', 'get', userId]);
  cli(['user', 'roles', userId]);
  cli(['user', 'resource-groups', userId]);
  cli(['user', 'update', userId, '--first-name', 'Conformance2']);
  cli(['user', 'resend-invite', userId]);
  const rg = created.find((r) => r.kind === 'resource-group');
  if (rg) {
    cli(['resource-group', 'add-member', rg.id, '--user', userId]);
    cli(['user', 'assign-resource-group', userId, '--resource-group', rg.id]);
    cli(['resource-group', 'remove-member', rg.id, '--user', userId, '--yes']);
  }
  if (roleId) {
    cli(['user', 'assign-role', userId, '--role', roleId]);
    cli(['user', 'revoke-role', userId, '--role', roleId, '--yes']);
  }

  group('tier 3 — api keys');
  const issued = cli(['auth', 'key', 'create', '--name', `${TAG}-key`, '--role', 'tenant-user', '--out', KEY_OUT]);
  // Said here, not only in the summary. A signal stops the run without
  // reaching cleanup or the report, and this is the one resource that keeps
  // working on the tenant after the process is gone — so the operator needs
  // the handle at the moment it is issued, not at an end that may not come.
  //
  // Only when one was actually issued, and carrying the profile every other
  // call here carries: a revoke command without it addresses the wrong
  // tenant, which is the one mistake this line exists to prevent.
  if (issued.ok) {
    process.stdout.write(
      dim(`        a live API key now exists as ${TAG}-key. If this run is interrupted, revoke it with:` + '\n'),
    );
    const where = profile ? `--profile ${profile} ` : '';
    process.stdout.write(dim(`          gpcn ${where}auth key revoke ${TAG}-key` + '\n'));
  }
  const keys = json(['auth', 'key', 'list', '--all']);
  const apiKeyId = (Array.isArray(keys) ? keys : (keys?.data ?? [])).find((k) => k.name === `${TAG}-key`)?.id;
  track('api-key', apiKeyId);
  cli(['auth', 'key', 'status', apiKeyId, '--disable']);
  cli(['auth', 'key', 'status', apiKeyId, '--enable']);

  group('tier 3 — local profiles');
  cli(['config', 'profile', 'create', `${TAG}-profile`]);
  created.push({ kind: 'profile', id: `${TAG}-profile` });
  cli(['config', 'profile', 'list']);

  group('tier 3 — audit log export');
  const end = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  cli(['audit-log', 'export', 'create', '--start', start, '--end', end, '--wait', '--timeout', '600']);
  const exports = json(['audit-log', 'export', 'list']);
  const exportId = (Array.isArray(exports) ? exports : (exports?.data ?? []))[0]?.id;
  if (exportId) cli(['audit-log', 'export', 'get', exportId]);
}

// ──────────────────────────────────────────────────────────────────── gpu ──
function gpuLifecycle() {
  group('gpu — full lifecycle (this one costs money)');
  // The SKU and key requirements are refused on the command line, not here:
  // a printed line and a bare `return` records no failure and leaves the exit
  // code at 0 — so a requested GPU run would silently not happen and the
  // harness would report success.
  cli([
    'gpu',
    'create',
    '--name',
    `${TAG}-gpu`,
    '--datacenter',
    GPU_DC,
    '--series',
    GPU_SERIES,
    '--gpu-count',
    '1',
    '--sku-code',
    GPU_SKU,
    '--ssh-key',
    // The key named on the command line, which --gpu requires, rather than
    // the key tier 2 has just made: --gpu also requires tier 2, so that key
    // is always there, and preferring it would make the flag mandatory and
    // its value unusable.
    GPU_SSH_KEY,
    '--wait',
  ]);
  const gpus = json(['gpu', 'list', '--search', `${TAG}-gpu`]);
  const gpuId = (Array.isArray(gpus) ? gpus : (gpus?.data ?? [])).find((g) => g.name === `${TAG}-gpu`)?.id;
  // Tracked unconditionally, as every other create is, so a lookup that comes
  // back empty stops the run where the miss happens. Guarded with `if`, it
  // leaves a billable GPU instance running and untracked, with the run
  // carrying on.
  track('gpu', gpuId);
  cli(['gpu', 'get', gpuId]);
  cli(['gpu', 'update', gpuId, '--name', `${TAG}-gpu2`]);
  cli(['gpu', 'events', gpuId, '--limit', '5']);
}

// ──────────────────────────────────────────────────────────────── cleanup ──
/** Reverse dependency order. A wrong order here leaves resources behind. */
const CLEANUP = [
  // First: an attached volume blocks the machine delete below it, and every
  // delete after that one depends on the machine being gone.
  ['attachment', (r) => ['volume', 'detach', r.id, '--yes', '--wait']],
  ['vm', (r) => ['vm', 'delete', r.id, '--release-public-ips', '--yes', '--wait']],
  ['gpu', (r) => ['gpu', 'delete', r.id, '--yes', '--wait']],
  ['volume', (r) => ['volume', 'delete', r.id, '--yes', '--wait']],
  ['publicip', (r) => ['vpc', 'public-ip', 'release', r.vpcId, r.id, '--yes', '--wait']],
  ['subnet', (r) => ['vpc', 'subnet', 'delete', r.vpcId, r.id, '--yes', '--wait']],
  ['nsg', (r) => ['vpc', 'nsg', 'delete', r.vpcId, r.id, '--yes', '--wait']],
  ['vpc', (r) => ['vpc', 'delete', r.id, '--yes', '--wait']],
  ['l2', (r) => ['l2-segment', 'delete', r.id, '--yes', '--wait']],
  ['user', (r) => ['user', 'delete', r.id, '--yes']],
  ['role', (r) => ['role', 'delete', r.id, '--yes']],
  ['resource-group', (r) => ['resource-group', 'delete', r.id, '--yes']],
  ['api-key', (r) => ['auth', 'key', 'revoke', r.id, '--yes']],
  ['ssh-key', (r) => ['ssh-key', 'delete', r.id, '--yes']],
  ['profile', (r) => ['config', 'profile', 'delete', r.id, '--yes']],
];

function cleanup() {
  group('cleanup');
  for (const [kind, build] of CLEANUP) {
    for (const r of created.filter((x) => x.kind === kind)) {
      cli(build(r), { label: `cleanup ${kind}` });
    }
  }
  // The key on disk is revoked by the loop above, but a revoked credential
  // left on disk is still a credential left on disk. The whole private
  // directory goes, here and again on exit, whichever comes first.
  removeKeyDir();
  process.stdout.write(dim(`        removed ${KEY_DIR}\n`));
}

// ───────────────────────────────────────────────────────────────── report ──
/**
 * `aborted` is the reason the run stopped early, or null if it ran to the end.
 * It is printed at the top of the summary rather than left to the one red line
 * the catch writes, which sits above the whole cleanup section and scrolls out
 * of sight: the counts below an abort describe only the part of the tier that
 * ran, and read as a verdict they make a stopped tier look like a conformant
 * CLI.
 */
function report(before, after, aborted = null) {
  const pass = results.filter((r) => r.ok).length;
  const fail = results.filter((r) => !r.ok);
  // Counted on the command path, not the display label: a label is sometimes
  // a sentence written for the reader, and the first three non-flag tokens
  // can be ids or flag values rather than a command.
  const commands = new Set(results.map((r) => r.path ?? r.command));

  process.stdout.write(`\n${c(36, '═'.repeat(66))}\n`);
  if (aborted) {
    process.stdout.write(red(`  run stopped early: ${aborted}\n`));
    process.stdout.write(red(`  the counts below cover only what ran before that\n`));
    // The resource that triggered the abort is the one whose id was never
    // found, so cleanup cannot reach it and no snapshot row counts it. Most
    // of them carry the run tag in their name, which is the handle left for
    // removing them — but a public address has no name, so an abort there
    // leaves one the tag cannot find.
    process.stdout.write(red(`  check the tenant for leftovers named ${TAG} and remove them by hand\n`));
    process.stdout.write(red(`  and for a held public address, which carries no name to tag\n\n`));
  }
  process.stdout.write(`  invocations       ${results.length}\n`);
  process.stdout.write(`  passed            ${green(pass)}\n`);
  process.stdout.write(`  failed            ${fail.length ? red(fail.length) : '0'}\n`);
  process.stdout.write(`  distinct commands ${commands.size}\n`);

  process.stdout.write(`\n  tenant before/after\n`);
  let drift = false;
  for (const k of Object.keys(before)) {
    const a = before[k];
    const b = after[k];
    // A count that could not be read is not a count. Two nulls are equal in
    // JavaScript, so treating them as `same` would report a clean row for a
    // kind nobody managed to look at — which is the failure this row exists
    // to catch, not an instance of it passing.
    const unknown = a === null || b === null;
    const same = !unknown && a === b;
    if (!same) drift = true;
    const show = (v) => (v === null ? '?' : v);
    const verdict = unknown ? red('UNKNOWN') : same ? green('same') : red('DRIFT');
    process.stdout.write(`    ${k.padEnd(16)} ${show(a)} -> ${show(b)} ${verdict}\n`);
  }

  if (fail.length) {
    process.stdout.write(`\n${red('  failures')}\n`);
    for (const f of fail) process.stdout.write(`    ${f.command}\n      ${dim(f.args)}\n      ${f.stderr}\n`);
  }

  const out = path.join(root, `conformance-${STAMP}.json`);
  fs.writeFileSync(
    out,
    JSON.stringify({ tier, withGpu, profile, endpoint, dc: DC, aborted, before, after, results }, null, 2),
  );
  process.stdout.write(`\n  full log written to ${path.basename(out)}\n`);
  return fail.length === 0 && !drift;
}

// ─────────────────────────────────────────────────────────────────── main ──
if (!fs.existsSync(CLI)) {
  process.stderr.write('dist/index.js not found — run npm run build first\n');
  process.exit(2);
}

process.stdout.write(c(36, `\nCLI conformance — tier ${tier}${withGpu ? ' + gpu' : ''}, tag ${TAG}\n`));
process.stdout.write(`  profile   ${profile ?? '(active profile)'}\n`);
const endpoint = confirmTarget();
const before = snapshot();
let ok;
/**
 * Set when the run threw — track()'s fail-fast, or anything else. The tier did
 * not finish, so the summary below describes a truncated run and must not be
 * read as a pass: reported as clean, a stopped tier 3 looks like a conformant
 * CLI. `err?.message || String(err)` cannot produce a falsy
 * reason, which is what makes `!aborted` a real guard: `new Error('')` would
 * otherwise set it to the empty string and read as "no abort".
 */
let aborted = null;
try {
  tier1();
  if (tier >= 2) tier2();
  if (tier >= 3) tier3();
  if (withGpu) gpuLifecycle();
} catch (err) {
  aborted = err?.message || String(err);
  process.stdout.write(red(`\n  run stopped: ${aborted}\n`));
} finally {
  if (!keep) cleanup();
  else process.stdout.write(dim('\n  --keep: leaving resources in place\n'));
  const after = snapshot();
  // Report first, so the summary and the JSON log are still written, then
  // refuse to call an aborted run green whatever the counts say. Reversing the
  // operands short-circuits and writes neither.
  ok = report(before, after, aborted) && !aborted;
}
process.exit(ok ? 0 : 1);
