# Contributing

Describe what you expected, what happened, and the smallest way to reproduce it.
Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Local setup

Use npm and a Node version from the [CI runtime matrix](docs/ci-support.md).
Vitest 5 requires Node `^22.12.0 || ^24.0.0 || >=26.0.0`.
Clone the `dev` branch and target `dev` when you open a pull request.
The development branch contains the current checks and contribution templates.

```bash
git clone -b dev https://github.com/lanteanio/svelte-realtime.git
cd svelte-realtime
npm ci
npm ci --prefix test/fixture
npm run check
```

The package ships source directly. The checks build the scaffold in
`test/fixture`, so `npm test`, `verify:fast`, `verify:unit` and `verify:pr`
also need the fixture install.
`npm test` runs the checks first, then the unit suite.

`npm run check:page-sizes` downloads the newest published version and compares
what both add to each kind of page, built by the same Vite. It fails when a page
grows by more than one percent. Make the page smaller, or write into
`scripts/page-growth.json` how many bytes it may grow and what a visitor gets for
them: `"since": "0.6.0", "pages": { "edits rows": { "bytes": 300, "why": "..." } }`.
The entries count until the next version is published.

`npm run check:publish` packs the package and checks every public export with
publint and Are The Types Wrong in ESM-only mode. CommonJS and legacy Node 10
resolution are outside this ESM package contract; ESM and bundler findings fail. For one test while editing,
use `npx vitest run test/<name>.test.js`; the focused command does not replace
`npm test` before review. On Windows PowerShell use `npm.cmd` and `npx.cmd` if
execution policy blocks the PowerShell shims.

The browser suites install all supported Playwright browsers with
`npx playwright install --with-deps chromium firefox webkit msedge`. Set
`E2E_BROWSER` (`chromium` default, `firefox`, `webkit`, or `msedge`) to pick
the browser, for example `E2E_BROWSER=firefox npm run test:e2e`. Firefox starts
muted (`media.volume_scale=0.0`); WebKit has no mute flag, so run it in a
container on desktop machines with audio output. DevTools uses
`npm run test:devtools`. Run `npm run test:e2e` for application E2E tests.
The installed fixture starts its own development and production
servers. Run `npm run test:offline-browser` to verify the IndexedDB offline
queue in the selected browser, or `npm run test:client-recovery` to exercise
missed, duplicated and reordered WebSocket messages in a built production app
using the installed `test/fixture` dependencies. On macOS with Safari Remote
Automation enabled (`safaridriver --enable`), run `npm run test:safari-smoke`
for the two-window real Safari counter smoke test.
Tests that use the native adapter require a supported uWebSockets.js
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

