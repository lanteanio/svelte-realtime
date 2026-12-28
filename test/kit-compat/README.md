# SvelteKit compatibility fixtures

Install the root development dependencies and the three locked fixture trees:

```sh
npm ci
npx playwright install chromium
npm ci --install-links --prefix test/fixtures/kit2
npm ci --install-links --prefix test/fixtures/kit2-vite5
npm ci --install-links --prefix test/fixtures/kit3
```

`kit2` runs SvelteKit 2 on Vite 6 and `kit3` runs SvelteKit 3 on Vite 8.
`kit2-vite5` runs SvelteKit 2 on Vite 5, the oldest Vite the Kit 2 peer range
admits; select it with `--kit 2 --vite 5`.

Run all compatibility combinations in sequence (eleven, plus two
lowercase-drive cases on Windows):

```sh
npm run verify:kit
```

Run one combination while developing:

```sh
node test/kit-compat/run.mjs --kit 2 --mode production
node test/kit-compat/run.mjs --kit 2 --mode dev --hmr
node test/kit-compat/run.mjs --kit 2 --mode dev --ssr-optimize
node test/kit-compat/run.mjs --kit 2 --vite 5 --mode production
node test/kit-compat/run.mjs --kit 2 --vite 5 --mode dev --hmr
node test/kit-compat/run.mjs --kit 3 --mode production
node test/kit-compat/run.mjs --kit 3 --mode dev --hmr
node test/kit-compat/run.mjs --kit 2 --mode dev --no-devtools
node test/kit-compat/run.mjs --kit 3 --mode dev --no-devtools
node test/kit-compat/run.mjs --kit 3 --mode dev --hmr --adapter wrapped
node test/kit-compat/run.mjs --kit 3 --mode dev --hmr --adapter none
node test/kit-compat/run.mjs --kit 3 --mode production --drive-case lower
node test/kit-compat/run.mjs --kit 3 --mode dev --hmr --drive-case lower
```

Each fixture installs this checkout as a packed copy, so repeat its
`npm ci --install-links` after changing `src/`; the runner refuses a fixture
whose installed copy differs from the checkout. All fixtures use
the adapter version locked in their respective package-lock.json files.

The dedicated Kit 2 cold-optimization run (`--ssr-optimize`) requires Vite 6 or newer, because
Vite 5's development SSR optimizer pre-bundles only its `include` list and does not discover late
dependencies; both `matrix.mjs` and `run.mjs` gate it on the fixture's installed Vite major. It
increments the counter over WebSocket before and after the SSR optimizer discovers a late
dependency, and verifies that both the server-rendered `/ssr-counter` route's `.load()` and a
bare `svelte-realtime` import match the live WebSocket count rather than the initial zero value.
The report records the changed dependency URL hash and the rebuilt entry's file hash. A fresh
WebSocket receives a scheduled event and verifies that the rebuilt live module instance changed
and the current live handler sees the same counter. It also verifies that the client optimizer
pre-bundles bare `svelte-realtime` from an installed copy on Vite 6+ and that an SSR-optimized
dependency importing bare `svelte-realtime` shares the live server registry.
The hooks-reload matrix starts its own Vite server so its first edit has a clean registry.
The Vite 5 run adds and removes a live module that declares a cron job, checks that the cron
registry grows and shrinks with it, verifies that existing jobs keep ticking and the removed job
stops, verifies that Vite 5 honors an application `svelte-realtime/server` alias for bare
`svelte-realtime` imports during dependency resolution, checks Vite 5 SSR externalization conflict
warnings, resolves the live handler, edits its shared state module, and checks that HTTP and
WebSocket both return the same new instance ID. The Kit 3 HMR runs also assert that neither
scheduled cron slots nor `live.effect` watchers double-fire across reloads.

The runner uses each fixture's own Vite binary and an OS-assigned port.
Readiness requires the fixture's `/readiness.json` route to return the spawned
process ID and a fresh per-run fixture token; an unrelated listener cannot
satisfy startup. The route loads no live module and no page; its JSON suffix
keeps Vite from treating the preflight as a client module and ending its
dependency crawl before the first navigation.
Production runs remove old build output and rebuild before starting the generated server.
Development runs force dependency optimization, then
open a WebSocket and execute the first RPC before any page loads. The browser
loads generated `$live` imports, checks an RPC response on the wire, and observes
a server-published value in two independent page stores. An HTTP endpoint reads
the same server state. A module-scope private environment import verifies server
initialization with the harmless value `fixture-secret`.

