// Copyright (c) GPCN Inc.
// SPDX-License-Identifier: MPL-2.0

import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { commandPath, firstJobId, scoreRun } from './conformanceLib.mjs';

/**
 * Pins the conformance harness's verdict: an aborted run must not report as a
 * clean one.
 *
 * The harness fails fast when a create returns no id, and that throw must not
 * be swallowed by the top-level catch. If it were, cleanup and the summary
 * would run as usual, so the run would print `failed 0`, show every tenant row
 * as `same` and exit 0, although the rest of the tier never ran and the
 * resource that triggered the abort was left behind untracked. The drift
 * snapshot is no backstop: it counts twelve kinds, and security group, subnet
 * and public IP are not among them, so an abort at one of those is invisible.
 *
 * The harness is pinned end to end rather than by extracting its decision into
 * a module. `tsconfig` compiles `src/**` into `dist`, which is what `bin.gpcn`
 * points at, so a `src/lib/conformanceReport.ts` would be built into the
 * shipped bundle as dead code. Importing `conformance.mjs` is not an
 * option either: it parses argv, mkdtemps a key directory and spawns the CLI,
 * all at module scope. So it is run as a real process against a stub CLI.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const HARNESS = path.join(here, 'conformance.mjs');

/**
 * Stands in for `dist/index.js`. The harness resolves the CLI relative to its
 * own location, so copying the real harness into a temporary root and writing
 * this beside it is enough to run the whole thing offline.
 *
 * `auth show` must name an endpoint that looks like a test environment, or
 * `confirmTarget()` refuses tier 2 and exits 2 before anything under test
 * runs. Every `--output json` answers with an empty array, which is what makes
 * tier 2 abort: the harness creates an SSH key, looks for it in the listing,
 * finds nothing and calls `track('ssh-key', undefined)`. The two tier-1 cases
 * that are expected to fail must exit non-zero, or they are scored as
 * failures and the completing run would not be green for the right reason.
 */
const STUB = `#!/usr/bin/env node
const argv = process.argv.slice(2);
const i = argv.indexOf('--profile');
const args = i === -1 ? argv : [...argv.slice(0, i), ...argv.slice(i + 2)];
const positional = args.filter((a) => !a.startsWith('-'));
const joined = positional.join(' ');

if (joined.startsWith('auth show')) {
  // STUB_ENDPOINT lets a case report a production-looking endpoint, which is
  // the only condition under which the destructive guard engages at all.
  const ep = process.env.STUB_ENDPOINT || 'https://api.staging.example';
  // STUB_NO_KEY reports a profile with no API key.
  const apiKey = process.env.STUB_NO_KEY ? 'unset' : 'profile';
  process.stdout.write(JSON.stringify({ profile: 'stub', baseUrl: ep, sources: { apiKey } }) + '\\n');
  process.exit(0);
}
if (joined.startsWith('vm get no-such-vm-anywhere') || joined.startsWith('job get 00000000-')) {
  process.stderr.write('not found\\n');
  process.exit(1);
}
if (args.includes('--output') && args[args.indexOf('--output') + 1] === 'json') {
  process.stdout.write('[]\\n');
  process.exit(0);
}
process.stdout.write('ok\\n');
process.exit(0);
`;

/**
 * The same stub, with every non-JSON command taking a second. The default
 * stub answers instantly, so a tier-1 run is over before a signal could be
 * aimed at it.
 */
const MARK = "const positional = args.filter((a) => !a.startsWith('-'));";
const SLOW_STUB = STUB.replace(
  MARK,
  MARK +
    '\n' +
    "if (!args.includes('--output')) {" +
    ' const sab = new SharedArrayBuffer(4);' +
    ' Atomics.wait(new Int32Array(sab), 0, 0, 1000); }',
);
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Runs the harness in a throwaway root.
 *
 * `args` replaces the default `--tier N --profile stub` when given, so a case
 * can exercise the command-line refusals. `env` adds to the environment,
 * which is how the color case forces color on. `root` is returned so a case
 * can inspect what the run left behind.
 */
