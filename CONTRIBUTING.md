# Contributing

Start with a small reproducible outcome and the smallest change that proves it.
Use the [bug report](https://github.com/lanteanio/svelte-realtime/issues/new?template=bug_report.yml)
or [feature request](https://github.com/lanteanio/svelte-realtime/issues/new?template=feature_request.yml)
form. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Local setup

Use npm and a Node version from the [CI runtime matrix](docs/ci-support.md).
Vitest 5 requires Node `^22.12.0 || ^24.0.0 || >=26.0.0`.
From the root of a fresh clone, install both dependency trees and run the checks.

```bash
npm ci
npm ci --prefix test/fixture
npm run check
```

The package ships source directly. The checks build the scaffold in
`test/fixture`, so `npm test`, `verify:fast`, `verify:unit` and `verify:pr`
also need the fixture install.
`npm test` runs the checks first, then the unit suite.
`npm run check:publish` packs the package and checks every public export with
publint and Are The Types Wrong in ESM-only mode. CommonJS and legacy Node 10
resolution are outside this ESM package contract; ESM and bundler findings fail. For one test while editing,
use `npx vitest run test/<name>.test.js`; the focused command does not replace
`npm test` before review. On Windows PowerShell use `npm.cmd` and `npx.cmd` if
execution policy blocks the PowerShell shims.

The browser suites require `npx playwright install chromium`. DevTools uses
`npm run test:devtools`. Run `npm run test:e2e` for application E2E tests.
The installed fixture starts its own development and production
servers. Tests that use the native adapter require a supported uWebSockets.js
binary. State your Node version, OS, architecture, addon availability, exact
commands and omitted checks in the pull request; a skipped native test is not
evidence of native runtime coverage.

The Docker lifecycle and chaos suites connect to published service ports on
`127.0.0.1` by default. When the test process runs in a container whose Docker
daemon publishes on another host, set `REALTIME_TEST_DOCKER_SERVICE_HOST` to a
plain hostname or IPv4/IPv6 address, for example `host.docker.internal` on Docker
Desktop. The value cannot contain a URL, port, credentials or zone. The selected
endpoint appears in lifecycle logs and the chaos context; record this network
profile with verification evidence. Published ports, real SIGTERM, Redis
stop/start, isolation and cleanup checks remain required. Local application and
cleanup servers continue using loopback. This option configures test services
only and does not change an application endpoint or waive a failing check.

The [runtime and peer matrix](docs/ci-support.md) is generated from
`docs/ci-support.v1.json` and checked by `npm run check:ci-support`. Linux runs
the exact Node baseline plus the newest patch of each maintained Node major,
including native, browser, lifecycle and recovery suites on every leg.
Dev pushes, nightly schedules and explicit dispatches cover each compatible Svelte/Kit/Vite major
combination with each package separately at its floor and latest version on
every maintained Node major. Each consumer records its target and resolved versions.
When changing supported ranges, update the lifecycle table and compatible
combinations, then run `node scripts/check-ci-support.js --write`. An expired
table or missing CI leg fails the check. Legacy Vite 5 coverage preserves the
Svelte 4 compatibility promise; it is not upstream security support.

DevTools and generated counter browser checks share 320x568, 768x1024, and
1440x900 viewports. `test:devtools` renders a real adapter smooth channel through
`SmoothEntity` and waits for normal inspector refresh ticks after commands,
resynchronization, and teardown. `test:scaffold` compiles the CLI page template
and checks rendered counts, failure/retry controls, and accessibility.

## Changes and review evidence

Use concise imperative commit subjects describing behavior. A conventional-commit
prefix and a Signed-off-by trailer are optional; no DCO signoff is required.
Do not include credentials or private deployment information in commits or logs.
A pull request explains the problem, resulting behavior, reproduction, verification
commands and results, compatibility impact, and a practical rollback.

Fixes need a regression that fails before the fix when practical. Documentation
and mechanical changes can use the relevant deterministic check. Public API
changes update declarations and examples with runtime behavior. Wire changes
also update `protocol.schema.json` and relevant vectors. Hot-path changes include
before/after measurements and the exact harness. Record intentional limitations
and checks that could not run rather than treating them as passes.

Add user-visible changes under `CHANGELOG.md` Unreleased. Describe compatibility
impact using semver: fixes preserve the contract, additions preserve existing
calls, and breaking changes require migration guidance. Maintainers choose the
release version and prerelease tag; do not bump the version merely to open a PR.
Keep the consumer summary at the top of Unreleased current: each Added, Changed
and Fixed section needs an entry in the
[consumer release note shape](docs/releasing.md#consumer-release-notes), whose
**Action:** line states the migration or that none is needed. Put
implementation rationale and test inventories in review evidence, not release
prose. Update the
[0.6 capability index](docs/0.6-upgrade.md) when its upgrade guidance changes.
Preserve published release bodies and artifact identities.
Record published artifact identities and routing events as described in
[releasing](docs/releasing.md); `npm run check:release` verifies the local ledger.
Keep dependency changes and their root or fixture lockfiles together. Use npm to
update lockfiles, review the resolved diff, and do not hand-edit generated lock data.

Generated error and onboarding references declare their generator in their
headers. Run `npm run generate:errors` or the documented onboarding generator,
then review the generated diff. Update simulation goldens only for an intentional
behavior change, recording the seed and rationale. Never bless a failing result
just to make a check green.

The client convergence fuzzer runs with `npx vitest run test/optimistic-convergence.test.js`.
It is a fast-check property per merge strategy (crud, set, presence): two or three
stream stores share a topic and mutate a three-key space through real RPCs while a
model server commits, refuses, answers late, writes on its own, and bounces the
socket, answering each resubscribe with a full, delta or replay recovery taken
anywhere between the attach and the answer. Every replica must end on the server
value. A failure prints the seed, the shrink path and the shrunk schedule; set
`REALTIME_CLIENT_SEED` and `REALTIME_CLIENT_PATH` to replay it (PowerShell:
`$env:REALTIME_CLIENT_SEED='...'`) and `REALTIME_CLIENT_RUNS` to search longer.
Cursor merge and `live.smooth` prediction are outside it: cursor frames are
last-sample telemetry with no optimistic path, and smooth prediction reconciles
against authoritative ticks rather than this queue (`test/client-smooth.test.js`).

## Deterministic I/O budgets

The deterministic I/O gates run with `npx vitest run test/io-budget.adapter.test.js`.
They drive real RPC handlers and native WebSocket subscribers through the adapter,
counting native batch calls, entries, payload `toJSON` calls, recipient frames,
derived recomputations, client value notifications and replayed mutations.
One or six explicit publishes in a turn use one batch, with one entry and payload
serialization per publish. Six subscribers keep the same serialization count;
recipient deliveries grow with the subscriber count. Derived recomputation costs
one call per sequential source change, independent of subscribers. A client row
with an unchanged `rowVersion` emits no value notification, while replay returns
only entries after the held cursor. The detector rejects zero-work fixtures and
deliberately split batches, per-recipient encoding and disabled row ordering.

These are event and value boundaries: an explicit `publish` or `flag.set` still
sends its event even if its payload equals a worker's cached value. A cached
worker cannot prove that another worker holds the same state, and a caller may
mutate an object before publishing its existing reference.

> lowering a budget is welcome any time; RAISING one is a design decision that
> needs a recorded reason, not a number edit.

## Formatting

`.editorconfig` is the formatting contract. Preserve the surrounding indentation
where a file has no explicit indent rule. npm JSON files use two spaces; the
formatting checker and its tests use tabs. Markdown permits trailing spaces for
hard breaks. `npm run check:format` reads the ordered EditorConfig sections and
checks tracked text without rewriting files. It checks UTF-8, final newlines,
trailing whitespace, declared indentation and committed line endings from
`git ls-files --eol`, so a CRLF working copy does not produce false failures.
New files must be added to the Git index before this tracked-file check sees them.

## Small first contributions

The following bounded changes are useful starting points after confirming the
problem on the current branch: a broken documentation link with a link-check
regression, an error message with a minimal reproduction, or a missing example
for an existing typed API. Choose an issue only after confirming its acceptance
criteria and the GitHub issue's assignee and comments. Agree ownership with a
maintainer before starting. A maintainer applies a
`good first issue` label only when scope, expected behavior, relevant files,
verification and an available reviewer are explicit; the label is not a promise
that arbitrary open issues are suitable for beginners.

## Backlog and review contract

GitHub issues are the public backlog: they record scope, dependencies, ownership
and status. Discuss implementation in the issue first; a maintainer confirms the
assignee and applies a status label matching the states below. If you cannot
assign yourself or edit labels, request the change in an issue comment. Link the
pull request, progress and handoff evidence there. When pausing, record what
remains and ask the maintainer to clear an inactive assignment. Maintainers may
also track work internally; contributors do not need access to private tools.

Ready means the item states a user-visible outcome, owning repository and files,
acceptance criteria, a reproduction or verification plan, dependencies and any
unresolved decision. Record risk, cost of delay and estimated scope. Separate a
support question from an actionable defect or feature before scheduling it.
An unresolved product or compatibility decision stays in backlog.

| GitHub status label | Entry and exit rule |
| --- | --- |
| backlog | Demand is recorded; refine scope, ownership and decisions until Ready. |
| todo | Ready and ordered; a contributor can request assignment without guessing acceptance. |
| in_progress | The issue has an assignee implementing the agreed scope and current evidence. |
| in_review | A linked pull request is ready for independent review and relevant checks pass. |
| done | Close the issue after independent review and maintainer acceptance; required release or follow-up work has an explicit owner. |

Done requires the accepted behavior, a regression where meaningful, relevant
verification lanes, synchronized documentation/types/wire artifacts, changelog
and compatibility notes where applicable, and recorded independent review.
Code written or a green isolated test alone does not satisfy Done. Review may
return an item to todo or in_progress with concrete unmet acceptance criteria.

Use a provisional limit of three implementation issues per repository. Finish
or unblock existing work before starting another issue. Maintainers may agree
to more parallel work when the linked issues assign independent scopes and
record who owns shared files and the merge order. The exception does not remove
assignment or independent review requirements.

A blocked issue keeps its actual status and also receives a blocked label. In a
comment, link the dependency issue or decision and record the responsible owner,
next action and evidence needed to resume. For another repository's dependency,
open or link an issue there. Ask a maintainer to update labels or assignments if
you lack permission. While waiting, record who will follow up and clear inactive
implementation assignments. Recheck the blocker and agree ownership before
resuming; record why an abandoned approach no longer applies.

Order Ready work by safety and correctness risk, then cost of delay, then effort
and dependency impact. Explain the ordering with concrete user impact; a numeric
priority alone does not justify interrupting assigned work. Reassess the
provisional WIP limit during backlog planning using blocked and review queues.
At that planning point, items without fresh evidence for 30 days require a
reproduction and ownership check before returning to todo. This is a stale-item
rule, not a promise of scheduled triage or automatic closure. Reopen a closed
item only with new evidence or a clearly unmet acceptance criterion.

## Test coordinated sibling changes

Keep local `svelte-adapter-uws`, `svelte-adapter-uws-extensions` and
`svelte-realtime` checkouts together. Use a supported Node/native-addon host,
Git, npm and network access for dependency installation. From the extensions
checkout, install its dependencies and run its packed consumer gate:

```bash
npm ci
npm run gate:cross-repo -- --quick
```

This packs the three current working trees into a clean consumer, checks peer
resolution and public types, then exercises real native WebSocket delivery.
Working-tree edits are allowed by default. To record exact committed source
identities, make every discovered input checkout clean and run:

```bash
npm run gate:cross-repo -- --quick --require-clean --strict
```

`--require-clean` rejects dirty inputs; `--strict` fails skipped required evidence.
For isolated worktrees or non-sibling paths, add `--repo <absolute-path>` for each
selected checkout. Retain the reported SHAs, tarballs, dependency tree and results.
This consumer check complements each repository's own required verification lanes.

To run this repository's own tests against the siblings' committed heads, run
`npm run siblings`. It packs the adapter and extensions heads and installs the
tarballs over the registry versions, leaving `package.json` and the lockfile
untouched; `npm ci` goes back to the registry versions, and
`npm run siblings -- --status` shows which is installed.

## Choose verification by the changed surface

Run a focused regression while editing, then select the following lanes. Times
are rough planning ranges on a warm development machine, not CI time budgets;
first dependency and browser downloads take longer. CI uses the same scripts.

| Change | Required evidence | Approximate warm duration |
| --- | --- | --- |
| Docs, error text, contributor guidance | `npm run verify:docs` | seconds |
| Public exports, declarations, generator, dependency | `npm run verify:fast` and affected unit tests | 1-3 minutes |
| Server, protocol, scheduling, auth | `npm run verify:unit` and `npm run verify:sim` | 2-10 minutes |
| Client or DevTools DOM | unit lane and `npm run verify:devtools` | 2-10 minutes |
| CLI example UI | unit lane and `npm run verify:scaffold` | 1-3 minutes |
| Browser transport, reconnect, Svelte integration | `npm run verify:browser` | 5-15 minutes |
| Production lifecycle or shutdown hooks | `npm run test:lifecycle` | 1-3 minutes |
| Cluster recovery or Redis routing | `npm run verify:chaos` | 5-20 minutes |
| Every pull request | `npm run verify:pr` | 5-15 minutes |
| SvelteKit integration and dev HMR | `npm run verify:kit` (install the locked fixtures as described in `test/kit-compat/README.md`) | Varies by platform |
| Broad refactor | `npm run verify:full` | 10-30 minutes |
| Release candidate | `npm run verify:release` | 15-45 minutes |
| Native adapter delivery or batch wire | `npm run test:smooth-stack` | 1-3 minutes |
| Installation and production smoke | `npm run smoke` | 1-5 minutes |
| Concurrent chaos fixture lifecycle | `npm run test:chaos:parallel` | 5-20 minutes |

`verify:pr` composes unit (including pretest), deterministic simulation/fuzz and
DevTools and scaffold browser checks. `verify:full` adds application E2E and all chaos tests.
Complete local setup above and install Chromium before browser or full lanes.
Chaos additionally needs a working Docker daemon (`docker info`) for Redis.
Each invocation owns a UUID context and fixture under the OS temporary directory,
a separate Compose project and Redis container, and results under
`test/chaos/test-results/<uuid>`. Install fixture dependencies before launching
concurrent runs; each run copies source and builds independently while sharing
installed dependencies. `npm run test:chaos:parallel` starts two invocations,
requires both private fixtures to serve simultaneously, exercises cross-instance
publication in both, and verifies cleanup and unchanged tracked files. CI runs
this check before recovery. Failed cleanup retains its temporary ownership record
for diagnosis; do not remove a run directory until its recorded resources stop.
Do not claim the full lane passed when a required service or native runtime was
unavailable: record the failed prerequisite and exact omitted command in the PR.
Maintainers must accept the limitation or require another environment before merge.

[The generated verification inventory](docs/verification.v1.json) expands package
scripts including npm pre/post hooks and every root-package workflow command.
`notFullyHosted` lists checks whose full command set is absent from pull-request
or branch-push workflows. Tag-only, schedule-only and manual workflows are
recorded with their triggers but do not qualify as automatic contribution checks;
the application E2E lane and the complete chaos lane need contributor evidence
(the recovery CI job runs its named recovery spec and the parallel isolation check). The inventory excludes
steps targeting another working directory or npm prefix. Any script or workflow
change must run `npm run generate:verification` and include the reviewed diff;
`npm run check:verification` fails when the inventory drifts or the table omits
a verification lane, smoke, smooth-stack or parallel chaos evidence.

`npm run test:lifecycle` packs the current checkout, installs that tarball into
an isolated fixture, and builds production. Docker runs the built server under
Linux Node24 and delivers real SIGTERM signals. The check requires initialization,
refuses new RPC work during drain, verifies a completed call is flushed before
teardown, and verifies an unfinished call exits within its drain budget. Both
cases require clean process exit and a graceful WebSocket close. It uses the
pinned `node:24.13.1-trixie-slim` image (pulled when absent); the optional
`REALTIME_LIFECYCLE_NODE_IMAGE` override must provide a compatible Linux native
runtime. The chaos CI job runs this packed artifact check before browser tests.

`npm run test:smooth-stack` exercises real smooth sockets against the installed
adapter and the pinned historical `0.6.0-next.61` package. The installed path
must use one binary batch per tick; the historical path must deliver equivalent
per-entity frames. Both broadcast and per-viewer interest delivery verify binary
and JSON payloads plus author exclusion. The check downloads the historical npm
archive into a temporary directory and reuses installed native/peer dependencies;
it does not change the supported adapter floor or the workspace dependency graph.
Native support is required, and skipped cases fail the gate. CI runs the matrix.

## First-success checkpoint

After root `npm ci`, run `npm run smoke`. The command prints Node, npm, OS,
architecture and actual fixture package versions, installs the locked fixture
dependencies and Chromium, starts development and production servers on free
ports, and opens two independent browser contexts against each server. An RPC
from one client must update the other client's subscribed data. Production is
built before starting its server. The command exits nonzero on install, build,
startup or assertion failure and stops started servers even if the second server
fails to start. It owns no Redis or other external service.

A warm run usually takes 30-90 seconds; first downloads take longer and need
network access. On Linux install browser OS dependencies first with
`npx playwright install --with-deps chromium` (CI does this). A missing native
addon is a failed prerequisite, never a skipped success. The smoke job runs the
same `npm run smoke` command on pull requests. This checkpoint complements the
full browser and chaos suites; it does not replace them.

## Documentation links

`npm run check:links` checks rendered Markdown and HTML links without network
requests, including GitHub heading slugs, duplicate headings, compatibility
anchors, exact-case paths, tracked targets and files available in the npm package.
Use a relative link for a packaged file. For repository-only source, use its
GitHub `blob/dev` route; new source and its link must be staged together. Stable
`blob/main` links use the committed `docs/main-source-tree.v1.json` snapshot.
After a stable promotion, fetch the new main ref and run
`node scripts/check-links.js --write-main-tree`, then review that diff. A main
commit that changes no path and no Markdown heading, such as a lockfile update,
leaves the snapshot valid.

`npm run check:links:external` performs bounded HTTP requests and reports redirects,
hard errors and HTML titles/headings that indicate a soft 404. Its read-only CI
workflow runs weekly and manually, separately from the deterministic PR gate.
Network availability is therefore not a prerequisite for editing local docs.
When a redirect is intentional, update the link to the final canonical route.

## README example coverage

Every fenced README block has a content fingerprint and classification in
[docs/code-blocks.v1.json](docs/code-blocks.v1.json). `npm run check:examples`
requires complete coverage and compiles JavaScript, TypeScript, Svelte, JSON and
YAML examples, checking this package's imports and documented member names.
`npm run test:examples` extracts an actual npm tarball and executes every
`executed/packed-runtime` block through its public exports. Dependencies come
from the installed root tree; the tested package comes only from the tarball.
The ordinary unit suite and `verify:docs` both run that execution harness.

A Svelte browser component is compiled, never labelled Node-executed: it needs
an application mount. Tutorial blocks compile and check package API references,
but application imports and ambient values remain the host's responsibility.
Commands, configuration/SQL and output blocks are explicitly inventoried as
manual channels. Syntax-only blocks list the missing ambient identifiers or
lifecycle reason instead of claiming standalone execution.

After an intentional example change, run `npm run generate:examples`, review the
classification diff, then `npm run verify:docs`. Prose inserted before a block
does not change its identity. An invalid standalone excerpt needs an adjacent
`<!-- doc-code: fragment reason="..." -->` marker. The fragment ceiling is pinned;
growth additionally requires the reviewed `--accept-fragment-count` generator
flag. The executed count is a floor: reducing it requires the reviewed
`--accept-executed-count` flag. Package exports used without imports require an
explicit `ambient` marker naming them. Fix runnable examples instead of weakening
their classification. Browser
or service-dependent examples may use a `doc-code: no-run` marker with the exact
reason prefix `requires-browser`, `external-service`, or `app-context`.

## Package identity

`svelte-realtime` is the application-facing entry point for realtime RPC,
reactive subscriptions and collaborative features. `svelte-adapter-uws` is the
HTTP/WebSocket runtime; `svelte-adapter-uws-extensions` supplies optional Redis
and Postgres infrastructure. Use the exact package names when identifying an
API or dependency so this visual hierarchy does not obscure ownership.

The centered realtime README wordmark is intentional; infrastructure packages
can retain plain package-name headings. Its [owned image](docs/assets/svelte-realtime.png)
is versioned and packaged here, preserving the README's alt text, linked
homepage and display width. It snapshots the image previously served at
`https://svelte-realtime.dev/svelte_orange.png`. Review replacements as local
asset changes so a remote update cannot silently change a released README.

## README entry ownership and size

[docs/documentation.v1.json](docs/documentation.v1.json) owns the eight ordered
reader paths: package identity, first success and compatibility stay in README;
tutorial, how-to, reference, explanation and operations route to the owned site.
`npm run generate:documentation` renders the routing table from that manifest,
the topic index from the README headings and `docs/package-exports.md` from the
package exports, and resizes the README limit. It does not touch the
compatibility blocks; `node scripts/check-compatibility.js` owns them.

The Quick start command, version table and install commands are generated from
the installed adapter's `docs/compatibility.v1.csv`; refresh them with
`node scripts/check-compatibility.js --write`. The table also names adapter
releases that documented features need beyond the current tuple: any release
newer than the tuple written next to the package name (`svelte-adapter-uws >= X`,
`@X`, `^X`, `vX` or a bare `X`) in the README, `MIGRATION.md` or `docs/*.md`. The check requires the scaffolder tuple in
`src/cli-utils.js`, `docs/first-run.md`, the package floors, `engines.node`, the
README's native Node floor and the stated floors in `docs/0.6-upgrade.md` to
match the manifest's current row, and refuses ecosystem install commands, pins,
dist-tags or uWebSockets.js sources in the README outside the generated blocks.
With `--release` it also requires the package version to be the declared
realtime release and no documented feature to need a newer adapter.
The documentation generator automatically tightens the README size allowance when content shrinks.
After changing generated commands, run `npm run generate:examples` to refresh their
code-fence inventory.

`entryBudgetLines` caps the line where the routing block ends.
`readmeMaxLines` independently caps the entire README and is pinned at the current
length. Adding one line fails the size gate. Move extended content into package
docs or the owning site as content grows. An intentional increase requires
`npm run generate:documentation -- --accept-readme-growth`; this adds an explicit
`readmeGrowth` record against the committed limit for review. Raising the README and
its limit together without that record fails, including after an unrelated commit.
Keep committed growth records intact. The manifest routes readers; it does not claim
that the site's information architecture is complete.