Devtools checks require the runtime object and overlay to load in development.
Production and `--no-devtools` runs require both to be absent. `--hmr` replaces a
handler, removes another (the server masks a call to it as `FORBIDDEN`), and
checks both RPC results and live store delivery. Browser console output is
captured with the server output, and HMR must not emit the Cloudflare Tunnel
cookie warning for normal server restarts.
That single edit must reload the registry exactly once, even when Vite reports
the file under more than one path spelling.
A route-only edit then verifies the updated HTTP response, fresh WebSocket RPC,
and matching stores in both pages. Adding and removing a live file must update
the RPC registry and preserve shared HTTP and WebSocket state. A syntax error
saved into a live module must report a failed reload while the previous
handlers keep serving, and the repaired save must register the new handlers
without splitting state. Editing `src/hooks.ws.js` must load the new upgrade
hook on fresh connections while live handlers and shared state survive; deleting
it and creating it again must do the same. Kit 3 development also covers a renamed
adapter and a configuration without an inline adapter.
On Windows, `--drive-case lower` starts Vite from the fixture path with a
lowercase drive letter, as a VS Code terminal often does. SvelteKit keeps that
spelling while Vite 8 resolves its root to the uppercase one, so a module
imported under both would run twice. The run first checks that the two
spellings really differ, then requires routes and live handlers to share state.
The edited sources are restored byte for byte even on failure. Run only one
compatibility command at a time per fixture.

Registry work has a 30-second caller deadline. An import that outlives that
deadline keeps the internal queue occupied until it settles; newer writes
cannot interleave with its eventual registration. Writes that time out before
starting can be retried by saving again. Fix or restart a permanently stalled
dev server; the timeout does not cancel module evaluation.

Each direct `run.mjs` invocation writes named pass/fail checks and captured server output to
`test-results/kit-compat-<major>[-vite5]-<mode>[-no-devtools][-ssr-optimize].json`. Use
`--report <path>` for a distinct output file. `matrix.mjs` writes one report per variant to
`test-results/kit-compat-kit<major>[-vite5]-<mode>[-hmr|-no-devtools|-ssr-optimize|-adapter<mode>|-drive-case<case>].json`
and summarizes them in `test-results/kit-compat-matrix.json`. Failures return a nonzero exit code;
assertions are never skipped.
The named checks let mutation runs distinguish an assertion failure from a
startup or dependency failure.

The matrix lists checks that fail because of the installed svelte-adapter-uws
version, in `known-failures.mjs`. Each entry names the adapter version, the runs
it applies to, the checks it covers and an error signature, so a failure of the
same check for another reason is still a failure. The fixture's state module
carries a random instance id that `/state` and the `instance` RPC return; a
shared-state assertion carries the text `state split between HTTP and
WebSocket` only when the two ids differ. Assertions that WebSocket handlers
follow a reload carry `WebSocket handlers did not follow the reload` and keep
the value they received. A matching failure is reported as a known adapter
failure and the run continues with every remaining check; an entry that leaves
the server unusable restarts it on the same port first, and the report lists
those restarts. Any other failure fails the matrix. An entry covers every run in
its scope whether or not the failure occurs in that run, because the adapter
behaviour it describes depends on the order in which Vite delivers reload
events; the matrix prints the entries a run did not need. The entries describe
svelte-adapter-uws 0.6.0-next.96. From 0.6.0-next.97 onward, every run passes without them:

- Kit 3 development with a wrapped or omitted adapter entry: the dev server and
  the WebSocket handler load separate module instances, so the shared-state
  and reload checks of those runs fail.
- Kit 3 development: after a route edit reloads the SSR runner, the adapter does
  not import the WebSocket handler again; the run restarts the server and
  continues.
- Kit 2 and Kit 3 development: after `src/hooks.ws.js` is deleted and created
  again, the adapter keeps serving the previous upgrade handler; the signature
  includes that handler's stale answer.

The scaffolder smoke uses a loopback npm registry to serve candidate archives.
All other packages resolve from the normal npm registry, and strict peer
resolution stays enabled. It creates an isolated npm project, invokes the real
CLI, builds the generated app, and checks counter updates in two pages in
production and development. The development run starts with an empty Vite
dependency cache. It fails if Vite reports dependencies optimized after its
first optimization, reloads for changed dependencies, or loads either page
more than once, and it names every condition that failed.
By default the test packs this checkout and invokes the package through
`npm exec --package=<archive>` with the README Quick start arguments.
The minimal app uses the counter and page from `docs/manual-setup.md` in
that same archive. Each file must have exactly one example.
Pass explicit archives to check a particular install.

```sh
npm pack --pack-destination test-results
npm pack svelte-adapter-uws@<adapter-version> --pack-destination test-results
npm run test:kit-scaffold -- --adapter-pack test-results/svelte-adapter-uws-<adapter-version>.tgz --realtime-pack test-results/svelte-realtime-<version>.tgz
```

To include the demo alongside the minimal and example apps, provide a
disposable loopback Redis instance. For example, run
`npm run test:kit-scaffold -- --demo-redis-url redis://127.0.0.1:6379`.
Without Redis the report marks the demo skipped. Each app runs in cold dev,
restarted dev and production. Browser coverage is under `coverage/scaffold`.
Scaffold logs and results are saved under `test-results/scaffold-<timestamp>/`.
When running Playwright's other suites, use `--output=test-results/e2e-artifacts`
so its cleanup preserves these reports.