function runHarness(tier, { args = null, env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpcn-conformance-pin-'));
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.mkdirSync(path.join(dir, 'dist'));
    fs.copyFileSync(HARNESS, path.join(dir, 'scripts', 'conformance.mjs'));
    // Its helper module travels with it: the harness resolves both from its
    // own location, so a root with only the one file cannot start.
    fs.copyFileSync(path.join(here, 'conformanceLib.mjs'), path.join(dir, 'scripts', 'conformanceLib.mjs'));
    fs.writeFileSync(path.join(dir, 'dist', 'index.js'), STUB);

    const argv = args ?? ['--tier', String(tier), '--profile', 'stub'];
    const res = spawnSync(process.execPath, [path.join(dir, 'scripts', 'conformance.mjs'), ...argv], {
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, ...env },
    });
    const leftBehind = fs.readdirSync(dir);
    const artifactName = leftBehind.find((n) => n.startsWith('conformance-') && n.endsWith('.json'));
    return {
      stdout: (res.stdout ?? '').replace(ANSI, ''),
      stderr: (res.stderr ?? '').replace(ANSI, ''),
      status: res.status,
      leftBehind,
      // Read here rather than by path: the root is removed on the way out.
      artifact: artifactName ? JSON.parse(fs.readFileSync(path.join(dir, artifactName), 'utf8')) : null,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('conformance harness verdict', () => {
  it('names the abort in the summary and exits non-zero when a tier stops early', () => {
    const { stdout, status } = runHarness(2);
    // The abort has to reach the summary. The catch's own red line sits above
    // the whole cleanup section and scrolls out of sight.
    expect(stdout).toMatch(/run stopped early: ssh-key: create returned no id/);
    expect(stdout).toMatch(/the counts below cover only what ran before that/);
    expect(status).toBe(1);
  }, 120000);

  it('records the abort reason in the run artifact, not only on the terminal', () => {
    // The summary scrolls; the JSON is what anyone reads afterwards, and it
    // is the only copy once the terminal is gone.
    const { artifact } = runHarness(2);
    expect(artifact).not.toBeNull();
    expect(artifact.aborted).toMatch(/ssh-key: create returned no id/);
  }, 120000);

  it('leaves the artifact abort field null when the run finished', () => {
    // Without this the case above would pass against a harness that always
    // recorded an abort.
    const { artifact } = runHarness(1);
    expect(artifact).not.toBeNull();
    expect(artifact.aborted).toBeNull();
  }, 120000);

  it('reports a completed run as clean', () => {
    const { stdout, status } = runHarness(1);
    // Without this case the first one would pass against a harness that simply
    // always failed.
    expect(stdout).toMatch(/failed +0/);
    expect(stdout).not.toMatch(/run stopped/);
    expect(status).toBe(0);
  }, 120000);
});

describe('conformance harness refusals', () => {
  // Each of these is documented as required. All are refused before anything
  // is created, which is the part that matters.
  it.each([
    ['tier 2 with no profile', ['--tier', '2'], /--profile is required for tier 2/],
    ['a GPU order on the read-only tier', ['--tier', '1', '--gpu', '--profile', 'stub'], /--gpu needs --tier 2/],
    [
      'a GPU order with no SKU',
      ['--tier', '2', '--gpu', '--profile', 'stub', '--gpu-ssh-key', 'k'],
      /--gpu needs --gpu-sku/,
    ],
    [
      'a GPU order with no key',
      ['--tier', '2', '--gpu', '--profile', 'stub', '--gpu-sku', 's'],
      /--gpu needs --gpu-ssh-key/,
    ],
    ['tier 3 with no test address', ['--tier', '3', '--profile', 'stub'], /--test-email is required for tier 3/],
  ])(
    'refuses %s',
    (_label, args, why) => {
      const { status, stderr, leftBehind } = runHarness(0, { args });
      expect(stderr).toMatch(why);
      expect(status).toBe(2);
      // A refusal writes no run artifact into the working tree. It says
      // nothing about the key directory, which lives under the system
      // temp directory and never under this root — the 'leaves nothing
      // behind' case below is what covers that.
      expect(leftBehind.sort()).toEqual(['dist', 'scripts']);
    },
    120000,
  );

  it('refuses an endpoint pasted back without the flag name', () => {
    // The refusal message hands the operator the endpoint to pass to
    // --target. Retyping it as a bare positional must not satisfy the guard,
    // which it would if the flag's index of -1 were used, since argv[0] is the
    // first positional.
    // Against a production-looking endpoint, which is the only condition
    // under which the guard engages.
    const endpoint = 'https://api.gpcn-prod.example/v1';
    const env = { STUB_ENDPOINT: endpoint };

    const pasted = runHarness(0, { args: [endpoint, '--tier', '2', '--profile', 'stub'], env });
    expect(pasted.stdout).toMatch(/Refusing to run tier 2/);
    expect(pasted.status).toBe(2);
    expect(pasted.stdout).not.toMatch(/because --target/);

    // And the flag itself still works, so the guard is not simply closed.
    const named = runHarness(0, {
      args: ['--tier', '2', '--profile', 'stub', '--target', endpoint],
      env,
    });
    expect(named.stdout).toMatch(/running destructively against .* because --target/);
  }, 120000);

  it('refuses a destructive tier when the profile has no API key', () => {
    const { status, stdout } = runHarness(0, { args: ['--tier', '2', '--profile', 'stub'], env: { STUB_NO_KEY: '1' } });
    expect(stdout).toMatch(/Refusing to run tier 2: the profile has no API key/);
    expect(status).toBe(2);
  }, 120000);

  it('reads the endpoint from auth show, with color forced on as in CI', () => {
    // Holds the JSON read of `auth show`: its baseUrl is the endpoint the
    // guard compares, and color, forced on in CI or a shell, must not touch it.
    const { status, stdout } = runHarness(1, { env: { FORCE_COLOR: '1' } });
    // The endpoint line specifically: the tenant line legitimately reads
    // `(unknown)` against this stub, so a whole-output match would pass for
    // the wrong reason.
    expect(stdout).toMatch(/endpoint\s+https:\/\/api\.staging\.example/);
    expect(status).toBe(0);
  }, 120000);
});

describe('what the harness counts', () => {
  it('counts commands, not the arguments they were given', () => {
    // Keeping the first three non-flag tokens would land ids and flag values
    // in the name, and `distinct commands` would count argument combinations —
    // overstating how much of the CLI a run had covered.
    expect(commandPath(['vm', 'list', '--output', 'json'])).toBe('vm list');
    expect(commandPath(['vpc', 'nsg', 'rule', 'add', '11111111-2222-4333-8444-555555555555', '--wait'])).toBe(
      'vpc nsg rule add',
    );
    expect(commandPath(['vm', 'get', '11111111-2222-4333-8444-555555555555'])).toBe('vm get');
    expect(commandPath(['vpc', 'subnet', 'delete', 'clicheck-123456-sub', '--yes'])).toBe('vpc subnet delete');
  });

  it('keeps a bare tenant name out of the path, because the heuristic cannot see one', () => {
    // The three calls that pass one — an SSH key named by its owner, a role
    // name, the deliberately unknown machine — give cli() an explicit path
    // rather than asking this to guess. Left to the heuristic they are kept,
    // which is what this records: it is a heuristic, and its docblock must not
    // claim a property those calls falsify.
    expect(commandPath(['ssh-key', 'get', 'Jane D - SSH Key'])).toBe('ssh-key get Jane D - SSH Key');
    expect(commandPath(['role', 'get', 'tenant-user'])).toBe('role get tenant-user');
  });

  it('scores a run that never started as a failure', () => {
    // status is null when the process never ran. Compared to 0, it makes an
    // expectFail case pass, so the checks that prove a refusal happens are
    // the likeliest to report success for a command that never ran at all.
    expect(scoreRun(null, true)).toBe(false);
    expect(scoreRun(null, false)).toBe(false);
    expect(scoreRun(undefined, true)).toBe(false);
    // And the ordinary readings are unchanged.
    expect(scoreRun(0, false)).toBe(true);
    expect(scoreRun(1, false)).toBe(false);
    expect(scoreRun(1, true)).toBe(true);
    expect(scoreRun(0, true)).toBe(false);
  });
});

describe('stopping a run', () => {
  it('dies on a signal instead of running the rest of the tier', async () => {
    // SIGINT and SIGTERM handlers could never run here: the harness is
    // synchronous top-level code around blocking spawnSync calls, so the
    // event loop never turns for a callback to fire on. Registering them would
    // only override the default terminate disposition, making the process
    // strictly harder to stop than not registering them at all — Ctrl-C would
    // kill the child CLI, one command would record a failure, and the run
    // would carry on creating and deleting resources with SIGKILL the only way
    // out, so a SIGTERM five seconds in would produce a completed run and
    // exit 1.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpcn-conformance-pin-'));
    // The child mkdtemps a key directory of its own, and the TMPDIR
    // redirect below is what puts that inside this root rather than beside
    // it. Recorded before, so what the child added can be told from what was
    // already there — as a set difference rather than an equality, because
    // an equality also fails when something else creates or removes one of
    // these while this runs, and that is not this test's business.
    const sharedConformanceDirs = () =>
      new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gpcn-conformance-')));
    const sharedBefore = sharedConformanceDirs();
    let child;
    try {
      fs.mkdirSync(path.join(dir, 'scripts'));
      fs.mkdirSync(path.join(dir, 'dist'));
      fs.copyFileSync(HARNESS, path.join(dir, 'scripts', 'conformance.mjs'));
      fs.copyFileSync(path.join(here, 'conformanceLib.mjs'), path.join(dir, 'scripts', 'conformanceLib.mjs'));
      fs.writeFileSync(path.join(dir, 'dist', 'index.js'), SLOW_STUB);

      child = spawn(
        process.execPath,
        [path.join(dir, 'scripts', 'conformance.mjs'), '--tier', '1', '--profile', 'stub'],
        {
          // This root is the child’s temporary directory, so the key
          // directory it mkdtemps lands inside it and goes with it. Left on
          // the shared one, the only way to clear it afterwards is a sweep
          // by prefix, which is not this run’s to make.
          env: { ...process.env, TMP: dir, TEMP: dir, TMPDIR: dir },
        },
      );
      const ended = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
      let seen = '';
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no ok line within 30s')), 30000);
        child.stdout.on('data', (chunk) => {
          seen += String(chunk);
          if (/ ok /.test(seen)) {
            clearTimeout(timer);
            resolve();
          }
        });
      });

      child.kill('SIGTERM');
      const finished = await Promise.race([ended, new Promise((resolve) => setTimeout(() => resolve(null), 8000))]);
      // It stopped, rather than running all 73 invocations to completion.
      expect(finished).not.toBeNull();
      expect(finished.signal ?? finished.code).not.toBe(0);
      // And nothing wrote a run artifact, because the run did not finish.
      expect(fs.readdirSync(dir).some((n) => n.startsWith('conformance-'))).toBe(false);
      // The child's key directory landed inside this root.
      expect(fs.readdirSync(dir).some((n) => n.startsWith('gpcn-conformance-'))).toBe(true);
      // And it added nothing to the shared temp. A sweep by prefix would
      // clear a concurrent run's directory as well, so the containment has
      // to hold rather than be tidied up after. Only what appeared is
      // checked: anything that vanished meanwhile belongs to another run.
      const appeared = [...sharedConformanceDirs()].filter((n) => !sharedBefore.has(n));
      expect(appeared).toEqual([]);
    } finally {
      // The child first: if the race above timed out it is still running,
      // and removing the root under it orphans a process that goes on
      // spawning.
      child?.kill('SIGKILL');
      // Nothing else to chase: the child was given this root as its own
      // temporary directory, so its key directory is inside it. Sweeping
      // the shared one by prefix takes away a live key directory belonging
      // to whatever else is running, and narrowing that to entries new
      // since the spawn still catches a run that started while this one did.
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('registers no signal handler, because one here could never run', () => {
    // A source guard on purpose. Windows has no real signals — a kill is a
    // forced terminate — so the case above cannot tell a harness without
    // signal handlers from one with them on this platform, and that is where
    // it is usually run.
    //
    // What it guards: the harness is synchronous top-level code around
    // blocking spawnSync calls, so the event loop never turns and a
    // process.on(SIGTERM) callback is never invoked. Registering one only
    // suppresses the default terminate disposition, which leaves SIGKILL as
    // the only way to stop a destructive run.
    const source = fs.readFileSync(HARNESS, 'utf8');
    expect(source).not.toContain("process.on('SIGINT'");
    expect(source).not.toContain("process.on('SIGTERM'");
    // Nor the loop form, one registration per signal name.
    expect(source).not.toContain('process.on(signal');
  });

  it('sweeps the key directory a killed run left behind', () => {
    // A signal death runs no exit listener, so the directory holding a live
    // API key outlives the run. It is named so it can be found, and every
    // run clears the ones earlier runs left.
    const stale = fs.mkdtempSync(path.join(os.tmpdir(), 'gpcn-conformance-'));
    fs.writeFileSync(path.join(stale, 'stale-key.txt'), 'gpcn_notarealkey');
    const old = Date.now() - 3 * 60 * 60 * 1000;
    fs.utimesSync(stale, old / 1000, old / 1000);

    runHarness(1);

    expect(fs.existsSync(stale)).toBe(false);
  }, 120000);
});

describe('finding a job in the audit log', () => {
  it('reads the job id off the event context, skipping rows that name none', () => {
    const jobId = '0b6f3c1e-2d4a-4e5b-9c7d-8a1f2e3d4c5b';
    const rows = [
      { action: 'vm.create.requested' },
      { action: 'vm.list', context: { requestId: 'req-1' } },
      { action: 'vm.create.succeeded', context: { jobId } },
    ];
    expect(firstJobId(rows)).toBe(jobId);
    expect(firstJobId({ data: rows })).toBe(jobId);
  });
});
