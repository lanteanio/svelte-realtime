# Runtime and peer coverage

Run `npm run check:ci-support` to validate the runtime and peer matrices used by
[verification](https://github.com/lanteanio/svelte-realtime/blob/dev/.github/workflows/verify.yml) and
[recovery](https://github.com/lanteanio/svelte-realtime/blob/dev/.github/workflows/chaos-recovery.yml).
[The support table](ci-support.v1.json) lists the exact Node baseline, the Node
majors to test and the supported peer combinations. Change the table when
coverage changes. The matrix stays the same across calendar dates.

## Runtime jobs

The scheduled documentation check runs `npm run check:links:external`.
Requests to the same site start one second apart. If a site responds with
HTTP 429, the link stays unchecked and the command fails.

CI runs the baseline patch and the latest patch of each configured Node major
allowed by [the package engines](../package.json). Each runtime runs the unit,
simulation, browser and DevTools suites, scaffold checks, native smooth-stack
tests, smoke tests, locked Kit fixtures, production lifecycle and recovery
tests. Native preflight runs before the unit suite.

The browser and recovery suites use SvelteKit 3 and Vite 8 in `test/fixture`.
Install it with `npm ci --prefix test/fixture` after the root `npm ci`.
The standalone [Svelte 4 fixture](svelte-support.md) uses Node 22.12.0 and
installs Chromium itself. Svelte 4 peer jobs also run on Node 26 and use
Chromium installed at the repository root. Pin Playwright to the same exact
version in both manifests so the browser builds match.

The Kit 2 fixture bundles `devalue` before the first page opens. Otherwise
Vite can replace the module while that page loads. A failed import in either
tab fails the run.

The Kit 2 compatibility fixtures still exercise Vite 5 and 6.4.6. The two
Vite 5 fixtures override only Vite's esbuild dependency. Keep the cookie
override local to Kit 2, since Kit 3 needs the cookie 2 API.

### Legacy fixture advisories

Keep the development servers on loopback. The following test apps use
SvelteKit 2.70.4, the latest Kit 2 release available on December 28, 2026.
`npm audit` still reports Kit advisories on that release. Moving all three
apps to Kit 3 would remove the locked coverage of the Kit 2 peer range.

| Fixture | Coverage that requires the older packages |
| --- | --- |
| `test/fixtures/kit2` | Kit 2 with Svelte 5 and Vite 6.4.6 |
| `test/fixtures/kit2-vite5` | Kit 2 with the Vite 5 plugin API, Svelte 5 and Vitest 2 |
| `test/fixtures/svelte4` | Svelte 4 with Kit 2 and its Vite 5 plugin |

Both Vite 5 apps also retain Vite and plugin advisories. The Svelte 4 app
retains Svelte advisories. Vite 5.4.21 and Svelte 4.2.20 are the latest
releases on those lines.

The `kit2-vite5` app runs `vitest run` on local files without the UI or API
server. It keeps Vitest 2.1.9 to exercise that version with Vite 5. Vitest 2
and its mocker still have advisories. The patched 4.1.12 releases of both
require Vite 6 or later. The fixture overrides Vitest's worker pool to use
tinypool 2.1.2 because no 1.x release has the fixes.
Check for updates within those major versions when updating the locks.
Use `test/fixture` for current browser tests.

## Peer jobs

On pushes to dev, nightly schedules and manual runs, CI tests each compatible
combination on each selected Node major. Pull requests run the runtime jobs
with their locked fixtures.

Each peer job selects one of SvelteKit, Svelte, Vite or the adapter and tests
its lowest or latest compatible version. The resolver then selects the newest
compatible versions of the other packages. For example, testing the oldest
Svelte 4 release may require a newer Kit 2 release than the Kit floor. The
resolver checks package engines and peer ranges and installs without overriding
dependency conflicts.

The matrix check compares the combinations against the package peer ranges,
the locked Kit and adapter manifests and the Vite plugin contracts in the
support table. The jobs record the requested and installed versions, logs and
runtime reports. Vite 5 remains in the matrix for Svelte 4 compatibility. This
coverage makes no claim about upstream maintenance.

Svelte 5 jobs run development and production servers and exercise cold
WebSocket RPC, browser stores, shared HTTP and WebSocket state, DevTools and
hot reloads. Kit 3 tests wrapped and omitted adapters in development and
production. Both run `svelte-kit sync` and build the app. The wrapped adapter
also starts the production server for browser and WebSocket tests.
[Svelte 4 jobs](svelte-support.md) check a production application, store
operations, types and updates across two browser tabs.

## Browser jobs

The runtime jobs use Chromium. On every push and every night, Firefox and WebKit
run the browser suite and the offline queue on the Node baseline, and a macOS
job clicks the counter app in two windows of Apple's Safari. Edge runs at night
only. GitHub starts nightly and manual runs only when the workflow file is on
the default branch.

## Run one peer job

Install the root dependencies and Playwright Chromium, then run this example
from the repository root.

~~~sh
node scripts/run-peer-compat.js --combination kit2-svelte5-vite6-adapter0 --target svelte --edge floor
~~~

Other targets are `kit`, `vite` and `adapter`. Use `--edge latest` for the
upper boundary. The command creates a consumer under
`test/fixtures/peer-compat-*` so Vite can watch source changes and saves the
reports under `test-results`.
