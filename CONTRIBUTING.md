# Contributing to the GPCN CLI

Thank you for helping improve the CLI. This page covers how to report a problem, propose a change, and get a pull request merged.

## Before you start

- Using the CLI, not changing it? The [README](README.md) is the command reference.
- Found a bug or want a feature? Open an issue first using the templates. A short reproduction (the command, the CLI version, and the error text) saves a round trip.
- Security problems go through [SECURITY.md](SECURITY.md), not a public issue.

## Development setup

You need Node.js 24.22.1 or later; `.nvmrc` names the version.

```bash
git clone https://github.com/Global-Private-Cloud-Network/gpcn
cd gpcn
npm ci
npm run build
```

Run your build with `node dist/index.js`, or put it on your `PATH` as `gpcn` with `npm link`. The CLI reads its API key from the profile `gpcn auth init` writes, or from `GPCN_API_KEY` in the environment.

## Tests

| Command                         | What it runs                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| `npm test`                      | Unit tests. No credentials; every test mocks the API.                                           |
| `npm run verify`                | Type-check, lint, unit tests and format check. CI runs the same checks and also builds the CLI. |
| `npm run conformance -- --help` | The conformance harness, described below.                                                       |
| `npm run lint`                  | ESLint with the repository configuration.                                                       |
| `npm run format`                | Prettier, rewriting files in place.                                                             |

Every behavior change comes with a test that fails without it. After writing a regression test, revert the fix and confirm the test fails: a test that passes on broken code is decoration. The `src/commands/*RequestBodies.test.ts` suites guard the request bodies with fixtures mirroring real catalog responses, shared through `src/testSupport/requestBodyHarness.ts`; extend the suite for the resource when adding a write command.

Two surface scans read the command source rather than running it, because both guard against a flag being declared in one place and read in another: `flagSurface.test.ts` for `--all` and `outputSurface.test.ts` for `--output`. They share the parser in `testSupport/commandSource.ts`. Add to the exemption list only with the reason written down.

Unit tests mock HTTP, and `npm run coverage:api` is a static scan of which operations the source references, so neither says whether a command works when it is run. The conformance harness does: it invokes the built CLI as a child process, in tiers, and records a result per command. Tier 1 is read-only. Tiers 2 and 3 create and delete real resources, and `--gpu` places a real order, so it needs tier 2 or above. It takes `--profile` rather than inheriting the active one, and refuses a destructive tier against an endpoint that does not look like a test environment unless `--target` names it. Everything it needs is refused on the command line before anything is created: `--profile` from tier 2, `--test-email` for tier 3 because it mails a real address, and `--gpu-sku` with `--gpu-ssh-key` for `--gpu`. The harness has its own tests in `scripts/conformance.test.mjs`, which run it as a real process against a stub CLI; its pure helpers are in `scripts/conformanceLib.mjs`, so a test can import them without running the harness, and outside `src/` because `src/` is compiled and published. It catches what the unit tests cannot: a well-formed request carrying the wrong value. It does not run in CI. Before you open the pull request, run tier 1 against your own account if your change touches a command it covers, and say in the description whether you ran it. Tiers 2 and 3 cost money and time and need a test environment, so maintainers run them before a release.

## Making a change

1. Branch from `main`. Name the branch for what it changes, for example `fix/vm-list-status`.
2. Keep the change focused. One fix or one feature per pull request.
3. If the API changed, refresh the spec and the types as described under Sources of truth. CI fails when the generated types do not match the committed spec.
4. Add a line to `CHANGELOG.md` under the version your change ships in: open a new version heading when the top one has already been released, and bump the version in `package.json` to match in the same commit. The version is what `gpcn --version` reports, so it moves with the change rather than at release time.
5. If a command or flag changed, update its synopsis in the README. A test resolves every `gpcn` line in the README against the command tree, so a stale synopsis fails the build.
6. Run `npm run verify` before you push.

## Commit messages

Pull requests are squash-merged: each one lands on `main` as a single commit, with the pull request's title as its subject and the description as its body. Write both for someone reading the history a year from now.

This repository does not use Conventional Commits. The title is an imperative sentence under 72 characters that says what changed, for example `Show the job holding a resource`. The description explains why.

## Pull requests

- Fill in the pull request template. Say what changed, why, and how you tested it.
- One approving review is required. Expect questions about edge cases, error text, and what happens when the API refuses a request.
- Keep the branch up to date with `main`; the required checks run against the result.
- Do not add lines crediting a tool to commits or descriptions, such as `Co-authored-by` trailers for a tool or a 'generated with' note; a human co-author's `Co-authored-by` is welcome.

## Style

