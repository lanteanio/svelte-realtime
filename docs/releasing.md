# Releasing

## Realtime package scope

The 0.6 line provides SvelteKit applications with importable `$live` RPCs,
generated client bindings and reactive subscriptions. The adapter owns the
transport. Optional extensions supply persistence and support multiple
instances. Application code still owns authorization and reconciliation after
an uncertain write. A reconnect alone cannot guarantee exactly-once delivery.

## Test and publish locally

1. Install the root and fixture dependencies as described in
   [local setup](https://github.com/lanteanio/svelte-realtime/blob/dev/CONTRIBUTING.md#local-setup). Check the version and
   `publishConfig.tag` in package.json. Prereleases use `next` and stable
   releases use `latest`.
2. Run `npm run siblings -- --only svelte-adapter-uws,svelte-adapter-uws-extensions`
   to install both committed local heads. The suite expects one adapter.
   Use `npm run siblings -- --status` to see which copies are installed.
   Run `npm test`. Repeat with locked registry dependencies using `npm ci`
   to test the install a consumer gets.
3. For the full release run, use `npm run verify:release` with Chromium and
   Docker available. It exercises browser, recovery, lifecycle, smooth-stack
   and smoke tests. For changes to the setup instructions, also run
   `node scripts/check-manual-setup.js --fresh-install --kit 2` and repeat
   with `--kit 3`. Check first connection, cross-tab updates and reload.
4. Inspect the files and target tag with `npm publish --dry-run`.
   Once the maintainer authorizes publication, run `npm publish` from the
   tested checkout. The prepublish hook runs the package checks.
   Verify the published version and its dist-tag with `npm view`.

If a release fails, stop and check the registry before retrying. An already
published version is immutable. A corrected build needs a new version.
To roll back an application, reinstall the previous working versions in its
lockfile and redeploy. Changing a public dist-tag requires separate approval.

## Consumer release notes

Keep user-visible changes in [CHANGELOG.md](../CHANGELOG.md). Explain who is
affected, what changes on upgrade, which versions work together and whether
any action is required.

At release the maintainer writes the **Consumer summary** at the top of the
version's section from the entries below it. Contributors only add their own
line under the matching heading.

Link to [migration guidance](../MIGRATION.md) for
breaking changes. Preserve historical notes and package identities.

The [release archive](release-manifest.md) holds source and integrity data
for earlier versions. To check a historical build, run
`node scripts/verify-release-source.js 0.5.14` with full Git history.
It repacks that commit and checks both the SHA-1 and npm integrity.
Local checks and publication need no new archive entry.

## Demo template provenance

The CLI's `DEMO_REPO` and full 40-character `DEMO_COMMIT` in `src/cli.js` bind
the demo source to the npm artifact. Its current source is
[796a3152286cedb96af228cbc58cbe1e26370415](https://github.com/lanteanio/svelte-realtime-demo/commit/796a3152286cedb96af228cbc58cbe1e26370415).
The fetch performs no default-branch checkout, detaches at that exact commit,
and compares the resulting HEAD before any package-manager lifecycle, preflight,
or build code runs. A missing or mismatched commit stops scaffolding.

For each release, retain the pin or choose a publicly fetchable full commit ID
whose template supports the scaffold dependency tuple. Review its changes, update
`DEMO_COMMIT` and this source link together, run `test/demo-template.test.js` and
the CLI tests, then create a fresh `--template demo` app and complete its native
preflight and production build. A branch or movable tag cannot replace the commit ID, and
fetch failure must never fall back to the remote default branch.

Run `npm run test:kit-scaffold -- --template demo --demo-redis-url <url>`
against a disposable Redis instance. The check confirms the shared reset
and waits for both tabs to receive zero followed by one from that reset.
It runs with an empty development cache, after a restart and in production.
Each run generates separate temporary keys for the demo's webhook and
privacy features. They stay the same across restarts of that app.

## Trusted publication workflow

The tag-only `.github/workflows/release.yml` publishes an annotated
`svelte-realtime@<version>` tag from the correct source lineage: prereleases
from `dev`, stable releases from `main`. Both first publish to `candidate`. The identity gate
binds package name, canonical version, tag object, event revision, checkout and
repository URL. A dirty checkout or unrelated source lineage fails closed.

Before enabling publication, configure the npm trusted publisher for
`lanteanio/svelte-realtime`, workflow `release.yml`, environment `npm-release`.
Protect that environment with required reviewers and restrict its deployment
tags to `svelte-realtime@*`. Protect the source branches and release tags against
unreviewed changes and tag replacement. These account settings require separate
verification; checked-in workflow tests do not prove they are configured.
There is no token fallback and no manual-dispatch publication path.

The `verify` job has only `contents: read`. It installs locked root and fixture
dependencies, Chromium, and checks Docker before `npm run verify:release` runs
the unit, simulation, DevTools, scaffold, browser, chaos, lifecycle, smooth-stack
and smoke checks. `prepublishOnly` checks the installed adapter contract
and runs the full check chain.

The verification job rechecks source identity and packs one tarball. Its
SHA-256 digest travels separately from the artifact.

The protected `publish` job alone has `id-token: write`. It installs no project
dependencies, runs no repository scripts, compares the downloaded tarball with
the verification digest, and publishes those exact bytes with npm provenance,
`--ignore-scripts`, and the quarantine tag `candidate`. Pinned Node, npm and
full-commit action references are part of the checked contract.

The workflow never routes a candidate to `next` or `latest`.
Confirm its registry integrity and provenance before approving any separate
change to a public channel. Use only one publication path for a given version.