The [runtime and peer matrix](docs/ci-support.md) is described in
`docs/ci-support.v1.json` and checked by `npm run check:ci-support`. Linux runs
the exact Node baseline plus the newest patch of each maintained Node major,
including native, browser, lifecycle and recovery suites on every leg.
Dev pushes, nightly schedules and explicit dispatches cover each compatible Svelte/Kit/Vite major
combination with each package separately at its floor and latest version on
every maintained Node major. Each consumer records its target and resolved versions.
When changing supported ranges, update the supported runtimes and peer combinations in the JSON file. Run `npm run check:ci-support` to check the jobs against that matrix. Legacy Vite 5 coverage preserves the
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
One line under Added, Changed or Fixed is enough. If users have to act, say who
and what in that line. The maintainer writes the
[Consumer summary](docs/releasing.md#consumer-release-notes) at the top of the
section at release. Update the
[0.6 capability index](docs/0.6-upgrade.md) when its upgrade guidance changes.
Preserve published release bodies and artifact identities.
Keep dependency changes and their root or fixture lockfiles together. Use npm to
update lockfiles, review the resolved diff, and do not hand-edit generated lock data.

`npm run check` refreshes `docs/errors.md` from the diagnostics in the source;
commit the page with your change. Keep the
[first-run guide](docs/first-run.md) in sync with the CLI. Update simulation goldens only for an intentional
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

The Smooth stop cases transform the server and client at collection so the 30-second limit measures the run with fresh modules. They wait for the drag socket's open event with a five-second timeout. Keep that wait separate from the sync and movement acknowledgements.

The Smooth client tests load the adapter, client and server when Vitest collects the file. A setup hook compiles and imports a fresh rune for each test with a 30-second limit. Each generated board uses a separate directory. The generated view checks keep their five-second deadline. The real command and action cases have 20 seconds for the whole test, including up to ten seconds for the socket to open and five seconds per mount or delivery check.

The Smooth state test also loads both adapter clients during collection. Its five-second deadline covers the connection and delivery of three streams of updates. The interpolation check uses server timestamps. Two intervals at 20 Hz span 100 ms for aligned updates and about 33 ms for three staggered senders. An explicit 100 ms delay must hold even with staggered updates.

The early stream release tests transform the client during collection, then reload it with a fresh connection for each test. A setup hook that times out must leave the next test's state alone. Register cleanup with `onTestFinished` as soon as the test environment exists so it also runs if registration fails.

The client suite transforms the client and server modules during collection. Setup resets the modules and loads a fresh client for each test. The multiplayer ordering tests also load a fresh server after each reset and register cleanup only after adding the test member to its roster.

When checking an outgoing RPC, reply to its request ID and await every caller, including calls that share a single request. A pending call can time out after the test has ended.

Run `npx vitest run test/smooth-idle-join.test.js` to check two Smooth servers over real WebSockets.
Each case forks a fresh pair. Both workers have 90 seconds to import their modules together.
Once both report loaded, the servers have ten seconds to start. Command waits and graceful shutdown
each have five seconds. A failed start stops both processes, including any worker still loading.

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

Good starting points include correcting a broken link, improving an error
message with a minimal reproduction, or adding a working example for a typed
API. Check existing issues and pull requests for related work. If the change
depends on another package, explain which behavior it needs and link to any
relevant discussion.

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

In the Realtime checkout, test the committed adapter and extensions together.
The suite expects a single adapter. Start from `npm ci` and select both
packages explicitly to leave out the optional WebSocket and Bun adapters.

```bash
npm run siblings -- --only svelte-adapter-uws,svelte-adapter-uws-extensions
```

This installs the same archives at the root and in each fixture that
uses the corresponding package. The packed Kit and Svelte 4 fixtures also get
a fresh copy of the current Realtime checkout. Manifests and locks stay intact.

Each `--only` run updates the named packages and keeps the exact archives
selected earlier. Adding the WebSocket and Bun adapters with
`npm run siblings -- --only svelte-adapter-ws,svelte-adapter-bunserve`
keeps the local uWS build and its native dependency even when the locked
build has the same version. Include a package in `--only` to rebuild a
missing archive from its current checkout.

Run `npm ls uWebSockets.js` after either install or after the tests to check
the native version. The sibling installer creates the Vite and Vitest cache
directories before npm records the resolved tarball URLs. The first test run
can then fill those directories without invalidating npm's hidden lockfile.
If npm can no longer fetch a working local adapter's native archive, the next
install stops before it can remove the binding. Retry with network access or
a populated npm cache. An explicit `--omit=optional` still skips the binding.

Run `npm run siblings -- --status` to see which build each app uses. Check
the reported commit when a local build and a registry release have the same
version. An explicit scaffold archive takes precedence. Peer runs targeting
the adapter itself still test its published floor or latest release.

To restore registry dependencies, run `npm ci` in the root and
`npm ci --prefix test/fixture`. For each app under `test/fixtures`, use
`npm ci --install-links --prefix test/fixtures/<app>`. The installer prints
the command for each affected app.

`npm run smoke` keeps local builds that the root uses in `test/fixture` and
prints them. The chaos and lifecycle suites test the same builds and stop when
`test/fixture` holds different ones.

When a cut archive has been pruned, smoke and the chaos suites still accept
a fixture whose files equal the root's and report the build as `no verified cut`.
The lifecycle check needs the archive. Rerun the command above with `--only`
to rebuild it.

## Trace a live module

Start with a file such as `src/live/chat.ts` in an application. A client
imports its public bindings from `$live/chat`. The two sides meet at the
module path and export name.

1. [The Vite plugin](src/vite/plugin.js) resolves the import. The
   [scanner](src/vite/scanner.js) and [option reader](src/vite/extract-options.js)
   identify exports and declaration options without running the module.
2. [The server registry](src/vite/codegen-registry.js) maps paths to handlers.
   [Client generation](src/vite/codegen-client.js) builds the corresponding
   calls and stores. [Declaration generation](src/vite/codegen-types.js)
   writes the TypeScript view of those bindings to `$types.d.ts`.
3. [Server hooks](src/server.js) receive the request.
   [Dispatch](src/server/dispatch.js) selects the handler and
   [the context helpers](src/server/ctx.js) supply operations such as
   `ctx.publish`. On the client, follow [RPC promises](src/client/rpc.js)
   or [stream subscription and merge logic](src/client/stream.js).

### Changes that cross those boundaries

- **Add a stream option.** Follow it from `live.stream` and
  [StreamOptions](src/server.d.ts) through subscription dispatch. If the
  browser needs the option before the first reply, check extraction and the
  generated client stub too. Exercise a subscription in [the test environment](src/testing.js)
  and compare it with a real [two-page exchange](test/e2e/multi-page.spec.js).
- **Change a generated binding.** Compare the registry, browser stub and
  generated types for the same input. Run [Vite tests](test/vite.test.js)
  and [strict consumer tests](test/type-generation.test.js). For changes to
  the returned store, check [client declarations](src/client.d.ts) and
  [store tests](test/client.test.js). Update the matching example in the feature guide.
- **Change a frame.** Trace both ends of the exchange. Compare the
  [wire schema](protocol.schema.json) with [schema tests](test/protocol-schema.test.js)
  and the [client](test/protocol-version-client.test.js) and
  [server](test/protocol-version-server.test.js) version tests. Exercise an
  older peer and a [reconnect](test/e2e/reconnect.spec.js) when deciding
  whether the change needs an [upgrade step](docs/0.6-upgrade.md).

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
| Cluster erasure, documents, replay, rooms, locks or shared surfaces over Redis | [Redis tests](#redis-tests) | a few minutes |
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

Run `npm run --silent check:verification` to see which commands each script and
workflow runs. The `notFullyHosted` list shows checks that need a separate
run, including browser and chaos tests.

`npm run test:lifecycle` packs the current checkout, installs that tarball into
an isolated fixture, and builds production. Docker runs the built server under
Linux Node24 and delivers real SIGTERM signals. The check requires initialization,
refuses new RPC work during drain, verifies a completed call is flushed before
teardown, and verifies an unfinished call exits within its drain budget. Both
cases require clean process exit and a graceful WebSocket close. It uses the
pinned `node:24.13.1-trixie-slim` image (pulled when absent); the optional
`REALTIME_LIFECYCLE_NODE_IMAGE` override must provide a compatible Linux native
runtime. The chaos CI job runs this packed artifact check before browser tests.

### Redis tests

Some tests need a real Redis server and are skipped without `REDIS_URL`, so
`npm run verify:pr` passes without them. Run them when you change cluster
erasure, document storage, replay, rooms across instances, distributed locks
or shared surfaces. The onboarding job and the command below use Git to find
every `test/**/*.test.js` file that mentions `REDIS_URL`, including new files
you haven't staged. The command fails if the URL is missing or blank.

```sh
docker run --rm -d --name realtime-redis -p 6379:6379 redis:7.4-alpine
export REDIS_URL=redis://127.0.0.1:6379
npm run test:redis
docker stop realtime-redis
```

In PowerShell set the variable with `$env:REDIS_URL='redis://127.0.0.1:6379'`
and run `npm run test:redis`.
The onboarding job also starts PostgreSQL 17 for the two replica cases that
use a Redis bus with a PostgreSQL replay buffer. To include those locally,
set `POSTGRES_URL` to a disposable database before running the command.

With `REDIS_URL` set, run `npx vitest run test/smooth-wait.redis.test.js` to check idle room ownership.
The owner must keep the same epoch for two 4.5-second leases without another application tick.
After that process dies, the other server must take over with a new epoch and process a move.
Renewal failures show how much time was left when the idle wait began and the longest owner
event loop interval before and during that wait. A pause can outlast the remaining lease.
Ownership loss still fails the test.

The document takeover tests check for `persistWithLease` before opening a
document. Older coordinators still run the refused-lease test. To run both
takeover cases too, install the current adapter and extensions with
`npm run siblings` first.

### Smooth socket tests

The turn test runs both sockets on the same event loop. Its 200 ms limit starts when the sender yields and stops when the client receives the acknowledgement. It includes the request, room wake-up and reply. A failure reports the time before yielding and the time from delivery to the next check separately.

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
dependencies (or keeps the [local builds](#test-coordinated-sibling-changes)) and Chromium, starts development and production servers on free
ports, and opens two independent browser contexts against each server. An RPC
from one client must update the other client's subscribed data. Production is
built before starting its server. The command exits nonzero on install, build,
startup or assertion failure and stops started servers even if the second server
fails to start. It owns no Redis or other external service.

A warm run usually takes 30-90 seconds; first downloads take longer and need
network access. On Linux install browser OS dependencies first with
`npx playwright install --with-deps chromium firefox webkit msedge` (CI installs
each job's browser with `--with-deps`). A missing native
addon is a failed prerequisite, never a skipped success. The smoke job runs the
same `npm run smoke` command on pull requests. This checkpoint complements the
full browser and chaos suites; it does not replace them.

## Documentation links

`npm run check:links` checks rendered Markdown and HTML links without network
requests, including GitHub heading slugs, duplicate headings, compatibility
anchors, exact-case paths, tracked targets and files available in the npm package.
Use a relative link for a packaged file. For repository-only source, use its
GitHub `blob/dev` route; new source and its link must be staged together. Stable
`blob/main` links use the staged tree on main. Elsewhere the checker reads
`origin/main` or local `main` when available. Fetch the stable ref to check
these links in a checkout without it.

`npm run check:links:external` performs bounded HTTP requests and reports redirects,
hard errors and HTML titles/headings that indicate a soft 404. Its read-only CI
workflow runs weekly and manually, separately from the deterministic PR gate.
Network availability is therefore not a prerequisite for editing local docs.
When a redirect is intentional, update the link to the final canonical route.

## Coverage and onboarding

Run `npm run test:coverage` for the V8 unit report in `coverage/unit`.
Set `REALTIME_UNIT_COVERAGE=1` for the full suite to enforce the same minimum
coverage as CI. Run `npm run test:coverage:sim` for a separate report on
the simulation modules in `coverage/sim`. The [scaffold tests](test/kit-compat/README.md)
exercise all three templates with a disposable Redis instance and collect
Chromium coverage in `coverage/scaffold`.

## Documentation examples

Edit examples in the relevant guide under `docs/`. Keep the README focused on
the quick start, requirements and feature links. For README links to this
package's guides, use `https://github.com/lanteanio/svelte-realtime/blob/dev/docs/`
followed by the guide path. The default branch lacks the 0.6 guides.
`npm run check:links` checks the URL, packaged file and heading.

`npm run check:examples` reads the
code blocks, checks JavaScript, TypeScript, Svelte, JSON and YAML, and verifies
package imports and member names. Check shell commands, SQL and output manually.
It also checks the examples in the type docs (`src/*.d.ts`) with TypeScript. There
a name that the entry exports counts as imported, and any other unknown name or
module as part of the app. Type docs take no markers: complete the example or
split it into two.

`npm run test:examples` reads the README and guides from a fresh npm tarball and runs each
standalone Node example against the packed public exports. The test reuses the
repository's installed dependencies. It also runs the merge, connection and derived stream
tutorials with application fixtures and renders their Svelte views. The unit
suite and `npm run verify:docs` include these tests.

Put context markers immediately above the opening fence when needed.
Use `<!-- doc-code: fragment reason="Function body excerpt." -->` for a partial
snippet that cannot parse on its own. If surrounding code supplies a package
export, name it with a marker such as `<!-- doc-code: ambient names="live" -->`.
For examples requiring a browser, external service or application context,
use `<!-- doc-code: no-run reason="requires-browser: uses the DOM." -->` with
the appropriate prefix (`requires-browser`, `external-service` or `app-context`).

## Package identity

`svelte-realtime` is the application-facing entry point for realtime RPC,
reactive subscriptions and collaborative features. `svelte-adapter-uws` is the
HTTP/WebSocket runtime; `svelte-adapter-uws-extensions` supplies optional Redis
and Postgres infrastructure. Use the exact package names when identifying an
API or dependency so this visual hierarchy does not obscure ownership.

The README loads its centered wordmark from
`https://svelte-realtime.dev/svelte_orange.png`. Keep the absolute URL so npm
can display the logo even when the default GitHub branch lacks the image.
Keep the [packaged copy](docs/assets/svelte-realtime.png) in sync with the
website and preserve the alt text, homepage link and display width.

## Editing documentation

This repository owns the npm README, package guides and
[public import paths](docs/package-exports.md). Keep the quick start and
first-run instructions consistent with the CLI. Run `npm run verify:docs`
to check links, compatibility and runnable examples.

The website has a private repository of its own with the guides and tutorials. Package
edits do not update those pages automatically. When a shared example or
installation step changes, tell the site maintainer which page and package
version it affects. Include the tested command and its expected result.
