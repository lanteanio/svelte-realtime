<p align="center">
  <a href="https://svelte-realtime.dev">
    <img src="./docs/assets/svelte-realtime.png" alt="svelte-realtime" width="240" />
  </a>
</p>

<a id="svelte-realtime"></a>
<h1 align="center">svelte-realtime</h1>

<p align="center">
  Realtime RPC and reactive subscriptions for SvelteKit.
</p>

<p align="center">
  <a href="https://svelte-realtime.dev">Read the docs</a> | <a href="https://svelte-realtime.dev/tutorial">Try the tutorial</a> | <a href="https://svelte-realtime-demo.lantean.io">Open the live demo</a> | <a href="https://github.com/lanteanio/svelte-realtime/blob/dev/CONTRIBUTING.md">Contributing</a>
</p>

**Official links:** [GitHub owner](https://github.com/lanteanio) | [Documentation](https://svelte-realtime.dev/) | [Live demo](https://svelte-realtime-demo.lantean.io/) | `svti.me` is the ecosystem-owned runtime-help redirect domain.

<!-- documentation-paths:start -->
**Choose a documentation path:**

| Need | Type | Start here | Owner |
| --- | --- | --- | --- |
| Decide whether this package fits | Identity | [Package overview](#svelte-realtime) | README.md |
| Run the first working example | First success | [Quick start](#quick-start) | README.md |
| Choose a supported tuple | Compatibility | [Version compatibility](#version-compatibility) | README.md |
| Learn by building | Tutorial | [Interactive lessons](https://svelte-realtime.dev/tutorial) | svelte-realtime.dev |
| Add realtime to an existing app | How-to | [Manual setup guide](https://svelte-realtime.dev/docs/manual-setup) | svelte-realtime.dev |
| Configure the WebSocket server | Reference | [Adapter reference](https://svelte-realtime.dev/docs/ecosystem/adapter) | svelte-realtime.dev |
| Look up RPC behavior | Reference | [RPC reference](https://svelte-realtime.dev/docs/rpc) | svelte-realtime.dev |
| Understand boundaries and flow | Explanation | [Architecture](https://svelte-realtime.dev/docs/architecture) | svelte-realtime.dev |
| Deploy and operate a service | Operations | [Deployment guide](https://svelte-realtime.dev/guides/deployment) | svelte-realtime.dev |
<!-- documentation-paths:end -->

---

After the scaffold's native preflight and production build pass, write server functions, import them in components, and call them over WebSocket. The runtime handles pub/sub and protocol wiring; platform, native-addon, authentication, and build prerequisites still apply.

**Upgrading?** Read the [0.6 upgrade actions](./docs/0.6-upgrade.md), [release scope](./docs/releasing.md#realtime-package-scope), [0.6.0-next.93 release notes](./docs/releases/0.6.0-next.93.md), [release history](./CHANGELOG.md), [migration guide](./MIGRATION.md), and [companion adapter migration guide](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/MIGRATION.md).

The shared [translation contract](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/translating.md) defines the English source locale, application-owned catalogs, stable machine fields, placeholders, and bidirectional text across all three ecosystem packages.

The canonical [privacy integration contract](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/privacy-integration.md) maps browser, in-process, Redis/Postgres, durable-work, telemetry, and application-owned data across all three packages. Its generated [host worksheet](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/privacy/v1/ropa-dpa-transfer-checklist.md) must be completed for the deployment; `live.forget` is one erasure leg and does not clear browsers, observability backends, backups, or unregistered stores.

During an incident, start from the ecosystem's versioned [operations pack v1](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/operations/v1/README.md). It routes process, Redis, durable-work and state-delivery failures to cold runbooks with explicit stop conditions and recovery checks. Its [correlated resource-control response](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/operations/v1/resource-controls.md) keeps realtime `degraded` mitigation active through Redis repair, bounded rehydration, queue drain, and protection relaxation instead of treating a transport `recovered` event as complete application recovery.

Before launch or a scaling-policy change, use the ecosystem's versioned [capacity kit v1](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/capacity/v1/README.md). Its open-arrival proof records the deployment's realtime traffic mix, exact topology and package identities, peak p50/p95/p99 and errors, the first shared or per-instance resource to saturate, and recovery under continuing traffic. The in-process benchmark suite is not a production capacity claim.

---

<a id="getting-started"></a>

## Quick start

<!-- compatibility-cli:start -->
```bash
npx svelte-realtime@0.6.0-next.93 my-app --template example
cd my-app
npm run dev
```

For interactive prompts, run `npx svelte-realtime@0.6.0-next.93 my-app` in a terminal. Piped input and CI require both a project name and `--template minimal|example|demo`; missing values produce an immediate error with an example command.
<!-- compatibility-cli:end -->

The CLI checks Node, OS, architecture and Linux libc before creating a directory or fetching a template. Svelte, SvelteKit, Vite and each adapter are optional npm peers so `npx` can run these checks without first installing the application stack. Your application still needs the framework and one active adapter.

The scaffold installs the tuple from [Version compatibility](#version-compatibility), writes the current `sv` Vite configuration, checks the installed native addon and completes a production build before printing `Verified`. The example opens with a working counter. The [first-run transcript](./docs/first-run.md) records the checkpoints and expected scaffold-auth warning. The demo uses the immutable revision embedded in this CLI release, verified before installation or build; see [template provenance](docs/releasing.md#demo-template-provenance).

---

## Version compatibility

The three ecosystem packages move together. Bump them as a group. The [CI support matrix](docs/ci-support.md) lists exact runtime lanes and floor/latest peer coverage:

<!-- compatibility:start -->
| `svelte-adapter-uws` | `svelte-realtime` | `svelte-adapter-uws-extensions` | Notes |
| --- | --- | --- | --- |
| `0.4.x` | `0.4.x` | `0.4.x` | Legacy. |
| `^0.5.11` | `0.5.x` | `0.5.x` | Stable. Node `>=22.0.0` required. |
| `0.6.0-next.99` | `0.6.0-next.93` | `0.6.0-next.66` | Minimum uWS adapter for current development. Node `>=22.0.0` required. |

For the uWS prerelease, choose **one** install command below. Pin the tested combination together and commit the resulting lockfile. A single install can still mix prereleases. The published Realtime `0.6.0-next.93` declares an optional `svelte-adapter-uws` peer of `^0.6.0-next.97`. The current development manifest raises that range to `^0.6.0-next.99`, which accepts later prereleases of 0.6.0 as well as compatible stable releases. Realtime has no extensions peer. Extensions declares its own adapter range. For example, npm accepts extensions `0.6.0-next.65` with the adapter and Realtime versions above because its adapter range starts at `0.6.0-next.97`.

A package manager may warn about conflicting peers or stop installation (for example, npm's `ERESOLVE`), depending on the dependency tree and settings. A successful install only establishes that the installer accepted the tree. Check `npm ls --all` against the tested versions. The adapter's startup banner separately reports the versions it resolved and the protocol revision. It does not enforce the tested combination.

**Without extensions**

```bash
npm install --save-exact svelte-adapter-uws@0.6.0-next.99 svelte-realtime@0.6.0-next.93
```

**With extensions**

```bash
npm install --save-exact svelte-adapter-uws@0.6.0-next.99 svelte-adapter-uws-extensions@0.6.0-next.66 svelte-realtime@0.6.0-next.93
```

For either setup, install the matching native addon from upstream and `ws` for development, then check the dependency tree and native runtime. Keep the upstream dependency when upgrading from 0.5. If your environment cannot fetch GitHub archives, use the [ws adapter](#adapter-startup-checks) with its coordinated release.

```bash
npm install https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz
npm install -D ws
npm ls --all
npm exec -- svelte-adapter-uws-preflight
```
<!-- compatibility:end -->

**pnpm 11 and 12.** If the adapter depends on an upstream Git or archive URL, pnpm can stop with `ERR_PNPM_EXOTIC_SUBDEP`. Keep the default `blockExoticSubdeps` policy and remove only the adapter's optional transitive copy in the root `pnpm-workspace.yaml`.

```yaml
overrides:
  "svelte-adapter-uws>uWebSockets.js": "-"
```

Add the matching upstream archive URL as the application's direct production dependency named `uWebSockets.js` in `package.json`. Use the version required by your adapter. Run `pnpm install` and `pnpm exec svelte-adapter-uws-preflight`. A direct dependency alone leaves the blocked transitive URL in the graph. Projects that already set `blockExoticSubdeps: false` allow transitive URLs for the entire workspace.

Follow the [0.6 upgrade guide](docs/0.6-upgrade.md#installation) for source edits and verification in adapter, extensions and Realtime order.

SvelteKit 2 and 3 are supported. The scaffolder and SvelteKit 3 need Node 22.17+ on 22.x, or Node 24+; the pinned native server supports Node 22 or newer with a matching OS/architecture binary. Linux requires glibc 2.38 or newer; musl (including Alpine) is unsupported. Run the native preflight above before building; it checks the installed addon as well as Node, OS, architecture and libc.

Svelte 4 and 5 are both supported; the [locked Svelte 4 profile](docs/svelte-support.md) gives exact versions and executable checks. Four features ship Svelte 5 rune modules and need Svelte 5: `live.doc`, `live.smooth`, a `live.multiplayer` export with presence, cursors, an owner or a field surface (Svelte 5.7 or later), and an enumerable `live.room` (its `rooms()` lobby view). On an older Svelte the Vite plugin stops the build with an error naming the `$live` module, the feature and the Svelte it needs. Every store also has a cached `.current` value; reading it in a Svelte 5 reaction subscribes automatically.

---

### Adapter startup checks

The 0.6 development build supports three individually optional adapter peers. Install at least one, select exactly one in the SvelteKit configuration and use its matching Vite plugin. You can have several installed. Realtime uses the configured provider for the browser, the server and lazy plugins.

| Provider | SvelteKit adapter name | Vite import |
| --- | --- | --- |
| `svelte-adapter-uws` | `adapter-uws` | `svelte-adapter-uws/vite` |
| `svelte-adapter-ws` | `adapter-ws` | `svelte-adapter-ws/vite` |
| `svelte-adapter-bunserve` | `adapter-bunserve` | `svelte-adapter-bunserve/vite` |

Use the coordinated 0.6 builds. The ws and Bunserve adapters need their new platform and plugin entry points. Run the uWS native preflight only for uWS. With multiple packages installed, TypeScript uses your `App.Platform` declaration or an explicit `adapter` field such as `adapter: 'svelte-adapter-ws'` on `Register` in `svelte-realtime/server`. With neither hint, use the common operations. These type hints do not change the build selection.

`realtime().init({ platform })` checks the worker methods supplied by `svelte-adapter-uws` starting with `0.6.0-next.99`. The standard adapter needs no extra configuration. If startup reports `PLATFORM_ACTIVATION_FAILED`, check the installed adapter version and each member listed in the error.

For an alternate adapter, pass its declaration as `realtime({ platformContract })`. Build it with `definePlatformContract` from `svelte-adapter-uws/platform-contract`. Declare worker-level `publish` and `send`, plus `authorizeWireSubscribe` for strict subscriptions and `authorizeDelivery` when configuring delivery authorization. Realtime rejects an invalid declaration with `INVALID_PLATFORM_CONTRACT`. Setting `authorizeWireSubscribe: false` alone still selects the standard platform contract.

## Manual setup

The [manual setup guide](https://svelte-realtime.dev/docs/manual-setup) walks through adding Realtime to an existing project. For this release, use the [compatibility table](#version-compatibility) for the install versions and the tested SvelteKit 2 and 3 files below. For a new project, start with [Quick start](#quick-start).

### Step 1: Install everything

Run the install and native preflight commands in [Version compatibility](#version-compatibility).

Continue only after the last command prints `preflight OK`. A failure stops at the unmet prerequisite and prints the matching install or platform action. With Yarn, first put the archive URL `https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz` under `"resolutions": { "uWebSockets.js": ... }` in `package.json`, as the adapter's [package-manager table](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/native-security.md#package-managers) shows, set `nodeLinker: node-modules` in `.yarnrc.yml` and add the archive as `uWebSockets.js@<archive URL>`. The scaffolder does all three in a Yarn app.

`svelte-adapter-uws` runs the SvelteKit server, `svelte-realtime` provides RPC and streams, `uWebSockets.js` supplies the native HTTP/WebSocket server, and the dev-only `ws` dependency supports `npm run dev`.

### Step 2: Configure the adapter and Vite plugins

The example uses `svelte-adapter-uws`. Use one active adapter per app and import its matching Vite plugin. See the [adapter reference](https://svelte-realtime.dev/docs/ecosystem/adapter) for [configuration](https://svelte-realtime.dev/docs/ecosystem/adapter/config), the [platform API](https://svelte-realtime.dev/docs/ecosystem/adapter/platform) and [plugin contracts](https://svelte-realtime.dev/docs/ecosystem/adapter/plugins).

**SvelteKit 3** requires adapter configuration in `sveltekit({ ... })`. **SvelteKit 2.62 and later 2.x versions** also support this layout. Keep the adapter and both Vite plugins in `vite.config.ts` or `vite.config.js`.

```ts
// vite.config.ts
import adapter from 'svelte-adapter-uws';
import { sveltekit } from '@sveltejs/kit/vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ websocket: true })
    }),
    uws(),
    realtime()
  ]
});
```

When switching to this layout, move `kit.adapter` to the top-level `adapter` option shown above. Migrate your other settings and remove `svelte.config.js` or `svelte.config.ts`. SvelteKit 3 stops with `config_file_unsupported` if either file remains. SvelteKit 2.62 and later 2.x versions warn and ignore the file when you pass options to `sveltekit()`.

**SvelteKit 2 before 2.62** requires the two-file layout below. You can keep it on later 2.x versions too. Set the adapter in `svelte.config.js` and call `sveltekit()` without arguments in `vite.config.js`.

```js
// svelte.config.js
import adapter from 'svelte-adapter-uws';
export default { kit: { adapter: adapter({ websocket: true }) } };
```

```js
// vite.config.js
import { sveltekit } from '@sveltejs/kit/vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import { defineConfig } from 'vite';
export default defineConfig({ plugins: [sveltekit(), uws(), realtime()] });
```

### Step 3: Create the WebSocket hooks file

Create `src/hooks.ws.js`. This local-only demo accepts every connection with a fresh identity; replace `upgrade` with verified session authentication before deployment.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade() {
  return { id: crypto.randomUUID() };
}
```

`init` arms strict wire-subscribe authorization at startup (`open` arms each connection); `message` routes RPC and streams; `unsubscribe` and `close` release stream and connection state; `shutdown` drains in-flight work.

> **This file is required.** The Vite plugin will warn at startup if it finds live modules in `src/live/` but no `src/hooks.ws.js` (or `.ts`). Without it, WebSocket messages have nothing on the server side to route them, and all RPC calls will silently time out. TypeScript apps can [declare the connection user type once](docs/user-types.md) for all live handlers and guards.

### Step 4: Add an in-memory counter

Create the `src/live/` directory. Every `.js` file in this directory becomes a module of callable server functions.

```js
// src/live/counter.js
// realtime-allow-public
import { live } from 'svelte-realtime/server';

let count = 0;
export const increment = live((ctx) => {
  count++;
  ctx.publish('count', 'set', count);
  return count;
});
export const counter = live.stream('count', () => count, { merge: 'set' });
```

The counter is public to every connected client, so `// realtime-allow-public` suppresses the warning about a missing `_guard` without changing access. For restricted modules, use [per-module auth](#per-module-auth) instead. `live()` marks a function as callable over WebSocket. The first argument is always `ctx` (context), which contains the user data from `upgrade()`, the WebSocket connection, and a `publish` function for sending events to all subscribers.

`live.stream()` creates a reactive subscription. When a client subscribes, it gets the initial data from the function, then receives live updates whenever someone publishes to that topic.

### Step 5: Replace the home page

```svelte
<!-- src/routes/+page.svelte -->
<script>
  import { counter, increment } from '$live/counter';
  const status = counter.status;
  const error = counter.error;
  let pending = $state(false);
  let failure = $state('');
  async function increase() {
    if (pending) return;
    pending = true;
    failure = '';
    try { await increment(); }
    catch (error) { failure = error instanceof Error ? error.message : 'Please try again.'; }
    finally { pending = false; }
  }
</script>

<h1>Shared counter</h1>
<p role="status" aria-live="polite">
  {#if failure || error.current}{failure || error.current.message}
  {:else if counter.current === undefined || status.current !== 'connected'}Connecting...
  {:else}Count: {counter.current}{/if}
</p>
<button onclick={increase} disabled={status.current !== 'connected'} aria-disabled={pending}>
  Increase count by one
</button>
```

`$live/counter` is generated from `src/live/counter.js`: `increment` is an async RPC function and `counter` is a store that receives the initial value and every published update. No database, Redis or separate backend is needed for this single-process demo.

### Step 6: Start, try and stop

Run `npm run dev -- --host 127.0.0.1`. Vite prints a local URL (normally `http://127.0.0.1:5173`); open that exact URL in two tabs. Both show `Count: 0`. Click **Increase count by one** in either tab: both must show `Count: 1` without refreshing.

Stop with Ctrl+C. Restart the command and reload both tabs to reset the counter to zero; refreshing a tab alone preserves the server's count. The counter is intentionally lost on restart or server-module reload. Before deployment, replace the demo identity and choose durable storage for data you need to retain.

If the button stays disabled, inspect the browser console and terminal, confirm all three hook exports and both Vite plugins, then reload after fixing the error. If the port is busy, use the URL Vite prints. Native-addon or Node errors belong to the preflight in step 1; resolve them before continuing. To check the production build, run `npm run build` (a runnable `build/index.js` is created), then `node build/index.js`; stop that server with Ctrl+C too.

---

## How it works

```
You write:     src/live/chat.js       (server functions)
You import:    $live/chat             (auto-generated client stubs)

live()         -> RPC call over WebSocket (async function)
live.stream()  -> Svelte store with initial data + live updates
```

The examples use the SvelteKit 3 starter's `#lib/*` mapping for files in `src/lib`. Include the file extension, as in `#lib/error-text.js` or `#lib/StreamView.svelte`. In a SvelteKit 2 project, use `$lib/error-text.js` or `$lib/StreamView.svelte` instead. Keep `$live/chat` unchanged on both versions. The Realtime Vite plugin resolves it.

The `ctx` object passed to every server function contains:

| Field | Description |
|---|---|
| `ctx.user` | Your `upgrade()` data, with adapter-injected properties such as `__subscriptions` and `remoteAddress` that the adapter strips before broadcasting to other clients |
| `ctx.ws` | The raw WebSocket connection |
| `ctx.platform` | The adapter platform API, scoped so `platform.requestId` matches this operation |
| `ctx.publish` | Publish an event in tenant scope, honoring every stream declaration (`replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`, and the dev silent-topic watchdog). Rejects `__`-prefixed topics with `LiveError('INVALID_TOPIC')` (use `ctx.platform.publish()` directly for system channels) |
| `ctx.cursor` | Cursor from a `loadMore()` call, or `null` |
| `ctx.connectionId` | Stable WebSocket connection id (`undefined` for direct HTTP/SSR work) |
| `ctx.requestId` | Per-operation correlation id; a bounded RPC envelope id on WebSocket or the per-request adapter id for HTTP/SSR |
| `ctx.abortSignal` | This call's `AbortSignal`: fires within 250 ms after its budget (the function's `timeout`, else 30 s, on both ends) or when its connection closes, never after the call settled; pass it to `fetch` or a database driver. See [RPC admission](docs/rpc-admission.md) |
| `ctx.publishThrottled` | `(topic, event, data, ms)` (deprecated alias `ctx.throttle`) - send the first value immediately and the last pending value after `ms` milliseconds. Delivery is unsequenced (`{ seq: false }`), applies tenant scoping, `transform` then `piiRedact` and bypasses `replay`, `coalesceBy`, `invalidateOn`, and `staleAfterMs` (do not feed `replay: true` streams through it) |
| `ctx.publishDebounced` | `(topic, event, data, ms)` (deprecated alias `ctx.debounce`) - send after `ms` milliseconds of silence. Delivery is unsequenced (`{ seq: false }`), applies tenant scoping, `transform` then `piiRedact` and bypasses `replay`, `coalesceBy`, `invalidateOn`, and `staleAfterMs` (do not feed `replay: true` streams through it) |
| `ctx.signal` | `(userId, event, data)` - point-to-point message (upload handlers use `ctx.abortSignal` for cancellation; their legacy `ctx.signal` is a deprecated cancellation alias - see [Streaming uploads](#streaming-uploads)) |
| `ctx.batch` / `ctx.publishBatched` | `ctx.batch(messages)` publishes a list; `ctx.publishBatched(messages, { compress: true })` requests native wire batching. Both accept arrays/iterables of logical topics in tenant scope, honor all stream declarations (`replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`), and refuse non-iterables with `TypeError`. |

For stable runtime IDs, exact emitted prefixes, causes, and recovery guidance, see the generated [runtime error reference](./docs/errors.md).

For per-player state, import `getIdentityKey` from `svelte-realtime/server`. `getIdentityKey(ctx)` works in guards, stream filters and RPC handlers, and `getIdentityKey(ws)` works synchronously in a close hook. Both return the opaque key `live.smooth()` uses for the entity. Signed-in connections share a key from the normalized upgrade ID (`id`, `user_id` or `userId`), with reserved names escaped. A guest key lasts for its socket's lifetime. Socketless anonymous calls share one key, so pass a user when those calls need distinct identities. Include the tenant in application maps shared across tenants and use guards to authorize access.

---

## Table of contents

<!-- topic-index:start -->

### Start here

[Quick start](#quick-start) | [Version compatibility](#version-compatibility) | [Manual setup](#manual-setup) | [How it works](#how-it-works)

### Server and streams

[Merge strategies](#merge-strategies) | [Error handling](#error-handling) | [Per-module auth](#per-module-auth) | [Dynamic topics](#dynamic-topics) | [Topic registry](#topic-registry) | [Schema validation](#schema-validation) | [Channels](#channels) | [SSR hydration](#ssr-hydration) | [Global middleware](#global-middleware) | [Throttle and debounce](#throttle-and-debounce) | [Stream lifecycle hooks](#stream-lifecycle-hooks) | [De-herding thundering-herd broadcasts](#de-herding-thundering-herd-broadcasts) | [Access control](#access-control) | [Multi-tenancy (live.tenant)](#multi-tenancy-livetenant) | [Rate limiting](#rate-limiting) | [Load shedding](#load-shedding) | [Concurrency control](#concurrency-control) | [Server-initiated push](#server-initiated-push) | [Prometheus metrics](#prometheus-metrics) | [Server introspection](#server-introspection) | [Production assertions](#production-assertions) | [Circuit breaker](#circuit-breaker) | [Request correlation](#request-correlation) | [Per-room alarms](#per-room-alarms) | [Cron scheduling](#cron-scheduling) | [Feature flags](#feature-flags) | [Derived streams](#derived-streams) | [Effects](#effects) | [Aggregates](#aggregates) | [Gates](#gates) | [Pipes](#pipes) | [Binary RPC](#binary-rpc) | [Streaming uploads](#streaming-uploads) | [Rooms](#rooms) | [Multiplayer](#multiplayer) | [Smoothed entities](#smoothed-entities) | [Shared documents](#shared-documents) | [Webhooks](#webhooks) | [Outbound webhooks](#outbound-webhooks) | [Signals](#signals) | [Schema evolution](#schema-evolution) | [Delta sync and replay](#delta-sync-and-replay)

### Client features

[Connection state stores](#connection-state-stores) | [Svelte 5 store helpers](#svelte-5-store-helpers) | [Batching](#batching) | [Volatile RPC (fire-and-forget)](#volatile-rpc-fire-and-forget) | [Optimistic updates](#optimistic-updates) | [Stream pagination](#stream-pagination) | [Undo and redo](#undo-and-redo) | [Request deduplication](#request-deduplication) | [Idempotency keys](#idempotency-keys) | [Offline queue](#offline-queue) | [Connection hooks](#connection-hooks) | [SvelteKit transport](#sveltekit-transport) | [Combine stores](#combine-stores)

### Deployment

[Redis multi-instance](#redis-multi-instance) | [Postgres NOTIFY](#postgres-notify) | [Failure modes](#failure-modes) | [Clustering](#clustering) | [Capacity model](#capacity-model) | [Production limits](#production-limits) | [Tauri and Capacitor](#tauri-and-capacitor)

### Reference

[Error reporting](#error-reporting) | [Custom message handling](#custom-message-handling) | [Server-Side HMR](#server-side-hmr) | [DevTools](#devtools) | [Testing](#testing) | [Server API reference](#server-api-reference) | [Client API reference](#client-api-reference) | [Vite plugin options](#vite-plugin-options) | [Benchmarks](#benchmarks) | [License](#license)



[Package exports](./docs/package-exports.md) | [Release history](./CHANGELOG.md) | [Migration guide](./MIGRATION.md)

<!-- topic-index:end -->

---

## Merge strategies

The `merge` option on `live.stream()` controls how live pub/sub events are applied to the store. Streams, rooms, multiplayer rooms, derived streams and channels reject unknown merge strategies at declaration. Choose `crud`, `latest`, `set`, `presence` or `cursor`.

### crud (default)

Handles `created`, `updated`, `deleted` events. The store maintains an array, keyed by `id` (configurable with `key`). Set `max` to cap the buffer size and drop the oldest items when exceeded (useful for live feeds with `prepend: true`). The cap applies to snapshots, hydration, live events, and pagination. Keyed streams ignore rows missing their key field and report the stream path and key once in development; explicit `null` keys remain valid.
<!-- doc-code: ambient names="live" -->
```js
// Server
export const todos = live.stream('todos', async (ctx) => {
  return db.todos.all();
}, { merge: 'crud', key: 'id' });

export const addTodo = live(async (ctx, text) => {
  const todo = await db.todos.insert({ text });
  ctx.publish('todos', 'created', todo);
  return todo;
});
```

```svelte
<!-- Client -->
<script>
  import { todos, addTodo } from '$live/todos';
</script>

{#each todos.current as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

**Ordering writes to one row.** By default crud is last-writer-by-arrival: each client applies `created`, `updated` and `deleted` in the order its socket delivers them. Two replicas publishing absolute values for one row can reach two clients in opposite orders, and a client that receives the older value last keeps it. Live events are applied in the order they arrive, and an event delivered twice is applied twice; `seq` only moves the resume cursor, which keeps the highest sequence seen until the next subscribe answer sets it. An event that arrives after a later one and is still in flight when the socket drops is therefore skipped by the next resume. Name a monotonic field the publisher sets, such as a counter from the shared store, with `rowVersion: 'rev'`: a `created` or `updated` row whose version is not greater than the held row's is dropped, and a `deleted` below it is ignored. Versions compare as numbers or as strings; strings compare character by character, so `'10'` sorts before `'9'`: zero-pad string versions to a fixed width (`'0009'`, `'0010'`) or use numbers. A row without a comparable version applies as before, and a deleted row's version goes with it, so a `created` repeated after its `deleted` brings the row back. A wall-clock timestamp is not enough: two writes a client must order often share a millisecond. `set` and `latest` have no such option: a `set` stream shows the value that arrived last, and a `latest` stream lists a repeated event again. An event dropped by `rowVersion` produces no client value notification. This applies in Node and in browser animation-frame delivery; a pending optimistic mutation keeps its existing settlement behavior.

### latest

Ring buffer of the last N events. Good for activity feeds and logs. An event published while the loader runs reaches the client both in the snapshot and live, and is listed twice; give events an id and dedupe on it where that matters.
<!-- doc-code: ambient names="live" -->
```js
export const activity = live.stream('activity', async (ctx) => {
  return db.activity.recent(100);
}, { merge: 'latest', max: 100 });
```

### set

Replaces the entire value. Good for counters, status indicators, and aggregated data.
<!-- doc-code: ambient names="live" -->
```js
export const stats = live.stream('stats', async (ctx) => {
  return { users: 42, messages: 1337 };
}, { merge: 'set' });
```

### presence

Tracks connected users with `join` and `leave` events. Items are keyed by `.key`.
<!-- doc-code: ambient names="live" -->
```js
export const presence = live.stream(
  (ctx, roomId) => 'presence:' + roomId,
  async (ctx, roomId) => [],
  { merge: 'presence' }
);

export const join = live(async (ctx, roomId) => {
  ctx.publish('presence:' + roomId, 'join', { key: ctx.user.id, name: ctx.user.name });
});
```

```svelte
<script>
  import { presence } from '$live/room';
  let { data } = $props();
  const users = $derived(presence(data.roomId));
</script>

{#each users.current as user (user.key)}
  <span>{user.name}</span>
{/each}
```

Events: `join` (add/update by key), `leave` (remove by key), `set` (replace all).

### cursor

Tracks cursor positions with `update` and `remove` events. Items are keyed by `.key`.
<!-- doc-code: ambient names="live" -->
```js
export const cursors = live.stream(
  (ctx, docId) => 'cursors:' + docId,
  async (ctx, docId) => [],
  { merge: 'cursor' }
);

export const moveCursor = live(async (ctx, docId, x, y) => {
  ctx.publish('cursors:' + docId, 'update', { key: ctx.user.id, x, y, color: ctx.user.color });
});
```

Events: `update` (add/update by key), `remove` (remove by key), `set` (replace all).

### Stream options reference

| Option | Default | Description |
|---|---|---|
| `merge` | `'crud'` | Merge strategy: `'crud'`, `'latest'`, `'set'`, `'presence'`, `'cursor'` |
| `key` | `'id'` | Key field for `crud` mode |
| `rowVersion` | - | `crud` only: a monotonic row field; a write not newer than the held row is dropped (see [crud](#crud-default)) |
| `prepend` | `false` | Prepend new items instead of appending (`crud` mode) |
| `max` | `50` / `0` | Max items to keep. Defaults to 50 for `latest`, 0 (unlimited) for `crud`. Oldest items are dropped when exceeded |
| `replay` | `false` | Resume from checked replay when the client has a verified cursor |
| `args` | - | Standard Schema (Zod / ArkType / Valibot) for stream arguments. Validated before topic resolution - prevents topic injection via malformed dynamic-topic args |
| `transform` | - | `(data) => projection` applies to initial data (per item for arrays) and to Realtime publishes before redaction, replay and relay. Register the declaration on every publisher. Static names and inferable factories work without a local subscriber. |
| `transformTopic` | - | Pure synchronous `(logicalTopic) => boolean` for a transformed factory. Match every name it owns, without the tenant prefix. Required for [cross-worker projection with opaque factories](docs/0.6-upgrade.md#stream-projections). Without it, these factories can project only with an active local subscription. |
| `piiRedact` | - | Uniform PII / sensitive-field redaction on this stream's wire egress (initial load + live + replay + reloads). `true` strips the default sensitive-key set; `{ fields: { email: 'mask', ssn: 'omit', userId: 'hash' }, hashSalt }` applies per-field modes; or `(data) => projection`. Fail-closed; redacts before the replay buffer. See [Redacting PII on the wire](#redacting-pii-on-the-wire) |
| `coalesceBy` | - | `(data) => key` extractor. Publishes fan out via per-socket `sendCoalesced`; the latest value for each `(topic, key)` pair wins. For high-frequency latest-value streams (prices, cursors, presence). Static topics and pure, context-independent literal-prefix factories with single-segment string arguments keep relaying coalesced (through a platform with `relayCoalesced`, such as multi-worker clusters or the Redis pub/sub bus) when this instance has no local subscribers. Without that hook, relayed publishes use the platform's ordinary fan-out, including when a local subscriber is present. A factory can run again on publish to verify that the matched topic is one it actually returns; keep topic factories free of side effects. The key reads original data; `transform` projects the relayed payload. Context-dependent factory topics require a local subscription to resolve metadata. Cannot combine with `volatile` |
| `volatile` | `false` | Mark messages fire-and-forget. Disables seq stamping for this topic so reconnects with `lastSeenSeq` won't try to backfill. Wire-level drop-on-backpressure is the adapter's default. For typing indicators, telemetry pings, cursors |
| `staleAfterMs` | - | Per-topic staleness watchdog. If no events arrive for N ms, the loader re-runs and the result broadcasts as a `refreshed` event. Useful for streams whose source can quietly stop emitting. See [Stream lifecycle hooks](#stream-lifecycle-hooks) |
| `invalidateOn` | - | String or array of glob-style topic patterns (e.g. `'todos:*'`). An accepted application publication reloads matching streams with subscribers on the publishing worker. Patterns match within the stream's tenant; unscoped publications invalidate only unscoped streams. See [Topic-driven invalidation](#topic-driven-invalidation) for supported publishers. |
| `onError` | - | `(err, ctx, topic)` per-stream observer. Fires on loader throws (subscribe / stale-reload / `.load()` SSR). Errors thrown inside are silently swallowed |
| `classOfService` | - | Names a class registered via `live.admission()`. New subscribes are shed under matching pressure. See [Load shedding](#load-shedding) |
| `onSubscribe` | - | Callback `(ctx, topic)` fired when a client subscribes |
| `onUnsubscribe` | - | Callback `(ctx, topic, remainingSubscribers)` fired when a client disconnects. `remainingSubscribers` counts OTHER WebSockets still on the topic - use it to tear down upstream feeds at zero |
| `filter` / `access` | - | Per-connection publish filter (see [Access control](#access-control)) |
| `delta` | - | Delta sync config (see [Delta sync and replay](#delta-sync-and-replay)) |
| `version` | - | Schema version (see [Schema evolution](#schema-evolution)) |
| `migrate` | - | Migration functions (see [Schema evolution](#schema-evolution)) |

### Redacting PII on the wire

`piiRedact` strips, masks, or pseudonymizes sensitive fields before a stream's data leaves the process. It runs the SAME projection for every subscriber, on every egress path - the initial load, live publishes (including `ctx.publishThrottled` / `ctx.publishDebounced` / `ctx.batch` / `ctx.publishBatched`), server-pushed reloads, the out-of-band top-level `publish()`, inbound `live.webhook()`, cron ticks that target the stream, and replay. Redaction happens BEFORE the replay buffer, so raw PII never rests in the buffer and a reconnecting client's gap-fill cannot leak it.
<!-- doc-code: ambient names="live" -->
```js
// Strip the built-in sensitive-key set (token / secret / password / auth /
// session / cookie / jwt / credential) - zero config.
export const audit = live.stream('audit', loadAudit, { merge: 'crud', piiRedact: true });

// Per-field modes. Rules match by key name at any nesting depth.
export const tickets = live.stream('tickets', loadTickets, {
  merge: 'crud',
  piiRedact: {
    fields: {
      email: 'mask',     // -> '***'
      ssn: 'omit',       // key removed
      userId: 'hash'     // -> a stable salted HMAC pseudonym
    },
    hashSalt: process.env.PII_SALT,   // required when any field uses 'hash'
    defaults: true                    // also strip the sensitive-key set (default true)
  }
});

// Full control for scalar payloads or bespoke shaping.
export const feed = live.stream('feed', loadFeed, { piiRedact: (data) => projectForWire(data) });
```

Use a plain object or a null-prototype object for `fields`. Only its own rules apply. You can update the same object after declaring the stream. Supply `hashSalt` at declaration if you may add a hash rule later. An inherited policy is rejected at declaration. An invalid rule encountered during projection fails closed.

The built-in projection copies dates and unwraps boxed strings, numbers and booleans. HTTP and HTTPS URL objects keep the origin and path. Credentials, query and fragment are removed. Other URL objects become `{}`. URL strings are ordinary strings. Mask or omit the field if its path or string value contains private data.

The projection skips functions and custom `toJSON` methods. For example, an object with a `value` of `5` and a formatter returning `"5 EUR"` sends `{"value":5}`. Classes, maps, sets and errors contribute only their own enumerable fields. Use a custom projection for formats such as decimal strings.

Modes: `omit` deletes the key; `mask` replaces the value with `'***'`; `hash` replaces it with a short HMAC-SHA256 pseudonym (the same input always maps to the same token, so analytics can join on it without holding the identity - set a stable `hashSalt` so the pseudonym is consistent across restarts and cluster instances yet not reversible).

The redactor is non-mutating (your published object is never altered) and **fail-closed**: if it throws, the publish is dropped (or the initial data is nulled) rather than broadcasting raw fields. This also applies to a dynamic topic matched by its declaration-time pattern, before any local subscriber resolves it. Redaction is UNIFORM by design, preserving native fan-out and keeping raw fields out of the replay buffer for covered topics. For per-audience differences (admins see a field, members do not), expose separate streams gated with [access control](#access-control) and give each the redaction it needs. Field-level redaction applies to object payloads; for a scalar payload, use the function form.

**In a cluster**, redaction runs on the instance that publishes. A dynamic (factory) topic can be published from an instance that never subscribed to that resolved topic (a peer holds the subscriber), so the framework also registers the stream's redactor keyed by the factory's derived topic *skeleton* - `(ctx, roomId) => 'chat:' + roomId` derives `chat:{arg}` - and applies it to any resolved instance send-side, before the wire and the cluster relay. Full cluster-transient coverage needs a topic the framework can reduce to a safe skeleton: a **leading literal namespace** plus **single-segment** variables (each spanning one `/`- or `:`-delimited segment). Two shapes fall short, and they fail differently:

- **Warned at declaration (no coverage at all).** A topic read from `ctx` (`(ctx, room) => ctx.user.org + ':' + room`), a variable-first topic (`(ctx, id, kind) => id + ':' + kind`), or a constant cannot be reduced to a usable skeleton, so the stream has no cluster-transient pattern and a **dev warning fires at declaration** naming the derived skeleton. Fix the topic shape, and keep per-tenant isolation on the framework's [tenant scoping](#multi-tenancy-livetenant) rather than concatenating a server-trusted `ctx` value into the topic string (moving it to a client-supplied argument would let a caller spoof the tenant).
- **Silent runtime residual (no warning).** A factory with a perfectly good skeleton (`chat:{roomId}`) whose *resolved* argument itself contains a `/` or `:` (a composite id like `acme:general`, yielding `chat:acme:general`) slips past the single-segment matcher at run time. No declaration warning can fire (the skeleton is indistinguishable from a safe one), so that specific never-subscribed, cross-instance publish relays raw until a local subscriber resolves the exact topic. Keep resolved ids to a single segment.

Without a [shared namespace policy](#shared-policies-for-high-cardinality-topics), these shapes have exact-topic coverage after a local subscription resolves them. Until then, a publish on that instance has no matching redactor, even in a single-instance deployment. Prefer a `chat:${roomId}` shape (leading namespace, one segment) for declaration-time coverage. A compiled pattern reserves its matching topic space for that redaction policy. A separately declared **string** topic, such as `live.channel('chat:typing')` beside a `chat:${roomId}` factory, establishes its own policy and takes precedence, including when tenant-scoped. Keep the factory's room IDs out of that singleton topic. Other factories and ad-hoc publishes must use **non-overlapping** topic shapes or accept the same redactor; a projection error cannot prove that a message belongs to another stream. When upgrading, declare singleton siblings as string topics instead of constant-returning factories, and move unrelated dynamic or ad-hoc topics out of the protected namespace. Pattern-redactor failures now reject or drop those messages rather than passing their original payload through.

### Right to erasure (`live.forget`)

`live.forget(userId, opts)` erases the user's framework state and purges the configured durable stores. Call it from trusted server code after your authorization check. With a tenant resolver, a `configureForget` store, or an enabled webhook dead-letter store, supply `tenantId`. Use `tenantId: null` for untenanted state. On a detected cluster, [start a durable erasure consumer on each worker](docs/erasure-jobs.md#cluster-erasure) before serving requests. Plain calls then wait for every worker and return `job` and `workers` alongside the usual counts. Missing coordination or unconfirmed work rejects with `FORGET_INCOMPLETE`. Use `scope: 'worker'` only for application-managed delivery.

```js
import { live, PRESSURE_REASONS } from 'svelte-realtime/server';

const ACTIVE_PRESSURE_REASONS = PRESSURE_REASONS.filter((reason) => reason !== 'NONE');

// In an admin handler, after your own authz check:
const res = await live.forget(targetUserId, {
  tenantId: ctx.tenantId,                  // server-trusted; never read straight off the wire
  onForget: ({ userIdHash, tenantId, rowsAffected }) =>
    auditLog.write({ action: 'erasure', userIdHash, tenantId, rowsAffected })
});
// res = { ok: true, at, rowsAffected, surfaces: { push, presence, rateLimit,
//         idempotency, smooth, webhookDeadLetter, aggregateCohorts, durable,
//         crdtDocs?, ownerSuccessions? } }
```

It cascades over the framework's in-memory user state - the push registry AND every push session the user holds across sockets, presence rosters (clearing grace timers and deleting the identity from each locally known cluster room; a held room-owner role releases too), rate-limit buckets, idempotency cached results via a per-user reverse index, the smooth/game state the user leaves behind (subscriber registry entry with its RTT tracker, cross-instance surrogates, interest state including the reported center - a literal user location - and the lag-comp movement ring when the entity key is the identity), the webhook dead-letter queue (see the extractor note below), and live aggregates with `forget: 'reset'` (all users' reducer state, windows, buckets, contributor sets and held output are reset) - then awaits the durable store's `purgeUser` and resolves ONLY after the durable delete confirms. In worker scope a durable failure rejects with `LiveError('FORGET_STORE_FAILED')` so an incomplete erasure can be retried. `configureForget({ timeoutMs })` optionally bounds each store call; a call that does not answer in time fails its surface instead of holding the erasure, and owner changes from a purge that commits later are still announced. In-memory failures, including an enabled dead-letter store without `purgeUser` or a document authority without `drop`, reject with `FORGET_INCOMPLETE` after attempting the other surfaces and durable store. The `forget.incomplete` operator event lists failed surfaces without user IDs or exception payloads. The completion-only `onForget` hook does not run for an incomplete cascade; resolve the failed cleanup and retry. Presence and owner cleanup retain scrubbed retry targets within the existing presence-ref limit and block rejoining those rooms until cleanup confirms. For rooms where this instance holds the membership, connected peers receive tenant-scoped presence and cursor removals, and owner succession waits for replay publication to confirm. Owner changes the durable store reports are published through the erasure platform or, without one, the platform captured at server startup. Members held only on another instance have their presence and cursor rows deleted by the durable store, but peers already connected are not sent a leave for them and keep the entry until they resubscribe. Locally known memberships retain their storage and publication platform, so this cleanup also works without configuring an erasure platform; missing or failed publication remains an incomplete, retryable surface. Retries delete identity fields idempotently, including after a lost Redis reply; remote-only rooms still require the durable store, and your application must revoke the user's access before erasure to prevent new activity.

The optional `onForget` hook receives `userIdHash`, the first 32 hexadecimal characters of SHA-256 over the user ID by default. This unchanged unkeyed identifier matches the idempotency identity fingerprint. It is pseudonymous: records are linkable and predictable IDs can be recovered by hashing candidates. To prevent matching without a secret, set `configureForget({ hashKey: auditKey })` once or pass `hashKey` to `live.forget`; the identifier becomes the first 32 hex characters of HMAC-SHA-256 over the same ID. Use a cryptographically random secret of at least 32 bytes, supplied as a UTF-8 string or `Uint8Array` (including `Buffer`); strings are used literally, without hex/base64 decoding. Invalid keys fail before any erasure, even without a hook. A per-call key overrides the configured key; omission inherits it, and explicit `null` chooses the unkeyed hash. `configureForget({ hashKey: null })` clears only the key; `configureForget(null)` clears all forget settings.

Keep the key separate from audit logs, in server-side secret storage, and share it only across processes that need matching identifiers. A key is copied at configuration, and each erasure captures its identifier before cleanup starts. Rotation changes future identifiers; record a non-secret key version in your own audit envelope if you need to distinguish periods. Keyed identifiers remain stable and linkable for the same ID and key (also across tenants), and no longer match unkeyed idempotency fingerprints. Protect access to the records and set a finite audit retention period in either mode. If you re-expose the result to untrusted clients, map it to a fixed shape first: a `0`-vs-`N` `rowsAffected` would otherwise reveal whether a user exists.

Single-instance apps can erase framework-owned state without a durable store. Every aggregate must declare `forget: 'reset'` for personal reducer data or `forget: 'retain'` when its reducer state, snapshots and outputs contain no personal data; a missing policy rejects with `FORGET_INCOMPLETE`. A rejected aggregate erasure preserves its pending hydration and output. Coordinated erasure includes every registered worker's aggregates. A durable purge alone cannot clear in-memory aggregates. Applications also erase their own stored and previously delivered data. For a cluster, wire the durable layer once - `createForgetStore` composes the backend stores you already use:

```js
import { configureForget } from 'svelte-realtime/server';
import { createForgetStore } from 'svelte-adapter-uws-extensions/forget-store';

configureForget({
  store: createForgetStore({ registry, idempotency, presence, cursor }),
  platform   // supplies the Redis handle the presence purge needs
});
```

Stores whose payloads are app-defined (sessions, dead-letter, replay buffers, task inputs) take a `forgetUserId(payload)` extractor so they can find the user; without it they are a documented no-op. The in-memory webhook dead-letter store follows the same contract: `configureWebhooks({ deadLetter: createDeadLetterStore({ forgetUserId: ({ data }) => data.authorId }) })` stamps each retained event with its authoring user at capture time so forget can drop them; the purge matches only records whose topic is in the forgotten tenant's scope. To keep a failed or interrupted erasure from being lost, record every call as a resumable job; the [erasure job contract](docs/erasure-jobs.md) covers `configureForget({ jobs })`, `listForgetJobs()`, `resumeForgetJobs()` and `abandonForgetJob()`, and how in-memory erasure is retried per process.

The store's `purgeUser` may return a total (number), a per-store breakdown (object of counts), or the owner-succession envelope `{ rowsAffected, ownerSuccessions }`. The envelope's `ownerSuccessions` array (`{ topic, owner, reason }` per room, the room's wire data topic) carries the `:owner` changes the store's cluster-wide owner eviction produced - the rooms the erased user owned that the forgetting instance could NOT resolve locally (the user's room refs live only on other instances). `live.forget` publishes each on the room's `:owner` topic through the replay buffer, so live subscribers on every replica see the successor and a resuming client gap-fills it instead of the erased owner; the count lands in `surfaces.ownerSuccessions`. Without the envelope (a plain count store) behavior is unchanged - succession still resolves locally for rooms this instance holds. The room-level `onOwnerChange` server hook does not fire for these fan-in successions (it is bound to a room's local join state, which the forgetting instance need not hold); the wire event and replay buffer are the erasure-critical halves.

CRDT documents (`live.doc`/`map`/`array`) merge edits from many users into shared state, so a forgotten user's merged content is not surgically erasable BY CONSTRUCTION - the only true erasure is dropping the whole document, and only your app knows which documents the user contributed to. Name them in the cascade:
<!-- doc-code: ambient names="live" -->
```js
await live.forget(targetUserId, {
  cascade: { crdt: ['notes:42', 'board:7'] }   // whole-document drops
});
```

Erasure destroys the loaded server replicas without persisting them (requires `svelte-adapter-uws >= 0.6.0-next.71`). Connected editors observe the drop. `surfaces.crdtDocs` counts the replicas actually dropped and is zero if none were loaded. The document reloads from your persistence on its next open, so delete the persisted copies as part of your application's erasure. `persist.load` and `persist.store` receive the key `@t/<tenantId>/<logicalName>` for tenant documents and the logical name alone in the untenanted scope. Pass the original logical names in `cascade.crdt`. Realtime prepends the selected tenant to the whole name, including a literal `@t/` prefix. With `tenantId: null`, a name starting with `@t/` is refused with `INVALID_REQUEST`. The durable erasure store receives the tenant and logical names separately. There is deliberately no `anonymize` mode: for durable rows the row delete is the only clean erasure, and aggregate privacy controls do not establish that arbitrary reducers contain no personal data.

### Reconnection

While a subscribe answer is pending, each stream buffers up to 1,024 envelopes or an estimated 4 MiB of payload, whichever comes first. The limits apply separately to every pending stream. Under pressure, `set` retains the newest value, `latest` retains its configured window when it fits, and `cursor` combines compatible samples from the same publisher where ordering and eviction permit.

If the history cannot safely fit, the stream requests a full snapshot. It retries once immediately and twice with increasing jittered delays. Continued overflow releases the subscription and reports `OVERLOADED`. The last accepted state remains visible. Reconnecting can start a fresh attempt. A stream refreshing over an open socket keeps its connected status.

When the WebSocket reconnects, active streams resubscribe. The store keeps its last value visible until the server supplies missed changes or a fresh snapshot.

**Shared managed topics.** A stream marks its wire topic as server-managed for every local holder, including application listeners attached with `on(topic)`. Those listeners depend on the framework owner to restore server-authorized membership after reconnect. A denial or release of one framework holder does not grant the remaining listeners ordinary client wire-subscribe authority. The managed mark clears only when every local ref is released, or after an explicit force unsubscribe; a later plain listener may then subscribe normally. There is no `clearTopicManaged` escape hatch.

**Mid-flight RPCs reject with `DISCONNECTED`.** If the WS drops while an RPC or `mutate` is awaiting a response, the corresponding promise rejects with `RpcError('DISCONNECTED')`. Callers that wrap the call in `mutate(asyncOp, change)` get auto-rollback for free: the optimistic-queue entry settles as failed, removing the placeholder from the displayed state. Concurrent in-flight mutates each roll back independently - if A and B are both pending when the WS drops, both promises reject and both placeholders are removed in one display recompute. A connection that closes for good rejects them with `CONNECTION_CLOSED` instead (see [Connection closed for good](#connection-closed-for-good)).

**Catching up after a disconnect.** Active streams resubscribe when the WebSocket reconnects. A stream with a retained version can request a version delta. For a sequence-based resume, a stream with an active replay buffer reads from that buffer. With application numbering, `delta.fromSeq` can supply missed events from the durable store when the buffer is absent or incomplete. If the stream cannot answer incrementally, its loader supplies a fresh snapshot. See [Delta sync and replay](#delta-sync-and-replay).

**Reconnecting.** The adapter reconnects on its own: on a backoff schedule, and at once when the tab becomes visible again or the browser comes back online. A promise-returning call made while the socket is down waits for an open, including failed connection attempts, within its original timeout. Its pending request owns the unsent frame: a timeout or terminal close removes it, so a rejected call is never sent later. Calls attempted on an open socket reject with `DISCONNECTED` if that socket drops or is replaced; a call already sent may have run on the server, so retries should use an idempotency key (`.with({ idempotencyKey })`). This also applies to batched and binary RPCs; reliable one-way `.send()` keeps the adapter queue contract. With the [offline queue](#offline-queue) enabled, calls made while the socket is down are held and replayed instead. To display a reconnecting banner, watch the `status` store from `svelte-realtime/client`: once it has been `'open'`, `'disconnected'` and `'connecting'` (each attempt passes through it) mean a reconnect is under way, while `'failed'` means the connection [closed for good](#connection-closed-for-good) and will not come back.

---

## Connection state stores

Reactive stores from `svelte-realtime/client` render connection state without app-side WebSocket plumbing. `status` and `failure` are the adapter's stores, read from the connection the client is bound to, so after a [close for good](#connection-closed-for-good) they keep reporting it instead of opening a new connection.

```svelte
<script>
  import { status, failure, quiescent, health } from 'svelte-realtime/client';
</script>

{#if health.current === 'degraded'}
  <Banner severity="warn">Real-time updates paused, reconnecting...</Banner>
{:else if failure.current?.class === 'TERMINAL'}
  <Banner severity="error">Session expired. <a href="/login">Sign in again</a></Banner>
{:else if failure.current?.class === 'THROTTLE'}
  <Banner severity="warn">Server is busy. Reconnecting more slowly...</Banner>
{:else if status.current === 'disconnected' || status.current === 'connecting'}
  <Banner severity="info">Connecting...</Banner>
{/if}

{#if !quiescent.current}
  <Spinner />
{/if}
```

| Store | Type | Behavior |
|---|---|---|
| `status` | `'connecting' \| 'open' \| 'suspended' \| 'disconnected' \| 'failed'` | Connection state machine. `suspended` = tab in background; `failed` = [closed for good](#connection-closed-for-good) (`close()`, a terminal close code, a rejected auth preflight or exhausted retries) |
| `failure` | `{ kind, class, code, diagnosticReason } \| null` | Cause of the most recent non-open transition. `class` is `TERMINAL` (auth) / `EXHAUSTED` (max retries) / `THROTTLE` (4429) / `RETRY` / `DRAIN` (server restart advisory) / `AUTH` (HTTP preflight; carries `status` instead of `code`). Cleared on next `'open'`. Not set on intentional `close()` |
| `quiescent` | `CurrentReadable<boolean>` | `true` when every active stream has settled (initial load + all reconnects). Continuous signal - a `false -> true` transition after a reconnect cycle marks "everything caught up" |
| `health` | `'healthy' \| 'degraded'` | System-wide health, sourced from `degraded` / `recovered` events on the `__realtime` topic. Stays `'healthy'` until something publishes - typically the extensions package's pub/sub bus circuit breaker |
| `degradation` | `CurrentReadable<{ active, mitigation, recovery }>` | Server breaker state, optional application message code and parameters, affected operations and retry or recovery hints. |

`failure` and `quiescent` are pure additions; apps that don't use them pay nothing. `health` lazily subscribes to `__realtime` only while observed; plain `.current` reads do not subscribe.

A `degraded` event makes `degradation.current.active` true even if there is no mitigation. The WebSocket may still be open. Use `mitigation.streams` and `mitigation.rpcs` to identify affected operations. A `recovered` event clears mitigation and ends the outage. Clear the retry deadline and apply any `recovery.clearCache` and `recovery.refetch` hints. A refetch while already healthy is a refresh request. It does not start another outage. The broader `health` store can still reflect flow control, document sync or prediction problems.

Both events can carry `messageKey` and `messageParams`. The app chooses the language and supplies a generic localized fallback for a missing or unknown key. The component below accepts an application formatter as a prop.

```svelte
<script>
  import { degradation } from 'svelte-realtime/client';
  let { formatNotice } = $props();
</script>

{#if degradation.current.active}
  {@const notice = degradation.current.mitigation}
  <p>{formatNotice(notice?.messageKey, notice?.messageParams)}</p>
{/if}
```

Use ASCII letters, digits, dots, underscores or hyphens for codes and parameter names, up to 128 bytes each. Parameters are a plain object with at most 64 entries and 4096 serialized UTF-8 bytes. Values can be strings of up to 1024 UTF-8 bytes, finite numbers, booleans or null. Invalid fields are omitted independently. When upgrading, replace `bannerCopy` with application codes and parameters on both transitions. The client discards legacy display text.

Keep the notice region mounted with `role="status"`, `aria-live="polite"`, and `aria-atomic="true"`; update its text only on degradation and recovery transitions. Describe unavailable actions with `aria-describedby`. A control that may hold focus stays focusable with `aria-disabled="true"`; its action handler must refuse activation, including form submission. Native `disabled` removes focus from a focused control, so reserve it for controls that cannot hold focus at that moment. Recovery should restore availability without moving focus. Derive a retry deadline once from the degraded event's receipt time plus `retryAfterMs`, and render its elapsed countdown outside the live region so timer updates are not announced.

Because the degraded event is pushed with the de-herd window, the `degradation` store (and the `health` flip) update after this client's own random delay, so a fleet ramps its reactions across the cooldown instead of retrying in lockstep.

Apps that need richer health detail (reason strings, timestamps) can listen to the topic directly:

```js
import { on } from 'svelte-adapter-uws/client';
on('__realtime').subscribe((envelope) => { /* full payload */ });
```

---

## Svelte 5 store helpers

Every store-shaped client value has a readonly `.current` getter. Read it directly in Svelte 5 components, `$derived`, `$effect`, or `.svelte.ts` classes. The `$store` syntax remains valid in components and is the Svelte 4 reactive path.

### `store.current` - reactive cached value

`current` covers streams, their `error` / `status` / `pending` / `phase` stores, room and multiplayer sub-streams, connection and health stores, offline indicators, `empty`, and `map()` / `when()` / `combine()` results. A reaction acquires the source on the next microtask and releases it when its last reader goes away. Plain reads return cached state without starting or stopping a wire subscription. Before a stream has loaded or been hydrated, its value is `undefined`.

Reading a detached `$derived` in an event handler uses the cached snapshot. When a component renders that same value, the subscription starts. A `combine()` with a foreign Svelte store may briefly subscribe to that store to obtain its current value. The Realtime inputs stay idle until observed.

The Svelte 5 bridge checks for support for detached reads at startup. On older runtimes without that support, development builds warn once and use Svelte's `fromStore` behavior, which can retain a detached subscription. Upgrade Svelte or read the store inside a mounted component.

`rune()` remains a compatible alias of the same stream or mapped-store handle. No extra call or import is needed.

```svelte
<script>
  import { todos } from '$live/todos';
  import { status } from 'svelte-realtime/client';
</script>

<p>{status.current}: {todos.current?.length ?? 0} items</p>
{#each todos.current ?? [] as todo}<li>{todo.title}</li>{/each}
```

The same access works in a state class:

```ts
// src/lib/todo-state.svelte.ts
import { todos } from '$live/todos';
export class TodoState {
  remaining = $derived((todos.current ?? []).filter((todo: { done: boolean }) => !todo.done));
}
```

### `createReactiveStream(source)` - foreign stores

Wrap a foreign Svelte store or subscribe function when it has no `.current` of its own. This helper needs Svelte 5 for foreign sources and follows Svelte's `fromStore` semantics, including a temporary subscription for a read outside a reaction. Passing a realtime store returns that same store.

### `store.map(fn)` - per-item projection

`todos.map(todo => todo.title).current` exposes the projected array. The mapped store keeps the store contract and supports chained `map()` calls. Null and undefined inputs yield `[]`; a non-array input also yields `[]` with a development warning. A projection subscribes to its source only while observed.

### Smaller adapter imports

With `svelte-adapter-uws` 0.6.0-next.99, standalone browser code that only sends messages and answers server requests can import `connectCore` from `svelte-adapter-uws/client/core`. A later `connect()` adds topic subscriptions to the same connection. Keep the generated `$live` imports for RPCs. They listen on the `__rpc` topic to match replies to calls.

For adapter cursor positions without canvas rendering, import `cursor` from `svelte-adapter-uws/plugins/cursor/store`. Its store yields a `Map` keyed by participant. A generated room's `cursors(...)` stream yields an array and handles the room subscription itself.

### `empty` - bundled placeholder store

Generated client modules provide an `empty` store that holds `undefined` for conditional streams. If your module declares a client export named `empty`, that export takes precedence. You can always import the placeholder from `svelte-realtime/client`.

```svelte
<script>
  import { todos, empty } from '$live/todos';
  let { user, orgId } = $props();
  const items = $derived(user ? todos(orgId) : empty);
</script>

{#each items.current ?? [] as todo}
  <li>{todo.title}</li>
{/each}
```

Here, the fallback stays empty until a user is available.

---

## Error handling

The data store value never changes shape. It is always your data type or `undefined` while loading. Errors and connection status live on separate reactive stores so a network failure can never crash your UI:

| Property | Type | Description |
|---|---|---|
| `store.current` | `T \| undefined` | Your data. Never replaced by an error object. On failure, the last loaded value is preserved. |
| `store.error` | `CurrentReadable<RpcError \| null>` | Current error, or `null` when healthy. |
| `store.pending` | `CurrentReadable<boolean>` | Attach spinner indicator, delayed by 100ms by default; false on SSR. |
| `store.status` | `CurrentReadable<'loading' \| 'connected' \| 'reconnecting' \| 'error'>` | An active stream reports `reconnecting` as soon as its live socket drops. The last data remains available until recovery. |

For a spinner without fast-response flicker, subscribe to `store.pending`. It becomes true only while an initial attach, reconnect, or resume takes longer than `pendingDelay`, and clears immediately on completion, failure, or detachment. Set `pendingDelay` in the `live.stream()` options to another nonnegative integer of milliseconds, or `0` for an immediate indicator; the build reads it, so write it in the options or in a module-level const. Observing this indicator alone does not attach the stream. Connection `status` and page quiescence still report work immediately. RPC promises, pagination and predicted writes do not expose this attach indicator.

See [client timing](docs/client-timing.md#loading-indicators) for a loading template.

Read the stream's `.current` value to subscribe and its `.error` store to show failures. An English-only app can render `message` as the quick start does. For localized messages, use the stable `code` and any `params`. This and later examples use an [error resolver](docs/error-metadata.md) that you save as `src/lib/error-text.js`.

```svelte
<script>
  import { errorText } from '#lib/error-text.js';
  import { messages } from '$live/chat';

  const err = messages.error;
  const status = messages.status;
</script>

{#if err.current}
  <p>Error: {errorText(err.current)} ({err.current.code})</p>
{/if}

{#if status.current === 'reconnecting'}
  <p>Reconnecting...</p>
{/if}

{#each messages.current ?? [] as msg (msg.id)}
  <p>{msg.text}</p>
{/each}
```

Defensive patterns like `(store.current ?? []).filter(...)` work correctly because `store.current` is always an array or `undefined`.

### Attach lifecycle: `store.phase`, `attach()`, `detach()`

Beside `status` (a health projection), every stream store exposes the per-subscription attach machine as a read-only `phase` store - `initialized -> attaching -> attached -> detached | failed` - plus explicit controls:

```js
import { board } from '$live/game';

// "Don't publish until fully attached": once attach() resolves, the server
// has confirmed this connection's subscription, so the broadcast your RPC
// triggers is guaranteed to reach you - no race with the subscribe.
await board.attach();
await placePiece(x, y);

// Later - done for real (no resume-grace retention):
board.detach();
```

- `attach()` keeps the stream attached with no UI subscriber and automatically reattaches across outages. It resolves on the server's confirmation and rejects if attachment fails. If `detach()` releases the last subscription before confirmation, all waiting `attach()` calls reject with `CANCELLED`. Calling `attach()` again starts a fresh attempt.
- `detach()` releases the retain and, when no other subscriber remains, tears the subscription down immediately - detach means "done", not "component unmounted, maybe coming back" (that case is the automatic resume-grace window). With live UI subscribers the stream stays attached on their behalf.
- `attaching` covers every in-flight subscribe (first attach, reconnect, resume); `failed` holds until a retry re-enters `attaching`; the resume-grace release reads as `detached`.
- While `attaching`, the server names the wire topic before subscribing the socket. The client buffers live frames until the response and applies them over it, preserving changes published during the loader read. Delivery across a loader snapshot is at least once. `latest` can append a row already present in that snapshot. Use a keyed merge when rows require identity. `set` replaces the value on each frame. A verified replay lets the client skip buffered frames that the replay already covers. The client requests a fresh snapshot if the buffered sequence cannot continue from the reply.

RPC promises reject with `RpcError` and a `code` field. Unserializable arguments reject with `INVALID_REQUEST` and the original `cause`, retaining no pending request or timer:

```js
import { sendMessage } from '$live/chat';

try {
  await sendMessage(text);
} catch (err) {
  if (err.code === 'VALIDATION') {
    // handle validation error - err.issues has details
  } else if (err.code === 'UNAUTHENTICATED') {
    // redirect to login
  }
}
```

### Connection closed for good

When the connection status turns `'failed'` (an explicit `connect().close()`, a terminal close code 1008, 4401 or 4403, an auth preflight rejected with a 4xx, or exhausted reconnect attempts), the adapter does not reconnect, and svelte-realtime treats the connection as closed for good:

- RPCs, `loadMore()` pages and uploads still pending reject with `RpcError('CONNECTION_CLOSED', ...)`. A drop (`'disconnected'`) rejects calls already attempted on the socket with `DISCONNECTED` instead; unsent RPCs keep waiting within their timeout; the adapter then reconnects, unless that drop used up the last reconnect attempt, in which case `'failed'` follows at once.
- Every stream store with subscribers shows `CONNECTION_CLOSED` on `.error` and keeps its data; a stream subscribed again later shows the same error.
- Queued offline mutations depend on [persistence](#durable-persistence-survive-a-reload). A mutation with a stored copy stays queued: its call stays pending, `pendingMutations` keeps counting it, and it replays on a later page load, since a closed connection may only mean the session expired while offline. A mutation without one (persistence off, no IndexedDB, storage blocked or full) can never be sent, so it rejects with `CONNECTION_CLOSED`.
- Later RPCs, batches, stream subscriptions and uploads reject with `CONNECTION_CLOSED` at once, and `.fireAndForget()` / `.send()` drop. `configure({ url, auth })` is ignored, with a warning in development.
- Once the client has seen the close, no call, stream, upload or listener of `svelte-realtime/client` opens a socket: they reach the closed connection, and `status` reports `'failed'`.

To connect again after a terminal close, call `close()` and then `connect(options)` from `svelte-adapter-uws/client` with the renewed credentials. Realtime follows the new connection: new RPCs work, mounted streams reload, and connection stores and handlers rebind. The `revoked` store from `svelte-realtime/client` reports `{ code: 4403, reason }` for a revocation token such as `session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`; it starts at `null` on the new connection. Use `ws.end(4403, token)` on the server. Free-text reasons and other close codes leave `revoked` at `null`. Use `close({ leave: true })` for an intentional departure.

The client's state lives in its module: in the browser for as long as the page, during server rendering for as long as the server process. Call `close()` from browser-only code, such as `onMount` or an event handler, and not from `onDestroy`, which also runs on the server.

### Reusable error boundary component

For Svelte 5, you can build a reusable boundary that handles loading and error states:

```svelte
<!-- src/lib/StreamView.svelte -->
<script>
  import { errorText } from '#lib/error-text.js';
  /** @type {{ store: any, children: import('svelte').Snippet, loading?: import('svelte').Snippet, error?: import('svelte').Snippet<[any]> }} */
  let { store, children, loading, error } = $props();

  const value = $derived(store.current);
  const err = $derived(store.error.current);
</script>

{#if value === undefined && !err}
  {#if loading}
    {@render loading()}
  {:else}
    <p>Loading...</p>
  {/if}
{:else if err}
  {#if error}
    {@render error(err)}
  {:else}
    <p>Error: {errorText(err)}</p>
  {/if}
{:else}
  {@render children()}
{/if}
```

Use it to wrap any stream:

```svelte
<script>
  import { errorText } from '#lib/error-text.js';
  import StreamView from '#lib/StreamView.svelte';
  import { messages } from '$live/chat';
</script>

<StreamView store={messages}>
  {#each messages.current as msg (msg.id)}
    <p>{msg.text}</p>
  {/each}

  {#snippet loading()}
    <div class="skeleton-loader">Loading messages...</div>
  {/snippet}

  {#snippet error(err)}
    <div class="error-banner">
      <p>Could not load messages: {errorText(err)}</p>
      <button onclick={() => location.reload()}>Retry</button>
    </div>
  {/snippet}
</StreamView>
```

With default slots, the minimal version is just:

```svelte
<script>
  import StreamView from '#lib/StreamView.svelte';
  import { messages } from '$live/chat';
</script>

<StreamView store={messages}>
  {#each messages.current as msg (msg.id)}
    <p>{msg.text}</p>
  {/each}
</StreamView>
```

This removes the `{#if}/{:else}` boilerplate from every page that uses a stream.

---

## Per-module auth

Every file in `src/live/` can export a `_guard` that runs before all functions in that file. For an intentionally open RPC, use `live.public(fn)`, for example `export const serverTime = live.public(() => Date.now())`. It preserves the handler and generates the usual `$live` client callable, or the stream store when it wraps a stream (`live.public(live.stream(...))`); it does not bypass an existing `_guard`, middleware or transport authorization. One public marker suppresses the missing-guard build warning for the whole module, so keep protected handlers in guarded modules.

```js
// src/live/admin.js
import { live, guard, LiveError } from 'svelte-realtime/server';

export const _guard = guard((ctx) => {
  if (ctx.user?.role !== 'admin')
    throw new LiveError('FORBIDDEN', 'Admin only');
});

export const deleteUser = live(async (ctx, userId) => {
  await db.users.delete(userId);
});

export const banUser = live(async (ctx, userId) => {
  await db.users.ban(userId);
});
```

Both `deleteUser` and `banUser` require admin access. No need to check in each function.

`guard()` accepts multiple functions for composable middleware chains. They run in order, and earlier ones can enrich `ctx` for later ones:
<!-- doc-code: ambient names="LiveError, guard" -->
```js
export const _guard = guard(
  (ctx) => { if (!ctx.user) throw new LiveError('UNAUTHENTICATED'); },
  (ctx) => { ctx.permissions = lookupPermissions(ctx.user.id); },
  (ctx) => { if (!ctx.permissions.includes('write')) throw new LiveError('FORBIDDEN'); }
);
```

---

## Dynamic topics

Use a function instead of a string as the first argument to `live.stream()` for per-user or per-entity streams. The function is always called as `(ctx, ...args)`: its first parameter is ctx however it is named or destructured, and client arguments start at the second. A function written for client arguments alone, such as `(id) => 'feed:' + id`, `({ roomId }) => 'room:' + roomId`, or `(id) => 'b:' + Number(id)`, resolves an invalid topic and refuses every subscribe in development and production.

The topic function and loader receive the same arguments. Generated `$live` types check both signatures for client calls and `.load(platform, { args })`. For example, a topic can use just the room ID while the loader accepts a second `limit: number = 20` argument. Annotate defaulted parameters explicitly because TypeScript can infer `any` from the callback context even when a default value is present. When you supply an `args` schema, callers pass its input and both callbacks receive its output.

For computed segments, return a tagged template directly from the factory, for example <code>(ctx, slug, id) =&gt; live.topic&#96;room:${slug}:${Number(id)}&#96;</code>. The tag accepts strings, finite numbers and booleans. It preserves literal text like `NaN-killer` while rejecting failed numeric conversions before they become shared topic names. See [topic factory validation](docs/0.6-upgrade.md#topic-factories) for the limits of ordinary strings.

> **The first argument's shape decides the client export.** A string topic or a zero- or one-parameter topic function (`() => ...`, `(ctx) => ...`, `(c) => ...`, `({ user }) => ...`) exports a plain Svelte store that you read as `messages.current` (calling it as `inbox()` gives a TypeScript type error or a JavaScript runtime `TypeError`). A function taking client arguments after ctx (`(ctx, roomId) => ...` or `(...args) => ...`) exports a factory that you must call first: `const messages = $derived(roomMessages(data.roomId)); ... messages.current` - forgetting the call gives `Svelte error: store_invalid_shape` during SSR.

```js
// src/live/rooms.js
import { live } from 'svelte-realtime/server';

export const roomMessages = live.stream(
  (ctx, roomId) => 'chat:' + roomId,
  async (ctx, roomId) => db.messages.forRoom(roomId),
  { merge: 'crud', key: 'id' }
);

export const sendToRoom = live(async (ctx, roomId, text) => {
  const msg = await db.messages.insert({ roomId, userId: ctx.user.id, text });
  ctx.publish('chat:' + roomId, 'created', msg);
  return msg;
});
```

```svelte
<!-- src/routes/rooms/[id]/+page.svelte -->
<script>
  import { roomMessages, sendToRoom } from '$live/rooms';
  let { data } = $props();

  const messages = $derived(roomMessages(data.roomId));
</script>

{#each messages.current as msg (msg.id)}
  <p>{msg.text}</p>
{/each}
```

SvelteKit can reuse this page when the room ID changes. `$derived` switches
to the new room's store on navigation. The same arguments return the same
cached store until all subscribers unsubscribe.

---

## Topic registry

Centralize topic strings so the SQL trigger and the stream definition reference one source of truth. `defineTopics(map)` validates the map at boot and exposes `__patterns` for tooling.

```js
// src/lib/topics.js
import { defineTopics } from 'svelte-realtime/server';

export const TOPICS = defineTopics({
  audit: (orgId) => `audit:${orgId}`,
  security: (orgId) => `security:${orgId}`,
  systemNotices: 'system:notices'
});

// Tooling reads __patterns to derive shapes
TOPICS.__patterns;
// => { audit: 'audit:{arg0}', security: 'security:{arg0}', systemNotices: 'system:notices' }
```

Import the registry in a live module. Here every connected client can read system notices.

```js
// src/live/notices.js
import { live } from 'svelte-realtime/server';
import { TOPICS } from '#lib/topics.js';

export const notices = live.public(live.stream(TOPICS.systemNotices, () => []));
```

Map values can be strings (static topics) or `(...args) => string` functions (dynamic topics). The helper validates non-empty strings and rejects reserved names (`__patterns`, `__definedTopics`). Pattern derivation calls each function with sentinel placeholders (`{arg0}`, `{arg1}`, ...) and falls back to `'<dynamic>'` if the function throws on placeholders or returns a non-string.

### Build-time registry check

When the Vite plugin sees a `defineTopics({...})` call anywhere under `src/`, it builds a registry of patterns and validates string-literal topics passed to `live.stream(...)` and `live.channel(...)` against it. A literal that does not match any registered pattern triggers a one-shot warning per `(file, topic)` pair:

```
[svelte-realtime] src/live/feed.js: live.stream topic 'mistyped-topic' is not in
your TOPICS registry. Either add it to defineTopics({...}) or call TOPICS.<name>(...)
instead of passing a string literal.
```

The check covers static-string patterns (`feed: 'feed:notices'`) and arrow-return template literals (`audit: (orgId) => \`audit:${orgId}\``); template interpolations match `.+` so `'audit:org-123'` and `'audit:any-id'` both pass against the `audit` pattern. Function references and other dynamic value shapes are silently skipped at parse time - the warning only fires for literal topics under a confidently parsed registry. If your project does not call `defineTopics` at all, the check is disabled.

---

## Schema validation

Use `live.validated(schema, fn)` to validate the first argument before the function runs. Pass a synchronous [Standard Schema](https://standardschema.dev/) validator such as Zod, ArkType or Valibot. With Standard Schema type metadata, the RPC accepts the schema input and the handler receives its parsed output. For example, a string transformed to a number is a string at the call site and a number inside the handler. Legacy `safeParse` and `_run` validators also work and keep the handler's own annotations. An unrecognized schema throws when the module declares the handler.

```js
import { z } from 'zod';
import { live } from 'svelte-realtime/server';

const CreateTodo = z.object({
  id: z.string().uuid(), text: z.string().min(1).max(200),
  priority: z.enum(['low', 'medium', 'high']).optional()
});

export const addTodo = live.validated(CreateTodo, async (ctx, input) => {
  const todo = await db.todos.insert({ ...input, userId: ctx.user.id });
  ctx.publish('todos', 'created', todo);
  return todo;
});
```

Because `live.validated()` uses the [Standard Schema](https://standardschema.dev/) interface, you can swap in any compatible validator:

```js
import { type } from 'arktype';
import { live } from 'svelte-realtime/server';

const CreateTodo = type({ id: 'string>0', text: 'string>0', priority: '"low"|"medium"|"high"|undefined' });

export const addTodo = live.validated(CreateTodo, async (ctx, input) => {
  const todo = await db.todos.insert({ ...input, userId: ctx.user.id });
  ctx.publish('todos', 'created', todo);
  return todo;
});
```

On the client, validated exports work like regular `live()` calls. Validation errors are thrown as `RpcError` with `code: 'VALIDATION'` and an `issues` array.

### Validating stream arguments

Stream arguments validate via the `args` option on `live.stream()`. Validation runs BEFORE topic resolution, so a malformed argument can never reach a dynamic topic function.
<!-- doc-code: ambient names="live" -->
```js
import { z } from 'zod';

export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId),
  { args: z.tuple([z.string().uuid()]) }
);
```

Validation failures reject the subscribe RPC with `{ code: 'VALIDATION', issues }`. Both the WebSocket and `.load()` SSR paths apply the schema. Coerced values from the schema (e.g. Zod transforms) flow through to the loader and the topic function.

---

## Channels

Ephemeral pub/sub topics with no database initialization. Clients subscribe and receive live events immediately.

```js
// src/live/typing.js
import { live } from 'svelte-realtime/server';

export const typing = live.channel('typing:lobby', { merge: 'presence' });
```

```svelte
<script>
  import { typing } from '$live/typing';
</script>

{#each typing.current as user (user.key)}
  <span>{user.data.name} is typing...</span>
{/each}
```

Dynamic channels work the same way:
<!-- doc-code: ambient names="live" -->
```js
export const cursors = live.channel(
  (ctx, docId) => 'cursors:' + docId,
  { merge: 'cursor' }
);
```

For high-frequency streams where a missed frame is acceptable (typing indicators, telemetry pings, raw cursor positions you don't need replayed on reconnect), set `volatile: true` on the stream:
<!-- doc-code: ambient names="live" -->
```js
export const cursors = live.stream(
  (ctx, roomId) => `room:${roomId}:cursors`,
  loader,
  { merge: 'cursor', volatile: true }
);
```

Two effects: per-event seq stamping is skipped for the topic (so reconnect with `lastSeenSeq` won't try to backfill), and the option declares intent at the call site. Wire-level "drop on backpressure" is the adapter's default behavior already - uWS auto-skips a subscriber whose outbound buffer is over `maxBackpressure` (default 64 KB). Cannot combine with `coalesceBy` (queue vs drop - different intents) or `replay` (volatile messages aren't buffered for resume).

---

## SSR hydration

Call live functions from `+page.server.js` to load data server-side, then hydrate the client-side stream store to avoid loading spinners.

```js
// src/routes/chat/+page.server.js
export async function load({ platform, locals }) {
  const { messages } = await import('$live/chat');
  const data = await messages.load(platform, { user: locals.user });
  return { messages: data };
}
```

```svelte
<!-- src/routes/chat/+page.svelte -->
<script>
  import { messages } from '$live/chat';
  let { data } = $props();

  // Pre-populate the store with SSR data - no loading spinner
  const msgs = messages.hydrate(data.messages);
</script>

{#each msgs.current as msg (msg.id)}
  <p>{msg.text}</p>
{/each}
```

The hydrated store still subscribes for live updates on first render. It keeps the SSR data visible instead of showing `undefined` during the initial fetch. Guards still run during `.load()` calls. Pass `{ user }` as the second argument if your guard or init function needs user data.

For dynamic streams (streams whose topic function takes client arguments), call the stream first to get the store, then hydrate:

```js
// src/routes/team/[id]/+page.server.js
export async function load({ platform, locals, params }) {
  const { invitations } = await import('$live/invitation');
  const data = await invitations.load(platform, { args: [params.id], user: locals.user });
  return { invitations: data };
}
```

```svelte
<!-- src/routes/team/[id]/+page.svelte -->
<script>
  import { invitations } from '$live/invitation';
  import { page } from '$app/state';
  let { data } = $props();

  const invites = invitations(page.params.id).hydrate(data.invitations);
</script>

{#each invites.current as invite (invite.id)}
  <p>{invite.email}</p>
{/each}
```

---

## Batching

Group multiple RPC calls into a single WebSocket frame to reduce round trips.

```svelte
<script>
  import { batch } from 'svelte-realtime/client';
  import { createBoard, addColumn, addCard } from '$live/boards';

  async function setupBoard() {
    const [board, column, card] = await batch(() => [
      createBoard('My Board'),
      addColumn('To Do'),
      addCard('First task')
    ]);
  }
</script>
```

By default, calls in a batch run in parallel on the server. Pass `{ sequential: true }` when order matters:
<!-- doc-code: ambient names="batch" -->
```js
const [board, column] = await batch(() => [
  createBoard('My Board'),
  addColumn(boardId, 'To Do')
], { sequential: true });
```

Each sent call resolves or rejects independently. Batches are limited to 50 calls, enforced client-side before sending and server-side. Promise-returning RPCs reject with `RpcError` code `INVALID_REQUEST` when arguments cannot be serialized as JSON (including nested `BigInt`, cycles, or a throwing `toJSON`). The original error is available as `cause`; no request is sent or queued. This applies to regular calls, `.fresh()`, `.with()`, binary RPC metadata, and offline calls. Object arguments are captured as JSON once at call time. If one collected call cannot serialize, `batch()` rejects all collected calls before sending its frame.

A `batch()` containing only one call sends a bare RPC frame (no batch envelope) and the server replies through the normal RPC path - so the defensive "always wrap writes in batch() for symmetry" pattern pays no envelope overhead. Batches of 2+ keep the envelope.

RPC batches accept at most 50 calls. An oversized incoming batch returns one batch-level `INVALID_REQUEST` reply on `__rpc` / `__batch`, without inspecting or echoing its entries. It takes one RPC admission place and invokes `beforeExecute(ws, '__batch__', [])` once when configured, so the same connection rate gate applies. The malformed connection then ends with policy close `1008`, including when admission or the hook refuses it; outstanding calls on that connection fail promptly. Valid batches retain a result for each call. Stream subscriptions created in one turn split automatically at that shared count and a conservative 64 KiB coalescing budget, preserving order. Complex arguments travel separately so sizing never invokes application serialization hooks. This is a batching budget: individual requests retain the transport's payload limit, including a primitive request larger than the coalescing budget.

### Server-side batching

Use `ctx.batch(messages)` to publish individual events, or `ctx.publishBatched(messages, options?)` for a wire batch. Both accept an array or iterable (non-iterable or array-like values throw `TypeError` before anything is published), map logical topics into the handler's tenant scope, and honor every stream declaration (`replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`, and the dev silent-topic watchdog). Members targeting `replay`, `coalesceBy`, or `jitterMs` divert through those paths in order while remaining contiguous members share one native batch or wire batch (the adapter sends one frame when all interested local subscribers support batching and receive the same event list). On a custom platform without native `publishBatched`, `ctx.publishBatched` falls back to `ctx.batch` / per-entry publish, dropping batch-level `compress` and per-entry wire-batch `coalesceKey`.
<!-- doc-code: ambient names="live" -->
```js
export const resetBoard = live(async (ctx, boardId) => {
  await db.boards.reset(boardId);
  ctx.batch([
    { topic: `board:${boardId}`, event: 'set', data: [] },
    { topic: `board:${boardId}:presence`, event: 'set', data: [] }
  ]);
});
```

Calling `ctx.batch()` without an argument or passing a malformed list throws `VALIDATION` in both handlers and the testing harness. Validate application callbacks before publishing a list. A later transform can throw after earlier events have already been sent.

### Atomic publishing (`ctx.batch(fn)`)

Pass a function instead of a list and `ctx.batch` becomes an all-or-nothing collector: every `ctx.publish` the function makes - **including after `await`s** - is buffered, published together when the function returns (or its promise resolves), and dropped entirely when it throws (or rejects). A rejected handler never leaves a partial publish trail:
<!-- doc-code: ambient names="live" -->
```js
export const transferFunds = live(async (ctx, from, to, amount) => {
  return ctx.batch(async () => {
    ctx.publish(`account:${from}`, 'debited', { amount });
    await db.transfer(from, to, amount); // throws -> NOTHING above is published
    ctx.publish(`account:${to}`, 'credited', { amount });
    return 'ok';
  });
});
```

Two contrasts worth knowing:

- **Bare `ctx.publish` can send before your handler finishes.** A single worker groups eligible publishes until the next microtask. Multi-worker calls reach the adapter immediately so the caller can catch a refused publish. Inside `ctx.batch(fn)` the publishes are held across awaits precisely so a post-await throw can retract them; atomicity is the point of the collector form.
- **The client-side `batch(fn)` shares the name and shape but not the failure contract**: it collects RPC calls into one frame and each settles independently. The server collector is deliberately all-or-nothing.

`ctx.publish`, `ctx.batch(list)`, and `ctx.publishBatched(list, options)` are all collected in call order (list and wire-batch iterables are validated and snapshotted at call time). `ctx.publishThrottled` / `ctx.publishDebounced` (timer-deferred, unsequenced, bypassing replay), `ctx.signal` (point-to-point), and `ctx.tenant(id).publish` (the explicit cross-tenant escape) pass through immediately. Buffered calls flush through the real publish/batch path, so tenant scoping, redaction, transform, replay routing, coalescing, and wire batching all still apply. Nesting composes: an inner collector flushes into the outer one. The collector returns the function's return value.

---

## Volatile RPC (fire-and-forget)

For high-frequency one-way calls where the caller has no reply to await - cursor moves, drag updates, typing indicators, telemetry beacons, heartbeats - use `live.volatile(fn)` server-side + `.fireAndForget(...args)` client-side. The wire frame carries no `id`; the server runs the full handler chain (middleware, guards, rate limits, validation) but does not write a response.

```js
// src/lib/realtime/cursors.js
import { live } from 'svelte-realtime';

export const moveCursor = live.volatile(async (ctx, boardId, pos) => {
  // ctx.publish / ctx.shed / guards all work normally
  ctx.publish(`board:${boardId}`, 'cursor', pos);
});
```

```svelte
<script>
  import { moveCursor } from '$live/cursors';

  function onPointerMove(e) {
    moveCursor.fireAndForget(boardId, { x: e.clientX, y: e.clientY });
    // returns void synchronously - no Promise, no await
  }
</script>
```

What `.fireAndForget()` skips that a normal RPC does:
- ID allocation (`_nextId()`)
- Promise allocation
- Dedup-Map entry + `queueMicrotask(delete)`
- Pending-Map entry
- Timer allocation (per-call 30s timeout)
- DevTools-pending entry

At 60-120Hz on a single hot path that is 100K+ short-lived heap allocations per second avoided on the client.

**Safety:**
- **Errors disappear silently from the caller.** A volatile call that fails auth, validation, or throws still runs through metrics (`_recordRpcMetrics`) and server logs - operators see the failure - but the wire carries no reply, so the caller does not. Use `live.volatile()` only when this is the intended contract.
- **Backpressure drop.** Before send, the client reads `WS.bufferedAmount`; if it exceeds `volatileBackpressureBytes` (default 4 MB, configurable via `configure(...)`), the frame is dropped silently and `__devtools.volatileDropped` ticks. Dev-mode emits a one-shot `console.warn` on first drop per session.
- **Offline drop.** Volatile calls made while disconnected are silently dropped. They do not enter the offline queue (which is for awaited mutations).
- **Inside `batch()`.** Throws in dev, no-op in prod. Volatile bypasses batching by design.

**Server-side marker is recommended, not required.** The wire shape (`id` absent) is the actual contract. A `.fireAndForget()` against a plain `live()` handler also works - server processes it, just skips the reply - but dev-mode emits a one-shot warning per such path naming the handler so accidental fire-and-forget surfaces. Mark intentional one-way handlers with `live.volatile()` to silence the warning and document intent. The marker can sit at any depth inside `live.rateLimit` / `live.idempotent` / `live.breaker` / `live.validated` / `live.lock` wrappers (the framework walks `__wrappedFn` to find it).

**When NOT to use `.fireAndForget()`:**
- The caller needs to know whether the call succeeded -> use the normal awaited RPC.
- The call needs to be retried on failure -> use `.with({ idempotencyKey })` + normal RPC.
- The call should survive a disconnect -> use the offline queue via the normal RPC.
- The call is sometimes one-way, sometimes interesting -> keep the handler `live()` (not `live.volatile()`) and choose at each call site.

**`live.notify` vs `.fireAndForget()`.** Both are fire-and-forget, but they go in opposite directions: `live.notify(target, event, data)` is server -> client (server-initiated push, no client reply expected), while `.fireAndForget(...args)` is client -> server (client-initiated RPC, no server reply emitted). Different surfaces, different use cases.

### Deprecating an endpoint

Mark any live function deprecated with `live.deprecate(fn, options)`. It is additive - wrap a stream, channel, or RPC handler and the marker composes with the function's other markers:
<!-- doc-code: ambient names="live" -->
```js
// src/live/feed.js
export const legacyFeed = live.deprecate(
  live.stream('legacy-feed', async (ctx) => loadFeed(ctx)),
  { since: '0.6', use: 'feed', removeBy: '0.7', message: 'paginated feed replaces it' }
);
```

The marker composes with the handler's other markers in any wrap order (rateLimit / validated / idempotency / lock / breaker, and the stream re-wrappers). The server attaches a one-shot `deprecation` signal to the first response each connection receives for the deprecated path; the client surfaces it as a single dev-mode `console.warn` naming the path, the replacement (`use`), and the removal target (`removeBy`). Cost is negligible - one small field, sent once per connection per path, with the warning itself dev-only on the client - and fire-and-forget calls never consume the one-shot. Every `options` field is optional. (Not wired for `live.upload` handlers.)

---

## Optimistic updates

Apply changes to a stream store instantly, then roll back if the server call fails. The [`addTodo` handler](#schema-validation) stores the supplied `id` and publishes it with the row.

```svelte
<script>
  import { todos, addTodo } from '$live/todos';

  async function add(text) {
    const id = crypto.randomUUID();
    const rollback = todos.optimistic('created', { id, text });

    try {
      await addTodo({ id, text });
      // Server keeps the same id and broadcasts 'created', which replaces the
      // optimistic entry (matched by key) with the confirmed data.
    } catch {
      rollback();
    }
  }
</script>
```

`optimistic(event, data)` returns a function that removes that local change when called, keeping server updates, accepted pages, and successful `mutate()` changes that arrived since. A later authoritative list replacement supersedes earlier manual edits. Calling the same rollback again has no effect.

| Merge | Events | Behavior |
|---|---|---|
| `crud` | `created`, `updated`, `deleted`, `refreshed` | Rollback starts with the current server window (evicted server rows do not reappear). Surviving local edits keep their positions, the newest write to a key wins, and the configured cap applies. A server write to the same key supersedes earlier local edits. |
| `presence`, `cursor` | `join`, `update`, `leave`, `remove`, `set`, `refreshed` | Same keyed server-window replay as `crud` (with field-merge for `presence` `update`), preserving per-publisher ordering marks for server events. A server `set`, `refreshed`, or write to the same key supersedes earlier local edits. |
| `latest` | any event name | Rollback removes that append (or local `refreshed` list) and keeps the most recent `max` remaining entries in arrival order. Equal-valued entries remain distinct. |
| `set` | any event name | Rollback keeps a later server replacement. If none has arrived, it restores the preceding value. |

### Auto-rollback with `store.mutate()`

`store.mutate(asyncOp, optimisticChange)` wraps the apply-await-rollback pattern. Starts the RPC, applies the optimistic change synchronously, awaits the RPC, and on rejection rolls back and re-throws. The call goes out before subscribers see the change, so a subscriber that sends in reaction to it never gets its frame onto the wire first. An optimistic change that throws rejects the mutate before the RPC starts. Store subscribers must not throw: the call is already out when they run, so a subscriber that throws is reported through `reportError` and the mutate still settles as its call did, but Svelte's stores share one notification queue and stop notifying after a subscriber throws, so the page's stores stay stale until it reloads.

```js
// Event-based: pass the client-generated id so the confirming event reconciles by key
const todo = await todos.mutate(
  () => addTodo({ id, text }),
  { event: 'created', data: { id, text } }
);

// Free-form mutator: arbitrary local change, no merge-strategy assumptions
await todos.mutate(
  () => removeTodo(id),
  (current) => current.filter((t) => t.id !== id)
);
```

Returns the result of `asyncOp` on success. The free-form mutator receives a shallow copy: top-level array shape changes (push, pop, filter, splice) roll back cleanly; in-place item field mutations (`draft[0].name = 'x'`) do NOT, because the draft and the prior items share item references. Replace whole items instead: `draft[i] = { ...draft[i], name: 'x' }`. A change that edits rows in place also edits the server state it replays over, so a failed call or a change that throws leaves the edit behind.

**Concurrent mutates roll back independently.** Pending mutations are tracked in an in-flight queue and the displayed value is recomputed by replaying that queue against the un-overlaid server state after every server event and every settle. If `mutate` A and `mutate` B are both in flight and both fail, the displayed state returns to the latest server state with no phantom traces of either A or B. Server events with a key matching a queue entry's optimistic key absorb the entry, so the typical "client generates UUID, server confirms with same id" flow does not flicker. On success a change is applied to the server state only when no server event reached what it changed while the call was in flight (its key, the rows a function change touched, or any event on a `set` or `latest` stream). Otherwise the server's own event already carries it, and applying it again would overwrite a later write, so publish the committed change from the handler before it returns.

### RPC-bound shorthand: `rpc.createOptimistic()`

Every generated RPC stub also exposes a `.createOptimistic(store, callArgs, optimisticChange)` method. It threads `callArgs` into the optimistic-change callback so the call site doesn't have to capture them in a closure:

```js
import { sendMessage, messages } from '$live/chat';

await sendMessage.createOptimistic(
  messages,
  ['Hello!'],
  (current, args) => [...current, { id: tempId(), text: args[0] }]
);
```

`callArgs` is always passed as an array (so multi-argument RPCs work the same as single-argument ones; pass `[arg]` for the single-arg case). The third argument accepts the same two shapes as `store.mutate()`: a `(current, args) => newValue` function or a `{ event, data }` object. Equivalent to:

```js
store.mutate(() => rpc(...callArgs), wrappedChange);
```

so behavior on success/rollback/server-confirmation is identical to `store.mutate()`. The shorthand is purely syntactic; reach for `store.mutate()` directly when the asyncOp isn't an RPC (third-party API call, multi-step flow, etc.).

**Curried form** - bind once, call many times. Pass two arguments instead of three (`store, change`) and `createOptimistic` returns a callable bound to that store + change:

```js
const optimisticSend = sendMessage.createOptimistic(
  messages,
  (current, args) => [...current, { id: tempId(), text: args[0] }]
);
await optimisticSend('Hello!');
await optimisticSend('There!');
```

**Stream-side spelling** - the same flow can be expressed from the stream's perspective via `store.createOptimistic(rpc, callArgs, change)`:

```js
await messages.createOptimistic(
  sendMessage,
  ['Hello!'],
  (current, args) => [...current, { id: tempId(), text: args[0] }]
);
```

Identical semantics to the RPC-side spelling; pick whichever reads more naturally for your call site (stream-focused code prefers `store.createOptimistic`; RPC-focused code prefers `rpc.createOptimistic`).

---

## Stream pagination

For large datasets, return `{ data, hasMore, cursor }` from your stream init function to enable cursor-based pagination.

```js
// src/live/feed.js
import { live } from 'svelte-realtime/server';

export const posts = live.stream('posts', async (ctx) => {
  const limit = 20;
  const rows = await db.posts.list({ limit: limit + 1, after: ctx.cursor });
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const cursor = data.length > 0 ? data[data.length - 1].id : null;
  return { data, hasMore, cursor };
}, { merge: 'crud', key: 'id' });
```

```svelte
<script>
  import { posts } from '$live/feed';

  async function loadNext() {
    await posts.loadMore();
  }
</script>

{#each posts.current as post (post.id)}
  <p>{post.title}</p>
{/each}

{#if posts.hasMore}
  <button onclick={loadNext}>Load more</button>
{/if}
```

The server detects the `{ data, hasMore }` shape automatically. In Svelte 5, templates, `$derived` and `$effect` can read `posts.hasMore` and `posts.cursor` directly. Plain reads outside a reaction do not start a subscription. `ctx.cursor` contains the cursor value sent by the client on subsequent `loadMore()` calls (`null` on the first request). The read-only `posts.cursor` getter exposes that retained opaque value without reconstructing it from rows; live events leave it unchanged. A page or full snapshot without a cursor clears it to `null`, as does session reset; replay-only reconnects retain it.

---

## Undo and redo

Stream stores support history tracking for undo/redo.

```svelte
<script>
  import { todos } from '$live/todos';

  todos.enableHistory(100); // max 100 entries

  function handleUndo() {
    todos.undo();
  }
</script>

<button onclick={handleUndo} disabled={!todos.canUndo}>Undo</button>
<button onclick={() => todos.redo()} disabled={!todos.canRedo}>Redo</button>
```

History is recorded after every mutation (both live events and optimistic updates). Call `enableHistory()` once to start tracking.

---

## Request deduplication

Identical RPC calls made within the same microtask are automatically coalesced into a single request.

```js
// These two calls happen in the same microtask - only one request is sent
const [a, b] = await Promise.all([
  getUser(userId),
  getUser(userId) // same call, same args - reuses the first request
]);
```

To bypass deduplication and force a fresh request:

```js
const result = await getUser.fresh(userId); // always sends a new request
```

> **Dev-mode coalesce warning.** Stress tests and parallel-fan-out patterns like `Promise.allSettled(Array.from({ length: 25 }, () => buyProduct('phone')))` expect N wire requests but get one - all 25 promises resolve to the same response, the server-side state shows a single decrement, and the failure is silent. To make this discoverable, the client logs a one-time `console.warn` on the first coalesce per RPC path per session, with a one-line pointer to `.fresh(...)`. Dev-only (stripped under `NODE_ENV=production`); double-tap dedup on the same path warns once, never again.
>
> ```
> [svelte-realtime] coalesced two or more identical calls to 'shop/buy' within one microtask - only one wire request was sent and all callers received the same response. ... If you wanted N parallel requests (stress test, fan-out), call `.fresh(...args)` on the rpc to bypass dedup. Warned once per path per session.
> ```

---

## Idempotency keys

Microtask deduplication only collapses calls within the same tick. For durable safety against retries that span reconnects, tab reloads, or offline replay, wrap the handler with `live.idempotent(config, fn)`. Identical calls (by key) return the cached result without re-running the handler.

```js
// Server: server-derived key (Stripe-style)
import { live } from 'svelte-realtime/server';

export const createOrder = live.idempotent(
  { keyFrom: (ctx, input) => `order:${ctx.user.id}:${input.clientOrderId}`, ttl: 48 * 3600 },
  live.validated(OrderSchema, async (ctx, input) => {
    return db.orders.insert({ userId: ctx.user.id, ...input });
  })
);
```

```js
// Client: envelope-supplied key (uuid per intent)
import { createOrder } from '$live/orders';

const intentId = crypto.randomUUID();
const order = await createOrder.with({ idempotencyKey: intentId })(payload);
```

Resolution: `keyFrom(ctx, ...args)` if defined, otherwise the client envelope's `idempotencyKey`, otherwise the wrapper is a no-op. Only successful results cache; a handler that throws BEFORE commit aborts the slot so the next caller re-runs. A failure DURING commit is different: the handler already ran its effect, so the slot is left intact and the call returns `LiveError('IDEMPOTENCY_COMMIT_UNKNOWN')` rather than aborting - aborting would delete a record the durable store may have applied (a lost ack) and let a retry re-run the handler and double-apply the effect, so the caller should reconcile instead of blindly retrying. Reusing a key with a **different request payload** throws `LiveError('IDEMPOTENCY_KEY_REUSED')` instead of returning the first call's result - a genuine idempotent retry must carry the same body, so the framework fingerprints the request args (canonical, key-order-insensitive) and rejects a mismatch rather than silently answering with the wrong cached value. The default in-process store holds up to 10,000 cached results plus running keys, divided between tenants and, inside a tenant, between identities; see [Capacity model](#capacity-model). A caller holding its whole identity share replaces its own oldest result for a client envelope key; a `keyFrom` key may be shared, so it is never replaced. At every other limit (the store, its tenant, a reserve), and for a caller with nothing of its own to give up, a new key receives `LiveError('IDEMPOTENCY_CAPACITY')` before its handler runs; every cached result stays. A refusal at the caller's own share carries `retryAfter`, the milliseconds until the earliest of its results can expire, counting a running call as committed now, and none while a call on a key of its own still runs, since that one can be replaced once it finishes. Another caller's traffic never evicts a cached result. For multi-instance deployments pass `store: createIdempotencyStore(redis)` from `svelte-adapter-uws-extensions/redis/idempotency`, or the Postgres implementation from `svelte-adapter-uws-extensions/postgres/idempotency`.

A duplicate waits for its original owner instead of entering application conflict handling. The in-process store waits for the active handler; stores that report a pending slot are polled with backoff for up to five seconds, including follow-up read time. An unresolved duplicate receives retryable `IDEMPOTENCY_IN_PROGRESS`; retry with the same key and payload. A timeout does not cancel or abort the original owner's work. The cache slot is automatically isolated by RPC path and by tenant, so the same key under different RPCs or tenants never collides. When the key comes from the **client envelope** (no `keyFrom`), it is additionally isolated by the caller's authenticated identity - so one user can never receive another user's cached result by sending the same key, even though the client controls the envelope value. A `keyFrom` key is app-owned: include `ctx.user` in the returned string for per-user idempotency, or omit it for a deliberately shared slot (e.g. an org-wide daily job). Anonymous envelope keys are isolated in their own segment from authenticated users (still shared among anonymous callers, so use a client-random UUID per intent), and envelope keys containing ASCII control characters are rejected with `INVALID_REQUEST`.

> **Field name divergence with `live.lock`.** `live.idempotent` uses `keyFrom`; `live.lock` uses `key` (which accepts a string OR a function). Mistakenly mirroring the wrong helper's shape used to silently fall through to the no-key bypass, breaking the one-per-key guarantee with no warning. Unknown config fields now throw at registration time with a cross-helper hint:
>
> ```
> [svelte-realtime] live.idempotent: unknown config field 'key'. Allowed: keyFrom, store, ttl. Hint: live.lock uses 'key' but live.idempotent uses 'keyFrom' (the names diverged historically).
> ```

| Option | Default | Description |
|---|---|---|
| `keyFrom` | - | `(ctx, ...args) => string \| null \| undefined`. A `null`/`undefined` result runs the handler without the cache; the envelope key is used only when `keyFrom` is not set |
| `store` | in-process | Any object exposing `acquire(key, ttlSec)` matching the extensions store contract |
| `ttl` | `172800` (48h) | Non-negative integer TTL in seconds. `0` skips the cache write (concurrent waiters re-run after the first finishes) |

`__rpc().with({ ... })` composes options on the same surface:

```js
// Compose idempotency + per-call timeout
await createOrder.with({ idempotencyKey: id, timeout: 60_000 })(payload);
```

| `.with({})` option | Description |
|---|---|
| `idempotencyKey` | Carried in the envelope for `live.idempotent` (ASCII control chars rejected with `INVALID_REQUEST`; isolated between anonymous and authenticated callers) |
| `timeout` | Per-call timeout in ms; overrides the function declaration and global `configure({ timeout })` default. Sleep-detect threshold scales with the override |

Declare client budgets with `live(fn, { timeout })`; per-call overrides win over function and app defaults. See [client timing](docs/client-timing.md) for precedence, stream/upload semantics, and build-time option requirements.

---

## Offline queue

Import `createIndexedDbStore` or `createMemoryStore` from `svelte-realtime/client` and pass the result as `offline.persist` to select storage explicitly. `createIndexedDbStore()` opens IndexedDB lazily in the browser. `createMemoryStore()` keeps entries only for the life of that store, which is useful in tests. With `persist: true`, the queue picks IndexedDB when available and memory otherwise.

Queue RPC calls when the WebSocket is disconnected and replay them on reconnect. The Vite plugin includes the queue when it sees offline configuration or cannot resolve the options it scans under `src/` and in dependencies that use this package. The scan covers standard SvelteKit 2 and 3 browser builds, including the source behind Kit's generated entries. A dynamic import of `svelte-realtime/client` in a Svelte event handler keeps the queue, even when the options come from runtime data. It checks Vite's resolved browser inputs and keeps the queue when it cannot read the entry's source, when a browser build watches for changes, or when development file watching is disabled. Use `realtime({ offline: true })` in `vite.config.js` to guarantee inclusion when a build plugin, unscanned code, or a runtime-generated option enables the queue. Set `offline: false` to omit it explicitly. A bundle without the queue rejects `configure({ offline })` before applying the options in that call. Enable queuing at runtime with `configure({ offline })`:

```js
import { configure } from 'svelte-realtime/client';

configure({
  offline: {
    queue: true,        // enable offline queuing
    maxQueue: 100,      // drop oldest if queue exceeds this (default: 100)
    maxAge: 60000,      // auto-reject queued calls older than this (ms)
    beforeReplay(call) {
      // Return a falsy value (or nothing) to drop the call
      return Date.now() - call.queuedAt < 60000; // drop if older than 1 minute
    },
    onReplayError(call, error) {
      console.warn('Replay failed:', call.path, error);
    }
  }
});
```

When offline queuing is enabled, RPC calls made while disconnected return promises that resolve when the call is replayed after reconnection. If the queue overflows, the oldest entry is dropped: its promise rejects with `QUEUE_FULL` and `onReplayError` is called, which is the only report a call restored after a reload gets (while `onReplayError` reports such a drop, each call it makes can push out another call: a restored one is reported in turn, one whose caller holds its promise only rejects, so the hook cannot keep the queue evicting). `onReplayError` is not called for a call rejected because the connection [closed for good](#connection-closed-for-good); its promise reports that. If `maxAge` is set, queued calls older than that threshold are rejected with `STALE` at replay time. A call `beforeReplay` returns a falsy value for is dropped the same way, and so is a call whose `beforeReplay` throws (with the filter's error as the rejection's `cause`) or returns a promise (the filter must answer synchronously), with a warning in development (once per replay for each): a guard that cannot decide never lets a call through.

`replay` sets how the queue goes out on reconnect: `'sequential'` (the default, one call at a time, in order), `'concurrent'` (ten at a time; `'batch'` is an alias), or a function that gets copies of the queued calls, oldest first, and returns the ones to replay in the order to replay them. Changing a copy changes no queued call until the function returns it. It can return the entries it got or copies of them: a copy that keeps the entry's `resolve`, or a JSON copy of the entry, which is matched to its call by `seq` and `idempotencyKey` (`JSON.parse(JSON.stringify(queue))` works). A copy's `path` and `args` are what is sent, under the queued call's idempotency key, so a function can move calls to a renamed RPC; its args are taken as JSON when the function returns, and a copy whose args cannot be taken that way (a `BigInt`, a cycle) drops its call (unless the answer also holds a sendable copy of that call): the call rejects with `STALE`, the error as its `cause`, and `onReplayError` is called. A call the function leaves out, or answers with `null` for, is dropped like a `beforeReplay` drop: its promise rejects with `STALE` and `onReplayError` is called, so `() => []` drops every call. An `undefined` item reads as a forgotten `return`: it is warned about in development, and the call it stood for is left out like any call the function does not return, unless no item matches a queued call at all. The function must answer synchronously; one that throws, returns a promise, returns something other than an array, or returns items other than `null` none of which is a queued call (copies that lost what identifies them, or a `map` callback that returns nothing) decides nothing, and the queue replays as it is (with a warning in development). A queued call whose stored args cannot be serialized (a custom store's, or one an earlier version stored with a `BigInt` or a cycle in it) is dropped as `STALE`, with the error as its `cause`, before the function sees the rest. To refuse calls, use `beforeReplay`: a replay function that throws replays the queue as it is.

If the connection drops again while the queue is replaying, the replay stops there: the calls it cut off and the ones it had not sent yet stay queued as they were, their promises still pending, and `onReplayError` is not called for them (past `maxQueue`, the oldest are dropped with `QUEUE_FULL` as usual). They replay in order once the connection is back (at once if it never went down, as after a device sleep), going through `maxAge` and `beforeReplay` again. A call cut off this way may already have reached the server. Every queued call carries an idempotency key, so a handler wrapped in `live.idempotent` can answer a repeat of a call it has finished with that call's result instead of applying it twice; [Idempotency keys](#idempotency-keys) says when a repeat finds that result.

A queued call keeps a copy of its arguments in the form the wire carries them (JSON), taken when the call is made. That copy is what replays, what is stored, and what `beforeReplay`, `onReplayError`, `onConflict` and a `replay` function see (a `Date` as its ISO string, a class instance as a plain object), so `save(form)` with a `$state` form replays the values it was called with even if the form changes before the reconnect. Each queued call holds its own copy until it settles, so a large object saved over and over while offline is held once per call, up to `maxQueue`. A call whose arguments cannot be serialized (a `BigInt`, a cycle) is not queued.

### Simulating offline

`simulateOffline()` takes the connection down the way a dropped network does, without touching the browser: the socket closes, `status` reads `'disconnected'`, calls go to the queue above and streams wait to resubscribe. Nothing reconnects until `resumeOnline()`, which reconnects at once; streams resubscribe and the queue replays as after any reconnect. The pause spends none of the adapter's reconnect budget and never ends in `'failed'`, so a demo's "Go offline" button or an app test can drive the offline path directly:

<!-- doc-code: ambient names="configure,save" -->
```js
import { configure, simulateOffline, resumeOnline } from 'svelte-realtime/client';

configure({ offline: { queue: true } });
simulateOffline();
const saved = save(draft); // queued, not sent
resumeOnline();            // reconnects; the call replays and `saved` resolves
```

### Durable persistence (survive a reload)

By default the queue lives in memory and dies with the tab. Turn on `persist` and queued mutations survive reloads and browser restarts - stored in IndexedDB, restored on the next load, and replayed on reconnect:
<!-- doc-code: ambient names="configure" -->
```js
configure({
  offline: {
    queue: true,
    persist: true,            // IndexedDB (in-memory fallback under SSR/node)
    persistKey: accountKey    // opaque per-account key, never an email or raw user id
  }
});
```

- **Every persisted mutation carries an idempotency key** (synthesized when the call did not supply one), so a handler wrapped in `live.idempotent` can answer a replay after reload with its original result instead of applying the mutation twice. [Idempotency keys](#idempotency-keys) says when a replay finds that result: which slot it lands in, and its `ttl` (how many results the in-process store keeps per caller, see [Capacity model](#capacity-model)). Pair the handlers with `live.idempotent` server-side. `IDEMPOTENCY_IN_PROGRESS` and `IDEMPOTENCY_CAPACITY` pause replay, retain the row, key and pending caller, and retry while connected after the refusal's `retryAfter`, at least one second, or without one after a backoff that doubles from one second up to five minutes, without conflict or replay-error callbacks. While the connection stays up the queue is not retried before that wait ends; a reconnect replays it at once. The wait runs from the refusal, and with `concurrent` or `batch` replay the queue also waits for the calls sent with it. A call may hold the queue this way for 30 seconds in all. The total is checked at each refusal and counts the time the call already held it, waiting on the calls sent with it included, so one round spent on a slow call sent alongside can run past it. A wait over 30 seconds, or one that would pass that total, sets the call aside instead: `onReplayError` reports it, the calls behind it replay, and the call stays queued, row and pending caller included, until its wait (the `retryAfter`, or its backoff) has passed, recorded with the row so a page load waits too. Each later refusal of that call doubles its backoff again, up to the five minutes. The backoff itself lives in memory, so after a page load a call the server still refuses holds the queue for about 15 seconds again before it is set aside. A set-aside call that comes due while another call holds the queue waits for that hold too, unless its retention would end first: then it goes up on its own, ahead of the held call, and a held call whose retention would end first is set aside the same way. A `retryAfter` past the call's retention drops it as `STALE` at once. Any other wait past it, a backoff or the one-second minimum, is cut to one last try up to five seconds before the retention ends (halfway there, if less time is left, and never before the `retryAfter`), so a timer up to a few seconds late still finds the call within it; a page throttled harder than that, as a suspended tab is, misses the try and the call expires. Any refusal of that try drops it as `STALE`. A set-aside call that goes up after calls queued behind it, or ahead of a held one, leaves `gapDetected` set. Normal retention, scope and connection-close rules still apply.
- **`persistKey` prevents cross-user replay.** One browser profile, two logins: without a per-user key, user B's session would replay user A's stored mutations. Use a stable opaque key for each account. Changing `persistKey` or the store within a page switches queues: pending callers from the former scope reject with `OFFLINE_SCOPE_CHANGED`, and its stored rows remain available when that scope is opened again. The new scope restores its own rows and checkpoint before assigning sequence numbers to new calls. Enabling or disabling persistence also switches queues; configure it before accepting edits. An RPC already sent before the switch can still complete on the server, and its result settles only its original stored row.
- **Restored mutations have no promise holders** (the page reloaded); their outcomes surface through `onReplayError` / `onConflict` only.
- **Storage failures degrade, never break.** A blocked or broken IndexedDB (private windows, storage pressure) falls back to in-memory, with a warning in development: a mutation whose write failed still replays on reconnect, but it does not survive a reload, and a [connection closed for good](#connection-closed-for-good) rejects it. A stored queue that cannot be read at load disables persistence for that scope, so the page writes nothing that could replace a mutation it could not read. Calling `configure` with persistence again retries the restore as a new scope; pending in-memory callers reject with `OFFLINE_SCOPE_CHANGED`. A reload also retries the scan. A custom store implementing `{ getAll, put, delete, clear }` (see `OfflineStore`) can replace IndexedDB entirely; its `put` resolves once the value is stored and rejects when it could not be, and its `getAll` rejects when it could not read (an answer that is not an array counts as a failed read).

The built-in store scans keys before reading values, so an unreadable mutation does not disable the other rows. Its sequence number stays reserved, the row stays stored for a later retry, and newer calls continue to persist. Custom stores can opt in with both `keys(prefix): Promise<string[]>` and `get(key): Promise<any>`; stores with only `getAll` retain the all-or-nothing restore behavior.

Read `offlinePersistence()` from `svelte-realtime/client` to show persistence health in the app. It returns `{ status, unreadableRows, failedWrites }`: `disabled`, `restoring`, `ready`, `degraded` (an unreadable row/checkpoint or a failed mutation write or expiry deletion), or `memory` (storage is unavailable or ephemeral). The counts contain no row keys or mutation contents. Failed writes cover the current scope; the built-in store also reports unreadable rows found in other namespaces during open-time retention cleanup. An unreadable row is retained and retried on the next restore; it is never automatically deleted as a corrupt value. Its missed replay also counts toward the upload checkpoint's gap detection. A failed keys-only scan disables writes to protect rows whose sequence numbers are unknown.

Persisted mutations expire after **seven days** by default. Set a positive finite `offline.retentionMs` to choose a different retention period; this also limits replay while the page stays open. At each database open IndexedDB reads every namespace in one read-only pass and deletes demonstrably expired readable rows in one write transaction, opened only when something is due; each step is bounded by a five-second storage timeout. This removes retired-account rows even when another account opens the database. Upload checkpoints carry the same expiry, renewed whenever one is written: an expired checkpoint is deleted once no queue row of its namespace remains, and a checkpoint stored without an expiry gets one at its first open. Legacy rows use their `queuedAt` timestamp and the seven-day default. Custom stores own cleanup across inactive namespaces; the client removes expired rows from the active queue during restore. A custom store shared with other writers must implement `deleteExpired(key, { now, retentionMs }): Promise<boolean>`: atomically check the current value and delete only if it is expired, returning `true` after committed deletion or `false` for a missing/fresh row, and rejecting failed reads or writes. Expiry is the earlier of finite `expiresAt` (or `queuedAt + seven days` for legacy rows) and `queuedAt + retentionMs`; a missing timestamp supplies no age limit. Without this method, active cleanup uses `delete` and assumes exclusive ownership of that namespace. Built-in stores use conditional deletion. Unreadable values cannot supply an expiry timestamp, so they remain degraded and need explicit erasure.

For logout or local data erasure, stop accepting new edits and **await `clearOffline()` before switching accounts or disabling persistence**:

```js
import { clearOffline } from 'svelte-realtime/client';
await clearOffline();
```

It clears the active queue and checkpoint, rejects its pending callers with `OFFLINE_CLEARED`, waits for pending writes, and verifies storage deletion. `clearOffline({ persistKey: oldOpaqueKey })` erases another namespace in the currently configured store without emptying the active queue. With persistence disabled there is no configured store, so it resolves without erasing anything: configure the store that holds the old rows before clearing them. A failed or unverifiable deletion rejects with `OFFLINE_CLEAR_FAILED`; handle that failure before claiming local data was erased. Calls created after clearing starts belong to the new queue. Requests already sent can still complete on the server; their late responses cannot recreate the erased local checkpoint. Coordinate other tabs or clients that can still write the same namespace. Account switching alone preserves former stored rows; choose explicit erasure for logout/privacy requirements.

### Upload checkpoint and consumer stores

```js
import { pendingMutations, uploading, offlineCheckpoint } from 'svelte-realtime/client';
```

- `pendingMutations` - readable store with the live count of queued mutations waiting to be sent; the data source for a "3 pending edits" indicator. A replay takes its calls out of the count before it sends them, while `uploading` is true, and the ones a lost connection stops it from settling come back into it.
- `uploading` - readable store, `true` while a reconnect drain is replaying: the UI backpressure signal ("pause local writes while the upload pipe is busy").
- `offlineCheckpoint()` - `{ lastUploadedSeq, gapDetected }`: the highest enqueue seq that replayed successfully, and whether the upload order got a hole (consider refetching affected data). The gap opens when a mutation goes up while one queued before it failed or was dropped in the same upload batch, whichever of the two settled first, or when a mutation fails below one that already went up. An upload batch is the calls one reconnect replays, together with the replays that carry on one a lost connection or a page that closed cut off; a call the full queue drops counts in the batch that replays next. Persisted alongside the queue; `gapDetected` clears when a later upload batch goes up in full, with nothing failing, nothing cut off and nothing left queued.

### Conflict resolution (replayed mutations)

When a REPLAYED mutation is rejected by the server with `LiveError('CONFLICT')` - the canonical app-thrown code for "the server state moved under this write" - the queue resolves it per policy instead of the plain error path:
<!-- doc-code: ambient names="configure" -->
```js
configure({
  offline: {
    queue: true,
    conflictResolution: 'custom',                  // 'server-win' (default) | 'lww' | 'custom'
    onConflict(call, error) {
      // Return an args array to re-issue ONCE with merged args; anything else drops.
      return [mergeArgs(call.args, error.data)];
    }
  }
});
```

- `'server-win'` (default): drop the local mutation - the server state stands. `onConflict` is notified (return value ignored).
- `'lww'`: re-issue the same call once - the local write wins by being applied last.
- `'custom'`: `onConflict(call, error)` decides (args array = one re-issue with merged args, taken as JSON; an array that cannot be serialized, or anything else = drop).

One retry ever - a second CONFLICT drops. Server-side, apps encode their preconditions in the handler (a version check, an updated-at compare) and throw `LiveError('CONFLICT')` when they fail. CRDT documents never enter this path: merging is the type's own semantics.

---

## Connection hooks

Use `configure()` on the client to react to WebSocket connection state changes.

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { configure } from 'svelte-realtime/client';

  configure({
    onConnect() {
      // Reconnected after a drop
      invalidateAll();
    },
    onDisconnect() {
      showBanner('Connection lost, reconnecting...');
    }
  });
</script>
```

Call `configure()` once at app startup. The hooks fire on state transitions only (not on the initial connection).

| Option | Description |
|---|---|
| `url` | Full WebSocket URL for cross-origin or native app usage (e.g. `'wss://api.example.com/ws'`) |
| `auth` | `true` (or a custom path) to enable an HTTP preflight before each WebSocket upgrade so cookies set by the server's `authenticate` hook ride a normal HTTP response. Required behind Cloudflare Tunnel and other proxies that drop `Set-Cookie` on 101 responses. Requires `svelte-adapter-uws` >= 0.4.12. |
| `onConnect()` | Called when the WebSocket connection opens after a reconnect |
| `onDisconnect()` | Called when the WebSocket connection closes |
| `beforeReconnect()` | Called before each reconnection attempt (can be async) |
| `timeout` | App-wide RPC timeout in ms (default `30000`). Function declarations override it; per-call `.with({ timeout })` takes precedence over both. |
| `rpc.maxPending` | Calls that may await a response at once (default `256`, `0` disables); one more rejects at once with `OVERLOADED`, `scope: 'client'`, unsent. See [RPC admission](docs/rpc-admission.md). |
| `protocolVersion` | Baked non-negative integer advertised before queued work on every connection. Pair it with the server range policy below. |
| `resumeGraceMs` | Stream resume-grace window in ms (default `60000`). See [Pause and resume without re-rehydrating](#pause-and-resume-without-re-rehydrating) below. Set to `0` to disable. |
| `resumeMaxCursorAgeMs` | Max outage in ms a reconnect trusts the retained replay cursor before rehydrating fully (default `60000`). See [Pause and resume without re-rehydrating](#pause-and-resume-without-re-rehydrating) below. Set to `0` to always rehydrate on reconnect. |

Connection hooks are observers. Thrown errors and rejected promises are reported through `reportError` (or `console.error` where unavailable); reconnect replay and other status subscribers continue.

### Coordinated protocol rollout and rollback

Put the baked client integer in one application-owned constant. The client
advertises it before resubscribe and queued RPC work:
<!-- doc-code: ambient names="configure, realtime" -->
```js
// shared/protocol.js
export const PROTOCOL_VERSION = 3;

// client startup
configure({ protocolVersion: PROTOCOL_VERSION });

// hooks.ws.js
export const { open, close, message, unsubscribe, init, shutdown } = realtime({
  protocolVersion: {
    current: PROTOCOL_VERSION,
    minimum: 2,
    onMismatch: 'reject'
  }
});
```

The accepted range is inclusive. A missing/invalid advertisement, a client
below `minimum`, or a client above `current` after server rollback receives
the typed `PROTOCOL_MISMATCH` result before RPC, batch, binary, upload, or
custom JSON application code runs. The client `health` store becomes sticky
`'incompatible'`. Use `onMismatch: 'notify'` only as a measured expansion
stage: it sends the same one-connection diagnostic but still allows work.

For a breaking change, first ship policy support everywhere with the old
version still inside the range. Then expand the server to understand old and
new clients under `notify`, deploy the new client, verify the mismatch
population is understood, and only then raise `minimum` with `reject`.
Rollback restores the complete known-good package/application tuple. Its
`current` ceiling rejects a newer cached client instead of letting that
client run against the restored contract. A server predating the range policy
cannot provide this rollback containment, so the policy-support release must
be the rollback baseline before the first breaking cutover.

The executable release/rollback matrix and abort criteria live in the adapter
[coordinated release runbook](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/operations/v1/coordinated-release.md).

### Pause and resume without re-rehydrating

When the last subscriber of a stream unsubs, the stream releases its WebSocket subscription right away (giving the server back its slot, dropping the in-flight counter) but keeps the in-memory data model -- `currentValue`, the last seen `seq` / `version`, the pagination `cursor`, and any history -- for `resumeGraceMs` (default 60 seconds). If a new `subscribe()` lands inside that window, the stream re-attaches its listeners and sends its retained sequence and version when available, so the server can apply the stream's resume policy. It tries the replay buffer, then an application log through `delta.fromSeq` when configured, then the loader.

A subscribe the server has not answered yet is released as soon as the answer arrives (a `loadMore()` page subscribes too, and is treated the same way), and a subscribe and unsubscribe in the same tick, as `get(store)` does, never reach the server. When one tick releases a stream and subscribes another, as switching rooms does, the release goes out first unless another subscribe is still in flight. A release frame also waits while another stream's subscribe is still waiting for the server to name its topic, for at most the RPC timeout, so it does not arrive ahead of a subscribe to the same topic and cut it.

A stream whose socket bounces while still subscribed reconnects and gap-fills the same way, but only while the outage stays under `resumeMaxCursorAgeMs` (default 60 seconds). After a longer outage -- a backgrounded tab, a device sleep, a tunnel drop -- the retained sequence number can point past data the server has since pruned by time, so a gap-fill would silently miss it; the stream instead drops the cursor and takes a full rehydrate, keeping the currently displayed value so there is no blank flash while the fresh data lands. The same bound applies to a grace resume whose retained cursor has aged past it. It is independent of `resumeGraceMs` (which bounds the unsubscribe-retention window, a different axis); set `resumeMaxCursorAgeMs: 0` to always rehydrate on reconnect.

This is the default for two reasons:

1. **Pause/resume UIs work for free.** A `{#if active} <SubscribedComponent /> {/if}` toggle, or an `$effect` whose subscribe-arm flips on user action, keeps the previous value visible when the subscription resumes within the grace window. A stream with buffered history can catch up from that history.
2. **Browser back/forward feels instant.** Navigating away and back within the grace window restores the previous data immediately, while the server catches it up with an incremental answer or a fresh snapshot.

If the grace expires without a new subscriber, the data model resets and the next subscribe is a true cold start. Apps that prefer aggressive memory reclamation can shorten or disable the grace:
<!-- doc-code: ambient names="configure" -->
```js
configure({ resumeGraceMs: 0 });        // every unsub is a full reset (pre-grace behavior)
configure({ resumeGraceMs: 5_000 });    // 5s grace covers brief toggles
configure({ resumeGraceMs: 300_000 });  // 5min grace for navigation-heavy apps
```

The grace only affects local data retention. The server's replay buffer and `delta.fromSeq` window are independent and govern how far back the gap-fill can reach.

### Cross-origin and native app usage

When using svelte-realtime from a client that runs on a different origin (Svelte Native, React Native, or any standalone app), pass the `url` option to point at your SvelteKit backend:

<!-- doc-code: no-run reason="requires-browser: connects to the application's WebSocket endpoint." -->
```js
import { configure, __rpc, __stream } from 'svelte-realtime/client';

configure({ url: 'wss://my-sveltekit-app.com/ws' });

// Call a live function (equivalent to $live/chat.sendMessage, but untyped)
const sendMessage = __rpc('chat/sendMessage');
await sendMessage('hello');

// Subscribe to a stream (returns a Svelte store)
const messages = __stream('chat/messages', { merge: 'crud', key: 'id' });
messages.subscribe((value) => console.log(value));
```

The typed `$live/*` imports and stream hydration are generated by the Vite plugin and only work inside a SvelteKit project. Outside SvelteKit, use `__rpc()` and `__stream()` directly. You get the same reconnection, offline queue, and batching - just without codegen and types.

When `url` is set, the default same-origin WebSocket URL is bypassed entirely. Requires `svelte-adapter-uws` 0.4.8+.

Browser clients authenticate via cookies set during login. Native clients typically use a token instead. Your upgrade hook can support both:

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade({ cookies, url }) {
  // Browser - cookie auth
  const session = cookies.session_id;
  if (session) return validateSession(session);

  // Native app - token auth via query string
  const token = new URL(url, 'http://n').searchParams.get('token');
  if (token) return validateToken(token);

  return false;
}
```

The native client passes the token in the URL:
<!-- doc-code: ambient names="configure" -->
```js
configure({ url: 'wss://my-sveltekit-app.com/ws?token=...' });
```

### Refreshing session cookies on connect (Cloudflare Tunnel and friends)

Cloudflare Tunnel and other strict edge proxies silently drop the `Set-Cookie` header on WebSocket `101 Switching Protocols` responses. The connection appears to open server-side, then the client immediately sees `close 1006` and never receives a single frame. The classic symptom for this in production: WebSockets work locally and on a bare server, then break the moment you put Cloudflare in front.

Fix it in three pieces:

1. Export an `authenticate` hook from `src/hooks.ws.{js,ts}`. It runs as a normal HTTP `POST /__ws/auth` before every upgrade (including reconnects), so cookies you set ride a `204 No Content` response that proxies route correctly.
2. Opt into the client preflight with `configure({ auth: true })`.
3. Use `svelte-adapter-uws` >= 0.4.12.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade({ cookies }) {
  const session = validateSession(cookies.session_id);
  return session ? { id: session.userId, name: session.name } : false;
}

export function authenticate({ cookies }) {
  const session = validateSession(cookies.get('session_id'));
  if (!session) return false;

  if (shouldRotate(session)) {
    cookies.set('session_id', rotate(session), {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/'
    });
  }
  return { id: session.userId, name: session.name };
}
```

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { configure } from 'svelte-realtime/client';
  configure({ auth: true });
</script>
```

The client coalesces concurrent connects into a single in-flight preflight, treats `4xx` as terminal, and falls back to normal reconnect backoff on `5xx` and network errors.

> **Detector:** if the client sees two consecutive WebSocket open->close cycles inside one second with no traffic, it logs a one-shot `console.warn` pointing at this section. That is the Cloudflare-Tunnel-eating-cookies fingerprint.

---

## SvelteKit transport

`realtimeTransport()` from `svelte-realtime/hooks` lets a server `load` function or form action return a caught `RpcError` or `LiveError` inside its data. In the browser, read the error's `code`, `message` and any `params` or `details`. For an `RpcError`, you can also use `instanceof RpcError` with the class from `svelte-realtime/client`. SvelteKit runs a universal `+page.js` or `+layout.js` load again in the browser during hydration, so its return value needs no transport. If a load throws an unexpected error, use SvelteKit's `handleError` hook to choose the fields that `+error.svelte` receives.

```js
// src/hooks.js  (NOT hooks.server.js - the shared hook is required)
import { realtimeTransport } from 'svelte-realtime/hooks';

export const transport = realtimeTransport();
```

Compose with app-defined types via the optional `extras` parameter. Your entries win on key conflicts. This example assumes your app exports a `Vector` class from `src/lib/geometry.js`.

```js
// src/hooks.js
import { realtimeTransport } from 'svelte-realtime/hooks';
import { Vector } from '#lib/geometry.js';

export const transport = realtimeTransport({
  Vector: {
    encode: (v) => v instanceof Vector && [v.x, v.y],
    decode: ([x, y]) => new Vector(x, y)
  }
});
```

Wire from `src/hooks.js`, NOT `hooks.server.js`. SvelteKit's transport primitive needs both encode (server-side) and decode (client-side hydration) visible at build time - the wrong file silently half-works (encode runs but decode never reaches the client). `RpcError`'s optional `issues` field and explicit `params`/`details` on either error survive the round-trip. Validation runs at registration: malformed extras throw immediately so misconfiguration fails fast at app boot.

---

## Combine stores

Compose multiple stream stores into a single derived store. When any source updates, the combining function re-runs.

```svelte
<script>
  import { combine } from 'svelte-realtime/client';
  import { orders, inventory } from '$live/dashboard';

  const dashboard = combine(orders, inventory, (o, i) => ({
    pendingOrders: o?.filter(x => x.status === 'pending').length ?? 0,
    lowStock: i?.filter(x => x.qty < 10) ?? []
  }));
</script>

<p>Pending: {dashboard.current.pendingOrders}</p>
```

`combine()` accepts 2-6 stores with typed overloads, plus a variadic fallback for more. A detached `.current` read uses the cached values of realtime stores. It briefly subscribes to each ordinary Svelte input to read its latest value, including any start and stop callbacks that input defines.

---

## Global middleware

Use `live.middleware()` to register cross-cutting logic that runs before per-module guards on every RPC and stream call, and around the loader re-runs described below.

```js
import { live, LiveError } from 'svelte-realtime/server';

// Logging middleware
live.middleware(async (ctx, next) => {
  const start = Date.now();
  const result = await next();
  console.log(`[${ctx.user?.id}] took ${Date.now() - start}ms`);
  return result;
});

// Auth middleware - rejects unauthenticated requests globally
live.middleware(async (ctx, next) => {
  if (!ctx.user) throw new LiveError('UNAUTHENTICATED', 'Login required');
  return next();
});
```

Middleware runs in registration order and applies to RPC, stream and upload calls. Each must call `next()` and return its result, or return `{ ok: false, code, error }` (or throw a `LiveError`) to refuse the call. A refusal answers at once, so a middleware can time a call out with `Promise.race`; a handler already started still runs to its end. A failure from `next()` that the middleware swallows answers with that failure, a middleware that returns without calling `next()` and without an envelope fails the call with `INTERNAL_ERROR`, and calling `next()` after the call was answered rejects without running the handler. When no middleware is registered, there is zero overhead.

Middleware encloses the module guard, `beforeExecute` and the handler, so it is the place to establish request-scoped context. Run `next` inside an `AsyncLocalStorage` store and every await in that call sees it, even when two sockets' calls interleave:
<!-- doc-code: ambient names="live" -->
```js
import { AsyncLocalStorage } from 'node:async_hooks';

export const requestContext = new AsyncLocalStorage();

live.middleware((ctx, next) =>
  requestContext.run({ userId: ctx.user?.id, impersonatorId: ctx.user?.impersonatorId }, next)
);
```

Avoid `enterWith()` in `beforeExecute`: it leaks the store into whatever runs next on the event loop.

The chain also runs around the loader re-runs the server makes later on behalf of a topic's subscribers, so those reads carry a subscriber's context rather than the publisher's:

- **`ctx.rerun` tells them apart.** It is `null` on every client call and `'invalidateOn'`, `'staleAfterMs'` or `'derived'` on a re-run, so a rate-limit, quota or audit middleware can skip or label them. A re-run does not run the module guard or `beforeExecute` again and is not counted against the per-connection RPC rate limit. A stream reload keeps the subscribe's `ctx.requestId`; a derived recompute's fresh `ctx` carries no subscriber's request id.
- **One current subscriber per re-run.** A shared topic re-runs once for all its subscribers, under the earliest one, in the order their subscribes completed, that is still subscribed; when it leaves, the next one takes over. A subscriber that resumed from a replay or a delta counts like one that ran the loader. A stream reload gets a copy of that subscriber's subscribe `ctx` (with what the guard attached to it). A `live.derived` recompute gets a fresh `ctx` with `ctx.ws` set to `null`, as in a `.load()` call, because its output serves every subscriber.
- **Skip or refuse.** Middleware that returns without calling `next` skips the re-run: nothing is loaded or published, and subscribers keep their current value. Middleware that throws before calling `next` refuses that subscriber, and the re-run tries the next one, so each refusal costs one more middleware call; to skip re-runs outright, return instead of throwing. When every subscriber is refused, the re-run is skipped and the error reaches the stream's `onError` (a derived failure goes to the server error handler). A throw from the loader itself ends the re-run.

Work with no subscriber identity (cron jobs, effects, aggregates, static derived streams, webhooks) runs outside middleware.

---

## Throttle and debounce

Use `ctx.publishThrottled()` and `ctx.publishDebounced()` to limit outgoing updates. The handler still runs for every request.
<!-- doc-code: ambient names="live" -->
```js
export const updatePosition = live(async (ctx, x, y) => {
  // Send the first position immediately and the latest pending position after 50 ms.
  ctx.publishThrottled('cursors', 'update', { key: ctx.user.id, x, y }, 50);
});

export const saveSearch = live(async (ctx, query) => {
  // Wait for 300 ms of silence before publishing.
  ctx.publishDebounced('search:' + ctx.user.id, 'set', { query }, 300);
});
```

Each timer groups calls by topic, event and optional `data.key`. `ctx.publishThrottled` sends the first value immediately and the latest pending value at the end of the interval. `ctx.publishDebounced` restarts the timer on each call and sends the latest value after silence.

---

## Stream lifecycle hooks

Use `onSubscribe` and `onUnsubscribe` in stream options to run logic when clients join or leave a stream.
<!-- doc-code: ambient names="live" -->
```js
export const presence = live.stream('room:lobby', async (ctx) => {
  return db.presence.list('lobby');
}, {
  merge: 'presence',
  onSubscribe(ctx, topic) {
    ctx.publish(topic, 'join', { key: ctx.user.id, name: ctx.user.name });
  },
  onUnsubscribe(ctx, topic, remainingSubscribers) {
    ctx.publish(topic, 'leave', { key: ctx.user.id });
    if (remainingSubscribers === 0) stopUpstreamFeed(topic);
  }
});
```

`onSubscribe` fires after `ws.subscribe(topic)` and the initial data fetch. `onUnsubscribe` fires in real time when a client unsubscribes from a topic (adapter 0.4.0+), and also when the WebSocket closes for any remaining topics. Export both hooks from your `hooks.ws.js`:

```js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
```

`onUnsubscribe` fires for both static and dynamic topics. For dynamic topics, the server tracks which stream produced each subscription and fires the correct hook. The `unsubscribe` hook fires as soon as the client drops a topic; `close` only fires for topics still active at disconnect time. There is no double-firing.

`live.aggregate` and `live.derived` accept the same hooks, including per-window aggregate outputs. Their `onSubscribe` runs after the initial snapshot or replay succeeds. Authorization probes and failed loads do not announce an observer. The subscribe reply and any pending release wait for this hook, so keep its work bounded. A rejected observer hook emits `stream.observer.failed`. The subscription keeps its outcome and the hook is not retried.

Each logical attachment gets its own release, including a successful entry rolled back when the registry changes before the whole batch completes. `remainingSubscribers` counts other sockets on this worker. Track repeated attachments on the same socket separately. For demand-driven work, maintain an expiring lease per worker and resolved topic while any local attachment remains. This includes observers on nonleader replicas.

> **Writing your own `unsubscribe` hook?** If your app exports a custom `unsubscribe` (for example to notify an adapter plugin), it REPLACES the framework's - so every drain that rides it stops running on live-socket topic drops: a room's enumeration registry never decrements, the presence `leave` never publishes, and owner succession never runs until the socket closes. Chain the framework's handler from yours:
>
> ```js
> // src/hooks.ws.js
> import { unsubscribe as realtimeUnsubscribe } from 'svelte-realtime/server';
>
> export function unsubscribe(ws, topic, ctx) {
>   myPlugin.hooks.unsubscribe(ws, topic, ctx);
>   realtimeUnsubscribe(ws, topic, ctx);
> }
> ```
>
> The same rule applies to a custom `close` hook - route it through `pushHooks.close(ws, ctx)` (or call the framework's `close` directly) so stream bookkeeping drains there too.

The third argument `remainingSubscribers` counts OTHER WebSockets still holding a realtime-stream subscription to the topic after the current one drops. Use it to tear down upstream feeds (CDC connections, polling loops, external pub/sub follows) when the count reaches zero. Existing 2-argument `(ctx, topic) => ...` handlers continue to work; the third arg is silently ignored.

### Staleness watchdog and per-stream `onError`

Streams whose underlying source can quietly stop emitting (CDC drops, polling stalls, upstream cache evicts the key) declare `staleAfterMs` to arm a per-topic watchdog. Every `ctx.publish` to the topic resets the timer; if no events arrive for the configured duration, the realtime layer re-runs the loader and broadcasts the result as a `refreshed` event. The client merges `refreshed` as a full-state replacement across every merge strategy.
<!-- doc-code: ambient names="live" -->
```js
export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId),
  {
    merge: 'crud',
    key: 'id',
    staleAfterMs: 30_000,
    onError: (err, ctx, topic) => log.warn({ err, topic }, 'audit stream error')
  }
);
```

Watchdog state is per-topic. Multiple subscribers share one timer; the timer arms on the first subscribe and clears when the last subscriber leaves. The reload runs once under one current subscriber's `ctx` and `args` (skipping subscribers refused with `UNAUTHENTICATED` or `FORBIDDEN` to try the next binding; `onError` fires only on non-auth errors or if every binding is refused) and broadcasts `refreshed` to every subscriber of the topic. Because the broadcast is shared, `staleAfterMs` and `invalidateOn` require topic-identical loader output: scope the topic per viewer (for example `(ctx) => 'inbox:' + ctx.user.id`) for viewer-specific data, and do not combine them with per-subscriber pipe transforms such as `pipe.filter` (refused at declaration; a dev heuristic also warns on direct `ctx.user`/`ctx.ws` reads).

`onError(err, ctx, topic)` is observer-only. It fires on loader throws across three paths - the initial subscribe, the staleness-driven reload, and the `.load()` SSR path. Errors thrown inside `onError` are silently swallowed so a buggy logger never breaks the original error path. Apps that want a topic-scoped degraded signal can publish a system event from inside the handler:

```js
onError: (err, ctx, topic) => {
  ctx.publish(`__system:${topic}`, 'degraded', { reason: err.message });
}
```

### Topic-driven invalidation

For changes such as bulk operations or server-side recomputation, declare an `invalidateOn` pattern to reload live streams after a matching application publication:
<!-- doc-code: ambient names="live" -->
```js
export const todos = live.stream('todos', loadTodos, {
  merge: 'crud',
  invalidateOn: 'todos:*'
});

// Anywhere in your live functions:
ctx.publish('todos:bulk-imported', 'created', { count: 42 });
// -> matches 'todos:*', the todos loader reruns, the result is broadcast
//    as a 'refreshed' event, and every subscriber gets the new state.
```

`invalidateOn` accepts a single string or an array of strings. `*` matches one or more characters, and other regex specials are escaped. Accepted calls to `ctx.publish`, members of `ctx.batch` or `ctx.publishBatched`, exported `publish`, inbound webhooks, and cron return-value publications trigger matching reloads after projection or redaction. Matching several patterns triggers one reload on the publishing worker, even when the source topic has no subscribers. Raw adapter publishes, incoming cluster relay events, and the deferred `ctx.publishThrottled` and `ctx.publishDebounced` helpers bypass invalidation.

The reload reuses the staleness machinery: it runs under a current subscriber's `ctx` + args (skipping subscribers refused with `UNAUTHENTICATED` or `FORBIDDEN`), applies any configured init `transform`, and publishes a `refreshed` event to the stream's own topic. The client merges `refreshed` as a full-state replacement.

Each publication counts once per stream and topic, even when it matches several patterns. Matches during a reload trigger one more read after it finishes, even if it failed. No events are queued. The extra read is skipped during shutdown or after the last subscriber leaves. A reload cannot trigger itself through its own publications or a chain of reloads. The `refreshed` events themselves never trigger invalidation.

Errors thrown by the loader during an `invalidateOn` reload route through the same `onError(err, ctx, topic)` observer as staleness-driven reloads.

---

## De-herding thundering-herd broadcasts

When one broadcast makes many clients all act at once - a "go read-only" notice that triggers thousands of retries, a feature-flag flip that re-renders every screen, a "data changed" push that makes everyone refetch - the synchronized follow-up traffic can stampede the server at t+0. Pass `{ jitterMs }` to spread it:

```js
// One event; each client waits a random 0-5s before its handler runs.
ctx.publish('route:i95', 'reroute', detour, { jitterMs: 5000 });
```

The server still sends a single frame (its outbound fan-out is unchanged). The frame carries the WINDOW, and **each client rolls its own** random delay in `[0, jitterMs)` before dispatching, so 50k clients ramp their reactions across the window instead of spiking together. Because the staggering is client-side, the server holds no per-subscriber timers.

- Per-client and order-preserving: while a frame is deferred, later frames for the same stream are held behind it in arrival order (never overtaken).
- The window is validated to `[0, 60000]` ms and clamped again on the client, so a bad value can never make a client defer for days.
- `jitterMs` takes the direct publish path - it does not combine with replay capture or publish coalescing, because it is for rare control events, not hot streams.
- Cluster-wide: the window rides the bus to every node (with `svelte-adapter-uws-extensions >= 0.6.0-next.34`), so subscribers on every worker stagger, not just the originating one.

---

## Access control

Use the `filter` / `access` option on `live.stream()` to control who can subscribe. The predicate receives `ctx` and is checked once at subscription time. If it returns `false`, the subscription is denied with `{ ok: false, code: 'FORBIDDEN', error: 'Access denied' }` and no data is sent. For per-event projection or filtering on a live stream, use the `transform` option on `live.stream({ transform })`.

```js
import { live } from 'svelte-realtime/server';

// Only admins can subscribe
export const adminFeed = live.stream('admin-feed', async (ctx) => {
  return db.adminEvents.recent();
}, {
  merge: 'crud',
  access: (ctx) => ctx.user?.role === 'admin'
});

// Role-based: different roles get different access
export const items = live.stream('items', async (ctx) => {
  return db.items.all();
}, {
  merge: 'crud',
  access: live.access.role({
    admin: true,
    viewer: false
  })
});
```

For **per-user data isolation**, use dynamic topics so each user subscribes to their own topic:
<!-- doc-code: ambient names="live" -->
```js
// Each user gets their own topic - no cross-user data leakage
export const myOrders = live.stream(
  (ctx) => `orders:${ctx.user.id}`,
  async (ctx) => db.orders.forUser(ctx.user.id),
  { merge: 'crud', key: 'id' }
);
```

| Helper | Description |
|---|---|
| `live.access.owner(field?)` | Subscription allowed if `ctx.user[field]` identifies somebody (default: `'id'`) |
| `live.access.team()` | Subscription allowed if `ctx.user.teamId` identifies a team |
| `live.access.role(map)` | Role-based: `{ admin: true, viewer: (ctx) => ... }` |
| `live.access.org(opts?)` | Subscription allowed if `args[0]` matches `ctx.user.organization_id`. Configurable via `{ from, orgField }` |
| `live.access.user(opts?)` | Subscription allowed if `args[0]` matches `ctx.user.user_id`. Configurable via `{ from, userField }` |
| `live.access.any(...predicates)` | OR: any predicate returning true allows the subscription |
| `live.access.all(...predicates)` | AND: all predicates must return true (with no predicates it denies) |

"Identifies somebody" is a stricter test than "is present", and deliberately so: an empty
string is the usual no-session sentinel (`{ id: session?.userId ?? '' }`) yet it is not
`null`, so a presence check would admit an anonymous connection. A boolean or a plain
object is rejected for the same reason. `0` is a valid id, and an object id (Mongo
`ObjectId`, a `Buffer` uuid, a Prisma `Decimal`) is accepted by `owner()` and `team()`,
which only test the field.

`org()` and `user()` apply that same test to the expected value and then compare the
**raw** value with `===`, so a numeric org id requires a numeric argument. Note the
consequence for object ids: `===` is reference equality, so an `ObjectId` or `Buffer` in
`ctx.user.organization_id` can never equal a value that arrived over the wire. For those
shapes pass a `from` that normalizes both sides, e.g.
`live.access.org({ from: (ctx, id) => String(id) })` against a string column, or compare
in your own predicate.

`role(map)` looks up **own** keys only, so a role of `'constructor'` or `'toString'` does
not match a map that never declared it, and a mapped value that is neither `true` nor a
function denies rather than throwing.

`live.access.org` and `live.access.user` follow the SQL `[table]_id` convention. Override the field for non-default user shapes:
<!-- doc-code: ambient names="live" -->
```js
// Stream that takes an orgId arg and verifies the caller belongs to that org
export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId),
  { access: live.access.org() }
);

// Custom user-shape (e.g. SvelteKit locals.user with camelCase)
access: live.access.org({ orgField: 'organizationId' })
```

### Authentication shorthand on guards

`guard()` accepts an options object alongside the existing variadic-function shape. `{ authenticated: true }` rejects any connection without an **authenticated identity** as `UNAUTHENTICATED` - that means `ctx.user` carries a non-empty `id` (or the `user_id` / `userId` aliases).

> **A non-null `ctx.user` is not enough.** `svelte-adapter-uws` always upgrades a socket with a userData object, so an anonymous connection arrives as `ctx.user = { remoteAddress: '...' }`. The gate keys off the id, not off `ctx.user` being present. If your `upgrade()` hook returns a session shape with no id field (for example Auth.js `session.user` = `{ name, email, image }`, or an OIDC payload keyed on `sub`), map it to an `id` or those calls will be rejected:
>
> <!-- doc-code: fragment reason="Upgrade hook body; session is supplied by application authentication." -->
> ```js
> // svelte.config.js - upgrade hook
> return session ? { id: session.user.sub, ...session.user } : null;
> ```

```js
// src/live/_guard.js
import { guard } from 'svelte-realtime/server';

// Bare authenticated check
export const _guard = guard({ authenticated: true });
```

Alternatively, compose the authenticated check with a custom predicate:

```js
import { guard } from 'svelte-realtime/server';

export const _guard = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');
```

Bare `Error` throws from any guard auto-classify: thrown errors against an anonymous user produce `LiveError('UNAUTHENTICATED')`; thrown errors with a user produce `LiveError('FORBIDDEN')`. Original errors travel on `.cause` for server-side logging. Throw `LiveError(code, message)` explicitly to control the wire-visible code and message verbatim. `live.room({ guard })` guards classify the same way, and a room guard runs **before** the subscribe goes through - a denied joiner never appears in the room enumeration or the presence roster, not even transiently.

### Masking path existence (`maskNotFound`)

Unknown text, batch, binary, and upload paths return the same generic denial as a guard by default: `UNAUTHENTICATED` without an authenticated identity, or `FORBIDDEN` otherwise. Binary/upload handler types and limits are checked after authorization. Apps that require explicit missing-path replies can opt out:
<!-- doc-code: ambient names="realtime" -->
```js
realtime({ maskNotFound: false });
```

The opt-out returns `NOT_FOUND` and lets callers distinguish missing paths from guarded endpoints. With masking enabled, calling a stream as a plain RPC also returns the generic denial. Custom `LiveError` guard messages and middleware responses remain application-controlled; keep them generic if path existence is private. Masking covers response contents, not guard timing. Server metrics still record `NOT_FOUND`, and dev-mode unknown-path warnings remain available for all four transports. Each socket may have four uploads awaiting authorization, independently of private handler limits; excess starts receive `TOO_MANY_UPLOADS`. Cancelling frees buffered bytes immediately, while an unfinished guard holds its admission slot until it settles.

### `live.scoped(predicate, fn)`

Wrap an RPC handler with a per-call access predicate that throws `UNAUTHENTICATED` (no authenticated identity) or `FORBIDDEN` (predicate rejects). Composes with `live.validated`, `live.rateLimit`, etc.
<!-- doc-code: ambient names="live" -->
```js
export const editOrgSettings = live.scoped(
  live.access.org(),
  live.validated(SettingsSchema, async (ctx, orgId, patch) => {
    return db.orgs.update(orgId, patch);
  })
);
```

Around a stream or a channel, `live.scoped` is a subscribe-time access check, the same as a stream's `access` option, run after any `access` the wrapped stream declares. The predicate gets the stream args (already parsed by the stream's `args` schema when set), runs once per subscribe across loader, channel, replay, `delta`, and `delta.fromSeq` paths, and runs before the socket joins the topic, so a refused subscriber gets `UNAUTHENTICATED` or `FORBIDDEN`, no subscription and no data. A predicate that throws refuses too: a `LiveError` keeps its code, any other error answers `INTERNAL_ERROR`. Nested `live.scoped` layers check from the outermost in, and `live.stream`, `live.derived`, `live.room` (`init`), and `live.multiplayer` (`init`) fold leading `live.scoped` layers of their loader chain the same way, after any stream `access` or room `guard` (a scoped room or multiplayer `init` gates the data stream; use `guard` for sub-streams, actions, and cursor sends). Wrapping `live.channel`, `live.flag`, or `live.aggregate` (single-state or windowed) in `live.scoped` gates subscribe before joining too (preserving flag `.get`/`.set`/`.getLatest` and per-window aggregate streams). A `live.scoped` layer below any other wrapper in a stream loader is refused at declaration with `REALTIME-ERR-SCOPED-BELOW-WRAPPER` (move `live.scoped` outermost, or use `live.stream(..., { args: schema })` when the predicate needs validated input; plain RPCs keep declared order in place). These declarations refuse a realtime export or lazy wrapper as a loader with `REALTIME-ERR-NESTED-STREAM-LOADER`. Apply `live.validated`, `live.rateLimit`, `live.idempotent`, and `live.lock` to the loader inside its stream declaration, for example `live.stream(topic, live.rateLimit(config, loader))`. These wrappers refuse completed stream and channel declarations with `REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`. Use the stream's `args` schema for subscribe-time validation. The wrappers that preserve a stream export for generated clients are `live.public`, `live.gate`, `live.scoped`, `live.breaker`, and `pipe`, subject to their own composition rules. A subscribe refusal does not reach the stream's `onError`. A scoped function called only inside a loader body (including through a closure, `bind`, or an opaque wrapper) runs when that body runs. Channel, replay, delta and `fromSeq` answers can bypass the loader, so put the predicate on the declaration or in `access` to cover those paths. Loader-based refreshes check the predicate under their chosen context. Fixed-source derived recomputes share one value and skip scoped admission predicates. Dynamic derived recomputes check the chosen subscriber context and publish the result to the topic. Use [delivery authorization](docs/delivery-authorization.md) for a current check on each recipient. `live.channel` has no `access` option, so this is how to gate one: `live.scoped((ctx) => ctx.user?.role === 'admin', live.channel('admin:alerts'))`. With a [circuit breaker](#circuit-breaker) the predicate goes outside it, `live.scoped(predicate, live.breaker(options, fn))`; the other order is refused at declaration.

### Subscribe-denial codes on stream stores

When a server denies a subscription, the stream store's `error` holds an `RpcError` with the denial code. This page subscribes to the audit feed for the `orgId` returned by its `load` function.

```svelte
<script>
  import { errorText } from '#lib/error-text.js';
  import { auditFeed } from '$live/audit';

  let { data } = $props();
  const feed = $derived(auditFeed(data.orgId));
  const err = $derived(feed.error.current);
</script>

{#if feed.current !== undefined && !err}
  <p>{feed.current.length} audit entries</p>
{:else if err?.code === 'UNAUTHENTICATED'}
  <p>Please sign in to view audit history.</p>
{:else if err?.code === 'FORBIDDEN'}
  <p>You don't have access to this organization's audit log.</p>
{:else if err?.code === 'RATE_LIMITED'}
  <p>Too many requests. Please wait a moment.</p>
{:else if err}
  <p>Audit feed unavailable: {errorText(err)}</p>
{/if}
```

Custom denial reasons returned from a server-side `subscribe` hook (e.g. `'KYC_PENDING'`) flow through verbatim as the `code` field. The same denial fans out to every stream subscribed to the topic.

### Revoking access to open subscriptions

Guards decide at subscribe time. When a role, assignment or session can be revoked while a stream stays open, add `realtime({ authorizeDelivery: (ctx, delivery) => ... })`: the policy runs for every outbound message to every recipient on every worker (RPC, upload and protocol responses excepted), sees the `kind`, wire `topic`, `event`, `data` and the admitting stream's `rpc` and `args`, and only a literal `true` delivers. A refusal closes that connection with 1013. It requires svelte-adapter-uws 0.6.0-next.99 or newer and fails startup without it. Export `init` from the same `realtime()` call: without it, the policy and the strict wire-subscribe check only take effect once a connection reaches a realtime hook. See [delivery authorization](docs/delivery-authorization.md).

---

## Multi-tenancy (`live.tenant`)

A tenant resolver assigns a trusted tenant to each connection. Streams, documents, worlds and rooms are isolated by default. To share a surface while retaining caller authorization, opt in on its server declaration. Rate limits, locks and idempotency keys still use the caller's own tenant.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, message, close, subscribe, subscribeBatch, unsubscribe, init, shutdown } = realtime({
  // Map the authenticated user (ws.getUserData()) to a tenant id, or null. Server-trusted: never read off the wire.
  tenant: (user) => user?.orgId ?? null,
  // Your own subscribe gate, if any: it sees the logical topic, with the tenant on ctx.tenantId.
  subscribe: (ws, topic, ctx) => !topic.startsWith('audit:') || ws.getUserData().isAuditor
});
```

The tenant id must be a delimiter-safe slug (`[a-zA-Z0-9_-]`, at most 64 chars - a UUID fits). A resolver that throws or returns a malformed id fails the network RPC with `INTERNAL_ERROR` before its middleware, guard or handler runs. The response and framework diagnostic omit the rejected tenant value. A direct `.load()` call rejects or returns its configured fallback. See [tenant cleanup](docs/tenant-cleanup.md) for admitted subscription scope and connection cleanup, and [shared surfaces](docs/shared-surfaces.md) for opting specific surfaces into cross-tenant sharing with `scope: 'shared'`, `ctx.shared`, and `live.shared`.

Export `init` so Realtime registers and verifies the adapter's subscription gates before accepting connections. On adapters with native prefix gates, a foreign tenant name or a tenant name on an unscoped connection is rejected before an application hook runs. Direct adapter hooks see the logical name for ordinary tenant topics. Shared, reserved and framework names retain their wire form. A batch that maps two wire names to the same decision key cannot grant them separately.

Keep exporting the returned `subscribe` and `subscribeBatch` wrappers when you pass a policy to `realtime()`. They pass logical names, including inside document and smooth channels, with `ctx.tenantId`, `ctx.scope` and `ctx.wireTopic` or `ctx.wireTopics`. Use the wire name for plugin state such as presence. The wrappers split mixed tenant and shared batches by scope. An unverified scoped membership fails with `TENANT_GUARD_REQUIRED`.

### What you get

- **`ctx.tenantId`** - the connection's server-trusted tenant (or `null`). Available on every handler ctx; use it to scope your own database reads.
- **Automatic scoping** - inside a handler, `ctx.publish`, every `live.stream` / `live.room` subscribe, presence, cursors, `<export>.rooms()` enumeration, `live.multiplayer`, `live.smooth`, `live.doc` / `live.map` / `live.array`, `live.idempotent`, `live.lock`, `live.rateLimit`, and dynamic `live.derived` are all keyed by the tenant. You write your handlers exactly as before.
- **`ctx.tenant(otherId).publish(topic, event, data)`** - the explicit cross-tenant escape, for an admin or system handler that must publish into another tenant.
- **`live.tenant(id, config)`** - a server-side handle for code OUTSIDE a request handler. It validates the id, records optional application metadata, and its `.publish(topic, event, data)` targets that tenant's scope using the active server platform. Namespace isolation does not enforce fair-share budgets. The unsupported `quota` option throws `VALIDATION`; no adapter or extension automatically consumes this metadata. Configure real admission limits in the owning adapter, extension or application.

```js
// Inside a handler - automatic, plus the explicit cross-tenant escape:
export const orders = live.stream('orders', async (ctx) => loadOrders(ctx.tenantId));
export const broadcastToOrg = live(async (ctx, orgId, msg) => {
  if (!ctx.user.isAdmin) throw new Error('forbidden');
  ctx.tenant(orgId).publish('announcements', 'posted', msg); // cross-tenant, explicit
});

// Outside a handler (a background job):
import { live } from 'svelte-realtime/server';
const acme = live.tenant('acme', { metadata: { entitlement: 'pro', caps: { windowMs: 1000, actions: 100, bytes: 65536, recipientDeliveries: 1000, storedBytes: 1048576 } } });
acme.publish('maintenance', 'scheduled', { at: '02:00' });
```

`TenantConfig` accepts only optional `metadata`, with optional `entitlement` (a 1-64 character `[a-zA-Z0-9_-]` attribution label) and `caps`. When `caps` is present, `windowMs` must be a positive safe integer in milliseconds. Optional `actions`, `bytes` (payload bytes), and `recipientDeliveries` (each fan-out recipient counts) declare per-window ceilings; `storedBytes` declares retained bytes independently of the window reset. Every ceiling is a non-negative safe integer: zero declares no allowance, omission declares no ceiling. These are application policy metadata, not enforced limits: connect them explicitly to an admission implementation in your application or owning adapter/extensions configuration. No adapter or extension reads this registry automatically.

Registration rejects unknown fields, invalid values, non-plain objects, and accessor properties with `LiveError('VALIDATION', ...)`; a rejected update keeps the previous config. It copies and deeply freezes accepted metadata, so mutate neither the input nor `handle.config` to update a policy: call `live.tenant(id, newConfig)` again. Omit `config` to retrieve the existing handle state; `{}` replaces it with empty metadata. `null` and the removed `quota` field are invalid.

### What is NOT auto-scoped (by design)

A few surfaces have no per-connection tenant, so the framework cannot scope them for you - encode the tenant explicitly:

- **`live.cron`** fires on a schedule with no connection, so a cron handler has no `ctx.tenantId`. A cron that should target one tenant must publish to a tenant-scoped literal topic itself (e.g. `ctx.tenant(orgId).publish(...)` with the org you are iterating).
- **Static `live.derived` / `live.effect` / `live.aggregate`** (declared with a fixed source list, no args) are global watchers: they watch the source topics you name verbatim. Under tenancy a tenant's writes land on its own scoped wire topic, so a global static watcher does not fire on them. For per-tenant reactivity use a **dynamic** `live.derived((tenantId) => ['orders:' + tenantId], ...)` - the dynamic form resolves its sources per subscriber and is auto-scoped to the subscriber's tenant.
- **`ctx.signal(userId, ...)`**, **`live.push(...)`**, and **`live.notify(...)`** are NOT tenant-scoped (`ctx.signal` delivers under logical `__signal:<userId>`; `live.push` and `live.notify` are connection-less and key routes by bare `userId`, `sessionId`, or verbatim `topic`). Under tenancy, use **globally unique user and session ids** or encode each tenant and id as one string, for example `encodeURIComponent(JSON.stringify([tenantId, String(id)]))`. Keep encoded ids within the 256-character id limit and your wire topic budget. Use the same key for `ctx.signal` / `enableSignals`, `live.configurePush({ identify, sessionIdentify })`, [cluster registration](#cluster-routing), and point-to-point targets. To erase encoded user routes, store the key as the upgrade user id or erase the encoded user id with the corresponding `tenantId` alongside the application's ordinary erasure. Pass an already-tenant-qualified wire topic for `{ topic }`.

> Length note: a tenant-scoped wire topic is `@t/<tenantId>/<your topic>`. The tenant id is capped at 64 chars to leave headroom, but app topics are not length-capped - a topic already near the adapter/bus 256-char limit plus the tenant prefix can exceed it and have that one tenant's cross-instance deltas dropped (no cross-tenant exposure; the single-tenant path is unaffected). Keep topic names well under ~180 chars if you use long tenant ids.

### Wire-subscribe authorization (why a guessable prefix is still safe)

Document, Smooth room and cell subscriptions keep the protocol prefix when passed to the gate. For example, the gate receives `__crdt:board` and `ctx.wireTopic` carries `__crdt:@t/acme/board`. Update any gate that compared the first argument after the socket to the complete wire name. Use `ctx.wireTopic` for that comparison or match the logical name.

A tenant-scoped stream topic is `@t/<tenantId>/<topic>`, and the tenant id is a plain slug - so the wire topic is guessable. That is safe because realtime authorizes subscriptions in the **stream RPC** (the guard, the tenant scoping, `enumerable` predicates - all run there, and only then is the socket subscribed), and it requires the adapter's **strict** wire policy. A client's raw WebSocket subscribe frame is honored only when the server already granted that exact topic **and** any application `subscribe` / `subscribeBatch` hook allows it. A permissive hybrid hook therefore cannot replace realtime's tenant or room grant. Once armed, a client cannot subscribe directly to `@t/<otherTenant>/<topic>` (or a private room's data topic it never joined through a guarded RPC) and receive its fan-out - the raw frame is denied.

This is on by default when you export `realtime()` (or a room's `.hooks`) and needs no configuration. realtime's own client never sends a raw subscribe frame for a stream topic (it attaches server-resolved topics without one), so there is no behavior change and no extra wire traffic. The same gate protects **room guards** and any per-topic authorization, not just tenancy.

Export `init` from `realtime()` or a room's `.hooks` to arm strict mode before workers accept connections. Startup fails if the adapter cannot confirm strict support. With no `init`, exporting `open` arms strict mode as connections open. The `subscribe` and `subscribeBatch` hooks can arm on the first subscription attempt. Before they run, an app's own resume hook can receive topics before strict filtering is active. The attempt that arms strict mode refuses subscriptions without a prior grant, including a `platform.subscribe` call made by an app-written `open` hook. Export `init` for startup arming when your app hooks do this work. `message` and `handleRpc` only arm when invoked. On an unarmed socket, a hook that cannot confirm strict mode closes the connection with code `1011` and emits `wire-subscribe.unavailable` once per platform owner or socket. A raw subscription accepted before strict mode is armed can remain subscribed after arming. Use `realtime({ authorizeWireSubscribe: false })` only when your hybrid app owns authorization for every raw client-initiated adapter subscription. Vite recognizes direct Realtime exports, the [room hooks shortcut](#room-hooks-shortcut), and a custom `init` that forwards `ctx` or `{ platform }` to the Realtime hook after optional setup calls, including `const client = await setup(ctx)`. An `open(ws, ctx)` wrapper can unpack `const { platform } = ctx` and call `pushHooks.open(ws, ctx)` or the Realtime hook set's `open(ws, ctx)` unconditionally before its first suspension. Indirection through another hooks module, conditional wrappers, and other custom wiring can produce an unverified-hook warning even if the app arms correctly.

---

## Rate limiting

### Per-function rate limiting

Use `live.rateLimit()` for a per-worker sliding window. Set `points` and `window` (milliseconds) to positive finite numbers. The only other option is a `key(ctx)` function. Unknown options such as `interval` or `store` throw at declaration. For cross-replica limits use `svelte-adapter-uws-extensions/redis/ratelimit`.
<!-- doc-code: ambient names="live" -->
```js
export const sendMessage = live.rateLimit({ points: 5, window: 10000 }, async (ctx, text) => {
  const msg = await db.messages.insert({ userId: ctx.user.id, text });
  ctx.publish('messages', 'created', msg);
  return msg;
});
```

### Registry-level rate limiting

For the common case of "a default for everyone, with a few path overrides and a few exemptions" you can configure the registry once at startup with `live.rateLimits()`:

```js
// hooks.ws.js or any startup module
import { live } from 'svelte-realtime/server';

live.rateLimits({
  default: { points: 200, window: 10_000 },
  overrides: {
    'chat/sendMessage': { points: 50, window: 10_000 },
    'orders/create':    { points: 5,  window: 60_000 }
  },
  exempt: ['presence/moveCursor', 'cursor/move']
});
```

Resolution order per call (JSON RPCs, binary RPCs, upload starts, and binary smooth commands): `exempt` -> an outermost per-handler `live.rateLimit(...)` (skips the registry completely) -> an inner `live.rateLimit(...)` below another wrapper such as `live.scoped`, `live.validated`, `live.lock`, `live.idempotent`, or `live.breaker` (calls refused or short-circuited before reaching it count against `overrides[path]` / `default`; calls that reach it refund the pre-charge before the inner check, and only calls the inner limiter admits are charged) -> `overrides[path]` -> `default` -> none. Stream subscribes are not rate-limited by this primitive. Pass `null` to clear the registry.

### Global rate limiting with Redis

Use the `beforeExecute` hook with the rate limit extension for global per-connection throttling. The JSON example below works with a standalone `createMessage` hook. To share its policy with binary smooth commands, pass the hook as `realtime({ message: createMessage(options) })` and export both `open` and `message` from that call. Generated smooth views use JSON by default. For the fixed hook configuration, pass `binaryCommands: true` to `smooth(...)`. Pass the original context through any `open` wrapper. Generated clients use JSON when the adapter lacks binding support, the mounted hook is unknown, or a custom hook dispatches through `handleRpc`. See [the smooth upgrade notes](docs/0.6-upgrade.md#collaborative-state).

```js
import { realtime, createMessage, LiveError } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit';

const redis = createRedisClient();
const limiter = createRateLimit(redis, { points: 30, interval: 10000 });
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  async beforeExecute(ws, rpcPath) {
    const { allowed, resetMs } = await limiter.consume(ws);
    if (!allowed)
      throw new LiveError('RATE_LIMITED', `Too many requests. Retry in ${Math.ceil(resetMs / 1000)}s`);
  }
});
```

---

## Load shedding

Under sustained pressure, drop low-priority traffic before it reaches the handler. `live.admission(config)` registers named pressure rules; `ctx.shed(className)` checks them; the `classOfService` stream option gates new subscribes automatically.
<!-- doc-code: ambient names="LiveError" -->
```js
import { live } from 'svelte-realtime/server';

// Register classes once at startup
live.admission({
  classes: {
    background: ACTIVE_PRESSURE_REASONS,                    // shed under any active pressure
    nonCritical: ['MEMORY'],                                  // shed only on memory pressure
    realtime: (snapshot) => snapshot.publishRate > 8000      // custom predicate
  }
});

// Stream gating: new subscribes shed under matching pressure
export const browseList = live.stream('browse:list', loader, {
  merge: 'crud',
  classOfService: 'background'
});

// RPC gating: per-call decision
export const expensiveSearch = live(async (ctx, query) => {
  if (ctx.shed('background')) {
    throw new LiveError('OVERLOADED', 'Server is busy, try again shortly');
  }
  return search(query);
});
```

`platform.pressure.reason` is a precedence-ordered enum (`MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS > NONE`); class rules using a string-array match if the active reason is in the array. `PRESSURE_REASONS` is the frozen, least-to-most-severe contract shared by runtime validation and the exported `live.PressureReason` type. Predicate rules receive the full pressure snapshot. Existing subscribers are unaffected - shedding applies to NEW subscribes and RPC calls only.

`live.admission()` validates rules at registration; unknown reasons throw with a `[svelte-realtime]`-prefixed error so typos fail fast at boot. Pass `null` to clear.

---

## Concurrency control

`live.lock(keyOrConfig, fn)` serializes concurrent RPC calls that resolve to the same key. Composes with `live.validated`, `live.idempotent`, `live.rateLimit`, etc.
<!-- doc-code: ambient names="live" -->
```js
// Per-org leaderboard recompute: one in-flight per org, others wait for the result
export const recomputeLeaderboard = live.lock(
  (ctx) => `leaderboard:${ctx.user.organization_id}`,
  async (ctx) => {
    const rows = await db.expensive.recompute(ctx.user.organization_id);
    ctx.publish(`org:${ctx.user.organization_id}:leaderboard`, 'set', rows);
    return rows;
  }
);

// Static key (single global section)
export const rebuildSearchIndex = live.lock('search-index-rebuild', async (ctx) => {
  return rebuildIndex();
});

// Distributed lock via the extensions package
import { createDistributedLock } from 'svelte-adapter-uws-extensions/redis/lock';
const distributedLock = createDistributedLock(redis);

export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, lock: distributedLock },
  live.validated(InvoiceIdSchema, async (ctx, id) => settle(id))
);
```

The default lock serves waiters in FIFO order. Custom locks control their own ordering. A `null` / `undefined` / empty key bypasses the lock (the handler runs unguarded for that call). A resolved key containing a NUL character is refused with `VALIDATION` before acquisition in both tenant-scoped and unscoped calls. Custom lock implementations need a single method: `withLock(key, fn, opts?) -> Promise<result>`.

The default in-process lock allows 1000 queued callers per key. Further callers receive `LOCK_QUEUE_FULL` without running the handler. Set `maxWaitersPerKey` to a non-negative integer to adjust capacity; zero rejects any contention. Custom lock capacity belongs on that instance, so combining `lock` with `maxWaitersPerKey` is rejected. For multi-instance deployments, pass `lock: createDistributedLock(redis)` from the extensions package - any object exposing the `withLock(key, fn, opts?)` contract works.

### Bounded wait with `maxWaitMs`

Pass `maxWaitMs` (in the config-object form) to bound how long a queued caller will wait before giving up. On timeout the wrapper rejects with `LiveError('LOCK_TIMEOUT', ...)` so the client receives a typed error with `.code === 'LOCK_TIMEOUT'`. The default lock includes `params.key` and `params.maxWaitMs` in the reply. Keep sensitive data out of lock keys. The distributed lock keeps the key on the server and includes only an explicitly configured `maxWaitMs` in the reply parameters.
<!-- doc-code: ambient names="live" -->
```js
export const settleInvoice = live.lock(
  { key: (ctx, id) => `invoice:${id}`, maxWaitMs: 5000 },
  async (ctx, id) => settle(id)
);
```

A timeout ends only the wait. The current holder continues running.

For custom lock implementations, the option is forwarded as the third argument: `lockInst.withLock(key, fn, { maxWaitMs })`. Both the default lock and `createDistributedLock` honor this limit. Without it, the default lock waits indefinitely. The distributed lock retries with jitter and defaults to a five-second wait. You can override that default on the lock instance.

Timed-out waiters are removed immediately, even if the current holder never settles. With `live.metrics(...)`, `svelte_realtime_lock_waiters` reports the queued count and `svelte_realtime_lock_events_total{status}` counts `queued`, `acquired`, `queue_full`, `wait_timeout` and `execution_timeout` events. The `acquired` event counts queued callers that obtain the lock. Neither metric labels lock keys.

Set `maxExecutionMs` to give an acquired handler a cooperative deadline. Pass `ctx.lockSignal` to abort-aware work such as `fetch`. The deadline aborts that signal and rejects the caller with `LOCK_EXECUTION_TIMEOUT`; the key stays held until the handler actually settles, preserving mutual exclusion even when the handler ignores cancellation. The deadline starts on acquisition and also works with custom lock instances. Both timer options accept milliseconds from 0 through 2147483647.

---

Socketless anonymous calls share the identity key `anon`. Pass a connection or a context to `getIdentityKey`. A missing or primitive argument throws a `TypeError`.

## Disconnecting live connections

`await live.revoke({ userId: 'alice', tenantId: 'acme' }, { reason: 'replaced', excludeSessionId: 'current' })` closes every matching tab and device except the specified session. Target a single session with `{ sessionId, tenantId }` or everyone in a tenant with `{ tenantId }`. **Omitting the tenant on a user or session target matches across tenants.** Authorize this operation on the server.

The client receives close code 4403 and one of `session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`. The default is `tenant_suspended` for a tenant target and `session_revoked` otherwise. The adapter stops automatic reconnects and the client `revoked` store reports the code and reason. Invalidate credentials separately before calling this method. A page reload or pending handshake can still open a connection. Check credentials on upgrade and again at open when they may have changed.

Export `init`, `open`, `close` and `shutdown` from the same `realtime()` instance. Registration uses the push extractors (`user_id` or `userId`, and `session_id` or `sessionId`) and your tenant resolver. For other fields such as `id`, configure `live.configurePush({ identify: ws => ws.getUserData().id })`. Keep those lookups stable for the connection lifetime. After `live.forget()` removes indexed identities, a later revoke looks up only the necessary fields on still-open sockets. Unresolvable identities cannot match. A separate per-socket limit uses `MAX_PUSH_REGISTRY` and warns once when it skips registration.

Workers sharing `platform.processId` receive commands over a process-local channel after `init` or `open`. Export `init` even on workers without clients. For separate processes configure `realtime({ revocation: { transport } })` everywhere. The application topic bus does not carry these private commands. Use a trusted, server-only transport whose `publish(command)` broadcasts the full command to peers and whose `subscribe(receive)` calls `receive(command)` on delivery. Return an unsubscribe function or a promise for it. Initialization waits for that promise. Calling `live.configureRevocation({ transport })` directly replaces the listener immediately, and passing `null` clears it.

The result reports `{ closed, relayed, reason }`. The count covers local closes only. A successful transport publish sets `relayed` to true without confirming peer delivery. If publishing fails, the call rejects after the local closes. Each worker remembers the last 4,096 command IDs. There is no durable delivery or protection against replay after eviction.

## Server-initiated push

`live.push({ userId }, event, data, options?)` sends a server-initiated request to a connected user and awaits the reply. Routes through a per-instance userId -> WebSocket registry maintained by a small pair of hooks.

> **Trust model & tenancy:** `live.push` and `live.notify` are connection-less **server-trust primitives** and are **not** auto-scoped by `live.tenant`. The `userId`, `sessionId`, or `topic` you pass is matched verbatim; the framework does NOT check that the calling context is allowed to address that target. Under multi-tenancy, `userId` and `sessionId` must be globally unique (or tenant-encoded in `configurePush({ identify, sessionIdentify })` and at the call site), because each key has one active route. A later registration of the same key replaces that route. The one-time development warning reports when a key moves to another tenant, including when a globally identified user switches tenants. If your call site interpolates a wire-supplied value, read [Trust model: target.userId is whatever the caller passes](#trust-model-targetuserid-is-whatever-the-caller-passes) below before shipping.

```js
// hooks.ws.js - wire the registry once
import { pushHooks } from 'svelte-realtime/server';

export const open = pushHooks.open;
export const close = pushHooks.close;
```

```js
// Anywhere on the server (admin RPC, cron, webhook receiver, etc.)
import { live } from 'svelte-realtime/server';

const reply = await live.push(
  { userId: 'u-123' },
  'confirm-delete',
  { itemId: 42 },
  { timeoutMs: 30_000 }
);
if (reply.confirmed) await actuallyDelete(42);
```

```svelte
<!-- Client: register handlers per event -->
<script>
  import { onPush } from 'svelte-realtime/client';

  onPush('confirm-delete', async ({ itemId }) => {
    return { confirmed: confirm(`Delete item ${itemId}?`) };
  });
</script>
```

The default identifier reads `ws.getUserData()?.user_id ?? ws.getUserData()?.userId`. Override for custom userData shapes:

```js
import { live } from 'svelte-realtime/server';
live.configurePush({ identify: (ws) => ws.getUserData()?.account?.id });
```

Rejects with a typed `LiveError` so callers can discriminate via `err.code` instead of string-matching `err.message`:

| `err.code`    | When                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------- |
| `VALIDATION`  | Bad target / event / options / `timeoutMs` (caught at the call site, before any wire I/O).   |
| `NOT_FOUND`   | No connection registered for the userId (and no `remoteRegistry` is configured).             |
| `TIMEOUT`     | Recipient did not reply within `timeoutMs` (default 5000ms).                                  |

```js
import { live, LiveError } from 'svelte-realtime/server';

try {
  const reply = await live.push({ userId }, 'confirm-delete', { itemId }, { timeoutMs: 8000 });
  // ...use reply...
} catch (err) {
  if (err instanceof LiveError) {
    switch (err.code) {
      case 'NOT_FOUND': /* user has no active connection */ break;
      case 'TIMEOUT':   /* recipient saw the prompt but didn't respond */ break;
      case 'VALIDATION': /* bad arguments - programmer error, surface in dev only */ break;
    }
  }
  // Anything else is either a recipient-thrown handler error (caller-defined
  // shape) or `Error('connection closed')` from the adapter - those pass
  // through unchanged.
}
```

Message text on the wrapped `TIMEOUT` is preserved verbatim from the underlying primitive (`'request timed out'`), so existing substring-matching callers keep working while they migrate to the structured `err.code`.

Multi-device users see most-recent-connection-wins routing within each instance, and cluster-wide most-recent-wins via the registry's Redis hash when cluster routing is configured (see [Cluster routing](#cluster-routing) below). Older connections still receive topic publishes via their own subscriptions; only push routing flips. Anonymous connections (identify returning null/undefined) are silently skipped at registration so they cannot be push targets.

### Routing by session

Target a specific session instead of a user with `{ sessionId }`. The session id is read off the socket by `sessionIdentify`, defaulting to `ws.getUserData()?.session_id ?? ws.getUserData()?.sessionId`:
<!-- doc-code: ambient names="live" -->
```js
live.configurePush({ sessionIdentify: (ws) => ws.getUserData()?.sid });

// Reach the exact session, not "whichever device this user last opened":
await live.push({ sessionId: 'sess-abc' }, 'reauth-required', { reason: 'token-rotated' });
live.notify({ sessionId: 'sess-abc' }, 'tab:focus', {});
```

A push/notify target names exactly one of `{ userId }`, `{ sessionId }`, or `{ topic }`. The userId and sessionId registries are independent: one connection can register under both, either, or neither, and the same `pushHooks.open` / `pushHooks.close` maintain both. Session routing is **resume-aware** by the same last-write-wins lifecycle as userId - a session that reconnects with the same id flips the target to its live socket, so a push always reaches the session's current connection. `NOT_FOUND` is thrown when no connection is registered for the sessionId.

For cluster session routing, use a remote registry that implements `requestSession` and registers session keys. With the extensions string-key registry, set `sessionIdentify` to register each session. `live.push({ sessionId })` reaches the session on its owning instance. If cluster session routing is absent, session targets use local entries.

**Broadcast to a topic.** `live.push({ topic }, event, data)` fans a request out to **every** subscriber of the topic and aggregates the replies - the request/reply analog of `publish`:
<!-- doc-code: ambient names="live" -->
```js
const { replies, errors, count, delivered } = await live.push({ topic: 'room:42' }, 'ping', {});
// replies: [...successful replies]   errors: [{ message }]   count: total subscribers   delivered: replies.length
live.notify({ topic: 'room:42' }, 'tab:refresh', {}); // fire-and-forget broadcast
```

Partial success is the contract: a subscriber that times out or errors lands in `errors` and never fails the whole call. A target names exactly one of `{ userId }` / `{ sessionId }` / `{ topic }`. The broadcast follows the cluster when a topic-broadcast coordinator is wired (`platform.topicBroadcast = createTopicBroadcast(redis)` from `svelte-adapter-uws-extensions/redis/topic-broadcast`, `>= 0.6.0-next.32`) - it reaches every subscriber on every instance and aggregates cluster-wide; otherwise it walks this worker's subscribers. Needs `svelte-adapter-uws >= 0.6.0-next.39`.

> Unlike `ctx.publish`, a connection-less `live.push({ topic })` / `live.notify({ topic })` has no `ctx` and so does **not** auto-apply tenant scoping - the topic is used verbatim. A multi-tenant caller must pass an already-tenant-qualified topic (the same contract as publishing from `live.cron`).

`onPush(event, handler)` multiplexes multiple events over the adapter's single `onRequest` channel. Returning a value sends it as the reply; throwing rejects the server-side promise. Returns an unsubscribe function.

### Trust model: target.userId is whatever the caller passes

`live.push` and `live.notify` are **server-trust primitives** whose `userId` and `sessionId` registries are keyed by bare id (not auto-scoped by `live.tenant`). Calling `live.push({ userId: someId }, event, data)` delivers `event` to whichever connection is registered under `someId`, full stop. Under multi-tenancy, ids must be globally unique or tenant-encoded via `configurePush({ identify, sessionIdentify })` (an app-side check like `sameTenant` only prevents cross-tenant delivery when ids cannot collide across tenants). The framework does NOT check that the server context invoking the push is allowed to address that user. It cannot - your authorization model lives outside the framework.

This matters most when a message handler interpolates a wire-supplied target:
<!-- doc-code: ambient names="live" -->
```js
// BUG: `msg.to` is client-controlled. Any authenticated user can push
// arbitrary events to any other user - including admins, including
// users in other tenants.
export const dm = live(async (ctx, msg) => {
  await live.notify({ userId: msg.to }, 'message', {
    from: ctx.user.id,
    text: msg.text
  });
});
```

The exploit shape is one line of client code: `dm.invoke({ to: 'admin-1', text: 'fake admin notification' })`. The fix is a tiny ownership check at the handler boundary - keep it generic and reuse it everywhere the handler routes to a `userId` from the wire:

```js
import { live, LiveError } from 'svelte-realtime/server';

function mustOwnUser(ctx, targetUserId) {
  if (ctx.user?.id === targetUserId) return;        // self-targeted (allowed)
  if (ctx.user?.role === 'admin') return;           // admins can address anyone
  if (sameTenant(ctx.user, targetUserId)) return;   // tenant peers
  throw new LiveError('FORBIDDEN', 'You cannot push to that user');
}

export const dm = live(async (ctx, msg) => {
  mustOwnUser(ctx, msg.to); // <-- decision lives here, not in live.push
  await live.notify({ userId: msg.to }, 'message', {
    from: ctx.user.id,
    text: msg.text
  });
});
```

The rule of thumb: every `userId` you hand to `live.push` / `live.notify` must come from a value the **server** trusts. Safe sources:

- `ctx.user.id` - you put it there in `upgrade()`; the framework guarantees provenance.
- A database row your server just looked up (the DB is server-trusted).
- A cron job's iteration target (cron payloads are server-authored).
- A webhook payload **after** you've verified the source and confirmed it's allowed to address that userId. The userId field of an unverified third-party webhook is just another wire value.

Unsafe sources without an ownership check:

- `msg.targetUserId`, `payload.to`, `args.recipient` - any field that arrived on the WebSocket wire.
- `searchParams.get('user')` on a webhook endpoint - same shape, different transport.
- A row id chosen by a client even if you fetched the row server-side - the row is trusted, but the choice of WHICH row to fetch was not.

The same contract applies to any future push-target shape (`{ group, role, tenant }`, etc.): the framework treats the target as an instruction, not as an authorization claim. Authorization is your handler's job; the framework is the delivery primitive.

### Fire-and-forget: `live.notify`

For server-initiated events where you don't need a reply - progress notifications, "upload complete" pings, "new message available" hints, cron-driven price ticks fanned out to many users - use `live.notify(target, event, data)` instead of `live.push`:
<!-- doc-code: ambient names="live" -->
```js
// Inside an upload completion handler:
live.notify({ userId: upload.userId }, 'upload:complete', { id: upload.id });
// Returns Promise<void> immediately. No await needed.
// If the user is offline, silently drops - they'll see the result on next page load.
```

The wire path is identical to `live.push`: the client's `onPush(event, handler)` still fires for the event. The difference is caller-side - `live.notify` returns immediately without waiting for the handler's return value, and it never rejects in normal operation (offline user, timeout, client handler error - all silent). Validation throws synchronously for programming errors (bad target, empty event name) so those still surface loud at the call site.

**Don't use `live.push({ timeoutMs: 0 })` for fire-and-forget.** It throws synchronously since `timeoutMs` must be positive. Wrapping the throw in `.catch(() => {})` silently swallows it - the push never fires, the recipient never sees anything. Use `live.notify` instead.

### Cluster routing

For multi-instance deploys, configure the `svelte-adapter-uws-extensions` connection registry in string-key mode with `identify` and optional `sessionIdentify`. Use the same globally unique or tenant-encoded strings for registry registration and Realtime targets. The extension's `identifyIdentity` mode takes `{ tenantId, userId }` objects and is incompatible with `live.configurePush({ remoteRegistry })`. Set up the registry in `init({ platform })` before the first `upgrade` / `open`:

```js
// hooks.ws.js
import { live, realtime } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createConnectionRegistry } from 'svelte-adapter-uws-extensions/redis/registry';

const redis = createRedisClient({ url: process.env.REDIS_URL });
const registry = createConnectionRegistry(redis, {
  identify: (ws) => ws.getUserData()?.userId
});

const hooks = realtime();
export const { message, unsubscribe, shutdown } = hooks;
export function init(ctx) { live.configurePush({ remoteRegistry: registry }); return hooks.init(ctx); }

// Wire the registry's own connection hooks (NOT pushHooks.* in this mode --
// the registry tracks ownership in Redis and short-circuits same-instance
// requests internally).
export const open = registry.hooks.open;
export const close = registry.hooks.close;
```

Lookup order inside `live.push`:

1. **Remote registry** - when configured via `live.configurePush({ remoteRegistry })`, it owns routing. The extensions registry looks up the owning instance in Redis, then calls `platform.request` locally or forwards on the owning instance's push channel.
2. **Local registry** - the per-instance Map populated by `pushHooks.open` / `pushHooks.close`. Realtime uses it when cluster routing is absent for that target or the remote registry reports the connection offline.

Errors with a remote registry come from the registry layer: typically an offline rejection when the user has no active connection cluster-wide, a timeout when routing succeeded but the client did not reply within `timeoutMs`, or a propagated handler error from the receiving instance. The realtime layer translates "timed out" rejections from either path into `LiveError('TIMEOUT')` so callers see the same code regardless of whether the timeout originated in the local adapter primitive or the remote registry; offline / handler-error shapes pass through unchanged so the caller can distinguish them.

The registry-only setup already handles same-instance requests. If you also wire `pushHooks.*`, configure both registries with the same keys so local fallback can cover a brief registration propagation delay.

Single-instance setups without a registry continue to throw `LiveError('NOT_FOUND')` for unknown userIds, unchanged.

---

## Prometheus metrics

Opt-in instrumentation for RPC calls, stream subscriptions, and background work. Zero overhead if not called.

`live.metrics(registry)` is a one-time setup call. The top of `src/hooks.ws.{js,ts}` is a natural place, since it loads once when the server boots. Pair it with the `createMetrics()` registry from `svelte-adapter-uws-extensions/prometheus`:

```js
// src/hooks.ws.js
import { live, realtime } from 'svelte-realtime/server';
import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';

const metrics = createMetrics();

live.metrics({
  counter:   ({ name, help, labelNames }) => metrics.counter(name, help, labelNames),
  histogram: ({ name, help, labelNames, buckets }) => metrics.histogram(name, help, { labelNames, buckets }),
  gauge:     ({ name, help, labelNames }) => metrics.gauge(name, help, labelNames)
});

export const { open, close, message, unsubscribe, init, shutdown } = realtime();
```

Mount the metrics endpoint on your uWS app (typically in `svelte.config.js` or wherever you build the app):

```js
app.get('/metrics', metrics.handler);
```

The six-line shim adapts realtime's options-object call shape to the extensions registry's create methods. The histogram line forwards `buckets` through the registry's options form: realtime's duration histograms declare seconds-valued bounds from 1 ms to 10 s, preserving that range independently of the extensions registry's configured defaults. The registry's generic default uses fractional seconds through 1 s. Once a metric is registered, every increment, observation, and gauge update flows directly to the extensions registry, so the emitted Prometheus output is exactly what `metrics.serialize()` produces.

The [metrics reference](docs/metrics.md) lists every registered series, including the per-function `svelte_realtime_rpc_inflight` and `svelte_realtime_rpc_queued` admission gauges, and covers cohort-stratified RPC series (`cohort`), per-subsystem performance budgets (`live.perfBudget`) and the pause-aware lifeline scrape (`lifeline`). Cron, alarms, polls, derived streams, effects, outbound webhooks and dead-letter replays report through one bounded schema, the `svelte_realtime_background_*` series described in [Background work metrics](docs/background-metrics.md) and exported as `BACKGROUND_METRICS`.

### Push, not poll

Polling burns CPU and database work re-reading unchanged data and adds up to a full interval of latency; a publish costs nothing until something actually changes. That principle is structural in this framework - loaders re-run on `invalidateOn` topic publishes, `live.derived` recomputes on source publishes, `ctx.setAlarm()` schedules per-room work - so reaching for a poll loop almost always means a push primitive fits better. `live.poll(fn, intervalMs)` exists for the genuine leftovers (an external system with no change feed) and works exactly as named, but it nudges once per process (dev only) toward the push shapes before you build on it. It returns a stop function.

---

## Server introspection

`introspect(options?)` returns a structured, PII-free snapshot of the server's live dispatch state - counts and code structure (handler kinds, topic load, cron schedule, lifecycle), never user identifiers or presence rosters. Use it for an admin dashboard, a readiness probe, or ad-hoc debugging.

```js
import { introspect } from 'svelte-realtime/server';

const snap = introspect();
// {
//   shuttingDown: false, inFlight: 0,
//   handlers: { total: 42, byKind: { rpc: 30, stream: 8, channel: 2, upload: 1, binary: 1, lazy: 0 },
//               modifiers: { deprecated: 1, rateLimited: 4, idempotent: 2, volatile: 3 } },
//   topics: { active: 17, subscribers: 134 },
//   push: { users: 12, sessions: 12 },
//   cron: { jobs: 3, running: 0, schedulerActive: true, secondResolution: false },
//   reactive: { derived: 2, effect: 1, aggregate: 1, watchedTopics: 4 },
//   capacity: { rateLimitBuckets: 9, throttles: 0, debounces: 0, presenceRefs: 0, lazyQueue: 0 },
//   tenants: 0, metrics: true, admission: false,
//   transport: { connections: 38, protection: 'normal', maxPayloadLength: 1048576,
//                pressure: { active: false, reason: 'NONE', ... }, closedWsAborts: 0, assertions: {} }
// }
```

It is **counts-only by default** - PII-conscious. Opt into the structural detail explicitly: `introspect({ handlers: true })` adds the registered handler `paths` (code structure), and `introspect({ topics: true })` adds the top 20 topics by subscriber count (topic names can embed ids, so they are off by default). The read is pure (no mutation) and cheap (in-memory registry sizes), so it is safe to call on a scrape interval.

The `transport` key is the adapter's transport-layer health (connection count, backpressure posture, protection level, payload cap, invariant counters), composed in automatically when running on `svelte-adapter-uws >= 0.6.0-next.36`. It is itself PII-free (counts and enums only, no topic names), so it is always included with no opt-in. For mixed-version problems, compare `transport.versions` with the adapter's startup banner first: `adapter`, `protocolRevision`, `realtime`, and `extensions` describe the packages actually resolved by that process. An optional sibling is `null` when absent and `'unresolvable'` when installed metadata or resolution fails; unreadable adapter/protocol metadata is `null`. Compare the tuple across replicas before changing package pins. Current adapters also include metadata-only `transport.diagnostics.recent` entries: opaque ids and counts, never stream identifiers or sequence evidence. On an older adapter, or before `init({ platform })` has run, `transport` is `null`.

### The admin route (`/__realtime`)

Opt into an auth-gated HTTP endpoint with `realtime({ admin: { requires } })`. It returns an `admin(request)` handler - a Web `Request` -> `Response` router for the reserved `/__realtime/*` path that serves the snapshot at `GET /__realtime/introspect` (`?handlers=true` / `?topics=true` opt-ins).

```js
// hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown, admin } = realtime({
  admin: { requires: (request) => request.headers.get('authorization') === `Bearer ${process.env.ADMIN_TOKEN}` }
});
```

On `svelte-adapter-uws >= 0.6.0-next.36` you do not need to mount anything: when your handler exports `admin`, the adapter auto-wires the reserved `/__realtime/*` path to it (registered before the SSR catch-all, so it never hits page routing). Relocate it with `websocket.adminPath: '/__ops'` or turn the auto-mount off with `websocket.adminPath: false`. The handler is **mount-prefix agnostic** (it routes on the final path segment), so you can also mount it yourself at any path - on another adapter, behind your own middleware, or under a different prefix:

```js
// src/routes/__realtime/[...path]/+server.js  (only needed if NOT auto-mounted)
import { admin } from '../../../hooks.ws.js';
export const GET = ({ request }) => admin(request);
```

The route is **fail-closed**: with no `admin` configured there is no handler at all, and when configured **every** request runs `requires(request)` before any data is gathered. Only a strict `=== true` admits - a non-true return, a thrown check, or a rejected promise all deny with `403`, and the snapshot is never served on a denial. Responses carry `cache-control: no-store`. The `requires` check is yours: a bearer token, a session cookie, an IP allowlist, whatever your deployment trusts.

When the adapter reports a cross-worker state mismatch, its primary log contains
only an opaque id. Resolve the bounded evidence at
`GET <adminPath>/diagnostics/<diagnosticId>`. The auth gate runs before lookup;
unknown or expired ids return `404`, non-GET methods return `405`, and the
response is never cached. A record contains per-worker sequence maxima under
process-lifetime HMAC stream ids. It never contains raw topic names, but it is
still sensitive operational evidence and belongs only on this admin plane.

---

## Production assertions

`svelte-realtime` instruments each internal invariant with `assert(cond, category, context)`. Behavior:

- **In production**, a violation increments an in-memory per-category counter, fires the Prometheus counter `svelte_realtime_assertion_violations_total{category}` (when `live.metrics(...)` is wired), and logs one `[lantean/diagnostic source=svelte-realtime component=runtime.assertion event=invariant.violated severity=warn]` line at `console.error`. The assert does NOT throw - a thrown exception inside a publish hot-path microtask or a subscribe callback could leave a half-applied bookkeeping update or a corrupted index. Counter + log give observability without the corruption risk.
- **In test mode** (`process.env.VITEST` or `NODE_ENV === 'test'`) the assert THROWS so vitest surfaces the failure as a normal test error.

There is also a **hard tier**, `fatal(cond, category, context)`, for genuinely unrecoverable server state where continuing risks silent misdelivery. It records the same per-category counter and Prometheus series as `assert` (the canonical diagnostic carries `severity=fatal`), but in production it schedules a deferred worker termination with exit code 78 once the current callback frame unwinds, so the supervisor restarts the worker from clean state rather than letting it mis-route publishes; in test mode it throws. On the client it degrades to the log + counter only (there is no worker to terminate).

Collectors should normalize these lines with `parseDiagnostic()` from
`svelte-adapter-uws/observability`. During the 0.6 compatibility window it
also recognizes the former `[svelte-realtime]`, `[realtime/assert]`, and
`[realtime/fatal]` families, allowing mixed-version processes to share one
collector while current emitters use only the canonical grammar.

Diagnostic `message` text is fixed package-owned English. RPC paths,
correlation IDs, and error details remain in structured `attributes` under
stable `event` identities. The physical console line uses visible ASCII
escapes for controls, bidirectional formatting characters, and non-ASCII text;
parsing restores the exact attribute values. HTML dashboards must escape each
decoded value and wrap it in `<bdi dir="auto">` before display.

Categories are stable strings prefixed `realtime/<module>.<invariant>` (so the Prometheus label cardinality is bounded and won't collide with the adapter's `extensions_assertion_violations_total`). Today's categories:

| Category                                              | Where                                       |
| ----------------------------------------------------- | ------------------------------------------- |
| `realtime/subscription.bookkeeping.ws-was-tracked`    | Subscribe rollback: forward/reverse subscription indexes agree (**hard tier**: terminates the worker) |
| `realtime/push-registry.entry-tracked`                | Close hook: registry entry exists for userId |
| `realtime/lock.waiter.shape`                          | Dequeued lock waiter has resolve+reject     |
| `realtime/optimistic.queue.serverValue-iff-nonempty`  | Server-merge path: `_serverValue` set when queue non-empty |
| `realtime/optimistic.queue.drain-precondition`        | `_drainQueue` called only with empty queue  |
| `realtime/optimistic.queue.entry.shape`               | Settle path: queue entry has expected fields |

Read the live counter map programmatically:

```js
import { getAssertionCounters } from 'svelte-realtime/server';

const assertionTimer = setInterval(() => {
  for (const [category, count] of getAssertionCounters()) {
    if (count > 0) console.warn(`assertion ${category}: ${count} violations`);
  }
}, 60_000);
assertionTimer.unref(); // monitoring alone does not keep the Node process alive
```

The client-side assert helper is exported from `svelte-realtime/client` with the same shape (sans Prometheus wiring - the browser has no metrics registry; use the in-memory counter or log shipping instead).

### Registry shape

`live.metrics()` accepts any object exposing:

- `counter({ name, help, labelNames }) -> { inc(labels?) }`
- `histogram({ name, help, labelNames, buckets }) -> { observe(labels, value) }`
- `gauge({ name, help }) -> { inc(), dec() }`

Durations are seconds with fractional bucket bounds. Realtime passes an explicit `buckets` list (1 ms through 10 s) to every duration histogram. Forward `buckets` when adapting a registry so it records the intended distributions. For smooth rooms, use `svelte_realtime_smooth_ticks_late_total` for late ticks, `svelte_realtime_smooth_tick_dropped_debt_ticks_sum` for discarded deadlines, and `svelte_realtime_smooth_tick_overrun_backoffs_total` for backoff events. These series aggregate authoritative rooms on the worker without room, topic or tenant labels.

If you prefer `prom-client`, wire it the same way: `counter: ({ name, help, labelNames }) => new client.Counter({ name, help, labelNames, registers: [register] })`, and likewise for `Histogram` (forwarding `buckets`) and `Gauge`.

---

## Circuit breaker

Wrap a stream or RPC init function with a circuit breaker from `svelte-adapter-uws-extensions`. When the breaker is open, returns a fallback value or throws `SERVICE_UNAVAILABLE`.

```js
import { live } from 'svelte-realtime/server';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';

const dbBreaker = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 30000 });

export const items = live.stream('items',
  live.breaker({ breaker: dbBreaker, name: 'database', fallback: [] }, async (ctx) => {
    return db.items.list();
  })
);
```

When `live.validated(schema, handler)` is passed directly to `live.breaker`, the schema runs before admission. Invalid input returns `VALIDATION` with its issues, even when a fallback is configured. Valid input reaches the handler in its transformed form. `guard()` admits each operation, including recovery probes. A guard-based breaker counts unexpected throws and four `LiveError` codes as failures. These are `SERVICE_UNAVAILABLE`, `INTERNAL_ERROR`, `INTERNAL` and `LOCK_EXECUTION_TIMEOUT`. Other typed replies leave the failure count unchanged. Examples include application errors, capacity refusals, a lock waiter timing out and a peer answering `TIMEOUT` during `live.push`. If the caller disconnects first, a subsequent rejection or deadline is neutral.

When `guard()` returns a release function, a neutral reply returns the probe slot without a verdict. Without a release function, a guard that reports `isHealthy === true` at admission or settlement skips `failure()` on a neutral reply. Otherwise it records a failure so a probe can settle. Legacy `isOpen()` breakers still count handler failures.

Registration requires a callable `guard()` or `isOpen()`. Both APIs may provide `success()` and `failure(error)` callbacks. Without a fallback, an open breaker returns `SERVICE_UNAVAILABLE` with a retry message. The optional `name` appears only in operator events and is trimmed to 120 characters. One `breaker.open` event is emitted on the first refusal after registration or an admitted operation. `openObservedAt` is the epoch timestamp when this wrapper first observed that refusal.

`live.breaker` counts a connected caller's RPC still running at its [server deadline](docs/rpc-admission.md) as one failure, even if the handler never reads `ctx.abortSignal`. A later result leaves that verdict unchanged. A server timeout of zero disables this deadline.

An authorization predicate goes outside the breaker: `live.scoped(predicate, live.breaker(options, fn))`, and for a stream `live.stream('items', live.scoped(predicate, live.breaker(options, loader)))`, so a caller the predicate refuses never reaches the breaker in any state and never gets the fallback. Wrappers run in the order they are declared, so `live.breaker` throws [`REALTIME-ERR-BREAKER-AROUND-SCOPED`](docs/errors.md#realtime-err-breaker-around-scoped) at declaration when a `live.scoped` layer is anywhere in the wrapper chain of `fn`. A scoped function that `fn` calls from its own body is not part of that chain: its refusal reaches the breaker like any other error `fn` throws.

---

## Request correlation

Every live function receives `ctx.requestId` - a correlation label for the originating operation. WebSocket labels are client-chosen, can collide across connections, and can be reused on one connection; they are not authentication, authorization, or idempotency keys. Pair them with `ctx.connectionId` in logs and joins, and mint a separate server-generated identifier when uniqueness is required. WebSocket handlers also receive `ctx.connectionId`, which stays fixed for the life of the socket while concurrent RPCs each get their own request id. The id flows in three directions automatically:

- **From clients**: WebSocket clients tag every RPC envelope with a generated id. The realtime layer validates it as 1-128 printable ASCII characters, uses a fresh safe id if it is unusable, and exposes it on both `ctx.requestId` and the operation-scoped `ctx.platform.requestId`. HTTP request handlers honor `X-Request-ID` headers (and generate one if absent).
- **Through your handlers**: pass both connection and request ids downstream; an unambiguous tuple such as `JSON.stringify([ctx.connectionId, ctx.requestId])` keeps different connections separate.
- **Into background work**: the `svelte-adapter-uws-extensions` postgres tasks/jobs APIs persist `request_id` on every row. Pass it explicitly or pipe `ctx.platform` and the helpers extract it for you.
- **Back to clients on failure**: RPC error payloads echo the operation id as `requestId`, including errors inside batch responses.

```js
import { live } from 'svelte-realtime/server';
import { createTaskRunner } from 'svelte-adapter-uws-extensions/postgres/tasks';
import { createJobQueue } from 'svelte-adapter-uws-extensions/postgres/jobs';

const tasks = createTaskRunner(pgClient);
const jobs = createJobQueue(pgClient);
tasks.register('processOrder', ({ input }) => processOrder(input));

export const submitOrder = live(async (ctx, input) => {
  const correlationKey = JSON.stringify([ctx.connectionId, ctx.requestId]);
  const order = await tasks.run('processOrder', {
    input,
    requestId: correlationKey
  });

  // Explicit requestId overrides the platform fallback for downstream joins
  await jobs.enqueue('shipment-notice', { orderId: order.id }, {
    platform: ctx.platform, requestId: correlationKey
  });

  return order;
});
```

With the connection-qualified tuple persisted in both tables, this query correlates rows for debugging. It can still match multiple operations if a client reused an id; use a server-generated operation key for audit-grade uniqueness. Bind the same tuple as `$1`:

```sql
-- Trace one user request across the websocket -> task -> job pipeline
SELECT
  t.svti_tasks_id, t.name AS task_name, t.status, t.created_at AS task_created,
  j.svti_jobs_id,  j.queue,             j.attempts,
  t.request_id
FROM svti_tasks t
LEFT JOIN svti_jobs j ON j.request_id = t.request_id
WHERE t.request_id = $1
ORDER BY task_created;
```

Valid envelope ids pass opaquely after the printable-ASCII and 128-character bound. The bound prevents oversized or control-character labels; it does not establish who chose the label or make it unique. HTTP `X-Request-ID` headers are also caller input and need the same trust treatment.

If you also instrument with [Prometheus metrics](#prometheus-metrics), include `requestId` in your log fields rather than as a metric label - it's high-cardinality and would blow up your label space.

### Distributed tracing

When the adapter has an optional
[tracing provider](https://github.com/lanteanio/svelte-adapter-uws#distributed-tracing-with-platformtrace),
every live handler also receives `ctx.traceContext` and `ctx.trace`.
Realtime creates one `realtime.rpc` child span per RPC, including concurrent
calls on the same WebSocket, and the operation-scoped `ctx.platform` exposes
that same context:
<!-- doc-code: ambient names="live" -->
```js
export const submitOrder = live(async (ctx, input) => {
  return ctx.trace.run(
    "orders.persist",
    {
      kind: "internal",
      parent: ctx.traceContext,
      attributes: { "order.operation": "create" },
    },
    () => db.orders.create(input),
  );
});
```

The trace carrier is W3C `traceparent` plus optional `tracestate`. The
adapter validates ingress before realtime sees it. Redis/Postgres bus wrappers
carry it in internal transport fields, Postgres jobs/tasks persist it beside
the request id for retries and workers, and explicit enqueue/run context takes
precedence over the current Platform context. Application event payloads do not
receive trace fields.

Inbound webhook handlers extract the carrier before verification, transform,
and publish. Outbound deliveries inject the active child context as HTTP
headers; a failed delivery retains that context in its dead-letter record so a
later replay can continue the chain. With no configured adapter provider,
`ctx.traceContext` is `null`, `ctx.trace.enabled` is `false`, and realtime
takes the existing no-span path. Older custom Platforms without the trace
surface project both trace fields as `null`.

---

## Per-room alarms

A per-room alarm wakes the room once at a scheduled time, even if nobody is connected. Declare a stream (or room) with an `alarm` handler, then arm it imperatively from inside the room's handlers with `ctx.setAlarm(at)`:
<!-- doc-code: ambient names="live" -->
```js
export const currentDoc = live.stream('doc:current', loadDoc, {
  alarm: {
	// Stable across an RPC/export rename; stage before the first rename.
	id: 'document-archive',
    // Runs at the scheduled time with a fresh server ctx - even if every client
    // has disconnected. ctx.publish(event, data) targets this room.
    onAlarm: async (ctx) => {
      await archiveIfStale();
      ctx.publish('archived', { at: Date.now() });
    }
  }
});

// Inside any handler that runs with this room's ctx (the loader, a room action):
await ctx.setAlarm(Date.now() + 30 * 24 * 60 * 60 * 1000); // durable commit before return
const at = ctx.getAlarm(); // locally acknowledged timer, epoch-ms or null
await ctx.deleteAlarm();   // cancel the observed generation
```

Different from `live.cron` (which is recurring, schedule-based, and global): an alarm is **per-room**, **one-shot**, and set imperatively. The classic pattern is TTL-style cleanup - refresh the alarm on every write (`ctx.setAlarm(now + 30d)`); if it ever fires, the room has not been touched in 30 days, so clean it up. Exactly one pending alarm per room: `setAlarm` replaces the previous one, and a re-`setAlarm` inside `onAlarm` re-arms it. A long horizon is fine - a multi-week alarm is chased to its deadline in capped timer hops, so it fires when you asked, not ~24 days early (the `setTimeout` ceiling).

By default alarms are in-memory: they survive the room going idle within the process but not a restart. For durability across restarts and a single claim per scheduled attempt across a cluster, `configureAlarm({ store, leader })` plugs in a durable store + a leader gate (the same leader primitive cron uses). The owning instance still fires precisely via its in-memory timer; the elected leader also runs a recovery poll that sweeps the store for alarms an instance left behind when it restarted before its timer ran, and fires those. An atomic generation-checked claim prevents the two paths from starting the same attempt:

```js
// hooks.ws.js init - durable + cluster single-fire
import { configureAlarm } from 'svelte-realtime/server';
import { createAlarmStore } from 'svelte-adapter-uws-extensions/redis/alarm-store';
// or: import { createAlarmStore } from 'svelte-adapter-uws-extensions/postgres/alarm-store';

configureAlarm({
  store: createAlarmStore(client), // use a generation-aware store implementation
  leader: () => leader.isLeader(),  // the same leader primitive cron uses
  pollMs: 15000                     // recovery-poll cadence (optional, default 15s)
});
```

Await both scheduling and cancellation: storage failures and superseded writes reject their promises. `getAlarm()` reads the locally acknowledged timer. The [durable store contract](docs/durable-alarms.md) requires ordered generations and retained executions: failures remain inspectable for explicit retry, using `ctx.alarm.idempotencyKey` across attempts. Upgrade legacy stores and migrate rows together with the runtime. The alarm fires with a server context (no `ctx.ws`, no `ctx.user`) - load any state you need inside `onAlarm`. Its persisted tenant scope restores `ctx.tenantId` and every scoped helper without calling the tenant resolver with a missing user. Requires `setCronPlatform(platform)` to be wired (the same capture cron uses).

Give every durable alarm a stable `alarm.id` before renaming its stream RPC path; [renaming an alarmed stream](docs/durable-alarms.md#renaming-an-alarmed-stream) covers the rollout.

A durable alarm can fire late - a restart-recovered alarm arbitrarily so. Inside `onAlarm`, `ctx.alarm` says exactly how the fire happened: `{ at, firedAt, lateMs, recovered, generation, attempt, idempotencyKey }` - the deadline, execution time, lateness, recovery origin, and durable retry identity. An early timer waits until the wall clock reaches `at`. Each worker checks for wall-clock steps once a second while it has pending alarms and adjusts local timers, including timers installed while the clock was set back. If the clock moves back below `at` during a durable claim, `firedAt` uses the time when the worker observed the alarm was due. In-memory alarms use null generation/key and attempt one; durable attempts share the key described in the [store contract](docs/durable-alarms.md). For handlers where a late fire would be wrong rather than merely delayed (an auction close, a game round end), declare a misfire threshold and stale fires are skipped declaratively - the alarm is consumed, never run:
<!-- doc-code: ambient names="live" -->
```js
export const currentAuction = live.stream('auction:current', loadAuction, {
  alarm: {
	id: 'auction-close',
    onAlarm: async (ctx) => {
      // ctx.alarm.lateMs is available here for finer-grained decisions
      await closeAuction(ctx);
    },
    misfireMs: 60000 // fired more than 60s past its deadline -> skip, don't close a long-dead auction
  }
});
```

The default (no `misfireMs`) keeps fire-when-late, which is right for TTL cleanup and reminders - late is still useful.

## Cron scheduling

Use `live.cron()` to run server-side functions on a schedule and publish results to a topic.

```js
import { live } from 'svelte-realtime/server';

export const refreshStats = live.cron('*/5 * * * *', 'stats', async () => {
  return { users: await db.users.count(), orders: await db.orders.todayCount() };
});
```

The cron function publishes its return value as a `set` event on the given topic. Pair it with a `merge: 'set'` stream:
<!-- doc-code: ambient names="live" -->
```js
export const stats = live.stream('stats', async (ctx) => {
  return db.stats();
}, { merge: 'set' });
```

The function receives a `ctx` object with `publish`, `throttle`, `debounce`, and `signal` - the same helpers available in RPC handlers (minus `user` and `ws`, since cron runs outside a connection). Use `ctx.publish` for fine-grained control, e.g. publishing individual `created`/`deleted` events on a crud stream:
<!-- doc-code: ambient names="live" -->
```js
export const cleanup = live.cron('0 * * * *', 'boards', async (ctx) => {
  const stale = await listStaleBoards();
  for (const board of stale) {
    await deleteBoard(board.board_id);
    ctx.publish('boards', 'deleted', { board_id: board.board_id });
  }
  // returning undefined skips the automatic 'set' publish
});
```

If the function returns a value, it is published as a `set` event (same as before). If it returns `undefined`, no automatic publish happens - this lets you use `ctx.publish` exclusively without an unwanted `set` event overwriting your crud updates.

Cron expressions use 5 fields (`minute hour day month weekday`) or 6 with a leading `second`. Supported syntax: `*`, values, ranges (`9-17`), lists (`0,15,30`), and steps (`*/5`). Automatic ticks align to wall-clock minute/second boundaries and evaluate each absolute slot at most once per registration. After a pause, only the current minute and second are evaluated; missed slots are not replayed. A backward clock adjustment does not repeat already evaluated slots. Jobs already running are skipped, and cluster leadership still requires the configuration below.

### Wiring the platform

Cron registers at module load but the tick can only publish once a `platform` reference has been captured. With `svelte-adapter-uws >= 0.5.0-next.15`, wire it from the new `init({ platform })` hook so the tick is ready from boot:

```js
export { unsubscribe } from 'svelte-realtime/server';
// src/hooks.ws.js
import { setCronPlatform, pushHooks, message } from 'svelte-realtime/server';

// Keep the application's authenticated upgrade hook alongside these exports.
export { message };
export const open = pushHooks.open;
export const close = pushHooks.close;

export function init({ platform }) {
  setCronPlatform(platform);
}
```

On older adapters (`open(ws, platform)` is the only available hand-off point), call `setCronPlatform(platform)` from `open` instead. Cron ticks fired before the first connection log a single deduped warning and become no-ops.

### Cluster mode

Each worker process runs its own cron tick. In a single-process deployment that's exactly what you want. In a clustered deployment - whether `CLUSTER_MODE=reuseport` on Linux (N kernel workers per replica), acceptor mode on Windows / macOS (N internal workers per process), or N Docker replicas, or any combination - every worker fires every job in parallel by default. For "send the daily summary at 9am" jobs, that's almost certainly wrong.

Wire a cluster-wide leader gate via `configureCron({ leader, bus })` (or via the higher-level `realtime({ bus, leader })` factory described in [Redis multi-instance](#redis-multi-instance) - same outcome, one fewer wiring step). The canonical leader implementation lives in `svelte-adapter-uws-extensions/redis/leader` (Redis SETNX lease) and the canonical bus is `svelte-adapter-uws-extensions/redis/pubsub`:

```js
// src/hooks.ws.js (clustered, with extensions)
import { setCronPlatform, configureCron } from 'svelte-realtime/server';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';

import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
const redis = createRedisClient();

const leader = createLeader(redis); // instanceId defaults to a random hex; override for diagnostics
const bus = createPubSubBus(redis);

export async function init({ platform }) {
  await bus.activate(platform);
  setCronPlatform(platform);
  configureCron({ leader: leader.isLeader, bus });
}

export async function shutdown() {
  // Best-effort lease release so a sibling can take over within renewMs
  // (default 10s) instead of waiting for the full lease to expire.
  await leader.stop();
  await bus.deactivate();
}
```

Behavior with a leader configured:
- Only the worker whose `leader()` returns `true` proceeds with the tick. All other workers exit early and increment a `cron{status:'not-leader'}` metric.
- A throwing `leader()` is fail-closed: this worker skips the tick and logs in dev. Better to miss a tick than to double-fire because the leader-election machinery is broken.
- Single-flight, single-fire semantics still apply per cron path within the elected worker.

#### Why also pass `bus`?

With only `leader` configured, the elected worker's cron publishes still go to uWS subscribers on that worker's process only. Subscribers connected to non-leader instances see nothing - because no other worker independently produced the publish. Wiring `bus` routes every cron fire through `bus.wrap(platform)` so the leader's publishes relay over the bus's pubsub channel and reach every cluster instance. This applies to both the `return value` auto-publish and the cron handler's own `ctx.publish(...)`.

`bus` is the extensions-package pubsub bus (`redis/pubsub` for the broadcast channel, `redis/sharded-pubsub` for per-shard channels at scale). Realtime uses `bus.wrap(platform)` for ordinary publications. A bus must expose `relayCoalesced` on its wrapped platform to carry coalesced values across processes. Without that hook, native coalesced relay covers sibling workers of the same adapter cluster. The native worker adapter queues single publishes with coalesced writes in call order. A later `publishBatched` can arrive first because batched relay uses a separate path. A coalesced value sent through native fallback after a bus refuses it can likewise arrive before older values still queued on that bus. Coalescing chooses the latest arrival for a key within each subscriber's pending queue. If application state requires an ordering guarantee across relay paths, carry a revision in each update and reconcile from the authoritative snapshot.

Setting `leader` without `bus` emits a single dev warning at `configureCron` time, since cluster intent without cluster fan-out is almost always a misconfig. Production deployments don't see the warning (it's `_IS_DEV`-gated like the rest of the cron diagnostics), so suppress is via fixing the wiring rather than via a config flag.

Without a leader configured (the default), every worker fires every job. svelte-realtime stays cluster-agnostic by design; the cluster transport (Redis or otherwise) is the extensions package's domain.

---

## Feature flags

Use `live.flag()` to declare a server-controlled value that every client reads as a readable store. A flag is a thin wrapper over `live.stream`: it declares a `merge: 'set'` topic carrying the value, and `.set(value)` pushes a new value to every subscriber.

```js
// src/live/flags.js
import { live } from 'svelte-realtime/server';

export const maintenance = live.flag('flag:maintenance', false);
```

Flip it from any handler - the `.set(value)` call publishes through the framework-owned platform, so the new value reaches every local subscriber and relays across the cluster when a bus is wired:
<!-- doc-code: ambient names="live" -->
```js
export const toggleMaintenance = live(async (ctx, on) => {
  maintenance.set(on);
});
```

On the client, the flag is a readable store carrying the current value:

```svelte
<script>
  import { maintenance } from '$live/flags';
</script>

{#if maintenance.current}
  <Banner>Down for maintenance</Banner>
{/if}
```

`.set(value)` requires that the platform has been captured (`realtime().init`, `setCronPlatform`, or `_activateDerived` from your `hooks.ws.js` `init({ platform })` hook) - the same wiring cron and the top-level `publish()` helper need. Read the current value on the server with `.get()`.

Flags are cluster-consistent by default. A single-entry shared replay buffer is enabled automatically, so a `.set()` on any replica writes the cluster-shared buffer, and a client that connects fresh - to any replica, including one that never set the flag locally - is served the cluster-latest value on connect. Already-subscribed clients stay in sync wherever they connected, because `.set()` relays the update across the cluster. Pass a custom `replay` object (for example `{ replay: { size: 5 } }`) to size the buffer, or `{ replay: false }` to opt out - a single-process app loses nothing by opting out, since the locally cached value is authoritative in one process.

On every running replica an internal watcher keeps the cached value behind `.get()` fresh from boot. The watcher is installed when the registry module loads - the same moment `live.effect` watchers become active - so it does not wait for the flag module's first local import or subscribe: an inbound `set` relayed from any replica updates the cached value within a tick, and synchronous `.get()` reflects the cluster-latest value on any running instance. For a strict read on a replica that booted after the last `set` and has not yet received any inbound `set` - reading a flag the moment a replica comes up, before it has observed any traffic - use the asynchronous `getLatest()`, which reads the shared buffer directly:

```js
const on = await maintenance.getLatest();
```

---

## Derived streams

Each derived instance normally runs one recomputation at a time. Source changes during a
computation invalidate its result and schedule one fresh computation of the latest
state. Debounced streams also discard stale results while the next timer is
waiting. Closing the last dynamic subscriber or replacing its module discards
pending results.

After 30 seconds a pending recomputation releases its slot and reports
`TIMEOUT` to `onError('derived', error, { kind, path })`. A waiting update can
then start. The original query keeps running and can still supply its result
if nothing has invalidated it. To discard late results, set an explicit
deadline, for example `live.derived(['orders'], recount, { timeoutMs: 5000 })`.
Use an integer from 100 to 2147483647 ms or `Infinity` to wait indefinitely.
This option applies to background recomputations only.

At most two unresolved calls can overlap per output. If both stall, the
latest update waits until one settles. Set a deadline on the database or
remote call itself so it can release its resources.

```js
import { live } from 'svelte-realtime/server';

export const dashboardStats = live.derived(
  ['orders', 'inventory', 'users'],
  async () => {
    return {
      totalOrders: await db.orders.count(),
      lowStock: await db.inventory.lowStockCount(),
      activeUsers: await db.users.activeCount()
    };
  },
  { debounce: 500 }
);
```

On the client, derived streams work like regular streams:

```svelte
<script>
  import { dashboardStats } from '$live/dashboard';
</script>

<p>Orders: {dashboardStats.current?.totalOrders}</p>
```

### Dynamic derived streams

When source topics depend on runtime arguments (e.g., an org ID, a room ID), pass a source factory function instead of a static array. The factory receives the same args the client passes at subscribe time:
<!-- doc-code: ambient names="live" -->
```js
export const orgStats = live.derived(
  (orgId) => [`memberships:${orgId}`, `emails:${orgId}`, `audit:${orgId}`],
  async (ctx, orgId) => {
    const [members, emails, auditCount] = await Promise.all([
      db.query('SELECT count(*) FROM memberships WHERE org_id = $1', [orgId]),
      db.query('SELECT count(*) FROM emails WHERE org_id = $1', [orgId]),
      db.query('SELECT count(*) FROM audit_log WHERE org_id = $1', [orgId])
    ]);
    return { members, emails, auditCount };
  },
  { debounce: 100 }
);
```

On the client, dynamic derived streams are called like functions:

```svelte
<script>
  import { orgStats } from '$live/dashboard';
  let { orgId } = $props();
</script>

<p>Members: {orgStats.current(orgId)?.members}</p>
```

Dynamic instances are isolated by authenticated identity, tenant, and arguments. Anonymous connections each get their own instance. Instances are created when the first subscriber connects and cleaned up when the last subscriber disconnects. Recomputations use the current user data of an active subscriber, and discard pending results when that subscriber leaves. The shared recomputation context has `ctx.ws === null`; scope callbacks receive the actual subscribing socket.

Use `scopeKey(ctx, ...args)` to define an explicit sharing boundary. It must be deterministic and synchronously return a string or finite number. Callers with the same scope and arguments share every update, so the key must include all permissions that affect the result. For example, sessions of the same user with different roles can use `scopeKey: (ctx) => JSON.stringify([ctx.user.id, ctx.user.role])`. Only use an organization-wide key when every member is authorized to receive the same output. Continue to check authorization in the compute function.

The scope and tenant are checked again before each computation and delivery. Scope callbacks use current session data and platform clock, random and hybrid-clock sources, including when those sources are replaced. A connection whose scope changes is unsubscribed from its old output and receives `FORBIDDEN` in its stream error store; resubscribe to receive its new view. Output topics are opaque framework identifiers; their format is not a public API.

### Activation

Call `_activateDerived(platform)` in your `open` hook to enable derived stream listeners:

```js
import { _activateDerived } from 'svelte-realtime/server';

export function open(ws, { platform }) {
  _activateDerived(platform);
}
```

Without this call, derived streams will still serve their initial SSR data but will never receive live updates. In dev mode, a console warning is emitted when a client subscribes to a derived stream and `_activateDerived` has not been called.

Dynamic derived compute functions receive `ctx.user` from the subscribing client, so auth checks like `if (orgId !== ctx.user.organization_id) throw new LiveError("FORBIDDEN")` work the same as they do in regular stream handlers.

| Option | Default | Description |
|---|---|---|
| `merge` | `'set'` | Merge strategy for the derived topic |
| `debounce` | `0` | Debounce recomputation by this many milliseconds |

---

## Effects

Server-side reactive side effects that fire when source topics publish. Fire-and-forget - no topic, no client subscription.

```js
// src/live/notifications.js
import { live } from 'svelte-realtime/server';

export const orderNotifications = live.effect(['orders'], async (event, data, platform) => {
  if (event === 'created') {
    await email.send(data.userEmail, 'Order confirmed', templates.orderConfirm(data));
  }
});
```

Effects are server-only. They fire whenever a matching topic publishes and cannot be subscribed to from the client.

Each effect runs at most `maxConcurrent` calls at once (default 32) and queues at most `maxQueued` more (default 10000) in publish order, so a stalled handler cannot pile up unbounded work. A publish that finds both full is the effect's overflow, set by `overflow`:

- `'reject'` (default): that call is skipped. The first skip of an overflow episode reaches `onError('effect', err)` as a `LiveError` with code `OVERLOADED` and emits a `reactive.effect.overflow` event, and the episode ends once the queue is back to half of `maxQueued`; every skip counts in `svelte_realtime_background_total{kind="effect",result="rejected"}`.
- `'coalesce'`: the new call replaces the newest waiting one, for effects where only the latest event matters (a cache refresh, a recount).

A call still pending `timeoutMs` after it started (default 30000) gives its slot back, so a handler that never settles cannot stall the effect for good; the handler keeps running, its late result is ignored (a late rejection is still reported through `onError`), and the release reaches `onError('effect', err)` with code `TIMEOUT`. A released call no longer holds a slot, so the next call runs alongside it: past its deadline `maxConcurrent: 1` is no longer a mutex. Pass `timeoutMs: Infinity` to an effect whose calls must never overlap. Released calls count against a total of twice `maxConcurrent` calls alive: the effect starts a new call only while fewer than that are running, so an effect whose calls never settle stops starting calls until one settles. That shows as rising `svelte_realtime_background_queued` and `svelte_realtime_background_oldest_age_seconds` for `kind="effect"`, and as `OVERLOADED` rejections once `maxQueued` calls wait.

Pass `Infinity` to lift a limit or the deadline, for example `live.effect(['orders'], sendReceipt, { maxConcurrent: 4, maxQueued: 500 })`.

All tenants using the same effect share its queue and running slots. There
is no per-tenant reservation. Each outbound webhook has its own queue and
concurrency limit, independent of effects.

---

## Aggregates

Real-time incremental aggregations. Reducers run on each event, maintaining O(1) state.

```js
// src/live/stats.js
import { live } from 'svelte-realtime/server';

export const orderStats = live.aggregate('orders', {
  count: { init: () => 0, reduce: (acc, event) => event === 'created' ? acc + 1 : acc },
  total: { init: () => 0, reduce: (acc, event, data) => event === 'created' ? acc + data.amount : acc },
  avg: { compute: (state) => state.count > 0 ? state.total / state.count : 0 }
}, { topic: 'order-stats' });
```

The aggregate publishes its state to the output topic on every event. Clients subscribe to the output topic as a regular stream.

### Time windows

Pass a `windows` option to maintain one state slice per declared window with its own output topic. Three window types:

- **`lifetime`** - never resets. Equivalent to a single-state aggregate, exposed as a named output for symmetry.
- **`tumbling`** - boundary-anchored. `period: 'minute' | 'hour' | 'daily' | 'monthly'` resets at the configured `tz`'s natural boundary; `durationMs + anchor` resets at fixed intervals from a custom epoch (`anchor` is epoch milliseconds; for a `Date`, pass `date.getTime()`). On boundary cross, the closing window publishes one final pre-reset state, then state is `init()`-cleared for the new window. A `period` follows the local calendar in `tz`: across a daylight saving change a day lasts 23 or 25 hours, an hour the clocks skip has no window and an hour they repeat is one window. Boundaries follow the exact wall clock, and from 50 ms before a boundary each event checks it, so an event that arrives after the boundary lands in the new window even when the boundary timer runs late (unless the event loop was blocked through those 50 ms), and an app that names the current window from `Date.now()` agrees with the aggregate about which window an event belongs to. When an aggregate is fed by another aggregate's tumbling window, directly or through other aggregates, a closing state counts toward the downstream window that holds its boundary: the upstream window closes first at a boundary they share, whichever timer fires first. An aggregate in between that has a `debounce` passes the state on after that delay.
- **`sliding`** - hop-window. `durationMs + slideMs` partitions state into `ceil(durationMs / slideMs)` hop buckets. Each event reduces into the current hop; on each slide tick, drop the oldest bucket and start a new one. Slides that leave the combined value unchanged publish nothing. Reducers MUST provide a `combine(...buckets)` field so cross-bucket state can be recomputed.

```js
import { live, combineCounts } from 'svelte-realtime/server';

export const trending = live.aggregate('events:view', {
  counts: {
    init: () => ({}),
    reduce: (acc, event, data) => event === 'viewed'
      ? { ...acc, [data.itemId]: (acc[data.itemId] ?? 0) + 1 }
      : acc,
    combine: combineCounts
  },
  top: {
    compute: (state) => Object.entries(state.counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([itemId, count]) => ({ itemId, count }))
  }
}, {
  topic: 'events:view:topk',
  windows: {
    last10min: { type: 'sliding',  durationMs: 600_000, slideMs: 30_000 },
    today:     { type: 'tumbling', period: 'daily',   tz: 'UTC' },
    thisMonth: { type: 'tumbling', period: 'monthly', tz: 'UTC' },
    lifetime:  { type: 'lifetime' }
  }
});
```

Output topics: `events:view:topk:last10min`, `events:view:topk:today`, `events:view:topk:thisMonth`, `events:view:topk:lifetime`. The client export becomes a namespace object keyed by window name. For personal reducer data, declare `forget: 'reset'`. Every `live.forget()` then discards the entire aggregate across all users and windows, cancels pending debounced output and snapshot hydration, and publishes the clean initial value even below the contributor threshold. A reset applies to the whole aggregate whatever `tenantId` the erasure names, and it is local to the worker that runs it. Each reset advances the aggregate's noise generation. All replicas must share a generation store and apply the same issued erasure token. Reducer `init()` must return non-personal, serializable data without class prototypes, functions or shared memory; isolated copies prevent reducers from mutating shared seeds. For non-personal counters and statistics, `forget: 'retain'` declares that all reducer state, snapshots and outputs contain no personal data: erasure clears the framework's contributor cohorts whole (a contributor id need not be the userId, so the forgotten user's entry cannot be singled out) and preserves those values, hydration and timers. The cohorts are not tenant-scoped, so a `live.forget` naming any `tenantId` clears every tenant's cohorts, and a thresholded output holds its last value until k contributors return. The library cannot verify this application guarantee. Without either policy, or if initialization or reset publication fails, erasure reports `FORGET_INCOMPLETE`; fix the failure and retry. The legacy `aggregateCohorts` result counts reset state holders. Applications must erase durable snapshots and source rows through their store and coordinate erasure on every worker before restoring them. Previously delivered browser data and application-owned replay or history caches require application cleanup.

```svelte
<script>
  import { trending } from '$live/topk';
</script>

<h2>Last 10 min</h2>
<ul>{#each trending.last10min.current?.top ?? [] as row}<li>{row.itemId}: {row.count}</li>{/each}</ul>

<h2>Today</h2>
<ul>{#each trending.today.current?.top ?? [] as row}<li>{row.itemId}: {row.count}</li>{/each}</ul>
```

<a id="privacy-k-anonymity-and-differential-privacy"></a>
#### Privacy: cohort suppression and keyed noise

The `privacy` option controls publication through a contributor threshold and statistical perturbation. These controls do not establish a differential privacy guarantee. Choose their behavior with `strategy`:

- **k-anonymity** (`'suppress'` / `'hybrid'`) - the aggregate is not published until at least `k` DISTINCT contributors have fed the window, counted via `contributor(data)`. Below the threshold the last published value is held; it is never replaced with `null` or a marker, because "the cohort just dropped below k" is itself the signal k-anonymity exists to hide. A fresh subscribe also sees the held value, never the live below-k aggregate.
- **keyed noise** (`'perturb'` / `'hybrid'`) adds zero-mean Laplace or Gaussian noise to selected numeric fields. HMAC-SHA256 derives the draws from the operator's `realtime({ privacySecret })` and the topic, window and reset generation; the reserved tenant seed slot is currently empty. Replicas sharing that secret and generation emit identical draws, so subscribers cannot average independent replica noise (averaging across releases is covered by the statistical contract below). Public inputs alone cannot reproduce the draws. A noise strategy refuses to publish without the secret; threshold-only (`'suppress'`) aggregates need no secret.
<!-- doc-code: ambient names="live" -->
```js
export const salaryByDept = live.aggregate('salary:reported', {
  avg: { init: () => ({ sum: 0, n: 0 }), reduce: (s, e, d) => ({ sum: s.sum + d.amount, n: s.n + 1 }), compute: (s) => s.n ? s.sum / s.n : 0 }
}, {
  topic: 'salary:by-dept',
  privacy: {
    strategy: 'hybrid',          // k-anon AND noise (the default)
    k: 5,                        // hold until >= 5 distinct contributors
    epsilon: 1.0,                // smaller epsilon = more noise; not a budget
    contributor: (d) => d.userId // who fed this event (for the k-anon cohort)
  }
});
```

Defaults: `k: 5`, `epsilon: 1.0`, `delta: 1e-5` (Gaussian), `sensitivity: 1`, `noise: 'laplace'`, `strategy: 'hybrid'`. `suppress` and `hybrid` require `contributor`; `perturb` is noise-only. Restrict noise to specific fields with `fields: ['avg']` (default: all numeric fields). Works across single-state and `lifetime` / `tumbling` / `sliding` windows (each window has its own cohort; a fresh window draws fresh noise; sliding counts the distinct-contributor union across active buckets). Default off - aggregates without `privacy` are unchanged.

**Statistical contract.** Noise is constant within each window, so differences between updates reveal exact aggregate changes. Single-state and lifetime aggregates reuse the offset until an erasure reset. Resets change a worker-local generation on stand-alone workers. Clustered deployments require `realtime({ aggregateGenerationStore })`, with one store-issued token for every worker and retry. Cluster coordination issues it automatically. For application-managed delivery pass the same `aggregateErasure` to each worker-scoped call. Production warns once when a reset aggregate uses local generations and the deployment exposes no cluster signal. See the [generation store contract](docs/aggregate-generations.md) for bootstrap, ordering and durable storage requirements. One known true value reveals that offset and removes it from past and future releases of the corresponding field in that window and generation. A sliding window draws fresh noise on each slide that changes its value and keeps the offset (publishing nothing) on a slide that does not, so an idle window cannot be averaged; a subscriber watching continuously still learns each bucket's exact change, links the releases around every changing slide, and can average those independent draws away over many slides. Contributions are not clipped and releases have no composition accountant; `epsilon`, `delta` and `sensitivity` set the noise scale rather than enforce a privacy budget. Use this for thresholded or perturbed statistics, not for releasing sensitive data under a differential privacy guarantee. A snapshot restores reducer state; the contributor threshold is rebuilt from live events, so a restored value remains held until `k` distinct contributors arrive again.

#### Built-in `combine` helpers

For the common reducer shapes:

| Helper            | Reducer state shape          |
|-------------------|------------------------------|
| `combineSum`      | `number`                     |
| `combineMax`      | `number`                     |
| `combineMin`      | `number`                     |
| `combineCounts`   | `Record<string, number>`     |
| `combineMerge`    | `Record<string, any>` (last-write-wins per key) |

Hand-roll your own `combine(...buckets)` for non-trivial reducers (top-K, percentile sketches, custom shapes).

#### Per-window snapshots

The single `snapshot` option only restores the single-state form. For windowed aggregates, pass `snapshots` keyed by window name - each restores one window's state on registration in parallel:

```js
const aggregateOptions = {
  topic: 'events:view:topk',
  snapshots: {
    today:    () => db.query('select counts_json from topk_daily where day = today()').then(r => r[0]?.counts_json ?? {}),
    lifetime: () => db.query('select counts_json from topk_lifetime').then(r => r[0]?.counts_json ?? {})
  },
  windows: { /* ... */ }
};
```

Sliding windows are not snapshot-restorable - their bucket boundaries are tied to wall-clock time and would not survive a restart coherently. Pass tumbling and lifetime here.

#### Cluster mode

Ordinary aggregate outputs relay by default, including to workers that follow only the output. Use `relayOutput: false` only when every serving worker folds the same ordered source events from equivalent starting state. Those workers publish only to local subscribers and watchers. Slides that leave the combined value unchanged publish nothing. See [aggregate cluster delivery](docs/0.6-upgrade.md#aggregate-cluster-delivery) for snapshot and rollout requirements.

#### Capacity bound

`MAX_AGGREGATE_BUCKETS` (default 1000) caps a single sliding window's hop-bucket count. A 10-hour sliding window with 1-minute slides allocates 600 buckets - well under the cap. Misconfigurations like a 1ms slide on a 1s window (1000 buckets) are caught at registration with a clear error pointing at the relevant window name.

---

## Gates

Conditional stream activation. The server checks authorization first, then evaluates stacked gates from the outermost in until one denies or every gate passes. Gates also work in `live.stream` and `live.derived` loaders and in the data-stream `init` of rooms and multiplayer. On the client, `.when()` manages the subscription lifecycle. See [server gate and wrapper composition](docs/stream-gates.md) for declaration order and supported forms. Wrapping a stream in `live.gate`, `live.scoped`, `pipe`, or `live.breaker` preserves its `invalidateOn` reload sources, `classOfService` admission rule and `coalesceBy` delivery key; wrapped flags still seed a fresh subscription from replay when available, wrapped derived streams retain their debounce interval, and wrapped aggregates keep reducing source events.

```js
// src/live/beta.js
import { live } from 'svelte-realtime/server';

export const betaFeed = live.gate(
  (ctx) => ctx.user?.flags?.includes('beta'),
  live.stream('beta-feed', async (ctx) => db.betaFeed.latest(50), { merge: 'latest' })
);
```

```svelte
<script>
  import { betaFeed } from '$live/beta';

  import { writable } from 'svelte/store';

  const tabActive = writable(true);
  const feed = betaFeed.when(tabActive);
</script>

{#if feed.current}
  {#each feed.current as item (item.id)}
    <p>{item.title}</p>
  {/each}
{/if}
```

When the predicate returns false, the server responds with a graceful no-op (no error, no subscription). The client store holds `null`. `.when()` accepts a boolean, a Svelte store, or a getter function. When given a store, it subscribes/unsubscribes reactively as the value changes. Getter functions are evaluated once at subscribe time; for reactivity with Svelte 5 `$state`, wrap in `$derived` or pass a store.

---

## Pipes

Composable server-side stream transforms for initial data. Fixed-source `live.derived()` also applies context-free pipes (`pipe.sort`, `pipe.limit`, `pipe.join`) to shared recomputes, and rejects `pipe.filter()` (always treated as per-subscriber `(ctx, item)`) and ctx-taking custom transforms. Use the stream's `transform` option for live publish projection. When using the Vite plugin, inline the wrapped stream declaration in its exported initializer so the plugin can generate its subscription stub.

```js
// src/live/notifications.js
import { live, pipe } from 'svelte-realtime/server';

export const myNotifications = pipe(
  live.stream((ctx) => `notifications:${ctx.user.id}`, async (ctx) => {
    return db.notifications.forUser(ctx.user.id);
  }, { merge: 'crud', key: 'id' }),

  pipe.filter((ctx, item) => !item.dismissed),
  pipe.sort('createdAt', 'desc'),
  pipe.limit(20),
  pipe.join('authorId', async (id) => db.users.getName(id), 'authorName')
);
```

| Transform | Initial data | Live events |
|-----------|-------------|-------------|
| `pipe.filter(predicate)` | Filters the array (per-subscriber) | Initial data only |
| `pipe.sort(field, dir)` | Sorts the array | Initial data & fixed `live.derived` |
| `pipe.limit(n)` | Slices to N items | Initial data & fixed `live.derived` |
| `pipe.join(field, resolver, as)` | Enriches each item | Initial data & fixed `live.derived` |

Piped functions preserve all stream metadata. The client receives already-transformed data.

---

## Binary RPC

Use `live.binary()` to send raw binary data (file uploads, images, protobuf) over WebSocket without base64 encoding.

```js
// src/live/upload.js
import { live } from 'svelte-realtime/server';

export const uploadAvatar = live.binary(async (ctx, buffer, filename) => {
  await storage.put(`avatars/${ctx.user.id}/${filename}`, buffer);
  return { url: `/avatars/${ctx.user.id}/${filename}` };
}, { maxSize: 5 * 1024 * 1024 }); // reject payloads over 5MB (default: 10MB)
```

```svelte
<script>
  import { uploadAvatar } from '$live/upload';

  async function handleFile(e) {
    const file = e.target.files[0];
    const buffer = await file.arrayBuffer();
    const { url } = await uploadAvatar(buffer, file.name);
  }
</script>

<input type="file" accept="image/*" onchange={handleFile} />
```

The wire format uses a compact binary frame: `0x00` marker byte + uint16 BE header length + JSON header + raw binary payload. This avoids base64 overhead entirely.

---

## Streaming uploads

Use `live.upload()` when `live.binary()`'s atomic-one-frame contract starts to hurt - multi-megabyte files, slow connections, anywhere you want progress, cancellation, and bounded server memory. The handler consumes an async-iterable of chunks, returns a JSON-serialisable result when done, and gets an `AbortSignal` that fires on client cancel, WS disconnect, or capacity-cap rejection.

```js
// src/live/uploads.js
import { live, LiveError } from 'svelte-realtime/server';
import { open } from 'node:fs/promises';

export const avatar = live.upload(async (ctx, name, mime) => {
  if (!ctx.user) throw new LiveError('UNAUTHENTICATED');

  const sink = await open(`/var/uploads/${ctx.user.id}/${name}`, 'w');
  let bytes = 0;
  try {
    for await (const chunk of ctx.stream) {
      ctx.abortSignal.throwIfAborted();
      await sink.write(chunk);
      bytes += chunk.byteLength;
    }
    return { url: `/uploads/${ctx.user.id}/${name}`, bytes, mime };
  } finally {
    await sink.close();
  }
}, {
  maxSize: 50 * 1024 * 1024,         // hard cap per upload (default 100MB)
  maxConcurrentPerSession: 2,         // protect a node from one chatty client (default 4)
  maxConcurrentPerTenant: 20,         // per ctx.tenantId across sessions (default 100)
  maxBufferedChunks: 64,              // receiver window - the client pauses while this many chunks wait (default 64)
  reauthEvery: 5 * 1024 * 1024,       // re-run module guards every 5 MB received (default unset)
  diagnostics: true                   // debug upload.stream.started / .ended events (default false)
});
```

The handler signature is `(ctx, ...args)` like a regular RPC. `ctx` carries the usual fields plus these upload fields:

- `ctx.stream` - `AsyncIterable<Uint8Array>` yielding chunks in arrival order.
- `ctx.abortSignal` - `AbortSignal` that aborts on client cancel, WS disconnect, `maxSize` exceeded, a sender exceeding its `maxBufferedChunks` credit, or a `reauthEvery` rejection. Wire cleanup and cancellable work to it.
- `ctx.signal` - deprecated alias for `ctx.abortSignal`, retained during 0.x. It replaces the point-to-point `ctx.signal(userId, event, data)` method inside upload handlers. Send point-to-point events from a regular `live()` handler.
- `ctx.upload` - `{ id }` for log correlation.

Guards and global middleware run once before the first chunk is consumed. An unauthorised client never reaches the upload handler. For long uploads where the user's session can be revoked mid-stream (token expiry, explicit logout, role downgrade), pass `reauthEvery: <bytes>`. The module guard is re-run against the live `ctx` every N bytes received past the last re-auth; on rejection the upload aborts with the error code (`UNAUTHENTICATED` / `FORBIDDEN`) and the consumer observes `ctx.abortSignal.aborted`. Default is unset (legacy single-check behavior at chunk-0). Reauth runs as a fire-and-forget task off the chunk-receive path so the receive loop stays sync; concurrent reauths on the same upload are coalesced. EOF and a successful response wait for required pending checks; a denial prevents completion. Chunks already delivered to application code and application side effects are not rolled back. Limits beyond the session span sessions and upload endpoints: each authenticated user (the `ctx.user` id, within its tenant) may have at most `maxConcurrentPerUser` uploads admitted (default 16), the process admits at most `maxConcurrentTotal` uploads (default 1,000) and holds at most `maxBufferedBytesTotal` unread bytes (default 1 GiB), and each tenant (`ctx.tenantId`) at most `maxConcurrentPerTenant` uploads (default 100) and `maxBufferedBytesPerTenant` unread bytes (default 256 MiB). One user opening an upload on every tab or device therefore cannot take the slots others need. An anonymous upload is charged to its connection, because a connection is the only boundary it carries; bound anonymous clients across connections with the adapter's connection limits, or require sign-in for uploads. Without a tenant resolver the tenant limits do not apply; with one, uploads it leaves unscoped share one tenant's quota. An upload holds its slot, in its session's count too, until it has ended and its handler has returned, so a handler that ignores `ctx.abortSignal` keeps occupying it and cancelling and restarting cannot exceed `maxConcurrentPerSession`. A start over a concurrency limit gets `TOO_MANY_UPLOADS`; a chunk that would pass a byte limit fails its upload with `OVERLOADED`, as does a start whose chunks queued during authorization would pass one. Chunks a handler is already waiting for are never buffered. Each endpoint's own options decide whether it admits a new upload; pass `Infinity` to lift a limit.

Upload quotas bound concurrency and queued bytes. The library imposes no idle or total upload deadline. An idle sender can hold a slot until completion, cancellation or disconnect, and the handler must return to release the slot. Apply application deadlines where needed. While authorization is pending, uploads share a separate 64 MiB staging allowance across the process. That allowance has no per-tenant reservation.

### Client

The Vite plugin generates a client stub for every `live.upload()` export in `src/live/`, so usage looks like a normal RPC import:

```svelte
<script>
  import { avatar } from '$live/uploads';

  let uploading = $state(false);
  let percent = $state(0);
  let pendingHandle = $state(null);

  async function upload(file) {
    uploading = true;
    percent = 0;

    const handle = avatar(file, file.name, file.type);
    pendingHandle = handle;
    handle.on('progress', (p) => { percent = (p.percent ?? 0) * 100; });

    try {
      const result = await handle;
      console.log('uploaded:', result);
    } catch (err) {
      if (err.code !== 'CANCELLED') console.error('upload failed:', err);
    } finally {
      uploading = false;
      pendingHandle = null;
    }
  }

  function cancel() {
    pendingHandle?.cancel();
  }
</script>

<input type="file" onchange={(e) => upload(e.target.files[0])} disabled={uploading} />
{#if uploading}
  <progress value={percent} max="100"></progress>
  <button onclick={cancel}>Cancel</button>
{/if}
```

The handle is a thenable - `await handle` resolves with the handler's return value or rejects with an `RpcError`. The same handle exposes:

- **Events** via `handle.on(event, cb)` returning an unsubscribe:
  - `progress` - `{ sent, total?, percent?, chunks, bytesPerSec }`. `total` and `percent` are `undefined` for `ReadableStream` sources unless you compute the total yourself.
  - `complete` - the server's return value.
  - `cancel` - the cancel reason (fires immediately before `error` when cancelled).
  - `error` - the `RpcError`.
- **Snapshot getters**: `handle.sent`, `handle.total`, `handle.chunks`, `handle.progress`, `handle.bytesPerSec`, `handle.streamId`, `handle.streamIdHex`.
- **Cancellation**: `handle.cancel(reason?)` sends a control frame to the server and rejects the promise. Compose with `AbortController`:

  ```js
  ac.signal.addEventListener('abort', () => handle.cancel());
  ```

**`diagnostics: true` traces each stream.** The endpoint emits one `upload.stream.started` operational event when an upload resolves to it and one `upload.stream.ended` when it settles, with `outcome` (`completed`, `cancelled`, `disconnected`, `backpressure`, `cap-exceeded`, `invalid`, `rejected` or `handler-failed`), `code`, `bytes`, `chunks` and `durationMs`. Both are `debug` severity and `pseudonymous`, carry the stream id that matches `ctx.upload.id`, and never carry payload bytes; they reach the sink set with `setOperationalEventSink`. `upload.stream.started` also carries `credits`, true when the client sends with receiver credits. `invalid` names a malformed stream; an `INVALID_REQUEST` raised by the guard or admission checks (such as a path that is not an upload endpoint) ends as `rejected`.

**A slow handler pauses the sender.** The server grants the client credits for at most `maxBufferedChunks` chunks ahead of what the handler has consumed from `ctx.stream`, and grants more as it consumes, so a handler that awaits a disk or network write per chunk receives every byte at its own pace. Credits start after guards and middleware pass. Only a sender that keeps sending past its credit fails with `FLOW_BACKPRESSURE`.

**Frame size is auto-discovered, hard-capped, and structurally safe.** The server announces its `platform.maxPayloadLength` on the first RPC or upload response per connection, and the client sizes every later frame from it, subtracting envelope overhead (10 bytes on chunks 1+, `12 + argsLen` on chunk 0). An upload that is the first message on a connection sends chunk 0 at a conservative 12KB and switches to the cap from chunk 1. To pin an explicit value (e.g. for memory-constrained clients), `configure({ upload: { frameSize: 32 * 1024 } })` -- user-configured wins over discovery, but is silently clamped down to the discovered cap with a one-time dev warn if it exceeds the adapter's limit. The framework guarantees no wire frame ever exceeds the adapter's `maxPayloadLength`, eliminating the silent close-with-1009 failure mode that the pre-rename `chunkSize` knob could trigger when a user mirrored the adapter's cap value verbatim.

The `chunkSize` field is accepted as a deprecated alias for `frameSize`; existing config still works, with a one-time dev warn pointing at the rename. See `MIGRATION.md` for the rationale and migration shape. The handle auto-starts but the first chunk is sent on the next microtask, so attaching listeners on the same line as construction (`const h = avatar(file); h.on('progress', ...);`) never misses early events.

### Wire format

Two frame markers join `0x00` (binary RPC) and `0x7B` (JSON RPC) on the existing realtime channel: `0x01` carries a chunk (10-byte header; chunk 0 adds the JSON header naming the endpoint) and `0x02` carries a cancel. Server responses and credit grants ride the `__upload` topic. The [upload wire format v1](docs/upload-wire.md) is the full contract for clients outside the browser, with test vectors; a client speaking the format from before receiver credits still works, and the server then fails it with `FLOW_BACKPRESSURE` once `maxBufferedChunks` chunks are queued.

---

## Rooms

Bundle data, presence, cursors, and scoped actions into a single declaration. In room and multiplayer actions, `ctx.publish(event, data)` sends to the current room. Use `RoomActionContext` from `svelte-realtime/server` when typing an action separately.
```js
// src/live/collab.js
import { live, LiveError } from 'svelte-realtime/server';
export const board = live.room({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name, avatar: ctx.user.avatar }),
  cursors: true,
  guard: async (ctx, boardId) => {
    if (!ctx.user) throw new LiveError('UNAUTHENTICATED');
    if (!await db.members.has(boardId, ctx.user.id)) {
      throw new LiveError('FORBIDDEN', 'You are not a member of this board');
    }
  },
  actions: {
    addCard: async (ctx, boardId, title) => {
      const card = await db.cards.insert({ boardId, title });
      ctx.publish('created', card);
      return card;
    }
  }
});
```

Whenever a room or multiplayer declaration includes `actions`, set `topicArgs` to the number of room arguments, excluding `ctx` and action payloads. Here only `boardId` identifies the room, so the count is one. Use zero for a fixed room. Room actions may not be named `data`, `presence`, `cursors`, `owner` or `rooms`, whether or not the corresponding surface is enabled. `live.room()` throws at declaration for these names; rename a conflicting action.

`guard(ctx, ...roomArgs)` checks access to the data stream, sub-streams and
actions. On action calls the payload follows the room arguments, so
`addCard` passes `(ctx, boardId, title)` to the guard. This example uses
only the first two parameters. Replace `db.members.has` with your membership
lookup using the authenticated user's ID.

The generated client exposes the streams and actions declared on the room. When you define the room in TypeScript, the client also infers action parameters and return types. Pass the topic arguments (here, `boardId`) before the action payload.

```svelte
<script>
  import { board } from '$live/collab';

  let { boardId } = $props();
  const data = $derived(board.data(boardId));
  const users = $derived(board.presence(boardId));
  const cursors = $derived(board.cursors(boardId));
</script>

{#each data.current as card (card.id)}
  <Card {card} />
{/each}

<button onclick={() => board.addCard(boardId, 'New card')}>Add</button>
```

Derive each store from `boardId` so they all follow the same board when the
parent changes the prop. A plain room exposes `presence` as the raw stream
you iterate yourself. `live.multiplayer` adds an aggregated roster with
`me`, `others` excluding the current user, and `identify(key)`.

### How the config is read

The client object is generated at build time from the module's source, so the Vite plugin reads a `live.room()` / `live.multiplayer()` config the way JavaScript evaluates it: shorthand keys (`{ topic, presence }`), methods, a spread of an object declared in the same file (`{ ...shared, cursors: true }`), an identifier naming a `const` in the file, such as `actions: boardActions` or `live.multiplayer(config)`, and later keys overriding earlier ones. `Object.freeze({ ... })` and `Object.assign({}, a, b)` are read as the object they give, and a wrapper written in the call and given a single object (`withDefaults({ ... })` or `withDefaults(config)`) as that object - one that can declare more than the build sees, since the wrapper may add keys. A const that holds any other call is not read at all - `const schema = z.object({ ... })` builds something else entirely - so a config or `actions` set to one has no members the build can see. A config, `actions` or `windows` set to any other expression - a wrapper with more arguments, a curried call, a conditional, a function's result - is read from the first object written in it, for its `name: value` and `name()` members (in `actions`, also a shorthand naming a function in the file, as in `withAudit({ save })`), again as one that can declare more. A spread is followed only into an object the build reads exactly. A `let` / `var`, an import, or a `const` object the file writes to later (`shared.owner = true`, `Object.assign(shared, ...)`) is a value the build cannot know; a flag set to one counts as on. A change made inside a function the object is passed to is not visible to the build, and a key read where it is written may still be overridden by a later part the build cannot read.

The keys that shape the client - `presence`, `cursors`, `owner`, `typing`, `locks`, `reactions`, `selections`, `actions`, `merge`, `key`, `enumerable` and `meta` - need to be readable in that file. Spreading an imported object is fine for server-only keys such as `guard`, `init`, `onJoin` or `history`; a client-shaping key that only arrives through it gives the client no member for it. When part of the config cannot be read and could supply `presence` or `owner`, a `board.room(...)` the client does have still joins the room, so its sends are not dropped.

`actions` (and an aggregate's `windows`) set to an object literal, a `const` object, `Object.freeze(...)` or `Object.assign(...)` give all their keys. Set to anything else - a wrapper call such as `withAudit({ ... })` among them - they give the `name: value` and `name()` members of the first object written there, and a shorthand that names a function in the file; in an object that may be a wrapper's options rather than the config (no `topic` the build can see), only an `actions` object written there is read. A `merge`, `key` or `selections` value written as a template literal with `${...}` cannot be read at build time and fails the build, whether written in the call or reached through a spread or a const - except in a wrapper's options reached through a const that declares no `topic`, where it is left unknown.

### Room hooks shortcut

Rooms expose a `.hooks` property for one-liner wiring in `hooks.ws.js`. It is the hook set `realtime()` returns with no options (one frozen object shared by every room), so `init` arms strict wire-subscribe authorization at startup and a raw subscribe frame cannot reach a guarded room's topic; use `realtime({ ... })` itself when the app needs options:

```js
// src/hooks.ws.js
import { board } from './live/collab.js';

export const { open, close, message, unsubscribe, init, shutdown } = board.hooks;
```

### Lag compensation

For real-time games, the moment a player acts and the moment the server evaluates that action are separated by network latency - by the time a shot arrives, the target has moved on the server. A room can opt into a bounded history of state snapshots and evaluate actions against the state *as it was when the player acted*: declare `history` with a `capture` function (your snapshot of your own authoritative state - the framework never guesses at state shape), and call `ctx.compensate()` inside an action with the client-stamped command time, passed as an ordinary action argument:
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, gameId) => 'game:' + gameId,
  init: async (ctx, gameId) => loadWorld(gameId),
  topicArgs: 1,
  history: {
    capture: (gameId) => snapshotPlayers(gameId)  // plain data, recorded after every action
  },
  actions: {
    move: async (ctx, gameId, dir) => applyMove(gameId, ctx.user.id, dir),
    shoot: async (ctx, gameId, targetId, firedAt) => {
      const result = await ctx.compensate(firedAt, (state, meta) => {
        const target = state.players[targetId];
        const hit = target && hitscan(state.players[ctx.user.id].pos, target.pos);
        return { hit, rewoundMs: meta.age };
      });
      if (result.hit) ctx.publish('hit', { by: ctx.user.id, target: targetId });
      return result;
    }
  }
});
```

```js
// Client: stamp the moment the player fired with the local clock.
game.shoot(gameId, targetId, Date.now());
```

How it behaves:

- **Recording.** After every successful action, `capture` runs and the snapshot joins a per-room-topic ring (`maxEntries`, default 300; `maxAgeMs` rewind window, default 2000ms; topics LRU-capped via `maxTopics`, default 100). A failed action records nothing. Snapshots are frozen - return plain data from `capture`, not live references. Worst-case retention is `maxTopics * maxEntries` snapshots per room export (a quiet topic keeps its ring until it is touched again or LRU-evicted), so size your `capture` output with that envelope in mind.
- **Capture is room-global by design.** It receives only the room-identifying arguments, never the acting user's `ctx`: a snapshot recorded during one player's action is served to *every* room member's later evaluations, so an API that cannot see the acting user cannot accidentally record one user's private view into state another user will read.
- **Trust model.** The client stamps when it acted; the server only honors stamps inside the window it recorded itself. A stamp older than the history window, an empty ring, or a nested `compensate` call all fail safe to *current* state - never the oldest marker - and report `meta.fallback: true`. Production game servers run windows of 500-2000ms; longer windows widen the peek advantage a high-latency client gets, so tune `maxAgeMs` to your tolerance. The ring's topic cap is per room export: if your action guard lets a user act on arbitrarily many room ids, that user can cycle honest rooms' history out of the cap - the guard is the mitigation.
- **Clock skew matters.** The stamp is compared against the *server's* wall clock. A client clock running ahead makes every stamp look fresh (no rewind, reported as `fallback: false`); one running behind by more than the window gets permanent `fallback: true`. Both degrade safely but silently - so derive the stamp from a server-synced clock instead of raw `Date.now()`. A [smoothed-entity view](#smoothed-entities) maintains exactly that clock: stamp with `view.now()` and the compensation window and the prediction loop share one time axis.
- **Publishes during evaluation** are ordinary room publishes, delivered immediately - the same semantics as a publish anywhere else in an action (a publish followed by a throw is delivered there too). The recommended pattern is evaluate first, publish from the result, as in the example above.
- **Cost.** Without `history`, actions are unchanged. With it, recording adds roughly the cost of your `capture` (a 32-player snapshot measures ~2-4us per action with `NODE_ENV=production node bench/compensate.mjs`; plain dev mode reads several times that because dev deep-freezes each snapshot to catch mutations), and a ring-hit rewind is a clock read plus a binary search - the cheapest compensate path, since it reuses an already-frozen snapshot.
- **With client prediction.** If clients predict and reconcile, capture every field the reconciliation compares (position-only snapshots suffice for hitscan, not for replaying movement), and stamp commands with the same clock the prediction loop uses - `view.now()` on a [smoothed-entity view](#smoothed-entities).

`tolerance` (per call: `ctx.compensate(t, fn, { tolerance: 20 })`) skips the rewind when the stamp is within that many milliseconds of now - the low-latency common case.

### Room enumeration (lobby browser)

The generated client imports `RoomsList` from `svelte-realtime/rooms` for the lobby. In a component, list active rooms and player counts through the generated room export. Opt in with a `meta` function (or `enumerable: true` for a count-only list) and the export gains a `rooms()` view:
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  meta: (id) => ({ name: nameFor(id), map: mapFor(id), cap: 32 })   // opt-in; resolved once when a room opens
});
```
```svelte
<script>
  import { game } from '$live/game';
  const lobby = game.rooms();   // a snapshot, then live
  $effect(() => () => lobby.destroy());
</script>

{#each [...lobby.rooms] as [id, r] (id)}
  <a href={'/game/' + id}>{r.meta.name} - {r.count}/{r.meta.cap}</a>
{/each}
```

How it behaves:

- **A room is "active" while it has a subscriber.** The first client to subscribe to a topic (`game:7`) opens that room in the enumeration; the last to leave closes it. `count` is the live subscriber count and moves as players join and leave. The view is a snapshot on subscribe, then live deltas - no polling.
- **`lobby.rooms` is a reactive `Map` keyed by the room args** - the single arg (a `gameId`) when the room takes one, else the joined args. Each value is `{ args, count, meta }`. `lobby.list()` returns a one-shot snapshot array without opening a live subscription (a refresh button, a one-off fetch).
- **Both are browser reads.** The server render gets an empty view: `rooms` is an empty `Map` and `list()` resolves to `[]`, and the client takes over on hydration. A `+page.server` load has no roster read, and a universal `+page.js` load that calls `list()` gets `[]` on the server render, so call it in the browser (`$effect`, an event handler, or behind `browser` from `$app/environment`).
- **This is the lobby occupancy read.** A room that is missing from the view has no subscribers (or, with a predicate, is hidden from this caller), so show it as 0. `count` counts connections subscribed to the room's data stream, so two tabs of one user count twice. It carries no identities, which makes it safe to show to anyone who can see the room; to see who is in a room, join it and read its `presence`. The extensions `createPresence()` store is a separate registry: its `count(topic)` and `list(topic)` do not see `live.room` presence or membership and report 0 for a room with players in it.
- **`meta(args)` is resolved once, when the room opens** (its first subscriber), and frozen - it is the room's display card (name, map, cap). A throwing `meta` never blocks the room; the room appears with an empty meta. Mutable per-room state belongs in the room's own data stream, not in `meta`.
- **Off by default.** A room without `meta` or `enumerable` installs no registry and no enumeration stream, so it is byte-identical to a plain room - you pay only when you browse.

- **Cluster-wide when `platform.redis` is wired.** With the same Redis client presence uses, `rooms()` aggregates across every instance: a room opens on the first subscriber anywhere, `count` is the live subscriber total summed across the cluster, and the room closes only when its last subscriber leaves anywhere. The snapshot is a shared Redis roster (one hash per room export) and the live deltas ride the publish bus to every instance, so a lobby browser works behind a load balancer. `meta(args)` is resolved once per open (by the instance that opens the room) and crosses the wire as JSON, so it must be a pure, JSON-serializable function of the room args. The roster is best-effort and eventually consistent (the right model for a discovery view, like cluster presence): a Redis blip is reconciled on the next subscribe or unsubscribe, and the roster carries a TTL refreshed on that activity - so a crashed instance cannot leak a phantom count, and a room with no membership change for the whole window expires and reappears on its next change. Without `platform.redis` (zero-config dev, or a single instance) `rooms()` lists the rooms active on the connected instance, byte-identical to before.

#### Per-caller visibility (`enumerable` as a predicate)

Some rooms should not appear in everyone's lobby - private matches, clan lobbies, invite-only sessions. Pass `enumerable` a predicate instead of `true` and each caller sees only the rooms it is allowed to see:
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  meta: (id) => ({ name: nameFor(id), clan: clanFor(id), private: isPrivate(id) }),
  enumerable: (ctx, room) => !room.meta.private || ctx.user?.clan === room.meta.clan
});
```

The predicate receives the requesting connection's `ctx` and the room's card (`{ topic, args, count, meta }`) and returns a boolean (or a promise of one). What it guarantees:

- **A denied room never crosses the wire to that caller.** Not in the `rooms()` snapshot, not in `list()` - and not in the live deltas either: the enumeration channel stops broadcasting and delivers each delta per subscriber, so a caller cannot learn a hidden room's existence, its player count, or its meta by simply staying subscribed.
- **Visibility is live.** The predicate runs on every delta, so an answer that changes later converges the lobby in place: a room the caller could not see arrives as a fresh entry the moment access is granted, and a room it could see disappears the moment access is revoked - carrying nothing but the key the caller already knew.
- **Fail closed.** A predicate that throws or rejects denies. There is no configuration in which a hidden room degrades to visible.
- **Cost is opt-in and local to the export.** `enumerable: true` (and every other stream in the app) keeps the shared single-frame fan-out. With a predicate, each of this export's lobby deltas walks that channel's local subscribers and evaluates the predicate per subscriber - fine for lobby-scale channels; keep the predicate cheap and synchronous when you can. Async predicates can use the callback's abortSignal for cancellation. They have a five-second decision budget and live deltas stay ordered per channel. If bounded work must be skipped, the affected lobby requests a fresh, per-caller snapshot without closing the connection.
- **Cluster and multi-worker deploys need the pub/sub bus** (the standard cluster wiring): filtered deltas are evaluated on the instance that holds each subscriber, which the bus already delivers to. The Redis roster snapshot is filtered per caller the same way the local one is.

**Limits for filtered lobbies.** One worker admits 16 snapshots at once, up to
four per socket and eight per tenant when tenancy is configured. A snapshot
can inspect at most 1,024 rooms. The Redis roster is read in full before that
check. Each room entry needs to fit in 64 KiB. Snapshots share 1 MiB of
projection space per worker, so one large read can temporarily block even
a small one. A busy or oversized snapshot fails with `UNAVAILABLE` and
never replaces the lobby with a partial list.

A timed-out decision releases its worker slot. Until it settles, the same
socket cannot start another lookup with that predicate. Each predicate
retains charges for up to 64 outstanding decisions and 16 roster reads,
including abandoned work. Give the underlying query its own timeout.
When the server asks a viewer to refresh after a missed update, the client
spreads requests over one second. A busy refresh gets up to three retries
after one, two and four seconds plus jitter. If those fail, retry after
the underlying store or predicate recovers.

#### Unguessable join / share codes (`shortCodes`)

Per-caller visibility hides a room's *existence*, but a room a user joins by a **code or share link** has a second exposure: if the code is the room's sequential id (`?game=1`, `?game=2`, ...), anyone can scan the id space to find and address rooms. `shortCodes()` turns a monotonic counter into an unguessable, non-sequential code and back:

```js
import { shortCodes } from 'svelte-realtime/server';

const codes = shortCodes({ secret: process.env.CODE_SECRET }); // 6-char codes by default

const code = codes.encode(gameId);   // 42        -> "7Qm2xK"  (unguessable, fixed length)
const id   = codes.decode('7Qm2xK'); // "7Qm2xK"  -> 42        (or null if malformed)
```

- **Bijective and reversible.** Built on a keyed Feistel network, so the mapping is collision-free with no lookup table, and `decode` recovers the id with your secret - no database round-trip to resolve a code.
- **Unguessable, not sequential.** Adjacent ids map to unrelated codes, so a code cannot be incremented to reach the next room. Keyed by your `secret`, which is what makes the scrambling unpredictable.
- **Deterministic.** The same `secret` yields the same codes on every instance and across restarts, so a code minted anywhere resolves everywhere. Set a stable `secret` (an env var); without one a per-process random key is used and a dev warning fires - fine for a single dev instance, but codes then change on restart and differ per instance.
- **Not a substitute for a guard.** A code is a hard-to-guess *handle*, not proof of authorization: `decode` is total over the code space, so validate the decoded id against your store and keep your room `guard` - exactly as you would treat any id a client sends. Pair the two and a private room is hidden from enumeration *and* unaddressable by a guessed code.

`length` (default 6, `62^6` ~ 56.8 billion codes; max 8) and `rounds` (minimum and default 4) are configurable. Each Feistel round mixes one 32-bit round key, so a low round count caps the effective key space no matter how strong your `secret` is - values below 4 are rejected for that reason. The codec is pure and deterministic (safe under the DST simulator).

> **Upgrading from 0.6.0-next.89 or earlier: existing codes change.** The key is now derived by HMAC-SHA256 over your `secret` instead of being squashed into a 32-bit seed (which one known `(id, code)` pair could recover offline in about 30 seconds). The same `secret` therefore produces a **different code for the same id**, and because `decode` is total over the code space an old link does not fail cleanly - it resolves to a *different* id. If you have codes in circulation (share links, printed invites), validate the decoded id against your store before trusting it - the guidance above, which now carries real weight - or mint fresh codes and retire the old links.

### Room ownership (`owner: true`)

A lobby needs someone in charge: the member who can start the game, kick a troll, or close the room. Modeling that as a boolean on your own state breaks the moment the host disconnects - now nobody can act. Opt in with `owner: true` and the room tracks an **owner role with deterministic succession**: the first member to join holds it, the longest-joined remaining member inherits it when the owner leaves, and an emptied room clears it.
<!-- doc-code: ambient names="live" -->
```js
export const game = live.room({
  topic: (ctx, id) => 'game:' + id,
  topicArgs: 1,
  init: async (ctx, id) => loadGame(id),
  owner: true,
  actions: {
    start:  async (ctx, id) => beginMatch(id),          // owner-only (below)
    kick:   async (ctx, id, who) => removePlayer(id, who),
    invite: async (ctx, id, who) => addInvite(id, who)  // any member
  },
  ownerOnly: ['start', 'kick'],
  onOwnerChange: ({ topic, owner, previous, reason }) => {
    log.info('room %s owner: %s -> %s (%s)', topic, previous, owner, reason);
  }
});
```
```svelte
<script>
  import { game } from '$live/game';
  const { data: gameId } = $props();
  const owner = game.owner(gameId);   // { key, reason } - live
</script>

{#if owner.current?.key}
  <p>Host: {owner.current.key}</p>
{/if}
```

How it behaves:

- **The first member claims; succession follows join order.** Every member gets a monotonically increasing join sequence when it enters the room. When the owner leaves, the live member with the lowest sequence inherits - the longest-joined member, computed from tracked state, never from message arrival order. A member who leaves and rejoins goes to the back of the order.
- **The handoff is observable twice.** Clients get the `owner(...roomArgs)` sub-stream: a `{ key, reason }` value that snapshot-loads the current owner and replaces in place on every change (`reason` is `'claimed'`, `'succeeded'`, `'transferred'`, or `'vacated'`; `null` on the snapshot itself). The server gets `onOwnerChange`, fired **exactly once per change cluster-wide** - on the instance that performed it - so a side effect (log, notification, scoreboard write) never fans out N ways.
- **Owner-gated actions.** `ownerOnly: ['start', 'kick']` rejects any other caller with `FORBIDDEN` before the handler runs; a room with no owner rejects too (fail closed - an owner-only action never runs ownerless). Misconfiguration is loud: naming an action that does not exist throws at declaration time, because a typo here would silently leave the action ungated.
- **Inside actions**, `ctx.owner()` reads the current owner, `ctx.isOwner()` answers for the caller, and `ctx.transferOwner(to)` hands the role off explicitly - a compare-and-set that succeeds only when the caller still holds the role and the target is a current member (it returns `false` otherwise and changes nothing). In a `live.multiplayer()` room the aggregated view carries `room.owner` and `room.isOwner` directly.
- **Identity and reconnect.** Members use their authenticated user ID or a per-connection guest key. An unsubscribe or a reconnect-eligible close (1000, 1001, 1005, 1006, 1011, 1012 or 1014 with `leave !== true`) keeps presence, ownership and cursor state for five seconds. An authenticated owner who reconnects within the window keeps the role. Intentional leave (4410), revocation (4403), other close codes and a close hook with no code release the final reference immediately.
- **Works without `presence`.** `owner: true` alone tracks membership for the role without publishing any roster - and composes with `presence` on the same join/leave transitions when both are declared.
- **Cluster-wide when `platform.redis` is wired.** Join order and the role live in a shared per-room roster (one hash per room, TTL-refreshed on activity, exactly like cluster presence), and every transition runs as one atomic script - concurrent joins and leaves on different instances serialize, exactly one instance decides each change, and the handoff event rides the publish bus to every subscriber. The same best-effort residual as presence applies: state orphaned by a crashed instance is TTL-bounded, and the next join heals a stale owner. Without `platform.redis`, ownership is tracked per instance (like presence).
- **The owner is a role, not a permission system.** It answers "who is in charge of this room" - pair it with your room `guard` for who may *enter*, and with [per-caller visibility](#per-caller-visibility-enumerable-as-a-predicate) and [`shortCodes`](#unguessable-join--share-codes-shortcodes) for who can *find* the room. It is also distinct from cluster leadership (`configureCron({ leader })`), which elects an instance, not a member.

---

## Multiplayer

`live.multiplayer()` bundles the collaborative surfaces - live cursors and presence - into a single declaration. It reuses the same data, presence, and cursor machinery a room uses, so the data stream, presence auto-join, scoped actions, and the `history` / `ctx.compensate()` lag-compensation surface behave exactly like `live.room()`. The difference is on the client: the generated export carries a connection-aware surface alongside the sub-streams - a `status` connection store, the `move` / `reportViewport` cursor methods, `identify(key)`, a `room(...)` factory that joins the room and returns the aggregated roster view, and `watch(...)`, the same view for someone who only looks on.

```js
// src/live/collab.js
import { live } from 'svelte-realtime/server';

export const board = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name, avatar: ctx.user.avatar }),
  cursors: true,
  actions: {
    addCard: async (ctx, boardId, title) => {
      const card = await db.cards.insert({ boardId, title });
      ctx.publish('created', card);
      return card;
    }
  }
});
```

### The roster view

`board.room(...)` aggregates the raw presence and cursor streams into the reactive surface an app renders. It is the recommended way to consume a multiplayer export:

- `others` - the presence roster, deduped by user key (latest wins), each entry stamped with a deterministic color, and with the local user excluded once it is known. It holds joined members, so every entry carries `data`; `typing`, `locks` and `selections` count the same members.
- `cursors` - deduped by user key and colored. The local user is kept so you can render your own cursor.
- `me` - the local user's key, or `null` until you name it.
- `status` - the connection-status passthrough.
- `move(...)` / `reportViewport(...)` - forward to the cursor send path.
- `typing` / `selections` / `locks` / `reactions` and their send methods, when the matching field surfaces are declared (see [Field surfaces](#field-surfaces-typing-selections-locks-reactions)).
- `here()` - the send methods bound to the room the view names now, for a cleanup that undoes what its effect did (below).

Name the current user once with `board.identify(() => data.identityKey)`. For a signed-in user, pass the trusted upgrade user to `getIdentityKey({ user, ws: null })` in the server load and return that key. The getter keeps the key current when it comes from props; a plain key works too. `ctx.transferOwner(to)` takes the target's key from the room roster. Calling `identify(...)` after `board.room(...)` still enables `me` and self-exclusion. With no identity, `others` is the full deduped roster and `me` reads `null`.

`board.room(...)` joins the room. The view holds the export's data stream, which is where membership comes from: the local user appears in everyone else's `others`, can hold the owner role, and the room's `init` and `onJoin` run for it as they do for `board.data(...)` (a component that renders both shares one subscription). How long it stays joined follows where you create it:

- **In a component's script** (`const room = board.room(() => boardId)`): until the component unmounts, whether or not anything renders it. A room created in an `$effect` stays until the effect re-runs or ends.
- **With a getter for its args**, as above: the view follows the getter. When the getter names another room, the view leaves the old room and joins the new one, and its views switch with it. One component keeps one view, and the prop is read inside a closure, so Svelte does not warn. A room with several args returns them as an array: `board.room(() => [orgId, boardId])`. A getter that returns `null` or `undefined` names no room: the view leaves, its views empty, and its send methods do nothing until the getter names a room again, so a layout can hold `board.room(() => page.params.board)` across routes that have no board. With plain args (`board.room(boardId)`) the view stays in that one room. In a component written in Svelte 4 syntax, create the room the same way, at the top of the script: a `$:` statement does not end what it created when it runs again, so a room built in one stays joined until the component unmounts.
- **Outside Svelte's reactivity** (module code, an event handler): from creation until `room.destroy()`, following its getter until then.
- **In a cleanup** (an effect's teardown, `onDestroy`, including the ones Svelte runs after an outro or on `unmount()`): never joined. Such a room only sends.

A room is also held while markup or an effect reads one of its views. `room.destroy()` releases the view's streams at once, whoever holds the view; the user leaves the room when nothing else on the page holds its data stream (another view of the same room, or a rendered `board.data(...)`), and drops off the other rosters after the presence grace window. Creating a room in a `$derived` (`$derived(board.room(boardId))`) is not recommended: Svelte drops and re-runs a derived on its own schedule, so such a room is only guaranteed to be joined, and in the right room, while something reads it. A getter does the same job with one room per component.

A send method called in an effect ties the effect to the room: when the getter names another room, the effect re-runs and sends to the new room. Any other send - an event handler, a cleanup - goes to the room the view is in at that moment. A cleanup that undoes what its effect did (typing, a selection, a lock) must reach the room the effect did it in, and after a room switch or a page transition's outro that is no longer the room the view is in. `room.here()` returns the send methods bound to the room the view names now; take them in the effect and undo through them in its cleanup:

```js
$effect(() => {
  const here = room.here();                // this run's room; the effect re-runs when it changes
  here.acquireLock('title');
  return () => here.releaseLock('title');  // released in that room, whenever Svelte runs this
});
```

Written as `room.releaseLock('title')`, the cleanup reaches the room the view is in when it runs, which after a switch is usually already the new room: the old room keeps showing the lock until the user's presence there ends, and after a page transition's outro the release can clear the lock the next page has just taken. Taken outside an effect - an event handler, `onMount`, `untrack` - `here()` is bound to the room the view is in at that moment, and nothing follows the getter.

In a room with a `presence` function or an owner, only members send: the server publishes a cursor sample, a field or a reaction from a connection whose user is a member of that room on the same server instance, and drops anyone else's - a `watch(...)` view, a namespace `board.move(id, ...)` with nothing on the page holding the room, a view whose user left more than the presence grace window ago. Development builds warn once when that happens. A view's sends do not race its join, and neither does a namespace send such as `board.move(id, ...)` made while a view on the page holds that room: the lock the effect above takes as the page mounts, or right after a switch, and a keystroke before the room has loaded all wait for the join, which is answered together with the room's data, and go out then: the fields merged (the latest value of each), the newest cursor position, and the reactions in order (the latest 64). A room with neither presence nor an owner has no members and publishes every send. Cursor samples disappear when the identity's last membership and cursor-only publisher release their references, immediately on intentional or terminal close, after the grace window on reconnect-eligible close, and on user erasure. Cursor-only publishing does not join the roster or hold the room's owner role.

To show a room without entering it - a lobby preview, a moderator's view - use `board.watch(...)`, which takes plain args or a getter the same way (`board.watch(() => boardId)`). It returns the same reactive view, typed as `MultiplayerView`, without the data stream and without the send methods: the viewer is on nobody's roster and cannot become the owner.

```svelte
<script>
  import { board } from '$live/collab';

  let { data, boardId } = $props();    // data.identityKey from the SvelteKit load
  board.identify(() => data.identityKey);   // names self for me and self-exclusion

  // Follows boardId: navigating to another board leaves this one and joins the next.
  const room = board.room(() => boardId);

  function onPointerMove(e) {
    // move() is volatile (fire-and-forget) - lossy under disconnect is the contract.
    room.move({ x: e.clientX, y: e.clientY });
  }
</script>

<div onpointermove={onPointerMove}>
  <ul class="roster">
    {#each room.others as person (person.key)}
      <li style:color={person.color}>{person.data.name}</li>
    {/each}
  </ul>

  {#each room.cursors as c (c.key)}
    <Cursor x={c.x} y={c.y} color={c.color} />
  {/each}

  {#if room.me == null}
    <p>Pass a user key to <code>board.identify(...)</code> to highlight yourself.</p>
  {/if}
</div>

<button onclick={() => board.addCard(boardId, 'New card')}>Add</button>
```

The aggregated view ships from the `svelte-realtime/multiplayer` subpath and is reactive: `others` and `cursors` refresh whenever the underlying presence or cursor stream pushes. Reactivity uses Svelte 5 runes, and the generated namespace is built on them, so a multiplayer export with presence, cursors, an owner or a field surface requires Svelte 5.7 or later.

Every cursor frame and every presence-field update the server publishes for a client connection carries an ordering token: `_p` identifies the connection and `_n` counts its publishes, in the order the server publishes them - the same order a delta's sticky fields (`selection`, locks) reach the roster, so live clients and a late joiner that loads the roster settle on the same value for every sticky field the roster accepts (both names are reserved: a payload field of either name is overwritten). The cursor merge is last-write-wins per key, the presence merge is last-write-wins per field, and both cross the cross-instance relay with no ordering promise of their own, so the client uses the token to ignore a sample its publisher has already superseded for that key or field (and, within one animation frame, to keep a publisher's newest cursor sample rather than the last to arrive). A reordered or re-delivered sample can therefore never roll a peer's cursor back to a mid-gesture point, or park a stale `typing` or lock flag, and leave it there. Samples from two connections are never ordered against each other and apply in arrival order. No clock is involved, so a peer that reconnects to a replica whose wall clock disagrees with the last one is never mistaken for its own past, and a lock it releases after the reconnect is not dropped as stale. Frames without the token (an older server) keep plain last-write-wins.

### Raw sub-streams

The raw `data` / `presence` / `cursors` factory stores stay on the export for back-compat and lower-level use; `board.room(...)` composes them for you.

```svelte
<script>
  import { board } from '$live/collab';
  let { boardId } = $props();

  const data = $derived(board.data(boardId));
  const cursors = $derived(board.cursors(boardId)); // raw cursor stream
  const status = board.status;            // connection status store
</script>

{#each data.current as card (card.id)}
  <Card {card} />
{/each}
```

### Field surfaces: typing, selections, locks, reactions

Declare a collaborative field surface on the export and the room view lights up a reactive projection plus a send method for it. Typing, selections, and locks are published onto the same presence roster `room.others` reads, so they cost no extra subscription; reactions ride a dedicated stream.
<!-- doc-code: ambient names="live" -->
```js
export const board = live.multiplayer({
  topic: (ctx, boardId) => 'board:' + boardId,
  topicArgs: 1,
  init: async (ctx, boardId) => db.cards.forBoard(boardId),
  presence: (ctx) => ({ name: ctx.user.name }),
  cursors: true,
  typing: true,
  selections: 'offset',
  locks: ['title', 'body'],
  reactions: true
});
```

- **Typing** - `room.typing` is the list of remote collaborators' user keys currently flagged as typing (self excluded). Toggle the local flag with `room.setTyping(true)` / `room.setTyping(false)`. Typing is a transient flag and is never persisted on the roster. An effect that sets the flag and clears it in its cleanup sends both through `room.here()` (see [The roster view](#the-roster-view)).
- **Selections** - `room.selections` is a `{ userKey: range }` map of remote selection ranges (self excluded). In the default `selections: 'offset'` mode you publish a raw range with `room.setSelection({ start, end, nodePath })` (pass `null` to clear); a selection is stamped on the caller's roster entry, so a late joiner loads the current selections from the roster snapshot. Raw offsets are correct only while the document does not change underneath them - the moment another user inserts before a selection, the offsets point at the wrong text. For collaborative editors, declare `selections: 'crdt'` and bind the room to the document the selections index into:

  ```svelte
  <script>
    import { board, notes } from '$live/collab';  // notes: the live.doc the selections index into
    let { boardId } = $props();

    const room = board.room(() => boardId);
    // Bind this board's document, and the next board's when the room moves.
    $effect.pre(() => {
      const doc = notes.doc(boardId);
      room.bindDoc(doc);
      return () => doc.destroy();
    });

    // publish a selection against a named text container - still plain offsets
    function onSelect(range) {
      room.setSelection({ field: 'body', start: range.from, end: range.to });
    }
  </script>

  {#each Object.entries(room.selections) as [user, sel]}
    <Highlight field={sel.field} start={sel.start} end={sel.end} />  <!-- survives others' edits -->
  {/each}
  ```

  In `'crdt'` mode `setSelection` encodes the range into a position anchor bound to the document, and `room.selections` resolves every collaborator's anchor back to current `{ field, start, end }` offsets - reactively, so a rendered highlight re-resolves onto the right characters as the document is edited. An edit exactly at a selection edge stays outside it, one strictly inside extends it, and a selection whose text is deleted collapses to a caret. The value on the wire stays opaque (the server never interprets it), and an anchor that cannot resolve is dropped rather than rendered wrong. Requires `svelte-adapter-uws >= 0.6.0-next.45`; a crdt selection without `bindDoc` is dropped with a dev warning.
- **Locks** - `room.locks` is a `{ lockKey: holderUserKey }` map. `room.acquireLock('title')` announces an advisory claim on a key and `room.releaseLock('title')` clears it; an effect that releases in its cleanup takes the lock through `room.here()` (see [The roster view](#the-roster-view)). A holder disconnecting drops its claims on the next roster push. These are soft, collaborative-awareness locks (they tell collaborators who is editing what), not distributed mutual exclusion - a second caller is not blocked. A held lock is stamped on the caller's roster entry, so a late joiner sees who holds what from the roster snapshot.
- **Reactions** - `room.reactions` is a bounded ring of recent ephemeral emotes; `room.react('heart', { x, y })` emits one. Reactions are never coalesced, so a burst of taps all arrive (a view whose join is still in flight keeps the latest 64 until it lands), and old entries fall off the ring.

A held room remembers its last selection, held locks and typing flag and restores them after its data stream rejoins, including after the server's presence grace window expires. Background suspension keeps sending on the live socket without rejoining. Sends made during an outage wait for the confirmed rejoin; a release made while offline wins over the remembered claim. A terminal connection failure rejects held and new awaitable sends with `CONNECTION_CLOSED` and discards queued updates and retained fields; explicitly reopen the connection before sending again. Destroying the final view of a room clears this retained state. Cursor samples and reactions are only sent once.

Selections and locks persist on the roster both single-instance and across a cluster (wire `platform.redis`); typing stays ephemeral. On an entry in `room.others` they sit beside `data`, whether the entry came from the roster snapshot, a join or a live update, which is why `selection` (with selections on) and the declared `lock:*` keys (with locks on) are reserved names on that room's presence payload. A lock key the room does not declare (outside a `locks` allowlist, or in a room without `locks`), a selection in a room without `selections`, a value over the size bound, keys past the per-delta limit, or new values that would grow the member's roster entry past 16 KB serialized are neither persisted nor broadcast; a release (`null`) can clear an undeclared field, but shares the lock-name bound of 128 UTF-8 bytes (excluding `lock:`) and is limited to 2048 releases per delta. Releases beyond that limit are neither persisted nor broadcast; send any remaining releases in another delta. New sticky values retain their separate 64-field limit. Every field a caller sends lands on its own roster entry: `key` and `data` in a delta are ignored (the entry is always the caller's, and `data` is the payload your `presence` function computed), as is a `key` in a cursor sample or reaction. Because a field is stamped on a roster entry that only exists once presence is set, declaring `typing`, `selections`, or `locks` requires a `presence` function - the Vite plugin and `live.multiplayer()` both reject a presence field with no presence. Selections and locks sit beside the payload's own fields, so they also need `presence` to return a plain object: on a string, number or array payload they are neither persisted nor broadcast, with a one-time dev warning. `reactions` are exempt: they ride their own ephemeral stream and need no presence.

```svelte
<script>
  import { board } from '$live/collab';
  let { boardId } = $props();
  const room = board.room(() => boardId);
</script>

<input
  oninput={() => room.setTyping(true)}
  onblur={() => room.setTyping(false)} />

{#if room.typing.length}
  <p>{room.typing.length} editing...</p>
{/if}

<button onclick={() => room.react('heart', { x: 100, y: 40 })}>React</button>
```

A multiplayer export that declares no field surface is unchanged, and calling a field method on the namespace (rather than a `room(...)` instance) is a safe no-op that points you at `room(...)`. On a `watch(...)` view the send methods are no-ops too, and absent from its type.

The client namespace carries these members beside your actions, so an action may not share a name with one of them (`data`, `presence`, `cursors`, `owner`, `status`, `move`, `reportViewport`, `identify`, `room`, `watch`, the field views and their send methods, and the internal `_setField` and `_emitReaction`), whether or not the export declares that surface: `live.multiplayer()` throws at declaration if it does, and renaming the action is the fix.

### Deterministic user colors

`colorForKey(key)` and `hueForKey(key)` derive a stable color from a user key with a 32-bit FNV-1a hash, so a server render and the first client paint compute the identical color with no hydration mismatch.

The hue is the folded hash; saturation and lightness are each drawn from a legible band using high bits of the same hash, so the palette spans 4320 distinct swatches (360 hues x 3 saturation bands x 4 lightness bands) instead of hue alone. Two keys are far less likely to share a swatch, and every swatch keeps a legible contrast for foreground text. `hueForKey(key)` is unchanged and still returns the raw hue, so a caller building its own color expression from the hue is unaffected.

```js
import { colorForKey } from 'svelte-realtime/client';

const fill = colorForKey(user.id);
// saturation and lightness vary per key, e.g.
// colorForKey('alice') -> 'hsl(239, 70%, 45%)'
// colorForKey('carol') -> 'hsl(2, 85%, 55%)'
```

---

## Smoothed entities

For `interest: { cells: true }`, adapters with grouped cell frames can share
up to 256 ordered changes per cell in one publish. A single change keeps its
own frame. Adapters with numeric entity keys use a room-wide assignment sent
on sync and when an entity enters a subscribed cell. Application keys stay
strings. A missing assignment prompts a resync. Deploy the same prerelease
on clients and every server in the cluster.

For application-specific binary state, pass a synchronous `encodeBinary(packed)`
to `live.smooth` on the server and `decodeBinary(bytes)` to the corresponding
client view. The encoder receives the result of `wire.state.pack` when configured.
Return a nonempty `Uint8Array` or return `null` to use the standard encoding.
The decoder restores that packed value before `wire.state.unpack`. Copy input
bytes if you retain them. An encoder exception is reported and uses standard
encoding. A decoder exception drops that update or acknowledgement. Keep the
packed form JSON-compatible for sync and JSON connections. A paced owner
acknowledgement can reuse a packed value on a later tick. Return stable data
from `wire.state.pack` and avoid mutating a shared scratch object.

Use the generated `$live` factory for entities a user drives continuously, such as a dragged shape or an avatar. The server declares `live.smooth()`. The generated client imports `createSmoothView` from `svelte-realtime/smooth`. It returns a reactive `SmoothEntity` by default. With `mode: 'pull'`, it returns a pull view for reading state from your own render loop. The local entity responds on the same frame as the input; remote entities animate between updates; clients send commands and the server owns state. Each resolved name identifies one smooth world in its tenant or untenanted scope. Give each declaration a disjoint topic range across workers and rollouts. Realtime refuses duplicate literal topics and overlaps it can detect on the worker.

The whole contract is one pure function the app writes once, in a plain module both sides import:

```js
// src/live/board.shared.js - no framework imports, pure (state, command) -> state.
export function apply(state, command) {
  return { x: state.x + command.dx, y: state.y + command.dy };
}
```

The server declares the topic with it:

```js
// src/live/board.js
import { live } from 'svelte-realtime';
import { apply } from './board.shared.js';

export const shape = live.smooth({
  topic: (ctx, boardId) => 'shape:' + boardId,
  apply,
  initial: { x: 0, y: 0 }
});
```

And the component constructs the view with the same `apply` - the generated module can only carry paths and literals, so the shared function travels through the app's own import, which is exactly what makes client and server provably identical:

```svelte
<script>
  import { shape } from '$live/board';
  import { apply } from '$live/board.shared.js';

  let { boardId } = $props();
  const view = shape.smooth(boardId, { apply, initial: { x: 0, y: 0 } });
  $effect(() => () => view.destroy());

  function onpointermove(e) {
    view.command({ dx: e.movementX, dy: e.movementY });
  }
</script>

<Box x={view.local.x} y={view.local.y} />
{#each [...view.remote] as [key, s] (key)}
  <Box x={s.x} y={s.y} ghost />
{/each}
```

For a canvas or WebGL renderer with its own frame loop, pass `mode: 'pull'` in the same options object. For example, create `const view = shape.smooth(boardId, { apply, initial: { x: 0, y: 0 }, mode: 'pull' })`. Each frame, call `const frame = view.sample(drawRemote)` once to advance prediction, flush commands and visit interpolated peers. Reuse a visitor with the signature `drawRemote(key, x, y, state, freshness)`. Draw the local entity from `frame.local`. Use `view.forEachRemote(drawRemote)` to revisit the same sample without advancing time.

The adapter reuses the frame and local record. Read them before the next sample or teardown, and copy any data your renderer needs to retain. Stop the loop before `view.destroy()`. The default push mode owns frame scheduling and provides the reactive `local` and `remote` snapshots used above. Choose one mode per view.

How it behaves:

- **The local entity is predicted.** `view.command(cmd)` applies your function immediately, so `view.local` moves this frame, and transmits the command (frame-batched, fire-and-forget - loss is recovered by reconciliation, never retransmission). The server applies the same commands through the same function on its authoritative tick and acknowledges each owner with the resulting state. When the acknowledged state disagrees with the prediction, the simulation adopts the server's answer immediately and the *rendered* position eases over a short window (`smoothTimeMs`, default 100) - unless the divergence is below `errorThreshold` (default 1), where easing would smear precision for nothing and the correction snaps silently.
- **Remote entities render slightly in the past.** Their positions interpolate between server updates on a server-synced clock, so a dropped or late frame is invisible. `interpolationMs: 'auto'` (the default) tracks twice the measured update interval and collapses toward its floor when updates arrive at display rate. State fields beyond `x`/`y` are latest-value.
- **The wire cadence can drop below the tick rate** (`broadcastHz`): the simulation keeps ticking at `tickMs`, but entity updates go out every Nth tick, with the motion of skipped ticks coalesced into the next frame (each entity's *current* state, never a stale one) and the interpolation above covering the widened gap - a 60Hz simulation broadcasting at 20Hz cuts the fan-out bandwidth to a third, which is usually the scaling ceiling long before CPU. Discrete events and removals stay per-tick. By default every tick broadcasts.
- **Spread publication work** with `stagger: true` alongside a lower `broadcastHz` on broadcast or cell rooms. A 60 Hz simulation broadcasting at 20 Hz spreads continuous motion over three ticks, with 50 ms between samples of each entity. Cell arrivals and crossings publish immediately. Set `interpolationMs: 100` on the client for this example, twice the interval between samples. Automatic interpolation measures the shorter gap between frames across all entities and can render too early. Staggering can increase total CPU time and frames per viewer. Compare tick latency and CPU with `node bench/smooth-phases.mjs --base HEAD` in a checkout before enabling it. The default keeps publications aligned. Per-viewer interest always stays aligned.
- **Owner acknowledgements** normally go out for every tick that processes input. When one callback catches up several overdue ticks it sends the latest acknowledgement per player. Use `ackHz: 20` with a 60 Hz simulation to confirm continuous inputs every third tick. The target must be at least 1 Hz and rounds to a whole number of ticks. Discrete events and `world.set` corrections flush that player's pending acknowledgement immediately. The room flushes all remaining acknowledgements when it goes idle. Keep the interval shorter than the client prediction window, allowing for network delay and the number of inputs the window can hold.
- **Echo suppression is on by default** (`noEcho`): broadcasts of an owner's own commanded updates skip that owner - the acknowledgement already carries the authoritative copy, so the echo would be wasted bytes that fight the prediction. `onMissing` motion produces no acknowledgement and broadcasts to the owner too.
- **One entity per identity per topic**, keyed like presence rosters (`identify`-style user keys, or per-connection guest keys). A second tab takes ownership by constructing a view (its sync re-binds the entity); it never races commands against the first. Ownership is last-sync-wins: a dispossessed view's commands are silently ignored until its un-acked window overflows, and the overflow recovery resync re-takes ownership - so exactly one view per identity should be commanding at a time.
- **Side effects in `apply` must guard on `ctx.firstTime`** - reconciliation replays commands, and the flag is true only on a command's first application. Randomness inside `apply` must come from `ctx.rng` (reseeded per command id, identical on prediction, replay, and the server); `Math.random()` there is the documented mistake that turns every random command into a misprediction. `ctx.key` names the entity whose command is being applied - the attribution handle for authoritative side effects (who fired the shot, whose action to log): the server sets it for every application, and the owner's own prediction reports the same key (null until the first sync reply announces the identity). Requires svelte-adapter-uws >= 0.6.0-next.50.
- **Discrete one-shot events ride the channel, not state.** A muzzle flash, a hit, a pickup is a fire-once effect, not a position. Call `ctx.emitEvent(type, data, opts?)` inside `apply` and subscribe with `const off = view.onEvent((e) => { if (e.type === 'shot') flash(e.data); })`. The owner draws it the instant its command is read (`origin:'local'`, suppressed on every reconciliation replay by the same `ctx.firstTime` gate), and the authority broadcasts it author-excluded so other clients see it (`origin:'server'`) while the owner never double-draws its own. The optimistic and authoritative copies of one event share a `<commandId>:<ordinal>` key, so a handler that receives both can correlate them. Under `interest.cells`, non-global events publish to the spatial cell topic resolved from `opts.pos` (`{ x, y }` or `null` for the always-visible cell), `opts.entity`, or the emitting entity's current cell, so distant clients outside that cell receive no event traffic. Escape hatches on `opts`: `{ toAuthor: true }` (the owner also receives the authoritative copy - delivered directly if outside that cell) and `{ global: true }` (room-wide base-topic broadcast including the author). `view.onEvent` returns an unsubscribe; events are not buffered, so subscribe before the first command.
- **`onMissing(state, lastCommand)`** runs on the server for entities with no commands that tick - the hook for genuinely simulated entities that keep moving between inputs. Omitted, an idle entity simply holds position and costs nothing.
- **A callback that throws is contained.** `apply` and `onMissing` (through `lastCommand`) receive whatever a client sends, so validate command shapes and return the state unchanged for values they cannot use rather than throwing. If `apply`, `onMissing` or a command queued with `applyTo` does throw during the tick, the tick catches it and keeps running. Output it committed before the failure is delivered exactly once: other entities' updates, acknowledgements and events, and the failing entity's own commands applied before a failing `applyTo` command. A pure callback would throw again on the same input, so the failed work is discarded rather than retried. After a failing command, all of the entity's queued commands go, valid ones included, and its new commands are discarded for one tick, doubling with each further failure within a minute up to 30 seconds, so a client that keeps sending a command the server cannot apply cannot take over the room's ticks; the owner reconciles through the acknowledgement of its next applied command. After a failing `onMissing`, the entity does not coast for the same backoff while its commands still apply. After a failing `applyTo` command, the failing command is dropped. The entity's other pending and new `applyTo` commands wait out the same backoff while client commands and coasting continue. At most `queueCap` injections (1,024 by default) wait per entity. A new injection at capacity evicts the oldest waiting one. Entities the drain had not reached when it failed apply on the next tick. If `interest.position` (in cells mode) or `wire.state.pack` throws while publishing, the tick catches and reports it the same way (passing the thrown value to `onError`): a throwing `position` treats the entity as unpositioned (the always-visible cell), a throwing `pack` drops only that frame, and other entities keep publishing on the same tick. Drain failures go to the [`onError`](#standalone-onerror) handler with the topic name and the adapter's `SmoothDrainError` (its `cause` is exactly what was thrown; its `partial` output was already delivered). Without a handler, [`REALTIME-ERR-SMOOTH-DRAIN`](docs/errors.md#realtime-err-smooth-drain) reaches the operational sink at most once a minute per declaration, with the failing phase and count of suppressed reports. Command entries that are not objects with a non-negative integer `id` are dropped before they are queued or forwarded.
- **Recovery is explicit.** If the server stops acknowledging long enough that the un-acked command window overflows (`windowCap` 256 commands or `windowMaxAgeMs` 3000ms), prediction is killed rather than allowed to run away: the entity renders the last authoritative state, `view.overflowed` reads true, the shared `health` store reads `'degraded'`, and the view resyncs; the next acknowledgement re-engages prediction.
- **The remote world has its own health signal.** `view.overflowed` watches the *local* command window; a blackout where the server stops sending *remote* frames on a still-open socket is invisible to it. `view.stalled` covers that gap - true once no authority frame has arrived for the channel's stall window (`stallMs`, default 1000) while remote entities are tracked, clearing when frames resume, and folding into the same `health` `'degraded'` state so one banner covers both. Per entity, `view.freshness(key)` reports `'live'`, `'coasting'` (dead-reckoned within the extrapolation cap), or `'stale'` (frozen on stale data), so a renderer can dim a coasting ghost: `<Box ... class:stale={view.freshness(key) === 'stale'} />`. The same tag also rides each `remote` state under the exported `SMOOTH_FRESHNESS` Symbol. Needs svelte-adapter-uws >= 0.6.0-next.59.
- **`view.now()`** is the estimated server wall-clock time, maintained from the server's frame stamps and the acknowledgement round trips. It is the right stamp for lag-compensated action arguments (see below).
- **The wire is negotiated.** Binary frames engage per connection (`smooth.protocol:1`); everything degrades to JSON additively - old clients ignore the new events, and a server without the smooth plugin fails the first sync or command with an actionable version message, never a resolution crash. Commands switch to binary frames once the connection negotiated them (`smooth.command:1`, after the JSON sync); each frame runs exactly what the JSON command call from that connection runs (the message hook's platform transform, `beforeExecute`, `onError`, middleware, guards, rate limits), and a binding that names anything but a smooth command handler runs nothing.

Knobs (all optional, on the server declaration: `tickMs` 50, `broadcastHz` off, `ackHz` off, `noEcho` true, `queueCap` 1024, `maxCommandsPerTick` off, `guard`, `onMissing`, `snapshot` false, `snapshotDebounceMs` 1000; on the client factory: `interpolationMs` 'auto', `extrapolateMs` 250, `snapGapMs` 500, `smoothTimeMs` 100, `errorThreshold` 1, `computeError`, `cmdRate` 60, `windowCap` 256, `windowMaxAgeMs` 3000). The tradeoff to know: larger `interpolationMs` survives more dropped frames but renders remote entities further in the past. The view is a rune class, so smoothed entities require Svelte 5.

**Command budgets:** `maxCommandsPerTick` is an optional positive integer limiting client commands applied per entity per authoritative tick. Omission drains all queued commands. The waiting tail stays ordered and acknowledgements cover only commands actually applied; `queueCap` still drops the oldest waiting commands when full. A value of `1` permits one command step per tick; larger values permit bounded catch-up. Trusted server injections remain unpaced. If `apply` throws, the tick discards the entity's queued commands, the uncommitted prefix and the waiting tail alike, as described for contained callbacks above; callback side effects are not rolled back. Keep application callbacks pure. The option requires an adapter with command drain limits. An older adapter rejects an explicitly configured budget on first use with an upgrade error, while the omitted default remains compatible.

**Cluster-aware:** install a coordinator on `platform.smooth` implementing the [fenced ownership contract](docs/smooth-cluster.md) (`SmoothCluster`, `ownershipVersion: 1`). One lease owner ticks each topic; other instances forward commands and deliver its relayed frames. Every tenure has a monotonic epoch shared by base and cell topics. Expired owners stop before applying queued commands or emitting local updates, and receivers reject older epochs. Acquisition failures stay non-authoritative. Upgrade every coordinator together. A coordinator without `ownershipVersion` (boolean leases) runs on the [pre-v1 path](docs/smooth-cluster.md#pre-v1-coordinators) with one warning: a replaced owner is not fenced, and a failed acquisition keeps a working local authority. Single-instance deployments need no coordinator.

**Area of interest** (an uncapped lobby): a smoothed topic broadcasts every entity's motion to every subscriber, which is right for a small room and ruinous for a lobby of thousands where each client only sees its own neighbourhood. Opt into `interest` and the tick delivers each subscriber only the entities inside its area of interest:
<!-- doc-code: ambient names="live" -->
```js
export const arena = live.smooth({
  topic: (ctx, arenaId) => `arena:${arenaId}`,
  apply,
  initial: (key) => spawn(key),
  interest: {
    radius: 1200,                              // cull radius, in your position units
    position: (s) => ({ x: s.x, y: s.y }),     // where an entity is; null = always-visible (a flag, an objective)
    lod: [                                      // optional level-of-detail bands (the outer edge is the radius)
      { within: 400, rate: 1 },                // near: every tick
      { within: 800, rate: 3 },                // mid: every 3rd tick
      { within: 1200, rate: 8 }                // fringe: every 8th tick
    ],
    budget: 64                                  // optional per-subscriber delivery ceiling (entities per tick)
  }
});
```

`budget` puts a hard per-subscriber ceiling on how many entities one tick delivers: past it the due set trims farthest-first (band, then distance - the fringe fades before the duel next to you), and a trimmed entity stays owed, delivering the moment the budget frees, so motion is throttled, never lost. The ceiling also tightens itself for a subscriber whose socket is backpressured - the server reads each connection's outbound queue as it culls, scaling the budget down smoothly (to a floor of one) as the queue approaches the transport's shedding limit - so a congested client sheds its fringe gracefully instead of having the transport drop arbitrary frames, and a lagging shooter's rewind reach widens automatically with its real delivery cadence. Always-visible entities ride above the ceiling. With `cells: true`, a budget requires `perViewer: true`.

The area-of-interest centre is the subscriber's own entity by default, so a player-centric game needs no extra wiring. A spectator or free-cam whose view is not its own entity calls `view.reportCenter(x, y)` to point culling at where the camera looks (and `view.clearCenter()` to revert); the report rides a volatile send, an unchanged centre is dropped, and it takes effect even on a still board, so panning across a paused scene reveals what is there. A camera that moves every frame can pass `center: { minDelta: 4, minIntervalMs: 100 }` in the options to `shape.smooth(...)`. The first report is immediate. Later reports must move at least `minDelta` world units from the last transmitted point. During the interval the view keeps the latest point, sends it if it qualifies, and cancels pending reports on clear or destroy. Both options default to zero. Reported centers must resolve to finite, safe integer grid endpoints for the configured radius and cell size. An unsupported report leaves the previous center in place; a `centerPolicy` callback can clamp it to a supported point. Ordinary interest uses a bounded flat scan when a query cannot safely or profitably use the index. Cells mode bounds each subscription block, including its one-cell hysteresis margin, to 4096 spatial cells plus the always-visible cell. A configuration exceeding that bound throws with guidance to increase `interest.cell` or reduce `interest.radius`.

> **Authoritative games: gate the centre report.** By default reports are ungated (`centerPolicy: 'any'`) - deliberately, because on self-selecting surfaces (cursors, canvases, geo-dashboards) choosing your own view IS the feature. On a server-authoritative game topic, though, an ungated report is a radar cheat: a modified client recenters replication anywhere on the map. Set `interest: { centerPolicy: 'own-entity' }` to clamp every connection that owns a positioned entity to that entity (spectators - connections whose entity resolves no position - keep the free-cam), or pass a callback `(ctx, center, ownPos) => boolean | { x, y }` to decide per report (return a point to clamp instead of rejecting; a throw rejects). A rejected report behaves like no report, a previously-accepted override is dropped, and clearing is always allowed. It applies identically in cells mode, where the report drives the cell subscriptions themselves. `lod` bands let distant motion fade at a throttled, id-staggered cadence instead of consuming the same bandwidth as a nearby duel; a small hysteresis margin on the band edges stops an entity hovering on a ring from flickering, and an entity entering range (or crossing into a nearer band) is always delivered at once. Relevancy is a delivery preference, never authorization - the `guard` stays the separate auth layer - and the polarity is to over-deliver: a subscriber with no resolvable centre is delivered the whole board. The join snapshot is scoped the same way: a syncing subscriber receives the in-range roster plus the always-visible entities (and always its own entity, its reconciliation basis), not the whole board - entities it later moves toward are caught up on first sight. **Off by default**, gated end to end on `interest != null`, so a topic without it is byte-identical to the broadcast-all path (the gate overhead benchmarks within noise, well under 1%). Culling re-sends an entity only when it actually moved since a subscriber last saw it, which relies on `apply` returning a NEW state object on a change rather than mutating in place - the same contract the broadcast itself already depends on (an in-place mutation makes the authority think nothing changed). At arena scale the cull delivers roughly 90% less per client, and the saving grows with the population. It works single-instance and across the cluster: a topic's owner culls its own local subscribers against the full cluster-wide catalog, and every other instance runs the same cull on the receive side - it keeps a shadow catalog (seeded from the owner's cold-join snapshot so a stationary in-range entity is never missed, then updated from inbound relays) and delivers each of its local subscribers only the relayed updates inside its area of interest. So the last hop to a remote player is culled too, never over-delivered. The inter-instance relay itself still carries every update between instances (the owner cannot cull per remote subscriber, since it does not hold a remote subscriber's centre); trimming that bus traffic is a separate future optimization.

**Distance and density controls.** With `cells: true`, shared delivery keeps ignoring `lod` unless you add `perViewer: true`. This switches the room to indexed per-viewer delivery, including on receiving workers. The server computes each viewer's set and sends individually. The sync reply omits `cells: 1`. Measure CPU before switching a large room.

For example, set `lod: [{ within: 200, rate: 1 }, { within: 500, rate: 2 }]` at radius 500. The outer band gets every second delivery pass during steady motion. Adding `hotspot: { nearest: 50, rate: 4 }` keeps the nearest 50 positioned peers on their normal band cadence and spreads other peers across at least four passes. First sight, band changes, wakeups and final idle delivery can send more. Use `budget` for a ceiling on positioned updates. Run `node bench/smooth-tiers.mjs` from a checkout to compare counts and server time with simulated transport.

In either mode, `sleepKey: state => state.resting ? state.revision : null` sends the sleeping state once per revision. Use the same string or finite number only while the entire replicated state stays equivalent, including its position. Returning `null` wakes the entity. Joins still see the current state and simulation and acknowledgements continue. When a camera or a moving subscriber enters a shared cell, the server sends its sleeping entities once to that subscriber. Existing subscribers receive no extra updates.

**Cell-topic interest (population scale):** per-client culling computes each subscriber's visible set on the server and sends it *per subscriber*, so every client's frame differs and the server encodes once per connection - fine at hundreds of subscribers, a wall at thousands. For a high-population arena, set `interest: { cells: true }` and area-of-interest becomes SUBSCRIPTION instead of server-side filtering:
<!-- doc-code: ambient names="live" -->
```js
export const mega = live.smooth({
  topic: (ctx, arenaId) => `arena:${arenaId}`,
  apply,
  initial: (key) => spawn(key),
  interest: {
    cells: true,                            // grid the world into cell topics
    radius: 1200,                           // how far a subscriber sees (its cell block)
    cell: 256,                              // grid cell size in position units (default 256)
    position: (s) => ({ x: s.x, y: s.y })   // where an entity is; null = always-visible
  }
});
```

The world is gridded into cells; each cell is a topic. The server subscribes each socket to the cell block covering its view - from the subscriber's own entity position by default, or a reported `view.reportCenter(x, y)` for a spectator/free-cam - and (un)subscribes as it crosses cell boundaries (with a one-cell hysteresis margin so hovering on an edge does not thrash). Each changed entity is published to its cell's topic, and because that snapshot is identical to every subscriber of the cell it fans out natively (one encode per cell, uWS does the sends) instead of a per-connection walk. Egress is then **O(cells), not O(subscribers)** - CPU steps aside and bandwidth becomes the binding constraint, which is the goal. A subscriber's own entity still rides the self channel (predicted + reconciled); the client renders it from its own prediction and drops its own key from the cell broadcasts, so there is no ghost twin.

Choose by population: per-client `interest` (above) for a small-to-mid room where each client's view is individual; `interest: { cells: true }` for an arena of thousands. Both leave the `interest`-off broadcast path byte-identical. Requires `svelte-adapter-uws >= 0.6.0-next.46` (the cell-snapshot codec). `hitTest` composes with `cells`: the shooter's candidate set is then its cell subscription - the exact set replicated to it - instead of the per-client relevancy membership, with the same rewind-instant radius gate on top.

Authorize the logical cell topics `__smoothcell:<topic>#<x>,<y>` and `__smoothcell:<topic>#all` in your subscription hook as well as the base topic. A sync or explicit camera placement waits for all required grants. A refusal rolls back new subscriptions. While following a moving entity, the server drops distant cells immediately, keeps granted cells within the hysteresis margin and retries missing grants on subsequent movement. Camera subscriptions belong to each socket, including spectators that position a camera before sync.

For a pure spectator, set `interest.observer: (identity, topic) => roomRoles.get(topic)?.get(identity) === 'spectator'` alongside `cells: true`. Use the normalized identity and resolved wire topic (including `@t/<tenant>/` when scoped). Use the same synchronous lookup on every worker. A throw or non-boolean result rejects sync with `UNAVAILABLE`. A spectator joins without creating an entity. With no camera center, the initial roster contains the current players, including stationary ones, and ongoing updates use the always-visible cell. The spectator uses `view.reportCenter(x, y)` to subscribe to nearby cells. Clearing the center drops those spatial subscriptions. The ordinary `position(state) === null` still marks a replicated entity as always visible. To promote or demote someone, update the room role and resync or reconnect their client.

Cells mode works single-instance and across the cluster. The topic's owner relays each cell frame - with its cell topic - over the smooth coordinator (the same in-order channel and per-owner sequence the base broadcasts ride), and every other instance republishes it natively to its own subscribed sockets through its own codec: no frame bytes or wire ids ever cross the bus. Each instance drives its OWN sockets' cell subscriptions - a joiner's block is placed at sync (on the owner from its ensured entity; on a non-owner from its own entry in the owner's reply), follows the subscriber's own entity via its acknowledgements and relayed updates, and honors a reported `view.reportCenter(x, y)` locally - and the join roster stays cell-scoped on every path. Two residuals to know: a command-less remote entity that `onMissing` teleports beyond its subscriber's block breaks the own-entity follow until a center report or resync, and a shot forwarded from a non-owning instance gates on the rewound-position radius rather than receipt-time cell membership (the same polarity per-client interest has on a cluster - the gate stays server-side either way).

**Hit detection (lag-compensated shooting)** is the latency problem the [room action lag compensation](#lag-compensation) section solves, applied to smoothed entities: by the time a player's shot reaches the server every target has moved on, so a hit that landed on the shooter's screen misses on the server. Declare `hitTest` and the server resolves each shot against the world *as the shooter saw it* - it rewinds every candidate entity to the instant the shooter rendered it, tests the shot against those historical positions, and applies the result authoritatively, with no bit-exact cross-host determinism contract. It builds on `interest` - the shooter's replicated set is the security gate, so `hitTest` requires `interest` (either mode: the per-client relevancy membership, or the shooter's cell subscription under `cells: true`):
<!-- doc-code: ambient names="live" -->
```js
export const arena = live.smooth({
  topic: (ctx, arenaId) => `arena:${arenaId}`,
  apply,
  initial: (key) => spawn(key),
  interest: { radius: 1200, position: (s) => ({ x: s.x, y: s.y }) },
  hitTest: {
    shot: {
      type: 'ray',
      origin: (cmd, state) => ({ x: state.x, y: state.y }),
      dir: (cmd) => cmd.angle,                 // radians, or a { x, y } vector
      maxDist: 900
    },
    hitbox: { shape: 'circle', radius: 24 },   // or { shape: 'aabb', w, h }
    onHit: (ctx, target, info) => {
      ctx.applyTo(target.key, { type: 'damage', amount: 25 });  // authoritative
      ctx.emitEvent('hit', { by: ctx.identity, at: info.point });
      return { stop: true };                   // stop at the first body hit
    }
  }
});
```

```svelte
<script>
  const view = arena.smooth(arenaId, { apply, initial: { x: 0, y: 0 } });   // client: initial is a plain placeholder value (the server may use (key) => state)
  view.onEvent((e) => { if (e.type === 'hit') spark(e.data.at); });

  function onfire(angle) {
    view.shoot({ angle });   // fire-and-forget; the framework stamps the timing
  }
</script>
```

How it behaves:

- **The server limits rewind time.** The client reports the instant it rendered the scene and echoes a server timestamp. The server estimates uplink delay from recent round trips, adds the interpolation delay, and caps the result at `maxRewindMs`. The echo must be positive, finite, and no older than the greater of one second or twice `maxRewindMs` plus one broadcast interval. This accommodates round trips longer than the one-way rewind cap. Missing, stale or future echoes allow only the capped interpolation delay. Without a usable render time the server uses the present.
- **The candidate set is the shooter's replicated set, evaluated at the rewind instant.** You cannot rewind or hit an entity that was never replicated to the shooter, so the candidate set is exactly the `interest` membership - the per-client relevancy set, or under `cells: true` the entities in the shooter's subscribed cells - and the client supplies none of it: it cannot widen the set. Membership is measured geometrically at the rewound instant, not at receipt: a target the shooter had on screen when it fired is a valid hit even if it drifted out of range while the shot was in flight, and one that drifted in only after the shot was fired is not.
- **Narrowphase is yours to pick.** Give a declarative `hitbox` (`{ shape:'circle', radius }` or `{ shape:'aabb', w, h }`) and the framework runs the ray test, or supply `resolve(shot, target, ctx)` for custom geometry. Either way the framework owns the rewind and the candidate gate, and the rewound `target.state` carries the time-correct stance - a crouch or a raised shield that was up when the shooter fired is honored.
- **`onHit(ctx, target, info)` is the consequence, run nearest-first.** `target` is `{ key, pos, state }` (rewound) and `info` is `{ dist, point, fraction, rewindAt, rewindMs, fallback }`. `rewindMs` is the server-applied rewind duration in milliseconds, after the measured reach and `maxRewindMs` bounds; it is `0` when no rewind is requested or `fallback: true` uses current state because history could not serve the rewind. Forward this duration in a hit event to display it; `rewindAt` is on the room's monotonic clock and must not be subtracted from `Date.now()`. Inside it, `ctx.applyTo(victimKey, cmd)` applies an authoritative cross-entity mutation - a hit dropping the victim's health, a server-initiated update the victim still receives, so its own prediction is undisturbed - and `ctx.emitEvent(type, data, opts?)` signals the hit on the `view.onEvent` channel (the shooter's hit marker and the victim alike see it; `opts.key` overrides the event key, default the shooter; under `interest.cells`, non-global events route to `opts.pos`, `opts.entity`, or the shooter's cell unless `{ global: true }` is passed). The ray penetrates by default - `onHit` fires for every body it passes through, nearest first - so return `{ stop: true }` for the common hitscan-blocks-on-the-first-body case. `onHit` may be async.
- **`view.shoot(cmd)` is fire-and-forget and never predicted.** A shot owns no entity state to predict, so it bypasses the prediction ring entirely; its outcome arrives as a discrete `view.onEvent`, not a reconciliation, and a lost shot is yours to retransmit (the framework never does). Inert on a topic declared without `hitTest`.
- **Safe by construction.** The rewind never extrapolates; a candidate whose path straddles a death/respawn gap misses rather than resolving against a phantom position between the corpse and the spawn point; and a hostile, out-of-window, or replayed render-time (a captured shot resent to re-resolve an old enemy lineup) fails safe to the current position - every ambiguity favors the defender.

The one knob to understand is **`maxRewindMs`** (default `100`): the furthest back any shot may rewind, i.e. the worst-case "shot around the corner" a defender can eat. It is the security-critical setting - a latency-faker can at most look like a real player at this latency. The default is competitive and defender-friendly for a ~60Hz topic (it fully compensates a good connection - uplink plus interpolation - while bounding the peeker's advantage to about one body-width at speed); raise it to favor the shooter or support a high-ping community (the casual value is `1000`), but keep it at or above one interpolation delay (~`2 x tickMs`) or honest players whose interp buffer alone exceeds it clamp every shot.

Other knobs (all optional): `teleportThreshold` (position units - abort the rewind for a candidate whose path jumps more than this across the rewind bracket; off by default, since the always-on gap guard already covers respawns), `broadphase: { maxDist, cone }` (tune the distance / cone-of-fire cull; `cone` is a cosine in `[-1, 1]`), `position` (the function the rewind and candidate gate read; defaults to `interest.position`), and `detectionHook`. The interpolation leg of the reach is **server-measured and never client-trusted** by design - that is the trust boundary the whole rewind window rests on. For application-owned projectiles, see [custom projectile simulation](./docs/custom-projectiles.md).

> **Coordinate spaces.** `hitTest.position` defaults to `interest.position` so the rewind gate and the relevancy set share one space. Supplying a *custom* `position` in a different coordinate space makes the framework skip the rewind-instant candidate gate (mixing spaces would be unsound) and fall back to receipt-time membership - still interest-space correct, just not rewind-instant precise. Keep `hitTest.position` and `interest.position` in the same coordinate space unless you have a specific reason not to.

**`detectionHook`** is optional. When render timing is available it receives `{ identity, minUplink, maxUplink, reach, interpDelay, divergence, ackMissing }`. `ackMissing` means that this sample had no usable echo. The uplink estimates may still reflect earlier samples. These measurements depend on client reports and ordinary network jitter. A throwing hook does not change the result. A quick reconnect under the same identity retains the timing history for up to `maxRewindMs`, with space for 1,024 recently departed players per topic.

**`defenderAllowance`** (opt-in, off by default) leans further toward the holder than the flat `maxRewindMs` cap does, but only for the case that stings most - getting shot after reaching cover. Because the framework has positions, not occlusion, you supply `defenderAllowance: { exposure(shooterState, targetState), allowanceMs }`: `exposure` is your wall / cover test (do these two see each other), and a candidate visible to the shooter at the rewind instant but occluded by `min(now, rewindAt + allowanceMs)` - it reached cover within the window - is dropped from that shot. It is **strictly subtractive**: it can only ever turn a hit into a miss, never the reverse, so it can never help a shooter regardless of how your occlusion relates to the shot geometry; a throwing `exposure` fails safe to no grace; and `allowanceMs` only ever relaxes `maxRewindMs` toward the present, never past it. Leave it off to favor the shooter within the cap (the default); turn it on, tuned to your arena, to give a holder who reached cover the benefit of the doubt.

Requires `svelte-adapter-uws >= 0.6.0-next.29` - the client echoes the server-authored stamp the rewind window is computed from. **Off by default and gated end to end on `hitTest`**, so the broadcast hot path and the wire are byte-identical when it is off. Works single-instance and across the cluster: a shot from an instance that does not own the topic is measured at that edge (the replay defense and the latency picture run against the reconstructed owner clock) and forwarded as bounded durations to the owner, which resolves it on its own ring axis - the inter-instance hop is never folded into the rewind window. Forwarded shots need a coordinator that carries them (`svelte-adapter-uws-extensions >= 0.6.0-next.21`); on an older coordinator a non-owner's shot stays inert.

**Server logic (`onTick`)** is the hook for everything the players do not command: knockback and other server forces, deaths and respawns, scripted movers, NPCs. Without it, `live.smooth` state changes only through client commands (plus `hitTest`'s `applyTo` inside a shot); with it, your server code runs once per authoritative tick - after the command drain, before the broadcast - so it reads the tick's settled states and everything it writes broadcasts atomically with that same tick:
<!-- doc-code: ambient names="live" -->
```js
export const arena = live.smooth({
  topic: (ctx, arenaId) => `arena:${arenaId}`,
  apply,
  initial: (key) => spawn(key),
  onMissing: simulate,               // drives entities between commands - including server entities
  onTick(world, t) {
    for (const { key, state } of world.catalog()) {
      if (state.hp <= 0 && t >= state.respawnAt) {
        world.set(key, spawn(key));                        // respawn: replace + broadcast this tick
      }
    }
    if (world.get('npc:guard') === undefined) {
      world.ensure('npc:guard', { x: 400, y: 60, hp: 80 }); // a server entity: no connection owns it
    }
    world.applyTo('u7', { type: 'impulse', dx: 0, dy: -12 }); // through your shared apply, next tick
  }
});
```

The `world` view is the whole surface: `topic` (the resolved room name - one hook serves every room of its topic family, so per-room server state like a projectile world keys off it), `get`/`catalog` (reads), `set(key, state)` (replace + broadcast + wake - teleports, respawns), `applyTo(key, cmd)` (through the shared `apply`, exactly like the shot context's `applyTo`; lands on the next tick, since commands land on drains), `ensure(key, initialState?)` (a server entity - it starts active so `onMissing` drives it from its first tick, is remote to every client like any other peer, is fully hit-testable, and lives until `remove`; omitting `initialState` seeds it like a client entity, including from a warm-handoff snapshot), and `remove(key)` (departure broadcast). Everything composes downstream unchanged - interest culls NPCs like players, cells mode routes their updates to cell topics, `hitTest` rewinds them. An NPC that shoots needs no lag compensation (server aim has zero latency): resolve its attack in `onTick` and `applyTo` the victim.

Active ticks follow monotonic deadlines, so callback work does not add to every tick period. A delayed timer runs every owed tick, up to eight per timer callback with a yield to other work in between, so simulation time keeps pace with wall time when timers fire late, as long as a tick costs less than `tickMs`. A room catches up at most two seconds or 120 ticks of debt, whichever is less, and older debt is dropped. When two bursts of eight ticks in a row end owing more than they started, the room drops its debt and waits a full period, and does so again after every further burst that loses ground, so an overloaded room slows down instead of running back to back. A single slow tick, such as a garbage-collection pause, keeps its debt and is paid off. In `onTick`, `world.tickHealth()` reports current `lagMs`, `peakLagMs`, `lateTicks` that started at least one period late, `droppedTicks`, `overrunBackoffs`, and `achievedHz` from the last completed one-second-or-longer active sample. `achievedHz` starts at `null` on wake, and counts and peak lag are local to the room record. Use `tickMs` for fixed simulation steps and the hook's `t` for wall-clock deadlines. Catch-up ticks can share a wall timestamp.

Three things to know. Ticking stays demand-armed: when every entity rests, ticks - and `onTick` - stop until the next command or sync; return `true` from `onTick` to request the next tick anyway (the heartbeat for time-based logic like respawn timers - return it while timers are pending, and the topic goes fully idle when you stop). On a cluster, `onTick` runs on the topic's owning instance only (where the authoritative tick runs); server entities live with that tick, and after an ownership handoff the new owner's first `onTick` simply re-ensures them (with `snapshot: true`, their states recover through the same warm-handoff path as everyone else). And server entities share the key space with client identities, so give them their own namespace (an `npc:` prefix) - a client whose identity matched a server key would take the entity over at sync. A throwing `onTick` never kills the tick. Off by default; requires `svelte-adapter-uws >= 0.6.0-next.47`.

Use `onEmpty(topic)` to release per-room state when the instance discards a room after its last entity or local subscriber leaves. It runs once, synchronously, after cleanup; an ownership handoff with local subscribers does not count as empty. A later join creates a fresh record. A throwing hook does not interrupt cleanup.

**Wire views (`wire`)** shrink what crosses the wire when the simulation state is rich. The binary framing is already compact, but any state beyond a bare `{x, y}` rides inside it as a JSON string - and a real game state (velocities, animation, counters, flags) serializes to kilobytes of spelled-out field names and full-precision doubles, per entity, per tick; the command batch pays the same field-name price at the command rate. Declare the state's compact wire form once, in the shared module both sides import (exactly like `apply`):
<!-- doc-code: ambient names="live" -->
```js
// shared/wire.js - the app owns its wire format
export const wire = {
  state: {
    pack: (s) => [s.x, s.y, s.vx, s.vy, s.anim, s.frame, s.hp],
    unpack: (a) => ({ x: a[0], y: a[1], vx: a[2], vy: a[3], anim: a[4], frame: a[5], hp: a[6] })
  },
  command: {
    pack: (c) => [c.keys, c.commandId],
    unpack: (a) => ({ keys: a[0], commandId: a[1] })
  }
};

// server topic and client channel declare the SAME pairs:
export const arena = live.smooth({ topic, apply, initial, wire });      // server
const view = arena.smooth(arenaId, { apply, initial: { x: 0, y: 0 }, wire });           // client
```

States pack at every client delivery - tick updates, acknowledgements, the sync roster, cell snapshots - and unpack on the client before prediction and interpolation consume them; within a tick, each distinct entity state packs once and is reused across updates, culled deliveries and acknowledgements. If a peer's state fails to pack for a sync, the server reports the error and omits that peer from the reply. A failure packing the joining connection's own state refuses its sync. Commands (and shots) pack on transmit and unpack at the server's RPC entry, where a malformed packed command is dropped, never applied. Two guarantees make this safe to reach for. Everything internal runs on the full state - the authority, lag-compensation rewind, interest culling, the cluster relay and shadow catalog, the warm-handoff snapshot - each instance packs independently at its own client edge, so `interest`, `cells`, `hitTest`, and the cluster compose untouched. And the client's prediction always replays its ORIGINAL command objects - packing touches only the transmit copy, so quantizing in `pack` (rounding floats to a few decimals is the biggest single win) costs at most a sub-threshold reconciliation nudge, which the correction machinery absorbs by design. Off by default - without `wire`, every frame is byte-identical to before. Requires `svelte-adapter-uws >= 0.6.0-next.49`.

---

## Shared documents

`live.doc()` / `live.map()` / `live.array()` merge edits for collaborative state such as boards, forms, and text. Local edits apply immediately to a replica, and concurrent accepted edits converge. The helpers share a namespace per tenant and one for the untenanted scope. Use one declaration for each document and disjoint topic ranges across workers and deployments. Duplicate literals, identical resolver source, and detectable worker-local overlaps are refused. Set `maxUpdateBytes` (positive safe integer, defaults to the smaller of 256 KiB and the document limit) and `maxDocumentBytes` (safe integer of at least two bytes, defaults to 1 MiB) to set per-declaration limits. The document limit also covers pending state and snapshots loaded from persistence or other workers. During sync the server tells the client the update limit and the adapter's configured WebSocket payload limit. If the reply omits them, the client uses 256 KiB for the update and 1 MiB for the encoded frame. A transaction or reconnect upload above either limit is discarded locally with `UPDATE_TOO_LARGE` before it is sent. The view's `lastRefusal` exposes this error and the authority's `UPDATE_TOO_LARGE`, `DOCUMENT_TOO_LARGE`, and `MALFORMED_UPDATE` refusals. The affected replica reloads accepted state.

In development, a document keeps its replica across a hot reload when the
topic string or resolver source stays the same. Editing the resolver source
creates a new declaration. If it resolves to an old name, sync returns
`UNAVAILABLE` while the previous replica is mounted or saving. Close the
old connections and let persistence finish. The document channel retries
while connected. Configure persistence before changing resolvers if you
need edits to survive unloading the last replica.

The server declares a document like any other live export:

```js
// src/live/board.js
import { live } from 'svelte-realtime';

export const board = live.map({
  topic: (ctx, boardId) => 'board:' + boardId,
  guard({ user }) {
    const role = roleFor(user);
    return { read: role !== null, write: role === 'editor' || role === 'owner' };
  },
  persist: {
    load: (topic) => db.loadSnapshot(topic),          // bytes or null for a new doc
    store: (topic, bytes) => db.saveSnapshot(topic, bytes)
  }
});
```

And the component mutates the store directly - no transaction objects, no flush, no await:

```svelte
<script>
  import { board } from '$live/board';

  let { boardId, selected } = $props();
  const cards = board.map(boardId);
  $effect(() => () => cards.destroy());

  function rename(id, title) {
    cards.set(id, { ...cards.get(id), title });   // applies locally now, merges everywhere
  }
</script>

<input value={cards.get(selected)?.title ?? ''} disabled={cards.readOnly}
       oninput={(e) => rename(selected, e.target.value)} />

{#each [...cards.entries()] as [id, card] (id)}
  <Card {...card} />
{/each}
```

The three declarations differ only in what the component-side factory returns. The generated `$live` factory uses `svelte-realtime/doc` to acquire each view. In components, call the factory to mount a view and import `DocView` from that subpath for a shared `instanceof` check. `live.map` gives the keyed container directly (`get` / `set` / `delete` / `entries` / `keys` / `size`); `live.array` gives the ordered container (`at` / `push` / `insert` / `delete` / `length` - positions are stable under concurrent insert/delete because every element carries its own identity); `live.doc` gives the root handle for documents that mix shapes:

```js
const doc = board.doc(boardId);
const layers = doc.array('layers');   // ordered
const meta   = doc.map('meta');       // keyed
const title  = doc.text('title');     // collaborative text (concurrent character edits)
doc.transact(() => { meta.set('a', 1); meta.set('b', 2); });  // one atomic wire update
```

All named containers share the topic's single update stream. Reads are rune-backed and granular - a write to one map key re-renders only readers of that key - and multiple components mounting the same document share one replica through a reference-counted cache, so `destroy()` is safe to call per component.

How it behaves:

- **Local-first by construction.** Reads never await the network (the page renders offline); a write returns synchronously and the template re-renders against the just-written value in the same tick. Accepted updates merge everywhere. A size refusal discards optimistic changes the server has yet to accept and reloads the document on the current connection.
- **Reconnect and offline are one mechanism.** On every connection open the store runs one idempotent exchange: it tells the server what it has (a compact state vector), receives exactly the missing changes, and uploads exactly what the server lacks. The local replica IS the offline queue - the exchange uploads pending changes within the negotiated limits, and overlapping updates merge idempotently. Any lost frame in between (backpressure, anything) is detected as a dependency gap and self-heals through the same exchange.
- **The guard returns an access record.** `{read, write, comment}` per connection per document: a boolean widens to all three rights (`guard: () => user != null` never learns the record shape), a partial record defaults missing rights to false (`{read: true}` is a viewer). The server re-evaluates the current guard at sync and before every inbound write; a write downgrade takes effect without a client-controlled resync. Keep the guard cheap enough for each edit and consult current authorization state where rights are mutable. Keep guards side-effect free: a pending write repeats its own policy if a sync refusal was observed while it waited. A pending asynchronous check cannot write after its mount, declaration or permission has been superseded. The client's displayed access refreshes on sync. Read-only mounts surface `readOnly` so the UI disables inputs up front - their mutators throw rather than silently fork the local view with edits the server will reject. The `comment` right is carried in full for the coming rich-text marks surface; granting it changes nothing yet. No guard means everyone connected can read and write (a one-time production warning says so). A connection may hold up to 128 distinct mounts of one document and 1,024 document mounts in total. Pending distinct mount IDs count until their sync settles; repeating an ID shares its reservation. Re-syncing an existing mount does not consume another slot. A sync that would exceed either bound fails with `RATE_LIMITED`; close unused stores to release capacity. Closing one store preserves the other mounts of that document, and connection close releases them all.
- **Persistence is two hooks on a framework schedule.** `load` runs once per cold document (simultaneous joiners coalesce onto one call); `store` receives the compacted full state - debounced 2s after the last edit, forced at least every 10s under sustained editing, compacted every 200 updates, and flushed once when the last subscriber leaves, so an edit-then-disconnect is never lost. Knobs: `debounceWait`, `debounceMaxWait`, `snapshotEvery`, `persistOnEmpty`, `onError`. Omit `persist` entirely for an in-memory document. Snapshot size or format refusals have typed codes on budget-aware authorities. For unexpected loading or adapter-plugin failures, inspect the server RPC `onError` cause and correlate the request ID with the operational event.
- **Status is on the store**: `synced` (this connection completed its exchange), `degraded` (the exchange is failing and retrying - also folded into the shared `health` store), `access`, `readOnly`. Documents survive dev-server hot reloads with their unsaved edits intact.
- **The wire is negotiated.** Document frames ride the binary wire per connection (`crdt.protocol:1`) and degrade transparently to JSON envelopes; updates ride a reliable no-reply send (never the volatile drop tier - a dropped edit would desync the document, a buffered one merely arrives late).

Values are plain JSON values with replace-on-write semantics (`m.set(k, { ...m.get(k), title })`); nested collaborative structures are sibling named containers on the same document, not nested values. Presence (who is here, where their cursor is) stays a sibling concern - pair a document with `live.multiplayer()` / the cursor plugin; ephemeral state never belongs in the document.

### Document limits and validation

The default client update limit is 256 KiB and the default retained document limit is 1 MiB. Set `maxUpdateBytes` and `maxDocumentBytes` in bytes. An omitted update limit is capped at the document limit. The retained limit includes pending edits. The negotiated WebSocket frame limit also applies, including the cost of representing bytes as numbers on JSON connections. Configuration overrides and validation require an adapter with `features.documentBudget`, such as `0.6.0-next.99`.

Use `guard` for access and `validate` to decide whether to accept the resulting content. The same options work on `live.doc`, `live.map` and `live.array`. This single-worker example accepts a small list of display labels.

```js
import { live } from 'svelte-realtime/server';

export const labels = live.map({
  topic: 'labels',
  guard: ctx => Boolean(ctx.user),
  maxUpdateBytes: 4096,
  maxDocumentBytes: 65536,
  validate(ctx, candidate) {
    const labels = candidate.getMap('root');
    return labels.size <= 100 && [...labels.values()].every(
      value => typeof value === 'string' && value.length <= 60
    );
  }
});
```

Validation runs synchronously on an isolated Yjs document. Returning `false` refuses the edit with `VALIDATION`. Return `true` or no value to accept. Throw a `LiveError` for an application refusal. Unexpected exceptions stay on the server and the writer receives `INTERNAL`. The third argument gives the tenant-qualified topic and source. An ordinary `persist.load` snapshot is validated with a null context and source `load`. A submitted edit uses the writer context and source `client`. Keep the callback pure and do not retain the candidate. A refused writer discards optimistic changes, reloads the accepted version and exposes `lastRefusal`, including `UPDATE_TOO_LARGE` or `DOCUMENT_TOO_LARGE` for byte limits.

Validation adds work proportional to the document size. On Windows x64, Node 24.13.1 with the next.99 adapter, six alternating rounds of `node bench/doc-admission.mjs --shared` measured median local write time of 9.87 to 244 microseconds with validation enabled on a 4 KiB map and 7.93 microseconds to 11.88 ms on a 1 MiB map. A 1 MiB shared snapshot with validation took about 25 ms before network or database latency. These are single-key edits with a 2 MiB limit. Prefer small documents and benchmark the actual policy at your write rate.

When `platform.crdt` is present and you set `validate` or `maxDocumentBytes`, you must [configure atomic storage](docs/crdt-cluster.md#atomic-document-admission) on every worker.

### Running across a cluster

Each socket can hold up to 128 mounts per document and 1,024 across documents. Up to 1,024 sync requests can wait for admission on a socket. The server rejects excess requests with `RATE_LIMITED`. Destroy a channel when the view closes, even during the first sync, to release the mount.

Document channels reconcile in the background every 30 seconds so a dropped final update can converge without another edit or reconnect. Configure all generated `live.doc()`, `live.map()`, and `live.array()` channels in `vite.config.js` with `realtime({ crdt: { reconcileIntervalMs: 10000 } })`. Use `0` to disable background reconciliation; invalid values retain the adapter default. Finite intervals are capped at `2147483647` ms before reaching the adapter. Text views acquired from a document use that document's channel and cadence.

On a single process, documents are correct out of the box. Behind a load balancer, two people editing one document land on different instances - so clustered deployments must wire the CRDT coordinator from the extensions package, or the instances will not converge and each will overwrite the others' persisted snapshot:

```js
// hooks.server.js (or wherever you wire the Redis bus)
import { createCrdtCluster } from 'svelte-adapter-uws-extensions/redis/crdt';

platform.crdt = createCrdtCluster(redisClient);   // alongside platform.redis / platform.presence
```

See [cluster document sync](docs/crdt-cluster.md) for the coordinator contract
and how to opt into typed state vectors and replies with `binaryBytes: true`.

For documents using ordinary persistence, the document layer detects `platform.crdt` and routes through it automatically: every instance keeps its own replica and serves its own subscribers (no extra hop), edits relay to peers within their retained limits, and a cold-joining instance pulls the latest from a live peer. One instance at a time writes a topic's snapshot (a per-topic lease), and it writes its replica's full state at write time, so instances never store divergent snapshots side by side. When the lease moves to another instance, the new writer first merges the stored snapshot into its replica and passes what that adds to its subscribers and peers, so an edit that only the previous writer held (its relay was lost) survives the handover. That merge needs a coordinator that reports fresh leases (`acquirePersistDetailed`); with one that only offers `acquirePersist`, the new writer replaces the stored snapshot with the state its peers agreed on, and such an edit is lost. Without it the document family still works - it just runs single-instance, which is correct on one process and divergent across a cluster.

Requires Svelte 5 (the stores are rune classes) and svelte-adapter-uws 0.6.0-next.25 or newer.

---

## Webhooks

Bridge external HTTP webhooks into your pub/sub topics.

```js
// src/live/integrations.js
import { live } from 'svelte-realtime/server';

export const stripeEvents = live.webhook('payments', {
  verify({ body, headers }) {
    return stripe.webhooks.constructEvent(body, headers['stripe-signature'], webhookSecret);
  },
  transform(event) {
    if (event.type === 'payment_intent.succeeded') {
      return { event: 'created', data: event.data.object };
    }
    return null; // ignore other event types
  }
});
```

Use the handler in a SvelteKit endpoint:

```js
// src/routes/api/stripe/+server.js
import { stripeEvents } from '$live/integrations';

export async function POST({ request, platform }) {
  const body = await request.text();
  const headers = Object.fromEntries(request.headers);
  const result = await stripeEvents.handle({ body, headers, platform });
  return new Response(result.body, { status: result.status });
}
```

The flat `live.webhook(...)` above is an alias for `live.webhooks.inbound(...)`; both keep working.

---

## Outbound webhooks

The mirror of inbound: `live.webhooks.outbound(sources, config)` fires an HTTP POST to an external endpoint whenever one of the `sources` topics publishes. Use it to forward your events to other systems - Slack, a partner's API, an internal pipeline.
<!-- doc-code: ambient names="live" -->
```js
// src/live/integrations.js
export const slackAlerts = live.webhooks.outbound(['alerts'], {
  url: 'https://hooks.slack.example/services/T000/B000/xxxx',
  secret: process.env.WEBHOOK_SECRET,         // optional HMAC-SHA256 signing
  transform: (event, data) => ({ text: `[${event}] ${data.message}` })
});
```

That's the whole wiring - no `+server.js`, no client code. It fires on every `platform.publish('alerts', ...)` (local or cluster-relayed). The body defaults to `{ event, data }`; return `null` from `transform` to skip an event.

#### Cluster delivery: at-least-once, leader-gated

In a single process every publish fires the webhook once. In a cluster every replica receives the published event, so to fire it **once** wire a leader (the same one cron uses):
<!-- doc-code: ambient names="configureCron" -->
```js
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
configureCron({ leader: createLeader(redis).isLeader });
```

With a leader configured, only the leader replica POSTs; without one, every worker fires (correct for single-process, the same footgun cron has). Delivery is **at-least-once**, not exactly-once - strict exactly-once over HTTP is unachievable (a dropped *response* is indistinguishable from a dropped *request*, so the only safe action, retry, is also what can duplicate). Every POST therefore carries an `idempotency-key` header (stable across retries **and** across a leadership-transition double-fire), so **make your receiver idempotent** and it is effectively-once. When you set a `secret` the default key is **keyed** with it (an outsider who can trigger the same publish still cannot precompute the key to replay or suppress a delivery); without a secret it is a plain content hash (predictable - set a secret or supply your own `idempotencyKey: (event, data) => yourId`).

#### SSRF protection

Outbound delivery is a classic server-side request forgery (SSRF) surface, so the guard is **on by default and covers the whole request**, not just the configured URL:

- **Private/loopback/metadata ranges are blocked** (strict by default) at definition time for a static `url` and at fire time for a dynamic `url: (event, data) => ...`.
- **DNS rebinding is closed.** A DNS-name target is resolved, **every** resolved address is range-checked, and the connection is **pinned** to the validated address - a public-looking name that resolves to `169.254.169.254` or a private host is rejected, and it cannot rebind between the check and the connection. The `Host` header and TLS certificate validation still use the original hostname.
- **Redirects are re-checked on every hop** (up to `maxRedirects`, default 5): a `3xx` to a private host, a non-http(s) scheme, or an https->http downgrade is refused, and redirect loops are detected. (A plain `fetch` would silently follow such a redirect - this does not.)
- A blocked URL throws at definition or calls `onFailure` at fire time; it never reaches the network.

To reach an internal endpoint on purpose, set `urlMode: 'allowlist'` + `allow: [...]` for a **public** host, or - for a **private** host - `urlMode: 'off'` (the explicit range opt-out; the http(s) scheme gate still applies) paired with a `validateUrl` that allows exactly that host. `validateUrl` is an **additional** restriction (logical AND): it can only narrow the allowed set, never re-open a blocked host, and it may be `async`. Supply a custom `resolve(hostname)` to use a hardened resolver. Validated DNS pins are cached per host for `pinCacheMs` milliseconds: the default is 30000 with the built-in resolver, or 0 with a custom `resolve`. Set `pinCacheMs: 0` to disable caching; an explicit positive value enables it for a custom resolver. Cached addresses remain validated and pinned, with DNS changes observed after the cache expires.

#### Delivery

Delivery runs over `node:http`/`node:https` (no extra dependency). Each POST is retried with **jittered** exponential backoff (default 3 attempts, 100ms - 5s) on a 5xx / 429 / network error / timeout; a 4xx (other than 429) is a permanent client error and is not retried. When `secret` is set the delivery is signed Stripe/GitHub style: the HMAC binds `<unix-seconds>.<body>`, sent as `x-webhook-signature: sha256=<hex>` with the timestamp alongside as `x-webhook-timestamp`, so a captured (body, signature) pair stops verifying once it is stale instead of replaying forever. During a rotation (`previousSecret` set) the signature header carries two comma-separated entries, current key first, so a receiver should split on commas and accept when **any** entry matches - that convention makes it rotation-proof with either a single or a dual header. The per-attempt `timeoutMs` covers DNS, connect, TTFB and body; user callbacks are bounded by `callbackTimeoutMs`. Exhausted retries (and blocked URLs / bad payloads / blocked redirects) call `onFailure(err, event, data, attempts)` - the error never contains the `secret`, the signature, or URL credentials (failure messages carry only the URL's origin).

Receiver verification contract (implement exactly this on your endpoint):

```js
import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_S = 300; // 5 minutes of clock skew / replay window

function verifyWebhook(headers, rawBody, secrets) {
    const entries = String(headers['x-webhook-signature'] || '').split(',');
    const matches = (material) =>
        secrets.some((s) => {
            const expected = 'sha256=' + createHmac('sha256', s).update(material).digest('hex');
            return entries.some((e) => {
                const a = Buffer.from(e), b = Buffer.from(expected);
                return a.length === b.length && timingSafeEqual(a, b);
            });
        });
    const ts = headers['x-webhook-timestamp'];
    if (ts !== undefined) {
        // Current scheme: reject stale deliveries BEFORE checking the HMAC.
        if (!/^\d+$/.test(ts)) return false;
        if (Math.abs(Date.now() / 1000 - Number(ts)) > TOLERANCE_S) return false;
        return matches(`${ts}.${rawBody}`);
    }
    // Transition only: legacy body-only signatures (no timestamp header) from
    // a sender that has not upgraded yet. These carry no freshness guarantee -
    // drop this branch once every sender emits x-webhook-timestamp.
    return matches(rawBody);
}
```

The freshness check is what closes capture-replay: without it any observed (body, signature) pair re-verifies indefinitely. Keep `TOLERANCE_S` small (5 minutes is the sender's contract) and prefer `https` webhook URLs so the signed material is not observable on the wire in the first place. Note also that the signature, timestamp, and `idempotency-key` headers are **not** forwarded across a redirect to a different origin - a cross-origin redirect target receives the body and `content-type` only, so a validly-signed payload can never be smuggled to a third host through an open redirect (set `maxRedirects: 0` to refuse redirects entirely).

#### Options

| Option | Default | Description |
|---|---|---|
| `url` | (required) | Destination URL, or `(event, data) => string \| Promise<string>` for a per-event URL. SSRF-checked. |
| `transform` | `{ event, data }` | Build the POST body. Return `null` to skip the event. |
| `secret` | - | HMAC-SHA256 signing secret; signs `<timestamp>.<body>` (`x-webhook-signature` + `x-webhook-timestamp`) and keys the default idempotency key. |
| `previousSecret` | - | The retiring secret during a key rotation. While set, the signature header carries two comma-separated entries (current key first), so receivers holding either key keep accepting while the fleet converges; drop it once every receiver has the new key. Requires `secret`. |
| `idempotencyKey` | keyed/content hash | Override the `idempotency-key` header value. |
| `retry` | `{ attempts: 3, initialDelayMs: 100, maxDelayMs: 5000, backoffMultiplier: 2 }` | Retry policy (jittered). |
| `timeoutMs` | `10000` | Per-attempt timeout (DNS + connect + TTFB + body). |
| `callbackTimeoutMs` | `10000` | Timeout for each user callback (`transform` / `url` / `validateUrl` / `resolve` / `idempotencyKey`). |
| `maxRedirects` | `5` | Redirect hops to follow; every hop is re-gated. `0` refuses all redirects. |
| `urlMode` | `'strict'` | SSRF posture: `strict` (range-check + DNS pin), `allowlist` (+ host in `allow`), or `off` (no range check / no pin; scheme gate stays on). |
| `allow` | - | Allowlisted hostnames for `urlMode: 'allowlist'`. |
| `validateUrl` | - | Additional restriction `(url) => boolean \| Promise<boolean>`, ANDed with the built-in guard on every hop. Narrows only. |
| `resolve` | `node:dns` | Custom DNS resolver `(hostname) => address \| address[] \| Promise<...>` for the pin. |
| `onFailure` | - | Called on delivery failure after retries (or on a blocked URL / payload / redirect, or an event past the limits below). |
| `maxConcurrent` | `64` | Deliveries in flight at once for this webhook. A delivery keeps its slot through its retries, backoff and timeouts, so the webhook carries at most `maxConcurrent` events per delivery time: 128 events/s to a 500 ms endpoint, about 2 events/s to one that times out on all 3 default attempts. With a leader only the leader delivers, so this is the cluster's ceiling. `Infinity` lifts the limit. |
| `maxQueued` | `10000` | Events waiting for a delivery slot. An event past both limits is not sent: `onFailure(err, event, data, 0)` receives a `LiveError` with code `OVERLOADED` (without `onFailure`, the first rejection of an episode reaches `onError('webhook', err)`). The dead-letter queue does not keep it, so an overflow burst never evicts failed deliveries; keep it from `onFailure` if it must be replayed. |

### Dead-letter queue

Enable the **dead-letter queue** to retain events for inspection and replay when delivery is blocked or exhausts its retries. By default the server reports an undeliverable event via `onFailure` and drops it.
<!-- doc-code: ambient names="realtime" -->
```js
// hooks.ws.js
export const { open, close, message, unsubscribe, init, shutdown, admin } = realtime({
  webhooks: { deadLetter: true }, // default bounded in-memory store; pass a store instance for a cluster
  admin: { requires: (request) => request.headers.get('authorization') === `Bearer ${process.env.ADMIN_TOKEN}` }
});
```

`configureWebhooks({ admission })` and `realtime({ webhooks: { admission } })` gate first attempts. Pass `true` for the adapter's in-process `createWebhookAdmission()`, a gate with `take(destination)` for shared admission, or `false` or `null` to disable it (the default). The adapter awaits `take(destination)` and charges one unit per pinned address on the initial hop. See `createWebhookAdmission` in `svelte-adapter-uws/plugins/webhooks` for its address and redirect rules. Redirects cost no additional units. A definite refusal (`false`, including the integer `0` from a shared backend) sends no request. A throwing gate admits. An initial delivery refusal calls `onFailure` with `WEBHOOK_ADMISSION_DENIED` and zero attempts. Both initial and replay refusals emit `webhook.admission.denied` and increment `svelte_realtime_webhook_admission_denied_total`. Enable a dead-letter store to keep refused events. The store retains application payloads and is opt-in. Inspect or replay these records through the authenticated admin routes below or with `getDeadLetter()` and `replayDeadLetter()`.

| Command | Does |
| --- | --- |
| `GET /__realtime/dlq` | Counts-only summary: `{ total, byTopic, oldest, newest }`. |
| `GET /__realtime/dlq/<topic>` | The retained records for a topic, including the event data. With a store that pages, which the built-in store does: one page, newest failure first, selected by `?limit=` (1 to 1000, default 100), `?maxBytes=` (1 to 67108864, default 1 MiB of event data; a larger record comes alone) and `?after=<next>`; the answer carries `next`, continue while it is a string, and a value out of range or a cursor the store refuses answers 400. A store without `page` answers its first `limit` records (default 100) and no `next`. A record that cannot be serialized (a BigInt, a cycle) is listed with `data: null` and `unserializable: true`. With the built-in store every worker has its own queue and its own cursors, so page through one worker or use a shared store. |
| `POST /__realtime/dlq/<topic>/replay` | Replay. Body `{ dryRun?: boolean, ids?: string[], limit?: number }` - a dry-run reports what would replay; a confirm re-fires each event and removes it on success. One call handles the first `limit` records in store list order (default 100, max 1000; the in-memory store lists newest first), or up to 1000 named `ids`, in which case `limit` is validated but not applied. Replayed records leave the queue. Records with `failed`, `admission-denied` or `webhook-unregistered` status stay in place, so stop when a call replays nothing. Reach records behind them by passing their `ids`, which `GET /__realtime/dlq/<topic>` lists page by page. Invalid input answers 400. |

Replay rechecks admission and re-runs the **complete** delivery path, so the SSRF gate is re-applied at fire time (re-resolving and re-pinning the host) - a dead-lettered event can never be replayed to a host that has since become internal or started rebinding. A record whose webhook was removed from your code since it failed reports `webhook-unregistered` rather than firing. Every replay call emits a `webhook.dead-letter.replayed` operational event with its initiator (`'admin'` for the route, `replayDeadLetter({ initiator })` from code, default `'api'`) and its counts. When admission refuses a replay, the event includes the `admissionDenied` count.

`configureWebhooks({ deadLetter })` is the imperative equivalent of the `webhooks` config; `createDeadLetterStore({ max, ttlMs })` builds the synchronous default store. Its `page({ topic?, limit?, maxBytes?, after? })` returns `{ records, next }` in descending `(failedAt, id)` order, examining at most `limit` candidates (default 100, max 1000) and returning at most `maxBytes` of payload (default 1 MiB; a larger record is returned alone); continue while `next !== null`, including after an empty page. Custom stores may omit `page`. A cluster substitutes a durable Redis/Postgres store that meets the [dead-letter store contract](docs/dead-letter-store.md), which covers continuation, capture keys and receipts. When a capture cannot be persisted, the event is lost, the `webhook.dead-letter.persist-failed` operational event fires with the webhook id (never the payload), and `svelte_realtime_webhook_dead_letter_failures_total` counts it. Alert on that counter, because an empty queue alone does not prove nothing failed.

---

## Signals

Point-to-point ephemeral messaging. Send a signal to a specific user without broadcasting to a topic. Signals use `seq: false` so they work across adapter workers without allocating a per-worker replay sequence.
<!-- doc-code: ambient names="live" -->
```js
// Server: send a signal
const handler = live(async (ctx, targetUserId, offer) => {
  ctx.signal(targetUserId, 'call:offer', offer);
});
```

```js
// Client: receive signals
import { onSignal } from 'svelte-realtime/client';

const unsub = onSignal(currentUser.id, (event, data) => {
  if (event === 'call:offer') showIncomingCall(data);
});
```

Enable signal delivery in your `open` hook. Closed sockets are ignored if asynchronous setup outlives the connection; invalid user ids still throw:

```js
import { enableSignals } from 'svelte-realtime/server';
export function open(ws) { enableSignals(ws); }
```

---

## Schema evolution

Versioned streams with declarative migration functions. When you change a data shape, old clients receive migrated data automatically.
<!-- doc-code: ambient names="live" -->
```js
export const todos = live.stream('todos', async (ctx) => {
  return db.todos.all();
}, {
  merge: 'crud',
  key: 'id',
  version: 3,
  migrate: {
    // v1 -> v2: add priority field
    1: (item) => ({ ...item, priority: item.priority ?? 'medium' }),
    // v2 -> v3: rename 'done' to 'completed'
    2: (item) => {
      const { done, ...rest } = item;
      return { ...rest, completed: done ?? false };
    }
  }
});
```

The Vite plugin includes the stream version in the client stub. On reconnect, the client sends its version. If the server is ahead, migration functions chain in order (v1 -> v2 -> v3). If versions match, no migration runs.

### Demo + e2e: `subscribeAt(stream, { schemaVersion })`

The migration codepath only fires across a real deploy boundary - a v1 server is replaced with a v2 server, a previously-connected v1 client reconnects, the cached `_schemaVersion` rides up. There's no path in a fresh tab to observe the migrate chain end-to-end, which makes demos and e2e tests awkward.

`subscribeAt(stream, { schemaVersion })` from `svelte-realtime/testing/client` creates a parallel store that subscribes pretending to be a stale client at the chosen version. The wire envelope carries `schemaVersion: N`, the server runs the registered migrate chain forward, and the parallel store renders the migrated payload. Use it for side-by-side demo panels and for e2e assertions on the migrate chain output.

```svelte
<script>
  import { todos } from '$live/todos';
  import { subscribeAt } from 'svelte-realtime/testing/client';

  // Production store at the current server version (no migration on its responses).
  // Parallel stores pretending to be stale clients - each triggers the migrate
  // chain forward from its declared schemaVersion to the server's current version.
  const todosAsV1 = subscribeAt(todos, { schemaVersion: 1 });
  const todosAsV2 = subscribeAt(todos, { schemaVersion: 2 });
</script>

<section>
  <h3>Live (v3): {JSON.stringify(todos.current)}</h3>
  <h3>Stale v1 client would see: {JSON.stringify(todosAsV1.current)}</h3>
  <h3>Stale v2 client would see: {JSON.stringify(todosAsV2.current)}</h3>
</section>
```

For dynamic streams, call the factory first and pass the cached store:

```js
import { messages } from '$live/chat';
import { subscribeAt } from 'svelte-realtime/testing/client';

const v1Messages = subscribeAt(messages('room-1'), { schemaVersion: 1 });
```

**Faithful production semantics.** Migration is applied ONCE on the initial subscribe response, just as in production. Subsequent live publishes arrive as raw current-version events and merge into the migrated base, exactly as a real reconnected stale client would experience - the panel shows the migrated initial state, then forward-merges new events at the server's current shape.

Use `svelte-realtime/testing/client` to simulate an older client catching up after a long disconnect. Production clients negotiate their schema version automatically.

---

## Delta sync and replay

### External change-source gaps

An external change bridge that loses delivery while reconnecting or changing leaders must signal each affected concrete stream topic after delivery is re-established. Use the trusted server helper with the bridge's platform:

<!-- doc-code: ambient names="platform,topic" -->
```js
import { sourceGap } from 'svelte-realtime/server';

sourceGap(platform, topic, {
  source: 'postgres-notify',
  reason: 'reconnect',
  jitterMs: 1000
});
```

`source` identifies the bridge and `reason` is an optional diagnostic string. `jitterMs` spreads the reloads over a time window. The helper publishes `__realtime.gap` on the subscribed data topic with `seq: false`, so the default relay fans it out across workers. Resolve patterns to concrete topics and retry the signal when the helper returns false. Mounted streams validate the notice before discarding resume cursors and reloading authoritative state; notices received before the reload request coalesce, and a later notice supersedes an in-flight snapshot. The adapter checks the full wire frame before projecting the event. Only notices it marks as valid trigger recovery. Fresh subscriptions ignore cached notices and load current state through the normal snapshot path.

### Delta sync

Enable delta sync for efficient reconnection on streams with large datasets. Instead of refetching all data, the server sends only what changed since the client's last known version.
<!-- doc-code: ambient names="live" -->
```js
export const inventory = live.stream('inventory', async (ctx) => {
  return db.inventory.all();
}, {
  merge: 'crud',
  key: 'sku',
  delta: {
    version: () => db.inventory.lastModified(),
    diff: async (sinceVersion) => {
      const changes = await db.inventory.changedSince(sinceVersion);
      return changes; // null to force full refetch
    }
  }
});
```

How it works:
- On first connect, the client gets the full dataset plus a `version` value
- On reconnect, the client sends its last known `version`
- If versions match: server responds with `{ unchanged: true }` (nearly zero bytes)
- If versions differ: server calls `diff(sinceVersion)` and sends only the changes
- A sequence resume tries the atomic replay buffer first. An application log can fill an uncovered gap through `delta.fromSeq` before the server resorts to the loader. A backend without `read()` can use an independent application version when the client has no replay generation. If that diff is unavailable, the loader supplies a snapshot.

### Sequence-based reconnect with `delta.fromSeq`
<a id="three-tier-reconnect-with-deltafromseq"></a>
For sequence-based reconnects, `delta.fromSeq(sinceSeq, ctx, ...args)` is the user-supplied bridge to the durable store. Like `delta.version(ctx, ...args)` and `delta.diff(sinceVersion, ctx, ...args)`, it receives after its cursor the `ctx` and arguments the loader receives, so a stream with a topic factory reads only the events of the topic they name; a hook that ignored them would answer every subscriber with every topic's events, and declaring `diff` or `fromSeq` with at most one parameter on such a stream warns in dev. Return an array to answer the resume, or `null` to request a fresh loader snapshot. A thrown error also falls through to the loader.
<!-- doc-code: ambient names="live" -->
```js
export const auditFeed = live.stream(
  (ctx, orgId) => `audit:${orgId}`,
  async (ctx, orgId) => loadAudit(orgId, { limit: 200 }),
  {
    merge: 'crud', key: 'id',
    access: live.access.org(),
    delta: {
      fromSeq: async (sinceSeq, ctx, orgId) => {
        const rows = await db.auditEvents.where({ orgId }).where('seq', '>', sinceSeq).orderBy('seq').limit(500);
        if (rows.length === 500) return null;      // too many -> fall through to full rehydrate
        return rows.map((row) => ({ event: 'created', data: row, seq: row.seq })); // [] = nothing missed
      }
    }
  }
);
// Single worker: publish each new row with its durable sequence. ctx.publish(`audit:${orgId}`, 'created', row, { seq: row.seq });
```

For a stream with both `replay` and `delta.fromSeq`, publish each event with its durable sequence, for example `ctx.publish(topic, 'created', row, { seq: row.seq })`. Choose positive safe integers in strictly increasing order per topic. They can be sparse. A complete buffer read serves the gap first. When retention, a restart or an unavailable buffer prevents that read, Realtime calls the log with the same application cursor. Return every missed event oldest first as `{ event, data, seq }`. An empty array confirms the cursor. A replacement loader snapshot clears it unless the server established a caller-numbered head before loading. A counter from a different numbering system cannot seed a log read.

Publish in durable commit order and keep the snapshot consistent with that sequence. Use a single ordered writer for shared replay storage. A sparse buffer can detect trimming, but cannot detect an event that never reached storage. Confirm storage before advancing the writer and retry or rebuild an incomplete buffer before resuming from it. During a switch from automatic numbering, start a new topic or retire the previous replay buffer after preserving the durable log. Changing the numbering on a live buffer is refused.

Without a buffer, `delta.fromSeq` can read directly from the log. On a multi-worker adapter, an ordered source distributes the event to every worker and each local adapter publish takes `{ seq: row.seq, relay: false }`. See the [adapter's publish options](https://github.com/lanteanio/svelte-adapter-uws#platformpublishtopic-event-data-options). With automatic replay numbering, a gap requires a fresh snapshot. A shared `live.flag` can recover directly from its latest buffered value.

### Replay

For an external history store, import `authorizeReplay` from `svelte-realtime/server`. Call `await authorizeReplay(ws, topic, platform, requestId, async (id, send) => { /* read and send history here */ })`. Start the read inside the callback, use its sanitized `id` and deliver each frame with `send(event, data)`. Stop when it returns false. The active adapter waits for confirmed membership and checks that the same subscription still holds when sending. The helper resolves to `null` on success or a denial reason. You can omit `requestId`. The adapter must expose `authorizeReplay` in its replay plugin.

A checked replay buffer can resume a stream from a sequence and generation confirmed by a subscribe answer. A live frame with the next sequence advances that cursor. A conflicting generation, a break in the sequence or a `rehydrate` notice triggers a fresh snapshot on the open socket. The client keeps the last consistent view on screen and waits for the snapshot before applying further edits. Application logs can number events sparsely, so a jump in their live numbers requests a snapshot on the next resume.
<!-- doc-code: ambient names="live" -->
```js
export const feed = live.stream('feed', async (ctx) => {
  return db.feed.latest(50);
}, { merge: 'latest', max: 50, replay: true });
```

Use the adapter's in-memory replay plugin or a durable backend implementing atomic `replay.read(topic, seq, epoch)`. Incremental replay requires a paired cursor and a complete run in that generation. A first read on an empty durable topic can create a generation record before any events exist.

With adapter 0.4.0+, the replay end marker sends `{ reqId }` (replay complete) or `{ reqId, truncated: true }` (cache miss). When truncated, the client automatically resets its sequence number and triggers a full refetch. The same happens when a clustered server proves it lost relayed frames for a topic and sends a `gap` marker: every mounted stream on that topic drops its sequence number and reloads in full on its own, after a random delay inside the window the marker carries, and markers that arrive before that reload goes out share it.

#### Auto-routing: `replay: true` is the only declaration you need

Once `platform.replay` is exposed (typically with `platform.replay = createReplay(redisClient)` in your hooks), each publish to a replay-eligible topic uses `platform.replay.publish` on any worker that has loaded the stream's module. `live.stream(topic, loader, { replay: true })` registers a string topic at declaration time, and `ctx.tenant(id).publish(topic, ...)` writes to the tenant's own buffer. A factory with a leading literal namespace and one argument per segment, such as `(ctx, roomId) => 'chat:' + roomId`, registers its pattern at declaration. Factories that require exact registrations, such as those that read `ctx`, acquire them when a local subscriber joins the resolved topic. A worker without that exact registration publishes without buffering. Use declaration-time coverage for a topic published across replicas. Each worker holds independent exact-topic registries for replay and redaction. Defaults for each are 10,000 worker-wide, 1,000 per tenant, and 100 per authenticated principal within a tenant. The first pending admission is charged for a new name. Other authorized subscriptions to the same name share that slot. With a tenant resolver, unscoped connections share one tenant allowance. Without a resolver, the worker and principal limits apply. Anonymous connections share one principal allowance within their group, including across reconnects. Static and equivalent pattern coverage uses no exact capacity. Set `realtime({ topicMetadata: { maxTopics, maxTopicsPerTenant, maxTopicsPerPrincipal } })` to size the limits. The values must be safe integers with `1 <= maxTopicsPerPrincipal < maxTopicsPerTenant < maxTopics`. An omitted tenant or principal limit is one tenth of the enclosing limit, rounded down, with minimums of two and one respectively. A subscription that needs a new exact name at one of its limits gets `OVERLOADED` before it joins. Pending names release capacity if all admissions fail. Unless transferred to an equivalent family, admitted names retain their coverage for the worker lifetime, including across disconnects and development reloads. Changing the limits affects future reservations and leaves previously admitted names in place. If retained names use up a share, retries alone will not make room. Size the limits for the total distinct names across the worker lifetime or use declaration-time coverage. Configure event retention separately in the replay extension.

#### Shared policies for high-cardinality topics

If an opaque factory reads `ctx`, publishers can still recognize an entire namespace. Configure the same policy in every publisher's startup hooks, including workers that never load the stream. This covers messages sent before the first subscription and while every reader is offline.

```js
import { live, realtime } from 'svelte-realtime/server';

// Share the policy between the hooks and the stream declaration.
const redact = ({ id, title }) => ({ id, title });
const policy = { replay: true, piiRedact: redact };

export const hooks = realtime({
  topicMetadata: { families: [{ prefix: 'archive:', ...policy }] }
});

export const entries = live.stream(
  (ctx, room) => 'archive:' + ctx.user.org + ':' + room,
  async (ctx, room) => loadEntries(ctx.user.org, room),
  policy
);
```

A family reserves the entire logical prefix across all tenants. Use 1 to 128 ASCII letters, digits, underscores or hyphens followed by one colon. A double underscore at the start is reserved. The policy requires replay, a synchronous redaction function, or both. Pass the same function objects for `piiRedact` and its optional `onError` on this worker. In a background publish the error handler receives a null context. Keep unrelated topics, static streams, channels and competing selectors outside this namespace. A conflicting stream admission fails with `VALIDATION`. This policy governs replay and redaction only. Keep access checks in the stream and deploy any transforms on every publisher too.

Each family uses one declaration per policy instead of an exact slot per name. For existing workers, first install the full list while admissions are settled, matching subscribers have left and before any module reload. Matching idle reservations then release their worker, tenant and principal slots without changing the replay buffer or epoch. Existing incompatible policies block installation. Configure identical policies on all workers before publishing to the namespace. Restart workers to change or remove a policy. Omitting the list leaves installed policies intact. When changing redaction rules, use a fresh namespace or migrate stored events first. Historical data is not rewritten.

This applies to every sequenced framework publish surface - `ctx.publish`, `ctx.batch(list)`, `ctx.publishBatched(list, options)`, top-level `publish()`, inbound `live.webhook()`, cron auto-publish (`live.cron('* * * * * *', topic, async (ctx) => result)` where `result !== undefined`), and `ctx.publish` from inside cron handlers - without the user wiring anything beyond `replay: true`. (`ctx.publishThrottled` and `ctx.publishDebounced` publish unsequenced `{ seq: false }` by design and bypass the replay buffer, so do not feed a `replay: true` stream through them.)

Realtime calls the replay buffer once. A synchronous return from `ctx.publish()` confirms routing only. The buffer controls whether a storage failure permits local delivery. Incomplete storage, retention or fan-out emits `replay.publish.incomplete` through the operational event sink, including in production. Realtime never repeats a possibly delivered event automatically. Older buffers returning a boolean cannot confirm storage and are reported as indeterminate.

If you own the buffer and need a receipt, call `await platform.replay.publishOutcome(platform, wireTopic, event, safeData)` on adapters exposing the separate receipt API or `await platform.replay.publish(platform, wireTopic, event, safeData)` on receipt-returning buffers in place of the framework publish. Supply a tenant-scoped wire name and already projected and redacted data. This low-level call bypasses Realtime publication policies. Inspect `outcome`, `persisted` and `broadcasted` separately. A committed row with no listeners can report `broadcasted: false`. A failed fan-out can follow a committed write and partial delivery. Reconcile an indeterminate outcome against stored history before deciding whether to resend.

If you need to keep your own platform-wrapping proxy (custom topic patterns, additional intercepts), set `[WRAPPED_FOR_REPLAY] = true` on the proxy:

```js
import { WRAPPED_FOR_REPLAY } from 'svelte-realtime/server';

function wrapWithReplay(p) {
  const wrapped = new Proxy(p, { /* ...your intercepts... */ });
  wrapped[WRAPPED_FOR_REPLAY] = true; // tell the framework "I own replay routing"
  return wrapped;
}
```

The framework defers entirely when this marker is present (no double-write to Redis). Without the marker, the framework's auto-routing runs alongside the user proxy's routing and will issue duplicate Redis writes - explicit opt-out is required.

If `replay: true` is declared but `platform.replay` is never set, dev-mode logs a one-time `console.warn` per tracked topic on the first publish, with the install pointer for the replay extension. The worker tracks up to 10,000 topics for these warnings. Production runs silently (no per-publish overhead) and the local broadcast still happens.

---

## Redis multi-instance

One declaration of cluster intent reaches every framework publish surface. `realtime({ bus, leader })` (added in 0.5.6) wires `ctx.publish` for RPC, the cron tick, the reactive watcher path (`live.effect`, `live.derived`, `live.aggregate`, `live.webhook`), and the top-level `publish()` helper in one call. Handler code (`src/live/*.js`) is byte-identical between single-replica and cluster - you opt in by passing `bus` and `leader` at the top of `hooks.ws.js`, nothing else changes.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';

const redis = createRedisClient();
const bus = createPubSubBus(redis);
const leader = createLeader(redis);

const hooks = realtime({
  bus,
  leader: leader.isLeader,
});
export const { open, close, message, unsubscribe, shutdown } = hooks;

export function init(ctx) {
  ctx.platform.redis = redis;
  return hooks.init(ctx);
}

export function upgrade({ cookies }) {
  return validateSession(cookies.session_id) || false;
}
```

This file exports a single `init`. It makes the Redis connection available
to room coordination on `platform.redis` before delegating to Realtime.
Pass the extensions client itself so its `keyPrefix` applies to presence,
room owners and the room directory. Passing the raw `redis.redis` client
keeps the previous unprefixed keys. If you switch an existing deployment
to a prefix, update all workers together. The new namespace starts with
empty rosters until clients rejoin.
Keep `open` and delegate to `hooks.init(ctx)` so the framework can arm
subscription authorization and start the subscriber.

The returned `init(ctx)` awaits `bus.activate(ctx.platform)` when available.
If you wrap `init`, return or await its result. A failed subscription rejects
startup and Realtime calls `deactivate` when available to cancel retries.
The exported `shutdown` hook stops this subscriber after the drain. Existing
explicit activation of the extensions bus on the same platform is idempotent.

A bus that wraps values for serialization can expose `resolvePublishData(data)`
to return the original value for local effects, derived streams, aggregates
and room enumeration filters. Return unrelated values unchanged. The adapter
still receives the wrapped data. With older buses that omit this method,
observers receive whatever the bus passes to the platform, including any
wrapper it uses for explicit commit callbacks.

Health notifications are opt-in. To enroll a socket in the broadcast bus's
system channel, keep the Realtime `open(ws, ctx)` call and also call
`bus.hooks.open(ws, ctx)`. This uses a subscription slot. Ordinary
cross-instance delivery works without this extra subscription.

With `redis/sharded-pubsub`, activation alone follows no topic. Use the
bus's `subscribe` and `subscribeBatch` hooks to follow shard channels, and
call both the Realtime and bus hooks on `unsubscribe` and `close`. Preserve
the original subscription hooks when exporting them. If you have custom
authorization, follow only topics your application has authorized.

Single-replica is the same file with no config:

```js
// src/hooks.ws.js (single-replica)
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade({ cookies }) {
  return validateSession(cookies.session_id) || false;
}
```

### Graceful shutdown

For development reloads, use the Realtime Vite plugin with `svelte-adapter-uws` `0.6.0-next.99` or later. Each hooks evaluation then owns its `onShutdown` callbacks. A failed or superseded edit can leave callbacks pending until a later drain or server close. Older adapters without lifecycle ownership use best-effort ordering. Keep cleanup for per-instance resources in that instance's exported `shutdown` when supporting those adapters.

`realtime()` includes a `shutdown` hook - **re-export it** for the graceful drain to run. On `SIGTERM` the adapter calls it before it closes the listen socket and flushes the open WebSockets: new RPC / SSR / upload / cron work is rejected with `UNAVAILABLE`, in-flight work is given a budget to settle, then your `onShutdown` handlers run in order. With no handler registered you still get the in-flight drain for free.

```js
// src/hooks.ws.js
import { realtime, onShutdown } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime({ bus, leader: leader.isLeader });

onShutdown(async () => {
  await leader.stop();        // release the lease so a sibling takes over fast
}, { drainMs: 3000 });         // wait up to 3s for in-flight work before teardown
```

The `shutdown` hook resolves with `{ drained, timedOut, remaining, elapsedMs }`; each teardown handler receives that immutable result as `ctx.drain`. It also emits `shutdown.drain.completed` or `shutdown.drain.timed-out` before teardown. The snapshot covers tracked RPC, SSR, upload, cron, alarm and erasure handlers; a timeout does not cancel them or confirm their side effects. Ordinary RPC/SSR work and upload buffers are not made durable by draining; clients may receive no result. Persisted cron/alarm work follows its store and retry policy, and erasure must be retried until confirmed. Applications own cancellation, idempotency, durable storage and cleanup for unfinished work. `onShutdown(handler, { drainMs })` returns an unregister function; a throwing handler is logged and never aborts the rest. `drainMs` (default 5000) is the in-flight drain budget - keep it well under the adapter's `SHUTDOWN_TIMEOUT` (default 30s), the hard cap. If you destructure only `{ open, close, message, init }`, the `shutdown` hook is never wired and the drain does not run - add `shutdown`. Vite also calls the exported hook when it retires a development hooks instance. Keep cleanup for per-instance resources in that instance's exported `shutdown`, composed with the hook returned by `realtime()`, so re-evaluating the next hooks module cannot register its cleanup in the retiring drain.

### Layer 1: manual wiring (experts)

`realtime()` is sugar over the existing primitives. If you want fine control - per-route bus, custom hook composition, conditional cluster wiring - drop down to the building blocks. The pre-0.5.6 pattern still works unchanged, and as of 0.5.6 it routes through the same compose-at-publish-time pipeline, so reactive handlers (`live.effect`, `live.derived`, `live.aggregate`) pick up cluster relay automatically once a bus is wired:

```js
export { unsubscribe } from 'svelte-realtime/server';
// src/hooks.ws.js (manual primitives)
import { setBus, setCronPlatform, _activateDerived, configureCron, pushHooks, message } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';

const redis = createRedisClient();
const bus = createPubSubBus(redis);
const leader = createLeader(redis);

setBus(bus);                          // process-wide bus; reactive seam + RPC auto-wrap + publish() helper all use it
configureCron({ leader: leader.isLeader });

export { message };
export const open = pushHooks.open;
export const close = pushHooks.close;
export async function init({ platform }) {
  await bus.activate(platform);
  setCronPlatform(platform);
  _activateDerived(platform);
}

export async function shutdown() {
  await leader.stop();
  await bus.deactivate();
}

export function upgrade({ cookies }) {
  return validateSession(cookies.session_id) || false;
}
```

`setBus(bus)` and `configureCron({ bus })` write the same backing state; pick whichever reads better at the call site. `getBus()`, `getPlatform()`, and `publish(topic, event, data)` are exported for diagnostics and for publishing from outside a framework handler (e.g. a `+server.js` HTTP endpoint).

No changes needed in your live modules either way. `ctx.publish` delegates to whatever composed platform reached the handler, so cluster relay is transparent to user code.

If you already run Postgres and don't need Redis, you can use the [LISTEN/NOTIFY bridge](#postgres-notify) instead for cross-instance pub/sub.

### What the extensions handle

When you add the Redis extensions from [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions), you get:

- **Cross-instance pub/sub** with echo suppression (messages from the same instance are dropped on receive) and microtask-batched Redis pipelines (multiple publishes in one event loop tick become a single Redis roundtrip)
- **Distributed presence** with heartbeat-based zombie cleanup - dead sockets are detected by probing `getBufferedAmount()`, and stale Redis entries are cleaned server-side by a Lua script after a configurable TTL (default 90s)
- **Replay buffers** with atomic sequence numbering via Lua `INCR` + sorted sets - per-topic ordering is strict, and gap detection triggers a truncation event before replaying what's available
- **Cross-instance rate limiting** via atomic Lua scripts that use `redis.call('TIME')` to avoid clock skew between app servers
- **Circuit breakers** with a three-state machine (healthy / broken / probing) - when Redis goes down, the breaker trips after a configurable failure threshold, local delivery continues, and a single probe request tests recovery before resuming full traffic

### Combined: Redis + rate limiting

For a `beforeExecute` rate limit, replace the factory's `message` with a
custom `createMessage`. Keep the factory's `init` and `shutdown` so it can
start and stop the subscriber.

```js
import { realtime, createMessage, LiveError } from 'svelte-realtime/server';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit';

const redis = createRedisClient();
const bus = createPubSubBus(redis);
const leader = createLeader(redis);
const limiter = createRateLimit(redis, { points: 30, interval: 10000 });

export const { open, close, unsubscribe, init, shutdown } = realtime({ bus, leader: leader.isLeader });
export function upgrade({ cookies }) { return validateSession(cookies.session_id) || false; }

export const message = createMessage({
  async beforeExecute(ws, rpcPath) {
    const { allowed, resetMs } = await limiter.consume(ws);
    if (!allowed)
      throw new LiveError('RATE_LIMITED', `Retry in ${Math.ceil(resetMs / 1000)}s`);
  }
});
```

Without a `platform` callback, `createMessage` auto-wraps with whatever `setBus(...)` wired - one source of truth, no double-wrap.

---

## Postgres NOTIFY

Combine live.stream with the Postgres NOTIFY bridge for zero-code reactivity. A DB trigger fires `pg_notify()`, the bridge calls `platform.publish()`, and the stream auto-updates. Await startup before serving traffic. Use a direct or session-pooled DSN and budget one dedicated session per bridge per replica; advisory followers also consume a session. Follow the [notification lifecycle](docs/postgres-notify.md) for owned and external-pool shutdown. Notifications missed while disconnected are not replayed.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
import { createPgClient } from 'svelte-adapter-uws-extensions/postgres';
import { createNotifyBridge } from 'svelte-adapter-uws-extensions/postgres/notify';
export const { open, close, message, unsubscribe, init: realtimeInit, shutdown } = realtime();
const pg = createPgClient({ connectionString: process.env.DATABASE_URL });
const notify = createNotifyBridge(pg, {
  channel: 'table_changes',
  parse: (payload) => JSON.parse(payload)
});
export async function init(ctx) {
  realtimeInit(ctx);
  await notify.activate(ctx.platform);
}
```
<!-- doc-code: ambient names="live" -->
```js
// src/live/orders.js - no ctx.publish needed, the DB trigger handles it
export const createOrder = live(async (ctx, items) => {
  return db.orders.insert({ userId: ctx.user.id, items });
});

export const orders = live.stream('orders', async (ctx) => {
  return db.orders.forUser(ctx.user.id);
}, { merge: 'crud', key: 'id' });
```

---

## Failure modes

### Redis goes down

All Redis extensions accept an optional circuit breaker. The breaker trips after a configurable number of consecutive failures (default 5). Once broken, cross-instance pub/sub, presence writes, replay buffering, and distributed rate limiting are skipped entirely - no retries, no queuing, no thundering herd. Local delivery continues normally: `ctx.publish()` still reaches subscribers on the same instance and across workers. After a configurable timeout (default 30s), the breaker enters a probing state where a single request is allowed through. If it succeeds, the breaker resets to healthy and all extensions resume.

### Instance crashes mid-session

The distributed presence extension runs a heartbeat cycle (default 30s) that probes each tracked WebSocket with `getBufferedAmount()`. Under mass disconnect, the runtime may drop close events entirely - the heartbeat catches these and triggers a synchronous leave. On the Redis side, stale presence entries are cleaned by a server-side Lua script that scans the hash and removes fields older than the configurable TTL (default 90s). The `LEAVE_SCRIPT` atomically checks whether the same user is still connected on another instance before broadcasting a leave event, so users don't appear to leave and rejoin when a single instance restarts.

### Client reconnects after a long disconnect

On reconnect the client sends its retained sequence and version when available. A versioned stream can answer with its changes or confirm that the version is current. A complete replay buffer can answer from the retained sequence. For an application sequence, an uncovered gap can use `delta.fromSeq`. The loader supplies the current snapshot when an incremental answer is unavailable. See [Delta sync and replay](#delta-sync-and-replay).

### Send buffer overflow

Each WebSocket connection has a send buffer limit (default 1MB, configurable via `maxBackpressure` in the adapter). When the buffer is full, messages are silently dropped. In dev mode, `handleRpc` logs a warning when a response fails to deliver. For streams that produce high-frequency output, wrap the source with `live.breaker()` or use `ctx.publishThrottled()` or `ctx.publishDebounced()` to control the publish rate.

### Batch and queue limits

A single `batch()` call is capped at 50 RPC calls - the client rejects before sending, and the server enforces the same cap as a safety net. The adapter's client-side send queue holds up to 1000 messages; when full, the oldest item is dropped. The adapter rate-limits WebSocket upgrades per IP with a sliding window (default 10 per 10s) to prevent connection floods. Each worker runs at most 32 calls per connection, 256 per function and 1024 in total, queues 32 per connection and 256 in all, and refuses the rest at once with `OVERLOADED`; tune it with `realtime({ rpc })`, and read [RPC admission](docs/rpc-admission.md) for the queue, deadlines and `ctx.abortSignal`.

---

## Clustering

svelte-realtime works with the adapter's `CLUSTER_WORKERS` mode. The adapter spawns N worker threads (default: number of CPUs). On Linux, workers share the port via `SO_REUSEPORT` and the kernel distributes incoming connections. On macOS and Windows, a primary thread accepts connections and routes them to workers via uWS child app descriptors.

With multiple workers, `ctx.publish()` passes your options to the adapter during the call. A refusal throws in the handler, so you can catch it or let the RPC fail. For unsequenced updates use `{ seq: false }`. For an externally ordered stream, supply the authoritative sequence and `relay: false` and provide fan-out through that authority. Use `ctx.publishBatched(entries)` for a group of updates.

Workers are health-checked every 10 seconds. If a worker fails to respond within 30 seconds, it is terminated and restarted with exponential backoff (starting at 100ms, max 5s, up to 50 restart attempts before the process exits). On graceful shutdown (`SIGTERM` / `SIGINT`), the primary stops accepting connections, sends a shutdown signal to all workers, and waits for them to drain in-flight requests and close WebSocket connections with code 1001 (Going Away) so clients reconnect to another instance.

| Method | Cross-worker? | Safe in `live()`? |
|---|---|---|
| `ctx.publish()` | Yes (relayed) | Yes |
| `ctx.platform.send()` | N/A (single ws) | Yes |
| `ctx.platform.sendTo()` | **No** (local only) | Use with caution |
| `ctx.platform.subscribers()` | **No** (local only) | Use with caution |
| `ctx.platform.connections` | **No** (local only) | Use with caution |

`ctx.publish()` is always safe - it relays across workers and, with Redis wrapping, across instances. For targeted messaging, prefer `publish()` with a user-specific topic over `sendTo()`.

---

## Capacity model

Every internal Map / Set / array with caller-driven growth is bounded by default. Numbers are deliberately generous - far above any healthy single-instance workload - so they catch obvious bugs (subscribe-leak, register-without-deregister) without biting real apps.

Each cap is one of three saturation behaviors:

- **REJECT** - caller gets an explicit error or a documented silent skip.
- **WARN-ONLY** - logs once per category; structure keeps growing because eviction would corrupt routing.
- **FIFO-evict** - drops oldest insertion-order entries; safe for dedup state where re-warn or duplicate is acceptable.

| Cap                                  | Default     | Behavior     | Notes                                                               |
| ------------------------------------ | ----------- | ------------ | ------------------------------------------------------------------- |
| `MAX_PUSH_REGISTRY`                  | 10,000,000  | WARN+skip    | Per-userId connection registry for `live.push({ userId })`.         |
| `TOPIC_WS_COUNTS_WARN_THRESHOLD`     | 1,000,000   | WARN-only    | Per-topic subscriber index. Eviction would corrupt routing.         |
| `SILENT_TOPIC_WARN_DEDUP_MAX`        | 1,000,000   | FIFO-evict   | Dev-mode silent-topic warning dedup set.                            |
| `PUBLISH_RATE_WARN_DEDUP_MAX`        | 1,000,000   | FIFO-evict   | Dev-mode publish-rate warning dedup set.                            |
| `MAX_PRESENCE_REF`                   | 1,000,000   | WARN+skip    | In-memory presence-ref map (single-instance dev / small-prod path). |
| `MAX_OPTIMISTIC_QUEUE_DEPTH`         | 1,000       | REJECT       | Per-stream in-flight `mutate()` queue depth.                        |
| Rate-limit identities                | 5,000 + 1,000 per pool | REJECT | Separate guest and signed-in pools with a small-tenant reserve. |
| Throttle/debounce timers             | 5,000       | direct       | At cap, publishes immediately instead of dropping.                  |
| Exact topic names per registry       | 10,000      | REJECT       | Replay and redaction each allow 1,000 per tenant and 100 per principal by default. Configure `topicMetadata` for each worker. |
| Idempotency results                  | 10,000      | REJECT       | In-process `live.idempotent()` store; never evicts live results.    |
| Per-stream history                   | 50          | FIFO         | `store.history` undo/redo ring; configurable via `enableHistory`.   |
| Per-stream devtools events           | 20          | FIFO         | Recent-events ring shown in `__devtools`.                           |

The first six are exported as named constants from `svelte-realtime/server` and `svelte-realtime/client` so apps writing tools or dashboards can read them programmatically. The remaining caps are internal; their values are documented here for capacity planning.

### MAX_PUSH_REGISTRY (10,000,000)

Per-process Map of userId -> { ws, platform } populated by `pushHooks.open` and drained by `pushHooks.close`. When the registry reaches the cap, new userIds are not registered (the connection still works, it just can't be the target of `live.push({ userId })` until existing entries clear). A one-shot warning surfaces the saturation. Hitting this typically means push registrations are not being released on disconnect - check `hooks.ws.js` wires `pushHooks.close`.

### TOPIC_WS_COUNTS_WARN_THRESHOLD (1,000,000)

Per-process Map<topic, Set<ws>> tracking which sockets hold an active stream subscription per topic. Used by the realtime layer to pass `remainingSubscribers` to `__onUnsubscribe`. Eviction would corrupt subscribe / unsubscribe routing, so this is WARN-ONLY: the map keeps growing past the threshold, but a one-shot warning surfaces. Hitting this typically means runaway dynamic-topic generation (per-request topic strings); prefer aggregating into stable topic names.

### SILENT_TOPIC_WARN_DEDUP_MAX (1,000,000)

Dev-mode set of topics that have already fired the silent-topic warning. FIFO-evicts at the cap (dropping the oldest topic just lets it re-warn on its next over-threshold subscribe). Dev-only; production code paths are constant-folded out.

### PUBLISH_RATE_WARN_DEDUP_MAX (1,000,000)

Dev-mode set of topics that have already fired the high-frequency publish-rate warning. FIFO-evicts at the cap (dropping the oldest topic just lets it re-warn on its next sample tick). Dev-only.

### MAX_OPTIMISTIC_QUEUE_DEPTH (1,000)

Per-stream upper bound on concurrent in-flight `store.mutate(asyncOp, change)` calls. When the queue depth equals the cap, the next `mutate()` rejects with `MAX_OPTIMISTIC_QUEUE_DEPTH=1000`. Hitting this means either the server is unresponsive (mutates are not settling), the call site is firing mutates faster than the server can confirm, or a bulk operation is being submitted as N individual mutates instead of one batch. For bulk actions over 1000 items, prefer `batch()` or a single bulk-RPC handler. The cap protects the worst-case display-recompute cost during slow-server scenarios; recompute walks the full queue on every server event so cost grows linearly.

### Rate-limit identities (5,000 per pool plus reserve)

Declared limits and `live.rateLimit()` share a worker-local table of sliding windows. Guests and signed-in callers each have 5,000 slots. Each pool also has 1,000 reserve slots shared by tenants with fewer than 50 windows in that pool (unscoped callers count as one tenant). At capacity, new keys get `RATE_LIMITED`. Pressure can trigger one stale-window sweep per second. Existing windows remain available.

Closing a socket releases its default guest windows. Account windows and custom keys survive disconnects. A shared custom key counts once, against the pool of the first caller.

### Throttle/debounce timers (5,000)

Active per-key throttle and debounce entries (`ctx.publishThrottled()` / `ctx.publishDebounced()`). At capacity, new entries bypass the timer and publish immediately so data is never silently dropped.

### MAX_PRESENCE_REF (1,000,000)

In-memory map of `${topic}\0${userId} -> { count, timer, data }` populated by `live.room`'s data-stream `onSubscribe` and drained by its `onUnsubscribe`, with a five-second timer for reconnect grace. Two roles:

1. Refcounts joins per (user, room) pair so multiple WebSocket subscriptions from the same user in the same room don't double-count, and so a brief disconnect-reconnect within the grace window doesn't fire a leave/rejoin pair.
2. Backs the in-memory presence-roster fallback in `live.room`'s presence-stream init when `platform.presence.list` isn't wired (the zero-config dev / single-instance path). The user-supplied `presence(ctx)` payload is held alongside the refcount so a fresh subscriber can reconstruct the existing roster without a cluster-aware backend.

When the map reaches the cap: entries with a pending leave timer are evicted first (they were already on their way out). If still full after eviction, the new join is dropped - no entry is created, no `'join'` is published - and a one-shot warning surfaces. New joiners in this state are invisible in any subscriber's roster until existing entries clear.

For multi-instance deploys, wire a cluster-aware `platform.presence` (e.g. from `svelte-adapter-uws-extensions/redis/presence`). When `platform.presence.list` is a function, the in-memory fallback is bypassed entirely and this cap stops mattering.

### Idempotency results (12,000)

In-process `live.idempotent()` store: 12,000 slots in all, 1,000 each for cron jobs and alarms (below) and 10,000 that cached results and running keys of every other call share, charged to the caller that created them. A trusted tenant (`ctx.tenantId`) may hold 1,000, and the last 1,000 global slots admit only tenants holding fewer than 100. Inside a tenant each identity may hold 100, and the tenant's last 100 slots admit only identities holding fewer than 10; without tenants each identity may hold 1,000, and the last 1,000 slots admit only identities holding fewer than 100. Without a tenant resolver, calls may use the whole store; with one, calls it leaves unscoped share one 1,000-slot bucket. Anonymous callers are charged per connection. New guest slots cannot use either reserve. At 9,000 occupied slots overall or 900 in a tenant, a new guest key that needs more space gets `IDEMPOTENCY_CAPACITY`. Cached results stay available across reconnects. Server-side calls without a user (a `.load()` or form action) share one identity-sized bucket per tenant that never replaces a result, because its callers cannot be told apart: one visitor varying a `keyFrom` argument per request can fill it and refuse every signed-out server-side keyed call until those results expire. Pass the user to `.load()`, keep visitor input out of `keyFrom`, or shorten the `ttl` where that matters. Cron jobs, a finite set the app declares, are charged to their own pool of 1,000 slots beside the store, so callers and rooms cannot crowd them out, but a job keyed per tick fills it by itself: one per-minute key at the default 48-hour TTL fills it in about 17 hours, so give per-tick keys a `ttl` near their period. When the pool is full a cron tick throws `IDEMPOTENCY_CAPACITY` and is reported like any failed tick. Alarms are charged to a second pool of 1,000 beside the store, which callers cannot fill either. Rooms, and so alarms, follow visitor activity, so with a tenant resolver each tenant's alarms may hold 100 of it and the last 100 admit only tenants holding fewer than 10; without one the alarms share the whole pool. With a resolver, alarms of rooms it leaves unscoped share one tenant's 100. When an alarm is refused it fails with `alarm.execution.failed` and its effect is skipped (an in-memory alarm is not retried; a durable store keeps the failed execution for an explicit retry). A caller holding its whole identity share replaces its own oldest result for a client envelope key: a retry of that key runs its handler again, and no other caller loses anything. A `keyFrom` key may be shared (an org-wide daily job), so its result is never replaced. At every other limit (the store, the tenant, a reserve), and for a caller with nothing of its own to give up, a new key receives `IDEMPOTENCY_CAPACITY` before the handler runs and every cached result stays, so another caller's traffic never re-runs an accepted effect. A caller refused at its own share (its results all from `keyFrom`, such as a key that includes `ctx.user`) gets a message saying so and `retryAfter`, the milliseconds until the earliest of its results can expire, counting a running call as committed now, and none while a call on a key of its own still runs, since that one can be replaced once it finishes. A hint can be as long as the TTL, because a settled call keeps its slot until its result expires. Even in a guest-only application, the last tenth stays reserved. Eligible signed-in callers can fill the remaining slots, so a new key may still have to wait for expiry (48 hours by default). A closed connection's results stay, because a client that reconnects replays its envelope keys and must get the original result. The levers are a shorter `ttl`, a tenant resolver, sign-in for keyed calls (a signed-in identity is charged across all its connections), or a durable store. With `live.metrics(...)`, `svelte_realtime_idempotency_capacity_total{outcome}` counts `replaced` and `rejected` admissions without naming callers. These are process-local bounds, not a distributed budget. Expiry, abort and erasure free slots. Expired results are pruned every 30 seconds and on admission pressure. A zero TTL holds only a running slot.

---

<a id="limits-and-gotchas"></a>

## Production limits

### maxPayloadLength (default: 1MB)

Maximum size of a single WebSocket message. If an RPC request exceeds this, the adapter closes the connection (uWS behavior). Adjust `maxPayloadLength` in the adapter's websocket config if your app needs a different cap.

### maxBackpressure (default: 1MB)

Per-connection send buffer. When exceeded, messages are silently dropped. `handleRpc` checks the return value of `platform.send()` and warns in dev mode when a response is not delivered.

### Client send queue (max 1000)

The adapter's `sendQueued()` drops the oldest item when the queue exceeds 1000 messages. This queue buffers messages while the WebSocket is reconnecting.

### Batch size (max 50)

A single `batch()` call is limited to 50 RPC calls. The client rejects before sending if the limit is exceeded, and the server enforces the same limit as a safety net. Split into multiple `batch()` calls if you need more.

### Topic length (max 256 characters)

The adapter rejects topic names longer than 256 characters or containing control characters (byte value < 32). This applies to subscribe, unsubscribe, and batch-subscribe messages.

### Stream subscription authorization

`live.stream()` applies its realtime access guards, then awaits `platform.subscribe(ws, topic)` so the adapter's subscription hooks and per-connection limits also apply before the loader or room join runs. Older custom platforms without `platform.subscribe` fall back to `ws.subscribe`; only the realtime guards apply on that fallback.

---

## Error reporting

### Operational event sink

Unexpected RPC, binary RPC, upload, cron, alarm, derived, effect, polling, webhook-delivery, and webhook dead-letter failures always emit one structured production event. Canonical one-line JSON console diagnostics are the default; install a process-wide sink to route records to your logger or collector:

```js
import { setOperationalEventSink } from 'svelte-realtime/server';

const restore = setOperationalEventSink((record) => {
  logger[record.severity]({ operationalEvent: record });
});
```

The sink is shared with `svelte-adapter-uws` and its extensions in the same
process. A sink that throws or rejects fails over to console, so it cannot hide
the root cause. Existing `onError` callbacks remain observer hooks and run
alongside this framework-owned event.
The returned disposer unregisters only its own installation: nested
registrations resume the newest sink that is still active, and disposing an
older registration out of order can never resurrect it later. A direct
`.load()` failure that returns its configured fallback emits
`direct-call.fallback.used` even when no `onError` observer is configured.

The sink also reports failures in shutdown handlers, lazy registration and
configuration, document persistence, cron and alarm leader checks, alarm
polls, and smooth tick and empty callbacks. It reports skipped alarm misfires
and empty dynamic derived sources. Aggregate window and room history capture
failures use the same sink. These events identify errors, topics and
paths with worker-local references when a string is available. You can group
repeat failures within that worker without logging the original text. A
document's `onError` callback still receives the original failure. A failing
smooth tick reports once per record.

### onError hook

Both `handleRpc` and `createMessage` accept an `onError` callback for non-LiveError exceptions. `LiveError` throws are expected errors sent to the client; everything else is an unexpected failure. The callback is an application observer; the operational sink emits independently.
<!-- doc-code: ambient names="createMessage,realtime" -->
```js
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  onError(path, error, ctx) {
    sentry.captureException(error, {
      tags: { rpc: path },
      user: { id: ctx.user?.id }
    });
  }
});
```

### Standalone onError

Use the standalone `onError` function for cron jobs, effects, derived streams and `live.smooth()` tick callbacks. For an effect or derived recomputation, the first argument stays `'effect'` or `'derived'`. An optional third argument, `{ kind, path }`, identifies the registered export, such as `dashboard/stats`. Every dynamic instance shares this path. A smooth failure passes the topic name and the adapter's `SmoothDrainError`, whose `cause` is the thrown value, after the tick has delivered its `partial` output.

```js
import { onError } from 'svelte-realtime/server';

onError((path, error) => {
  sentry.captureException(error, { tags: { live: path } });
});
```

> `onCronError` still works but is deprecated - use `onError` instead.

### Dev-mode publish rate warning

In development, the framework samples `platform.pressure.topPublishers` at a configurable interval and logs a one-shot warning per topic when message rate crosses a threshold. Suggests `coalesceBy` and `volatile: true` mitigations and suppresses automatically when the topic is already configured with either.

```js
import { live } from 'svelte-realtime/server';

// Defaults: enabled, threshold 200 events/sec, intervalMs 5000
live.publishRateWarning({ threshold: 500, intervalMs: 10_000 });

// Disable entirely
live.publishRateWarning(false);
```

Production builds constant-fold the activation branch to dead code - zero overhead. The sampler runs once per platform on the first ctx-helpers cache miss; per-publish cost is unchanged. Topics already in `_topicCoalesce` or `_topicVolatile` are skipped (the user has already addressed them).

The client emits the same hint from the receiving side: in development it measures each stream's inbound frame rate and logs one warning per topic when it crosses the threshold, suggesting `coalesceBy` / `volatile` and linking the same guide. Streams declared with `coalesceBy` are suppressed; silence it everywhere with `configure({ publishRateHint: false })`. Production builds strip the client hint entirely (`import.meta.env`-gated), leaving zero residue on the inbound dispatch path.

### Dev-mode silent-topic warning

In development, the framework arms a one-shot timer when a stream first subscribes to a topic. If no events arrive within `thresholdMs` (default `30000`), it logs a warning naming the topic and the common causes:

```
[svelte-realtime] Topic 'audit:org-1' has subscribers but no events arrived within 30000ms.
  Common causes:
    - missing pg_notify trigger on the underlying table
    - no ctx.publish() call in the relevant handler
    - intentionally low-traffic topic (extend threshold or suppress)
  Configure: live.silentTopicWarning({ thresholdMs: 60000 })
  Suppress:  live.silentTopicWarning({ suppress: ['audit:org-1'] })
  Disable:   live.silentTopicWarning(false)
  See: https://svti.me/silent-topic
```

```js
import { live } from 'svelte-realtime/server';

// Lower the bar (default 30s)
live.silentTopicWarning({ thresholdMs: 5000 });

// Suppress per-topic for known-quiet streams (admin views, scheduled reports)
live.silentTopicWarning({ suppress: ['admin:audit', 'cron:reports'] });

// Disable globally
live.silentTopicWarning(false);
```

Topics starting with `__` (system topics: `__realtime`, `__signal:*`, `__custom`) are always skipped automatically; you don't need to add them to `suppress`. Each topic warns at most once per process; the warning never fires for a topic that has been live, and re-subscribing after a warn does not re-fire. Hard-gated to development - production builds constant-fold the activation branch to dead code, so apps not in dev mode pay zero cost regardless of configuration.

The watchdog reuses the same lifecycle hooks as the staleness watchdog (`staleAfterMs`): arms on first sub for the topic, observed on every publish, disarms on last unsub. Apps using both features share the per-topic timer machinery without paying twice.

### Per-stream `onError` for loader observability

For streams whose loader can fail, add `onError(err, ctx, topic)` to the stream options. See [Stream lifecycle hooks](#stream-lifecycle-hooks) for the full pattern. Per-stream observers fire alongside the global `onError` setter, not instead of it.

---

## Custom message handling

When you need to mix RPC with custom WebSocket messages, use `onUnhandled` or drop to `handleRpc` directly.

**With createMessage:**
<!-- doc-code: ambient names="createMessage,realtime" -->
```js
export const { open, close, unsubscribe, init, shutdown } = realtime();
export const message = createMessage({
  onUnhandled(ws, data, platform) {
    // handle non-RPC messages (binary data, custom protocols, etc.)
  }
});
```

**With handleRpc:**
```js
import { realtime, handleRpc } from 'svelte-realtime/server';
export const { open, close, unsubscribe, init, shutdown } = realtime();

export function message(ws, { data, platform }) {
  if (handleRpc(ws, data, platform)) return;
  // your custom message handling
}
```

**Progression:** `realtime()` -> `createMessage({...})` -> manual `handleRpc`. Start simple with `export const { open, close, message, unsubscribe, init, shutdown } = realtime()`, swap `message` for `createMessage({...})` when needed, and drop to `handleRpc` only for custom protocols. Exporting `init` (or `open`) arms strict wire-subscribe authorization before any client frame arrives; without `init`, `open`, or `subscribe`, nothing arms the gate until the first frame a message hook handles on that worker (a raw subscribe accepted before that first message is kept), and any unarmed socket on an unconfirmable platform closes with `1011`.

---

## Server-Side HMR

Changes to files in `src/live/` are hot-reloaded on the server without restarting `npm run dev`. When you save a file, the plugin:

1. Invalidates the changed module in Vite's server module graph
2. Clears all server-side registrations (RPC handlers, guards, cron jobs, derived streams, effects, aggregates)
3. Re-imports the registry module so every `__register*` call runs with the updated handler functions

This applies to all handler types - `live()`, `live.stream()`, `live.cron()`, `live.derived()`, `live.effect()`, `live.aggregate()`, `live.room()`, `guard()`, and everything else. Adding or deleting files in `src/live/` also triggers a full re-registration.

**Error recovery:** if the edited file has a syntax error, the previous handlers are restored so the server keeps working. Fix the error and save again.

**Active subscriptions:** existing stream subscribers keep their current data and connection. They will receive new events published by the updated handler, but the init function only runs on new subscriptions. A full page reload picks up the latest init logic.

**Cron jobs:** old intervals are cleared and restarted with the updated schedule and handler.

---

## DevTools

Instrumentation and overlay mounting require `import.meta.env.DEV === true` and a falsy `import.meta.env.PROD`. Importing `configureDevtools` in production or without a bundler environment creates no overlay or keyboard listener; `__devtools` is null. In Vite dev mode, the plugin injects an overlay showing active streams, RPC history, and connection status. Open it with the DevTools button or `Ctrl+Shift+L`. Close or Escape restores focus to the opening control; the panel does not trap focus.

The overlay uses a fixed dark theme for diagnostic contrast, plus system colors in forced-color mode. Hosts can override the CSS variables `--svr-dt-surface`, `--svr-dt-raised`, `--svr-dt-border`, `--svr-dt-text`, `--svr-dt-muted`, `--svr-dt-accent`, `--svr-dt-success`, `--svr-dt-warning`, `--svr-dt-error`, and `--svr-dt-focus` on the document root. Keep text and focus contrast when overriding them.

Use `configureDevtools` from `svelte-realtime/devtools` in development to set
`locale`, optional `direction` (`ltr` or `rtl`), and a `messages` map from English
labels to translated labels. Numbers and event times use the configured Intl locale; untranslated labels and relative ages stay English with `lang="en"` and left-to-right reading.
With translated messages, labels and relative ages use that locale and its reading direction; runtime identifiers have independent bidirectional isolation.

The Streams tab lists every store currently mounted on the page. For each one it shows:

| Field | Meaning |
|---|---|
| topic | Omitted with character-count metadata by default; the raw wire topic appears only during explicit unsafe payload capture. |
| merge | The store's merge strategy (`crud`, `latest`, `set`, `presence`, `cursor`). |
| subs | Active subscriber count; the entry disappears when this hits zero. |
| Last event | Event name of the most recent pub/sub frame and its localized relative age (`12 seconds ago` in English). |
| err | Stable error code plus an omitted-message marker by default; cleared on recovery. |

**Click any stream row to expand its most recent 20 envelopes.** The safe
default shows time, event name, and metadata such as value type, field count,
or array/string length; it does not retain the payload value. Stream capture starts paused. Turn off Pause to capture; turn it on to stop
capturing new events without affecting the live `Last event:` timestamp, and
Clear events empties every stream ring and offers Undo clear for 30 seconds. Undo merges new arrivals within the 20-event cap; another clear replaces the snapshot, and disabling unsafe capture purges it. The Raw toggle affects payload rendering only
when unsafe capture is enabled. The Raw setting persists via `localStorage`; capture starts paused on each page load.

**Privacy.** DevTools is metadata-only by default across every retained
surface: RPC args/results, pending calls, fire-and-forget args, stream topics,
stream payloads, stream error messages, and Smooth topic/self identifiers. Object property values are not
read; own property names may be enumerated only to count fields, but the names
are never retained. Bare strings become type/length metadata. Unreadable or
revoked proxies degrade to metadata instead of affecting the observed call.
This closes the credential gap that a key denylist cannot close.

Payload inspection is an explicitly unsafe, development-only opt-in:

```js
import { __devtools } from 'svelte-realtime/client';
if (__devtools) {
  __devtools.unsafeCapturePayloads = true;
  __devtools.redactKeys.add('paymentMethod');
  __devtools.redactKeys.add('ssn');
}
```

The opt-in applies case-insensitive exact-key redaction: `token` matches but
`sessionToken` does not. Bare strings, including echoed error text, have no key
to redact. Keep it off on shared machines, recorded demos, or pages that load
untrusted scripts. Disabling `unsafeCapturePayloads` immediately purges payloads
from history, pending calls, volatile sends, topics, errors, stream previews,
undo snapshots, and visible previews. Pending calls retain their path and start
time so later results enter History as metadata only, even after capture is re-enabled.
Disconnect also clears captures, disables unsafe capture, and pauses streams.
Use Clear captured data or `__devtools.clear()` when changing accounts on the
same connection. Unsafe capture caps recursion at depth 5 and arrays at 50 items.

The RPC tab shows pending calls (with elapsed time) and a 50-entry ring buffer of recent results (ok/err, duration). The Connection tab shows the bound connection state, time since its transition, stable failure class/code, recovery guidance, and counters. The header also shows the state. External close reasons and authentication text are never retained. Opening DevTools does not create a connection.

The Smooth tab is a per-stream inspector for `live.smooth` views (multiplayer prediction + lag compensation). For each live smoothed channel it pulls the prediction/interpolation telemetry from the adapter on each refresh tick: `predicting` vs `Prediction paused - waiting for resync` (`Command window full`; prediction resumes after the next acknowledgement), the un-acked reconciliation window (`unacked`/`windowCap`), the most recent reconciliation `divergence` and whether a correction is still `easing`, the remote-entity count, the `interp delay`, and whether the server clock is `synced`. Pull-based, so a smoothed view costs nothing until the tab is open. It needs `svelte-adapter-uws >= 0.6.0-next.35` (the channel's `stats()` surface); on an older adapter the row reads "telemetry unavailable".

Browser regressions for the overlay run separately from the unit suite. Install Chromium with `npx playwright install chromium`, then run `npm run test:devtools`. A missing browser fails the suite.

The plugin injects the overlay only in development. Disable that injection with:
<!-- doc-code: ambient names="realtime" -->
```js
realtime({ devtools: false })
```

---

## Testing

To share a random sequence between prediction and the server, import `createSharedRandom` from `svelte-realtime/client` or `svelte-realtime/server`. Call `createSharedRandom(seed)` with the same numeric seed on both sides. Draw values in the same order with `float()` (zero inclusive, one exclusive) or `u32()` (unsigned 32-bit integer). Call `reseed(seed)` to restart the sequence.

For deterministic runs across seeds, see [Reproduce a live or smooth simulation](./docs/simulations.md). The examples use `svelte-realtime/sim` to replay a single result and compare runs across seeds.

Use `createTestEnv()` from `svelte-realtime/testing` to test your live functions without a WebSocket server. Pass your `hooks.ws` exports or the result of `realtime(...)` as `createTestEnv({ hooks })` to exercise subscription gates: the harness runs `subscribeBatch` (taking precedence over `subscribe`) and `unsubscribe` (on revoked or denied tracked-subscription cleanup), and ignores `open`, `close`, `message`, `init`, `shutdown`, and `upgrade` (plugin memberships created by a gate are not left through `hooks.close` on `disconnect()`). Pass `hooks: {}` to test a missing tenant hook export; omitting the option uses the built-in tenant guard.

```js
import { describe, it, expect, afterEach } from 'vitest';
import { createTestEnv } from 'svelte-realtime/testing';
import * as chat from '../src/live/chat.js';

describe('chat module', () => {
  const env = createTestEnv();
  afterEach(() => env.cleanup());

  it('sends and receives messages', async () => {
    env.register('chat', chat);

    const alice = env.connect({ id: 'alice', name: 'Alice' });
    const bob = env.connect({ id: 'bob', name: 'Bob' });

    // Subscribe Bob to the messages stream
    const stream = bob.subscribe('chat/messages');
    await new Promise(r => setTimeout(r, 10));

    // Alice sends a message
    const msg = await alice.call('chat/sendMessage', 'Hello!');
    expect(msg.text).toBe('Hello!');

    // Bob receives the live update
    await new Promise(r => setTimeout(r, 10));
    expect(stream.events).toHaveLength(1);
  });
});
```

**TestEnv API:**

| Method | Description |
|---|---|
| `register(moduleName, exports)` | Register a module's live functions |
| `connect(userData)` | Create a fake connected client |
| `cleanup()` | Clear all state (call in `afterEach`) |
| `platform` | The mock platform object |
| `tick(ms?)` | Deprecated no-op. In Vitest, call `vi.useFakeTimers()` before setup and `vi.advanceTimersByTime(ms)` to advance the clock. |

**TestClient API:**

| Member | Description |
|---|---|
| `userData` | This socket's copy of the data passed to `connect()`. Change its fields to simulate an identity change on the same connection. |
| `call(path, ...args)` | Call a `live()` function |
| `subscribe(path, ...args)` | Subscribe to a `live.stream()` |
| `binary(path, buffer, ...args)` | Call a `live.binary()` function |
| `sendRaw(frame)` / `onMessage(fn)` | Send an encoded frame through the dispatcher; observe direct server messages (test a hand-written wire client) |
| `disconnect()` / `reconnect()` | Simulate connection state changes |

**TestStream API:**

| Property | Description |
|---|---|
| `value` | Latest value from the stream |
| `error` | Error if the stream failed |
| `topic` | The topic the stream is subscribed to |
| `events` | All pub/sub events received |
| `hasMore` | Whether more pages are available |
| `waitFor(predicate, timeout?)` | Wait for a value matching a predicate |
| `simulatePublish(event, data)` | Publish a server-side event to this stream's topic. Equivalent to `env.platform.publish(stream.topic, event, data)`, but discoverable on the stream return where the test is already focused. Throws if the topic is not yet known (await the initial subscribe first). |

### Chaos harness

`createTestEnv({ chaos: { dropRate, seed } })` enables fault injection on `platform.publish` so tests can verify resilience to message drops without spinning a real cluster.

```js
import { createTestEnv } from 'svelte-realtime/testing';

// 50% drop rate, deterministic via seed
const env = createTestEnv({
  chaos: { dropRate: 0.5, seed: 'rep-1234' }
});

env.register('chat', chat);
const client = env.connect({ id: 'u1' });
const stream = client.subscribe('chat/messages');

// Publish 100 events; ~50 of them get dropped.
for (let i = 0; i < 100; i++) {
  env.platform.publish('chat-messages', 'created', { id: i });
}
// Same seed -> same drop sequence across runs, so failures replay.
```

Runtime control via `env.chaos`:

| Method/property | Description |
|---|---|
| `env.chaos.set({ dropRate?, seed? })` | Apply (or replace) chaos config mid-test. |
| `env.chaos.disable()` | Equivalent to `set(null)`. |
| `env.chaos.config` | Current `{ dropRate, seed }` or `null`. |
| `env.chaos.dropped` | Running count of `platform.publish` drops. |
| `env.chaos.resetCounter()` | Zero the counter without changing config. |

Currently models the `drop-outbound` scenario only - `platform.publish` events to subscribers are dropped at the platform layer. RPC replies (`platform.send`) are exempt because timing them out would just hang test code; the chaos harness is for testing pub/sub resilience, not RPC retry behavior. For genuine concurrent Yjs map, array and text operations over native document RPCs, use [`runCrdtConvergence`](docs/crdt-convergence.md) from `svelte-realtime/sim` in an isolated Node process. Its seeded reorder/duplicate schedule checks an independent final-state ledger and reports actual execution counts and source provenance; drop/corrupt modes must fail.

### Direct ctx unit tests

`createTestContext({ user })` builds a `ctx`-shaped object suitable for direct unit tests of guards and predicates - helper methods are no-ops, and the user / cursor / connectionId / requestId / traceContext / rerun can be overridden. A supplied Platform's `trace` surface is mirrored onto the context. Use this when the function under test takes `ctx` and synchronously returns a value; reach for `createTestEnv()` only when you need full publish/subscribe round-trips.

```js
import { createTestContext } from 'svelte-realtime/testing';

const adminOnly = (ctx) => ctx.user?.role === 'admin';

expect(adminOnly(createTestContext({ user: { role: 'admin' } }))).toBe(true);
expect(adminOnly(createTestContext({ user: { role: 'viewer' } }))).toBe(false);
expect(adminOnly(createTestContext())).toBe(false);
```

The returned shape mirrors the production `_buildCtx`: `user`, `ws`, `platform`, `publish`, `cursor`, `throttle`, `debounce`, `signal`, `batch`, `shed`, `connectionId`, `requestId`, `traceContext`, and `trace`. Helpers default to no-op stubs (`publish` returns `true`, `shed` returns `false`, etc.), which is correct for predicates that only read `ctx.user` or `ctx.cursor`. `ctx.batch` mirrors the production semantics in both forms - the list form publishes through `ctx.publish` (observable when your test overrides it), and the collector form buffers/flushes/drops exactly like the server, so handler code that relies on the all-or-nothing guarantee tests truthfully.

### Recorded-response fixtures

Capture a real response once - from a live run, an integration test, or by hand - and replay it deterministically in unit tests, instead of re-hitting a source that is expensive or flaky to produce live:

```js
import { recordResponse, replayResponse, clearRecordedResponses } from 'svelte-realtime/testing';

// Once (e.g. pasted from a live capture, or written in a beforeAll):
recordResponse('billing/invoice@paid', { ok: true, data: { id: 'inv_1', status: 'paid', total: 4200 } });

// In tests - a fresh deep copy per call, so mutation never leaks across tests:
const res = replayResponse('billing/invoice@paid');
expect(renderInvoice(res.data)).toContain('paid');

afterEach(() => clearRecordedResponses());
```

Responses must be JSON-serializable (wire responses always are); an unknown ref throws with the list of recorded refs, so a typo'd fixture name fails loudly instead of returning `undefined`.

### Asserting guard rejections

`expectGuardRejects(promise, expectedCode?)` awaits a call, asserts it rejected with a `LiveError` of the expected code (default `'FORBIDDEN'`), and returns the error. An accepted anonymous connection from `env.connect()` or `env.connect(null)` has user data with a loopback `remoteAddress`, like the adapter. Check the user or session ID to decide whether it is authenticated.

```js
import { createTestEnv, expectGuardRejects } from 'svelte-realtime/testing';

const env = createTestEnv();
env.register('admin', adminModule);

const user = env.connect({ role: 'viewer' });

// Guards that throw FORBIDDEN are the default case
await expectGuardRejects(user.call('admin/destroyAll'));

// Anonymous calls typically reject with UNAUTHENTICATED
const anon = env.connect(null);
await expectGuardRejects(anon.call('admin/destroyAll'), 'UNAUTHENTICATED');

// The rejected error is returned for further assertions
const err = await expectGuardRejects(user.call('admin/destroyAll'));
expect(err.message).toMatch(/admin role/);
```

---

## Server API reference

Import from `svelte-realtime/server`.

| Export | Description |
|---|---|
| `live(fn)` | Mark a function as RPC-callable |
| `live.stream(topic, initFn, options?)` | Create a reactive stream |
| `live.channel(topic, options?)` | Create an ephemeral pub/sub channel |
| `live.binary(fn, options?)` | Mark a function as a binary RPC handler (`maxSize` limits payload, default 10MB) |
| `live.upload(fn, options?)` | Streaming upload handler (chunked, abortable async-iterable; `maxSize` 100MB, `maxConcurrentPerSession` 4, `maxBufferedChunks` 64) |
| `live.validated(schema, fn)` | RPC with [Standard Schema](https://standardschema.dev/) input validation (Zod, ArkType, Valibot, etc.) |
| `live.deprecate(fn, options?)` | Mark a live function deprecated; the client dev-warns once per path with the optional `message` / `since` / `use` / `removeBy` |
| `live.cron(schedule, topic, fn)` | Server-side scheduled function |
| `live.flag(topic, initialValue?, options?)` | Feature flag exposed as a readable stream with a server-side `.set(value)` |
| `live.derived(sources, fn, options?)` | Server-side computed stream (static or dynamic sources) |
| `live.effect(sources, fn, options?)` | Server-side reactive side effect |
| `live.aggregate(source, reducers, options)` | Real-time incremental aggregation |
| `live.room(config)` | Collaborative room (data + presence + cursors + actions) |
| `live.multiplayer(config)` | Collaborative surface: room sub-streams plus an aggregated roster view (`room(...)` joins and returns `others` / `cursors` / `me`, colored and deduped, following a getter for its args; `watch(...)` returns the same view without joining), live cursors (move / reportViewport), field surfaces (typing / selections / advisory locks / reactions), connection status, and `identify(key)` |
| `live.webhook(topic, config)` | HTTP webhook-to-stream bridge |
| `live.gate(predicate, fn)` | Conditional stream activation |
| `live.rateLimit(config, fn)` | Per-function sliding window rate limiter |
| `live.rateLimits(config)` | Registry-level rate limits with `default` / `overrides` / `exempt` |
| `live.middleware(fn)` | Global middleware (runs before guards) |
| `live.access.*` | Subscribe-time access control helpers |
| `guard(...fns)` | Per-module auth middleware |
| `LiveError(code, message?)` | Typed error sent to the client. Pass a string identifier such as `NOT_FOUND` first and the human-readable message second. |
| `handleRpc(ws, data, platform, options?)` | Low-level RPC handler |
| `message` | Ready-made message hook (auto bus-wraps when `setBus` is wired) |
| `createMessage(options?)` | Custom message hook factory (auto bus-wraps unless `options.platform` is provided) |
| `realtime(config?)` | One-call setup returning `{ open, close, message, unsubscribe, init, shutdown, upgrade? }` - wires bus + leader + platform from a single declaration of cluster intent |
| `onShutdown(handler, { drainMs }?)` | Register a teardown handler run on graceful shutdown after in-flight work drains; returns an unregister fn (re-export `shutdown` from `realtime()` for it to fire) |
| `setBus(bus)` | Configure the process-wide bus consulted by every framework publish surface (alias for `configureCron({ bus })`) |
| `getBus()` | Read the process-wide bus, or `null` |
| `getPlatform()` | Read the framework-owned composed platform after `init` has captured it |
| `publish(topic, event, data, options?)` | Top-level publish helper (routes through the composed platform; relays via bus when wired) |
| `pipe(stream, ...transforms)` | Composable stream transforms |
| `getIdentityKey(ctx)` / `getIdentityKey(ws)` | Read the smooth entity key for a connection |
| `close` | Ready-made close hook (fires onUnsubscribe for remaining topics) |
| `unsubscribe` | Ready-made unsubscribe hook (fires onUnsubscribe in real time) |
| `setCronPlatform(platform)` | Capture platform for cron jobs (call from `init({ platform })`) |
| `configureCron({ leader, bus })` | Cluster-mode leader gate for cron (default: every worker fires); `bus` also wires the process-wide bus |
| `onError(handler)` | Global error handler for cron, effects, derived, and smooth tick callbacks |
| `onCronError(handler)` | Deprecated alias for `onError` |
| `enableSignals(ws)` | Enable point-to-point signal delivery |
| `_activateDerived(platform)` | Enable derived stream listeners |
| `live.metrics(registry)` | Opt-in Prometheus metrics |
| `live.breaker(options, fn)` | Circuit breaker wrapper |

---

## Client API reference

Import from `svelte-realtime/client`.

| Export | Description |
|---|---|
| `RpcError` | Typed error with `code` field |
| `UploadHandle<T>` | Type for `live.upload` client handles (thenable + events + cancel) |
| `batch(fn, options?)` | Group RPC calls into one WebSocket frame (or send bare frame when only one call was collected) |
| `configure(config)` | Connection hooks, offline queue, upload frame size, `volatileBackpressureBytes` |
| `combine(...stores, fn)` | Multi-store composition |
| `onSignal(userId, callback)` | Listen for point-to-point signals |
| `onDerived` | Reactive derived topic subscription (the adapter's, on the bound connection) |
| `simulateOffline()` / `resumeOnline()` | Pause the connection as a dropped network would, and reconnect it ([Simulating offline](#simulating-offline)) |

**Stream store methods** (on `$live/` stream imports):

| Method/Property | Description |
|---|---|
| `error` | `CurrentReadable<RpcError \| null>` - current error, or `null` when healthy |
| `status` | `CurrentReadable<'loading' \| 'connected' \| 'reconnecting' \| 'error'>` - connection status |
| `optimistic(event, data)` | Apply instant UI update, returns rollback function |
| `hydrate(initialData)` | Pre-populate with SSR data |
| `loadMore(...extraArgs)` | Load next page (cursor-based) |
| `hasMore` | Whether more pages are available |
| `cursor` | Retained opaque server cursor for the next page, or `null` |
| `enableHistory(maxSize?)` | Start tracking for undo/redo |
| `undo()` / `redo()` | Navigate history |
| `canUndo` / `canRedo` | Whether undo/redo is available. Reactive in Svelte 5 templates and runes. |
| `when(condition)` | Conditional subscription |

---

## Vite plugin options

Import from `svelte-realtime/vite`.

```js
import realtime from 'svelte-realtime/vite';

export default {
  plugins: [sveltekit(), uws(), realtime({ dir: 'src/live' })]
};
```

| Option | Default | Description |
|---|---|---|
| `dir` | `'src/live'` | Directory containing live modules |
| `typedImports` | `true` | Generate `.d.ts` for typed `$live/` imports |
| `devtools` | `true` | Enable the in-browser DevTools overlay in dev mode |
| `offline` | `undefined` (automatic) | Include the [offline queue](#offline-queue) when Vite detects offline configuration or cannot rule it out. Use `true` for generated configuration. With `false`, the browser build omits the queue and rejects `configure({ offline })`. |
| `crdt.reconcileIntervalMs` | `30000` | Background reconciliation interval in milliseconds for generated document channels; `0` disables it; finite intervals cap at `2147483647` |

The plugin resolves `$live/chat` to `src/live/chat.js`, generates client stubs, supports nested directories (`$live/rooms/lobby`), and watches for file changes in dev mode. With `typedImports` enabled, generated RPC and stream declarations refer to the server module's types. They omit `ctx`, preserve inferred returns and local or imported aliases, and use the schema's input type for validated calls. Enable TypeScript's `allowJs` for JSDoc inference. JavaScript without `allowJs` or a corresponding declaration falls back to `any`. If a type depends on its own generated client, give the server handler an explicit return type. Before a typecheck-only command, create `scripts/generate-live.mjs` with `import { generateTypes } from 'svelte-realtime/vite'; generateTypes();` and run `node scripts/generate-live.mjs && svelte-kit sync && svelte-check --tsconfig ./tsconfig.json` from the project root (for example in your package's `check` script). `generateTypes({ root, dir })` synchronously refreshes `$types.d.ts` without a production build or executing server modules; defaults are the working directory and `src/live`. It does not load Vite configuration: pass the plugin's `dir` for a custom live directory and include the generated file in your TypeScript configuration. Repeated calls pick up added, changed and deleted modules, keep unchanged output intact, and report filesystem failures. A missing live directory prints its resolved path. Check `root` and `dir` if you see that warning.

---

## Benchmarks

The benchmark reports in-process RPC dispatch, copied merge kernels and non-RPC rejection. Requests are encoded before timing; response delivery is mocked and validates correlation, success and returned data. Network, request serialization and response encoding are excluded. Dispatch is a CPU microbenchmark with one request in flight in a closed loop. Output records the package version, Node runtime, CPU model and logical cores, platform, execution mode, command argument vector, success/error counts and non-RPC diagnostic count. Set `NODE_ENV=production` in your environment for production-mode results; other values use development mode.

Run with (add `--check` for a short correctness check without throughput timings):

```bash
node bench/rpc.mjs
```

What gets measured:
- **RPC dispatch overhead**: time for `handleRpc` to parse, look up the registry, build ctx, execute, and respond - compared to calling the function directly
- **Stream merge throughput**: copied `crud`, `latest`, `set`, `presence` and `cursor` kernels over varying array sizes; excludes the live client store, subscribers and optimistic queue
- **Fast-path rejection**: how quickly non-RPC messages are identified and skipped

These kernel examples use `Map<key, index>` lookups and array copies; the CRUD and presence examples use swap-remove deletion. Their numbers describe these kernels, not end-to-end client delivery. Every rejection fixture is checked against the real dispatcher before timing, and an invalid RPC outcome fails the run instead of being counted as successful throughput.

### Event batching (browser)

In the browser, a stream folds incoming pub/sub events into its next display value in arrival order. Cursor streams group short bursts of samples. The stream publishes the resulting value to Svelte subscribers on the next `requestAnimationFrame`. This batching is automatic. Before its subscribe answer, a stream can hold up to 1,024 frames and 4 MiB of estimated payloads. On overflow, a loader-backed stream requests a full snapshot. An ephemeral `live.channel` resumes future events because its server stores no history.

With high-frequency streams (e.g. 1000 cursors at 20 updates/sec), this reduces reactive store updates from ~20,000/sec to ~60/sec (one per frame, or in a microtask after 1,024 arrivals within one frame). All merge operations still run, but Svelte only diffs and re-renders once per batch. The [client timing guide](docs/client-timing.md#animation-frames) describes the 1,024-arrival flush, hidden-tab behavior, and the order of local and received changes.

In Node/SSR (tests, `__directCall`, etc.), events apply synchronously - no batching overhead.

See [bench/rpc.mjs](https://github.com/lanteanio/svelte-realtime/blob/dev/bench/rpc.mjs) for the full source.

---

To run the package's own tests from a fresh clone, install both the root dependencies (`npm ci`) and the scaffold fixture (`npm ci --prefix test/fixture`) first.

```bash
npm test
```

---

## Tauri and Capacitor

svelte-realtime works with Tauri and Capacitor without any static build or architectural changes.

Both runtimes let you point their webview at a live URL instead of local files. Your SvelteKit app runs on the server as normal - SSR, WebSocket hydration, live stores, RPC - and the native wrapper adds platform APIs (camera, push notifications, filesystem, etc.) on top.

**Capacitor** - `capacitor.config.ts`:

```ts
import { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.example.app',
  appName: 'My App',
  server: {
    url: 'https://yourapp.com'
  }
};

export default config;
```

**Tauri** - `tauri.conf.json`:

```json
{
  "build": {
    "devPath": "https://yourapp.com",
    "distDir": "https://yourapp.com"
  }
}
```

The webview loads your server directly. No static adapter, no URL configuration in the client, nothing special in your SvelteKit code.

---

## License

MIT