- Code passes `npm run lint` and is formatted with Prettier (`npm run format`).
- Comments explain why, in the present tense, in short sentences.
- Error messages tell the user what happened and what to do next, in the API's own words where the API refused something.
- Every source file opens with the copyright and `SPDX-License-Identifier: MPL-2.0` lines; `npm test` fails on a file without them.
- Resource arguments accept names and resolve them to IDs. `src/lib/resolve.ts` holds the mechanism, and `resolveCatalog.ts`, `resolveIdentity.ts` and `resolveCompute.ts` beside it hold the named resolvers. A new flag that takes an ID resolves a name too.

## Working rules

### Sources of truth, in order

Two places describe the API, and they can disagree. When they do:

1. **The running API.** Nothing outranks a real response. If you have a key, call the endpoint and look.
2. **`spec/gpcn-openapi.json`**, a dated snapshot, committed and refreshed with `npm run spec:refresh`. It is useful for discovering what exists. Check `spec/FETCHED.md` for its age and the environment it came from before trusting it.

When the API changes, run `npm run spec:refresh` and `npm run types:generate`, and commit both.

`npm run types:generate` turns the spec into `src/api/schema.d.ts`, and `src/api/contract.ts` asserts that every field the commands render still exists. Its request-body guards (`BodyOf`) name the fields every write command sends, nested objects included where the spec types them, so a field renamed inside a request body, or an operation that disappears, fails `npm run type-check`. Command modules keep their own small interfaces, so a hand-written `name?: string` would render an em dash forever if the API renamed the field; the assertions make that rename fail the type-check instead. The generator is a dev dependency pinned by the lockfile; its declared TypeScript peer range trails the compiler this repository uses, which the `overrides` entry in `package.json` records.

Do not trust a stale spec. A spec that documents a field the API has renamed turns every write command that sends it into a 400.

### Verify by observing the resource, not the acknowledgment

An API accepting a request is not the same as the thing happening. Confirm a state change by reading the resource back.

The clearest example: `POST /rescue` returns success, and `GET /rescue` reports `rescued: true` **before** the change has been applied; that window can be up to ten minutes. Only the VM's own `status` changing to `Rescue` confirms it. A test that checked the rescue flag alone would pass against a VM that never booted the ISO.

Ask what would be true if this had _not_ worked, then check that specific thing.

### Clean up what your test caused, not just what you created

A VM is created on a subnet you name, so nothing is provisioned for it implicitly. The side effect to watch is a public address: `vm create --public-ip` acquires one for the VPC, and `vm delete` returns it to the VPC's holdings rather than releasing it unless `--release-public-ips` is given. After a test, check `vpc public-ip list <vpc> --held` and release what the test acquired. The same reasoning applies to anything else a create call brings into existence on your behalf.

Order matters: an attached volume blocks VM deletion. Detach volumes, then delete the VM.

Custom images are the same bargain in slower motion. An uploaded image occupies storage, and each data center it is deployed to holds another copy. Test images sit in your tenant's image library, where the next person cannot tell them from something real, so delete them when the test is over; `custom-image delete` removes the deployments along with the image.

Resources left behind in a test account cost money and make the next person's "is this mine?" question harder to answer.

### Async jobs

A job is finished when its `outcome` is non-null, and it succeeded only when that outcome is `succeeded`. `compensating` is not finished: a job undoing its own steps is still running. Never poll `stage` for `completed` alone. A failed or cancelled job never reaches it, so waiting on it hangs until the timeout instead of reporting the failure.

### Secrets

Never print a credential to stdout by default. Creating or rotating an API key, and generating an SSH key, return a secret exactly once, so those commands require an explicit destination (`--save-to`, `--out`, `--show`) rather than defaulting to the terminal. When writing a secret to a file, report the permissions actually achieved: `chmod` does nothing on Windows, so claiming `0600` there is a false assurance.

### Exit codes

Commands end through `fail()` and `succeed()` in `src/lib/exit.ts`, which set `process.exitCode` and unwind through a `CliExit` sentinel. Do not call `process.exit()` directly: doing so during HTTP teardown trips a libuv assertion on Windows, and the shell sees 127 instead of 1.

### Query parameters

Resource filters are nested: `filter[datacenterId]`, not `datacenterId`. The API strips unrecognized flat keys silently, so a wrong filter returns unfiltered results with no error. Use the `filter` key on `ListParams`, which the client serializes.

Do not offer a flag the API cannot honor. `gpu list` has no data center or status filter because that endpoint takes flat parameters only, and inventing one would silently lie. Check what each endpoint takes before assuming either way: `vm list` does take `--status`, because its endpoint has the filter.

## Releasing

Maintainers release by pushing a tag named for the version in `package.json`, for example `v1.6.1`, on a commit of `main` whose changelog heading carries that version and its date. The Release workflow checks that the tag and the version agree, runs `npm run verify`, waits for a maintainer to approve the `release` environment, and publishes to npm through trusted publishing, with a provenance statement and no stored token.

## License

By contributing you agree that your contributions are licensed under the [Mozilla Public License 2.0](LICENSE), the license of this repository.
