# Changelog

All notable changes to `svelte-realtime` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

**Upgrading through 0.6?** Start with the [capability and required-action index](docs/0.6-upgrade.md).

Published artifact identities are recorded in the [release manifest](docs/release-manifest.md).

## [Unreleased]

### Changed

- A call costs the server about 10 percent less than in 0.6.0, each of several calls in one frame about 20 percent less, and a call with an idempotency key about 40 percent less. A call no longer leaves objects behind that only a full garbage collection can free, which happened to the first tens of thousands of calls after a start.
### Added

- `beforeReplay`, `onReplayError`, `onConflict` and the entries of a `replay` function get `sentAt` if the call was sent before and its answer never came. Without `live.idempotent` nothing else tells you that such an edit may have run. See [Recover interrupted replays](docs/offline-queue.md#recover-interrupted-replays).
- `runLiveSim` returns `checks`, the number of values it compared, and `unansweredStreams`, the subscriptions it could not compare. A live swarm names the seeds that compared nothing in `summary.uncheckedSeeds`. `checkSimGoldens` lists failing seeds that the baseline does not know in `newFailures`.
- A page that reads a stream while the server renders it opens the connection while the browser reads the HTML. See [Open the connection while the page loads](docs/vite.md#open-the-connection-while-the-page-loads).

### Changed

- `live.idempotent` with a `store` and without `ttlSeconds` remembers calls from a browser's offline queue for as long as the queue can repeat them, up to seven days. Calls made online keep the 48 hours. To keep 48 hours for all calls, set `ttlSeconds: 172800`.
- Before an upload the offline queue asks the server for a mark, with a call to `__offline/mark` that runs no code of the app. This takes one more round trip. Each edit is then stored as sent right before it leaves, and the upload waits for that write. A test with a mocked connection has to answer it, or the upload starts five seconds later.
- `createIndexedDbStore()` puts writes that come together into one transaction. If that fails, each of them is tried again on its own.
- `live.idempotent` refuses a call with a key of the app with `IDEMPOTENCY_KEY_EXPIRED` if the page sends it again after a lost answer and the server cannot know any more whether it ran, for example after a restart with the in-process store. It used to run again.
- If a stored edit is given up after a reload and there is no `onReplayError`, the console says so once per page.
- `checkSimGoldens` is not `ok` if a seed that is missing from the baseline fails, if the replay of a seed gave another outcome, or if the baseline is empty. A swarm that ran no seed is not `ok` either.
- `runLiveSim` reports `live.stream-unobserved` for a topic with an expected state that nobody subscribed to. It compares the expected state with everything a subscriber shows, so name the rows of the loader too. `api.expect` throws after the run has ended.
- Pages load less of the client. In an app with one kind of page, one that shows rows
  and changes them with `mutate()` goes from 36.1 to 27.0 KB, one that only shows
  rows from 30.1 to 24.4 KB, and one that only calls functions from 12.1 to 11.4 KB.
  `optimistic()`, `rune()`, the updates of `.current` and `with()` of a function come
  with the pages that name them, see [what a page loads](docs/vite.md#what-a-page-loads).
  Up to 3.2 KB of it need svelte-adapter-uws 0.6.1.
- The console warning about a proxy that drops the cookies of the WebSocket upgrade is shorter.
- A page that shows rows no longer loads the code of a `live.smooth` view (7 KB) or a `live.multiplayer` room (9 KB) that the same live file declares.

### Fixed

- A stored offline edit whose answer was lost no longer runs a second time when it comes back after the server has forgotten its key, for example after three days or after a restart with the in-process store. `live.idempotent` refuses it with `IDEMPOTENCY_KEY_EXPIRED`, and `onReplayError` gets the edit: look up whether it went through, and make the call again if not. An edit that was never sent still runs, also if the page died during the upload. Both ends need this version.
- The offline queue no longer sends a stored edit whose copy it cannot mark as sent, for example on a full disk. It deletes the copy and sends the edit from memory, or reports `OFFLINE_STORE_FAILED` and tries again later.
- Calls with the same idempotency key in one turn share a request, but each now waits for its own `timeout`, also in the offline queue. The later ones used to get that of the first.
### Added

- `runLiveSim` returns `checks`, the number of values it compared, and `unansweredStreams`, the subscriptions it could not compare. A live swarm names the seeds that compared nothing in `summary.uncheckedSeeds`. `checkSimGoldens` lists failing seeds that the baseline does not know in `newFailures`.

### Changed

- `checkSimGoldens` is not `ok` if a seed that is missing from the baseline fails, if the replay of a seed gave another outcome, or if the baseline is empty. A swarm that ran no seed is not `ok` either.
- `runLiveSim` reports `live.stream-unobserved` for a topic with an expected state that nobody subscribed to. It compares the expected state with everything a subscriber shows, so name the rows of the loader too. `api.expect` throws after the run has ended.

### Fixed

- `runLiveSim` no longer reports a difference if only the order of fields differs, or if a subscriber got its rows from the loader. Two different maps, sets, errors or promises no longer count as equal, and neither do `NaN` and `null`.
- `api.expect` and `api.authoritative` of `runLiveSim` compare what kind of value each one is before its content, so an array or object never equals a map, a set, an error or binary data. A date still equals its ISO string, which is what the browser receives.
- A page that follows a stream takes 1.9 kB less memory on the server, and 0.4 kB less for each room it joins.
- The server starts with less work. Node's HTTP client and the replay plugin of the adapter load with their first use.
- Node no longer parses the `exports` of the package again for every file it loads.
- An edit that expired while the page was closed is reported to `onReplayError` with `STALE` by the next page. It used to disappear without a word.
- `offlineCheckpoint().gapDetected` is also set when a later edit succeeds after one that expired while the page was closed, that a final close rejected or that another tab reported as failed. Tabs whose calls go up together show the same checkpoint.

## [0.6.0] - 2026-12-31

<!-- consumer-release-summary:start -->
### Consumer summary

- **Breaking: `live.lock` on several worker threads.** With `CLUSTER_WORKERS` above 1, `live.lock` without a `lock` option is refused, because each worker held a lock of its own and the handler ran once in each.
  - **Affects:** Applications with `CLUSTER_WORKERS` above 1 that use `live.lock`, also around cron jobs and effects.
  - **Action:** Pass `lock: createDistributedLock(redis)`, or `lock: createLock()` to keep one lock in each worker.
  - **Requires:** `createDistributedLock` comes from the extensions, `createLock` from `svelte-adapter-uws/plugins/lock`.
  - **Compatibility:** Without the option these calls answer `UNAVAILABLE`. Nothing changes with one worker or with a `lock`.
  - **Detail:** [Several workers](docs/concurrency.md#several-workers-or-servers).
- **Breaking: `live.idempotent` on several worker threads.** With `CLUSTER_WORKERS` above 1, `live.idempotent` without a `store` option refuses calls with a key, because each worker kept results of its own and a retry on another worker ran the handler again.
  - **Affects:** Applications with `CLUSTER_WORKERS` above 1 that use `live.idempotent`.
  - **Action:** Pass `store: createIdempotencyStore(redis)`, or `store: workerIdempotencyStore` to keep one store in each worker.
  - **Requires:** `createIdempotencyStore` comes from the extensions, `workerIdempotencyStore` from `svelte-realtime/server`.
  - **Compatibility:** Without the option these calls answer `UNAVAILABLE`. Nothing changes with one I/O worker, with a `store` or for calls without a key.
  - **Detail:** [Several workers](docs/idempotency.md#several-workers-or-servers).
- **Breaking: shared documents on several worker threads.** With `CLUSTER_WORKERS` above 1, `live.doc`, `live.map` and `live.array` open only with `platform.crdt`, because each worker kept a copy of its own and the last one saved replaced what the others had written.
  - **Affects:** Applications on a 0.6 prerelease with `CLUSTER_WORKERS` above 1 and shared documents.
  - **Action:** Set `platform.crdt = createCrdtCluster(redis)`, or run one I/O worker.
  - **Requires:** `createCrdtCluster` comes from the extensions.
  - **Compatibility:** Without it the documents answer `UNAVAILABLE`. Nothing changes with one I/O worker or with `platform.crdt`.
  - **Detail:** [Running across a cluster](docs/shared-documents.md#running-across-a-cluster).
- **Breaking: room hosts on several worker threads.** With `CLUSTER_WORKERS` above 1, a room with `owner: true` has a host only with `platform.redis`, because each worker named a host of its own.
  - **Affects:** Applications with `CLUSTER_WORKERS` above 1 and rooms with `owner: true`.
  - **Action:** Set `platform.redis`, or run one I/O worker.
  - **Requires:** A Redis client on the platform.
  - **Compatibility:** Without it `ownerOnly` actions answer `FORBIDDEN` and `ctx.owner()` is `null`. Nothing changes with one worker or with `platform.redis`.
  - **Detail:** [Room ownership](docs/rooms.md#room-ownership-owner-true).
- **Breaking: live functions called on the server.** A function imported from `$live/...` no longer runs in server code, where it ran without `upgrade()`, middleware and `_guard`.
  - **Affects:** Applications that call one in a `load`, form action, endpoint, hook or component during the server render, live files that import a live function of another one, and tests that import a handler from `$live/...`.
  - **Action:** Move the call to the browser, read a stream with `.load()`, or share a function from `src/lib/server`. In a live file, import the other file by its path, such as `./orders.js`; the build names these imports. In tests, import the live file by its path or replace it with `vi.mock('$live/...')`.
  - **Requires:** No configuration changes.
  - **Compatibility:** In a `load`, action, endpoint or hook the call rejects, and a rejection that nobody handles ends the server. In a component it gets no answer on the server. Calls from the browser and `.load()` work as before.
  - **Detail:** [Live functions called on the server](docs/0.6-upgrade.md#live-functions-called-on-the-server).
- **Breaking: two live files with one name.** `src/live/admin.js` beside `src/live/admin.ts` stops `vite build` and `vite dev`, because a page got the functions of one file and the server could run those of the other.
  - **Affects:** Applications with two files in one folder of `src/live` whose names differ only in `.js` and `.ts`.
  - **Action:** Merge the two files, rename one, or delete compiled output next to its source. The error names every pair.
  - **Requires:** No configuration changes.
  - **Compatibility:** `.d.ts`, `.shared`, `.test` and `.spec` files next to a live file are not affected.
  - **Detail:** [One file for each name](docs/module-auth.md#one-file-for-each-name).
- **Breaking: reserved room topics.** A room whose topic ends in `:presence`, `:owner`, `:cursors` or `:reactions` is refused, because that topic is a stream of another room.
  - **Affects:** Applications with ids in the room topic that can end this way, such as `sales:owner` or `owner` in `'board:' + id`.
  - **Action:** Put the id elsewhere in the topic, for example `'board:' + id + ':room'`, and change the topic wherever you publish to it by hand.
  - **Requires:** No configuration changes.
  - **Compatibility:** Such a room answers `INVALID_TOPIC`. Other rooms, and streams and channels of your own, are not affected.
  - **Detail:** [Rooms](docs/rooms.md).
- **Breaking: async functions in options that need an answer at once.** Options such as `key`, `leader`, `tenant`, `transform` and `presence` refuse an async function, because its promise was used as the value.
  - **Affects:** Applications that pass an async function, or one that returns a promise, to one of the [listed options](docs/0.6-upgrade.md#default-changes).
  - **Action:** Make it synchronous. Look values up in the `upgrade` hook and keep them in `ctx.user`, or put them on the event before you publish it.
  - **Requires:** No configuration changes.
  - **Compatibility:** An async function throws at declaration. A plain function that returns a promise counts as one that threw.
  - **Detail:** [Default changes](docs/0.6-upgrade.md#default-changes).
- **Breaking: wrapped binary functions.** A `live.binary` function inside a wrapper such as `live.rateLimit` or `live.validated` refuses every call. It was reached as a plain call, without its size limit.
  - **Affects:** Applications that wrap `live.binary(...)`.
  - **Action:** Put `live.binary(...)` outside the wrapper.
  - **Requires:** No configuration changes.
  - **Compatibility:** Binary functions without a wrapper work as before.
  - **Detail:** [Binary RPC](docs/binary-rpc.md).
- **Changed: what a page loads.** A production build gives each page only the parts of the client it uses. A page that only calls functions loads 12 KB of Realtime and its adapter in an app with one kind of page and 18 KB in one with seven, where `0.6.0-next.93` loaded 19 and 35 KB and `0.5.12` 6 and 12 KB. One that shows rows loads 30 and 38 KB, after 32 and 36 KB, and 11 and 13 KB. Pages with `mutate()`, undo or a `live.smooth()` view load 2 to 13 KB more than in `0.6.0-next.93`, because these can do more now.
  - **Affects:** Applications built with Vite.
  - **Action:** Write the methods of a stream by their name. One that is put together at runtime, such as `stream['mu' + 'tate']`, throws an error in a build when no other code names it.
  - **Requires:** No configuration changes. The small size of a page of calls needs a `svelte-adapter-uws` newer than `0.6.0-next.99`; with that version it is 17 KB.
  - **Compatibility:** Development, Vitest, library builds and a direct import from `svelte-realtime/client` have all parts.
  - **Detail:** [What a page loads](docs/vite.md#what-a-page-loads).
- **Changed: calls that wait for a live file.** Calls to a file that has not finished loading are limited to 4 MiB for one connection and 64 MiB for a worker, and further calls get `OVERLOADED`.
  - **Affects:** Applications with a live file that loads slowly or never finishes, and clients that send large calls right after connecting.
  - **Action:** Handle `OVERLOADED` on the client, and give a top-level `await` in a live file a time limit.
  - **Requires:** No configuration changes.
  - **Compatibility:** Files that load in time are not affected, unless one connection sends more than 4 MiB of calls before.
  - **Detail:** [Calls to a module that is still loading](docs/rpc-admission.md#calls-to-a-module-that-is-still-loading).
- **Fixed: `upgrade` hooks copied from the docs.** Several examples in the docs let visitors in whose session lookup found nobody.
  - **Affects:** Applications whose `upgrade` hook returns the answer of the lookup untested, or tests an async lookup without `await`.
  - **Action:** `await` the lookup, return `false` when it finds nobody, and return the fields you need.
  - **Requires:** No configuration changes.
  - **Compatibility:** `svelte-adapter-uws` newer than `0.6.0-next.99` refuses an empty answer such as `null`, so an app with guests has to return `{}` for them. A test without `await` stays unsafe until you edit it.
  - **Detail:** [Require a signed-in user](docs/access-control.md#require-a-signed-in-user).
- **Added: durable cluster erasure.** On a detected cluster, plain `live.forget` now waits for every configured worker and reports each outcome.
  - **Affects:** Applications using a bus, leader, cluster coordinator or multiple adapter workers.
  - **Action:** Await `startForgetCluster` on each worker before accepting traffic, and export the `shutdown` hook of `realtime()`, which gives the worker's slot back on a normal stop.
  - With documents in the cascade, every worker calls `purgeUser` once its own replicas are gone. It has to be idempotent, and the call rejects if it fails on any worker.
  - **Requires:** A fixed roster and a durable store such as `createRedisForgetClusterStore`.
  - **Compatibility:** Single-worker calls and explicit `scope: 'worker'` remain supported. Unconfirmed cluster calls reject with `FORGET_INCOMPLETE`.
  - **Detail:** [Cluster erasure](docs/erasure-jobs.md#cluster-erasure).
- **Fixed: lockfile diagnostics.** Contributors who run the test suite with silent npm output now see which dependencies are missing from a stale lockfile, so they can identify the affected package and regenerate its lock without repeating the check at a different log level.
  - **Affects:** Local and automated checks that run npm with `--silent`.
  - **Action:** Use the reported package path and install flags when updating a stale lock.
  - **Requires:** No configuration changes.
  - **Compatibility:** The same mismatched locks fail validation.
  - **Detail:** [Lockfile diagnostics](#fixed).
<!-- consumer-release-summary:end -->

### Added

- With several worker threads (`CLUSTER_WORKERS`), each worker says once which option is missing when `live.push`, `live.notify`, a room list, `ctx.setAlarm`, `live.smooth` or `deadLetter: true` is used without the one that shares its state: people on another worker get no push, disappear from the list while they are still there or play in another copy of the room, an alarm set on two workers runs twice, and undelivered webhooks are listed only on the worker that sent them. The clustering guide lists [what each worker keeps for itself](docs/clustering.md#what-each-worker-keeps-for-itself).
- The client `failure` store exposes the adapter's [wire revision mismatch](docs/reconnection.md) on retry and exhaustion. Subscribers that arrive after the final attempt can still read its cause.
- [Upload endpoints](docs/uploads.md#wrapping-an-upload) support `live.public`, `live.deprecate`, `live.validated`, `live.rateLimit`, `live.scoped`, `live.breaker`, `live.lock` and `live.idempotent` in any order, except that `live.scoped` goes outside `live.breaker`. Generated clients keep the upload handle and timeout. Wrapper keys and predicates receive `UploadContext` even if the handler takes no arguments.

- `live.rateLimits()` accepts `maxBuckets`, the number of rate-limit windows a worker keeps for guests and again for signed-in callers (default 5,000, as before), and `overflow: 'evict'`, which admits a new caller at a full table by dropping a little-used window instead of refusing the call. See [how many callers fit](docs/rate-limiting.md#how-many-callers-fit).
- Client `configure()` types include `upload.frameSize`, `upload.highWaterMark`, `upload.lowWaterMark` and the deprecated `upload.chunkSize` alias.
- `createTestContext()` provides `now`, `random`, `hlc`, `skip`, `tenant`, `publishThrottled`, `publishDebounced`, `compensate`, `setAlarm`, `getAlarm` and `deleteAlarm`, and its `TestContext` type is assignable to `LiveContext` under strict TypeScript.
- `createTestEnv()` clients have `upload(path, source, ...args)`, which streams bytes, a Blob, a ReadableStream or an async iterable to a `live.upload()` endpoint over the real upload protocol. `register()` also registers `live.smooth`, `live.doc`/`map`/`array` and `live.webhooks.outbound` exports.
- `live.idempotent` accepts `ttlSeconds`. The existing `ttl` alias still uses seconds; setting both to different values throws at registration.
- `live.webhooks.outbound` accepts `nat64Prefix`, the NAT64 prefix of your network (for example `'64:ff9b::/96'`). The URL check then reads the IPv4 address embedded in that prefix exactly. Registration always applies it; deliveries and redirect hops apply it with `svelte-adapter-uws` later than 0.6.0-next.99, which reads every prefix length and refuses an address if any reading is private. Set it only on a NAT64 network and declare the exact prefix your translator uses. With that adapter a value that cannot be read, for example one without its length, throws when the webhook is declared.
- `ctx.lockSignal` tells a `live.lock` handler while it runs that its lock is gone, for example after a lost Redis lease. It used to exist only with `maxExecutionMs`. The in-process lock has it too. A handler that ignores it runs as before. With `maxExecutionMs` the handler now gets `ctx` itself instead of a copy, so read the signal from `ctx`: a `{ ...ctx }` copy does not carry it. Read it once at the start and pass it on, because an event listener does not find it on `ctx`. On Node 22 neither does work that goes on after the handler has ended. A frozen object of your own, or one that already has a `lockSignal`, does not show the deadline. See [when the lock is lost](docs/concurrency.md#stop-when-the-lock-is-lost).
- Server declarations can opt into a shared topic with `scope: 'shared'`. Visitors and tenants then share one stream, document, world or room. Publish explicitly with `ctx.shared.publish`. `live.derived` and `live.aggregate` accept `replay`, `getIdentityKey(ctx, { scope: 'shared' })` returns the shared participant key, and erasure accepts `cascade.sharedCrdt` and a `forgetTenantId` extractor on the memory dead-letter store. With tenants, `replay` on a shared stream needs a [replay store that has this extractor too](docs/shared-surfaces.md#shared-replay-buffers). Review the [routing and identity rules](docs/shared-surfaces.md) before enabling this option. The `@s/` prefix is now reserved.

- `realtime({ topicMetadata: { families } })` gives dynamic namespaces one replay and redaction policy on every publisher, for tenant and `scope: 'shared'` topics alike. Equivalent idle exact reservations release their slots without clearing stored events. Conflicting subscriptions fail before joining.
- `live.doc`, `live.map` and `live.array` support synchronous validation of isolated edits and atomic incremental storage via `admissionStore` (`load(topic, { since, signal })` and `commit(topic, change, { signal })`), with queued per-mount batch admission so bursts commit without losing edits. `createRedisDocAdmissionStore` accepts an `ioredis` client or the extensions Redis client and exposes `key(topic)` and `seed(topic, snapshot)`. On a cluster `validate` needs the shared store; `maxDocumentBytes` with `persist` keeps working without one, and each worker counts its own replica. What the refused edits of one connection may cost the server is bounded. Past that bound its edits arrive with a later sync, and other writers go on. See [atomic document admission](docs/crdt-cluster.md#atomic-document-admission).
- The `doc.cluster.peer-refused` event and the `svelte_realtime_doc_peer_refusals_total` and `svelte_realtime_doc_refusals_total` metrics report peer size refusals and document edit refusals or resync requests by error code.
- `live.revoke()` closes tracked connections by session, user or tenant with a registered 4403 reason. Open and close hooks track live connections in one shared index used by both revocation and push routing. At `MAX_PUSH_REGISTRY` tracked connections further identified ones are closed with code 1013. Sibling workers share commands after init or open. Separate processes can use a private transport.
- Smooth interest supports explicit `perViewer` delivery with cells, `interest.hotspot` for nearest-peer cadence and `interest.sleepKey` for unchanged states. New cell subscriptions receive the sleeping states they lack in grouped frames, and a camera that swings back and forth does not repeat them. A join that waits for a subscribe hook includes what changed in the meantime, and a sleeping entity that leaves disappears for every viewer. Shared cells still ignore `lod` by default.
- Smooth can spread reduced-rate publications across ticks with `stagger: true` in broadcast and cells rooms. Cell arrivals and crossings publish immediately. Clients should set `interpolationMs` to twice the per-entity interval. The default cadence stays aligned.
- Smooth cells can assign observers with interest.observer(identity, topic). Observers follow a camera without a player entity. Resync to promote or demote a participant. A failed role lookup rejects sync with UNAVAILABLE.
- A player leaving a resting `live.smooth` room now starts a tick so `onTick` can see who remains.
- A live function or timer can [wake a resting room](docs/smoothed-entities.md#wake-a-resting-room) with `await match.wake(ctx, matchId)`. In a cluster the request goes to the room owner.
- The [clock example](docs/smoothed-entities.md#wait-for-a-moment) now stops its timer and clears the match when the last player leaves.
- A cluster owner now respects a delay returned by `onTick` in a quiet room while it keeps renewing the lease.
- `onTick` of `live.smooth` may return a number of milliseconds. The room then rests and ticks again after that time, or earlier when a command, a join, a shot or a camera starts a tick, so a turn that ends by the clock no longer needs `return true` and a tick every `tickMs`. With `platform.smooth` the room keeps ticking to hold its lease. A returned number used to count as `false`: check arrow functions that return one by accident, such as `onTick: (world) => scores.set(world.topic, 0).size`. See [wait for a moment](docs/smoothed-entities.md#wait-for-a-moment).
- Smooth views can bundle commands at `cmdRate`, confirm relative input ids per binding, and send application actions through `sendAction` and `onAction`. Remounts start a fresh command sequence.
- Smooth views support application state bytes with server `encodeBinary` and client `decodeBinary` for updates, cells and acknowledgements.
- Topic factories can return a `live.topic` tagged template. Each substitution must be a string, a finite number or a boolean. See [topic factories](docs/0.6-upgrade.md#topic-factories).

- External replay stores can use `authorizeReplay` from `svelte-realtime/server` to wait for confirmed membership and guard each send against subscription changes.
- With a tracing provider on the adapter, binary RPCs, direct server calls and alarms get their own spans (`realtime.rpc.binary`, `realtime.direct` and `realtime.alarm`). An alarm continues the trace that scheduled it, also after a restart. See [distributed tracing](docs/request-correlation.md#distributed-tracing).
- `realtime()` also returns `dispose`. An adapter or custom server can call `shutdown({ platform, deferDispose: true })` to drain first, and `dispose({ platform })` once connections are closed to release the bus and run `onShutdown` callbacks. `shutdown({ platform })` still does both. See [shutdown in two steps](docs/graceful-shutdown.md#shutdown-in-two-steps).
- Generated `$live` RPCs and room actions type `.fresh`, `.with()`, `.fireAndForget()`, `.send()` and `.createOptimistic()` with the handler's arguments and result, including each of up to twelve overloads.
- `live.effect`, `live.derived` with a fixed source list and `live.aggregate` accept `leaderOnly: true` to run only on the worker elected by `realtime({ bus, leader })`. Other workers skip the effect or the recompute, and keep counting aggregate events without publishing. See [multi-node deployments](docs/effects.md#multi-node-deployments).
- `reactive.leader.failed` reports a `leader()` that throws when a `leaderOnly` watcher or an outbound webhook needs it. `reactive.leader.no-bus` reports events that cannot reach the leader because no bus is configured. See [multi-node deployments](docs/effects.md#multi-node-deployments).
- `vite dev` says once which file of your app subscribes to a topic itself, for example with `on('lobby')`, and which switch that needs. The server refuses such a topic with `FORBIDDEN`, also when your `subscribe` hook allows it. The [upgrade guide](docs/0.6-upgrade.md#topics-that-a-page-subscribes-to-itself) shows the hook.

### Changed

- A stream waiting for a frame can track page visibility without adding its
  callback to a set on every frame. Concurrent streams still share one listener.
- Streams skip redundant cancellation when an animation frame or hidden-tab
  timer delivers a batch. Replacing the connection still discards pending updates.
- The [worker guide](docs/clustering.md#what-each-worker-keeps-for-itself) lists which features report a missing capability and how session routing, rate limits and coalesced updates behave across workers.
- A missing server capability, such as an adapter without the smooth plugin, answers `INTERNAL_ERROR`. Earlier 0.6 prereleases answered `INTERNAL`, 0.5 had neither. Change the name if your code compares `error.code` with it or groups metrics by it.
- A production build gives each page only the parts of the stream client it uses: the merge kinds and numbered events its live files declare, and the code for `mutate()`, paging, undo, `hydrate()` and `when()` where the page or a dependency names the method. A page that only calls functions of a live file loads no stream client, also when another page shows a stream of that file. Nothing has to be configured; see [what a page loads](docs/vite.md#what-a-page-loads). The sizes below are what Realtime and the adapter released with it add to a page of a SvelteKit 3 app with one kind of page, minified and compressed with Brotli:

  | Page | `0.5.12` | `0.6.0-next.93` | now |
  |---|---|---|---|
  | calls a function, the live file has no stream | 5.9 KB | 18.6 KB | 11.9 KB |
  | calls a function, the live file also has a stream | 10.3 KB | 31.7 KB | 11.9 KB, or 15.6 KB when another page shows the stream |
  | shows rows | 10.6 KB | 32.0 KB | 30.3 KB, or 32.1 KB when another page only calls functions |
  | shows rows and changes them with `mutate()` | 10.6 KB | 32.0 KB | 36.4 KB |
  | uses rows, `replay`, `mutate()`, `loadMore()`, undo and `when()` | 10.7 KB | 32.0 KB | 39.8 KB |
  | shows a `live.smooth()` view | - | 30.2 KB | 43.2 KB |

  An app with three pages, one that calls, one that shows rows and one that changes them, loads 39.7 KB for all of them. With many kinds of pages, each starts with more, because a bundler shares code by whole files. In an app with seven kinds (five for `0.5.12`, without a room and a smooth view):

  | Page, in an app with seven kinds of pages | `0.5.12` | `0.6.0-next.93` | Now, at the start |
  |---|---|---|---|
  | Calls a function | 12.5 KB | 35.4 KB | 18.3 KB |
  | Shows rows | 12.7 KB | 35.6 KB | 37.9 KB |
  | Shows rows and changes them with `mutate()` | 12.7 KB | 35.6 KB | 44.9 KB |
  | Shows a `live.smooth()` view | - | 46.6 KB | 48.8 KB |

- A page that only calls functions opens the connection without the topic code of the adapter's client, and the first page with a stream adds it to the same connection. This needs a `svelte-adapter-uws` newer than `0.6.0-next.99`.
- In a build, a method name put together at runtime (`stream['mu' + 'tate']`) throws an error that says to write the name, unless another module names the method. A page that was built without the merge kind its server uses gets no rows of that stream any more, and its `error` and the console say so. One that was built without the numbered events of its server goes on, loads everything after a reconnect, and says so once in the console.
- A page with a `live.smooth()` view takes only the network functions it uses from the adapter's client, which saves 1.4 KB. The table above has the size of such a page.
- With `svelte-adapter-uws` later than 0.6.0-next.99, `realtime({ authorizeWireSubscribe: false })` alone does not let clients subscribe on their own behind an `upgrade` hook. Without a subscribe hook of the app, set `websocket.authorizeWireSubscribe: false` on the adapter too. See [raw client subscriptions](docs/multi-tenancy.md#allow-raw-client-subscriptions).
- The [document limits](docs/shared-documents.md) no longer name a limit of 4,096 items per update, which newer `svelte-adapter-uws` versions do not have. They say what `UPDATE_TOO_COMPLEX` stands for now, and that `live.doc` cannot change it.
- The type docs of `ctx.now()` say that the value is refreshed about once a second, and what to use for exact times, durations and order. The platform of `createTestEnv()` has `now()` and `monotonic()` like the real one.
- With `svelte-adapter-uws` later than 0.6.0-next.99, events that wait for an answer of `authorizeDelivery` are dropped when the connection leaves their topic meanwhile. See [delivery authorization](docs/delivery-authorization.md).
- `createTestEnv({ hooks })` calls your `unsubscribe` hook as `svelte-adapter-uws` later than 0.6.0-next.99 does: also when a topic was unsubscribed while your `subscribe` hook was still deciding. A test that counts these calls can see [one more](docs/testing.md).
- [Manual setup](docs/manual-setup.md) says how to replace `@sveltejs/adapter-node`, and that plain WebSockets need only the adapter.
- The [upgrade guide](docs/0.6-upgrade.md#promotion-and-rollback) says that pages opened on 0.6 have to be loaded again after a rollback to an older server.
- The [upgrade guide](docs/0.6-upgrade.md#wire-and-storage-compatibility) says that a `live.idempotent` call retried across the switch between 0.5 and 0.6 runs its handler again, and what to do about it.
- Examples in the type docs work when copied: `ctx.shed`, `ctx.requestId`, `ctx.now`, `ctx.random`, `ctx.hlc`, `live.idempotent`, `live.scoped`, `live.aggregate`, `live.room`, `configureCron` and `createMessage`.
- The [idempotency guide](docs/idempotency.md) says to make a client key once per order or payment. A key made in the click handler lets a retry run the handler again.
- The [error reporting guide](docs/error-reporting.md#standalone-onerror) tags effects, derived streams and aggregates with their export path instead of their kind.
- The type docs and the [migration guide](MIGRATION.md#ctxskipkey-ms-for-per-key-handler-gating) no longer gate a drag with `ctx.skip`, which could save a note short of where it was dropped. A skipped call never runs later.
- The [optimistic update](docs/optimistic-updates.md) examples make the ID of a new row once and send it in the call. The sender saw the row twice before.
- The [shared policy example](docs/delta-sync.md#shared-policies-for-high-cardinality-topics) redacts lists too. Copied before, the first load was empty.
- [Tauri and Capacitor](docs/native-apps.md): `server.url` is for development previews only, and a hosted page in Tauri 2 needs a capability for native commands. A bundled page needs `configure({ url })` and its origin in `allowedOrigins`.
- The [binary RPC guide](docs/binary-rpc.md) says that a call above the adapter's 1 MiB frame limit closes the connection, and the [Postgres guide](docs/postgres-notify.md#large-rows) shows a trigger for rows that exceed the NOTIFY limit. `beforeReconnect`, which never existed, is gone from the connection hooks.
- The [webhook guide](docs/outbound-webhooks.md#verify-signatures) verifies deliveries with `verifyWebhookSignature`. The verifier it printed before also accepted a captured delivery at any later time once its timestamp was moved into the body. **Replace a copy of it.** The [upgrade guide](docs/0.6-upgrade.md#webhook-signatures) has a receiver for the time in which old senders still run.
- The [Redis guide](docs/redis.md#tell-clients-about-a-redis-outage) shows the server setup that the `health` and `degradation` stores need: a bus with a `breaker`, and `bus.hooks.open` in the `open` hook.
- The [push guide](docs/push.md) says to register `onPush` in the root layout. A push goes to the newest tab only, and `live.push` rejects with `TIMEOUT` if that tab has no handler.
- The `createMessage({ onJsonMessage })` examples hand every frame to the cursor and presence plugins. Copied before, no cursor moved with the adapter's plugin, and presence fields never arrived.
- The docs of `onDerived` say that it receives only topics the server has already subscribed the connection to. The example uses a dynamic stream.
- The [connection hooks](docs/connection-hooks.md) and `quiescent` examples act only after a dropped connection. They ran on every page load before, because `onConnect` also runs for the first connection. Editors show the docs of `configure` again.
- **`pipe.filter()` is no access control.** The type docs of `filter`, `access` and `live.access` recommended it for events, but it filters the first load only, and later rows go to every subscriber of the topic. If you followed that advice, give each user or group a topic or use `authorizeDelivery`. See [access control](docs/access-control.md).
- The [revocation guide](docs/revoke.md#several-servers) shows `createRevocation` of the Redis extensions for apps on several servers. With `CLUSTER_WORKERS` each worker needs an ID of its own, and the [clustering guide](docs/clustering.md#a-number-for-each-worker) shows how to get one.
- The [delivery authorization guide](docs/delivery-authorization.md) starts with a policy that answers from memory. A policy that queries a database does so for each message and recipient.
- A [dynamic import of a live file](docs/redaction.md#when-modules-with-a-policy-load) such as `await import('$live/members')` inside a page's `load` waits for `init` in `src/hooks.ws`. An early request could run the module before its database client existed and stop the server. An import made by `init` itself still runs immediately.
- Windows builds no longer warn twice when Vite resolves one `$live` import between live files with two spellings of the same path.
- The [undo guide](docs/undo-redo.md) says that undo changes only this tab and can hide the change of another user, and shows an undo that everyone sees.
- Cancelling input method composition in the shared text example keeps the caret in place when another writer edits the note.
- The [shared document guide](docs/shared-documents.md#text-fields) has a complete text field that keeps the caret when others type, and says that offsets count UTF-16 units: one inside an emoji destroys it for everybody.
- The example of a list of present people in the [merge guide](docs/merge-strategies.md#presence) shows a visitor those who came before and keeps somebody who closes one of two tabs. The [lifecycle guide](docs/stream-lifecycle.md) no longer publishes a `leave` per tab.
- The [channels guide](docs/channels.md) and the type docs no longer show a typing indicator on a channel, where it stays on when the tab closes. They point to the typing field of a room.
- A member of a room who opens it once more, by a reload or in a second tab, is shown with what the `presence` function returns for that newest connection. Before, the data of the first one stayed until all of them were gone. See [presence entries](docs/rooms.md).
- With `platform.redis`, every server runs the `meta(args)` of a room once for its first subscriber. The result of the server that opened the room is shown, as before. A Redis client without `eval` or `pipeline` no longer shares rooms between servers, and says so once.
- Durable browser queues now use `q:<persistKey>:<12 digits>:t<12 hex>` keys and coordinate replay across tabs. A peer can return the real result or refusal. Missing rows with no reply reject with `OFFLINE_OUTCOME_UNKNOWN`. After a failed restore the browser retries on `pageshow` or a later write. **Before downgrading**, [drain or clear the queue](docs/offline-queue.md#sharing-a-queue-across-tabs). Version 0.6.0-next.93 and earlier cannot replay or clear suffixed rows.
- The feature guides now group defaults in tables and explain room reconnects, document refusals and spatial interest limits in shorter sections.
- `live.idempotent` uses NUL-free `rpc2:` keys so signed-in and tenant-scoped calls work with PostgreSQL. All durable stores see a one-time cold miss per key. A retry reaching a different version during a rolling deploy can run again. See [idempotency](docs/idempotency.md).
- `live.volatile(live.upload(fn))` now fails at declaration and in Vite. Its old client generated a regular RPC that could never start an upload. The reverse order still works as a reliable upload. For key functions shared with RPCs, type only the fields they use because `ctx.signal` is an abort signal on uploads. `live.binary`, `live.gate` and `pipe` around an upload are refused as well.
- Room and multiplayer `init` callbacks accept synchronous results. Dynamic `live.derived` declarations infer the compute and `scopeKey` arguments from the sources function. Supply its type first when passing explicit type arguments. Generated Smooth and collaborative document declarations list their supported members.

- Presence and cursor streams can update other members without rebuilding the roster while a [manual optimistic edit](docs/optimistic-rollback.md#presence-and-cursors) is pending.
- The client reuses the active connection's serialized RPC sender and builds each binary request in its own exact-sized frame. A presence update to one field can now copy the member directly.

- Publish helpers (`ctx.publish`, `ctx.batch`, `ctx.publishBatched`, `ctx.publishThrottled`, `ctx.publishDebounced`, `ctx.signal` and `publish`) validate topic and event names at call time (`INVALID_TOPIC` and `INVALID_EVENT`) and contain post-call delivery failures without interrupting sibling events. Names they have already checked no longer keep a large request text in memory.
- The WebSocket client benchmark now checks single updates and bursts of ten against a 1,000-row list.
- Production builds can drop the [DevTools](docs/devtools.md) recording hooks for streams, RPCs and smoothed entities. Unbatched RPCs skip two extra callbacks per pending call when recording is unavailable.
- `live.metrics` accepts the `createMetrics()` registry from `svelte-adapter-uws-extensions/prometheus` directly, including with `{ lifeline: true }`.
- `TestEnv.cleanup()` also releases the server state of its connections: topic counts, stale-stream timers, room presence, upload slots and push entries. Uploads in flight end with `DISCONNECTED`; calls in flight and the client handles stay usable.
- `runLiveSim()` and `runSmoothSim()` throw when a second run starts before the first has finished. `runCrdtConvergence()` loads the test server of the configured adapter and accepts a `createTestServer` override.
- Merging a lock or selection into a presence row drops fields named `__proto__`, `constructor` or `prototype`, the names the roster already leaves out while a lock or selection is held.
- `svelte_realtime_assertion_violations_total` carries a `severity` label (`soft` or `fatal`), matching the adapter and extensions counters. Queries on the exact label set need the new `severity` label, while sums such as `sum by (category)` keep working.

- The README opens with the quick start and a working counter. Each feature has its own guide under `docs/`, which ships in the npm package.
- [Production limits](docs/production-limits.md#maxbackpressure-default-1mb) explains how to size `websocket.maxBackpressure` for sustained Smooth updates and when to [terminate TLS at a reverse proxy](docs/production-limits.md#tls-termination-for-heavy-websocket-traffic).
- The [security policy](https://github.com/lanteanio/svelte-realtime/blob/dev/SECURITY.md) explains which npm releases receive fixes and how to request a private reporting channel.

- The smooth socket tests exercise both delivery paths on the installed adapter without a separate historical download.

- The scaffolder no longer checks the native addon in a separate step. The production build reports one that does not load.

- Use `svelte-adapter-uws` 0.6.0-next.99 or later for source-gap notices, caller-numbered replay, smooth drain failures and shared state during development reloads.

- Release workflow validation checks the operations in order and allows display labels to change.

- Short link checks can read the docs site redirect map directly. Package tests exercise hook examples, alarm handling, metrics and upload frames independently of Markdown layout.

- With a tenant resolver, Realtime's init hook installs and verifies the native adapter subscription gate when available. Direct adapter hooks receive ordinary tenant names without the tenant prefix. Keep exporting the Realtime wrappers for policies configured on `realtime()` and for older adapters. [Tenant setup](docs/multi-tenancy.md) covers mixed scopes.

- `live.gate()` must lead a stream, derived or room loader. A gate below `live.validated`, `live.rateLimit`, `live.idempotent`, `live.lock` or another non-gate wrapper, a non-function predicate or a gated room action now throws `VALIDATION` at declaration.
- Exported `live.breaker()` functions register as endpoints. Keep internal helpers private. The Vite plugin identifies the file and export for misplaced RPC wrappers, follows module-local aliases and excludes `svelte-realtime` subpaths from dev SSR dependency optimization.
- List-form `ctx.batch` and `ctx.publishBatched` accept iterables and reject malformed input with `VALIDATION` instead of a `TypeError` before delivering entries. A later transform can still fail after earlier entries flush. Concurrent callback collectors commit or roll back independently. `createTestContext` also requires a list or callback.
- Clustered reset aggregates require `aggregateGenerationStore` at startup for eager declarations and on first drain for lazy declarations. Configuration reports distinguish the cluster signals and count affected aggregates. Application errors identify affected topics locally.
- Smooth cell declarations with more than 4,096 cells in the hysteresis block throw at declaration. Reduce the radius or enlarge the cells. Coordinator acquisition, snapshot reads and releases each have a 30 second deadline. Failed development reloads can reset owned worlds. A joining socket is excluded from its own remote sync delivery.
- Existing durable idempotency results for anonymous envelope keys, unstamped wrappers, cron `keyFrom`, alarms and room `init` can miss once after upgrading because the key format changed. Socketless anonymous callers share `anon`. The `@t/` prefix is reserved for tenant routing.
- Smooth catch-up callbacks combine regular acknowledgements per player and schedule one timer per callback. Deferred acknowledgements reuse the packed update until the next state change, even when a later broadcast first packs it. Set `ackHz` to reduce the rate for continuous inputs. Corrections and discrete events still flush immediately.
- Smooth groups ordered changes per cell and shares compact room entity keys with compatible adapters. Deploy matching versions on clients and servers.
- Joined local Smooth commands can run synchronously. Guarded, queued and delegated commands continue through normal RPC handling.
- Generated document clients send binary updates when the adapter supports them. RPC middleware and `beforeExecute` receive a `Uint8Array` for binary document updates and a number array for JSON updates. Sync vectors and cluster relay keep their array format.
- Degradation and recovery notices use `messageKey` and `messageParams`. Replace `bannerCopy` with a code and render the message and fallback in your application. Clients discard legacy display text while preserving the outage and recovery signals.
- When upgrading from `0.6.0-next.93`, handle `refreshed` for full lists from CRUD derived streams, including empty lists. Set `timeoutMs` for recomputations that need longer than 30 seconds. A stream that exhausts three subscription recovery attempts after queue overflow reports `OVERLOADED` and schedules a retry. See [the upgrade guide](docs/0.6-upgrade.md#upgrading-from-060-next93).
- Smooth clients can opt into `mode: 'pull'` and call `sample()` from their own render loop. Reactive push views remain the default.
- Smooth indexes world changes, cell rosters and hit-test candidates. Joins preserve entity order and use current positions between broadcasts. Ticks without a world hook can borrow the adapter drain view for one tick.
- Upgrading from `0.6.0-next.93` makes `svelte-adapter-uws`, `svelte` and `@sveltejs/kit` optional peers. npm no longer installs them automatically for Realtime. List Svelte, SvelteKit and your chosen adapter in the app's dependencies. A pure JavaScript ws install can run without the native adapter. See [adapter startup checks](docs/compatibility.md#adapter-startup-checks).
- Fire-and-forget calls such as game input cost less CPU and garbage on the server. Their `ctx.requestId` is now a UUID of the server process or worker thread plus a counter, no longer a plain UUID.
- `live.smooth()` no longer keeps the states of past ticks in memory until a major garbage collection when it packs them (`wire.state`), paces acknowledgements or receives them from another server. A busy room spends less time collecting garbage.
- Smooth cells reuse placement and subscription bounds while a participant remains in the same cell. A replacement socket receives its full view. Closing a spectator or forgetting a user clears the corresponding placement records.
- Streams with `replay` and `delta.fromSeq` recover from a contiguous buffer run, then their durable log, then the loader. Supply the same positive safe integer application sequence on every publish. Concurrent writers are supported: if the replay buffer refuses an out-of-order number or still holds counter-numbered events from an earlier version, Realtime delivers the event live with its assigned number, reports the refusal once per streak, and routes sparse or incomplete resumes to `delta.fromSeq`. A full snapshot clears an unverified cursor. Empty log answers preserve it. See [sequence-based reconnect](docs/delta-sync.md#sequence-based-reconnect-with-deltafromseq).
- Realtime checks the worker platform at startup and reports missing capabilities together. Custom adapters must declare their worker surface with `platformContract`. Setting `authorizeWireSubscribe: false` alone still requires the standard platform. See [custom adapter migration](./MIGRATION.md#custom-adapters-in-06) for the new startup requirements.
- The package declares `sideEffects` (the CLI, devtools, server modules, the shared runtime clock and the client configure module), so bundlers drop unused client modules.
- `svelte-realtime/package.json` is exported, so `require.resolve('svelte-realtime/package.json')` and JSON imports of the manifest resolve.
- Smooth view options are declared one by one, so a misspelled option is a type error. The validator of `live.validated()` and of the `args` option of `live.stream()` must be a Standard Schema, a Zod `safeParse()` or a Valibot `_run()` validator at the type level too, the shapes accepted at runtime.
- A default gives a parameter of an inline `live()` handler its type, so some parameters without a type no longer pass the type check: with every setting and also in JavaScript with `checkJs`, `...ids` after `ctx` once an entry is read, `{ page } = {}` and, in TypeScript, `opts = {}` once a field is read. With `strict` also `...args` in first place, `ids = []`, `filter = null` and, in JavaScript, `opts = {}`. Give them a type, for example `...ids: any[]` or `{ page }: { page?: number } = {}`. The app runs as before. See [inline RPC parameters without a type](docs/0.6-upgrade.md#inline-rpc-parameters-without-a-type).
- `loadMore()` on `crud` streams with `prepend: true` appends older pages at the tail (on `latest` with `prepend: true`, at the front) and grows the active `max` window to retain fetched pages until the next full snapshot, `refreshed` event or session reset.
- `undo()` and `redo()` do nothing while a `mutate()` is pending, and `canUndo` and `canRedo` read `false` until pending mutations settle.
- Keyed snapshots with repeated keys collapse to one row at the first position with the last value, respecting `rowVersion` on `crud` streams.
- A `live.effect` call takes about 60 ns longer than in 0.6.0-next.93, and about 230 ns longer when it returns a promise. A recomputation of a `live.derived` with fixed sources takes 200 to 400 ns longer, or about 550 ns with a promise, and one with dynamic sources about 640 ns (one watcher, Node 24). The time goes into the limit on [chained publishes](docs/effects.md#chained-publishes), deadlines and a stop that waits for this work.

### Security

- The Vite 5 compatibility tests use tinypool 2.1.2 with Vitest 2. The [compatibility guide](docs/ci-support.md#legacy-fixture-advisories) lists the remaining advisories in older test apps.
- **Dynamic derived source factories must answer synchronously.** An async factory now throws when declared. If a plain factory returns a promise, that subscription fails and the server reports the error, while other subscribers continue. Return source topics directly and put asynchronous work in the derived compute function. See [dynamic derived streams](docs/derived-streams.md#dynamic-derived-streams).
- **BREAKING: `guard()` refuses unknown options.** A condition such as `role` in `guard({ authenticated: true, role: 'admin' })` was ignored, leaving every signed-in caller admitted. Put custom conditions in a function, for example `guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin')`. Unknown options now stop the build when written directly and throw when `guard()` is called otherwise. See [module access control](docs/access-control.md#a-protective-option-under-the-wrong-name).
- **BREAKING: with several worker threads (`CLUSTER_WORKERS`), a room with `owner: true` needs `platform.redis`.** Each worker named a host of its own, so a member who was not the host could run `ownerOnly` actions such as `kick`. Without `platform.redis` such a server now names no host: `ownerOnly` actions answer `FORBIDDEN`, `ctx.owner()` is `null`, and each worker reports `REALTIME-ERR-DEPLOYMENT-CAPABILITY` once with the reason `room-owner-workers`. Set `platform.redis` to get hosts back, or run one I/O worker. Nothing changes with one worker or with `platform.redis`. Several servers without `platform.redis` still have a host each. See [room ownership](docs/rooms.md#room-ownership-owner-true).
- **BREAKING: with several worker threads (`CLUSTER_WORKERS`), `live.lock` needs its `lock` option.** The default lock held a key inside one worker only, so one caller in each worker ran the handler at the same time and a one-time code could be used once per worker. Such calls, also of cron jobs and effects, are now refused with `UNAVAILABLE`, and each worker reports `REALTIME-ERR-DEPLOYMENT-CAPABILITY` with the reason `lock-workers` when it loads the file. Pass `lock: createDistributedLock(redis)` from the extensions to hold a key for all workers and servers, or `lock: createLock()` from `svelte-adapter-uws/plugins/lock` to keep one lock in each worker on purpose. Nothing changes with one worker or with a `lock`. See [several workers](docs/concurrency.md#several-workers-or-servers).
- **BREAKING: with several worker threads (`CLUSTER_WORKERS`), `live.idempotent` needs its `store` option.** The default store knew the calls of one worker only, so a repeated order or payment that reached another worker ran the handler again. Without the option, calls with a key now answer `UNAVAILABLE` and the server log names the ways out: `createIdempotencyStore(redis)`, or the new export `workerIdempotencyStore` to keep one store in each worker. See [several workers](docs/idempotency.md#several-workers-or-servers).
- **An opaque live export now stops the server build.** A factory result, a live function hidden in an object or destructuring, or a named or star re-export could reach server code through `$live/...` without the refusal that protects a direct declaration. The build now names the file and export it cannot protect; declare the live call in a named `const` in that live file. Only a value made with `live` is refused, also through local helpers and files. Schemas, database clients, loggers and other values from packages stay available. See [calling live functions on the server](docs/ssr-hydration.md#calling-live-functions-on-the-server).
- **Server code can no longer call a live function through `$live/...`.** In a `load`, a form action, a `+server.js` or a component during the server render, the function ran without `upgrade()`, middleware and `_guard`, so any visitor of the page got its answer, and the first argument of the call took the place of `ctx`. Every version is affected. In `load`, actions, endpoints and hooks such a call now rejects with an error that names the function: a page whose `load` awaits one answers with status 500 until the call moves. `.send()` and `.fireAndForget()` do nothing there and name the function in the log. A rejection that nobody handles there ends the server process, as in `list().then(show)` or in an async function called without `await`: await the call or add `.catch()`. While a component renders, the call gets no answer: the page is sent in its waiting state, the browser makes the call, and the log names the page and the function once. With `experimental.async`, a top-level await outside a boundary leaves the page unsent and keeps the request in memory until restart. Put the call in a `<svelte:boundary>` with a `pending` snippet, or in `onMount`. `.load()` of streams, constants, helpers, webhooks and all calls from the browser work as before. See [calling live functions on the server](docs/ssr-hydration.md#calling-live-functions-on-the-server).
- **A check that `live.middleware()` registers in a file under `src/live` now applies from the first call.** Before, it was missing after every start of a server or worker until somebody called a function of that file, so visitors without a session got the data of other live files. A file without exports was never loaded at all. Every version since 0.1.3 is affected, unless the call is in `src/hooks.ws.js` or `upgrade()` already refuses these visitors. Such a file now loads before the first call, also when it calls `live.rateLimits()` or `live.admission()`. When a file with middleware fails to load, every call is refused with `UNAVAILABLE`, and the log names the file and the reason. The same early load holds for a file with `piiRedact`. Calls that arrive while your `init` hook runs wait for its end, so that these files can use what it prepares. After 30 seconds they are refused with `OVERLOADED` until it has ended, for 5 minutes at most. That needs an `init` that `src/hooks.ws.js` exports by name, not one that arrives through `export * from`. An `init` that awaits a page of its own server waits for itself: do not await it there. Functions marked `live.public()` run behind the middleware like all others. Move the call to `src/hooks.ws.js`, where a failure stops the start. See [global middleware](docs/middleware.md).
- **An aliased `live.middleware()` in a live file protects the first call.** The build missed a renamed import, a `const` alias, bracket access, a TypeScript cast, or a comment between `live` and the dot. Other live files could answer a visitor before the login check loaded. These forms now load early, and a file that cannot be inspected stops the build with its name. See [global middleware](docs/middleware.md).
- **An indirectly exported `piiRedact` stream protects the first publish.** The build did not load a stream policy reached through a factory, destructuring, an object member or a re-export before another file published its topic. These files now load before publishing. A bare unexported policy declaration now stops the build with its file named, because the server bundler can discard the call. Export the stream by name. See [when modules with a policy load](docs/redaction.md#when-modules-with-a-policy-load).
- An async `onJsonMessage` or `onUnhandled` callback of `createMessage()` that fails no longer ends the server process. The adapter reports the failure and closes that one connection with code 1011, as it does for a callback that throws. This affects `0.6.0-next.93` and earlier, 0.5 included. Until you upgrade, catch errors inside the callback. If your own `message` export calls the hook, return its result. See [custom message handling](docs/custom-messages.md).
- A JSON call can no longer run a `live.binary` or `live.upload` handler. In `0.6.0-next.93` and earlier, 0.5 included, such a call skipped `maxSize` and the upload limits, and the handler received whatever JSON values the caller sent in place of the payload. It is now refused like an unknown path, and development logs the reason. With `maskNotFound: false` the caller gets `INVALID_REQUEST` and a message that says what the endpoint needs. Refused calls count against [`live.rateLimits`](docs/rate-limiting.md), but not against a `live.rateLimit` around the endpoint, which they never reach. A binary function inside `live.rateLimit`, `live.validated`, `live.idempotent`, `live.lock`, `live.scoped` or `live.breaker` now refuses every call. Move `live.binary(...)` outside those wrappers. See [binary RPC](docs/binary-rpc.md).
- Calls that wait for the import of a live file are limited by the data they hold: 4 MiB for one connection and 64 MiB for a worker. Further calls get `OVERLOADED`, and a connection that closes frees what its waiting calls held. Before, when the top level of a file never finished, for example an `await` on a database that does not answer, the calls to it were kept without a limit and never freed. For a file with a cron job, a room or another declaration that loads before the first call, these were all calls. The log now names such a file after a minute. Files that load in time are not affected, unless one connection sends more than 4 MiB of calls before. See [RPC admission](docs/rpc-admission.md#calls-to-a-module-that-is-still-loading).
- Options whose function has to answer at once refuse an async function where they are declared. Its promise used to take the place of the value: all callers shared one `live.rateLimit()` limit, every worker was the `leader`, one person could open the `k` threshold of `live.aggregate()`, and rows and presence entries arrived empty. A lookup that failed could end the server. A plain function that returns a promise now counts as one that threw. **Action required** if you use one: see [the options](docs/0.6-upgrade.md#default-changes).
- `privacy.contributor` counts an id object by its text or bytes, so one person counts once, and does not count an object without a text of its own. The `key` of `live.rateLimit()` refuses such an object, which gave all callers the same limit, and development warns once about `undefined` or `null`.
- An async `onForget` of `live.forget`, `success()` or `failure()` of a custom breaker, or `detectionHook` of a Smooth hit test no longer ends the server when it rejects, for example when the audit store of the [erasure example](docs/right-to-erasure.md) is down. Realtime does not wait for them and ignores the failure, as it does for a throw. `guard()` and `isOpen()` of a custom breaker have to answer at once: `live.breaker` refuses an async one.
- **A protective option under the wrong name stops the declaration.** `guard` on a stream, `access` on a room, any of them on `live()`, `live.binary`, `live.upload`, `live.channel` or `live.derived`, and misspellings such as `acces` or `maxsize` were dropped without a word, 0.5 included, and left the data open. They now throw, and `vite build` stops, with a message that names the right form. Other unknown options are named once in the development log. See [the list](docs/access-control.md#a-protective-option-under-the-wrong-name).
- **A module `_guard` protects the production build however it is exported.** It used to count only when the file had the literal text `export const _guard = guard(`. A guard that was imported, re-exported, type-annotated, listed in `export { _guard }`, returned by a helper or written as a plain function ran under `vite dev` and was left out of the build, 0.5 included, so every visitor could call the module. Such guards now run: callers they refuse get `UNAUTHENTICATED` or `FORBIDDEN`. A `_guard` that is not a function refuses every call. See [one guard for several modules](docs/module-auth.md#one-guard-for-several-modules).
- **A function exported from two live files uses each file's own `_guard`.** Reusing one function in a public and a guarded file let the last loaded file's guard apply to both paths, so a guarded path could admit a visitor or a public path could refuse one. Each path now keeps its own guard, including when the function is marked with `live.public()` or `live.deprecate()`. See [per-module auth](docs/module-auth.md).
- **BREAKING: two live files with one name stop the build and `vite dev`.** `src/live/admin.js` and `src/live/admin.ts` are both the module `admin`. A page got the functions of the `.js` file, the server ran the `.ts` file for a function that both export, and one `_guard` counted for both, whichever file it was in. The error names both files: merge them, rename one, or delete compiled output next to its source. `createTestEnv` refuses a second module of one name that brings another guard. See [one file for each name](docs/module-auth.md#one-file-for-each-name).
- **A guard that returns `false` refuses.** The guard of a module, room, multiplayer or smooth room could refuse only by throwing, so `guard((ctx) => ctx.user.role === 'admin')`, which the docs recommended, admitted everybody. `false`, `null`, `0`, `''`, `NaN` and a returned `Error` now refuse; `undefined` and everything else still admit. A guard whose last expression happens to be falsy needs braces around its body. TypeScript accepts a boolean from these guards, and nothing else from the guard of `live.smooth`, which was untyped. See [what refuses](docs/access-control.md#what-refuses).
- **BREAKING** `live.webhook` answers 400 when `verify` returns a falsy value: `false`, `null`, `undefined`, `0`, `NaN` or an empty string. It counted only a throw as a failed check, so a forged request to `verifyWebhookSignature(...) && JSON.parse(body)` got 200 and published what `transform` built from `false`. A `verify` that only checks has to return the event or `true`, also for a request without a body and after `svix` 2.2.0 and later, whose own `verify()` returns nothing. See [what `verify` returns](docs/webhooks.md#what-verify-returns).
- `live.webhook` also answers 400 when `verify` returns an `Error`. The error no longer reaches `transform` or publishes an event. See [what `verify` returns](docs/webhooks.md#what-verify-returns).
- `pipe.filter()` waits for an async predicate. It used to keep every row, also with `live.access.any()` and `live.access.all()`, and a predicate that rejected ended the server process. A rejection now fails that one load. See [pipes](docs/pipes.md).
- The subscribe gate in the [tenant guide](docs/multi-tenancy.md) let in everybody whose user data has no `isAuditor` field, because `undefined` allows. If you copied it, compare with `=== true`.
- **BREAKING** A `subscribe` gate passed to `realtime()` that answers with anything but `true`, `null`, `undefined`, `false` or a string, such as `403` or `{ allowed: false }`, now refuses the topic with `INTERNAL_ERROR`, which a stream, document or Smooth view gets as `UNAVAILABLE`. So does a `subscribeBatch` answer that is not a plain object, for the whole call. Both used to let the client in. `createTestEnv({ hooks })` reads answers the same way. See [what to return](docs/0.6-upgrade.md#authorization).
- **Pages no longer bring back a document that `live.forget` erased with `cascade.crdt` or `cascade.sharedCrdt`.** Each open page kept its copy and uploaded it at its next reconnect, so the erased content was stored again. Now connected pages clear their view when the document is dropped, and pages that were offline are refused and start over. Reload pages built with an earlier version: once a document was erased, their copy of it is refused at every reconnect.
  - While the erasure runs on a worker, the document opens there only after it has ended. If `purgeUser` fails, it stays closed there until the cluster erasure or the job is completed, the job is abandoned or another `live.forget` has deleted the copy.
  - Erase documents only when all servers of a cluster run the new version. During a rolling update old and new servers do not exchange edits of a document that was erased.
  - With `createRedisForgetClusterStore` all workers know the erased documents, also those that start later. The store has two new optional methods for it, `markErased` and `erasure`. Without it a process forgets them at a restart. See [what open pages see](docs/right-to-erasure.md#what-open-pages-see).
- `live.idempotent()` and `live.rateLimit()` keep each route apart when an application function sits between them and the declaration, for example `live(audited(live.idempotent(...)))`. In `0.6.0-next.93` and earlier, 0.5 included, all such routes shared their stored results and one rate budget: a retry key could return the result of another route, also of a guarded one, and a limit could be passed. Durable keys of these routes, of cron jobs and of alarms miss once after the upgrade.
- **An idempotent wrapper that runs behind functions of your own now belongs to one route.** When a second route runs it, for example a payment helper that two handlers call, Realtime refuses that call before the handler runs, names both routes and reports `idempotency.name.missing`. Set the new `name` option to share one set of results, or give each route a wrapper of its own. A wrapper that is created anew for each call keeps separate results for each route and is not refused, so it needs a `name` to share them. See [idempotency](docs/idempotency.md#concurrent-requests-and-isolation). A `live.rateLimit()` that a guard or several handlers share keeps one budget, also when it is created anew for each call. One that is created earlier and kept for each connection now needs the new `name` option for that.
- `live.breaker()` calls a proxy or copy that an application put around `live.validated()`. Before, it called the validated handler directly, so an access check in that function never ran.
- A derived stream with fixed sources computes again through a proxy or copy that an application put around its compute function or its declaration. Before, only the first load ran that function, so later values could contain what it removes. Such a function, and a `live.scoped()` inside it, runs without a `ctx` on every recomputation. If it checks the user, the value stops updating: put `live.scoped()` around it instead. See [derived streams](docs/derived-streams.md#a-function-of-your-own-around-the-computation).
- `piiRedact` accepted `['email']`, `{ email: 'mask' }` or a rule beside `fields` and sent those fields unchanged. It now throws at declaration and shows [the right form](docs/redaction.md). Affects 0.6.0-next.48 to 0.6.0-next.93.
- A server process that had not loaded a stream's module, or never had a subscriber of the topic, could publish to a `piiRedact` topic without redaction. Its rows reached clients on other workers, the relay and the replay buffer. It also skipped the replay buffer of a `replay` stream. The server now loads these modules when it starts, [once your `init` hook has ended](docs/redaction.md#when-modules-with-a-policy-load). What is published meanwhile waits for them, and a module that cannot load fails the start. A request for a page that imports the stream runs the module at once, also while `init` in `src/hooks.ws` still runs. If the module needs what that `init` prepares, the page answers with status 500 as before, and the server now ends with an error once `init` has ended. Prepare it in `init` of `src/hooks.server`, which ends before a built server listens. If `init` takes longer than 30 seconds, calls are refused with `OVERLOADED` until it has ended, for 5 minutes at most. Streams and the offline queue ask again by themselves. A `piiRedact` stream covers [every name with the texts of its topic function](docs/redaction.md#protect-dynamic-topics-across-workers) unless it [belongs to another stream](docs/redaction.md#avoid-overlapping-names). If `src/hooks.ws` gets its `init` through `export * from`, write `export { init } from`, or prepare what such a module uses before `hooks.init(ctx)`. Redaction and replay are affected in 0.6.0-next.48 through 0.6.0-next.93, replay alone in 0.5.0-next.21 through 0.5.16. Check replay buffers and logs written by these versions for raw data.
- `platform.publish`, `platform.batch`, `platform.publishBatched` and `platform.topic(name)` sent rows without the stream's `transform` and `piiRedact`, for example from a form action, an endpoint or `ctx.platform`. They now apply both once, before the relay, for viewers, effects and derived streams alike. Pass original rows and remove a projection you did by hand. A bus of your own must hand over received events with `platform.deliverReceived`. Affects 0.6.0-next.93 and earlier, and 0.5.16 and earlier. See [what is not covered](docs/redaction.md) and [platform wrappers](docs/custom-messages.md#wrap-the-platform).
- `ctx.publish(topic, 'refreshed', { data, hasMore, cursor })`, the same event on every other publish path, and a page returned by a cron job handed the page object to `transform` and `piiRedact` in place of its rows. Fields the first load hides could reach every subscriber. The rows are now projected one by one, and other members of the object are not sent on a stream with a policy. A page of a cron job now goes out as `refreshed` in place of `set`, with only `data`, `hasMore` and `cursor` on every stream, so clients keep the rows. A PostgreSQL notification with a page must [have no other member](docs/postgres-notify.md#protect-the-row-and-its-audience). See [pagination](docs/pagination.md). `transform` is affected in all published versions, `piiRedact` from 0.6.0-next.48.
- Live publish paths (`ctx.publish`, `publish()`, `ctx.batch`, `ctx.publishBatched`, `ctx.publishThrottled`, `ctx.publishDebounced`, `live.cron` and inbound `live.webhook`) now apply stream `transform` item by item to array payloads instead of passing the whole array as a single value, preventing stripped fields from leaking in object-rest transforms or collapsing projected arrays to `{}`. `null` and `undefined` payloads now pass through `transform` and `piiRedact` unchanged on live publishes, matching initial loads, while `piiRedact` continues to run after `transform` on the projected list.
- `live.forget` left the dead letters of a user in the built-in store when `forgetUserId` returned the id as a number, for example from a serial column, and still answered `ok`. A finite number or bigint now counts as its text. A value that names nobody, such as an object, is reported once per store as `erasure.forget-user-id.invalid`. Records captured before the update stay without a user. Affects 0.6.0-next.93 and earlier. See [right to erasure](docs/right-to-erasure.md).
- Multiplayer cursor and viewport reports now accept at most 2,048 serialized UTF-8 bytes per sample. Both the client and server drop oversized samples, coordinates that are not numbers, other numbers that are not finite, arrays with gaps and objects without fields, such as a `Map`. Everything else is sent as `JSON.stringify` writes it. Keep larger data in a separate stream. See [cursor sample limits](docs/multiplayer.md#cursor-sample-limits).
- Multiplayer presence updates carry only enabled fields. Lock names cannot shadow object methods, and selections and locks use dictionaries without inherited keys. Cursor methods on rooms without cursors send nothing.
- Reactions preserve the sender and token. Both ends enforce the same 2,048-byte limit on the serialized token and metadata before adding the sender key. The client accepts interface-typed metadata again. See [multiplayer limits](docs/multiplayer.md#which-fields-persist).
- Tenant connections receive `FORBIDDEN` for bare wire subscriptions. Move shared data to `scope: 'shared'` (`@s/`) or set `realtime({ allowUnscopedTopics: true })` and [authorize legacy names](docs/multi-tenancy.md#bare-topic-names).
- Idle uploads now abort with `TIMEOUT` after two minutes while the sender has credit. Raise `chunkTimeoutMs` on `live.upload` for longer pauses, or set it to `Infinity` to restore [unlimited waiting](docs/uploads.md#upload-deadlines).
- Reconnecting clients could receive fields omitted by a stream's `transform` or custom `piiRedact`. Return original rows from `delta.diff` and original event payloads from `delta.fromSeq`. Realtime now projects them before redaction. See [stream projections](docs/0.6-upgrade.md#stream-projections).
- `live.upload({ reauthEvery })` holds chunks crossing the re-authorization threshold (and any following chunks) before delivering them to `ctx.stream` and withholds flow-control credits while async re-authorization is in flight. `live.upload({ timeout })` is enforced on the server as a total upload deadline, and `maxBufferedChunks` is enforced when draining chunks queued during upload authorization.

- [Paginated streams](docs/pagination.md) could expose private fields when `invalidateOn` or `staleAfterMs` triggered a reload. Reloads now transform and redact the rows just as the first load does. The client returns to page 1 and retries an outstanding `loadMore()` with the new cursor. A `refreshed` event that your app publishes with plain rows ends paging, because it carries no cursor.

- Postgres notifications now apply the stream's transform and redaction before delivery or Redis relay. Effects and aggregates see the projected row, and derived streams recompute. Upgrade [both packages](docs/postgres-notify.md#protect-the-row-and-its-audience) on every listener. With Realtime through `0.6.0-next.93` or extensions through `0.6.0-next.66`, subscribers could receive raw columns even on a redacted stream.

- [Signals](docs/signals.md#across-redis-instances) now cross instances by default with the updated Redis buses. Upgrade Realtime and the Redis extensions together on every worker. Any publisher on the Redis channel can send a signal. Keep `allowSystemTopics: false` to block signals from Redis or remove that option to accept signals without opening other reserved topics.
- Lobby updates received together from another instance now respect each viewer's `enumerable` predicate. Effects, derived streams and aggregates on the receiving instance also observe these updates.

- The documented login check `if (!ctx.user)` never refused anyone, because the adapter supplies a user object for every visitor. If you copied it and also serve anonymous visitors, use `guard({ authenticated: true })`. The same goes for a stream whose topic contains `ctx.user.id`: without a check, anonymous visitors got `INTERNAL_ERROR`. Add `access: live.access.owner()` to it. See [requiring a signed-in user](docs/access-control.md#require-a-signed-in-user).
- **A room whose topic ends in `:presence`, `:owner`, `:cursors` or `:reactions` is now refused** with `INVALID_TOPIC`, in `live.room` and `live.multiplayer`, on its streams and actions. Such a topic is a stream of another room, and that room's guard was never asked. With the topic `'board:' + id` this affects ids such as `sales:owner`, and the id `owner` itself. To keep such ids, put the id elsewhere in the topic, for example `'board:' + id + ':room'`, and change the topic wherever you publish to it by hand. Your own streams and channels may still use these names. See [rooms](docs/rooms.md).
- **Check what your `upgrade` hook returns.** Only an object accepts a visitor: `svelte-adapter-uws` newer than `0.6.0-next.99` refuses `null`, `undefined`, `0` and `''` with `401`, where older versions let the visitor in without a user. If your app has guests, return `{}` for them, for example `return session ?? {}`. Several examples in the docs returned the answer of a session lookup untested. Others tested an async lookup without `await`, which still accepts everybody. `await` the lookup, return `false` when it finds nobody, and return the fields you need. See [what `upgrade()` returns](docs/access-control.md#require-a-signed-in-user).
- A cron job or an effect that a live module exports a second time through `live.deprecate()` or `live.public()` can no longer be called from a page. When the build could not see that the value was a job, for example because it came from another module, it registered the export as an RPC, so callers could run the job and read its result. In `0.6.0-next.93` this held for `live.public()`. Development names such an export once. Export `live(job)` to make a job callable on purpose. A [one-way call](docs/volatile-rpc.md) declared with `live.volatile(job)` now also leaves the original job alone.
- A `subscribe` or `subscribeBatch` hook that refuses with an empty string now refuses streams, documents and smooth worlds too. The adapter did not subscribe the visitor, but Realtime took the empty reason for a grant and answered with the first rows or the current state. The page now gets `FORBIDDEN` and no data. A hook that returns nothing, `null` or `true` still admits; if yours returns `''` to admit, return nothing instead. See [access control](docs/access-control.md).
- Two streams on one topic, only one with `piiRedact`: the first load, `.load()` and the `delta` answers of the other stream returned the rows as the app read them, while every live event and reload of the topic was redacted. A page load showed fields that the next event hid. All rows of such a stream now go through the topic's redaction, also when the policy is in another live file. If the topic function reads `ctx`, this starts only after the redacting stream has had a subscriber on that server, so declare `piiRedact` on both streams there. A stream that is alone on its topic, and a stream with a `piiRedact` of its own, behave as before. See [redaction](docs/redaction.md#choose-what-each-audience-sees).
- The [upload](docs/uploads.md) and [binary](docs/binary-rpc.md) examples stored a file under the name the browser sends. A name with `../` could overwrite the file of another user or write outside the upload folder. The server picks the name now. If you copied one, change yours too.
- The [feature flag example](docs/feature-flags.md) let every connected user change the flag. It now checks for the admin role. If you copied it, add a check to yours too.
- The Postgres NOTIFY example loaded each customer's own orders but published every new row to the shared `orders` topic, so every subscriber received every customer's orders. The stream and the trigger now use the per-user topic `orders:<user id>`. If you copied it, change both. See [Postgres NOTIFY](docs/postgres-notify.md).
- Stream publishers now apply declared projections before relay and replay even without local subscribers. For context-dependent or opaque topic factories, supply `transformTopic` on every worker. Existing replay entries keep their original values. See [stream projections](docs/0.6-upgrade.md#stream-projections).
- `live.upload` and `live.binary` refuse a `maxSize` that limits nothing. A text such as `'50MB'`, or the `NaN` from an environment variable that is not set, used to mean no limit, 0.5 included. Only for `live.binary` did `NaN`, `0` and an empty text mean the default of 10 MB, so that a function with a working limit is refused too. All of these now throw when the file loads, and so does `0` for `live.upload`, or a `maxConcurrentPerSession` of `live.upload` that is no positive integer. **Action required** if you wrote one: give a [number of bytes](docs/uploads.md) or `Infinity`. A plain number as text still works. `createDeadLetterStore()` checks `max` and `ttlMs` the same way, where a text used to keep failed events for ever.
- `maxEnvelopeDepth` of `handleRpc()` and `maxJsonDepth` of `createMessage()` refuse a value that is no number. A text such as `'deep'` switched the depth check off, 0.5 included. A number given as text still works, and `NaN` and `0` still mean the default of 64. See [the upgrade guide](docs/0.6-upgrade.md#uploads).
- With `svelte-adapter-uws` later than 0.6.0-next.99, turning on strict wire-subscribe authorization rechecks early raw subscriptions accepted before arming, unsubscribes any without a server grant, and sends `subscribe-denied` for requests that carried a ref. On 0.6.0-next.99 and earlier, previously accepted raw subscriptions remain active until disconnect or unsubscribe. See [arming strict mode](docs/multi-tenancy.md#arm-strict-mode-before-accepting-connections).
- One connection can no longer keep the server from everybody else with the work of its shared documents. Opening, syncing and editing `live.doc`, `live.map` and `live.array` now take turns: a connection whose documents keep the server busy shares a quarter of the time with others like it, and its edits still arrive in order. There is nothing to configure. If your documents may be opened by people you do not know, upgrade, and set `maxDocumentBytes` to what they need. See [large documents and other visitors](docs/shared-documents.md#large-documents-and-other-visitors).
- Deleting a long list in a shared document with `validate`, or a container with such a list in it, no longer stops the server. The copy that `validate` reads was merged piece by piece, which took seconds for a hundred thousand items; it is now merged in one pass. Reading `doc.gc` during format cleanup leaves deleted text available to other observers. Take this together with a `svelte-adapter-uws` later than `0.6.0-next.99`, which does the same for the document itself and in the open pages.

### Deprecated

- `TestEnv.tick()` is a no-op. Use your test runner's fake timers.

### Fixed

- Shared documents on Bun now use spare server time to finish queued edits and syncs. They still yield to other visitors when the worker is busy. See [large documents and other visitors](docs/shared-documents.md#large-documents-and-other-visitors).
- `live.idempotent` renews pending Redis and PostgreSQL claims when the store supports renewal. A long handler can now finish without a retry running it again just because it exceeded one `acquireTtl`. Older stores keep their fixed deadline.
- After stopping every worker, operators can retire an unfinished Redis cluster erasure with `store.abandon(id)`. This removes pending data without reporting a successful erasure.
- Repeated cluster erasures for the same user, tenant and cascade now join one open job on Redis and stores with `beginOrJoin`, even across workers.
- After 24 failed attempts a cluster erasure worker reports the job and slot once and continues its hourly retries.
- TypeScript rejects a known `leaderOnly: true` on dynamic `live.derived` sources. Inferred calls accept a saved options object whose `false` widened to `boolean`. With explicit type arguments, write `leaderOnly: false as const`. The server still rejects `true`. Use a fixed source list for leader-only computation.
- Leaving a page while `loadMore()` waits for a new snapshot now returns `false` instead of rejecting with `CANCELLED`.
- A room's first member keeps seeing the current owner after a replay gap. Reloading the owner on the original connection could restore the first claim when the replay store refused a transfer. Rooms with local membership now also check the replayed owner against their current host.
- If Redis cannot read a room's owner, an open page keeps its last value while the server retries. It could previously show an outdated owner from replay.
- The minimal app browser check now reads both counter examples from the packaged manual setup guide.

- The client checks for coalesced production calls and plain calls now await their replies, preventing delayed timeout errors in longer test runs.
- The Smooth stop tests load the server and client code before the clock starts for each case.
- The Smooth stop tests listen for the socket opening. A delayed poll can no longer report an open connection as missing.
- A delayed Smooth acknowledgement no longer makes the stop test count the same coasting step twice. The test checks frame callbacks and manual samples on one and two servers.
- Slow module imports no longer consume the Smooth idle join tests' server startup deadline. Failed starts now wait for both worker processes to close.
- The Redis Smooth idle room test allows a brief scheduling pause during renewal and reports the owner's event loop delay on failure. It checks that the lease epoch changes only after the owner dies.
- The Smooth stop check now distinguishes a late position update from a wrong final position. It observes when each viewer receives the repeated position across two servers, including when a pause skips the last coasting frames. It covers both frame callbacks and manual sampling.
- The Smooth turn test measures the 200 ms acknowledgement limit from the sender yielding to the reply arriving, so a delayed check cannot make a prompt reply look late.
- The Smooth cell check now waits for the scheduled stop before counting first-sight updates. It verifies both JSON and binary delivery on entry and after a fresh sync outside the cell.
- Running `npm run siblings -- --only` again keeps earlier local builds and their dependencies in the root and fixtures. Adding the WebSocket and Bun adapters no longer replaces the local uWS build with a same-version registry copy.
- Local sibling installs preserve npm's record of tarball URLs so `npm ls uWebSockets.js` can verify the native dependency even after Vitest first fills its caches.
- A later sibling install stops if npm cannot fetch the previously installed native dependency. This keeps the working server available when the archive is unavailable offline.
- The smooth client benchmark waits for the connection welcome and checks that the frame loop stops between peer counts.
- Client tests now transform both the client and server modules during collection. A failed multiplayer setup no longer triggers a second error while removing a member from an uninitialized roster.
- Smooth client tests load the adapter, client, server and a fresh rune before timing each case. Each generated board uses a separate directory. The command tests check that the socket opens before checking the mounted identity and delivery.
- The Smooth state test now loads both clients before its five-second deadline starts and checks the interpolation delay for aligned and staggered updates.
- Early stream release tests now load the client before timing setup. A setup timeout no longer triggers a second error or cleans up a previous test's environment.
- A coalesced or jittered `ctx.batch(list)` now reports a custom bus publish that rejects after the call returns.
- A custom bus whose `batch` or `publishBatched` returns a rejected promise now reports it, including a queued publish through that bus.
- A custom bus whose `publish` returns a rejected promise during `ctx.batch(list)` or a collected list now reports the failure and leaves other calls working.
- The `ClusterBus` type accepts custom wrapped publish methods that return a promise, including list methods. Rejected promises from queued and list publishes are reported independently of the handler result. See [Redis multi-instance](docs/redis.md#manual-wiring).
- The server type examples now select uWS when checking cluster bus forwarding, Redis platform extensions and native subscriber sockets with several adapters installed. See [adapter startup checks](docs/compatibility.md#adapter-startup-checks).
- TypeScript now flags an access ID extractor or stream migration that returns a promise when its return type is known.
- **A generator function as a guard or access check no longer admits everybody.** Calling one returns an iterator without running its body, and that counted as a yes. `guard()`, `access`, `filter`, `live.scoped()` and `live.gate()` now refuse one where it is declared, and a plain function that returns such an iterator refuses the caller. See [what refuses](docs/access-control.md#what-refuses).
- Synchronous callback options also refuse native async generators, whose iterator cannot supply an immediate value.
- `live.stream` rejects asynchronous migration functions when declared and fails only the affected subscription if a migration returns a promise. Other subscribers continue to receive their rows. See [schema evolution](docs/schema-evolution.md).
- `live.access.org()` and `live.access.user()` now reject asynchronous `from` functions when declared and fail only the affected subscription if an extractor returns a promise. Use a custom async `access` predicate for lookups. See [access control](docs/access-control.md).
- `live.smooth()` refuses async functions where state, positions, packed values, and shot geometry are needed immediately. Promises returned by plain functions follow the existing sync, tick, culling, and shot failure paths without an unhandled rejection.

- Brief socket drops that cancel a retry before dispatch no longer increase a stream's [reconnection delay](docs/reconnection.md). Regression tests cover terminal closure before the first retry and during backoff after an interrupted request.
- A direct local `publish()` without replay, a bus or a custom wrapper no longer reads the clock twice for a stream with [`staleAfterMs`](docs/stream-lifecycle.md#staleness-watchdog-and-per-stream-onerror).
- The cursor and presence routing example now shows how to select the uWS socket type with [multiple adapters installed](docs/compatibility.md).
- The [offline queue](docs/offline-queue.md#retrying-a-busy-server) retries edits refused with `RATE_LIMITED` or `UNAVAILABLE` when the server sends `retryAfter`. A reconnect during the wait respects that deadline. A burst of edits on reconnect could lose every edit past the rate limit.
- A [derived stream](docs/derived-streams.md#private-fields-and-pages) with `merge: 'latest'` replaces its list when the function returns an array. It used to append the whole array as one entry after each recomputation.
- The external link check spaces requests to each site and fails if HTTP 429 leaves a link unchecked.
- The Kit 2 compatibility check now loads `devalue` before opening the first page and keeps import errors from both tabs.
- The demo template check confirms the reset in the page and matches counter ticks in both tabs to the same reset.
- The 256 MiB upload test checks the entire stream without keeping two hexadecimal copies of it in memory.
- When the server changes an edit of a shared document as it accepts it, the page that made the edit gets the changed form too. It kept a state that nobody else had.
- When pages join a [`live.smooth()` room](docs/smoothed-entities.md#prediction-and-delivery) together, a person whose first update arrives with the roster now appears even if they stand still. This also covers a join or departure while the roster travels from one server to another.
- In staggered `live.smooth()` cells with `interest.sleepKey`, a viewer joining between broadcasts no longer receives the previous position over a newer snapshot.
- An entity of a `live.smooth()` room that stops in full motion no longer runs past its place on other screens. The server [says its last state once more](docs/smoothed-entities.md#prediction-and-delivery), also with `broadcastHz`, `stagger`, `interest` and on several servers. With `svelte-adapter-uws` later than `0.6.0-next.99` a room in which nobody moves is no longer reported as `stalled` either. For that the room ticks once more, up to about half a second after the last change, and rests until then. A state without both numeric coordinates goes out once. It cancels any pending repeat of the same entity's previous position, which could otherwise overwrite the new state with `interest.sleepKey`.
- An event of a `replay: true` stream no longer vanishes when the replay buffer refuses to store it, for example while its database is away. The call answered ok, but no page got the event, 0.5 included. Such an event now goes out live, also one that is larger than the buffer allows. With `svelte-adapter-uws-extensions` after `0.6.0-next.66`, the pages of the topic [load their stream again](docs/delta-sync.md#which-publishes-enter-replay) as soon as the buffer accepts writes, and a page that was offline loads in full when it returns. With an older one the server reports [`replay.buffer.silent`](docs/errors.md#diagnostic-replay.buffer.silent) once at startup.
- A page that opens a [room with an owner](docs/rooms.md#room-ownership-owner-true) shows the present owner when the replay store missed the last change, for example because its circuit breaker was still open after an outage. It showed the previous owner until the next change, also when that one had left.
- A page of a stream with `replay` and `invalidateOn` that was away while the stream reloaded loads it when it comes back. It was told that it missed nothing and kept the old rows. The replay buffer now holds a [short notice for each reload](docs/stream-lifecycle.md#pages-that-were-away). A server also stores one when a matching event comes within ten minutes after its last page has left.
- An event that matches `invalidateOn` while the first page of a topic is still loading [reloads the stream after that load](docs/stream-lifecycle.md#topic-driven-invalidation). It was lost, and the page could stay on the rows from before. A `refreshed` event that your app publishes during such a reload is no longer replaced by older rows.
- `replay.publish.incomplete` names the code of the failure as `reason`, for example `REPLAY_SERIALIZATION_FAILED` for an event above `maxDataBytes`. It said only `indeterminate`.
- **Edits of a shared document are no longer lost behind an async `guard` while the page says that it is in step.** While a view is open, its page now either has every edit on the server, or it sets `degraded` or `lastRefusal`. Up to 0.6.0-next.93 edits were missing without a word in these cases, until a later sync or for good when the tab was closed: two views of a page led to the same document and one synced while an edit of the other waited; the guard refused an edit or failed; so many edits came at once that the call limits refused some and the user typed on; or the tab was closed right after typing. The first two concern documents without `validate` or `admissionStore`. The guard still decides on what a tab sent right before it was closed, unless the connection was revoked. See [document permissions](docs/shared-documents.md#document-permissions).
- Streams that a page opens together, and all of them after a reconnect, show their rows as soon as each is ready. They waited for the slowest loader, and above 1 MiB together none of them loaded or stayed live. Calls in a `batch()` settle one by one too. See [receiving answers](docs/batching.md#receiving-answers).
- A stream whose rows a slow connection has no room for asks again. It ended in `TIMEOUT` after 30 seconds.
- The answer of a call that a slow connection has no room for is sent as soon as there is room. It was lost, so a write that was saved looked like a failure after 30 seconds. The server keeps a limited amount for each connection, and a call beyond it ends in `TIMEOUT` without the wait. A shutdown waits for these answers. See [receiving answers](docs/batching.md#receiving-answers).
- `rowVersion` orders whole numbers by value when they arrive as text, which is how PostgreSQL drivers return a `BIGINT` column. Open pages dropped most edits without a word, because `'1235'` counted as older than `'250'`. A page that is open needs a reload to get this. See [ordering writes](docs/merge-strategies.md#ordering-writes-to-one-row).
- Rows given to `hydrate()` before a sign-out no longer show to the next account when the page had not used Realtime until then, and rows hydrated after it stay. This needs an adapter with `sessionGeneration()`, so one after svelte-adapter-uws `0.6.0-next.99`; with an older one reload the page. See [signing out](docs/error-handling.md#signing-out-and-switching-accounts).
- An edit in the offline queue is no longer deleted when the session ended meanwhile and the server lets the page in as a guest. With a `persistKey` it waits until the page loads again or the app resumes it after the sign-in, and never goes out by itself as somebody else who signs in. See [when the session has ended](docs/offline-queue.md#when-the-session-has-ended).
- An event of a `replay: true` stream no longer vanishes when the replay buffer refuses to store it, for example while its database is away. The call answered ok, but no page got the event, 0.5 included. Such an event now goes out live, and the pages of the topic [load their stream again](docs/delta-sync.md#which-publishes-enter-replay) afterwards, also after a write whose reply was lost.
- A bus of your own whose `wrap()` returns no `publishBatched` relays the events of `ctx.publish` and `ctx.publishBatched` to the other servers, also those of cron jobs, room actions and people who join a room. They stayed on the server that published them; 0.5 has the same gap. Subscribers get one frame per event with such a bus; give it a `publishBatched` to keep them in one frame. A relay that fails later, for example because the event is too large for the bus, is logged. The buses of `svelte-adapter-uws-extensions` were not affected.
- A replay of failed webhook events with a mistake in its options sends nothing. `dryRun: 'true'`, `dryrun`, `id`, an option in the address of the admin route or an empty `ids` list used to send up to 100 events again instead of a preview or a selection. An empty list now sends nothing, and `replayDeadLetter()` refuses the others with `INVALID_REQUEST`, the route with HTTP 400. See [replay a topic](docs/outbound-webhooks.md#replay-a-topic).
- A stored document that the server refuses to open is no longer asked for every second. The page shows the reason in `lastRefusal`, and the server log names the declaration and the cure once. For a document that `svelte-adapter-uws` later than 0.6.0-next.99 refuses because Yjs needs too long to build it, `live.doc`, `live.map` and `live.array` take the adapter's `maxSamePositionInserts`. See [document limits](docs/shared-documents.md#document-limits-and-validation).
- The [schema evolution](docs/schema-evolution.md) example no longer turns finished todos into open ones for tabs that were open during the deploy. If you copied it, write `completed: item.completed ?? done ?? false`. The guide now says that `migrate` runs on the rows as the loader returns them today, and what to do for a renamed field.
- `live.forget` on several servers no longer leaves the person in a [`live.smooth()` room](docs/right-to-erasure.md#entities-in-livesmooth-rooms) that another server runs. Their figure stayed on every screen, with the user id as its key, until that server restarted. With `snapshot: true` the saved state in Redis loses them as well.
- [Multi-server smooth tests](docs/smooth-cluster.md#authoritative-transport) give fresh workers 90 seconds to load their modules in parallel before timing server startup. On a busy Windows machine imports alone could exceed 30 seconds. Each server still has 10 seconds to start.
- The [smooth cluster guide](docs/smooth-cluster.md#authoritative-transport) explains when a forwarded command takes effect. Erasure tests now wait for the player's acknowledgement, so a late tick cannot look like an unexpected removal.
- The [cluster erasure](docs/erasure-jobs.md#cluster-erasure) example passes the ioredis client to `createRedisForgetClusterStore`. With the client of the extensions, as printed before, the server did not start.
- [Batching](docs/batching.md) and the types of the publish helpers now say when a publish reads its data. `ctx.publish` does not copy the object: with one worker it is read when the publishes of the turn are sent, so a field that a handler adds after the call, for example a token meant only for the caller, reaches every subscriber. Check handlers that go on changing an object they published, and publish a copy there.
- A page that was open while the server went from one worker thread to several no longer shows events of a `delta.fromSeq` stream twice after each reconnect. It loads the stream again once an event without a number has arrived. This also covers events that an application sends to such a stream with `{ seq: false }`.
- [Batching](docs/batching.md) and the types of the publish helpers now say when a publish reads its data. `ctx.publish` does not copy the object: it is read when the publishes of the turn are sent, so a field that a handler adds after the call, for example a token meant only for the caller, reaches every subscriber. Check handlers that go on changing an object they published, and publish a copy there.
- `live.idempotent()` with a Redis or PostgreSQL store no longer repeats work whose answer the store refuses, because it is larger than `maxResultBytes` (262,144 by default) or has no JSON form. The first call got `IDEMPOTENCY_COMMIT_UNKNOWN`, and a retry after the store's claim time (60 seconds by default) ran the handler again. The first call now gets its answer, and a retry gets the new `IDEMPOTENCY_RESULT_NOT_KEPT`. A call that takes longer than the claim time can still run twice, so set `acquireTtl` of the store above your longest call. See [idempotency](docs/idempotency.md#storage-and-capacity).
- The [cluster push](docs/push.md#cluster-routing) and `enableSignals` examples in the docs and types keep the `open` and `close` of `realtime()`. The old ones replaced them, 0.5 included: rooms kept closed tabs, and pushes to other servers or to users with signals failed. Compare your `hooks.ws.js`.
- The type of the context in a `live.cron` handler declares what the handler has at run time: `tenant(id)`, `tenantId`, `batch`, `publishBatched`, `skip`, `shed`, `now`, `random`, `hlc` and `abortSignal`.
- Two `.with({ idempotencyKey })` calls with one key and different arguments in the same tick are both sent. The client gave the second caller the result of the first call and never sent the second. `live.idempotent` now answers it with `IDEMPOTENCY_KEY_REUSED`. Calls with the same key and arguments still share [one request](docs/request-deduplication.md).
- While a `live.breaker` with a `fallback` is open, a page keeps its rows, `hasMore` and place in the list also when SvelteKit runs `load()` again: after `invalidateAll()`, on returning to the page or on a reconnect. `.load()` returned the fallback and `hydrate()` put it over the rows until the outage was over. See [SSR hydration](docs/ssr-hydration.md).
- A wrapped upload, binary function or stream held in a `let` that is assigned once gets the right client stub. The build warns when the endpoint is [imported from another module](docs/uploads.md#wrapping-an-upload), which used to give it a plain RPC stub or none.
- In development the console shows again where an error in a live function was thrown: the stack follows the event. This covers calls, binary calls, uploads, derived streams, effects, cron jobs, the `leader` of `configureCron`, a direct call that returns its fallback, and a live module that does not load. The event of a failing effect now names the effect, and the events about a module that does not load name its path, in production too. Affected since next.91. See [finding the line of an error](docs/error-reporting.md#finding-the-line-of-an-error).
- An error reporter that is async and fails no longer ends the server. 0.5 is affected as well. This covers the `onError` of `createMessage`, `handleRpc`, streams, documents and direct calls, the standalone `onError`, and `onTick` and `onEmpty` of `live.smooth()`. A subscribe, a `.load()` and a background reload also no longer wait for a slow `onError`, and a `piiRedact` that throws during a background reload reaches `onError`. See [reporters that fail](docs/error-reporting.md#reporters-that-fail).
- A cron job no longer runs twice when a deploy or a restart falls into its minute. The new server ran the jobs of the minute again if the old one had released the lease of the leader. A job that comes due while no server leads now runs as soon as one does, within its minute and after a clean stop. Both need `svelte-adapter-uws-extensions` after `0.6.0-next.66` on the old and the new server. See [when the leader changes](docs/cron.md#when-the-leader-changes), also for the jobs that are still left out.
- A `live.smooth` room goes on after a development reload that failed, when it runs on one server. It stood still until somebody sent a command or joined, also with an `onTick` that returns `true`.
- A test named `chat.spec.ts` in `src/live` is no longer loaded as a live module, like one named `chat.test.ts`. Saving it logged a failed reload in development, and one that exports a live function got into the build. A page that imports either name through `$live` stops with a message. If one of your live modules has a name that ends in `.spec`, rename it. See [testing](docs/testing.md#test-a-live-module).
- **Cron jobs, effects and outbound webhooks that were ignored now run.** A declaration in `src/live` counts with a type annotation, with type arguments, in parentheses and through an `export { ... }` list, and so does a job inside `live.deprecate()`. Before, the build skipped such a job without a word. A job that still cannot be registered, for example `enabled ? live.cron(...) : null`, stops the build. See [which exports count](docs/vite.md#which-exports-count).
- `live.rateLimit()` and `live.rateLimits()` no longer refuse a caller who stays below the limit. They read a clock that moves once a second, so with 5 calls per second a caller who sent 4 was refused about every fourth time. `retryAfter` now names the shortest wait after which the caller gets in.
- `live.idempotent()` around a `live.breaker()` with a `fallback` no longer stores the fallback as the result. A retry with the same key runs the handler after the breaker has recovered.
- A stream whose loader is `live(live.breaker(...))` keeps its rows while the breaker is open, as one without the `live()` does.
- Two `live.rateLimit()` around each other, such as [a burst limit inside a long one](docs/rate-limiting.md), count apart. They shared one budget, so 1 per second inside 100 per minute refused every call. Two `live.idempotent()` around each other with an equal key no longer wait for each other. With [a function of your own between them](docs/idempotency.md#concurrent-requests-and-isolation) they still need different names. No stored key changes.
- A handler that calls an exported `live.idempotent()` of another `src/live` module keeps its results when that module's own routes load, and uses the same stored key in every worker. Before, a repeated key could run the handler a second time. Durable results that such a call stored can miss once after the upgrade. A handler that calls a wrapper which its module imports from outside `src/live` keeps results of its own, also when another route exports the wrapper, so set its `name` to share them. See [idempotency](docs/idempotency.md#concurrent-requests-and-isolation).
- An event sent with the exported `publish()`, with `jitterMs` or as the first `ctx.publishThrottled` of an interval no longer overtakes an earlier `ctx.publish` of the same handler. An open page could end on the older value. See [batching](docs/batching.md).
- A numeric, bigint or binary `user_id`, `userId`, `session_id` or `sessionId` no longer closes every WebSocket of that user. It registers as text, so `live.push({ userId: '42' })` and `live.revoke({ userId: '42' })` reach user 42. `enableSignals` takes such ids too. See [which ids work](docs/push.md#which-ids-work).
- A connection whose id cannot be used, such as `CORP\alice`, is closed with code 1008 instead of 1011, so the client stops retrying. The server reports `push.identity.refused` with the reason. Before, the console showed none.
- With an own platform wrapper marked `WRAPPED_FOR_REPLAY`, events from `ctx.publish`, `ctx.batch` and `ctx.publishBatched` now go through the wrapper's `publish`, so they are stored for replay. They went past it, and a page that came back was told that nothing was missing. A write that fails there is reported as `replay.publish.incomplete`. The guide has [a complete wrapper](docs/delta-sync.md#keep-your-own-replay-wrapper).
- The Redis replay tests check for the startup warning on older stores with and without a wrapper. An additional warning or error during replay still fails the test.
- On older Redis coordinators, the document tests now check for fenced writes before opening a document. Closing a skipped test could otherwise leave a write waiting and interrupt the next test.
- `live.revoke` counts only the connections it closed. With adapters whose `ws.end()` does nothing on a closed connection, it also counted ones that had already left.
- [Delta sync](docs/delta-sync.md#choose-a-version) no longer keeps an outdated row when `delta.version` returns to an earlier value, such as a hash of rows that changed and changed back while the page was away. If live events arrived since that version, the client loads in full once.
- `delta.version` is read before the loader. A write during the load that no live event announced was missed until the next change. It now reaches the page on the next reconnect.
- A stream with both `coalesceBy` and `replay: true` shows the current values after a reconnect. The server said that nothing was missed, and the page kept old values until each of them changed again. The loader now answers every return to such a stream, so `replay` has [no effect together with `coalesceBy`](docs/stream-options.md#coalesced-delivery), and a warning in development says so.
- In development a warning says when an event of a `replay: true` stream is published with `jitterMs`, `ctx.publishThrottled` or `ctx.publishDebounced`. Such an event [is not stored](docs/broadcast-jitter.md), so a page that is offline at that moment never gets it.
- The [delta sync guide](docs/delta-sync.md#report-deleted-rows) and the types explain how `delta.diff` reports deleted rows with `_deleted: true`, and that it returns `null` with any merge other than `crud`. With the earlier example a row that was deleted while a page was away stayed there.
- Cron jobs, alarms and unsubscribe hooks wrapped in `live.idempotent()` no longer share their stored results. Two jobs with the same `keyFrom` value, such as the date, both run.
- A `live.derived` stream whose function returns `{ data, hasMore }` now keeps giving clients its rows after a recomputation. With `merge: 'set'` or `'latest'` the store changed from the rows to the whole object. The recomputation arrives as `refreshed` in place of `set`, with only `data`, `hasMore` and `cursor`.
- The [error reference](docs/errors.md) lists the deployment fault reason `shared-platform`, reported when `live.shared.publish` runs before the server is wired, and drops `smooth-server-entities`, which is no longer reported.
- In devtools payload capture, a payload with an own `__proto__` key no longer changes the prototype of the captured copy, and a `redactKeys` entry for that key applies.
- `flag.get()` recovers when a server missed a `set`, for example while Redis was away for a second, when two servers set the flag at once, or after a restart. It used to keep the old value until the next `set`. It now compares with the shared replay buffer at most every 10 seconds. See [how far `.get()` can be behind](docs/feature-flags.md#how-far-get-can-be-behind).
- RPC correlation IDs longer than 128 UTF-16 code units are refused with `INVALID_REQUEST` for JSON, binary and batched calls without running the handler, and are never echoed as the reply event.
- Vite's offline-queue source scan now covers extra Svelte component extensions configured in `svelte.config.js` or `@sveltejs/vite-plugin-svelte` (such as `.md` or `.svelte.md` with mdsvex), so a `.md` page that calls `configure({ offline })` keeps the offline queue in production builds while plain Markdown files that are not compiled as Svelte remain unscanned.
- The npm README links directly to the 0.6 guides on GitHub's `dev` branch.
- Visitors who join a `live.smooth()` room on different servers at the same time can now see each other without moving. A server waits for the lease and snapshot before answering a forwarded join. A missing reply triggers [another ownership check and join attempt](docs/smooth-cluster.md#authoritative-transport).
- Socket tests send the adapter's revision 1 `welcome` on each connection, count each incoming frame once across handler changes and verify how strict mode treats early room subscriptions. Smooth test workers now start with strict subscription checks. See [testing local adapter builds](docs/releasing.md#test-and-publish-locally).
- CI now runs every Redis test suite, including distributed locks, document bursts and replica recovery. To run them locally, set `REDIS_URL` and `POSTGRES_URL` for disposable services and run `npm run test:redis`.
- [Piped streams](docs/pipes.md) reload the full list on a version change so filters, joins, sorting and limits still apply after reconnecting.

- An effect that times out while the queue is still above half capacity no longer reports that the queue has recovered.

- Effects keep each matching publish in order. A stalled or debounced derived stream no longer holds up its siblings. A throwing reducer still lets effects and derived streams handle the source event. [Chained publishes](docs/effects.md#chained-publishes) stop triggering watchers after nine rounds per process and report `reactive.chain.stopped`.

- Reactive declarations reject invalid [timer delays](docs/0.6-upgrade.md#reactive-handlers-and-timers) before they can overflow. `combineMax` and `combineMin` skip `NaN` buckets. Aggregate noise is stable per field even when keys change. [Upgrade all replicas together](docs/0.6-upgrade.md#aggregate-privacy) when using keyed noise.

- Development installs require semver 7.8.6 or newer in the 7.x line. The [compatibility guide](docs/ci-support.md#legacy-fixture-advisories) lists the remaining advisories in the Kit 2 test apps.
- Browser tests and the Svelte 4 fixture share Playwright 1.66.1. Chromium installation now completes on Node 26. The browser and recovery suites use SvelteKit 3 with cookie 2 and Vite 8.3.7. The [Vite 5 fixtures](docs/ci-support.md#runtime-jobs) use esbuild 0.25.12, and the Kit 2 fixture on Vite 6 uses 6.4.6. Room checks now work when Vite listens on IPv6 localhost.
- Durable alarm recovery continues past 50 pages of retained rows across polls and checks the current leader before each page. Paged stores can implement `due(nowMs, { after })`. Redis and PostgreSQL pagination requires the first `svelte-adapter-uws-extensions` release after `0.6.0-next.66` with [cursor support](docs/durable-alarms.md#recovery-pages).
- Clarified that `ctx.getAlarm()` synchronously returns only this worker's timer deadline or `null`. The [durable alarm guide](docs/durable-alarms.md#ordering-and-recovery) explains how to read the stored schedule for each topic scope.
- The first `live.notify({ topic })` and `live.push({ topic })` now reach subscribers on workers that have never sent a topic broadcast. With `platform.topicBroadcast` configured, `live.push` includes those subscribers in its count and replies.
- [Source gap notices](docs/delta-sync.md#external-change-source-gaps) after a reconnect or from `sourceGap()` refresh derived streams without triggering effects, changing aggregate totals or sending outbound webhooks.

- Connections that close while an async `access`, `live.gate`, room guard, middleware, or `open` hook is still awaiting now end with `CONNECTION_CLOSED` without running `onSubscribe`, stream loaders, `staleAfterMs`/`invalidateOn` watchers, room presence/owner/enumeration tracking, or push route registration, and without emitting spurious tenant-guard warnings. `createTestEnv()` `reconnect()` now clears closed-socket marks so streams, smooth rooms, documents, and enumerable room lists continue working after `disconnect()` and `reconnect()`.
- Inline `live()` handlers preserve [inferred default argument types](docs/vite.md#generated-imports) after up to 16 leading required client arguments. For `live(async (ctx, a: string, b = 5) => a.length + b)`, generated clients accept an omitted `b` or a number, reject a string, and keep the numeric return type.
- Optimistic confirmation matches by event kind and queue order so a write never confirms a pending delete, overlapping same-key mutations confirm one-by-one without snapping back, multi-row relative mutators do not double-apply on partial echoes, and event-shaped changes on `set` and `latest` streams confirm only when a server event matches both event name and data.
- With `svelte-adapter-ws`, closing the Vite dev server after a failed `hooks.ws` edit runs the `onShutdown` cleanups that edit had registered. Its timers and sockets used to keep the process alive.
- RPC, stream loader, binary RPC and upload answers whose return values have no JSON form (such as a `BigInt`, a circular reference or an object whose `toJSON` throws) now reject immediately with `INTERNAL_ERROR` instead of timing out. Sibling calls in `batch()` and sibling streams opened in the same tick keep their results, a failed stream gives up its topic membership so later publishes do not reach the socket for it, `onError` receives the path and serialization error, and `rpc.response.unserializable` is emitted in production (with the first failing value position in development).

- After a user or session closes its newest tab, `live.push()` and `live.notify()` reach the next newest open tab. They used to report `NOT_FOUND` or drop the event. `live.forget()` counts the user id and every session id it removes, even if another tenant uses the same user id.
- Durable alarms of a stopped or restarted worker fire on time in a built app, even if no browser has opened that stream or room on the leader. The leader loads the unused live modules when it finds such an alarm, and reports two declarations with the same `alarm.id`. See [keeping alarms across restarts](docs/room-alarms.md#keep-alarms-across-restarts).
- Alarms set by a room action store the `alarm.id` of the room. [Before you rename such a room](docs/durable-alarms.md#renaming-an-alarmed-stream), wait for the alarms that an older release wrote without it.
- `room.move()` and `room.reportViewport()` now send without waiting for a reply, including through `room.here()`. A stalled connection no longer lets cursor traffic fill the pending RPC limit or cause unhandled rejections. For a server reply, call `board.move(id, pos)` or `board.reportViewport(id, bounds)` on the [multiplayer export](docs/multiplayer.md#who-can-send).
- Presence updates keep the correct member when reading a field triggers another roster change. Rolling back an optimistic update uses the fields captured when the update ran.
- Smooth hit tests at an exact recorded instant use that sample even when the next one follows an absence or a teleport. Previously these shots could miss.
- Smooth interest queries include entities on a rounded cell boundary just as a flat scan does. The spatial index spreads regularly spaced arenas across its buckets and preserves catalog order within a cell.

- `combineCounts`, `combineMerge` and the in-memory dead-letter `summary()` treat names such as `toString`, `constructor` and `__proto__` as ordinary keys. A bucket with a `__proto__` key can no longer replace the prototype of the result.
- WebSocket operations keep their own request and connection IDs when an adapter freezes the platform or adds ID setters after the first call.

- A document edit with too many root types or parts is reported as `ROOT_TYPES_LIMIT_EXCEEDED` or `UPDATE_TOO_COMPLEX` on `lastRefusal`, with `limit` and `actual`. The editor goes back to the accepted state, except when its update only arrived before an earlier one and could not wait: then it keeps its changes and sends them again. Before, the edit was lost without a word and later edits and reconnects failed with it. See [the limits](docs/shared-documents.md).
- Edits of a shared document that the server could not take for a moment are no longer lost when together they exceed `maxUpdateBytes` (256 KiB by default), for example after the store or the connection was down, or after many pastes at once. The client sends them [in parts](docs/shared-documents.md#large-uploads). One paste above the limit goes up in parts too, so `maxUpdateBytes` no longer keeps a paste small. If the server refuses a part for its size or content, the earlier accepted parts stay. This needs a `svelte-adapter-uws` release after `0.6.0-next.99`.
- Closing the view of a [shared document](docs/shared-documents.md#large-uploads) no longer drops edits that the page sent before and that still wait for an asynchronous guard. The guard decides on them first, and a view that the page opens right after shows them. A guard that never answers no longer blocks the later edits of that view: after 10 seconds they go on without it.
- A page no longer stands still for seconds when it opens a [shared document](docs/shared-documents.md#persistence-and-sync) that many people wrote: 0.2 s instead of 2 s for a guestbook of 12,000 entries. Neither does the server, for everybody, when such a document has `validate`. This needs a `svelte-adapter-uws` release after `0.6.0-next.99`.
- [Shared documents](docs/shared-documents.md) above about 280 KB open again. Sync answers are sent as base64 and, above 512 KiB, in parts, because browsers drop messages above 1 MiB. When a server has no room for more answers in parts, whoever holds more of them than the newcomer starts one over, so a few connections cannot keep others from opening a document. People who open several large documents at once get them one after another. A document that cannot be opened says why on `lastRefusal`. Pages loaded from an earlier prerelease cannot read the new answers: reload them after the update.

- Destroying a `live.smooth()` view (for example when navigating to another page in the same tab) now leaves the room after five seconds once any in-flight join settles, removing the entity for other viewers, unsubscribing the connection from room and cell topics, and running `onEmpty` once all participants have left. Remounting or returning within five seconds keeps the entity and its state; returning later starts from `initial` unless the app persists and returns state from `initial`.
- Closing a second tab of a user in a `live.smooth()` room no longer removes their entity while an earlier tab is still open. The server holds the entity and its state for up to five seconds and prompts the open tabs to resync (including hidden tabs in `suspended` status), across single-server and clustered rooms with or without interest or cells, removing the entity if no tab rejoins or immediately when the last tab closes.
- In a `live.smooth()` room with `interest`, a user who leaves and comes back without moving is visible to the others at once. They used to stay hidden until their first step when `initial` is one shared object.
- On a [sharded Redis bus](docs/redis.md#sharded-bus), pages get the events of other workers and servers on every stream and room they have open. They missed them unless the application added the hooks of the bus itself. `realtime({ bus })` and `setBus(bus)` now follow the topics on their own. Hooks that you have added can stay. While a page has a stream open, outbound webhooks on its topic also run on that worker, so [set a leader](docs/outbound-webhooks.md#cluster-delivery-and-retries) for them.
- On a [sharded Redis bus](docs/redis.md), flags, effects, derived streams and aggregates receive updates from other workers even without a socket subscribed to the source. Dynamic derived views release their sources when the last local viewer leaves. An ordinary effect now runs on every worker on this bus too, so give one that sends mail or writes data [`leaderOnly: true`](docs/effects.md#multi-node-deployments).

- Events that several connections publish on one topic in the same turn arrive in the order of the calls. They could arrive grouped by connection, so an older value could end up last. Each connection, alarm and cron run keeps its own egress decision and async context. An alarm or a `live.tenant(id).publish()` of a tenant over its ceiling no longer drops another tenant's event. `live.shared.publish()` outside a handler does the same per topic.
- A worker keeps publish helpers for at most 10,000 tenants, and it releases a closed socket's push and revocation entries even when announcing the departure fails.
- Effects, outbound webhooks, aggregates and static derived streams no longer miss events published before a browser has made the first call on that server. The first event loads the live modules, and the events wait for them. See [effects](docs/effects.md).
- A graceful stop now sends the values that `ctx.publishThrottled` and `ctx.publishDebounced` still hold, and waits within `drainMs` for running and waiting calls of `live.effect` and `live.webhooks.outbound`. `remaining` counts calls that did not finish, and the `shutdown.work.unfinished` event names them. A stop with such work can take up to `drainMs`. See [work that handlers leave behind](docs/graceful-shutdown.md#work-that-handlers-leave-behind).
- `ctx.publishThrottled` sends at most one value per interval and key. It used to send up to two, and calls at one to two per interval were not throttled at all.
- `ctx.publishThrottled`, `ctx.publishDebounced` and `ctx.skip` throw `INVALID_ARG` for a delay that no timer can hold, such as one above 2147483647 ms. They used to fire after 1 ms. `live.webhooks.outbound` checks `timeoutMs`, `callbackTimeoutMs` and the `retry` delays when it is declared.
- An open `live.derived` stream with dynamic sources keeps updating in `vite dev` after any live module is saved. It used to stop until the page subscribed again. An edited function now shows its result at once. See [what changes in the browser](docs/hmr.md#what-changes-in-the-browser).
- `live.derived` with a fixed source list recomputes when its function is wrapped in `live.lock`, `live.idempotent` or `live.rateLimit`. It used to show its first value and fail on every change after that. See [recomputing a value](docs/derived-streams.md#recomputing-a-value).
- An aggregate reducer that throws no longer makes `platform.publish`, `platform.batch` or `ctx.batch` fail after the events are out. The events reach the other servers and `invalidateOn` streams reload. The aggregate counts such an event in all of its fields or in none, and `onError` receives the error with the source kind `'aggregate'`. See [reducers that throw](docs/aggregates.md#reducers-that-throw).
- A synchronous effect or reducer that publishes through the `ctx` of a handler counts toward the limit of nine rounds. A loop of such publishes used to block the process.
- An aggregate with `snapshot` or `snapshots` no longer publishes counts from zero while its start value loads, and no longer loses the events of that time. A loader that fails is reported to `onError` once, with the new source kind `'aggregate'`, and tried again. A value that arrives after its window has ended is dropped. See [snapshots](docs/aggregates.md#per-window-snapshots) for the limits.
- A server that stops saves its loaded [shared documents](docs/shared-documents.md#persistence-and-sync) before your `onShutdown` handlers run. Before, the last edits were lost when nobody came back with the page. A stop can take up to 10 seconds longer when a save fails or waits for another worker.
- `live.forget` no longer reports a document as erased while a save of it is running. It waits for the save. See [when to delete the stored copy](docs/right-to-erasure.md#remove-shared-documents).
- Clustered `live.doc`, `live.map` and `live.array` keep unsaved edits for retry when a writer lease is refused or lost. Coordinators with `persistWithLease` renew the lease during storage and pass `{ fence, signal }` as a new third argument to `persist.store`. A `load` and `store` that together take longer than 60 seconds count as failed. [Check the fence and snapshot revision](docs/shared-documents.md#protecting-a-snapshot-from-late-writes) to prevent a delayed write from overwriting newer edits. Two-argument stores and older coordinators still work.
- The last edit of somebody who leaves a [shared document](docs/shared-documents.md#persistence-and-ownership) while another server saves it is stored about a second after that server is done, no longer after `debounceMaxWait` (10 seconds by default). Documents that cannot be stored have a memory limit once nobody has them open. Past it the largest are dropped and reported through `onError`. Both need a `svelte-adapter-uws` release after `0.6.0-next.99`.
- `onUnsubscribe` gets the number of subscribers at the moment it runs. A hook could get zero although another socket had just joined, so an app stopped a feed that was still in use, and a room could vanish from the lobby. See [remaining subscribers](docs/stream-lifecycle.md#count-remaining-subscribers).
- Effects, derived streams, aggregates and outbound webhooks see every value of a `coalesceBy` stream. They got none as soon as the stream had a viewer, or when a cluster bus relayed the value. An effect or webhook on such a topic now runs for every publish. On the servers that receive a value from a Redis bus this needs the release of `svelte-adapter-uws-extensions` that reports coalesced values. See [coalesced delivery](docs/stream-options.md#coalesced-delivery).
- `staleAfterMs` no longer reloads a busy topic. Events from another server, from a database trigger, from `publish()` and from `ctx.publishThrottled` or `ctx.publishDebounced` now restart the window too. An event that arrived while a reload ran used to leave a second timer behind, which kept reloading until the last viewer left.
- A row that is created, changed or deleted while an `invalidateOn` or `staleAfterMs` reload reads no longer disappears from every list, or comes back, when the reload ends. The loader runs once more in this case, and events of a topic that is still busy then go on top of its rows. See [changes during a reload](docs/stream-lifecycle.md#changes-during-a-reload).
- A room member whose `presence` data has no JSON form, such as a BigInt, no longer leaves later visitors with an empty list. That connection is not listed, and `room.presence.failed` names the room and the position of the value.
- Typing, the selection and the locks of a room member end with the tab that set them, five seconds after it has closed or lost its connection. They used to stay for as long as the user had the room open anywhere, also after a reload. See [field lifetime](docs/multiplayer.md#field-lifetime).
- Rooms on several servers keep the right members, host and lobby count through crashes, Redis outages, lost answers and erasures. Each server renews a 45-second Redis lease. On a graceful shutdown visitors have five seconds to reconnect and keep their place and the host role. The other servers remove the members of a crashed server within about a minute and choose one new host per room, with one `onOwnerChange` call. After a Redis outage they refresh memberships and room lists. Stop every server on `0.6.0-next.93` or older before you start this version. See [upgrading a cluster](docs/rooms.md#room-enumeration-lobby-browser).
- Streams drop the previous account's rows, pagination and undo history on
  `connect()` after `close()`, even for the same user. Reopening a released
  list after an explicit close starts empty. A reconnect to another topic
  discards old channel rows and requires a fresh stream snapshot. See
  [signing out](docs/error-handling.md#signing-out-and-switching-accounts).
- TypeScript accepts a single explicit loader type on `live.stream`, `live.derived` and `pipe` again, including generic wrappers that forward a loader to `live.derived`. Narrow validator inputs and named interfaces for reaction metadata also work, including generic helpers that pass points with iteration, membership or conversion methods to `room.react`.
- Restored the `_getIdentityKey` export from `svelte-realtime/server` for existing callers. Use `getIdentityKey` for new code.

- The first `onConnect` callback waits for a hidden tab to become visible. A later disconnect and reconnect still drains queued calls in the background without repeating the callback on visibility changes.
- The first `onConnect` waits until a hidden tab is shown, also when the first connection attempts failed. A reconnect in a hidden tab fires it at once and sends the queued calls. See [connection hooks](docs/connection-hooks.md).
- A stream that the server refuses for the moment (`OVERLOADED`, `UNAVAILABLE`, `SERVICE_UNAVAILABLE` or `RATE_LIMITED`) [asks again](docs/reconnection.md#when-the-server-refuses-a-subscription) while its view is open. Before, it stayed empty or out of date until the next reconnect: a page with more than 64 streams, a page opened during load shedding or an open breaker, or a reload after a source gap.
- On [reconnect](docs/reconnection.md), active streams queue their first subscription attempt in a microtask without a random delay. Each batch holds up to 50 calls with an estimated 64 KiB budget. Larger requests go separately. Later retries can wait.
- Queued calls go up when the connection drops during their upload and is back at once. With a stored queue the reconnect could come before the browser had released the lock of that upload, and the calls then waited for the next reconnect or page load.
- A call of the [offline queue](docs/offline-queue.md#retrying-a-busy-server) that RPC admission refuses is held and sent again. It was dropped.
- A stream, document or smooth view whose subscribe hook threw or gave an answer that cannot be read is refused with `UNAVAILABLE`. It was `INTERNAL_ERROR: Access denied` or `FORBIDDEN`, as if access had been denied.
- `RpcError.reason` says why a stream was refused with `OVERLOADED`: `shed` or `topic_limit`.
- `rooms().status` reports the status of the lobby's stream. It always said `idle`.
- Arrays that a page has received from a stream no longer change afterwards. A replay, a delta, events that arrived during a reconnect and `optimistic()` edited them in place, and also the array given to `optimistic('refreshed', rows)`. Two stores on one topic shared the list of a `refreshed` event, so the next row stood twice in one of them.
- The fallback of `live.breaker()` no longer empties a page. A stream that reconnects or reloads while the breaker is open keeps its rows and its place in the list, and it loads the real data by itself after the outage. The fallback still fills a page that has nothing to show, `loadMore()` rejects with `SERVICE_UNAVAILABLE`, and `invalidateOn` reloads and derived streams run again later. See [streams during an outage](docs/circuit-breaker.md#streams-during-an-outage).
- [Hydrating a stream again](docs/ssr-hydration.md) preserves live edits, avoids replaying events already in the page data and restarts pagination from the first page. When page data differs, an attached stream requests a fresh snapshot. A released stream loads in full on return. A Svelte 5 `$derived` can now hydrate a store read with `$store` in the template.

- Vite keeps the offline queue when a browser alias hides the client import. An explicit `offline: false` still leaves it out.
- Vite leaves the offline queue out when `offline` appears only in unrelated code, such as a `{ offline: true }` game state, a `player.offline` read, a `.json` data file or another object's `configure()` method. In the source scan, only `configure()` from `svelte-realtime/client` counts.
- Production browser builds no longer check RPC arguments on every call, and Vite production builds no longer ship the argument, request-coalescing and upload option warnings. In the Vite dev server the coalescing, `hydrate()` shape, `.map()` and upload option warnings now appear in the browser console. A client loaded without `import.meta.env` and without a `process` global now behaves as in production.
- In `vite dev` and under Vitest, a file that a live file imports, such as a helper in `src/lib`, can read the constants of that live file through `$live/...`. They could stay `undefined`, so a check such as `count > MAX` never refused. Builds were not affected.
- Vite reuses unchanged live modules during development and checks dependency metadata only when the app leaves offline support undecided. Saving a live module that no page imports no longer reloads the page or, on SvelteKit 3, disconnects its clients. Multiplayer identities survive hot updates, and Vite pre-bundles imported cursor and presence clients before the first navigation.
- The in-memory idempotency store shares successful results with concurrent retries of the same request even with `ttlSeconds: 0` or during erasure. Later calls still run again if the result was not cached.

- An unchanged server value on a `set` stream keeps optimistic edits visible until they settle and prevents an older edit from overwriting the server value on success.
- Uploads release stalled stream readers on cancellation, disconnect, timeout and early completion. Nested RPC batches now keep separate calls and deadlines, and failed callbacks clean up pending calls and DevTools entries.
- Generated RPC clients keep the argument and return types of up to twelve TypeScript or JSDoc overloads. A handler with more keeps its last twelve, and a call that matches only an earlier overload is a type error.
- Generated RPC clients retain the early signatures of TypeScript and JSDoc handlers with more than twelve overloads, including their argument and return types.
- The demo scaffolder reserves its destination before running Git. A failed checkout leaves competing checkouts intact. Runtime error links and the testing client reference now point to published 0.6 sources.
- A worker without a subscriber now stores the events of every replay stream whose topic names start with literal text, also when the topic function validates, converts, takes an object or reads `ctx`. Publishing to other topics no longer calls such functions. Streams whose names cannot be told are reported once at startup as `replay.factory.unresolved`. See [auto-routing](docs/delta-sync.md#auto-routing-replay-true-is-the-only-declaration-you-need). Live frames carrying a foreign generation are confirmed with a jittered cursor resume instead of immediately wiping views, and jittered publishes that bypass a replay buffer send `{ seq: false }`.
- Application-numbered streams (`delta.fromSeq`, with or without `replay`) deliver unseen late events instead of dropping frames below the highest seen sequence, deduplicate exact repeat deliveries by sequence, event and payload, keep deleted CRUD rows removed against older late events, deliver events refused by the replay store for order or mode mismatch live while reporting the refusal once per streak, and route sparse buffer resumes to `delta.fromSeq`.
- Buffer-numbered replay streams hold out-of-order live frames briefly and apply them in sequence order once earlier numbers arrive, ignore duplicate frames already covered by the confirmed cursor or a replay reply, and stagger cursor resumes over the open socket only when a gap stays open.
- Live `deleted` events on `merge: 'crud'` streams preserve the surviving rows' order (matching the loader's order and evicting the oldest row under `max`), without reindexing surviving rows on each delete.
- Durable erasure stores receive the Redis client and key builder that write room presence and ownership in `options.roomStore`. `createForgetStore` of the extensions erases through them in versions after `0.6.0-next.66`, so a `keyPrefix` on `platform.redis` can no longer hide rooms from an erasure.
- Browser streams publish pending updates on a one-second timer while `document.hidden` is true, including updates already waiting when the tab hides, and switch back to animation frames when visible again. The DevTools overlay falls back to `en` when the browser reports an invalid `navigator.language`, while explicit `configureDevtools({ locale })` calls still validate the locale.
- DevTools tabs show their focus outline in Safari when you move between them with the arrow keys.
- The DevTools shortcut reacts to `Ctrl+Shift+L` only, not when Alt or Meta is held as well.
- Modules whose callable exports are all `live.room()` or `live.multiplayer()` declarations with a `guard` and no lobby list (`meta` or `enumerable`) no longer emit the missing-`_guard` build warning.
- `live.aggregate()` sliding windows pass buckets to `combine` in oldest-to-newest order across ring wraps and restored window state.
- `live.public(fn)` can wrap a plain handler directly without an inner `live()`, leaving the original function untouched, and `createTestEnv()` registers it the same way as the built app. The development warning for missing derived-stream activation points to `realtime().init` or `init({ platform })`.
- Generated stores and views provide every client method during server rendering, so `enableHistory`, `attach`, `optimistic`, `loadMore` or `subscribeAt` in a component script no longer fails with HTTP 500.
- A `prom-client` registry wired as documented no longer fails at startup on metrics without labels.
- Reusing a handler across `live()`, `live.binary()`, `live.upload()`, `live.cron()`, `live.effect()` and `live.deprecate()` exports keeps each export's options separate. Two exports of one rate-limited or idempotent function no longer share a rate-limit budget or cached results; stored durable idempotency keys of single-export handlers stay unchanged, while the first export of a previously shared idempotent handler now writes under its own RPC path and misses stored results once after upgrading. These declarations and `live.public()` return a new function instead of the handler itself. A property you assign to either one can still be read on both, except names that start with `__`. `in` and `Object.keys()` on the export miss one that you add to the handler after the declaration. Delete a property on the handler, not on the export. In a test, spy on a method of the handler as well: a spy on the export does not see what the handler calls.
- `TestEnv.cleanup()` removes only the registrations owned by that environment and restores those it had replaced. Calls in flight and other environments are not affected.
- **Correction to 0.6.0-next.92.** The notes said push routing stays within its tenant. [`live.push` and `live.notify`](docs/push.md) match the target ID as given, so user and session IDs must be globally unique or tenant-encoded.
- **Correction to 0.6.0-next.93.** Registry rate limits (`live.rateLimits()`) apply to JSON RPCs, binary RPC frames and upload starts (charged once per upload). Only an outermost `live.rateLimit()` bypasses the registry; an inner one is pre-charged and refunded on entry.
- **Correction to 0.6.0-next.93.** `ctx.batch` and `ctx.publishBatched` copy each list entry once, also on the plain path without a tenant. 0.6.0-next.92 published an array-like `ctx.batch` list without tenant mapping or the reserved-prefix check.
- **Correction to 0.6.0-next.93.** The consumer summary left out two declarations that began to throw: a per-subscriber pipe, including a `pipe.filter` that never reads `ctx`, on a `staleAfterMs` or `invalidateOn` stream (`VALIDATION`), and a static `live.flag` topic that starts with `@t/`.
- **Correction to 0.6.0-next.93.** Realtime waits at most 30 s for an older coordinator's instance-only deletion before the same server reacquires a smooth room. In this release a deletion that completes later also demotes the new owner on that server. See [smooth clusters](docs/smooth-cluster.md).
- **Correction to 0.6.0-next.93.** The notes left out development reloads. A cron job runs once per schedule slot across reloads, and registering a `live.effect`, `live.derived`, `live.aggregate` or outbound webhook again replaces its watcher instead of adding a second one. On SvelteKit 2 with Vite 6 or later, a graph-wide SSR reset (for example SSR dependency optimization or a `tsconfig` change) reloads the registry as well, which clears alarms pending in memory as every registry reload does.

- Production builds on SvelteKit 2 before 2.62 now recognize the adapter in `svelte.config.js`. The manual setup guide shows when to move the adapter into Vite and how to avoid `config_file_unsupported` on SvelteKit 3.

- Stream rows with a `reqId` property are delivered normally. Only an unnumbered replay terminator ends replay.

- A stream reloads when the replay buffer can only return part of what it missed. It used to ignore that notice from the in-memory, Redis and Postgres buffers and kept its old rows until the next live event.
- An upload ended by a cancel, a lost connection, a limit or an upload deadline no longer counts against a `live.breaker` when the storage driver reports the abort as its own error. The breaker needs `guard()`. See [wrapping an upload](docs/uploads.md#wrapping-an-upload).

- The room, document, smooth and server rendering examples follow changing page parameters. The smooth and alarm guides name the generated view factory and the stream and room options.

- Application examples import files from `src/lib` using the SvelteKit 3 starter's `#lib` paths with file extensions. SvelteKit 2 apps can keep using `$lib`.

- Windows peer tests run the full app when Vite preserves the drive letter casing. The locked fixture still exercises mixed casing.

- Kit fixtures now check the installed adapter against the root even when the local package archive has been pruned.
- `npm run smoke` keeps the adapter and extensions builds installed by `npm run siblings` and prints which builds it tested. The chaos and lifecycle suites test those builds too and stop when the fixture holds different ones.

- A syntax error in a live file during development no longer forces an eager registry import that prevents new WebSocket connections during a reload.
- Replay uses the adapter's separate publication receipt when available, so confirmed deliveries no longer produce incomplete-storage diagnostics.

- A document sync no longer resets the writer for an oversized deletion history that the server just sent. Local deletes still count against the update limit.
- When a document update exceeds its byte limit, the client keeps the original mount until its replacement acquires the accepted state. A single view can recover without losing earlier edits in a non-persistent document.
- The scaffolder checks the native platform before creating a project, including on Debian 12 and Alpine. Optional framework peers let `npx` run the CLI without installing SvelteKit or Svelte first. The generated project still installs its application dependencies.
- Confirming local creates in capped CRUD streams preserves the retained server window and eviction order. Presence and cursor updates append and trim older rows regardless of `prepend`.
- Refused background reload bindings rotate so successful bindings can serve subsequent reloads. Per-subscriber pipes are invalid on reloadable streams and fixed-source shared derived values. Repeated development reloads replace pending replay factories and deduplicate only matching cron slots.
- Inbound webhook publishes share projection, redaction, invalidation and replay routing with `publish()`. An unhandled transform exception rejects `.handle()`. A redaction failure drops the event and acknowledges the webhook.
- Registry rate limits cover binary RPCs and upload starts, excluding stream subscriptions and server-side `.load()`. `live.push({ topic })` and `live.notify({ topic })` without a `topicBroadcast` coordinator or an adapter with `requestTopic`, and document byte limits on a CRDT authority without document budgets, produce a deployment diagnostic. The test harness emits `testing.subscribe.hook-failed` for failing subscription hooks.
- Error brand checks in `realtimeTransport` walk prototype descriptors. Proxy traps and a brand getter can run. Vite 8 and Rolldown development builds require Node 22.12 or later on Node 22.
- Smooth uses recent round trips even when they exceed the one-way rewind cap. Missing or stale echoes allow only the capped interpolation delay. Timing follows the player across quick reconnects and `detectionHook` reports `ackMissing`.
- Smooth cell subscriptions now await individual grants, roll back refused placements, and release camera subscriptions independently for each tab on close.
- Rate limits separate guest and signed-in capacity, reserve space for small tenants, and release socket-specific guest windows on close.
- Subscription hooks now receive logical document, Smooth room and cell topics after the tenant check. Match `__crdt:board` in your gate or use `ctx.wireTopic` for the previous `__crdt:@t/acme/board` form.
- Keyed stream rows lose top-level `__proto__`, `constructor` and `prototype` keys on the first load, `loadMore()` pages and `hydrate()` as well as on live updates, without modifying the input. `createTestEnv()` applies the same check to keyed stream snapshots as well as live events. Nested values stay as parsed; see [merge strategies](docs/merge-strategies.md#reserved-keys-in-keyed-rows). Detaching the last subscription during `attach()` rejects waiting calls with `CANCELLED`.
- Binary Smooth commands use the message hook identified by the adapter at open. Generated clients stay on JSON when the hook or binding support cannot be verified. Custom binary-only clients need a capable adapter and an intact open context.
- Smooth, multiplayer and document guards classify ordinary refusals as `UNAUTHENTICATED` or `FORBIDDEN`. Interest resets also clear pending centers and departures.
- The in-memory idempotency store keeps the last tenth of global and tenant capacity available to eligible callers. Guest connections can still retry cached keys but cannot allocate reserved slots.
- Empty RPC paths and reply IDs return `INVALID_REQUEST` for JSON, binary and batched calls. Volatile calls still omit the reply ID.
- An in-flight Smooth sync cannot recreate a world after hot reload. A document name still held by a retired resolver reports `UNAVAILABLE` until release and final persistence finish.
- Stalled room visibility checks release shared worker capacity. Filtered lobby snapshots have per-socket and per-tenant limits, and missed updates trigger a staggered refresh with bounded retries.
- A stalled `live.derived` recomputation reports `TIMEOUT` after 30 seconds and allows the latest update to run. Use `timeoutMs` to discard late results or `Infinity` to wait indefinitely.
- Replay publishers report incomplete storage and delivery in production. Realtime leaves local fallback to the backend and avoids duplicate live publishes. Replay-backed presence cleanup requires a structured receipt for owner changes.
- A socket that joined a forwarded Smooth room under several identities now relays a departure for each of them when it closes. Presence lists and socket cleanup visit only the affected rooms.
- Cluster document sync now honors typed state vectors when computing missing updates. Coordinators can opt into Uint8Array relays and check held topics without encoding snapshots.
- An interest budget that defers a newly visible entity no longer hides another entity leaving the visible area.
- A gap in a replay buffer's live sequence now triggers a full snapshot on the open socket. Later edits wait for a consistent baseline. A live frame already included in a replay can no longer restore a deleted row.
- After a gap in live application sequence numbers, streams using `delta.fromSeq` request a fresh snapshot on reconnect. Sparse history returned by the application remains valid.
- An unused client argument can no longer hide a failed conversion or a missing field in a topic name. Simple concatenations, template literals and room substreams preserve literal names such as `NaN-killer`.

- The demo scaffolder installs extensions `0.6.0-next.65` for the pinned demo revision. This satisfies its alarm store contract and lets WebSocket clients connect.
- Replay streams reload on a change of live generation, including a change during the initial load. A replay backend without atomic reads can still use an independent application version when no generation was supplied.
- Built-in `piiRedact` now preserves dates and boxed scalars and sends the origin and path of HTTP(S) URL objects. It skips functions and custom `toJSON` methods. Use a custom projection for formatted values or sensitive paths. Field maps must have a plain or null prototype and can still be updated after declaration.
- Aggregate and derived observers receive a matching release when a registry change rolls back a duplicate subscription. Observer hook failures emit `stream.observer.failed`.
- Production builds can omit Svelte store tracking in applications that only call RPCs. Reading a connection store still enables reactive updates.
- Vite keeps the offline queue when a namespace re-export, template literal import or dynamic import in Svelte markup supplies the client configuration.
- On supported Svelte 5 runtimes, reading a detached `$derived` no longer keeps Realtime subscriptions open. This also covers combinations with ordinary Svelte stores and multiplayer roster views.
- Stable error IDs now include a clickable HTTPS link to the relevant guidance in build logs and RPC errors.
- Vite reloads keep a replacement hooks module's cleanup separate from the retiring module. With the Realtime plugin and adapter `0.6.0-next.99` or later, failed or superseded hooks release their pending resources at a later drain or server close.
- Kit 2 builds that select their SSR inputs late now include the live registry so a cold WebSocket RPC finds its handler.
- Busy streams compact compatible updates while waiting for a subscribe answer. If recovery exhausts three retries, the stream reports `OVERLOADED` and retains its last accepted state.
- With several worker threads (`CLUSTER_WORKERS`), every publish reaches the pages of all workers without an option, as in 0.5. In earlier prereleases a plain `ctx.publish` was refused after the handler had saved its data, or it ended the worker. Without a bus the workers cannot carry sequence numbers: a page that was offline then loads its `replay` or `delta.fromSeq` stream again, and each worker logs `publish.sequence.unrelayed` once. `{ seq: false }` is no longer needed. If two workers change the same value at the same moment, a page can keep the older one unless the stream has `rowVersion`; each worker logs `publish.order.unrelayed` once when it has such a stream. See [publishing across workers](docs/0.6-upgrade.md#publishing-across-workers).
- With several worker threads (`CLUSTER_WORKERS`), `live.doc`, `live.map` and `live.array` no longer lose edits: without `platform.crdt` no document opens, and the server log names the option. Each worker kept a copy of its own, so people on different workers saw different documents, and the last copy saved replaced the others. See [running across a cluster](docs/shared-documents.md#running-across-a-cluster).
- Guard-based circuit breakers keep caller refusals and peer timeouts neutral. Unexpected throws, service and internal failures, execution timeouts and the RPC deadline still count.
- Room presence, ownership and directory keys honor the extensions Redis client prefix when you pass that client as `platform.redis`. Raw clients keep their existing key behavior.
- Local observers and room enumeration filters receive the original publish data when a cluster bus provides `resolvePublishData`. The adapter keeps the same serialization behavior.
- Direct calls to ctx-only stream and channel imports now identify the store and show how to read it in the runtime error.
- A timed-out waiter on `live.lock` with `createDistributedLock` receives `LOCK_TIMEOUT`, including when the distributed lock supplies the wait limit.
- A call that waited for the in-process `live.lock()` now runs in its own `AsyncLocalStorage` context. It used to see the request of the call that held the lock before it, for example in traces and request logs.
- Closing a document during its initial sync cancels the pending mount even while the access guard is running. Repeated open and close cycles leave capacity for later mounts.
- The polling warning and guides now point to the room alarm option and `ctx.setAlarm()`. The guides also identify the context methods for signals and publish rate control.
- Vite builds with adapter `0.6.0-next.97` no longer warn about a missing `features` export. Streams keep the older source-gap fallback on that adapter.
- The testing reference now documents `TestClient.userData` and the `svelte-realtime/testing/client` import.
- `realtime({ bus })` now starts the cluster subscriber during initialization and stops it after the shutdown drain. Return or await `init(ctx)` in custom hooks. A failed activation rejects startup. Manual `setBus` users still manage activation and teardown.
- Shutdown, lazy registration, document persistence, scheduling, dynamic source and smooth callback failures now reach the operational event sink with private references. Existing error callbacks still run.
- `live.breaker` counts a stalled RPC once at its server deadline, even when the handler ignores `ctx.abortSignal`. A late result cannot reset the breaker or record another failure.
- Vite warns when a custom startup hook awaits setup before Realtime can enable strict subscriptions. Call `await hooks.init(ctx)` first or export `open` from the same hook set. If `init` runs after connections have opened without an earlier `init`, `open` or `subscribe` arm, Realtime logs `wire-subscribe.late-init` and asks the adapter to reconnect those that hold a topic no stream call accounts for, once, with close code `1001`.
- The Vite plugin recognizes unconditional `open` delegation after unpacking the context in the demo template. Conditional or delayed connection setup can still warn.
- Generated stream types check both topic and loader parameters, including extra loader arguments passed to `.load()`. A stream's `args` schema still determines the client input when present.
- Generated `$live` RPC and stream types now follow inferred returns, local and imported aliases, typed schema inputs and JSDoc. A stream value is typed as the client reads it, after paging, `transform` and `pipe.join`, and stays `any` where JSON or later events decide the shape. TypeScript can flag incorrect calls and property reads previously accepted as `any`.
- The Vite plugin now identifies default exports in live modules during SSR and client builds and shows how to use a named export and import. The per-room alarm examples use named streams.
- Server error handlers receive the registered export path for failed effects and derived recomputations in an optional third argument. Existing two-argument handlers continue to work.
- Vite dev and preview no longer warn about a deprecated alias resolver for the bare `svelte-realtime` import. The plugin preserves application aliases and the shared server registry.
- `live.validated` now types server handlers with the Standard Schema output and accepts raw schema input at the RPC boundary. Check explicit handler annotations against the parsed value and pass untransformed arguments when calling the RPC.
- `vite dev` on Vite 8 no longer stops with a parse error when the app imports an installed library with Svelte components. It did whenever the offline queue was left out, which is the default.
- The Vite dev server pre-bundles `svelte-realtime/hooks` alongside the installed client so a shared SvelteKit hook can load without an extra dependency discovery during hydration.
- Vite 7 SSR builds import only the registration hooks the app uses, eliminating unused import warnings from the generated registry.
- `invalidateOn` reloads the latest rows once more when matching changes arrive during a read, even if the read fails. Subscribers no longer need a later publication to see those changes.
- Generated room and multiplayer clients expose the streams and actions you declare. TypeScript checks action arguments and results for rooms defined in TypeScript. You can call a declared `presence` stream directly without a non-null assertion.
- Active streams now report `reconnecting` as soon as their connection drops. They retain the last data while waiting for the resubscribe response.
- Development builds warn once when the first argument of `LiveError(code, message)` looks like a message or a non-string value. Neither argument is logged.
- Wire `createMetrics()` from the Prometheus extension into `live.metrics()` under strict TypeScript. Gauge labels now match the strings Realtime supplies.
- Pass the adapter test server's platform to `_activateDerived`, `message`, `close` and `unsubscribe` without casting it to a production platform.
- Name a client export `empty` without colliding with the generated placeholder. Other modules still supply the placeholder store.
- `generateTypes()` warns with the resolved path when the live directory is missing. Existing empty directories remain valid.
- Generated TypeScript stream declarations keep errors on `store.error.current`. The value of `store.current` is the stream's data or `undefined` while loading.
- Set `NODE_DEBUG=svelte-realtime` to see why Vite omitted the offline queue. A missing live directory warns once per build. The minimal scaffold now creates `src/live` for the first module.
- Read `hasMore`, `cursor`, `canUndo` and `canRedo` directly in Svelte 5 templates and runes. Controls now update even when the displayed rows stay the same.
- TypeScript consumers can import the three server topic warning thresholds, `MAX_OPTIMISTIC_QUEUE_DEPTH`, `assert` and `getAssertionCounters` from the same entry points as JavaScript consumers.
- The example scaffold declares its shared counter public, so it starts without the missing-guard warning. The authentication reminder still applies.
- Import `DocView` from `svelte-realtime/doc` at runtime to check document handles and containers with `instanceof`. Obtain concrete views from a mounted document.
- Call `ctx.publish(event, data)` in typed room and multiplayer actions. The new `RoomActionContext` reflects the room topic supplied by the server.
- The [upgrade guide](docs/0.6-upgrade.md#upgrading-from-060-next93) covers server jobs, request IDs, stream retries and tabs left open across the update.
- Calling `createTestContext().batch()` without an argument now gives `VALIDATION`. Pass `[]` for an empty list, as in a real handler.
- A custom replay store that publishes a change of room owner during erasure must now [return a receipt](docs/0.6-upgrade.md#tenant-scoped-erasure). A missing or boolean reply cannot confirm storage and delivery.
- A logical publish now refuses the reserved `@s/` prefix. Use `ctx.shared.publish('news', event, data)` for a shared topic. An aggregate with `relayOutput: false` rejects replay because local output bypasses the buffer.
- Fix misspelled `merge` values before starting the server. Streams, channels, derived streams, rooms and multiplayer rooms now reject unknown strategies at declaration. Derived streams using `crud` send recomputed rows as a `refreshed` snapshot, including an empty array after the last row disappears.
- `live.rateLimit` rejects unknown options and invalid rules at declaration. Both per-handler and registry rules require positive finite numbers for `points` and `window` (milliseconds).
- Scaffold verification now names the fixture install command when dependencies are missing.
- The scaffolder reports unknown options and lists the supported flags before creating any files.
- Client timeout errors show milliseconds below one second and preserve fractional seconds for longer budgets. A multi-call batch can time out after 90 seconds without being mistaken for device sleep.
- Invalid arguments to `live`, `live.stream`, `live.breaker` and the test environment's `register` now identify the argument and its expected form.
- `live.validated` rejects an unrecognized schema or missing handler at declaration. Asynchronous validators and malformed legacy results cannot pass unchecked input to a handler or circuit breaker.
- A retry of a partial aggregate reset preserves the windows that already reset successfully.
- `live.forget` reads `cascade.crdt` once, including document names supplied by a class getter or a non-enumerable property.
- The lockfile check reports missing dependencies even when npm runs the suite with `--silent`.
- The declaration error for a `live.flag` topic that starts with `__` or `@t/` names `live.flag` instead of `live.stream`.
- The [pnpm steps](docs/compatibility.md) say that `uWebSockets.js` belongs into the `package.json` of the app, not the one of the workspace root. `pnpm deploy` copies only what the app declares, and the copied server did not start.
- [Outbound webhooks](docs/outbound-webhooks.md#cluster-delivery-and-retries) no longer promise at-least-once delivery. With a leader, webhooks for events published while no server leads are not sent, for 20 to 40 seconds after a crash of the leader with the default lease. The server that takes over now logs `webhook.leader.taken-over`.
- [Smoothed entities](docs/smoothed-entities.md#draw-dice-and-loot-on-the-server) say that a page knows the numbers of `ctx.rng` before it sends a command, and that a changed page can pick them. If your `apply` draws dice, loot or damage with it, move the draw to `onTick`, `onHit` or a `live()` function on the server.
- The [hit detection example](docs/smoothed-entities.md#hit-detection) now uses `wire.command.unpack` to accept only a shot angle from the page. It drops damage commands from the page while `onHit` still deals damage on the server.
- [Graceful shutdown](docs/graceful-shutdown.md) says to start the server with `node build` instead of `npm start`, and how long `docker stop` and PM2 have to wait. Otherwise the shutdown is cut off.
- [Postgres NOTIFY](docs/postgres-notify.md#after-a-lost-connection) says which streams load again after a lost connection, when to pass `gapTopics`, and that a start waits for a database that does not answer yet.
- [Delta sync](docs/delta-sync.md#more-topics-than-the-buffer-holds) names the 100 topics that a replay buffer holds by default, what happens beyond that, and how to raise `maxTopics`.
- [Multiplayer selections](docs/multiplayer.md#selections) say how a caret and a range given backwards behave with `selections: 'crdt'`. With `svelte-adapter-uws` later than 0.6.0-next.99 a caret no longer turns into a selection of the text that others type there.
- [Failure modes](docs/failure-modes.md#send-buffer-overflow) say what happens to a page that reads too slowly. With `svelte-adapter-uws` later than 0.6.0-next.99 its streams load again. Before, it kept old rows.
- [Smoothed entities](docs/smoothed-entities.md#set-a-rewind-limit) say how late a view draws the others with `broadcastHz`, and that `maxRewindMs` has to be above that. In development, `live.smooth()` warns when it is not. With `svelte-adapter-uws` later than 0.6.0-next.99 the views of players who move keep that delay too. They used a shorter one, and the others jumped. For a shorter delay, set `interpolationMs`.
- In a `live.smooth()` room with `interest` on several servers, visitors on a server that does not run the room get every update. They got about 12 of 20 a second, late by up to a tick, and shots of players who moved missed. After the last movement the exact position of far entities now takes one and a half broadcast intervals instead of one.
- `npx svelte-realtime my-app --template demo` works with pnpm 11 and later. The install ended with `ERR_PNPM_IGNORED_BUILDS`, because `esbuild` was not allowed to run its build script.

## [0.6.0-next.93] - 2026-12-11

<!-- consumer-release-summary:start -->
### Consumer summary

- **Added: smooth tick health.** A smooth room can now expose how far its simulation is behind, how fast it has been ticking, and how much catch-up work it discarded, while worker metrics count missed deadlines and backoffs without creating a separate series for each room.
  - **Affects:** Applications running authoritative `live.smooth()` simulations.
  - **Action:** Read `world.tickHealth()` in `onTick` or enable `live.metrics()` for worker totals.
  - **Requires:** A server from this release.
  - **Compatibility:** Additive.
  - **Detail:** [Added engineering detail](#added).

- **Added: connection identity key.** Application code can now use the same normalized user key or per-socket guest key that identifies an entity in `live.smooth()`, so a guard, stream filter, RPC handler and WebSocket close hook can look up the same entry in a player-state map.
  - **Affects:** Applications that keep state per player.
  - **Action:** Import `getIdentityKey` from `svelte-realtime/server` and pass the handler context or socket.
  - **Requires:** A server from this release.
  - **Compatibility:** Additive.
  - **Detail:** [Added engineering detail](#added).
- **Added: tenant-scoped wire batches.** A server handler can now publish a group of events to its connection's logical topics with the adapter's wire batching and optional compression, while honoring every stream declaration (replay, transform, redaction, invalidation, staleness, volatility, and coalescing), atomic collection inside `ctx.batch(fn)`, and strict array/iterable input checks.
  - **Affects:** Server handlers that publish several events together.
  - **Action:** Call `ctx.publishBatched(messages, options)` with logical topic names.
  - **Requires:** This release and an adapter platform with `publishBatched` for wire batching.
  - **Compatibility:** Additive. Existing batch and collector calls retain their behavior.
  - **Detail:** [Added engineering detail](#added).
- **Added: application subscription hooks in tests.** Applications can pass their WebSocket hook exports to `createTestEnv({ hooks })` to check which stream subscriptions a user receives, verify which topic their gate passes to a plugin, and catch missing tenant hook exports before starting a WebSocket server.
  - **Affects:** Application test suites using `svelte-realtime/testing`.
  - **Action:** Pass the application's hook exports to exercise its subscription policy.
  - **Requires:** This version of the testing helpers.
  - **Compatibility:** The option is additive. Existing calls keep the built-in tenant guard, and the test socket's `ws.subscribe` now throws after `disconnect()` so an in-flight subscribe answers `CONNECTION_CLOSED` without running its loader.
  - **Detail:** [Added engineering detail](#added).
- **Added: outbound webhook admission.** Applications can now limit first attempts to each webhook destination with a synchronous or asynchronous admission gate, see refusals recorded separately from delivery failures, and keep a refused event in a dead-letter store for replay when the destination has capacity to accept another request.
  - **Affects:** Applications configuring outbound webhooks.
  - **Action:** Set `webhooks.admission` to `true` for the built-in gate or supply a gate with `take(destination)`. Enable a dead-letter store to keep refused events.
  - **Requires:** The server from this release and its supported adapter.
  - **Compatibility:** Opt-in. The default keeps sending without an admission gate.
  - **Detail:** [Added engineering detail](#added).
- **Added: dead-letter page continuation.** The built-in dead-letter store reads its queue in bounded pages through `page()`, returning records newest first with an opaque continuation that stays valid while records are added, removed or expire, so an operator tool can walk a large queue without loading it whole.
  - **Affects:** Applications and operator tools that list dead-lettered webhook events, and authors of custom dead-letter stores.
  - **Action:** None; call `store.page()` and continue while `next` is not null instead of raising a `list()` limit.
  - **Requires:** Nothing beyond this release for the built-in store; a durable store needs a release that implements `page`.
  - **Compatibility:** Additive; `page` is optional on `DeadLetterStore`, and `list()` and replay read as before.
  - **Detail:** [Added engineering detail](#added).
- **Changed: cell-scoped smooth events and single wire pack per tick.** Under `live.smooth({ interest: { cells: true } })`, non-global `ctx.emitEvent()` calls now publish to the spatial cell topic resolved from `opts.pos`, `opts.entity`, or the emitting entity's cell instead of the room-wide topic, and `wire.state.pack()` now runs once per distinct state per tick across updates and acknowledgements.
  - **Affects:** Applications using `live.smooth()` with `interest: { cells: true }` or `wire.state`.
  - **Action:** Pass `{ global: true }` on `ctx.emitEvent()` for events that must reach every subscriber in the room regardless of cell position, or `{ pos }` / `{ entity }` to override the emitting entity's cell. Rebuild generated client modules so `SmoothEntity` receives cell-scoped events.
  - **Requires:** A server and generated client from this release.
  - **Compatibility:** Topics without `interest.cells` keep room-wide event broadcasts unchanged; `global: true` preserves room-wide delivery in cells mode, and `toAuthor: true` still reaches an author outside the event's cell.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: offline queue bundled when needed.** The Vite plugin leaves queueing and replay out of browser development and production bundles when it can scan the application and its dependencies and establish that offline options are absent, reducing the browser download while preserving the runtime configuration API.
  - **Affects:** Browser bundles using the Vite plugin.
  - **Action:** Keep using `configure({ offline })`. For options injected by build plugins or custom entry points, set `realtime({ offline: true })` in Vite.
  - **Requires:** The Vite plugin from this release.
  - **Compatibility:** Direct imports keep the queue. Whenever a bundle omits the queue, attempting `configure({ offline })` rejects before applying the options in that call.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: shared generations for clustered reset aggregates.** Applications that reset aggregates now receive a startup error when the runtime recognizes a cluster without a shared generation store, and a production warning when they use local generations in a deployment whose worker topology cannot be detected.
  - **Affects:** Applications using `live.aggregate(..., { forget: 'reset' })`.
  - **Action:** Configure the same `aggregateGenerationStore` on every worker before using reset aggregates.
  - **Requires:** A store that implements the [aggregate generation contract](docs/aggregate-generations.md).
  - **Compatibility:** Stand-alone workers can continue with local generations. Cluster configuration now requires the shared store.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: dead-letter admin listing.** The admin route that lists a topic's dead-lettered events now answers one bounded page with a `next` continuation when the store pages, which the built-in store does, so a single request can no longer pull an unbounded listing and a tool walks the queue by following `next`.
  - **Affects:** Operator tools and scripts that call the dead-letter listing route of the admin plane.
  - **Action:** Request at most 1000 records per call and follow `next` while it is a string; send `limit` as a plain integer.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** For a store with `page`, a `limit` outside 1 to 1000 or one that is not a plain integer now answers 400 instead of being applied or replaced by the default; a store without `page` answers as before.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: circuit breakers around authorization.** `live.breaker(options, fn)` throws `REALTIME-ERR-BREAKER-AROUND-SCOPED` at declaration when `fn` has a `live.scoped` layer, because wrappers run in the order they are declared: a predicate inside a breaker ran after it, so a refused caller counted as a breaker failure and got the fallback once the breaker opened.
  - **Affects:** Applications that wrap a `live.scoped` function, or a stream or another wrapper that contains one, in `live.breaker`.
  - **Action:** Put the predicate outside the breaker: `live.scoped(predicate, live.breaker(options, fn))`.
  - **Requires:** A server from this release.
  - **Compatibility:** Breaking for that composition only: its module throws `VALIDATION` when it loads until the two wrappers are swapped; every other `live.breaker` declaration is unchanged.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: nested streams refused as stream loaders.** Passing a realtime export or lazy wrapper into `live.stream()`, `live.derived()`, `live.room({ init })`, or `live.multiplayer({ init })` now throws `REALTIME-ERR-NESTED-STREAM-LOADER` at declaration, so the outer stream cannot overwrite the inner declaration's access checks and expose its data.
  - **Affects:** Applications using a stream, channel, derived, flag, aggregate, room, multiplayer, document, map, array, smooth export or lazy wrapper as a loader or compute function.
  - **Action:** Pass the underlying loader function directly and compose subscribe-time access predicates with `live.scoped()` or the stream's `access` option.
  - **Requires:** A server from this release.
  - **Compatibility:** Breaking for that nested composition only: the module throws `VALIDATION` when it loads until the inner stream is replaced with its loader; all other stream declarations are unchanged.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: scoped predicates must lead stream loaders.** `live.stream()` now folds only leading `live.scoped()` layers into its subscribe filter and throws `REALTIME-ERR-SCOPED-BELOW-WRAPPER` at declaration when `live.scoped()` sits below another wrapper, including `live.gate()` and `pipe()`, so subscribe-time checks preserve wrapper order without skipping the wrapper a developer placed before the scoped predicate.
  - **Affects:** Applications passing a stream loader with `live.scoped()` below another wrapper.
  - **Action:** Move `live.scoped()` outermost, or validate arguments with `live.stream(topic, live.scoped(predicate, loader), { args: schema })` when the predicate needs parsed input.
  - **Requires:** A server from this release.
  - **Compatibility:** Breaking for that stream-loader composition only: its module throws `VALIDATION` on load until reordered; plain RPCs keep evaluating every wrapper in declared order.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: topic factories take ctx first.** A topic factory is always called with ctx as its first argument, so a client can no longer pick, by the number or kind of arguments it sends, whether its own value lands in the ctx slot and names another user's topic.
  - **Affects:** Applications whose topic factory omits ctx (such as a single id parameter, a lone destructured payload parameter, or a numeric coercion of the first parameter) or takes one ctx parameter not named `ctx` (such as a renamed alias `c` or a destructured `{ user }` parameter).
  - **Action:** Declare ctx as the first parameter before client arguments, and read single-parameter ctx-only stream or channel exports directly as stores (`inbox.current`) instead of calling them as factories (`inbox()`).
  - **Requires:** A server and a Vite plugin from this release.
  - **Compatibility:** Breaking for factories without ctx and single-parameter non-ctx-named factories: returning ctx or resolving an `[object Object]`, `undefined`, or `NaN` topic segment without matching client input is refused with `INTERNAL_ERROR` in production too (reporting `REALTIME-ERR-TOPIC-FACTORY-CTX` once per declaration), and single-parameter exports with a renamed or destructured ctx parameter now generate a plain store rather than a callable factory (type error in TypeScript, runtime `TypeError` in JavaScript when called as `inbox()`).
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: documented cluster push keys.** The push guide spells out how to register and address the same string key on every worker, use globally unique or tenant-encoded user and session ids, and select the extension registry mode that accepts those keys for `live.push()` and `live.notify()`.
  - **Affects:** Applications using push or notify with tenants or a cluster connection registry.
  - **Action:** Match the keys at registration and delivery. Configure the extension remote registry with `identify` and optional `sessionIdentify`.
  - **Requires:** A string-key remote registry for cluster routing.
  - **Compatibility:** Documentation clarification. Existing string routes keep their behavior.
  - **Detail:** [Changed engineering detail](#changed).

- **Fixed: stale retained topic frames on fresh stream attach.** A new or replaced stream instance attaching to a shared topic store now ignores the store's synchronous initial emission of an earlier live frame instead of buffering and replaying it over the fresh server snapshot, while genuine live updates arriving during snapshot loading still buffer and apply in order.
  - **Affects:** Applications with sibling streams or dynamic-argument streams sharing a wire topic, and callers attaching additional `onSignal()` listeners.
  - **Action:** None.
  - **Requires:** A client from this release.
  - **Compatibility:** Unchanged API; incremental resumes still react once to an unseen cached source-gap notice, and `onSignal()` ignores previously delivered signals when new listeners attach.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: checked stream replay cursors.** A numbered live frame still updates the stream at once; one carrying the next sequence number continues the confirmed replay generation, which the server checks on resume, and any other number makes the next subscribe take a full snapshot, so a delayed or reordered update does not set the resume position.
  - **Affects:** Applications using `replay: true` and replay-enabled stream declarations.
  - **Action:** Deploy the current client and use a backend with atomic `replay.read()` for incremental recovery.
  - **Requires:** A client and server from this release for checked cursors.
  - **Compatibility:** Old clients and legacy stores take snapshots. Trimmed history and unverified live sequences also trigger a snapshot, including for `merge: 'set'`; a shared flag can reload its latest buffered value.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: caller refusals no longer trip circuit breakers.** `live.breaker` now validates directly nested schemas before admission and treats caller disconnects, configured quota refusals, and other caller-caused errors as neutral on a healthy guard breaker, so other connections can keep using the guarded operation after one caller reaches its quota.
  - **Affects:** Servers using `live.breaker()` around RPC handlers or stream loaders.
  - **Action:** None. If your breaker exposes a release function from `guard()`, a refused recovery probe returns its slot without a verdict.
  - **Requires:** A server from this release.
  - **Compatibility:** Directly nested invalid input rejects with `VALIDATION` before `guard()`, `isOpen()`, or a fallback. Exhausted quota buckets are neutral with default, explicit, or shared keys. Bucket-table capacity, application-thrown `RATE_LIMITED`, and dependency failures still count. A dependency can wrap a caller disconnect without charging a failure. Legacy `isOpen()` breakers and guards without release that cannot confirm health still record failures.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: stacked stream gates all run.** A stream checks each gate after authorization, including gates below leading `live.scoped` loader wrappers and gates in a room or multiplayer `init`, so the first refusal stops the server from joining the socket to the topic, calling the loader, or reading replay data for that subscriber.
  - **Affects:** Applications using `live.gate()` in a wrapper chain or loader.
  - **Action:** Use `live.scoped()` for RPC authorization and use a room's `guard` for its actions and subsidiary streams.
  - **Requires:** A server from this release.
  - **Compatibility:** Gates short-circuit from outermost to innermost. Registering a gated loader as a plain RPC throws `VALIDATION`.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: smooth tick survives a throwing callback.** Smooth rooms now report throwing tick callbacks and still deliver committed output, and a subscriber can join while a peer's state fails to pack because the server omits that peer from the roster and keeps the remaining entities available for synchronization.
  - **Affects:** Applications that declare `live.smooth()`, single-process and clustered.
  - **Action:** None; validate command shapes in `apply` and `onMissing`, return the state unchanged for values they cannot use, and install `onError` to receive every failure.
  - **Requires:** A server from this release.
  - **Compatibility:** Fixed behavior; a failing entity's queued commands are discarded instead of kept for a retry, pending `applyTo` injections for that entity wait out the backoff after dropping only the failing entry, and command entries that are not objects with a non-negative integer `id` are dropped on arrival.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: cluster bus fan-out and idle sliding-window churn for aggregates.** Aggregates relay computed values by default so workers that subscribe only to the output still receive updates, offer local output for deployments where all serving workers fold the same source history, and suppress sliding-window publishes when expiring a bucket leaves the computed value unchanged.
  - **Affects:** Multi-replica deployments using `live.aggregate()` (single-state or windowed) with a cluster bus, and all applications using sliding windows.
  - **Action:** Set `relayOutput: false` only for aggregates with equivalent state and complete source history on every serving worker.
  - **Requires:** The server from this release.
  - **Compatibility:** Existing relay behavior remains the default. Unchanged slides no longer send a repeat update.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: stream refreshes after server publications.** Accepted context and exported publications, batch members, inbound webhooks, and cron return-value publications now refresh streams watching the topic on the publishing worker, including when the source topic has no subscribers and several of the stream's patterns match the same change.
  - **Affects:** Streams using `invalidateOn` for application publications.
  - **Action:** Use the same topic pattern for publications inside and outside live handlers.
  - **Requires:** This server release.
  - **Compatibility:** Existing subscriptions and publication return values are preserved.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: client dependency resolution in development.** A browser dependency that imports the bare package name can now be optimized with Vite, including when a project maps the public server entry to a test replacement, so a client test and its dependencies can use the same configured module.
  - **Affects:** Projects whose client dependency graph includes the bare `svelte-realtime` specifier, including jsdom tests with a server-entry alias.
  - **Action:** None.
  - **Requires:** The Vite plugin from this release.
  - **Compatibility:** Existing application aliases have priority and development SSR continues to share the native server registry.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: smooth join announcements during cluster sync.** When a client joins through a non-owner worker, other clients see its arrival and the joining socket receives its own entity just once in the sync reply, even if the corresponding announcement reaches the worker before that reply finishes.
  - **Affects:** Clustered `live.smooth` topics using broadcast updates with echo suppression.
  - **Action:** None.
  - **Requires:** The server from this release.
  - **Compatibility:** Works with both supported smooth coordinator contracts.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: conflicting development SSR settings.** The Vite plugin now warns when the all-external SSR setting and a matching noExternal rule let Vite load a second server registry, a configuration that can make a registered live function appear missing when the development server handles a request.
  - **Affects:** Projects using the Vite plugin with `ssr.external: true` and a matching `ssr.noExternal` package name, glob, regular expression or blanket rule.
  - **Action:** Remove the matching rule or explicitly list `svelte-realtime/server` and any other required entries in `ssr.external`.
  - **Requires:** The Vite plugin from this release.
  - **Compatibility:** The warning preserves the configured externalization policy.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: smooth ownership after a concurrent demotion.** When a smooth room sync acquires a coordinator lease after its server has already lost ownership, the server now releases that grant so another server can take over and resume ticks for connected clients without waiting for the abandoned lease to expire.
  - **Affects:** Clustered applications using `live.smooth`.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Both epoch-fenced and older boolean coordinators keep their existing method signatures.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: manual optimistic rollback.** A rollback returned by `stream.optimistic()` now removes the local change while keeping server updates that arrived during the request across `crud`, `latest`, `set`, `presence`, and `cursor` streams, without reviving evicted rows or leaving dropped handles on the tracked merge path.
  - **Affects:** Applications using manual optimistic updates on any stream merge mode.
  - **Action:** Keep the returned function and call it when the operation fails.
  - **Requires:** The client runtime from this release.
  - **Compatibility:** The call signature and rollback function stay the same; whole-list `refreshed`/`set` edits roll back while retaining later server events, and evicted server rows stay excluded after rollback.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: server reports for deployment faults.** When a document, smooth stream or tenant publish requires a server capability missing from the deployment, operators now receive one diagnostic for each distinct configuration cause with the same actionable explanation the caller receives, so repeated requests keep the log readable.
  - **Affects:** Operators serving documents, smooth streams or tenant-scoped publishes.
  - **Action:** Follow the capability or initialization instruction in the diagnostic.
  - **Requires:** A server from this release.
  - **Compatibility:** Existing RPC error codes and messages are preserved.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: live handlers after a development reload.** A SvelteKit development server that exports the realtime shutdown hook can serve RPCs and server loads after Vite replaces its handlers, including when it omits the initialization hook and first sees the new platform on a request, while the retiring platform keeps its original drain result.
  - **Affects:** Applications exporting `realtime().shutdown` with Vite development reloads.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Production retains its process-wide shutdown gate.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: scheduled work during live module changes.** Existing cron jobs keep firing when a developer adds or removes an unrelated live module in Vite, including when a request arrives while the server is rebuilding its registry and reaches the application before the new scheduled declarations have finished loading.
  - **Affects:** Development servers using `live.cron`.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Existing schedules and handler signatures continue to work.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: exact-topic admission shares.** Configurable limits for each worker, tenant, and principal keep a single caller from filling the dynamic replay or redaction registry, while failed subscriptions return their reservations and previously admitted topics retain their metadata so the publisher can replay and redact between connections.
  - **Affects:** Applications using dynamic replay or redaction topics without declaration-time coverage.
  - **Action:** Prefer static or pattern coverage, or set `realtime({ topicMetadata })` for the expected number of distinct names.
  - **Requires:** A server from this release.
  - **Compatibility:** New exact names can receive `OVERLOADED`. Anonymous callers in a tenant share one principal limit.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: waiting for a stream snapshot.** A browser stream now limits the live frames it keeps while its subscription is loading and asks for a fresh snapshot if that limit is exceeded, so a slow initial load or reconnect can recover the current server state with bounded buffering.
  - **Affects:** Streams receiving live events before their initial load or resume completes.
  - **Action:** None.
  - **Requires:** A client from this release.
  - **Compatibility:** Ephemeral channels resume future events. Loader-backed streams recover their server snapshot.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: wrapped stream subscriptions.** A stream wrapped in `live.gate`, `live.scoped`, `pipe`, or `live.breaker` now reloads when its declared sources change, follows its admission class under pressure, and coalesces updates by its configured key, while wrapped flags can start with the latest replayed value.
  - **Affects:** Applications using wrappers around streams with invalidation, admission, coalescing or flag replay.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Wrappers now apply the same dispatch policies as the underlying stream.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: room alarm deadlines.** One clock check per worker retimes pending alarms after wall-clock steps, including alarms scheduled while the clock is set back, and timer and recovery paths wait for the wall deadline and preserve the time they observed it before claiming the alarm.
  - **Affects:** Applications using `ctx.setAlarm(at)` or reading `ctx.alarm.firedAt`.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** The scheduled deadline is the earliest reported fire time. Existing late-alarm and recovery policies still apply.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: scoped stream and channel subscribes.** `live.scoped(predicate, stream)`, `live.scoped(predicate, live.channel(...))` and `live.stream(topic, live.scoped(predicate, loader))` run the predicate before the socket joins the topic, so a connection the predicate refuses no longer receives a channel's publishes, a replay-buffer resume, a `delta` diff or a `delta.fromSeq` answer.
  - **Affects:** Applications that wrap a `live.stream`, a `live.channel` or a stream loader in `live.scoped`.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Fixed behavior; a subscribe the predicate refuses, which a scoped channel, replay, delta or `fromSeq` answer used to admit, answers `UNAUTHENTICATED` or `FORBIDDEN` without a subscription, and a subscribe refusal no longer reaches the stream's `onError`.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: static replay topic retention.** Workers that publish or subscribe to a static replay stream now reuse the application's one logical topic registration for every tenant, so the registry stays the same size as tenants come and go while each tenant's events still reach its own replay buffer.
  - **Affects:** Workers serving many tenants with static replay streams.
  - **Action:** None.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Buffered events and sequence numbers keep their tenant-scoped wire topics.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: combined values from ordinary Svelte stores.** Reading `combine(...).current` before the first subscription or after the last subscriber leaves now gives the latest value of each ordinary Svelte input, so a view that combines writable stores picks up changes made while it was closed and can include a realtime stream without opening a wire subscription.
  - **Affects:** Applications combining foreign Svelte stores with `combine()`.
  - **Action:** None.
  - **Requires:** A client from this release.
  - **Compatibility:** Detached reads briefly subscribe to ordinary inputs. Realtime streams keep their cached reads.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: alarm store upgrade guidance.** When `configureAlarm` rejects an incompatible store, it emits `alarm.store.incompatible`, identifies non-object inputs (such as an uncalled store factory), names the exact missing runtime or operator-contract methods, and appends the minimum compatible Redis and PostgreSQL store release only for legacy store shapes.
  - **Affects:** Applications configuring a Redis, PostgreSQL or custom alarm store.
  - **Action:** Call store factories before passing them, implement any missing methods named in the error, or upgrade a legacy extensions alarm store to the minimum release named in [the error reference](docs/errors.md#realtime-err-alarm-store-contract) and [durable alarm migration](docs/durable-alarms.md#migration).
  - **Requires:** A server from this release.
  - **Compatibility:** Existing compatible stores keep their current behavior.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: bounded browser event queue.** Browser streams now keep a pending display as live events arrive and publish once per animation frame, so a page can keep following changes when rendering is suspended, including cursor streams that process short bursts together and switch to immediate merging when the burst fills or rendering falls behind.
  - **Affects:** Browser applications with live streams, especially pages left open in a background tab, and any client of streams published with `jitterMs`.
  - **Action:** None; an ordinary burst still publishes once per animation frame.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** `optimistic()` now shows its change at once in the browser as it does in Node, and a frame applies every event it received instead of skipping one that a later event for the same key was meant to replace.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: rate limits and idempotency inside wrappers.** A `live.rateLimit` below `live.validated`, `live.breaker` or another wrapper charges each call it admits once after the `live.rateLimits` registry refunds the pre-charge, and rate-limit and idempotency state inside a breaker stays scoped to each RPC path so calls cannot share another path's cached result.
  - **Affects:** Applications that use `live.rateLimits` with a `live.rateLimit` inside another wrapper, or a `live.rateLimit` or `live.idempotent` inside `live.breaker`.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Fixed behavior; such a handler is limited by its own limiter only, not also by the registry default, and an idempotency key recorded inside a breaker before the upgrade is not found after it.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: pre-existing tenant topic memberships.** A tenant-scoped stream, document or smooth subscribe now trusts an already-held topic membership only when this socket's membership passed the subscribe hooks returned by `realtime()`, so a topic admitted earlier through an overriding hook or direct socket call is refused with `TENANT_GUARD_REQUIRED` and unsubscribed before the loader runs.
  - **Affects:** Multi-tenant applications migrating from a direct `subscribe` hook to `realtime({ subscribe })`, or subscribing sockets outside the realtime hooks.
  - **Action:** Export `subscribe` and `subscribeBatch` from `realtime()` and pass your own gate as `realtime({ subscribe, subscribeBatch })`.
  - **Requires:** A server from this release.
  - **Compatibility:** Memberships admitted through the `realtime()` hooks stay reusable by later streams on the same socket; memberships admitted outside them are refused and removed.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: tenant-scoped CRDT erasure cascades.** With `tenantId` specified, `live.forget()` prepends that tenant to the full logical document name, including names that start with `@t/`, and existing pending jobs preserve those logical names when they resume the durable store step in the same scope.
  - **Affects:** Multi-tenant applications using `live.forget()` with `cascade: { crdt }`.
  - **Action:** Pass the original logical names in `cascade.crdt` alongside `tenantId`. Use the tenant-qualified key when deleting a tenant document from persistence.
  - **Requires:** A server from this release.
  - **Compatibility:** Stored scoped jobs retain their logical names and resume. Unscoped jobs with `@t/` names report `INVALID_REQUEST` and stay listed.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: anonymous idempotency key isolation.** Client-supplied envelope `idempotencyKey` values now reject ASCII control characters (`0x00`-`0x1F` and `0x7F`) with `INVALID_REQUEST`, anonymous callers use a separate colon-prefixed key segment distinct from authenticated user hashes and safe for PostgreSQL `TEXT` stores, and unstamped idempotent wrappers always carry an `rpc:` namespace so unscoped calls can never collide with tenanted slots.
  - **Affects:** Applications exposing `live.idempotent` RPCs reachable by both anonymous and authenticated callers.
  - **Action:** None; client-generated UUIDs and printable keys are unchanged.
  - **Requires:** A server from this release.
  - **Compatibility:** Envelope `idempotencyKey` values containing ASCII control characters now answer `INVALID_REQUEST`, and existing cached anonymous entries cold-miss once under the new prefix.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: inbound webhook redaction, transforms, and replay.** Inbound `live.webhook` handlers now apply any registered stream `transform` projection, `piiRedact` redaction rule, and replay-buffer capture before publishing events onto a topic, matching top-level `publish()`, so sensitive fields are never leaked onto the wire, failed redactors drop cleanly, and resuming clients receive webhook updates.
  - **Affects:** Applications ingesting events with `live.webhook()` into streams that use `piiRedact`, `transform`, or `replay`.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Topics without `piiRedact`, `transform`, or `replay` keep the existing direct unsequenced publish path; failed redactors answer HTTP 200 and drop the wire publish.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: stream authorization before gates and derived topic tracking.** Stream access checks (`access`, `live.scoped`, room `guard`) now run before `live.gate()` predicates and before topic resolution on both WebSocket subscribes and `.load()`, and dispatch resolves dynamic `live.derived()` topics without recording per-topic argument history, so a refused subscribe leaves no dynamic derived state and receives the authorization error.
  - **Affects:** Applications combining `live.gate()` with `live.scoped()` or stream `access`, or exposing dynamic `live.derived()` streams to untrusted clients.
  - **Action:** Handle authorization errors separately from a closed gate that answers with `data: null`.
  - **Requires:** A server from this release.
  - **Compatibility:** Callers refused by `live.scoped()` or `access` now receive `UNAUTHENTICATED` or `FORBIDDEN` before `live.gate()` runs, instead of `{ data: null, gated: true }`.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: pre-subscribe authorization on derived streams, rooms, flags, and aggregates.** `live.derived()`, `live.room({ init })`, and `live.multiplayer({ init })` now fold leading `live.scoped()` layers of their handed function into the subscribe filter before wire subscription or derived activation, and `live.scoped()` around `live.flag()` or `live.aggregate()` (single-state and windowed) preserves their metadata and gates every subscribe before joining.
  - **Affects:** Applications guarding `live.derived()`, `live.room()`, `live.multiplayer()`, `live.flag()`, or `live.aggregate()` with `live.scoped()`.
  - **Action:** Move `live.scoped()` outermost if declaration throws `REALTIME-ERR-SCOPED-BELOW-WRAPPER`.
  - **Requires:** A server from this release.
  - **Compatibility:** Refused subscribers to a scoped `live.derived()` no longer join the wire topic, receive an attach frame, or trigger dynamic derived activation before rollback; admitted subscribers evaluate the predicate once per subscribe.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: registry rate limits across binary RPCs and uploads.** `live.rateLimits()` now enforces its default and override rules on `0x00` binary RPC frames and `0x01` streaming upload starts in addition to JSON RPCs and binary smooth commands, charging each call or upload start once while continuing to skip handlers that declare their own `live.rateLimit()`.
  - **Affects:** Applications using `live.rateLimits()` alongside `live.binary()` or `live.upload()` endpoints.
  - **Action:** Add high-volume binary or upload paths to `overrides` or `exempt` if the default budget is too tight.
  - **Requires:** A server from this release.
  - **Compatibility:** Binary RPCs and upload starts that exceed the configured registry rule now answer `RATE_LIMITED` with `retryAfter`; stream subscribes remain outside `live.rateLimits()`.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: binary smooth command authorization.** Binary commands run only a registered smooth command handler under the fixed policy installed by the server's `open` hook, including its platform transform, `beforeExecute` and `onError`, while generated views use JSON by default and can enable binary for a fixed hook configuration.
  - **Affects:** Applications that declare a `live.smooth()` export and gate calls in `beforeExecute`, `onError` or a `createMessage` platform transform.
  - **Action:** To enable binary, export `open` and `message` from `realtime()` and pass `binaryCommands: true` to `smooth(...)`. Pass `createMessage(options)` to `realtime({ message })` for a custom policy.
  - **Requires:** A server from this release.
  - **Compatibility:** Generated views preserve command delivery on JSON with hand-written hooks and older servers. Reconnect after reloading development hooks to use the replacement binary policy.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: room hooks arm the subscribe gate.** A `hooks.ws.js` exporting a room's `.hooks`, or routing frames through `handleRpc`, now arms the adapter's strict wire-subscribe authorization at `init`, `open`, `subscribe`, `subscribeBatch` or the first frame a message hook handles, after which a raw subscribe frame for a room topic from a refused client is denied.
  - **Affects:** Applications that export a room's `.hooks` from `hooks.ws.js`, omit `init` from `realtime()`, or call `handleRpc` from their own message hook.
  - **Action:** Export `init`, `open` and `shutdown` from `realtime()` or `board.hooks`; hand-written unit test mocks passed to `handleRpc`, `message`, `pushHooks.open` or `subscribe` must return `'strict'` from `authorizeWireSubscribe()`, use `createTestEnv`, or opt out with `realtime({ authorizeWireSubscribe: false })`.
  - **Requires:** A server from this release and a `svelte-adapter-uws` with `platform.authorizeWireSubscribe`.
  - **Compatibility:** Connection hooks (`open`, `subscribe`, `subscribeBatch`, `message`, `createMessage`, `handleRpc`) now fail closed with WebSocket code `1011` and log `wire-subscribe.unavailable` once per unconfirmable platform owner or socket when strict mode cannot be confirmed on an unarmed socket; sockets armed in `open` or `subscribe` pass custom `handleRpc` seams without closing; `board.hooks` now carries `init`, `open`, `subscribe`, `subscribeBatch` and `shutdown` as one frozen object shared by every room.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: tenant namespace isolation across documents and rooms.** An unscoped (null-tenant) connection can no longer reach another tenant's `@t/` topic through a pass-through topic factory on `live.doc`, `live.smooth`, `live.room`, `live.multiplayer` or dynamic `live.derived`, matching the refusal already enforced on streams and `ctx.publish`.
  - **Affects:** Applications using a client-influenced topic or source factory on `live.doc`, `live.smooth`, `live.room`, `live.multiplayer` or dynamic `live.derived`, including applications without a tenant resolver.
  - **Action:** None.
  - **Requires:** A server from this release.
  - **Compatibility:** Unscoped connections can continue to use ordinary topics. An unscoped connection resolving a `@t/` name gets `INVALID_REQUEST`, including on a server with no tenant resolver. Scoped logical topics can contain `@t/` because the enclosing scope qualifies the whole name. Dynamic derived sources must be strings and cannot start with `__` in any scope.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: smaller browser bundles for rune subpaths.** Applications that load `svelte-realtime/multiplayer`, `svelte-realtime/doc`, or `svelte-realtime/smooth` on their own ship less JavaScript because each subpath imports its required helper directly, and a standalone multiplayer entry ships only the room runtime, color helper, and RPC error support.
  - **Affects:** Svelte 5 applications using multiplayer, document, or smooth client views.
  - **Action:** Upgrade the client dependency.
  - **Requires:** The client runtime from this release.
  - **Compatibility:** Multiplayer errors use the public `RpcError` class, and document and smooth views continue reporting through shared health.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: intentional departure releases room state immediately.** The server releases a socket's final presence, owner, and cursor references on an intentional leave or terminal close, while reconnect-eligible closes preserve the existing five-second hold, and the browser client exposes the adapter's revocation store on the current connection.
  - **Affects:** Applications using room presence, ownership, cursor publishers or client revocation.
  - **Action:** Use `close({ leave: true })` for an intentional departure and read `revoked` to display a revocation result.
  - **Requires:** A client and server from this release with `svelte-adapter-uws@0.6.0-next.97` or later.
  - **Compatibility:** Close hooks that omit the close code release immediately. Unsubscribe still uses the reconnect grace window.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: external source-gap recovery.** Mounted streams now validate external source-gap notices before clearing resume cursors and reloading authoritative state, preserve ordinary data delivery for sequenced or malformed events of the same name, ignore cached notices on fresh subscriptions, and discard an in-flight snapshot when a later valid notice supersedes it.
  - **Affects:** Applications using `sourceGap()` from an external event bridge or sharing a stream topic with custom `__realtime.gap` frames.
  - **Action:** Use an adapter client exposing `features.sourceGap` for complete raw-frame envelope validation (including absent `type`/`id`/`epoch`, non-numeric `seq`/`j`, and binary framing).
  - **Requires:** The client runtime from this release (and an adapter client with `features.sourceGap` for raw wire-frame classification).
  - **Compatibility:** Older adapter clients keep recovering valid `sourceGap()` notices while validating all retained fields (rejecting sequenced, malformed, system-topic, or out-of-range jitter frames). Relay-gap recovery remains available.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: RPC wrappers keep stream declarations intact.** A completed stream, channel, derived view, or other realtime declaration passed to a body wrapper such as `live.validated`, `live.rateLimit`, `live.idempotent`, or `live.lock` now raises a typed declaration error naming the wrapper so it can be moved inside the stream loader.
  - **Affects:** Applications using RPC wrappers with stream declarations.
  - **Action:** Apply the wrapper to the loader inside the stream declaration and use stream options for subscribe-time checks.
  - **Requires:** A server and Vite plugin from this release.
  - **Compatibility:** The unsupported order throws on module load or in Vite when it can read the inline declaration.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: wrapped shared derived recomputes.** Fixed-source derived streams keep context-free pipe transforms and circuit breakers during recomputation, including when a gate sits below the breaker, and refuse pipes that need a subscriber context because a shared recompute has no individual recipient.
  - **Affects:** Applications wrapping fixed-source `live.derived()` streams or their loaders.
  - **Action:** Use context-free transforms for the shared value and a stream's admission options for subscriber authorization.
  - **Requires:** A server from this release.
  - **Compatibility:** Subscriber-dependent pipes on fixed-source derived streams now throw `VALIDATION`.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: collaborative document byte limits.** The client checks each update against the document budget and the encoded WebSocket payload limit before sending, including pending edits on reconnect, so the affected replica can reload accepted state on the same connection and expose the typed refusal in `lastRefusal`.
  - **Affects:** Applications using `live.doc()`, `live.map()`, and `live.array()`.
  - **Action:** Set `maxUpdateBytes` and `maxDocumentBytes` when the defaults need adjustment and use `lastRefusal` to show a rejected edit.
  - **Requires:** An adapter CRDT authority with `features.documentBudget` to enforce retained state and configure either limit.
  - **Compatibility:** The client update cap defaults to 256 KiB or the smaller configured document limit. Older authorities still accept default document declarations, and existing mounts keep their API.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: lock key validation.** Calls to `live.lock()` now receive a validation error when a fixed key or a key function supplies a NUL character, so the separator reserved for tenant lock names stays separate from application keys and the handler runs only after a valid key is acquired or the lock is bypassed.
  - **Affects:** Applications using `live.lock()` with built-in or custom locks.
  - **Action:** Use a NUL-free key when naming a lock.
  - **Requires:** A server from this release.
  - **Compatibility:** NUL keys now fail with `VALIDATION` in scoped and unscoped calls. Valid keys and key bypasses keep their behavior.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: overlapping document and smooth topics.** Realtime refuses duplicate literal documents and smooth worlds, rejects duplicate document topic function source that would share a replica authority, and refuses conflicting routes it can identify on the same worker while preserving existing topic names and snapshot keys.
  - **Affects:** Applications declaring multiple documents, maps, arrays, or smooth worlds.
  - **Action:** Give each declaration a disjoint topic range across workers and deployments. If a persisted name must change, migrate its data explicitly.
  - **Requires:** A server from this release.
  - **Compatibility:** Duplicate declarations now throw. Wire topics and persistence keys retain their format.
  - **Detail:** [Fixed engineering detail](#fixed).

<!-- consumer-release-summary:end -->

### Added

- Smooth view options accept `center.minDelta` in world units and `center.minIntervalMs` to coalesce camera reports. Defaults preserve immediate reporting for every changed center.
- `world.tickHealth()` gives `live.smooth()` hooks a local room snapshot with monotonic lag, peak lag, late ticks, skipped deadlines, backoffs and achieved tick rate. The metrics registry aggregates late ticks, dropped debt and backoff events across authoritative rooms on a worker.
- `getIdentityKey(ctxOrSocket)` reads the normalized upgrade ID or the connection's guest key using the same identity resolver as `live.smooth()`.
- Handlers can call `ctx.publishBatched(messages, options)` (and `ctx.batch(messages)`) to publish arrays or iterables in the connection's tenant scope while honoring `replay`, `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`, `coalesceBy`, and the dev silent-topic watchdog. Non-iterable and array-like inputs (such as `{ length: 1, 0: ... }`) are refused with `TypeError` before anything is published, entries needing replay/coalescing/jitter divert in order while contiguous plain entries share one native batch or wire batch (with zero per-entry object allocation on the null-tenant plain path), and `ctx.batch(fn)` collects `ctx.publish`, `ctx.batch(list)`, and `ctx.publishBatched(list, options)` atomically. On platforms without native `publishBatched`, `ctx.publishBatched` falls back to `ctx.batch` / per-entry delivery (dropping batch-level `compress` and per-entry wire-batch `coalesceKey`).
- `createTestEnv({ hooks })` validates that `hooks` is an object (and any provided `subscribe`, `subscribeBatch`, or `unsubscribe` entry is a function), uses the adapter's subscription registry (`WS_SUBSCRIPTIONS`) so framework rollbacks preserve concurrent sibling admissions and raw `ws.subscribe` matches adapter behavior, emits `subscribe.hook-failed` when a gate throws, and runs `subscribeBatch` (precedence over `subscribe`) plus `unsubscribe` cleanup while ignoring `open`, `close`, `message`, `init`, `shutdown`, and `upgrade`. Passing an empty hook set exercises the production missing-tenant-hook error. For all callers (including without `{ hooks }`), the test socket's `ws.subscribe` now throws after `disconnect()`, so an in-flight subscribe answers `CONNECTION_CLOSED` and its loader no longer runs.

- Outbound webhook delivery and dead-letter replay use the adapter's synchronous or asynchronous first-attempt admission gate. A refusal sends no request and records zero attempts. Operators can observe the `webhook.admission.denied` event and `svelte_realtime_webhook_admission_denied_total` counter.

- `createDeadLetterStore()` stores expose `page({ topic?, limit?, maxBytes?, after? })`, which returns `{ records, next }` in descending `(failedAt, id)` order. One call examines at most `limit` candidates (default 100, maximum 1000), also for one topic, and returns at most `maxBytes` of payload (default 1 MiB, maximum 64 MiB), charged as the UTF-8 length of each payload's JSON text when the page reads it; a record larger than the budget is returned alone. The continuation holds the key of the last candidate the call passed, so removals, expiry and newer insertions between calls do not shift it, and an empty page can still continue. `DeadLetterStore.page` is optional for custom stores. [The store contract](docs/dead-letter-store.md#indexed-continuation) states cursor identity, how a durable store measures and indexes, and what a store without `page` offers.

- The built-in store keeps two ordered indexes (all records, and per topic) beside its records, and an expiry sweep or `purgeUser` that removes several records filters each index once.

### Changed

- `live.smooth()` discrete events (`ctx.emitEvent` in `apply`, `hitTest.onHit`, and `hitTest.resolveShot`) now route to spatial cell topics (`__smoothcell:<name>#<cellKey>`) when `interest.cells` is enabled unless `{ global: true }` is passed. Cell resolution checks `opts.pos` (`{ x, y }`, or `null` / non-finite for the always-visible `all` cell), then `opts.entity`, then the emitting entity's current cell. Author echo exclusion (`noEcho`), cluster relay exclusion, and `toAuthor` delivery (with a direct fallback when a local or remote author is not subscribed to the target cell) are preserved; generated `SmoothEntity` views subscribe to inbound cell event envelopes.
- `live.smooth()` ticks and non-owner receive-side cull ticks now memoize `wire.state.pack(state)` per distinct state reference within each tick, reusing one packed wire object across cell updates, broadcast updates, per-subscriber culled deliveries, and owner acknowledgements (and caching a pack failure for that state within the same tick without duplicate error reports).
- The extensions connection registry supplied to `live.configurePush({ remoteRegistry })` uses string keys via `identify` and optional `sessionIdentify`. When configured, it is the first lookup for supported targets. Tenant-encoded ids must match across registration and push or notify targets.
- The Vite plugin uses the same offline queue decision for production browser builds and the Vite dependency optimizer. Vite 5 to 7 inline the queue guards before esbuild, and Vite 8 does the same before Rolldown. The scan uses Vite's resolved browser inputs and checks explicitly configured HTML entries. SSR, untransformed direct imports, browser watch builds, and dev servers with file watching disabled retain support by default. See [offline configuration](README.md#offline-queue).
- Reset aggregates require a shared generation store with multiple adapter workers, an installed cluster bus, a leader gate or a cluster coordinator. [Deployment guidance](docs/aggregate-generations.md).
- `GET /__realtime/dlq/<topic>` reads through `store.page()` when the store has it: `?limit=` (1 to 1000, default 100), `?maxBytes=` (1 to 67108864, default 1 MiB) and `?after=<next>` select one page, and the answer adds `next` (`null` on the last page, and on the answer of a deployment without a dead-letter store). The route refuses a limit or byte budget that is out of range or not a plain integer with 400, and answers 400 with the store's message for a cursor the store refuses (`code: 'INVALID_REQUEST'`). A store without `page` keeps the `list()` answer: its first `limit` records, a limit that cannot be read taken as 100, and no `next`. Paged records come in descending `(failedAt, id)` order, which differs from the earlier newest-capture-first order only for a backdated capture. A record that cannot be serialized (a BigInt, a cycle) is listed with `data: null` and `unserializable: true` on either path; it used to fail the whole request.

- `createDeadLetterStore().add()` stamps a capture whose `failedAt` is not a finite number with the current time, because the failure time is an ordering key. Such a record used to keep the value it was given, and with `NaN` or `Infinity` it never expired.

- `live.breaker(options, fn)` throws `LiveError('VALIDATION')` with `REALTIME-ERR-BREAKER-AROUND-SCOPED` at declaration when a `live.scoped` layer is anywhere in the `__wrappedFn` chain of `fn`: a scoped function or stream, or a `live.rateLimit`, `live.validated`, `live.lock`, `live.gate`, `pipe` or `live.stream` around one. Wrappers run in the order they are declared, so the predicate ran after the breaker admitted the call: a refusal went to the breaker's `failure()`, a probing breaker spent its probe on it, an open breaker answered the refused caller with the fallback and `ok: true`, and a stream whose loader was such a breaker installed no subscribe filter, so a refused client got replay, delta and `fromSeq` answers. Declared outside, `live.scoped(predicate, live.breaker(options, fn))`, the predicate refuses before the breaker is asked. A scoped function called from the body of `fn` is not in the chain; its refusal reaches the breaker like any other error `fn` throws.
- `live.stream()` folds only leading `live.scoped()` layers of its loader chain into the subscribe filter and throws `LiveError('VALIDATION')` with `REALTIME-ERR-SCOPED-BELOW-WRAPPER` at declaration if any `live.scoped()` layer appears below another wrapper (`live.validated`, `live.rateLimit`, `live.idempotent`, `live.lock`, etc.). Hoisting a scoped predicate ahead of an outer wrapper broke declared order (for example seeing unparsed raw args ahead of `live.validated` and running twice on the loader path, or skipping `live.rateLimit` / `live.lock`). Moving `live.scoped()` outermost or validating stream arguments through the stream's `args` schema option (`live.stream(topic, live.scoped(pred, loader), { args: schema })`) runs schema validation before the subscribe filter and runs both schema and predicate once per admitted subscribe; plain RPCs outside streams are unchanged.
- `live.stream(topic, initFn, options)` now throws `LiveError('VALIDATION')` with `REALTIME-ERR-NESTED-STREAM-LOADER` at declaration when `initFn` is itself a stream or aggregate (or wraps one along its `__wrappedFn` chain). Previously, `live.stream('t2', live.stream('t1', f, { access: a1 }), { access: a2 })` copied inner stream metadata and overwrote `__streamFilter` with `a2`, silently admitting callers that `a1` refused. Pass the underlying loader function directly and compose access checks with `live.scoped()` or `access`.
- Topic factories (`live.stream`, `live.channel`, `live.room`, `live.multiplayer`, `live.doc`/`live.map`/`live.array`, `live.smooth`) are always called as `fn(ctx, ...args)`. Dispatch used to call a factory whose first parameter was not named `ctx`, `context` or `_ctx` as `fn(...args)` whenever the client sent at least as many arguments as the factory declared, so a client that sent one extra argument put its own object in the ctx slot of `(c) => 'inbox:' + c.user.id` or `({ user }) => 'inbox:' + user.id` and subscribed to another user's topic; a minified server build renames `ctx` and moved every factory onto that path. Arguments beyond the factory's parameters are ignored, so a loader may still take more stream arguments than its factory. In both development and production, a factory that returns `ctx` directly or resolves a topic containing `[object Object]`, a standalone `undefined` segment (such as `({ roomId }) => 'room:' + roomId`), or a standalone `NaN` segment (such as `(id) => 'b:' + Number(id)`) without matching client input is refused with `INTERNAL_ERROR` and reports `REALTIME-ERR-TOPIC-FACTORY-CTX` once per declaration through `rpc.execution.non-live-error` (subsequent refusals return `INTERNAL_ERROR` without repeating the log); when the bad segment comes from client arguments, dispatch answers `INVALID_REQUEST` without a server fault report. A client argument that carries the word as part of its text, such as the slug `'NaN-killer'`, is matching client input: up to four such arguments are masked out of the topic before the check.
- The Vite plugin classifies `live.stream` and `live.channel` topic factories by the same ctx-first rule for client stubs, SSR stubs and generated `.d.ts`: the first parameter is ctx and client arguments start at the second, so single-parameter factories not named `ctx` (`(c) => ...`, `({ user }) => ...`, `(id) => ...`, `({ roomId }) => ...`) now export a plain store rather than a callable factory (calling `inbox()` fails with a type error in TypeScript and builds cleanly but throws a runtime `TypeError` in JavaScript). For `live.derived`, whose source factory is called as `sourceFactory(...args)` without ctx, the Vite plugin now keeps every declared parameter including a `ctx`-named first parameter.

### Fixed

- Uploads keep tenant resolution errors private and include the request ID when the first refusal also announces the frame size limit.

- A stream reconnecting with an older schema receives a fresh snapshot and its new schema version, even if its replay cursor or delta version is still current.

- Document lists retain their reactive array across bulk inserts and can mount from a large existing list.
- Outbound webhooks keep receiving events after the last subscriber disconnects from a dynamic derived stream watching the same source.
- A stream whose initial subscriber callback throws releases that subscription and its dynamic cache reference. Other subscribers continue receiving updates.

- Stream PII redaction preserves dates, URLs and regular expressions, uses only declared field rules, and treats an own `__proto__` key as data.
- Outbound webhooks keep receiving events after the last subscriber disconnects from a dynamic derived stream watching the same source.
- A stream whose initial subscriber callback throws releases that subscription and its dynamic cache reference. Other subscribers continue receiving updates.

- Dynamic streams keep distinct subscriptions for arguments with different types or arities. RPC deadlines release closed connections and settled calls immediately.
- In-memory dead-letter `add()` refuses new captures already at or past `ttlMs`, matching the durable stores. A retained live keyed receipt is still returned when the repeated input carries an expired `failedAt`.
- Stream live listeners (`_subscribeLive`) now guard against the adapter topic store's synchronous initial emission on attach instead of filtering only frames reference-identical to the same instance's previous envelope. Fresh sibling streams, dynamic-argument stream replacements sharing a wire topic after server restart, and re-subscribing streams no longer buffer or replay a retained prior frame over a fresh snapshot, while live frames arriving after attach during snapshot loading still buffer and replay in order. Incremental resumes (`seq`/`version`) still act once on an unseen cached `sourceGap` notice, and `onSignal()` likewise skips the synchronous retained initial emission when attaching a listener to an active signal topic.
- Exact replay and redaction reservations have worker, tenant, and principal limits configured through `realtime({ topicMetadata })`. Failed pending admissions release their capacity. Admitted names retain their exact routing until worker restart. Static declarations and equivalent topic patterns use no exact slots.
- `createTestEnv().connect()` gives accepted anonymous connections adapter-shaped user data with a `remoteAddress`. Tests now check an actual identity field for authentication, as deployed guards do.
- Document and smooth declarations refuse duplicate literal topics. Document declarations also refuse identical topic resolver source, which shares a replica authority. Both families refuse overlaps with locally known literal topics and locally held state. Topic function ranges must be disjoint across workers and deployments, because routing and persistence still use the resolved name.
- `live.lock()` rejects any resolved key containing a NUL character with `VALIDATION` before tenant scoping or lock acquisition. The check covers static keys and callbacks and applies in both scoped and unscoped calls.
- `live.binary()`, `live.upload()` and room actions reject completed stream declarations with `REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`. Stream loaders also reject binary and upload endpoints. Share an ordinary function between declarations when needed. The Vite plugin checks inline declarations it can resolve.
- `live.forget` refuses to start an erasure on a detected cluster unless the caller explicitly requests a worker-scoped run. Applications with durable erasure delivery can pass `scope: 'worker'` in their worker handlers and track each worker's result.
- The dead-letter admin page prepares a legacy durable index once before listing when the store exposes `ready()`. Concurrent requests share preparation. Durable stores can also prepare during application startup.
- Checked stream replay resumes from the sequence, topic, and generation established by a subscribe answer. An unverified numbered live frame still updates the display and causes the next subscribe to omit its cursors. Replay backends without atomic reads and a buffer that reports a reset or lost history require a snapshot. A shared flag reloads the latest stored value from its buffer. Version deltas remain available on resumes without an active buffer sequence, and `delta.fromSeq` retains its independent application sequence semantics.
- Document declarations forward their byte limits to the adapter CRDT authority. Number-array updates are length-checked before copying. The originating mount receives the typed refusal and resets its replica. Cluster updates and persisted snapshots use the trusted document limit.
- Browser bundles can tree-shake the health and degradation stores independently of protocol notices and stream quiescence. Protocol opt-in and health continue to share one system subscription, including jittered notices.
- Fixed-source derived recomputation preserves context-free pipes and breaker layers in their declared order and refuses per-subscriber pipes at declaration.
- RPC body wrappers validate stream declaration order at construction, and Vite rejects the same unsupported order in inline exports.
- External change-source gap recovery validates notices through a shared predicate before clearing stream cursors: on adapter clients exposing `features.sourceGap` it requires the adapter's raw-frame flag alongside retained fields, and on older adapter clients it validates all retained fields so valid notices still recover while sequenced or malformed frames stay on the ordinary event path. Fresh full subscriptions skip cached notices with or without early attach, the data listener stays attached during reload, and a fresh notice superseding a pending snapshot prevents that snapshot from being displayed.
- Room membership and cursor publishers apply the adapter's reconnect-grace decision. The client exposes `revoked` on its current connection and resets it when a replacement connects.
- The multiplayer client imports `RpcError` from its defining module, keeping general client setup, health, and offline queue code out of the standalone multiplayer bundle. Document and smooth clients import their degradation helpers from the shared health module.
- Stream and derived declarations fold their loader's gate chain into subscribe admission. Room and multiplayer data streams do the same for `init`. Registration rejects gated RPCs with `REALTIME-ERR-GATE-REQUIRES-STREAM`. See [gate and wrapper order](docs/stream-gates.md).
- Coalesced stream publishes (`coalesceBy`) use the configured cluster bus for remote delivery, with native adapter relay available when the bus declines. A custom cluster platform without a coalesced relay uses ordinary fan-out so a local subscriber cannot prevent remote delivery. `relay: false` keeps single and batched publishes local. `ctx.publish()` preserves its boolean result and flushes any pending microtask batch before coalesced delivery.
- Manual optimistic rollback accepts a server `updated` as a create only for a locally created key. Server events, accepted pages, and successful queued mutations update the server window before it is shown with the remaining local edits. Pending keyed `refreshed` and `set` snapshots keep subsequent removals and in-place updates. Ordered presence and cursor mutations advance publisher marks once. Compaction retains finalized effects across live edits, folds only new local CRUD rows into uncapped server windows, and restores the single-merge path when all rollback handles are gone.
- `live.breaker` validates directly nested `live.validated` schemas before `guard()` or `isOpen()`. With `guard()`, a failed call is neutral after actual socket close aborts its `ctx.abortSignal`, including when the dependency wraps the abort. Exhaustion of a configured `live.rateLimit` bucket is neutral for any key. A returned release function returns a spent probe slot without a success or failure verdict. Without release, the wrapper skips `failure()` when the breaker reports health at admission or when the refusal settles. Legacy guards can still fail a probe to settle it. Bucket-table capacity failures, application-thrown `RATE_LIMITED` and `CONNECTION_CLOSED`, deadlines, unrelated dependency errors, and legacy `isOpen()` accounting still record failures.
- Development hot reloads (`_hmrReloadRegistry`) now hold incoming RPC, batch, binary RPC, upload, direct `.load()`, cron, and alarm dispatch on a bounded reload barrier while the cleared server registry is regenerated or rolled back, so concurrent browser reconnects wait for the reloaded or restored handlers instead of observing a transient empty registry and receiving `FORBIDDEN` or `NOT_FOUND`. If a reload stalls past the 10 s safety hold, waiting calls unblock with retryable `UNAVAILABLE` while the reload remains unfinished and resume normal routing once it settles.
- Clustered `live.smooth()` acquisition on `ownershipVersion: 1` coordinators now passes the record's locally valid `heldEpoch` (`acquireOwner(topic, heldEpoch)`) when confirming an active tenure and `null` whenever no local tenure is held (initial acquisition, local lease expiry, demotion, forgotten record, or hot reload). Continuing acquisitions preserve the existing local deadline and renewal cadence instead of regressing under non-extending replies or racing renewals, and clock-fenced workers release any held lease without acquiring or adopting a new one while fenced. Coordinators that honor `heldEpoch` keep the live epoch only when it matches and otherwise atomically mint a strictly greater epoch without waiting for a leftover lease to expire; coordinators that ignore the second argument stay compatible, and pre-v1 coordinators keep the single-argument call.
- Clustered `live.smooth()` records dropped during Vite development hot reloads now settle pending syncs immediately, release coordinator leases of owned records, and preserve the process relay sequence floor on both `ownershipVersion: 1` and pre-v1 coordinators across successful and failed reloads. Restoring a snapshot after a failed reload clears any stale in-flight renewal state and positively reacquires ownership before resuming ticks and renewals.
- Server commands held during a failing `applyTo` injection's backoff are bounded by `queueCap` per entity (1,024 by default). At capacity, a new injection evicts the oldest waiting one.
- Smooth tick publish callbacks are contained so one malformed entity state cannot end the process or block other entities on the same tick. In cells mode, throwing `interest.position` callbacks (cell updates, own-entity follow, placement, and join snapshots) are caught, reported through `onError` or `REALTIME-ERR-SMOOTH-DRAIN`, and treated as unpositioned (routing to the always-visible `all` cell). Throwing `wire.state.pack` callbacks on outbound update and acknowledgement frames (including batched wire fan-out and cell publishes) drop only the failing frame and report the error while other entities keep publishing on the same tick. The sync roster reports and omits unpackable peer states, and a failure packing the joiner's own state refuses its sync.
- The smooth tick catches the adapter's `SmoothDrainError` around `drain()` and publishes shallow copies of its `partial` once through the same update, acknowledgement and event routing as a completed drain, then reports; it never drains again. The failing entity is identified from the context and command passed to `apply`, falling back to walking `authority.catalog()` for the first entity still holding uncommitted work. A failing client command discards all of that entity's queued commands, and its new commands, local and relayed, for one tick, doubling with each further failure within a minute up to 30 seconds. A failing `onMissing` keeps the entity from coasting for the same time-based backoff while its commands still apply, also when `world.set` wakes it, and expires across idle rooms. A failing `applyTo` command drops only the failing entry when identified, keeps the entity's remaining pending and new `applyTo` commands in a bounded stash across the same backoff, and applies them once the backoff passes without holding client commands or coasting. An installed `onError` handler receives every failure with the topic name and the unmutated `SmoothDrainError`; without one, `REALTIME-ERR-SMOOTH-DRAIN` prints at most once a minute per declaration with the count of failures in between, and prints the thrown value itself only in development. Command entries that are not objects with a non-negative integer `id` are dropped before anything is ensured, queued or forwarded, on both the JSON and packed `wire.command` paths. With svelte-adapter-uws 0.6.0-next.97 the drain stops at the failing entity, so entities after it apply on the next tick. With an adapter that drains past failures and lists them in `err.failures`, every listed entity is held in the same tick.
- `live.aggregate()` accepts `relayOutput: false` for local output when every serving worker independently folds the complete source history. The default preserves ordinary delivery through the configured bus or native worker relay, including output-only workers. Worker erasure resets stay local. Sliding windows skip publishing when a slide leaves the combined value unchanged.
- Smooth interest validates finite grid endpoints and bounds cell traversal before querying or changing subscriptions. Unsupported reported centers preserve the previous view, wide indexed queries use a bounded flat scan, and cells-mode configurations exceeding 4096 spatial cells including hysteresis fail with actionable guidance. Radius comparisons also remain correct when squaring very large or small distances would overflow or underflow.
- Exported `publish`, `ctx.publish`, `ctx.batch`, `ctx.publishBatched`, inbound webhooks, and cron return-value publications trigger matching `invalidateOn` loaders on the publishing worker after accepting a direct, projected, or replay-routed publication. A rejected projection or redaction skips the reload.
- `ctx.batch` and `platform.batch` on an adapter whose batch publishes entries without calling `platform.publish` reach the cluster relay and trigger derived, effect and aggregate watchers for every entry. Entries published one at a time report to the call-level `onCommit` with their `index`, topic, event, data and the adapter's commit receipt; a callback that throws is rethrown after the last entry, several as an `AggregateError`.
- Effects, derived streams, aggregates and outbound webhooks react to messages that a cluster bus delivers from another instance through `platform.deliverReceived`, as svelte-adapter-uws-extensions 0.6.0-next.66 does on svelte-adapter-uws 0.6.0-next.98, and enumeration gates and the silent-topic watch see those messages too. Before, only messages handed to `platform.publish` reached them, so a leader-gated effect or webhook missed every publish made on another replica.
- `npx svelte-realtime` run through yarn writes `"resolutions": { "uWebSockets.js": <release archive> }` into the app's `package.json` and `nodeLinker: node-modules` into `.yarnrc.yml` before the first install, and adds the archive as `uWebSockets.js@<release archive>`, so the scaffold installs and builds with yarn 1 and yarn 4. An existing `.yarnrc.yml` gains the line only when it sets no linker; one that picks another linker is kept, with a note that the adapter needs `node-modules`. svelte-adapter-uws 0.6.0-next.98 declares the exact uWebSockets.js version, which yarn otherwise looks up on the npm registry and fails to find.
- A deferred declaration queued after a completed or empty registration pass wakes the next drain. Cron timers can load new declarations after a live-file edit even before the next RPC.
- Pre-answer stream buffers accept up to 1,024 envelopes and 4 MiB of estimated payloads. On overflow a `set` stream keeps its last frame, a `latest` stream whose `max` is at most 512 keeps its newest 512 frames, and on a `cursor` stream without `max` a sample gives way to the next one for its key from the same publisher, so a fast stream with a slow loader still resumes. When nothing can be dropped, or optimistic or manual rollback changes are pending, the next successful answer triggers a cursor-free subscription. Previous data remains visible until the replacement snapshot lands.
- The development bare-package alias resolves a public package entry during client dependency optimization and uses the private server re-export only in the SSR graph.
- A scheduled job in Vite development calls the current live module after SSR dependency optimization, so its publications and RPC handlers continue to share application state.
- Non-owner smooth delivery can exclude a joining socket during its remote sync. The committed identity binding still changes only after the owner reply is accepted.
- The development plugin checks Vite's resolved SSR environment and warns once when a matching noExternal rule takes precedence over the all-external default for the server registry.
- Manual optimistic rollbacks preserve subsequent server events in their merge order and retain the stream's resume sequence; on a keyed `crud` stream, a server `updated` event for a row hidden by a pending local `deleted` edit supersedes that local delete and shows the row again immediately.
- `configureAlarm` emits `alarm.store.incompatible` and throws `REALTIME-ERR-ALARM-STORE-CONTRACT` when given a non-object store (such as an uncalled factory) or a store missing required runtime or operator-contract (`getExecution`, `executions`, `requeue`) methods, naming the exact missing members and appending the minimum `svelte-adapter-uws-extensions` release only for legacy store shapes; the release number is defined once in `src/error-registry.js` and linked to [the error reference](docs/errors.md#realtime-err-alarm-store-contract).
- A discarded smooth ownership grant releases its exact epoch on a versioned coordinator. An older coordinator finishes its instance-only deletion before the same server reacquires that room. A stalled deletion still permits remote sync.
- Missing framework deployment capabilities emit a bounded operational diagnostic with the original remediation and a stable reason.
- Initializing a replacement Vite development platform, or observing it in a request or shutdown hook when the app omits `init` (including across Vite server restarts), starts a new shutdown cycle and preserves in-flight accounting. Transformed or multi-level derived platforms (such as bus wrappers or nested `Object.create` request platforms) remain live and are not mistaken for retired platforms. Cron jobs, pending alarms, and configured retry timers resume on the replacement platform; export `init` to resume scheduled work before the first request. Vite can evaluate replacement hooks before draining the retiring platform, so keep each hook instance's resource cleanup in its own exported `shutdown`. `NODE_ENV=production` retains its single process-wide shutdown gate.

- Wrapped streams carry their invalidation sources, admission class, coalescing key, flag replay settings and room owner and presence barriers into subscription dispatch. Derived streams keep their debounce interval for fixed and dynamic sources.
- Workers with pending alarms compare wall and monotonic time once a second in a shared check and on timer installation. A material clock step retimes the pending local alarms, including alarms armed during a transient backward step. Long deadlines keep capped timer hops. Durable recovery leaves a row for the next poll if the wall clock moves back before the claim. A claim already in flight preserves the observed due time if the clock moves back before the deadline.
- Static replay streams resolve tenant-scoped wire topics against the declared logical topic, including raw `publish('@t/<id>/<static>')` writes, and pattern-covered dynamic replay streams no longer retain a per-room or per-tenant entry in the replay router (context-dependent dynamic wire registrations are bounded). Static `live.stream` and `live.channel` topics starting with the reserved tenant wire prefix `@t/` are refused at declaration.

- A detached `combine().current` reads ordinary Svelte inputs through their store contract. It combines them with the current values of any realtime inputs, whose wire subscriptions stay idle.
- `live.scoped(predicate, fn)` around a stream or a channel installs the predicate as the stream's subscribe-time access filter, after any `access` the wrapped stream declares. The predicate used to run only inside the loader, and the stream subscribe called the loader after the socket had joined the topic and after the answers that skip it: a channel subscribe, a replay-buffer resume, a `delta.version` or `delta.diff` answer and a `delta.fromSeq` bridge. A connection the predicate refused got those answers and stayed subscribed, and on the loader path its socket was on the topic until the loader threw. The predicate now runs once per subscribe with the validated stream args; the loader that follows skips its own check for the ctx and args the filter just admitted. The record that lets the loader skip its check is dropped when the subscribe settles, so it never outlives the call. Other direct or background calls that actually run the loader check the predicate under their chosen context. Fixed-source derived recomputes skip scoped predicates for the shared value. Dynamic derived recomputes check the selected subscriber context and publish the result to the topic. `.load()` on the server runs it the same way. The stream's own `access` runs first, then nested `live.scoped` predicates from the outermost in, also with `pipe` or `live.gate` between them. A loader whose leading layers are `live.scoped` and passed to `live.stream` is checked at subscribe, after the stream's `access` (a `live.scoped` layer placed below another wrapper in a stream loader is refused at declaration; see Changed above). A predicate that throws fails the subscribe like a throwing `access` (a `LiveError` keeps its code, anything else answers `INTERNAL_ERROR`) and no longer reaches the stream's `onError`. The type declarations type `live.channel()` as the callable it is, so `live.scoped` accepts one.

- The `live.rateLimits` registry limiter bypasses a handler whose outermost wrapper is `live.rateLimit(...)`. When `live.rateLimit(...)` sits below another wrapper (`live.scoped`, `live.validated`, `live.lock`, `live.idempotent`, `live.gate`, or `live.breaker`), registration marks `__rateLimitedChain` and `_checkRegistryRateLimit` pre-charges a separate tenant-scoped pre-charge bucket so calls refused or short-circuited before reaching the inner limiter (for example an unauthorized caller hitting a `live.scoped` predicate or invalid input failing `live.validated`) remain bounded by `live.rateLimits`, while calls that reach the inner `live.rateLimit(...)` refund that pre-charge after resolving the rate-limit key. Calls admitted by the inner limiter are charged once there. A refusal by the inner limiter consumes neither bucket.

- `live.breaker` records the function it wraps as `__wrappedFn`, so the code that walks a wrapper chain sees through it: registration stamps the RPC path on `live.rateLimit` and `live.idempotent` layers inside a breaker (every such RPC shared one bucket and one record namespace, so an idempotency key reused on two of them returned the first one's result), the route record applies a wrapped `live()` function's `timeout` and `perRouteConcurrent`, and a `live.deprecate` or `live.volatile` marker below a breaker is found.

- A browser frame applies its events one at a time in arrival order, the way Node applies each on arrival, and then publishes once when any of them changed the value or what a pending `mutate()` shows. The pass that dropped a key's earlier `updated` or cursor `update` when a later one for the key was in the same frame is gone: across a `remove`, `set` or `refreshed` it kept a sample that applying in order replaces, and with `rowVersion` a later stale write hid an earlier newer one. A frame whose events change no value but confirm a pending change now updates what the stream shows. An event that throws while applying is reported through `reportError`, publishes nothing, and the rest of the frame still applies; before, the throw left the frame's events queued, and a later frame applied them again. Events held behind a `publish({ jitterMs })` window apply the same way: one that throws, or whose publish a store subscriber throws from, is reported, and the held events after it still apply; before, they were dropped.

- `optimistic()` and its rollback, `mutate()` when it starts and when it settles, a resubscribe, and a release that keeps the stream's state for a resume apply the events received and not yet applied first. `optimistic()` shows its change at once in the browser; before, it waited for the next frame, so a rollback that ran first was undone when that frame applied it. Its rollback applies the waiting events first and removes its own change while keeping later server events in merge order. A failed `mutate()` also removes only its own change. A `mutate()` no longer takes an earlier event as the server confirming it, and recognizes the server's own event when it settles, where a `latest` stream showed that event twice. A resubscribe drains the frames a jitter window still held back before taking a resume position. It keeps an application's `delta.fromSeq` position and asks for a full snapshot after a numbered frame that does not continue a replay stream's sequence, a truncated replay, or a gap. A store subscriber that throws while these apply the waiting events is reported instead of stopping the operation, though Svelte's stores stop notifying after a subscriber throws.

- A `set` stream that holds `null` takes a live event while a `mutate()` is pending without reporting a broken optimistic-queue invariant; the check took the null value for missing server state, and in test mode it threw.

- Shared tenant topic resolution (`_resolveTenantTopic`) now refuses non-string topic values and `@t/`-prefixed logical names on unscoped (null-tenant) connections with `INVALID_REQUEST` (`Reserved topic prefix`) across `live.stream`, `live.channel`, `live.doc`, `live.smooth`, `live.room` actions and sub-streams (including `.load()`), `live.multiplayer` cursor/presence/reaction handlers, and dynamic `live.derived` source factories (which also validate sources once after access filtering and refuse `__`-prefixed system topics). Scoped connections continue to wrap the full logical name under `@t/<tenantId>/`, and unscoped connections with ordinary names are unchanged.
- Tenant subscribe-gate provenance (`src/server/subscribe-gate.js`) now tracks per-call pending guard tokens and commits provenance for a `(ws, topic)` only after membership actually lands without denial (binding unguarded adapter entry points such as `open()` `platform.subscribe` and wire subscribes to the adapter's pending-subscribe epoch so preflight `checkSubscribe`, post-hook denials, revocations, and denying wrapper hooks never mint provenance), clearing it on rollback, `realtime().unsubscribe`, and `close`. `_beginGuardedSubscribe` no longer trusts bare adapter membership alone: a pre-existing membership admitted outside the `realtime()` hooks still requires hook execution, fails closed with `TENANT_GUARD_REQUIRED` when the adapter skips hooks for the held topic, and is unsubscribed before the loader runs.
- `live.forget(..., { tenantId, cascade: { crdt } })` now qualifies each `cascade.crdt` document name through `_tenantTopic(tenantId, name)` before calling `_purgeCrdtDocs`, so tenanted replicas (`@t/<tenant>/<name>`) are dropped rather than missed or confused with an unscoped replica, and `_validateCascade` snapshots and densely validates `cascade` and `cascade.crdt` (refusing array-shaped `cascade`, sparse arrays, and any entry already carrying the `@t/` prefix, including on `resumeForgetJobs` replay).
- `live.idempotent()` now rejects client-supplied envelope `idempotencyKey` strings containing ASCII control characters (`< 0x20` or `0x7F`, including NUL and DEL) with `INVALID_REQUEST`, prefixes anonymous envelope keys with `a:` (structurally disjoint from authenticated `<32-hex-hash>\0<key>` slots and free of NUL bytes for PostgreSQL `TEXT` columns), always namespaces store keys under `rpc:<path>:` (or `rpc::` when unstamped) so unscoped wrappers cannot collide with tenanted `<tenantId>\0...` keys, and exposes `roomInit.__wrappedFn` in `src/server/room.js` so `live.room({ init: live.idempotent(...) })` receives path stamping.
- Inbound `live.webhook()` publishing (`src/server/webhooks.js`) now routes through registered `_topicTransform`, `_redactOrDrop` (dropping the publish and answering HTTP 200 on `REDACT_DROP`), and `_maybeReplayPublish` before falling back to `_platformPublish(..., UNSEQUENCED)`, matching top-level `publish()`.
- Stream dispatch (`_executeStreamRpcInner` and `_directCallChain` in `src/server/dispatch.js`) evaluates `__streamFilter` (`access`, `live.scoped`, room `guard`) before `__gatePredicate` (`live.gate`) and topic resolution. Dynamic `live.derived()` resolves the topic without storing argument history. An admitted subscription passes its arguments directly to activation.
- `live.derived()` (static and dynamic) and `live.room({ init })` (including `live.multiplayer({ init })`) now share `live.stream()`'s leading-`live.scoped()` inspection and subscribe-filter installation through module seams (`installReactiveFamilies`, `installRoom`), refusing buried `live.scoped()` layers (`REALTIME-ERR-SCOPED-BELOW-WRAPPER`) and nested streams (`REALTIME-ERR-NESTED-STREAM-LOADER`) at declaration. `live.derived()` wraps the handed compute function in a fresh loader without mutating the caller's function, installs `__streamFilter` before wire subscribe/attach/activation, and unwraps leading `live.scoped` layers on static background recompute (`__registerDerived`). `_copyStreamMeta` copies single-state aggregate metadata, `live.scoped()` preserves flag methods (`.get`/`.set`/`.getLatest`) and wraps each per-window stream of a windowed `live.aggregate()`, the Vite plugin allows `live.scoped()` around `live.derived()`, `live.flag()`, and `live.aggregate()` during codegen, and `src/server.d.ts` types `live.flag()` and `live.aggregate()` as callable stream functions accepted by `live.scoped()`.
- Registry-level rate limiting (`live.rateLimits()`) now applies one shared check to JSON RPCs, `0x00` binary RPC frames and `0x01` upload starts (charged once per upload start rather than per chunk), respecting `exempt`, `overrides`, a `live.rateLimit()` nested inside another wrapper, and tenant-scoped buckets.
- Background stream reloads (`staleAfterMs` and `invalidateOn`) now refuse declaration with `LiveError('VALIDATION')` when composed with a per-subscriber `pipe()` transform (`pipe.filter()` or any `transformInit(data, ctx)` taking `ctx`), emit a development warning when a reloadable stream's loader reads `ctx.user` or `ctx.ws` on a topic that does not vary by viewer identity, and skip bound subscribers whose loader refuses with `UNAUTHENTICATED` or `FORBIDDEN` (`live.scoped()` or explicit auth check) to try the next bound subscriber rather than aborting reloads for the whole topic.
- Documented in `README.md` (multi-tenancy "What is NOT auto-scoped", server-initiated push, and trust model) and `src/server.d.ts` (`live.configurePush`, `live.push`, `live.notify`) that connection-less push and notify targets are not auto-scoped by `live.tenant` and require globally unique or tenant-encoded `userId`/`sessionId` values (and verbatim tenant-qualified wire topics for `{ topic }`), and added a one-shot development warning in `pushHooks.open` when another tenant's connection replaces an active `userId` or `sessionId` push route.
- Stacked `live.gate(outer, live.gate(inner, stream))` wrappers (including with intervening `pipe` or `live.scoped` layers) now compose their predicates outer-to-inner with short-circuiting rather than overwriting the inner `__gatePredicate`, so every declared gate must pass on both wire subscribes and `.load()`.
- `pipe()`, `live.gate()`, and `live.breaker()` now keep the per-window streams of a windowed `live.aggregate` (and `live.breaker` rejects `live.scoped` on its windows too), every stream wrapper keeps a `live.flag`'s `.get`/`.set`/`.getLatest` methods, static `live.derived` background recomputation skips nested `live.scoped` and `live.gate` layers, whose admission ran at subscribe, and keeps `pipe` and `live.breaker` layers in their declared order, so it never throws on a missing `ctx`, `createTestEnv().register` registers windowed aggregate children, and the Vite plugin recognizes `pipe(...)`, `live.breaker(...)`, `live.gate(...)`, `live.scoped(...)`, and `live.public(...)` around `live.stream`, `live.channel`, `live.derived`, `live.flag`, and `live.aggregate` (as well as `live.breaker`/`live.scoped` around plain RPCs, including client timeout extraction).
- The server-rendered `smooth(...)` stub provides no-op `reportCenter()` and `clearCenter()`, so components that report a camera center during SSR no longer throw.
- A room's `.hooks` and the message hooks now arm the adapter's strict wire-subscribe authorization, so a raw subscribe frame for a guarded room topic no longer receives publishes without the room guard; the full description is under Security.

### Security

- `live.smooth()` `__smoothCommand` now requires an established `__smoothSync` membership (and matching owning socket) before accepting or forwarding commands, preventing unsynced sockets from bypassing `platform.subscribe` authorization, subscribing to cell topics, or creating uncollected ghost entities on cluster owners while preserving command continuity across cluster owner failover.
- Stream dispatch requires strict boolean `stream: true` on non-volatile request frames (rejecting omitted, `false`, non-boolean truthy `stream` values, and fire-and-forget volatile stream frames) and tracks volatile envelopes internally via a `WeakSet` rather than a forgeable envelope property.
- Cursor-only `live.multiplayer` publishers are now capped at 64 distinct topics per socket (releasing slots when a room's topics unsubscribe) and bounded to a 25% share of `_presenceRef` so cursor-only floods cannot starve presence or ownership rooms; capacity eviction of grace-period presence entries now executes the evicted room's own captured retirement closure instead of invoking the evicting room's `onLeave` callback or tenant-scoped owner hooks.
- Failing or cancelling a pending `live.upload()` while its guard or middleware is still awaiting now clears `upload.pendingChunks` immediately alongside releasing `pendingUploadBytes`, preventing awaiting start frames from pinning chunk buffers past the global 64 MiB pending aggregate cap.
- Document mount IDs use an unsigned 32-bit domain for sync and close. Existing per-document and per-connection quotas count pending distinct mounts until admission settles and release the records on socket close.
- Normalized upgrade IDs using the reserved `anon`, `__guest_` or `__auth_` key names are escaped before use as Realtime identity keys. Other upgrade IDs keep their current keys. Room state, smooth state and default identity rate-limit erasure use the same mapping.
- Predicate-based room enumeration bounds each worker's live delta queue, retained bytes, and concurrent authorization work. Slow decisions abort, incomplete snapshots report `UNAVAILABLE`, and a skipped delta requests a fresh snapshot of the affected lobby without closing other streams.
- Workers limit exact dynamic replay topics and exact dynamic redaction topics to 10,000 names each. Existing names keep their policy through reconnects. A subscribe that needs a new exact name at capacity fails with `OVERLOADED`. Static and equivalent declaration patterns continue to work at capacity.
- The binary smooth command route (`smooth.command:1`) checks the resolved command handler, room arity and JSON envelope depth before dispatch. Omitting room arguments is accepted for zero-argument topics. It reports refusals at most once per minute per reason with an accumulated count.
- `realtime().open` fixes the binary policy from the default or configured message hook. Successful smooth sync through that fixed policy advertises `commandIngress: 1`. The platform transform, `beforeExecute`, `onError`, middleware, guards, admission and rate limits apply to binary and JSON commands. Live declaration reloads retain the binding, and development hook reloads retire it. The generated view defaults to JSON and supports explicit `binaryCommands: true` for a fixed server hook configuration.
- A room's `.hooks` is the hook set `realtime()` returns with no options, shared by every room (`init`, `open`, `close`, `message`, `subscribe`, `subscribeBatch`, `unsubscribe`, `shutdown`). It used to hold only `message` (calling `handleRpc` directly), `close` and `unsubscribe`, so nothing armed the adapter's strict wire-subscribe authorization and a raw `{"type":"subscribe"}` frame for a guarded room's data topic received publishes without running the room guard. `handleRpc` and the message hooks now also arm strict mode on the first frame a message hook handles on that worker (if an app omits `init`, `open` and `subscribe`, a raw subscribe accepted before that first message is kept, so export `init` and `open` via `realtime()` or `.hooks`). A confirmed answer is remembered per plain-object platform owner, per platform instance, and per armed socket in realtime's own memory, never on adapter objects or class prototypes, skipping prototype-chain checks on subsequent frames while re-arming across dev reloads and separate servers. A platform that cannot confirm `'strict'` is asked again on its next frame and reported once per owner or socket as `wire-subscribe.unavailable`; `RoomExport` declares `hooks`.
- The CLI scaffold exports `init` and `open` from `realtime()`, so new applications arm strict wire-subscribe authorization before clients connect. The Vite plugin warns when it cannot verify a Realtime arming hook. It recognizes direct exports from `realtime()`, local room `.hooks`, and an `init` that delegates directly to the Realtime hook set. When `init` is omitted, `open` arms on connection and `subscribe` or `subscribeBatch` can arm on the first subscription attempt. Once armed, a socket can pass through a custom `handleRpc` platform view that lacks the adapter's authorization method.
- Browser streams fold live events into a pending display in arrival order and keep the published snapshot stable. A cursor stream batches up to 256 samples and checks every 16 arrivals whether the oldest sample has waited 100 ms. It then merges samples immediately until rendering resumes. Each stream also publishes after 1,024 arrivals in a microtask. A `jitterMs` hold flushes at its deadline or at 1,024 events. An opening event estimated above 4 MiB flushes immediately. A rolled delay of at least 100 ms enforces the estimate throughout. Shorter delays use the count and the adapter's per-message limit until a clock check on the first successor or every 16 arrivals after it observes a 100 ms wait, when the client charges the backlog and subsequent arrivals against the same byte budget. A truncated replay clears the remaining jitter hold before refetch.

## [0.6.0-next.92] - 2026-11-06

<!-- consumer-release-summary:start -->
### Consumer summary

- **Added: public CRDT convergence checks.** `runCrdtConvergence` drives concurrent Yjs documents through native document RPCs and checks their complete map, array and text state against an independent ledger under seeded ordered or duplicated delivery, while deliberate loss or corruption must fail, with actual execution counts and source provenance reported for every completed run.
  - **Affects:** Maintainers and correctness-ledger consumers.
  - **Action:** Run in an isolated Node process with the native adapter installed; see [CRDT convergence checks](docs/crdt-convergence.md).
  - **Requires:** The `svelte-realtime/sim` export from this release.
  - **Compatibility:** Additive API; drop/corrupt modes deliberately fail.
  - **Detail:** [Added engineering detail](#added).

- **Added: structured error parameters.** `LiveError` and `RpcError` carry bounded JSON `params` and `details` through RPC calls, uploads, SSR hydration and the `createTestEnv` harness, so an application can render localized error text from the code and its parameters while every existing caller keeps reading the same source-English `message` it reads today.
  - **Affects:** Applications that show server errors to users or map error codes to their own messages.
  - **Action:** None; pass `params` or `details` when throwing to use them.
  - **Requires:** Nothing beyond this release on both server and client.
  - **Compatibility:** Additive; error messages and codes are unchanged.
  - **Detail:** [Added engineering detail](#added).
- **Added: one registered user type.** Declaring `Register.user` once types the user on live contexts, socket data, guards, stream callbacks, uploads and generated stream options across the whole app, which removes repeated generic annotations, while bare `LiveContext` and `UploadContext` annotations in an app that registers nothing now default to `any` like callback inference does.
  - **Affects:** TypeScript applications that annotate live contexts or read the connected user.
  - **Action:** Add a `Register` declaration to type the user everywhere; keep an explicit generic where a bare annotation must stay `unknown`.
  - **Requires:** TypeScript declarations from this release.
  - **Compatibility:** Type-level only; runtime behavior is unchanged.
  - **Detail:** [Added engineering detail](#added).
- **Added: upload flow control.** Uploads now pause the sending client while `maxBufferedChunks` chunks wait for the handler and resume as `ctx.stream` is read, so a handler that awaits a slow sink receives every byte with default options, and the documented upload wire format lets clients outside the browser speak the same protocol.
  - **Affects:** Applications that upload files or streams, and custom upload clients.
  - **Action:** None for the bundled client; custom clients follow the upload wire format document.
  - **Requires:** Server and client from this release for credits; a client from this release falls back to the previous format once per connection against an older server, and an older client that overflows the queue fails with `FLOW_BACKPRESSURE`.
  - **Compatibility:** Additive; `FLOW_BACKPRESSURE` now fails only a sender that ignores its credit.
  - **Detail:** [Added engineering detail](#added).
- **Added: delivery authorization.** `realtime({ authorizeDelivery })` re-checks current access for every message to every recipient, including relayed, queued and replayed frames, stream snapshots and server requests, so a subscriber whose role, assignment or session was revoked stops receiving data and its connection closes.
  - **Affects:** Applications whose access can change while a subscription is open.
  - **Action:** None unless you opt in; configure the policy on every worker to use it.
  - **Requires:** svelte-adapter-uws 0.6.0-next.97 or newer; with an older adapter a configured policy fails startup.
  - **Compatibility:** Additive and off by default; publishes walk every local connection while a policy is installed.
  - **Detail:** [Added engineering detail](#added).
- **Added: dead-letter capture receipts.** A webhook dead-letter capture into a store that declares `keyedAdd: true` carries the failed delivery's idempotency key, so a store write whose reply was lost is repeated without creating a second record, a delivery captured twice is kept once, and every repeat gets back the original record ID as its receipt.
  - **Affects:** Applications that enable the webhook dead-letter queue, and authors of custom dead-letter stores.
  - **Action:** None for the built-in store; a custom store that honors `add({ key })` declares `keyedAdd: true`, as described in [docs/dead-letter-store.md](docs/dead-letter-store.md).
  - **Requires:** Nothing beyond this release for the built-in store; a durable store without `keyedAdd` keeps one unkeyed write per capture.
  - **Compatibility:** Failed deliveries of one webhook that share an idempotency key now collapse into one record in the built-in store.
  - **Detail:** [Added engineering detail](#added).
- **Added: resumable erasure jobs.** With `configureForget({ jobs })` every `live.forget` is recorded as its own job under a random reference before any data is touched, so an erasure that fails or dies part-way is listed by `listForgetJobs()` and finished by `resumeForgetJobs()`, one run at a time per job, with failing jobs backing off.
  - **Affects:** Applications that erase user data with `live.forget`, especially with a durable erasure store.
  - **Action:** Configure a job store and call `resumeForgetJobs()` at startup and on a schedule, or set `resumeIntervalMs`; in a cluster, run `live.forget` on every worker, since each process erases and retries its own in-memory state.
  - **Requires:** Nothing beyond this release for the in-memory store; a store that survives restarts implements `ForgetJobStore`.
  - **Compatibility:** Additive and off by default; with a job store, `live.forget` requires `tenantId` and its result carries `job`.
  - **Detail:** [Added engineering detail](#added).
- **Added: background work metrics.** `live.metrics` now reports cron, alarm, poll, derived, effect, outbound webhook and dead-letter work through one bounded schema (counts by result, run times, running and waiting items, oldest waiting age, exhausted retries), exported as `BACKGROUND_METRICS`, so a dashboard shows background work falling behind before throughput does.
  - **Affects:** Operators who scrape `live.metrics` and alert on background work.
  - **Action:** None; add the `svelte_realtime_background_*` series to dashboards and alerts.
  - **Requires:** A registry gauge with `set` for the gauges.
  - **Compatibility:** Additive; the existing cron series are unchanged.
  - **Detail:** [Added engineering detail](#added).
- **Changed: adapter and extensions versions.** This release declares `svelte-adapter-uws` `^0.6.0-next.97` as its peer and lists `svelte-adapter-uws-extensions` `0.6.0-next.65` in its compatibility tuple, so an application that keeps an older adapter gets a peer conflict on upgrade until it moves the adapter into that range together with realtime.
  - **Affects:** Every application upgrading to this release.
  - **Action:** Install `svelte-adapter-uws@0.6.0-next.97` together with this release; applications that use the extensions packages move them to `svelte-adapter-uws-extensions@0.6.0-next.65` at the same time.
  - **Requires:** `svelte-adapter-uws` `^0.6.0-next.97`.
  - **Compatibility:** Breaking for installs that keep an older adapter, and for extensions alarm stores older than `0.6.0-next.65`, which lack the execution methods `configureAlarm` now requires. The tuple is listed under [version compatibility](README.md#version-compatibility).
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: clustered smooth ownership.** Clustered smoothed entities keep running with the Redis coordinator from `svelte-adapter-uws-extensions`, which declares no ownership version, on the pre-v1 ownership path with one warning, while a coordinator declaring `ownershipVersion: 1` gets fenced epoch ownership that stops a replaced owner's late broadcasts during a takeover.
  - **Affects:** Clustered deployments that install a coordinator on `platform.smooth`.
  - **Action:** None for the extensions Redis coordinator; a custom coordinator declares `ownershipVersion: 1` and implements [fenced ownership](docs/smooth-cluster.md), or resolves exactly `true` or `false` from both lease calls.
  - **Requires:** Nothing beyond this release on the pre-v1 path; fencing needs a coordinator implementing `SmoothCluster` with `ownershipVersion: 1`.
  - **Compatibility:** A coordinator declaring another version, missing a lease method, or answering a lease call with anything but `true` or `false` now fails closed.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: tenant-scoped erasure.** When a tenant resolver, a `configureForget` store or an enabled webhook dead-letter store is configured, `live.forget(userId, opts)` now requires `opts.tenantId` and rejects with `INVALID_REQUEST` before purging anything, instead of silently erasing the untenanted scope and reporting success for a call that named no tenant.
  - **Affects:** Multi-tenant applications and applications with a durable erasure or dead-letter store.
  - **Action:** Pass `tenantId`, or an explicit `null` for the untenanted scope, on every `live.forget` call.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Breaking for calls that omitted the tenant under these configurations; unchanged otherwise.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: upload limits and context views.** The upload frame cap now arrives on the first RPC or upload response so later uploads start at the full cap, `live.upload()` rejects a non-integer `maxBufferedChunks` at declaration, and RPC contexts expose their platform view as a plain object that inherits from the platform rather than read-only per-call properties.
  - **Affects:** Applications that declare uploads with custom buffering or inspect `ctx.platform` properties.
  - **Action:** Declare `maxBufferedChunks` as a positive integer; no other change is needed.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** An invalid `maxBufferedChunks` now fails at startup; the default upload quotas are covered in their own entry.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: cross-session upload quotas.** `live.upload()` now bounds admitted uploads per signed-in user (16), per tenant (100) and per process (1,000), and unread buffered bytes per tenant and process, so one user or tenant holding stalled uploads across many sessions can no longer occupy the handler slots and memory every other caller needs.
  - **Affects:** Applications with upload endpoints that run many uploads at once per user, tenant or process.
  - **Action:** Raise `maxConcurrentPerUser`, `maxConcurrentPerTenant` or `maxConcurrentTotal` (or pass `Infinity`) where legitimate traffic exceeds the defaults, and stop handlers on `ctx.abortSignal` so a cancelled upload frees its slot.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Starts over a limit fail with `TOO_MANY_UPLOADS` or `OVERLOADED`, and an upload counts against its session until its handler returns.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: idempotency capacity per identity.** The in-process `live.idempotent` store divides its 10,000 slots between tenants and identities and gives cron and alarms pools of their own, so a caller at its own share replaces only its own envelope-key result, every other limit refuses the new key, and no caller's traffic re-runs another caller's accepted effect.
  - **Affects:** Applications using `live.idempotent` with the default in-process store.
  - **Action:** Use a shorter `ttl`, a tenant resolver or a durable idempotency store when one identity keeps more than 100 results inside a tenant, or 1,000 without tenants, within the TTL, or when anonymous traffic can fill the store.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** A retry of a key its caller has replaced runs the handler again; a new key at a limit fails with `IDEMPOTENCY_CAPACITY` before its handler runs, with `retryAfter` when the caller's own share is full, and an offline replay told to wait longer than 30 seconds stays queued and is reported through `onReplayError`.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: bounded effects and webhooks.** Each `live.effect` now runs at most 32 calls at once with 10000 queued and gives back a slot pending past 30 s, and each outbound webhook at most 64 deliveries with 10000 queued, so a stalled handler or endpoint holds bounded work, and a publish past both limits is rejected and reported.
  - **Affects:** Applications with `live.effect` or `live.webhooks.outbound` handlers that can fall behind their source topics.
  - **Action:** Set `timeoutMs` above the longest run, or to `Infinity`, on an effect whose calls legitimately run longer than 30 s or must never overlap; raise `maxConcurrent` or `maxQueued` where a webhook carries more than 64 events per delivery time (128 events/s to a 500 ms endpoint) or an effect needs more than 32 calls at once.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Calls past the new limits are skipped and reported instead of piling up (webhook events through `onFailure`); an effect call pending past 30 s gives its slot back while its handler runs on, reported as `TIMEOUT`, so the next call can overlap it. Other behavior is unchanged.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: bounded RPC admission.** Each worker now runs at most 32 calls per connection, 256 per function and 1024 in total, queues 32 per connection and 256 in all, refuses the rest at once with `OVERLOADED`, and the client keeps at most 256 calls awaiting a response, so a slow dependency holds bounded work instead of arrival rate times latency.
  - **Affects:** Applications whose functions can run many calls at once on one worker or one connection, including parallel batches above 32 calls, and clients that keep more than 256 calls in flight.
  - **Action:** Pass `ctx.abortSignal`, which fires at a call's deadline or when its connection closes, to slow work. Raise the limits with `realtime({ rpc })`, per function with `live(fn, { perRouteConcurrent })`, or on the client with `configure({ rpc: { maxPending } })` where legitimate load exceeds them (`0` disables a limit); handle `OVERLOADED`, which carries `reason` and `scope`, like other transient refusals.
  - **Requires:** Server and client from this release for `reason` and `scope` on the client error.
  - **Compatibility:** Calls past the limits are refused before they run instead of piling up; a function's `timeout` is now the call's budget on both ends, and the server fires `ctx.abortSignal` within 250 ms after it. Other behavior is unchanged.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: stream resume from a replay buffer.** A stream that declares `replay` now takes a replay on resume only when the buffer can answer the whole gap, and otherwise reloads through its loader instead of calling `delta.fromSeq`, so a trimmed or restarted buffer no longer leaves stale rows and a `live.flag` resumes to its newest value.
  - **Affects:** Applications that declare streams with `replay` and expose `platform.replay`, especially those that also declare `delta.fromSeq`.
  - **Action:** Declare a stream that resumes its gaps through `delta.fromSeq` without `replay` and publish its events with their own `seq`; where `platform.replay` is installed, a stream that declares both resumes from the buffer or its loader, and it warns in dev.
  - **Requires:** Nothing beyond this release. Against an older server the client discards a crud or latest replay with a hole and reloads, while a set stream applies its newest entry; that includes an older server's `delta.fromSeq` answer, which is not marked, when its events are not numbered on from the cursor.
  - **Compatibility:** Behavior change: with a replay buffer, a buffer that cannot answer, including one whose store is unreachable such as during a Redis outage, now sends the resume to the loader, not to `delta.fromSeq`; a stream without a buffer uses `delta.fromSeq` as before.
  - **Detail:** [Changed engineering detail](#changed).
- **Changed: tenant-scoped subscribe gates.** With a tenant resolver, a subscribe gate now sees the logical topic, so a pattern written against topic names keeps matching instead of letting a tenant session subscribe to another organization's topics, and a tenant-scoped subscribe that bypasses the hooks from `realtime()` fails closed.
  - **Affects:** Applications that configure `realtime({ tenant })`, especially those that export their own `subscribe` or `subscribeBatch` hook.
  - **Action:** Export the hooks with the others in hooks.ws, `export const { open, message, close, subscribe, subscribeBatch, unsubscribe, init, shutdown } = realtime({ tenant, subscribe: yourGate })`, instead of exporting your own gate; a rule that matched `@t/` wire topics now sees topic names with `ctx.tenantId`, and a presence or cursor hook it calls takes `ctx.wireTopic`.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Breaking with tenancy: until the hooks are exported, every tenant-scoped stream, document and smooth subscribe fails with `TENANT_GUARD_REQUIRED`; a raw subscribe to another tenant's topic, or any tenant-scoped topic of an untenanted connection, is refused with `FORBIDDEN`.
  - **Detail:** [Changed engineering detail](#changed).
- **Fixed: resume cursor of fromSeq streams.** A stream that resumes through `delta.fromSeq` keeps its own cursor when an answer carries no numbered event, instead of taking the replay buffer's unrelated counter, so a later resume no longer delivers events the client already has again or skips the events between its cursor and that counter.
  - **Affects:** Applications whose streams declare `delta.fromSeq` without `replay` on a platform that installs `platform.replay`.
  - **Action:** None for a stream that publishes its live events with their own `seq`; one that does not publishes them with it, since the client's cursor otherwise follows the adapter's counter rather than the numbering `delta.fromSeq` reads.
  - **Requires:** A server from this release.
  - **Compatibility:** Fixed behavior; an incremental answer, from the buffer or `delta.fromSeq`, no longer moves the cursor back, and a loader answer still sets it.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: delta hooks scoped to their topic.** `delta.version`, `delta.diff` and `delta.fromSeq` now receive the `ctx` and arguments the stream's loader receives after their cursor, so a stream whose topic factory returns `'audit:' + orgId` answers a resume with the changes of its own topic, where the documented `delta.fromSeq` example read every organization's events.
  - **Affects:** Applications that declare `delta.diff` or `delta.fromSeq` on a stream with a topic factory, especially those that copied the documented example.
  - **Action:** Filter such a hook by the `ctx` and arguments it now receives, as the README example does; one declared with at most one parameter warns in dev.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Additive for a hook that declares only its cursor; a hook whose second parameter has a default value now receives `ctx` in that slot, so move such a parameter into a closure.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: replay buffer for every publisher.** A publish to a replay stream's topic now writes the buffer when the publishing process has no local subscriber of it, as with a tenant-scoped publish from a cron leader or a resolved factory topic, so a resume answered from the buffer no longer misses events published on another replica.
  - **Affects:** Clustered applications with replay streams, especially multi-tenant ones and those whose topics come from a factory.
  - **Action:** None; a topic factory with a leading literal namespace and one argument per segment, such as one returning `'chat:' + roomId`, is covered from its declaration.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Fixed behavior; these publishes now go through `platform.replay.publish`, which numbers them in the buffer. A process that has not loaded the stream's module still publishes without it.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: presence and multiplayer consistency.** Sticky presence, multiplayer selections and multiplayer locks now stay consistent between live members, late joiners and replicas, because payloads keep their exact bytes on the Redis roster, refused entries are never broadcast, oversized lock names are rejected, and updates for departed or erased members stop instead of reappearing later.
  - **Affects:** Applications using presence, multiplayer selections or locks, especially across replicas.
  - **Action:** None.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Unchanged contract; lock names over 128 UTF-8 bytes are now rejected.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: tenant isolation and subscription release.** Erasure, push routing and dead-letter records stay within their own tenant, and a stream or document subscription that is refused, closed or failed now releases its adapter membership and grant, so a later subscribe on the same socket is judged afresh and sibling streams keep their events.
  - **Affects:** Multi-tenant applications and applications whose stream loaders can refuse a subscriber.
  - **Action:** None.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Unchanged contract; refused subscriptions no longer leave membership behind.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: metrics and documentation accuracy.** RPC and upload metrics now count calls refused before they run and record exactly one terminal outcome per upload, structured error details survive upload reauthorization, and the documented extension import paths and alarm example name modules the extensions package really exports, so copied examples resolve without edits.
  - **Affects:** Operators reading RPC and upload metrics, and developers copying extension examples.
  - **Action:** None; dashboards may show refused calls that were previously missing.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Unchanged contract; metric totals now include refused calls.
  - **Detail:** [Fixed engineering detail](#fixed).

- **Fixed: unchanged client rows stay silent.** A versioned CRUD row that the client already holds no longer notifies Node subscribers again, so repeated stale events avoid downstream work, while optimistic confirmations and accepted or refused queued writes still settle and native count gates pin batching, encoding and replay work.
  - **Affects:** Node subscribers to versioned streams and package maintainers.
  - **Action:** None.
  - **Requires:** The client from this release.
  - **Compatibility:** Matches browser behavior; optimistic settlement is unchanged.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: SvelteKit 2 development finds live functions.** Under `vite dev` on SvelteKit 2, a server `load` or endpoint that calls a stream's `.load()` now finds its live functions on a cold or warm Vite cache instead of failing with `NOT_FOUND`, because the server runtime is loaded once in Node and shared by routes, WebSocket hooks and live-module reloads.
  - **Affects:** SvelteKit 2 applications that call `.load()` during SSR in development.
  - **Action:** None.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Unchanged contract; production builds and SvelteKit 3 already found them.
  - **Detail:** [Fixed engineering detail](#fixed).
- **Fixed: transport hook bundle size.** A shared `src/hooks.js` that exports `realtimeTransport()` now adds about 1 KB brotli to each page's browser bundle instead of pulling the entire realtime server and client runtimes into it, because the hook imports only the two error classes it serializes and recognizes them across module copies.
  - **Affects:** Applications that follow the typed error transport recipe in a shared `src/hooks.js`.
  - **Action:** None; rebuild to get the smaller bundle.
  - **Requires:** Nothing beyond this release.
  - **Compatibility:** Unchanged contract; the encoded tuples are identical.
  - **Detail:** [Fixed engineering detail](#fixed).

<!-- consumer-release-summary:end -->

### Added

- `runCrdtConvergence` from `svelte-realtime/sim` executes genuine concurrent Yjs map, array and text edits through production `live.doc` handlers and native loopback WebSockets. It checks the authoritative server and each client against an independent operation ledger and each other under seeded reorder/duplicate delivery, with lost/corrupt-update controls, actual work counts and file/version provenance. The runner loads lazily and Yjs is a runtime dependency. See [CRDT convergence checks](docs/crdt-convergence.md) for the supported isolated-process composition.

- `live.smooth({ hitTest: { resolveShot } })` supplies bounded shot timing to application-owned projectile simulation through the existing `shoot()` path. Callback-scoped command and event methods expire when the callback or ownership ends.

- Aggregate erasure resets change keyed-noise generations. Optional `realtime({ aggregateGenerationStore })` restores shared durable generations before publication and uses one store-issued `live.forget(..., { aggregateErasure })` token across workers and retries, with bounded concurrent reset state and stale hydration/output fences.
- Every client store exposes a readonly `.current` value. Svelte 5 reactions subscribe automatically, including state classes, mapped and combined stores, connection indicators and room sub-streams. Plain reads use cached state without wire subscription churn; the Svelte store contract and `rune()` alias remain available.

- The README Quick start command, version-compatibility table and install commands are generated from the installed adapter's `docs/compatibility.v1.csv`; the 0.5 row states this package's own `^0.5.11` adapter floor, and the table names adapter releases that documented features need beyond the current tuple. `node scripts/check-compatibility.js` runs in the check chain, applies the adapter's manifest row rules, and fails when the installed adapter's native pin, `engines.node` or dist tag disagree with its manifest, when those README blocks, the scaffolder tuple in `src/cli-utils.js`, `docs/first-run.md`, the adapter peer floor, the extensions development floor, `engines.node`, the README's native Node floor or the floors stated in `docs/0.6-upgrade.md` disagree with the manifest's current row, or when the README states an ecosystem install command, pin, dist-tag or uWebSockets.js source outside the generated blocks. `--write` regenerates the README blocks and the stated floors. `prepublishOnly` runs it with `--release`, which also requires the package version to be the svelte-realtime release the manifest declares and no documented feature to need a newer adapter.

- `live.metrics` registers one bounded schema for background work, exported as `BACKGROUND_METRICS` and documented in [Background work metrics](docs/background-metrics.md): `svelte_realtime_background_total{kind,result}`, `svelte_realtime_background_duration_seconds{kind,result}` (buckets from 1 ms to 1 h, observed for items that finished), `svelte_realtime_background_inflight{kind}`, `svelte_realtime_background_queued{kind}`, `svelte_realtime_background_oldest_age_seconds{kind}` and `svelte_realtime_background_retries_exhausted_total{kind}`. This package reports the kinds `cron`, `alarm`, `poll`, `derived`, `effect`, `webhook` and `dlq` (dead-letter replays, and the depth and age of the built-in store); `job` and `task` belong to the durable work of svelte-adapter-uws-extensions. `result` is one of `ok`, `error`, `timeout`, `skipped`, `rejected` or `coalesced`. An outbound webhook whose last allowed attempt fails counts as exhausted. No label carries a topic, path, tenant, user or payload; the running and waiting gauges are written at most once per microtask, and nothing reads the clock for background work while metrics are off. Gauges are per process: sum `inflight` and `queued` across processes and take the largest age. The `MetricsRegistry` type declares the gauge `set` these series need. The metrics reference moved from the README to [docs/metrics.md](docs/metrics.md).

- `configureForget({ jobs })` records every `live.forget` as an erasure job in a `ForgetJobStore` (`true` selects `createForgetJobStore()`, an in-memory store of at most `max` jobs, default 10000, that drops the oldest completed or abandoned job for a new one, then the oldest exhausted one with a `forget.job-evicted` event, and refuses a new job, with `FORGET_JOB_FAILED` and nothing erased, while every held job is pending or failed). The job is written before any surface is touched (`FORGET_JOB_FAILED` and nothing erased when that fails); the outcome is written after, and a completed or abandoned job keeps nothing user-derived (user id, cascade, audit hash); durable stores delete such jobs after a retention window, and `hashKey` is strongly recommended with jobs. Every call is its own job under a random UUID. Failures carry the reference as a non-enumerable `job` property outside `details`, `forget.incomplete` gains a `job` attribute, and `forget.job-unrecorded` reports an outcome the store could not record.

- The job store tracks an erasure's shared steps (the durable store, a dead-letter store other than the built-in one), which any process can finish and which must tolerate concurrent calls for the same user; a job is `completed` when they are done. A run holds a job under a one-minute lease timed by the store's own clock (`begin`, `claim`, `renew`), renewed every 20 seconds for as long as the run goes on with one renewal in flight; a run going on for 15 minutes is reported as `forget.run-overdue` every 15 minutes and keeps its job. `abandonForgetJob(id)` asks the store to cancel a run that holds the job (`abandon` resolves `'cancelled'`) and cancels a run of this process at once; a run elsewhere learns it from its next `renew`, which resolves `'cancelled'`. A cancelled run starts no further step, the durable `purgeUser` gets an `AbortSignal`, the run rejects with `FORGET_CANCELLED` and the job ends abandoned, or completed had the run finished every step, whichever process asked. A run that stalled past its lease and lost the job to another run gets `false` from `renew` and just stops: no further shared step, no outcome written, nothing abandoned, `FORGET_INCOMPLETE` to its caller, while the new holder finishes the job. A run keeps a lease that ran out until another run claims the job, so abandoning such a job cancels that run too. A cancellation drops the job's user id at once; a cancelled job whose run died is marked abandoned by the next `claim` or `due`, and one whose run records a failure by `fail`. The store remembers the run a cancellation abandoned, so a stalled run that wakes after its job was swept still ends with `FORGET_CANCELLED`, as does a run whose failure or completion lands on a cancelled job. Stores also implement `get({ id })`. `complete` and `fail` apply only for the run holding the lease.

- In-memory steps (push, presence, rate limits, idempotency, smooth state, aggregates, named CRDT documents, the built-in dead-letter store) stay with the process that ran `live.forget`: with a job store configured, it keeps the ones that failed and retries them by itself with a doubling delay, and goes on after the store is cleared; without one, a failed in-memory step is only reported. Aggregates and documents keep progress per holder (each aggregate or window, each document of each declaration), and the first run records which exist, so a retry runs only the holders that failed among them, never resets or drops one again, and never touches one registered or loaded since; a holder that can never succeed (no erasure policy, no `drop`) is set aside as `blocked` and reported once. Owed steps show in the `local` field of `listForgetJobs()`, and jobs the store has no record of come first with `status: null` within the limit (looked up with concurrent `get` calls, and left out when the work finishes during the lookup); after 24 failed tries, or with only blocked holders left, they stop and `forget.local-exhausted` reports it. Exhausted work is dropped after a day or on `configureForget(null)` (`forget.local-dropped`), and the oldest exhausted job makes room when a process owes 10,000, never a job still being retried (`forget.local-dropped`). Timers stop on shutdown and start over on module reloads.

- `listForgetJobs()` returns jobs without user ids and with `rowsAffected` summed over all runs. `resumeForgetJobs()` retries this process's due in-memory steps, then jobs whose shared steps are due - failed ones past `retryAt`, with a delay that doubles per attempt from one second to an hour, and pending ones whose lease expired - earliest due first, or one job by `id`; `resumeForgetJobs({ exhausted: true })` reruns every exhausted job and exhausted in-memory steps. `configureForget({ resumeIntervalMs })` runs it on an interval. A job that fails on 24 runs becomes `exhausted` and is reported as `forget.job-exhausted`; `abandonForgetJob(id)` gives up an open job, drops its user id and this process's in-memory steps for it. A resume validates the stored cascade like `live.forget` does and fails a damaged job with `INVALID_REQUEST`.

- The opt-in `configureForget({ timeoutMs })` bounds every store call an erasure waits on, with or without a job store, so a hung durable store fails its surface instead of holding `live.forget` forever; without it nothing is bounded, as before. A job record that lands after its `begin` timed out or rejected (a lost reply) is abandoned, so an erasure refused with `FORGET_JOB_FAILED` does not run later. A durable purge that commits after its timeout still publishes the owner changes in its result (or in the error of a purge that fails late).

- Dead-letter captures into a store that declares `keyedAdd: true` carry a `key`: the failed delivery's `idempotency-key` header value, which is the webhook's `idempotencyKey` callback result or the adapter's SHA-256 (HMAC-SHA-256 with `secret`) over topic, event and the transformed JSON body. The delivery runs with wrappers that record that value, so the header and the key cannot differ; a delivery that failed before the key was computed derives it from the recorded payload, and a delivery without a usable key is captured unkeyed. The key is derived from the webhook config as the delivery reads it, so it matches the secret the delivery signed with, and an `idempotencyKey` callback that throws or does not settle within `callbackTimeoutMs` gives one unkeyed write and a `webhook.dead-letter.key-unavailable` event. Keys are scoped to `webhookId` and the tenant scope of the topic: while a keyed record is retained, `add` with the same webhook, scope and key returns the existing record ID without writing or comparing content. Records expose `key`, a key is released with its record (replay, `remove`, eviction, TTL, `purgeUser`, `clear`), and erasure tombstones still drop a repeated write for an erased user. The webhook capture runs after the delivery gave its lane slot back, waits for an asynchronous `add` and repeats a keyed write it rejects after 100 ms and 500 ms before reporting `webhook.dead-letter.persist-failed`; an `add` that throws at once is reported without a repeat, and a store without `keyedAdd` gets one unkeyed write. At most 1000 capture writes are in flight per process; a capture past that is reported as lost the same way.

- `sourceGap(platform, topic, { source, reason, jitterMs })` reports lost delivery from an external change source over the subscribed data topic with `seq: false`. Mounted streams discard their resume cursors and reload authoritative state through the coalesced, de-herded gap-recovery path without merging the reserved signal into application data.

- Degradation mitigation and recovery notices accept bounded `messageKey` and typed `messageParams` fields for application-owned localization catalogs, while preserving `bannerCopy` as the source-English fallback. Invalid notice fields are omitted independently. The browser fixture covers localized transition announcements, action gating, focus-preserving recovery, and stable retry deadlines.

- `live.smooth({ onEmpty })` calls a synchronous teardown hook when an instance discards a room after its last entity or local subscriber leaves, giving per-room simulation state a reliable cleanup edge without treating an ownership handoff as room death.

- `live.aggregate` and `live.derived` accept `onSubscribe` and `onUnsubscribe` lifecycle hooks, including per-window aggregate outputs. Subscription fires only after a successful initial snapshot or replay; release reports remaining observers on that worker for expiring per-worker observer leases.

- `live.stream(topic, loader, { merge: 'crud', rowVersion: 'rev' })` orders writes to one row by an app-supplied monotonic field: a `created` or `updated` row that is not newer than the held row is dropped, and an older `deleted` is ignored, so replicas delivering two writes in opposite orders no longer leave a client on the older value. Without it crud stays last-writer-by-arrival; the README now says so, and that `seq` numbers delivery per subscriber rather than ordering a topic's events. The `svelte-realtime/sim` completeness check takes the same field through `api.authoritative(topic, state, { rowVersion })`, so a stale row its subscribers dropped is not reported as missing.

- `simulateOffline()` and `resumeOnline()` from `svelte-realtime/client` pause the connection as a dropped network would and reconnect it on demand, so demos and tests can exercise the offline queue and stream recovery without stubbing `WebSocket`. Pausing a socket that just opened does not count toward the fast-close proxy diagnostic.

- `LiveError` and `RpcError` accept explicit bounded JSON `params` and `details`, preserved through RPC, uploads, SSR hydration and the `createTestEnv` harness. Applications can resolve localized display text from code and parameters while retaining source-English messages for compatibility.

- Declare `Register.user` once to type live contexts, socket user data, guards, stream callbacks, uploads, and generated stream loading options throughout an app. Unregistered bare `LiveContext` and `UploadContext` annotations now default to `any`, matching unregistered callback inference; supply an explicit generic to retain `unknown`.

- Uploads use receiver credits: the client pauses while `maxBufferedChunks` chunks wait for the handler and resumes as `ctx.stream` is consumed, so a handler that awaits a slow sink receives every byte with default options. `FLOW_BACKPRESSURE` now fails only a sender that keeps sending past its credit, or a client without credit support that overflows the queue. A client falls back to the previous upload format once per connection against a server without credits.

- The [upload wire format v1](docs/upload-wire.md) documents chunk, cancel, credit and frame-cap envelopes for clients outside the browser, with executable test vectors.

- `live.upload(fn, { diagnostics: true })` emits debug `upload.stream.started` and `upload.stream.ended` operational events, the latter with the outcome, error code, bytes, chunks and duration of the stream, so a lost upload leaves a server-side trace. Off by default; no payload bytes are recorded.

- `createTestEnv().connect()` clients expose `sendRaw(frame)` and `onMessage(listener)` to drive the real dispatcher with encoded frames.

- A mounted stream reloads its topic in full when the adapter reports a relay gap for it (frames a clustered server lost), spread over the marker's de-herd window and with markers that arrive before the reload sharing it. No application handler is needed.

- Declare client request budgets with `live(fn, { timeout })`, `live.stream(..., { timeout })`, and `live.upload(fn, { timeout })`. Generated stubs carry the budget; per-call RPC overrides retain precedence over function and app-wide defaults.

- Streams expose a `pending` store that turns true only once an attach has taken longer than `pendingDelay` (100 ms by default, `0` for immediate), so a quick load never flashes a spinner. Connection status and errors stay immediate.

- `live.metrics()` registers `svelte_realtime_webhook_dead_letter_failures_total`, counting failed webhook deliveries whose dead-letter write threw or rejected. Each one also emits the `webhook.dead-letter.persist-failed` operational event, so an empty dead-letter store can be told apart from a store that lost records.

- `realtime({ authorizeDelivery })` installs a per-recipient delivery policy on the adapter (`platform.authorizeDelivery`). It receives the live context and a frozen descriptor with `kind` (`message`, `replay`, `snapshot`, `request`), wire `topic` (`null` for requests), `event`, `data`, `binary`, and the `rpc` and a copy of the `args` of the stream that first admitted the topic, kept for frames still held after it left. RPC, upload and protocol responses pass without a check. See [delivery authorization](docs/delivery-authorization.md).

- `deliveryAuthorizationOptions` passes `maxPendingBytes` and `timeoutMs` to the adapter, which validates them. A policy answer reaches the adapter unchanged: a refusal closes with 1013, a throw, non-boolean answer or timeout with 1011. Without the adapter capability, `init` throws. Without an `init` export, `open` installs the policy; a connection the policy cannot be installed for is closed with 1011. The hooks the adapter runs decide: another `realtime()` call's hooks take over once and retire the replaced call for good (a dev reload of `hooks.ws` switches; an unmounted call changes nothing). Different options after install throw in `init` and close connections with 1011 in the other hooks.

- Without an `init` export, both the delivery policy and the strict wire-subscribe check take effect only once a connection reaches a realtime hook; export `init` from `realtime()` so they hold from the first connection.

- `@sveltejs/kit` 3 joins the supported peer range (`^2.0.0 || ^3.0.0`). The Vite plugin, the compatibility matrix and the scaffolder cover SvelteKit 3 on Vite 8.

### Changed

- The adapter peer range moves to `svelte-adapter-uws@^0.6.0-next.97`. The scaffold pin, the README compatibility row, the upgrade guide floor, the generated first-run transcript and the test fixtures follow it; the tuple pairs it with `svelte-adapter-uws-extensions@0.6.0-next.65`, which development now uses. The compatibility check reads the adapter manifest's `sveltekit`, `realtime_adapter_floor` and `extensions_adapter_floor` columns; the release a row pairs with must declare `^` plus that row's `realtime_adapter_floor` as its peer, and the range must admit the row's adapter.
- Clustered smoothed entities use fenced ownership with a coordinator implementing `SmoothCluster` with `ownershipVersion: 1`: monotonic ownership epochs, duration-bounded leases, and conditionally fenced publishes and snapshots. A coordinator that does not declare `ownershipVersion`, such as the Redis coordinator in `svelte-adapter-uws-extensions` `0.6.0-next.65`, keeps working on the pre-v1 boolean ownership path and logs one warning: a tenure ends when a lease call answers false or the owner stops (every case is listed under [pre-v1 coordinators](docs/smooth-cluster.md#pre-v1-coordinators)), relays are deduplicated per owner instance, each instance continues its own relay sequence across tenures, and a replaced owner's late broadcasts are not fenced. A lease answer other than `true` or `false` fails closed with `REALTIME-ERR-SMOOTH-LEASE-ANSWER`, where 0.6.0-next.91 read a truthy answer as ownership and any other answer as none. A coordinator declaring any other version, or missing a lease method, fails with an upgrade error. Single-instance behavior is unchanged.
- CI follows maintained Node majors through a checked lifecycle table and runs native, browser, lifecycle and recovery suites on every runtime leg. Compatible Svelte, SvelteKit, Vite and adapter versions are installed with each package separately at its floor and latest version, with exact tuples retained in the results. See [runtime and peer coverage](docs/ci-support.md).

- `live.effect` runs at most `maxConcurrent` calls at once (default 32) and queues at most `maxQueued` more (default 10000) in publish order, and a call still pending `timeoutMs` after it started (default 30000, at least 100) gives its slot back, reported once per deadline check as `TIMEOUT` to `onError('effect', err)` and as `reactive.effect.timeout`, while its handler keeps running and its late result is ignored; a late rejection is still reported through `onError`. The next call then runs alongside it, so `maxConcurrent: 1` serializes calls only with `timeoutMs: Infinity`. Released calls count against a total of twice `maxConcurrent` calls alive, and stay in the running gauge until they settle: an effect whose calls never settle stops starting calls until one settles, which shows in its queued and oldest-age gauges and as `OVERLOADED` once `maxQueued` calls wait. A handler returning a thenable that is not a native promise is settled through `Promise.resolve`, so a `then` that throws or settles twice is a failed or single call. With `overflow: 'reject'` (default) a publish past both limits skips its call; the first skip of each overflow episode reaches `onError('effect', err)` as a `LiveError` with code `OVERLOADED` and emits `reactive.effect.overflow`, and `reactive.effect.overflow.ended` reports the count once the queue is back to half of `maxQueued`, which ends the episode. `overflow: 'coalesce'` replaces the newest waiting call instead. Queued calls keep the async context of their publish. `Infinity` lifts either limit. Running, waiting, rejected and coalesced calls appear in the background work metrics.

- `live.webhooks.outbound` takes `maxConcurrent` (default 64; a delivery keeps its slot through its retries, backoff and timeouts, so a webhook carries at most `maxConcurrent` events per delivery time, 128 events/s to a 500 ms endpoint, and with a leader this is the cluster's ceiling) and `maxQueued` (default 10000) per webhook; an event past both limits is not sent and goes to `onFailure` with `OVERLOADED` and attempts 0, with `webhook.delivery.overflow` once per episode; it is not written to the dead-letter store, so an overflow burst cannot evict the deliveries that failed. Queued events keep the async context of their publish, and `Infinity` lifts either limit. Running, waiting, rejected and coalesced deliveries appear in the background work metrics.

- Wire calls pass RPC admission after their path resolves and before guards, middleware or the handler run. A text call, batch entry, binary call, fire-and-forget call or stream subscribe holds one place in its connection (`perConnectionConcurrent`, default 32), its function (`perRouteConcurrent`, default 256) and the worker (`globalConcurrent`, default 1024), checked in that order, until its handler settles; a stream gives its place back once the subscribe is answered. A call that finds a scope full waits in one FIFO queue per worker (`maxQueue`, default 256), of which one connection holds at most `perConnectionQueue` calls (default 32). A connection past its share is refused at once with `reason: 'queue_full'`, `scope: 'connection'`, a full queue with `queue_full`, `global`; a disabled queue with `reason: 'concurrency_limit'` and the full scope; a queued call that reaches its deadline with `concurrency_limit` and the scope still full. The reply is `{ id, ok: false, code: 'OVERLOADED', error, reason, scope }`, a refused fire-and-forget call gets none, and a refused call runs nothing and holds nothing. Set the limits with `realtime({ rpc })` or `configureRpc()`; each is a non-negative integer, `0` disables it, any other value throws at startup, and raising one starts waiting calls that now fit. `live()`, `live.stream()` and `live.binary()` take `perRouteConcurrent`, read through wrappers; a function registered under two paths is one route. Uploads keep their own limits and take no place. See [RPC admission](docs/rpc-admission.md).

- Every wire call has its own `ctx.abortSignal`, which fires at the call's deadline with `LiveError('TIMEOUT')` or when its connection closes with `LiveError('CONNECTION_CLOSED')`, and never after the call settled. Its controller is created on the first read, so a handler that never reads it allocates nothing. The deadline is the call's server budget, counted from arrival: the function's `timeout`, else `realtime({ rpc: { timeout } })` (default 30000, `0` for none), and the signal fires within one 250 ms tick after it. The function's `timeout` is also the generated client's budget, so a function that declares one stops waiting on both ends together; a per-call `.with({ timeout })` changes only the client's budget. The signal does not answer the call, and the call keeps its place until its handler settles. Work outside a wire call, and loader re-runs, get a signal that never fires. `live.binary(fn, { timeout })` declares a binary function's budget the same way. `ctx` is now an instance of the internal `LiveCallContext` class, so `abortSignal` can be created on demand: pass `ctx` itself to helpers, and note that `{ ...ctx }` copies only its own data fields, not `abortSignal` or any later accessor. `createTestContext()` has an `abortSignal`, and its `abortSignal` option passes one in. A call whose path resolves after its connection closed is refused with `CONNECTION_CLOSED`. `createTestEnv().connect(user)` gives each socket its own copy of `user`, as the adapter does, and the client exposes it as `client.userData`: a test that changes a connection's identity in place changes `client.userData`, not the object it passed.

- The client refuses a call at once with `RpcError('OVERLOADED')`, `reason: 'concurrency_limit'`, `scope: 'client'` and sends nothing while `configure({ rpc: { maxPending } })` calls (default 256, `0` disables) await a response; DevTools records the refusal as a failed call, and inside `batch()` only that call fails. RPC, binary and batched calls count; stream subscribes, uploads and offline replays do not. `RpcError` carries the `reason` and `scope` of a server admission refusal.

- `live.metrics()` registers `svelte_realtime_rpc_overloaded_total{path, reason, scope}`, counting the calls RPC admission refused by the limit that refused them, and the `svelte_realtime_rpc_inflight` and `svelte_realtime_rpc_queued` gauges by registered `path`, sampled once a second. A refusal also counts in `svelte_realtime_rpc_errors_total` with code `OVERLOADED`, whose labels are unchanged.

- The [error reference](docs/errors.md) gives every runtime error code and every warn or error operational event its cause, consequence, automatic recovery and next action, and indexes whole messages with named placeholders, so a pasted line such as `RPC '<path>' timed out after <value>s` is searchable. Every server, Vite and shared console warning or error either prints through a stable ID or shows the recorded reason it needs no entry, and every computed emission site shows where its value comes from. Generation fails when a new code, failure event, console failure or computed site arrives without guidance or a reason, and sites are keyed by function instead of line, so unrelated source edits no longer stale the reference. The reference links the adapter and extensions references.

- A failing `live.room` history capture, a failed `live.doc` persistence hook without `onError`, and a lazy registration that fails to load now print under stable IDs (`REALTIME-ERR-ROOM-HISTORY-CAPTURE`, `REALTIME-ERR-DOC-PERSIST`, `REALTIME-ERR-LAZY-REGISTRATION`) with a help route to their guided entries. The document line now reads `[svelte-realtime] document persistence failed: <label> <op> for "<topic>"`.

- New projects use sv 1.1.1 and SvelteKit 3. The scaffolder now exits before creating anything on Node 22.0 to 22.16 and on Node 23; it needs Node 22.17+ on 22.x, or Node 24+.

- New projects no longer list `@sveltejs/adapter-auto`; the generated configuration uses svelte-adapter-uws only.

- The upload frame cap (`__cap`) rides the first RPC or upload response on a connection, so an upload after any call sends chunk 0 at the full cap, and a first upload switches to it from chunk 1. The client forgets the cap when its socket drops.

- `live.upload()` rejects a `maxBufferedChunks` that is not a positive integer at declaration.

- With a tenant resolver, a `configureForget` store or an enabled webhook dead-letter store, `live.forget(userId, opts)` requires `opts.tenantId` and rejects with `INVALID_REQUEST` before any purge when it is missing; `tenantId: null` still selects the untenanted scope. Previously an omitted tenant erased the untenanted scope and reported success. Calls without these configured surfaces keep the optional scope.
  **Action required:** applications with a resolver or erasure store pass `tenantId` (or an explicit `null`) on every `live.forget` call.

- RPC contexts build their operation-scoped platform view as a plain object inheriting from the platform instead of defining read-only properties per call. The correlation guidance pairs `ctx.requestId`, a client-chosen label that can collide or be reused, with `ctx.connectionId`.

- The README links to the shared translation and privacy integration contracts point at their current location in the adapter's `docs/` folder (`docs/translating.md`, `docs/privacy-integration.md`).

- The room enumeration docs name `live.room({ enumerable: true })` with `rooms()` / `list()` as the read of a room's occupancy from outside it: a room absent from the view has no subscribers, `count` counts data-stream connections and carries no identities, and the extensions `createPresence()` store does not see room membership. They no longer claim `list()` serves a `+page.server` load; both reads run in the browser, and the server render gets an empty view.

- The [Svelte 4 support profile](docs/svelte-support.md) is checked with svelte-check 4 (4.7.7, previously 3.8.6).

- `invalidateOn` and `staleAfterMs` reloads and per-argument `live.derived` recomputes run inside the `live.middleware` chain, so a store the app opens there with `AsyncLocalStorage.run()` belongs to a subscriber of the topic instead of the publish or timer that triggered the re-run. Middleware tells re-runs apart by `ctx.rerun` (`null` on client calls, else `'invalidateOn'`, `'staleAfterMs'` or `'derived'`; `createTestContext({ rerun })` builds one). Each re-run runs once per topic under the earliest subscriber still subscribed, in the order subscribes completed (a replay or delta resume included), and moves to the next one when that subscriber leaves. A stream reload gets a copy of that subscriber's subscribe `ctx`; a derived recompute gets a fresh `ctx` with `ws: null`. Middleware that returns without calling `next` skips the re-run, publishing nothing. Middleware that throws before `next` refuses that subscriber and the re-run tries the next; when all are refused the re-run is skipped and the error reaches the stream's `onError`, or the server error handler for a derived recompute. Stream reloads keep the subscribe's `requestId`; derived recomputes carry no subscriber's. Re-runs skip the module guard and `beforeExecute` and are not counted against the per-connection RPC rate limit.
  **Action required:** middleware that charges quotas, rate-limits or audits per call should check `ctx.rerun`, and middleware that reads `ctx.ws` should allow `null`.

- A stream subscriber that resumes from a replay or a delta arms the stream's `staleAfterMs` watchdog and `invalidateOn` watchers the same way a loader run does. Before, a topic whose first subscriber resumed this way was never reloaded. A socket that closes while its resume is still awaiting arms nothing.

- The unsequenced delivery policy covers rooms list deltas, cron ticks, derived and aggregate recomputes, `invalidateOn` and `staleAfterMs` reloads, inbound webhooks, the room-action `ctx.publish` shorthand and `ctx.publishThrottled` / `ctx.publishDebounced`. These frames carry no adapter sequence on a single worker either and take no publish options, so an app that needs a sequenced frame publishes it with explicit options through `ctx.platform.publish`.

- The README's documentation paths send "Add realtime to an existing app" to the README's own manual setup, which the release checks build and run on SvelteKit 3 and, with the `svelte.config.js` it now shows for existing projects, on SvelteKit 2.

- The in-process `live.idempotent` store divides each tenant's share between identities (anonymous callers per connection): 100 per identity inside a tenant, 1,000 without tenants, with the last tenth of each share kept for small holders. A caller holding its whole identity share replaces its own oldest cached result instead of being refused, so one identity can no longer lock its tenant, or an app without tenants, out of keyed calls, and a busy caller keeps working. At every other limit (the store, the tenant, a reserve) a new key is refused with `IDEMPOTENCY_CAPACITY` before its handler runs and every cached result stays, so no caller's traffic evicts another caller's result. Only a result for a client envelope key is replaced; a `keyFrom` key may be shared between callers, so its result is never given up and its owner is refused instead. Server-side calls without a user (`.load()`, form actions) share one identity-sized bucket per tenant that never replaces. Cron jobs and alarms have pools of 1,000 slots of their own that callers cannot fill; with a tenant resolver each tenant's alarms may hold 100 of theirs. With `live.metrics(...)`, `svelte_realtime_idempotency_capacity_total{outcome}` counts `replaced` and `rejected` admissions.
  **Action required:** a caller that keeps more than 100 cached results inside a tenant (1,000 without tenants) within the TTL loses its oldest envelope-key result, and a retry of that key runs the handler again; with only `keyFrom` results it is refused instead. Without tenants, anonymous traffic over a few dozen connections can fill the store and refuse new keys until results expire. Use a shorter `ttl`, a tenant resolver, sign-in for keyed calls or a durable idempotency store where this matters.

- In the in-process `live.idempotent` store, a refusal at the caller's own share says so and carries `retryAfter`, the milliseconds until the earliest of its results can expire, counting a running call as committed now, and none while a call on a key of its own still runs, since that one can be replaced once it finishes.

- The offline queue honours the `retryAfter` of an `IDEMPOTENCY_IN_PROGRESS` or `IDEMPOTENCY_CAPACITY` refusal, waiting that long, at least one second, and backs off from one second, doubling up to five minutes, after a refusal without one; each wait runs from its refusal, and the queue is not retried before the last of them ends (or the rest of a `concurrent` or `batch` replay, if that takes longer) while the connection stays up. A call may hold the queue this way for 30 seconds in all, checked at each refusal and counting the time it already waited. A longer wait, or one past that total, sets the call aside: `onReplayError` reports it, the calls behind it replay, and the call stays queued with its stored row and pending caller until its wait has passed. The row records that time, so a page load waits too; the backoff is kept in memory. A set-aside call waits for another call's hold too, unless its retention would end first; a held call whose retention would end first is set aside. A `retryAfter` past the call's retention drops it as `STALE` at once; any other wait past it is cut to one last try up to five seconds before the retention ends, and any refusal of that try drops it as `STALE`. A call that goes up after the calls behind it, or ahead of a held one, keeps `gapDetected` set.

- `live.upload()` bounds uploads across sessions and endpoints by default. `maxConcurrentTotal` defaults to 1,000 admitted uploads per process (previously unbounded) and counts only uploads past authorization, so a burst of starts no longer refuses them all. New options: `maxConcurrentPerTenant` (default 100) caps one tenant's admitted uploads across its sessions with `TOO_MANY_UPLOADS`, and `maxBufferedBytesPerTenant` (default 256 MiB) and `maxBufferedBytesTotal` (default 1 GiB) cap bytes queued in `ctx.stream` and not yet read: a chunk that would pass one fails its upload with `OVERLOADED`, and new starts are refused while the tenant or process is at it. Tenant limits apply only with a tenant resolver; uploads it leaves unscoped share one quota. An upload now holds its process and tenant slot until its handler returns, so a handler that ignores `ctx.abortSignal` keeps occupying it. The four quota options take a positive integer or `Infinity`, and other values throw at declaration. With `live.metrics(...)`, `svelte_realtime_upload_limits_total{limit}` counts refusals by `session`, `process`, `tenant`, `process_bytes` and `tenant_bytes`.
  **Action required:** a process that legitimately runs more than 1,000 uploads at once, or a tenant more than 100, raises `maxConcurrentTotal` or `maxConcurrentPerTenant` (or passes `Infinity`); handlers should stop on `ctx.abortSignal` so a cancelled upload frees its slot.

- `live.upload()` also bounds one signed-in user across sessions: `maxConcurrentPerUser` (default 16) caps the uploads one `ctx.user` id, within its tenant, has admitted with `TOO_MANY_UPLOADS`, so one user opening an upload on every tab or device cannot take the process or tenant slots. An anonymous upload is charged to its connection. A cancelled upload keeps counting against its session, user, tenant and process until its handler returns, so cancelling and restarting cannot exceed `maxConcurrentPerSession`. The chunks a start queued while its authorization ran count against the byte quotas at admission, and a start they would push past one is refused with `OVERLOADED`. `svelte_realtime_upload_limits_total` counts `user` refusals.
  **Action required:** an application whose users legitimately run more than 16 uploads at once raises `maxConcurrentPerUser` or passes `Infinity`.

- A stream with a replay buffer that resumes from its sequence after a reconnect or a resume-grace window takes a replay only when the buffer returns every event after that sequence without a hole, up to the sequence read before the events (a `merge: 'set'` stream needs less, see below). Before, any answer from `platform.replay.since()` was sent as a replay: a buffer trimmed past the client's sequence returned only the later events, so a row created or deleted in the lost part stayed wrong, and a buffer whose sequence restarted below the client's returned nothing while the client kept its old rows and moved its sequence backwards. Such a resume now answers from the loader, whose snapshot replaces the view. This is a behavior change for a stream that also declares `delta.fromSeq`: a buffer that cannot answer, or whose read fails (a Redis outage, for instance), used to fall through to `delta.fromSeq` and now goes to the loader, whose numbering the client can trust; a stream without a buffer uses `delta.fromSeq` unchanged, and declaring both warns once per topic in dev.

- A `live.doc`, `live.map` or `live.array` document keeps an edit that only the previous snapshot writer held when the persist lease moves to another instance. With a cluster coordinator that offers `acquirePersistDetailed(topic)`, the new lease holder loads the stored snapshot, merges it into its replica and sends what it adds to its subscribers and peers before its first write, and keeps retrying that merge until a write succeeds. While the stored snapshot cannot be read, the write waits and retries rather than replacing an edit it has not seen; `onError` reports it as a store failure whose message names the snapshot read and whose `cause` is the loader's error. A coordinator that only offers `acquirePersist` keeps the previous behaviour. `persist.load` now receives `{ signal }` as its second argument, which aborts when the document is erased or torn down; a loader whose second parameter means something else must be wrapped, for example `load: (topic) => repo.get(topic)`.

- On a buffer resume, each event of a `merge: 'set'` stream replaces the whole value, so its replay needs only events after the sequence, in order, the newest reaching the current sequence: a `live.flag`, whose buffer keeps one entry, resumes to the newest set after two or more sets instead of to the replica's own value. A numbered live set that arrives while the resume reads the buffer and is not newer than the replayed one is not applied after it, so the view stays on the newest value.

- A `delta.fromSeq` answer is marked `fromSeq: true` so the client applies it without the buffer's continuity check, and its numbers no longer hide live events of a `latest` or `set` stream that arrived while it was read.

- The client discards a crud or latest buffer replay from an older server that does not continue from the sequence it sent, and subscribes again for a full snapshot; a set replay only has to move forward.

- A buffer that restarted and has already counted past the client's sequence while the client was away still answers with a continuous replay of the new events: the sequence alone cannot tell the two apart, and the per-topic generation some backends keep is not read.

- Live events are still applied in arrival order, and the cursor keeps the highest sequence seen, so an event that arrives after a later one and is still in flight when the socket drops is skipped by the next resume; the README's crud section covers `rowVersion` and its limits.

- `realtime()` returns a `subscribe` hook, and a `subscribeBatch` hook when the application passes a batch gate, and takes the application's own gate as `realtime({ subscribe, subscribeBatch })`. The adapter routes every subscribe through an exported batch hook, so one the application did not write would shadow a `subscribe` hook it exports beside the realtime() hooks. With a tenant resolver the hooks refuse a tenant-scoped topic of another tenant, and any tenant-scoped topic of an untenanted connection, with `FORBIDDEN` before the gate runs, strip the connection's own prefix, and call the gate with the logical topic in the same position, the tenant on `ctx.tenantId` and the subscribed topic on `ctx.wireTopic` (`ctx.wireTopics` in a batch gate, aligned with its topics), which a presence or cursor hook keyed by topic needs to keep its state per tenant. A gate exported directly saw the wire topic `@t/<tenant>/<topic>` on every server-side stream subscribe, so a deny pattern anchored to a topic name never matched and a tenant session could subscribe to another organization's audit stream by passing its id. A stream, document or smooth subscribe of a tenant-scoped connection that does not pass these hooks is now refused with `TENANT_GUARD_REQUIRED`: its membership is undone before the delivery admission ends and its loader never runs, and the server warns once with the fix. A subscribe of a topic the socket already holds runs no hook in the adapter and is not judged. Without an application gate the hooks carry the adapter's side-effect marker, so a deployment on the legacy wire-subscribe policy keeps its grant gate.

### Fixed

- A `delta.fromSeq` answer without a numbered event leaves the client's cursor where it was. The server used to stamp such an answer with `platform.replay.seq(topic)`, a counter in the replay buffer's numbering, and the client took any answer's seq as its cursor, so a stream without `replay` on a platform with a buffer could resume from 0 and receive its events again, or from a stale higher counter and skip events. An incremental answer, from the buffer or `delta.fromSeq`, no longer moves the cursor back; a loader answer still sets the baseline.

- `delta.version(ctx, ...args)`, `delta.diff(sinceVersion, ctx, ...args)` and `delta.fromSeq(sinceSeq, ctx, ...args)` receive the `ctx` and the validated arguments the stream's loader receives. They used to receive only their cursor, so on a stream with a topic factory they could not tell one subscriber's topic from another's. The README's `delta.fromSeq` example and the one in the type declarations read the audit events of every organization after the cursor and answered a resume with other organizations' rows, and both returned bare rows, which the client does not merge. Both now filter by the organization argument and return `{ event, data, seq }` envelopes; the README example checks membership with `live.access.org()` and states that live events are published with `{ seq }` in the same numbering. In development, a stream with a topic factory whose `delta.diff` or `delta.fromSeq` declares at most one parameter warns once that the hook may not be scoped to its topic; a parameter count cannot see rest or default parameters, so it does not refuse the declaration.

- A publish to a replay stream's topic reaches `platform.replay.publish` whether or not the publishing process has a local subscriber of it. A tenant-scoped wire topic `@t/<id>/<topic>` of a static stream was eligible only after a subscriber of that tenant subscribed in the same process, because static topics are registered under their logical name; the lookup now strips the tenant prefix. A topic factory was registered only per resolved topic at subscribe; its declaration now registers the topic pattern, matched by its literal prefix and confirmed by running the factory on the matched arguments, the probe coalescing uses; a topic that another stream declares explicitly, or that a factory stream or channel of another pattern also produces, is never claimed by it. Both need the process to have loaded the stream's module. Such a publish used to go out without the buffer, so a resume answered from the buffer as complete could miss it, for example on a replica where a tenant never subscribed after the cron leader moved. A factory that reads `ctx` or starts with an argument has no pattern and keeps subscribe-time registration. A pattern match never prints the missing replay extension warning, which internal streams with an implicit buffer would otherwise trigger; a registered topic, tenant-scoped or not, still does.

- `realtimeTransport()` imports `LiveError` and `RpcError` from their own modules instead of the server and client entries. A shared `src/hooks.js` therefore adds about 1 KB brotli to the browser bundle, where it previously carried the whole server runtime (about 109 KB brotli in a Vite 8 production build). A browser bundle budget test pins the module set the transport hook reaches.

- `realtimeTransport()` recognizes `LiveError` and `RpcError` by a registry-symbol brand on their prototypes, so it encodes instances created by another evaluation of either class. Development loads the server runtime in Node while the shared hooks module stays in Vite's SSR graph, so an error a live function creates there is such an instance.

- The transport hook documentation states what `realtimeTransport()` covers: errors that a `load` function or form action returns inside its data, which SvelteKit otherwise cannot serialize. A thrown error goes through SvelteKit's `handleError` hook, which decides what `+error.svelte` receives.

- Document persistence failures and unexpected document or smooth plugin import errors return generic internal RPC errors. Server error observers retain the original cause and request correlation without exposing backend exception text or metadata to callers.

- Maintainer Docker lifecycle and chaos verification can select a published-service host with `REALTIME_TEST_DOCKER_SERVICE_HOST` when the test process runs in a separate container. The default remains loopback, actual service ports and shutdown/recovery checks are unchanged, and verification evidence records the selected endpoint.

- Tenant resolver failures return sanitized `INTERNAL_ERROR` RPC responses and release admission without unhandled dispatch rejections. Stream unsubscribe and close hooks use their admitted tenant scope, and failed tenant resolution cannot interrupt upload, smooth, document or push cleanup. Diagnostic sink and console fallback failures remain contained.

- Uploads with `reauthEvery` wait for required pending guard checks before exposing EOF or reporting success. A late denial aborts the upload, and cancellation or disconnect cannot turn into success after the check settles.

- The warning for an uncompilable `piiRedact` topic factory now states that a publish before local topic resolution can send raw data on a single instance as well as in a cluster.

- Document mount bookkeeping bounds completed and pending distinct mounts per document and connection. Re-syncing an existing ID shares its reservation; cancellation keeps pending work counted until it settles.

- Document writes re-evaluate the current access guard, so revoking write rights takes effect without a client requesting another sync. Pending checks cannot write after a newer refusal, mount replacement, connection close or declaration reload. Failed or cancelled syncs release only their own reference and membership claim, preserving other pending mounts.

- The demo scaffolder fetches an immutable source commit and verifies its detached identity before running installation, preflight or build commands. Moving the demo repository's default branch cannot change the template in an existing CLI release.

- Oversized incoming RPC batches return one bounded envelope error and take one connection admission place before the configured `beforeExecute` rate gate. Rejection never walks or echoes their entries, then ends the malformed connection with policy close `1008`; its outstanding calls fail promptly even for clients that ignore batch-level notices. Valid batches retain per-call correlation. Custom transports must respect the 50-call bound.

- Dynamic `piiRedact` pattern matches fail closed when a custom projection throws, before replay storage or cluster relay. Explicit string-topic siblings retain their own policy; unrelated factories and ad-hoc publishers must use non-overlapping namespaces. Coalesced publishes retain redacted data when the relay falls back to ordinary publication.

- Versioned CRUD events that do not change client state emit no value notification outside the browser animation-frame path. Pending optimistic writes retain their normal confirmation and settlement behavior. Native I/O count gates pin batch entries, payload serialization, derived recomputation and cursor recovery independently of subscriber count.

- The degradation notice fixture keeps an unavailable action focusable and refuses pointer, keyboard, and form submissions until recovery. Its guidance preserves focus when availability changes. Missing or unknown recovery metadata uses a restored fallback from the selected application catalog.

- Development SSR reloads re-register live handlers when route changes replace the module graph. Deleted live files stay unregistered, and guards added during reload are enforced before handlers run. Calls that cross a handler or guard change fail with `UNAVAILABLE` before stale subscription work or results can escape. A completed batch stream whose result is refused releases its subscription ownership while keeping independently accepted subscriptions to the same topic. Failed live-file saves restore pending background declarations along with loaded handlers, and a broken module after a full SSR reload refuses calls until repaired.

- Smoothed topic owners stop accepting commands and emitting frames when their lease expires, including after event-loop stalls, slow application callbacks, and late renewal replies. Base and cell receivers share an epoch watermark, so older owners cannot reopen delivery by alternating instance identities.

- Live-module reloads use Vite's settled source read before claiming the edit, generating declarations or clearing handlers. Watcher additions give an empty write a bounded chance to finish, and the registry and client stubs share that source, so a save observed during truncation no longer reports success with missing handlers. Deliberately empty files still remove their exports; unreadable files leave the previous registry intact and can be retried.

- Cold development starts leave Vite's client dependency crawl open until the first page loads. Eager generated-module warmup could finish that crawl before SvelteKit contributed its imports, forcing another optimization and reload that broke Svelte hydration on older supported Kit versions. Generated client dependencies remain included before navigation, and server-side live registration still completes before requests are served.

- Development handlers share one native server runtime across dependency optimization and live-module reloads, including imports from both `svelte-realtime` and `svelte-realtime/server`. Cached WebSocket hooks and application Node imports keep seeing the current registry; client and rune modules retain their Vite transforms.

- On Windows, `npx svelte-realtime` works when the package manager it detects is a native executable, such as the `bun.exe` the bun installer ships or a standalone `pnpm.exe`. The scaffolder used to run `<name>.cmd`, which exists only when the package manager came through npm or corepack, so it stopped with "'bun.cmd' is not recognized". It now looks each command up through `PATH` and `PATHEXT` like the command shell does, considering only `.com`, `.exe`, `.bat` and `.cmd` files and never the working directory or a relative `PATH` entry. An executable runs directly with its arguments; a `.cmd` shim runs through cmd.exe as one command line that quotes `^`, `&`, `|`, `<`, `>`, parentheses and spaces, and refuses arguments quoting cannot protect. This also stops Node's DEP0190 deprecation warning there.

- The Vite plugin ignores live exports inside comments and strings. Before, a commented-out declaration such as `// export const old = live.public(fn)` still got a client stub, a registry entry and a declaration, and a commented-out `_guard` counted as the module's guard. Values that merely contain the word, such as a `'features:export'` topic or a `key: 'export'` option, are read as written. A live export read as text at the start of a line inside a string or template, more likely an unbalanced quote above it, is reported once.

- The Vite plugin generates a stream store, SSR stub, registration and declaration for a stream wrapped in `live.public`, `live.gate` or `live.scoped`, the same as for the stream itself. Before, `live.public(live.stream(...))`, `live.public(live.channel(...))`, `live.public(live.derived(...))`, `live.public(live.flag(...))` and `live.public(live.aggregate(...))` got an RPC stub that the server refuses, and `live.gate(predicate, live.stream(...))` and `live.scoped(...)` around a stream were not generated at all. `live.gate` or `live.scoped` around `live.derived`, `live.aggregate` or `live.flag` fails the build with a message naming the export.

- Text, binary and batch RPC calls are answered whatever a global middleware returns. A returned `{ ok: false, code, error }` refuses the call with that envelope as before, and now answers at once even while the handler still runs, so a `Promise.race` timeout middleware works; the handler keeps its in-flight slot until it ends, a subscribe it had not made yet is never made, a sequential batch starts its next entry only after it ends, and a failure it reports later emits `rpc.execution.failed-after-answer` with the path and error name only. A guard or handler failure the middleware caught and swallowed answers with that failure; a middleware that awaits `next()` but returns nothing answers with the handler's result; a middleware that returns without calling `next()` fails the call with `INTERNAL_ERROR`, `onError` and an `rpc.execution.non-live-error` event (`rpc.binary.execution-failed` for binary calls) naming `next()`, as does an ok envelope returned for a stream subscribe without `next()`. Calling `next()` after the call was answered returns a rejected promise without running the handler and emits `rpc.middleware.next-after-answer`; it never throws, so `setTimeout(next)` cannot crash the process. Server-side `.load()` and direct calls still answer with whatever the middleware returns, except a response envelope: a failure envelope throws a `LiveError` (so `fallback` and `onError` apply) and an ok envelope returns its `data`. Before, a text call got no answer (the response write threw), a binary call was never answered, and a subscribe refused after `next()` stayed subscribed.

- Bounded DevTools previews retain whole family emoji and other joined graphemes when their segmentation window ends inside a cluster. Oversized payloads and the code-point fallback remain bounded.

- Untranslated DevTools panels keep relative ages in English even on browsers using another locale, matching the panel language. Translated panels use their configured locale for relative ages.

- Comments in the server declarations and the README name the extensions subpaths that exist, `svelte-adapter-uws-extensions/redis/presence` and `svelte-adapter-uws-extensions/postgres/tasks`, and the durable alarm example spells its Postgres store as a complete import.

- A dynamic `live.derived` output topic for a module path longer than 120 characters is now shortened and hashed, so it stays within the adapter's 256-character topic limit. Under a tenant prefix such topics exceeded the limit and every subscribe was refused with `INVALID_TOPIC`. Topics of shorter paths are unchanged. The wire topic changes for those long paths, so replicas on mixed versions disagree on it during a rolling deploy.

- A stream subscribe sends its attach frame only after the adapter admitted the subscribe, and still before the loader reads its snapshot. Before, the frame went out ahead of the adapter's subscribe hook, so a caller the hook denied had already been told the resolved, possibly tenant-scoped, wire topic. A subscribe denied by a room guard, a stream filter or the adapter's hook is now never told the topic.

- Room owner changes reported by the erasure store during `live.forget` publish through the platform captured at server startup when `configureForget({ platform })` is not set. Before, they were dropped while the erasure reported success. With no platform at all, a `forget.owner-succession-unannounced` operational event reports the count.

- Coalescing declarations for static and literal-prefix stream topics now resolve before the first local subscriber and after the last disconnect, so a publisher with no local subscribers still relays coalesced through a platform with `relayCoalesced` (the Redis pub/sub bus), keeping the original-data key and the transformed payload. Platforms without it keep publishing plainly.

- A successful `store.mutate()` no longer applies its change again over server state that arrived while the call was in flight. A function change on a crud stream, or any change on a `set` stream, could overwrite another client's later write and leave that replica on a value the server no longer held. Handlers behind a mutate must publish the committed change before they return: when a server event reached what the change touched while the call was in flight, the client keeps the server's events and drops its own copy, so a handler that commits without publishing leaves the stream without that change until a later event or a refetch carries it.

- When a room owner's last connection leaves, the `:owner` stream names the successor before the presence stream publishes the owner's `leave`, including when the departed owner is retired early to admit a member at capacity. A client reacting to the roster change reads the new owner, never the member who just left.

- `store.mutate()` (and `createOptimistic`) starts its call before subscribers see the optimistic change, so a subscriber that sends in reaction to the change puts its frame on the wire after the call that caused it, never ahead of it. A call that throws synchronously rejects without showing the change, an optimistic change that throws rejects before the call is made, and a store subscriber that throws on the change is reported through `reportError` while the mutate settles as its call did, so a caller never sees a failure for a call the server committed. Subscribers still must not throw: Svelte's stores stop notifying after one does. A function change that throws when applied to the server state after its call succeeds is reported and left out, and the stream shows the server's state until its events carry the change. A queued optimistic change that throws when it is replayed over newer data, from a server event, a page or another mutate, is reported once and hidden until its own call settles; before, it threw out of the stream's message handler on every later event and failed whichever mutate settled next with its error.

- The IndexedDB offline store no longer reports a write as failed when the write was still committing at its five-second timeout: the transaction is aborted, and the write settles by its abort or by its commit. A mutation it reported failed could otherwise replay on the next page load.

- Open-time offline retention reads every namespace in one read-only pass and opens a single write transaction only when a row or checkpoint is due, instead of one write transaction per stored row. Restores and reconnect drains waiting on it are bounded by the storage timeout rather than by the number of stored rows.

- Offline upload checkpoints, whose keys name their `persistKey`, now expire with their namespace: each carries the queue's retention expiry, and the built-in store deletes an expired one at open once no queue row of that namespace remains. A checkpoint stored without an expiry gets one at its first open. The README persistence example uses an opaque per-account key.

- A generated multiplayer namespace send called directly while a view on the page holds the same room - `board.move(id, ...)` or a presence field in a mount effect beside `board.room(() => id)` - waits for that view's join like the view's own sends, instead of reaching the server ahead of the join and being dropped. A held field send bound with `.with({ idempotencyKey, timeout })` keeps its options and goes out as a request of its own instead of merging into the other held fields.

- Pending sticky presence updates stop when their room membership leaves or is erased, including after the same identity rejoins. Retired memberships discard cached roster payloads, including when erasure needs a retry. Roster refusal warnings omit the member identity.

- Overlapping sockets for one user or session can close newest-first without false push-registry invariant warnings. Replacing a route transfers reverse ownership to the newest socket; checks for a missing current route still report real corruption.

- Push erasure uses the tenant captured when a socket registers. Later resolver failures or identity changes cannot erase another tenant's routes, and a failed registration leaves existing user and session routes intact.

- A sliding-window aggregate with keyed noise no longer re-seeds and republishes on a slide that leaves its value unchanged. Before, an idle window released the same value under a fresh noise draw on every slide, and averaging those releases recovered it. The privacy docs state the remaining limit for continuously observed windows whose value changes.

- Sticky presence updates validate cached roster rows against Redis even when the local value is unchanged. Releases, repeated values and cap decisions follow concurrent changes from other replicas; reconnect snapshots use the accepted row.

- Multiplayer selections and locks no longer rewrite the presence payload on the Redis roster: an empty array became `{}`, numbers lost precision and `/` came back escaped for every late joiner. The merge now runs in JS and writes with a compare-and-set, so the payload bytes are unchanged. A string, number or array payload takes no sticky field on either path and logs a one-time dev warning; previously the cluster path replaced the payload with the field.

- Multiplayer presence no longer broadcasts a selection or lock that the 16 KB roster entry cap then refuses, so live members and late joiners agree. Releases in the same delta still apply.

- Multiplayer presence rejects lock names over 128 UTF-8 bytes and caps releases at 2048 per delta before broadcasting or updating the roster.

- `live.forget(userId, { tenantId })` erases only the named tenant's records from the in-memory webhook dead-letter store, the push registry and smooth state. An equal userId in another tenant keeps its dead-lettered events, routing and smooth entries, and a dead-letter delivery still in flight for that other tenant is captured instead of being dropped by the erasure's tombstone. The dead-letter store scopes by record topic, the same rule the durable stores apply.

- `forget: 'retain'` aggregates clear their privacy contributor cohorts whole on `live.forget`. Before, only an entry equal to the userId was removed, so a numeric or email contributor id survived an erasure that reported success. The cohorts of every tenant are cleared whatever `tenantId` the erasure names, and a thresholded output holds its last value until k contributors return. Aggregate erasure acts on the calling worker only, and a `forget: 'reset'` keeps the privacy noise key because a worker-local reset has no replica-consistent generation to re-key it with.

- Clustered documents (`platform.crdt`): the persist-lease holder writes the replica's state as of the write, including edits and peer state merged while the lease was being acquired, instead of a snapshot captured before it. A document erased while its write waited for the lease is no longer written back. A peer sync reply fans out to local subscribers only what it added, and nothing when the replica already held it.

- Smooth rooms run every owed tick instead of dropping the debt beyond eight ticks per timer callback, so a 60 Hz room keeps 60 ticks per second when timers fire late under load. Catch-up still yields after eight ticks and covers at most two seconds or 120 ticks of debt, whichever is less. A room whose ticks cost more than `tickMs` drops its debt and waits a full period once two bursts in a row end owing more than they started, and after every further burst that loses ground, instead of running back to back. A single slow tick, such as a garbage-collection pause, keeps its debt.

- An upload whose arguments cannot be JSON-encoded rejects its handle with `INVALID_REQUEST` (the encoding error as `cause`) instead of leaving the upload pending, and arguments that encode past 65535 bytes reject with `PAYLOAD_TOO_LARGE` instead of sending a corrupt chunk 0, as do arguments that leave chunk 0 no room for payload under the frame size the server announced (the adapter would close the connection with 1009); an empty upload's header may fill the frame exactly. The arguments are encoded once per upload, also when the client falls back to the older upload format.

- An upload whose global middleware returns without letting the chain settle it is answered instead of left pending. A returned `{ ok: false, code, error }` refuses it with that code and its `params`, `details` and `retryAfter`, as on RPC, unless the handler already answered; a guard or handler failure the middleware caught and swallowed answers with that failure; a middleware that never called `next()` fails it with `INTERNAL_ERROR` and an `upload.execution.failed` event. A handler the middleware did not wait for keeps its stream and session slot until it ends, and does not start once the upload was refused. Calling `next()` after the upload was answered returns a rejected promise, runs no inner middleware, guard or handler, and emits `upload.middleware.next-after-answer` when the server gave that answer (not after a client cancel, cap overflow or disconnect). With diagnostics on, `upload.stream.ended` follows with the matching outcome.

- Upload reauthorization preserves explicit structured error parameters and details in both the client failure and the handler abort reason.

- Upload metrics record a terminal outcome once, including cancellation, disconnects and rejected chunks while handler lookup or authorization is pending. A late handler completion cannot replace that failure with success.

- Closing the final document mount through a platform without admission helpers now clears the adapter subscription registry. Failed smooth initialization releases its reservation without cancelling independent pending subscription hooks.

- Signal channels, and stream, document and smooth subscriptions made through a platform without `subscribe`, now join through the adapter's subscription registry. They count against the per-connection subscription cap (a stream at the cap is refused with `RATE_LIMITED`) and receive per-subscriber binary publishes.

- RPC metrics count calls refused before they run: `UNAVAILABLE` during a shutdown drain, `PROTOCOL_MISMATCH`, and uploads refused at admission now add to `svelte_realtime_rpc_total` and `svelte_realtime_rpc_errors_total` for text, batch, binary and upload calls. Unregistered paths fold to `__unknown__` or `__invalid__`.

- `createTestEnv` keeps each stream's topic listener independent of socket membership and delivers each frame to every listener on the connection, so a refused overlapping subscribe on the same topic can no longer take a sibling stream's events.

- A stream subscribe refused by its loader now releases the connection's adapter membership, derived taps and grant, so a later raw subscribe to that topic is judged afresh instead of admitted on the refused grant, and the same socket can resubscribe and receive live frames. Another stream still holding the topic on that socket keeps it, and an independent subscribe still awaiting its hook can complete.

- Multiplayer rooms reject held and subsequent awaitable sends with `CONNECTION_CLOSED` after a terminal connection failure, and discard queued field updates, cursor samples and reactions instead of retaining them forever.

- A tab hidden over an open socket stays live: streams keep their subscription instead of subscribing again when the tab shows, multiplayer room sends are no longer held while hidden, and a drop noticed only on wake ages the replay cursor from the last frame the hidden page received.

- Timeout errors from binary RPCs, batches and `loadMore()` name the timeout that actually applied instead of always reporting 30 s.

- Calling the adapter's `connect()` after `close()` revives the realtime client: new RPCs work, mounted streams reload over the new connection and clear their `CONNECTION_CLOSED` error, and status, signal, denial, health and push listeners follow the new connection. No realtime call opens a socket between the close and the app's `connect()`, and offline mutations rejected or kept stored at the close are not replayed onto the new connection.

- Inline `live.webhooks.outbound()` configuration accepts the runtime-supported numeric `pinCacheMs` option, including zero to disable validated DNS pin caching.

- `live.breaker()` rejects unsupported breaker objects at registration with `VALIDATION`; its type accepts the extensions `guard()` contract and legacy `isOpen()` breakers.

- Live handlers register in the SvelteKit 3 SSR environment during builds, development and hot reloads. Production builds emit the registry chunk and keep `svelte-realtime` external in the SSR environment; client imports still generate WebSocket stubs.

- On Windows, live handlers and SvelteKit routes share one instance of each server module when the working directory's drive letter is lowercase. Vite 8 resolves its root with an uppercase drive letter, which loaded live modules a second time in development and in production builds.

- On macOS, a `$live` import spelled with different letter case than its file resolves to the file's own spelling, as on Windows, so it no longer loads a second instance of the module.

- One live file save reloads the handlers once, even when Vite reports it under two path spellings or as several events. A repeated event for a write whose reload failed reloads it again, and a later save of unchanged content still reloads.

- An error while the dev server handles an added or removed live file is logged instead of rejecting the watcher listener.

- A live file saved by an editor that replaces the file (reported as a removal and an add) reloads its edited handlers instead of the module Vite had cached.

- On Vite 8, an SSR build keeps the options an app sets under the legacy `build.rollupOptions` (external, output and the rest) when the plugin adds its externals; they were dropped once the plugin set `build.rolldownOptions`.

- The first page request of a new dev server waits for the live handlers to finish loading, for up to 10 seconds; after that it is served with a warning. A request that raced that load could get a partly initialized `svelte-realtime/server` and fail with `live.stream is not a function` until the server was restarted.

- The Vite plugin no longer declares the unsupported `transformIndexHtml` hook. Development tools load through a Vite module and work with streamed HTML responses.

- The scaffolder works when started through `npm exec --package`, which exported its package selection to the nested `sv` call.

- A stream that resubscribes after a reconnect no longer applies the last event it received before the outage on top of the fresh snapshot. After a server restart the store showed that stale value instead of the server's current one.

- A stream store cached without subscribers no longer keeps its last event object alive. It keeps only a weak reference to it, so a later subscribe still ignores the event the adapter replays to new listeners. Runtimes without `WeakRef` keep the event until the next subscribe.

- A live module that fails to load (a syntax error saved during development, or a module whose top level throws) no longer crashes the server with an unhandled rejection. Calls into it answer `INTERNAL_ERROR` and reach the `onError` hook, the server emits an `rpc.module.load-failed` diagnostic once per distinct failure, and the next call loads the module again. In development a broken save keeps the handlers that were already loaded, and `live.flag` values keep following cluster updates; a handler first called after the broken save answers `INTERNAL_ERROR` until the file is fixed.

- The dev server pre-bundles `svelte-realtime/client` and `svelte-realtime/devtools` when they are installed under `node_modules` and dependency discovery is on, so the first page load of a new project is no longer reloaded once per discovered entry. A reload during that first navigation could fail to fetch the SvelteKit client entry. A linked or excluded `svelte-realtime` stays served from source, so every client module shares one instance, and so does a project root that is the `svelte-realtime` package itself, also with `resolve.preserveSymlinks`.

- A `svelte-realtime` linked from outside `node_modules` no longer reloads the first dev page on a cold Vite cache. The dev server pre-bundles the `svelte-adapter-uws` client entries the realtime client imports (`svelte-adapter-uws/client` and `svelte-adapter-uws/plugins/smooth/random`) when both the app and the linked package resolve them from `node_modules`, instead of discovering them on the first page load. When the two resolve different adapter versions, the dev server prints one `REALTIME-ERR-ADAPTER-VERSION-SKEW` warning naming both: development serves the app's copy to both, while a build resolves the linked package's own copy. The linked package itself stays served from source, and an excluded entry or disabled discovery is left alone.

- The dev server also pre-bundles the client runtime that generated `$live` modules import for the export kinds an app declares: `svelte-realtime/smooth` and `svelte-adapter-uws/plugins/smooth/client` for `live.smooth`, `svelte-realtime/doc` and `svelte-adapter-uws/plugins/crdt/channel` for `live.doc`, `live.map` and `live.array`, `svelte-realtime/multiplayer` for a multiplayer room with a room view, and `svelte-realtime/rooms` for an enumerable room. The first page that uses one no longer reloads on a cold Vite cache. The `svelte-realtime` subpaths are added when the package is installed under `node_modules`, the adapter modules when they and their own imports resolve from the app and `svelte-realtime` resolves them from `node_modules` too, so the CRDT channel is left out without `yjs` and a realtime that runs the adapter from source keeps one client instance; a module that needs a newer Svelte adds nothing.

- The generated counter page keeps showing the current count, including updates from other tabs, after an increment fails, with the failure message beside it. Its pending and error state also update when the page is copied into a runes-mode project.

- Promise RPCs reject unserializable arguments with `INVALID_REQUEST` and the original `cause` before sending, queuing, or allocating request timers. JSON snapshots are taken once at call time and reused for deduplication, durable offline values, parked sends, and the adapter's serialized-send path; an invalid member rejects the whole unsent batch.

- Dynamic derived scope callbacks receive a fresh context after the session object or tenancy configuration changes, as well as after correlation or platform clock-source changes.

- Client request budgets and loading indicators now have a focused [client timing guide](docs/client-timing.md), linked from the RPC and error-handling sections.

- Dynamic coalesced-topic declarations cache rejected topics with the same 1,000-entry bound as accepted topics, avoiding repeated user-factory calls on every refused publish. Topic probing now includes rest and default arguments instead of resolving them as `undefined`.

- Clients expose `retryAfter` on RPC and upload errors, and `LOCK_TIMEOUT` includes `params.key` and `params.maxWaitMs` across text, binary, batch, and upload replies. The additive fields use the existing bounded metadata contract.

- A `live.derived()` stream takes the value the server sends when it subscribes, even when the store already holds one. The client used to keep a hydrated or previously received value and discard that response. The server computes the response after subscribing the socket, so a change published before that subscribe, between the SSR load and the client's subscribe or while the connection was down, reaches the page only through it, and the store kept the old value until the sources changed again. This applied to hydrated pages, after every reconnect, and to a component that subscribes again within the resume grace window. If `.load()` computes a different value than the WebSocket subscribe, for example because it runs with a different user, the page now shows the WebSocket value right after hydration. Channel streams still keep their existing value, since their subscribe response is an empty placeholder. The stream subscribe response no longer carries a `derived` flag, so clients built from earlier 0.6 prereleases also take the derived snapshot.

- `.hydrate(rows)` called while a `.mutate()` is in flight keeps the hydrated rows after the mutation settles. They used to replace only the displayed value, and the queue drain put the server state from before the hydrate back.

### Security

- A stream path answers only a subscribe frame. A plain RPC frame (no `stream: true`) naming a `live.stream`, `live.channel`, `live.derived`, `live.aggregate`, `live.flag` or room sub-stream is refused with `INVALID_REQUEST` after the module guard, also inside a batch and as a fire-and-forget call. Before, such a frame ran the stream's loader directly, skipping its `access`/`filter` predicate, args schema and gate, and returned the snapshot to a caller that could not subscribe. Server-side `.load()` is unchanged. In `createTestEnv`, `.call()` on a stream path now rejects with `INVALID_REQUEST`; use `.subscribe()`.

- `live.stream` no longer writes its metadata onto the loader function it is given. A loader also exported as a plain `live()` RPC, or shared by two streams, kept the last stream's options: one stream's `access` predicate could replace another's, and the RPC export answered as a stream.

- Dynamic derived scope checks refresh replaced or removed platform clock, random and hybrid-clock sources before computation and delivery, so a cached authorization context cannot keep a revoked subscriber eligible.

- Dead-letter replay is bounded: `replayDeadLetter()` and `POST /__realtime/dlq/<topic>/replay` handle at most `limit` records per call (default 100, at most 1000) or up to 1000 explicit `ids`, and the admin route answers 400 on invalid input. Each call emits a `webhook.dead-letter.replayed` operational event with its initiator and counts. Before, one call re-fired every queued record.
  **Action required:** code that replayed a whole queue in one call now calls again until a call replays nothing. Failed and `webhook-unregistered` records stay in place, so reach records behind them by passing their `ids` or raising `limit`.

- With a tenant resolver, `ctx.skip(key, ms)` scopes its key to the caller's tenant. Before, one tenant calling `ctx.skip` with a key another tenant also used suppressed that tenant's calls for the cooldown window.

## [0.6.0-next.91] - 2026-10-13

### Added

- Dynamic derived streams accept `scopeKey` for explicit sharing among callers authorized for the same output.

- The [error reference](docs/errors.md) indexes every emitted runtime code and operational message prefix, with stable code and event anchors.

- Opt-in RPC delivery metrics distinguish successful sends, backpressure, closed connections, and send exceptions from handler execution outcomes.

- DevTools formats telemetry with Intl, supports locale and direction configuration, and isolates runtime identifiers.

- Smooth topics accept an optional per-entity command budget, retain ordered command tails, and acknowledge only applied work. Older adapters reject an explicit budget with an upgrade error; the default still drains all queued commands.

- Added an exact locked Svelte 4 compatibility fixture with generated version/setup documentation and CI checks for production builds, declarations, stores and two browser tabs. Action: use the linked Svelte 4 profile when reproducing support on that major version.

- Smooth hit callbacks expose the server-applied rewind duration as `info.rewindMs`, including zero for current-state fallback.

- The 0.6 consumer guide indexes capabilities, compatibility changes and required upgrade actions.
  **Action required:** review the [0.6 guide](docs/0.6-upgrade.md) for the features your application uses.

- A tag-only release workflow verifies source identity and the complete test contract before passing one hashed tarball to protected npm trusted publication. Local publication runs the check chain first.

- Generated README topic and package-export indexes cover every public section and import. Release history ships with the package, and source-link fragments are checked against the matching Git tree.

- Erasure audit hooks support optional HMAC keys configured once or per call, validated before cleanup; default pseudonymous identifiers remain unchanged.

- Stream stores expose the retained server pagination cursor. Exhaustion and full refreshes clear absent cursors, while opaque falsy values remain usable for the next page.

- Vite's `crdt.reconcileIntervalMs` configures background reconciliation for
  generated document, map, and array channels, including `0` to disable it.

- Upload handlers receive `ctx.abortSignal` for cancellation. `ctx.signal`
  remains a deprecated alias during 0.x.

- Expose `generateTypes({ root, dir })` from `svelte-realtime/vite` so typecheck scripts can refresh `$live` declarations without a production build.

- **`board.watch(...)` shows a multiplayer room without joining it.** It
  returns the reactive view `board.room(...)` returns - `others`, `cursors`,
  `typing`, `selections`, `locks`, `reactions`, `owner` - but never holds the
  room's data stream and has no send path, so the viewer is on nobody's
  roster, cannot become the owner, and does not run the room's `init` or
  `onJoin`: a lobby preview or a moderator's view. It is typed as the new
  `MultiplayerView` from `svelte-realtime/multiplayer`, which
  `MultiplayerRoom` extends with the send methods; on the view those
  methods are missing from the type, and at runtime they send nothing and
  say so once in the console. Its streams follow the same lifetime as a
  `room(...)`, and it takes a getter for its args the same way.

- **`board.room(() => id)` and `board.watch(() => id)` follow a getter for
  the room args.** One view per component moves from room to room as the
  getter changes: it leaves the old room's streams, joins the new room, and
  its views switch with it. A room with several
  args returns them as an array, and a getter that returns `null` or
  `undefined` names no room: the view leaves, empties and sends nothing
  until the getter names a room again, so a layout can hold one across
  routes without the param. The prop is read inside a closure, so the
  `state_referenced_locally` warning Svelte gives for `board.room(boardId)`
  with a prop goes away. A send method called in an effect ties the effect
  to the room: when the room changes (not merely the object the getter
  reads), the effect re-runs and sends to the new room. Any other send goes
  to the room the view is in at that moment. The new `room.here()` returns
  the send methods bound to the room the view names now (typed
  `MultiplayerSend`), so an effect's cleanup can undo what the effect did
  (`here.releaseLock(key)`, `here.setTyping(false)`) in the room it did it
  in, whenever Svelte runs that cleanup: on the re-run, on unmount, or
  after a page transition's outro, when the view may already be in the next
  room.

- **`board.identify(() => key)` takes a getter.** It is read wherever `me`
  is, so a key that comes from props stays current, and Svelte does not
  warn that the prop is read only once. A plain key works as before.

- **Production-shaped capacity evidence now has one ecosystem launch gate.**
  The README routes workload owners to the adapter's versioned peak/SLO/topology
  worksheet, open-arrival runner, and machine-readable result. Realtime traffic
  must model established connections and acknowledgement/fan-out completion,
  not replace every message with a fresh socket or measure publisher enqueue
  alone; passing evidence includes peak p50/p95/p99 and errors, the first
  saturated resource, generator integrity, and recovery under continued load.

- **The ecosystem privacy and retention boundary is now explicit.** The README
  routes deployers to the adapter-owned versioned processing inventory and
  host-fillable RoPA, DPA, and transfer worksheet. It distinguishes
  `live.forget` coverage from browser, telemetry, backup, application, and
  unregistered-store deletion so a successful coordinator call is not treated
  as universal erasure.

- **Canonical ecosystem identity at the package front door.** The README now
  names the GitHub owner, documentation, hosted demo, and `svti.me` runtime-help
  redirect domain; npm's `homepage` now points to the canonical documentation
  site presented by the package instead of the repository README.

- **Correlated resource-control recovery route.** Incident guidance now links
  realtime's server `degraded`/`recovered` events and independent client health
  inputs to the ecosystem response matrix and overload-plus-Redis-latency cold
  drill. Recovery requires bounded rehydration and application-state agreement;
  a transport recovery event alone does not clear the operational gate.

- **Enforceable protocol windows and rename-safe durable alarms.** Servers may
  replace the legacy numeric protocol notice with
  `{ current, minimum, onMismatch }`: notify mode supports range expansion,
  while reject mode returns a typed `PROTOCOL_MISMATCH` result before RPC,
  batch, binary, upload, or custom application dispatch. Missing, malformed,
  too-old, and too-new advertisements are contained, and client health exposes
  a sticky `incompatible` state. Alarm registrations may now carry a stable
  `id`; recovery resolves that id before the legacy function path and retains
  unresolved or duplicate rows for explicit operator disposition instead of
  silently claiming or dropping them.

- **W3C operation tracing across RPC and webhook seams.** With the adapter's
  optional tracing provider configured, every RPC receives an isolated
  `ctx.traceContext` and `ctx.trace`, and runs inside a bounded
  `realtime.rpc` span. Inbound webhooks extract their parent before verify /
  transform / publish; outbound webhooks inject a producer context, and
  dead-letter records retain it for replay. Redis/Postgres bus and durable-work
  wrappers consume the same structural Platform surface. Older/custom
  platforms without tracing keep the prior no-span behavior.

- **Production operational-event sink.** `setOperationalEventSink()` now
  configures the process-wide structured sink shared with the adapter and
  extensions, with canonical JSON console output by default and console
  failover for a broken custom sink. RPC, upload, cron, alarm, reactive,
  `live.poll`, webhook delivery, and dead-letter persistence failures no
  longer disappear when an optional `onError` callback is absent.

- **Authenticated exact-id transport diagnostics.** The fail-closed admin
  handler now resolves `GET <adminPath>/diagnostics/<diagnosticId>` after the
  mandatory `requires(request)` gate. It exposes the adapter's bounded
  cross-worker sequence evidence without putting stream identifiers in logs or
  default introspection; unknown/expired ids return `404` and every response is
  `no-store`.

- **Per-operation RPC correlation.** WebSocket handlers now expose a stable
  `ctx.connectionId` beside a bounded per-envelope `ctx.requestId`.
  `ctx.platform.requestId` follows the operation so downstream task/job helpers
  persist the right id, and RPC failure payloads echo it as `requestId`.

- **External diagnostic values are routable and bidi-safe.** RPC paths,
  correlation IDs, and execution error details now remain in structured
  `attributes` under stable event identities. Canonical physical console
  lines visibly escape controls, bidirectional formatting characters, and
  non-ASCII text while preserving exact values for the adapter parser.

- **Owned first-run transcript and scaffold warning.** The scaffold auth warning now has one canonical code/title/body contract (`SR-ONBOARD-001`) consumed by the generated hook and documentation. The release gate regenerates an accepted newcomer transcript from the same source and rejects drift; all templates share its preflight, production-build confirmation, sole `Verified` exit, and exact expected first-browser warning.

- **Package-attributed diagnostics.** Realtime soft and fatal assertions now use the ecosystem `[oss-realtime/diagnostic source=svelte-realtime component=... event=... severity=...]` grammar and versioned JSON envelope. The adapter's `parseDiagnostic()` recognizes the previous realtime prefix families during the documented 0.6 migration window.

- **Deterministic newcomer preflight and first production build.** The non-interactive quick start and CLI scaffold now install the exact adapter/realtime/uWebSockets.js tuple tested together, run the adapter's Node/OS/architecture/libc/native-addon preflight, write one consolidated current-sv `vite.config.ts` instead of an ignored adapter sidecar, and require `npm run build` to pass before reporting success. A failed prerequisite or build stops at that boundary with the failing command instead of promising a working counter.

- **Generated runtime error reference.** The package now ships a registry-derived reference for the `INVALID_USER_ID` signal failure, unresolved `$live` modules, and both upload-size failure boundaries. Runtime messages are built from that registry and append a stable ID plus package-local help route; each entry records cause, consequence, automatic recovery, next action, and owning sources. `npm run check` rejects missing sources or generated-page drift.

### Changed

- Dynamic derived streams default to one computation per authenticated identity and use opaque output topics. Scope revocation sets the affected stream error to `FORBIDDEN`; resubscribe to refresh the view.

- **Breaking:** Tenant policy metadata is typed and validated. `live.tenant(id, config)` snapshots an immutable `metadata` carrier with an entitlement label and declared action, byte, recipient-delivery, and retained-byte caps. No automatic enforcement is installed. **Action required:** replace arbitrary config fields and `null` with the documented `TenantConfig` shape; configure enforcement explicitly in its owning application or adapter.

- **Breaking:** `live.tenant` rejects the unsupported `quota` option instead of retaining an unenforced limit. **Action required:** remove that option and configure actual admission limits in the owning adapter, extension or application. Tenant configuration carries metadata and does not automatically install enforcement.

- **Breaking:** Unknown RPC paths use generic authorization denials by default across text, batches, binary calls, and uploads. **Action required:** set `maskNotFound: false` only if clients require explicit missing-path replies; this permits path enumeration. All transports retain development diagnostics. Four uploads per socket may await authorization, independently of private handler limits; excess starts return `TOO_MANY_UPLOADS`.

- **Breaking:** Alarm scheduling and cancellation now return promises that must be awaited. Durable stores require the ordered-generation and retained-execution contract; `configureAlarm` rejects legacy topic-only stores. Upgrade the store and migrate existing rows with the runtime. Unhandled rejected mutations are no longer silent fire-and-forget writes. Reaching in-memory capacity now rejects with `ALARM_CAPACITY` instead of warning and dropping the schedule. Durable cancellation reads the current row first, so it also cancels a schedule another worker replaced.

- **Offline hooks see a queued call's arguments as JSON values.**
  `beforeReplay`, `onReplayError`, `onConflict` and a custom `replay`
  function get the copy a queued call now keeps of its arguments, in the
  form the wire carries them: a `Date` arrives as its ISO string, a `Map` or
  `Set` as `{}`, a class instance as a plain object, and the objects are
  not the ones the call was made with. Before, they got the caller's own
  objects, or after a reload IndexedDB's clone of them. The args an
  `onConflict` returns are taken as JSON the same way; args it returns
  that cannot be serialized drop the call with its `CONFLICT` error.

- **An `offline.beforeReplay` that throws or returns a promise drops the
  call it is asked about.** A filter that threw stopped the replay before
  it began: every queued call stayed queued, also one it had already
  refused and reported, and went through the filter again at a later
  reconnect. An async filter returned a promise, which is truthy, so every
  call went through a filter that had not answered yet. Either way the
  call is now dropped as `STALE` and reported to `onReplayError`, with a warning in development; after a
  throw the error is the rejection's `cause`, after a promise its message
  says so. A filter that cannot decide yet, say for want of a signed-in
  user, now loses the calls it is asked about: make it synchronous, have
  it return a boolean, and have what it needs ready before the connection
  opens.

- **A test that mocks `svelte-adapter-uws/client` must return a whole
  connection from `connect()`.** The client now reads the topic factory,
  stores and request hook from the connection object it is bound to, as the
  adapter's `connect()` returns them: give the mocked connection `on`,
  `status`, `failure`, `denials` and `onRequest` alongside `send` and
  `sendQueued`. The mocked module needs `connect` and `status` exports as
  well, since binding subscribes to `status` once before calling
  `connect()`.

- **`OfflineStore.put` reports whether the value was stored.** A custom
  store's `put` should resolve once the value is stored and reject when it
  could not be; the built-in IndexedDB store now resolves when its
  transaction commits and rejects when the database cannot open or the
  transaction aborts (code that calls `createIndexedDbStore().put` directly
  now sees that rejection). A queued mutation whose write rejected is not
  kept for a later page load when the connection closes for good. The
  built-in store's `delete` and `clear` likewise settle only once their
  transaction has committed or aborted; they still swallow a failure.

- **`board.room(...)` joins the room, and leaves when nothing holds it.**
  Membership (a roster entry others see, a claim on ownership, the room's
  `onJoin`) comes from a room's data stream, and the generated `room(...)`
  never subscribed it, so two clients using only `room(...)` - the pattern
  the README shows - saw no `others`, and a field update reached peers as a
  roster entry without a presence payload. When the export has `presence` or
  `owner`, the view now holds the data stream along with its other streams.
  A room created in a component's script stays joined until the component
  unmounts, rendered or not; one created with a getter for its args follows
  the getter from room to room; one created outside Svelte's reactivity
  stays joined until `room.destroy()`. Any room is also held while markup
  or an effect reads one of its views. `destroy()` releases the view's
  streams at once and stops its send methods; the user leaves once nothing
  else on the page holds the room's data stream, and drops off the other
  rosters after the presence grace window. A room subscribes only through something that also releases
  it, so a room Svelte builds and throws away inside a derived never joins,
  and one built in a cleanup (including the cleanups Svelte runs after an
  outro or on `unmount()`) only sends. Creating a room in a `$derived` is
  not recommended: it is only guaranteed to be joined, and in the right
  room, while something reads it. In a component written in Svelte 4
  syntax, create the room at the top of the script with a getter: a `$:`
  statement does not end what it created, so a room built in one stays
  joined until the component unmounts. A component that also renders
  `board.data(...)` for the room shares that subscription and its load. Two
  consequences: the room's `init` and `onJoin` run for a connection that
  only renders `room(...)`, and the roster's first paint waits for `init`,
  because both subscribes go out in one batch that is answered as a whole.
  The `svelte-realtime/multiplayer` subpath now needs Svelte 5.7 or later
  (`createSubscriber`).

- **A multiplayer room publishes cursor samples, presence fields and
  reactions from its members only.** In a `live.multiplayer` room with a
  `presence` function or `owner: true`, the server now drops a cursor
  sample, a typing flag, a lock, a selection or a reaction from a
  connection whose user is not a member of that room on the instance: a
  `board.watch(...)` view, a namespace `board.move(id, ...)` with nothing
  holding the room, a view whose user left more than the presence grace
  window ago. Such a frame reached every client as a roster entry with no
  presence payload that no leave ever removed, or as a cursor nobody owned,
  and the `{person.data.name}` roster template threw on the entry.
  Development builds warn once per process when a send is dropped. A send
  from a member whose join is still being published waits for the join
  and goes out after it. A room with neither presence nor an owner has no
  members and publishes every send. The test harness (`createTestEnv`)
  registers a multiplayer export's cursor, presence-field and reaction send
  paths at the paths the generated registry gives them, under the module's
  `_guard` as there, and its test client now merges a presence `update`
  frame into the roster the way the browser client does (it ignored them
  before, so a test reading a presence stream's value sees the fields).

- **A room view's sends wait for its join, and its views count joined
  members.** A cursor sample, field or reaction sent while the view's join
  is in flight (including a send to the room an effect names just before
  the view moves there) would reach the server first and be dropped; the
  view now holds it and sends it the moment the join is answered: the
  fields merged (the latest value of each), the newest cursor sample and
  viewport, and the reactions in order (the latest 64). The lock the
  README's effect takes with `room.here()` as the page mounts, and again
  right after a board switch, is no longer lost. Views of one room hold
  their sends together, and a send held for a view that is destroyed
  before the join lands still goes out. A member's field update can still
  overtake its join on the way between instances: the presence merge keeps
  such fields on an entry of their own, the `join` lands on it instead of
  replacing it, and `room.others`, `typing`, `locks` and `selections` leave
  the entry out until then, so every entry they show carries `data`; a
  `MultiplayerRoom` built by hand over a presence store whose entries have
  no `data` field shows none of them. A `join` for an entry that has joined
  still replaces it.

- **A `live.multiplayer()` action can no longer take the name of a
  generated namespace member.** `data`, `presence`, `cursors`, `owner`,
  `status`, `move`, `reportViewport`, `identify`, `room`, `watch`, the field
  views and their send methods, and the internal `_setField` and
  `_emitReaction` sit on the client namespace beside the actions, so an
  action with one of those names silently replaced the member or was
  replaced by it, on the client only. `live.multiplayer()` now throws at
  declaration, naming the action, whether or not the export declares that
  surface; an export with such an action fails at startup until it is
  renamed.

- **A multiplayer room reserves its sticky field names on the presence
  payload, and a cluster roster keeps the first acquirer's payload.** In a
  `live.multiplayer` room that declares them, `selection` (with selections
  on) and the declared `lock:*` keys (with locks on) are served beside
  `data` rather than inside it, from the roster snapshot and a live `join`
  alike; a plain `live.room` payload is served as the presence function
  returned it. And in every room with `platform.redis`, a replica acquiring
  a member who is already present no longer rewrites the member's roster
  row: the first acquirer's payload stands while the member stays, as it
  already did for a second tab on one instance. A replica that dies holding
  the member leaves its count behind, so the row then stands until the room
  goes idle long enough for the roster to expire.

- **Adapter peer range moves to `svelte-adapter-uws@^0.6.0-next.96`.** The
  scaffold pin, the README compatibility row, and the generated first-run
  transcript follow it; the scaffold installs it with
  `svelte-adapter-uws-extensions@0.6.0-next.64`. The operation platform view (`ctx.platform`) now
  inherits the adapter's `traceContext` and `trace` declarations instead of
  restating them as optional, matching the shape the adapter ships.
  `SmoothEntity.shoot` depends on the adapter channel's options argument,
  which landed in the adapter's next.91.

- **A stale docs-site onboarding mirror is a notice, not a check failure.**
  The onboarding generator still verifies this package's own
  `docs/first-run.md` and still offers `--sync-docs-site`; a sibling docs
  checkout whose generated mirror is behind now prints a notice instead of
  failing this repository's check, because the docs site verifies that mirror
  with its own gate and a check here must stay green on a clone with no
  sibling at all.

- **Stream subscribes carry an early attach frame.** A stream subscribe
  request now asks (`attach: true`) for the server to name the wire topic in
  a small `__rpc` frame before it subscribes the socket, and the client
  installs its listener on that frame. Every live frame the subscription can
  deliver ahead of the snapshot response is buffered and replayed over the
  snapshot; a subscribe that is then rejected or times out tears down exactly
  what the frame installed. An older client that does not ask never sees the
  frame. The test harness client (`createTestEnv().connect().subscribe`)
  speaks the same frame.

- **A room's guard runs before the wire subscribe on every sub-stream.** The
  presence, owner, and cursor streams of a `live.room` / `live.multiplayer`
  ran the room guard inside their loaders, after the socket was subscribed
  (and after the attach frame named the topic); a denied joiner was subscribed
  and rolled back. The guard is now the pre-subscribe filter on those streams
  as on the data stream, so a joiner the room guard denies is never subscribed
  and never told the wire topic; the loaders keep their own run for `.load()`
  and reloads. The attach frame still preceded the adapter's subscribe hook in
  this release, so a caller that hook denied had already been told the topic.

- **Cursor frames and presence-field updates carry an ordering token.**
  `live.multiplayer` cursor updates and presence-field updates (`typing`,
  `selection`, `lock:*`) published for a client connection gain `_p`, an id
  for that connection, and `_n`, its publish sequence (both reserved: a
  payload field of either name is overwritten). The sequence follows the
  order the server publishes in, which is also the order a delta's sticky
  fields reach the roster, so live clients and a late joiner loading the
  roster settle on the same value for every sticky field the roster accepts,
  however the guards of two concurrent calls settle. The client cursor merge ignores a sample its publisher already
  superseded and keeps a publisher's newest sample within one animation
  frame; the presence merge does the same per field, so a reordered older
  update for one field cannot park a stale flag while updates to other
  fields still apply. Frames from two connections are never ordered against
  each other and apply in arrival order. No wall clock is involved, so a
  peer that reconnects to another replica is never mistaken for its own past
  whatever that replica's clock reads, and a lock it releases after the
  reconnect is not dropped as stale. Frames without the token keep
  last-write-wins. The token costs about twenty-five bytes on each of these
  frames.

### Fixed

- Cron followers record observed schedule slots, preventing a mid-minute leadership change from repeating a minute job.

- Document reconciliation configuration caps finite intervals at 2147483647 ms, preserving disabled and default values across generated channels.

- Batched publication relays each event once when ordinary WebSocket clients require individual frames, preserves one watcher execution per event, and forwards compression options.

- Dead-letter store declarations accept asynchronous backends and nullable capture IDs, while the built-in memory store retains synchronous return types.

- Invalid RPC arguments consistently reject with INVALID_REQUEST and their original cause, without retaining pending requests or timeouts. Unsent requests capture JSON before connection status delivery.

- Protocol advertisements precede parked RPCs and application connection hooks when the socket opens.

- Smooth simulation ticks keep monotonic deadlines across callback work and catch up after timer delays, with at most eight ticks per callback. Idle rooms restart without old debt, and rewind history preserves distinct timestamps during catch-up.

- New smooth entities are announced to peers even when they remain idle, including subscribers on other cluster instances. Repeated syncs do not repeat the announcement.

- **Breaking:** The default `live.lock` now caps queued callers at 1000 per key and immediately releases timed-out queue nodes. Optional `maxExecutionMs` provides `ctx.lockSignal` cancellation without releasing mutual exclusion early; bounded-label metrics expose queue pressure and timeout events. **Action required:** handle `LOCK_QUEUE_FULL` under contention or configure `maxWaitersPerKey`; custom lock capacity remains configured on its instance. Timer delays above 2147483647 ms now reject at declaration.

- Cron calendar matching in the system timezone now uses local date fields, preserving timezone changes and daylight-saving behavior while avoiding per-tick formatter allocation.

- Source and IDE hook examples include `close` and `unsubscribe`, preserving subscription cleanup when copied into application hooks.

- Smooth joins on non-owner cluster instances scope their initial snapshot to the subscriber's area of interest while retaining the full server shadow for later visibility changes.

- Multiplayer room views restore their latest selection, locks and typing after rejoining, and hold sends throughout connection outages. Generated rooms combine restoration into one delta within the server's field limits. Retention is byte-bounded, offline releases override retained claims, and the final view leaving clears automatic restoration even during an outage.

- Failed development module reloads restore aggregate window loaders and their boundary and slide timers, preserving autonomous window updates until the next successful reload.

- Histogram integration guidance describes the extensions registry's fractional-second defaults and the explicit realtime range through 10 seconds.

- The scaffold checks its Node prerequisite before resolving third-party dependencies, preserving the actionable upgrade message on older runtimes.

- Importing the DevTools configuration API only mounts its overlay in explicit development mode. Accessible labels, duration units, telemetry messages and preview suffixes follow its presentation settings.

- Forgetting a room member immediately removes its presence and cursor from connected peers, using the captured room platform for storage cleanup and owner succession when no erasure platform is configured. Bare and replay publications must confirm before erasure completes; failures remain retryable.

- Failed smooth initialization releases a newly added wire subscription and empty topic record, while preserving live members, accepted resyncs, and concurrent joins.

- Room departure, eviction, and user erasure remove cursor samples from connected peers. Cursor-only publishers are tracked through socket disconnect without requiring a room subscription; other tabs and cluster members retain their shared cursor until the identity leaves.

- Clearing DevTools captures preserves pending RPC timing and records disconnect failures without payloads.

- DevTools coalesces automatic status announcements over five seconds while confirming user actions immediately.

- DevTools payload previews cut at grapheme boundaries within a bounded window, fall back to code points without `Intl.Segmenter`, never split a surrogate pair, and report omitted code units separately.

- DevTools capture and payload-format toggles keep stable visible names that match their accessible names in both pressed states.

- Aggregate privacy guidance explains that single-state and lifetime noise offsets persist across restarts and can be removed with one known true value.

- PostgreSQL notification examples await startup before serving traffic and document dedicated-session budgets and ordered shutdown.

- DevTools instrumentation requires an explicit development build signal, so production clients from bundlers without import.meta.env retain no DevTools histories.

- Stream invalidation matches logical topics within the owning tenant. Broad unscoped patterns no longer reload another tenant, and disconnect removes only that scope's watchers.

- Signal subscription setup safely ignores a native socket that closes during asynchronous connection initialization.

- Stream unsubscribe and disconnect cleanup wait for pending subscribe hooks, preventing room presence, ownership, and enumeration from surviving a departed socket.

- `live.public` preserves typed handler signatures and appears in generated `$live` declarations for JavaScript and TypeScript modules.
  **Action required:** none; see [public RPC intent and module guards](README.md#per-module-auth).

- The scaffold rejects Node versions below 22.12 before prompting, creating a project or installing dependencies.
  **Action required:** upgrade to the [supported runtime](README.md#version-compatibility) before running the scaffold.

- **Breaking:** Room actions cannot use the generated client member names `data`, `presence`, `cursors`, `owner` or `rooms`, even when an optional surface is disabled. Declaration errors now identify the action to rename. **Action required:** rename any action using one of these names before upgrading.

- `realtime()`, generated WebSocket hooks and README examples include stream and connection cleanup exports. The Vite plugin warns once when a routing hook omits `unsubscribe` or `close`, explaining the retained state.

- Manual setup now runs a dependency-free shared counter with complete connection hooks, local-only identity, two-tab checks and restart instructions.

- Clarify that stream subscriptions also pass through adapter authorization and connection limits before loading data or joining a room.

- Room subscriptions release only the membership references they acquired, preserving other connections after capacity refusal, presence errors, or failed initialization.

- Cron ticks align to wall-clock boundaries, avoid duplicate minutes and seconds under timer drift or clock rollback, and coalesce missed slots after a pause.

- Alarm capacity and invalid-deadline refusals reject with structured `ALARM_CAPACITY` and `VALIDATION` errors through the returned promise in memory and durable modes, preserving acknowledged schedules.

- Durable idempotency duplicates wait for their original result; bounded retryable responses preserve offline mutations and retry with backoff instead of entering conflict handling.

- The in-process idempotency store protects accepted results and partitions admission by tenant, reserving capacity for small tenants and counting running handlers. **Action required:** handle retryable `IDEMPOTENCY_CAPACITY` when tenant or process capacity is exhausted; handlers have not run. The default limits are 1,000 per tenant and 10,000 total, with the final 1,000 reserved for tenants below 100 entries. Without a tenant resolver the whole store is available.

- Idempotency erasure remains effective for long-running handlers and duplicate waiters after the recent-tombstone sweep, while fresh calls outside the grace window cache normally.

- Durable alarm claims retain their execution until successful completion. Failed and interrupted executions stay inspectable for explicit retry, preserving their generation and effect idempotency key without overwriting newer schedules. **Action required:** upgrade custom stores to the full retained-execution contract and enable `due()` polling for explicit retries; see the [0.6 upgrade guide](docs/0.6-upgrade.md). The `alarm.execution.failed` event now carries operational `errorClass`/`durable` fields, without raw handler errors or topic identifiers; update diagnostic consumers.

- Alarm callbacks restore the persisted tenant scope for storage access and scoped helpers on both precise timers and restart recovery.

- Framework signals, room membership and multiplayer events, smooth and document updates, and automatic stream publishes declare an unsequenced delivery policy so multi-worker adapters accept them. Application publish options and replay-assigned sequences retain their existing meaning.

- Apply module guards to every room stream, room-list RPC and room action in `createTestEnv`, matching the generated registry. Tests with guarded room modules now enforce those guards.

- Server introspection declares the adapter version tuple; packed-consumer checks preserve startup version resolution and external runtime imports in SSR builds.

- Run the installed native preflight before generated scaffold build verification, publish the Linux libc floor, and verify the minimum Node 22.12 build profile on Ubuntu 24.04.

- Vite registry updates stay inside the configured live directory, serialize with startup, and contain asynchronous reload failures. Nested worktree hooks no longer inherit the parent registry.

- Idempotency TTLs reject fractions, NaN, and infinity during registration so in-memory and durable stores share the same non-negative integer seconds contract. Zero still skips cache writes.

- Upload cleanup checks entry ownership so a canceled request cannot remove a newer upload reusing its stream ID or release its capacity.

- Shutdown reports whether tracked work drained or timed out, with remaining work and elapsed time available before teardown and in the hook result.

- Aggregate privacy controls are documented as cohort suppression and keyed statistical noise, without a differential privacy guarantee or enforced privacy budget.

- Circuit breaker wrappers honor the extensions guard and recovery probes, preserve handler errors for failure tracking, and return actionable availability messages while recording bounded operator diagnostics.

- Redis, Postgres, and idempotency integration examples use the extensions package exports and factory names.

- README entry links now describe the reader action for documentation, tutorial, and demo.

- Documented erasure-hook user hashes as pseudonymous identifiers with access and retention requirements.

- Clarified that tenant prefixes and logical topics share the transport topic-length budget.

- Errors from connection hooks are reported without stopping offline replay or other Svelte store subscribers, while retaining the config object as the callback receiver.

- Reconnect snapshots, replay responses, buffered events, and non-array pagination responses update the authoritative stream state and optimistic display together, so settling a mutation cannot restore stale data.

- A server event with a null key confirms only the matching optimistic mutation, preserving unrelated function-based updates.

- Offline persistence orders writes and deletes for each stored key, so a delayed write cannot restore a settled mutation or replace a newer upload checkpoint.

- Smooth configuration types accept the existing `snapshot` and
  `snapshotDebounceMs` options for cluster handoff.

- Derived streams serialize asynchronous recomputations, discard results invalidated by newer source events, and stop pending work when a dynamic stream closes or its module reloads.

- IndexedDB persistence reopens closed connections and bounds database opens and restore scans to five seconds, allowing offline replay to continue when browser storage hangs. Storage warnings distinguish failed writes from failed deletions.

- The scaffold exits with an actionable error when piped input omits a project
  name or template, instead of starting an unusable prompt and exiting 13.

- DevTools has a visible launcher, a named region, and restores focus after Close or Escape.

- DevTools tabs, stream expanders, and capture toggles expose keyboard and assistive-technology state.

- DevTools preserves focused controls and stream rows during telemetry refreshes.

- DevTools fits small viewports and supports clamped pointer movement, keyboard movement, and corner docking.

- DevTools uses shared host-overridable color tokens with a contrast-tested dark theme and forced-color support.

- DevTools text meets AA contrast and keyboard focus has a visible, unclipped indicator.

- Long DevTools paths, topics, errors, and channel identifiers wrap within the panel.

- DevTools renders every retained RPC history entry, including the oldest entries in its 50-record ring.

- DevTools explains prediction recovery and gives actionable instructions in empty views.

- DevTools shows the bound connection state, transition age, stable failure metadata, and recovery guidance.

- DevTools announces connection, error, capture, and clear transitions through one polite status region.

- Cleared DevTools stream events can be restored for 30 seconds while new events continue arriving.

- DevTools stream capture starts paused; disconnect and Clear captured data purge retained payloads and undo state and disable unsafe capture.

- Managed streams retain adapter subscription ownership across pending requests and let the adapter send the final unsubscribe once, including when another consumer shares the topic.

- DevTools keeps translated opening focus reliable and masks Smooth identifiers until unsafe payload capture is enabled.

- Keyed streams consistently ignore rows without their key and warn in development. The max item count now applies to snapshots, hydration, pagination, and live additions.

- Dynamic derived subscriptions recheck scope after asynchronous admission and initial responses, and drain ownership even when session or tenant lookup fails.

- A revoked derived loader cannot return stale initial data or roll back a newer subscription for the same connection and topic.

- Derived authorization checks reuse an internal identity context and preserve detached recomputation contexts, avoiding per-subscriber and per-update connection-view allocation.

- Every README code fence has compiled or explicitly scoped coverage; runnable examples execute against the packed npm package, and documented server symbols have matching declarations.

- Erasure rejects incomplete in-memory and document cleanup after attempting the remaining surfaces, and reports bounded operator diagnostics without private failure payloads.

- Hook validation checks JavaScript and TypeScript runtime exports, avoiding false warnings for handler aliases and missing warnings for comments or type-only exports. Scaffolds use a direct message re-export.

- Generated counter examples announce connection, count and error changes, offer a connection retry, and handle failed increments with labelled keyboard controls. Their Chromium accessibility checks run in the pull request verification lane.

- CLI prompts use Clack 1.8 while preserving the displayed default project name, validation, cancellation, and template selection behavior.

- Changing the offline storage key or store switches queue ownership, cancels former callers, restores the new scope, and keeps late restore/replay work from writing to another account. Reconfiguring persistence retries failed scans.

- Offline restore reserves sequence numbers with a keys-only scan and skips unreadable values without disabling other persisted mutations. `offlinePersistence()` exposes storage health, unreadable row counts, and failed queued writes.

- Offline replay keeps mutations queued by a replay callback and never sends calls that callback-driven overflow already evicted.

- Unsent RPC frames remain owned by their pending requests, so disconnect or timeout rejection cannot leave a frame that sends after reconnect. Initial calls wait through failed connection attempts, including batches and binary RPCs.

- Presence and room-owner erasure now report unconfirmed Redis cleanup, retain bounded retry state, and remove identity fields idempotently across join and disconnect races.

- Added `clearOffline()` for verified local queue/checkpoint erasure and pending-call cancellation. Persisted mutations expire after seven days by default; IndexedDB cleans expired readable rows across accounts when opened, with configurable finite retention. **Action required:** choose `offline.retentionMs` if your app needs a different window; await [offline erasure](README.md#durable-persistence-survive-a-reload) during logout.

- Active offline retention checks expiry atomically before deleting, preserving fresh rows from another tab. Shared custom stores can implement `deleteExpired` for the same guarantee; rows without timestamps remain available for explicit erasure.

- Aggregate erasure requires an explicit policy. `forget: 'reset'` clears pending output and held privacy values and prevents late snapshots from restoring erased data; `forget: 'retain'` preserves declared non-personal state while removing contributor identities. Missing policies report `FORGET_INCOMPLETE` without disturbing hydration or timers. **Action required:** declare a policy on every aggregate used with `live.forget`; use `retain` only when reducer state, snapshots and outputs contain no personal data.

- Stream subscriptions split by the shared 50-call limit and a conservative byte budget. Oversized incoming batches reject every affected request immediately; complex arguments serialize only when sent.

- Mapped streams use Svelte derived stores for lazy activation and shared teardown; repeated cleanup no longer disconnects another consumer.

- Public RPC exports register in the generated server registry, matching their generated client callable paths.

- Reconnect deltas retain authoritative rows that overlap optimistic creates.

- Diagnostics use the shared `lantean/diagnostic` identity and deliver to the same process-wide event sinks as the adapter.

- Stream cleanup is idempotent, canceled detaches preserve later resume grace, and queued reconnects discard replay cursors that age past their trust bound before the socket opens.

- Skip attach-window frames already included in explicit latest/set replay responses while preserving live changes beyond the replay read.

- Preserve live platform trace and request correlation when reactive publishes pass through a cluster bus.

<a id="scaffolder-sveltekit-2-pin"></a>

- **The scaffolder sets up a working project again.** It ran the latest
  `sv`, and since `sv` 1.0 (released 2026-10-01) that creates a SvelteKit 3
  project, which `svelte-adapter-uws` and `svelte-realtime` do not support:
  with npm, installing them stopped with `ERESOLVE`, leaving a bare
  SvelteKit project. The scaffolder now runs `sv@0.17.1`, the last release
  that creates a SvelteKit 2 project, and the README's manual setup says to
  do the same.

- **A connection closed for good stays closed, and every call says so.**
  The client listened for a terminal close through a `ready()` member the
  adapter's connection object does not have, so it never noticed one and
  nothing reported `CONNECTION_CLOSED`. After a terminal close code, a
  rejected auth preflight or exhausted retries, a call queued on the dead
  connection and timed out after 30 s. After `connect().close()` it was
  worse: the adapter builds a new connection for anything that reaches it
  once the old one is gone, so an RPC, a stream mounting or unmounting, or
  a store such as `status` opened a new socket, while the client kept
  listening to the closed one and every call still timed out. The client
  now takes status `'failed'` as the signal and does everything through the
  connection it is bound to: RPCs, `loadMore()` pages and uploads still
  pending reject with `CONNECTION_CLOSED` instead of `DISCONNECTED` (the
  drop that uses up the last reconnect attempt still rejects them with
  `DISCONNECTED`), streams with subscribers show it on `.error` once and
  keep their data (a stream subscribed again later shows the same error),
  later calls reject at once, and once the client has seen the close no
  call, stream, upload or listener of `svelte-realtime/client` opens a
  socket; `status`, `failure` and `onDerived` read the closed connection
  instead of opening a new one. A queued offline mutation with a stored copy
  stays queued, its call pending, and replays on a later page load, since a
  closed connection can just mean the session expired while offline; one
  without a stored copy (persistence off, no IndexedDB, a write that failed)
  rejects with `CONNECTION_CLOSED`. `configure({ url, auth })` after a close
  for good is ignored, with a warning in development.

- **A drop while the offline queue replays no longer costs the call it cut
  off.** The call being replayed when the connection dropped was rejected
  with `DISCONNECTED`, reported to `onReplayError` and its stored copy
  deleted, though it may never have reached the server. The calls behind it
  were queued again as new entries that the replay then waited on, so it
  never finished: `uploading` stayed `true` and nothing replayed again
  before a reload, which then sent those calls twice. Now the replay stops
  at the drop, and the calls it cut off and the ones it had not sent yet
  stay queued as they were (same stored copy and idempotency key, promise
  pending) and replay in order on the next reconnect, through `maxAge` and
  `beforeReplay` again; past `maxQueue`, the oldest are dropped with
  `QUEUE_FULL` as usual. A call the device slept through is sent again at
  once when the socket has not reported a drop. A replay is sent only on an
  open socket, so a replay sent as the socket closes no longer waits in the
  send queue and goes out a second time after the reconnect, and a socket
  the adapter replaces without reporting a drop cuts the replays on it like
  a drop does, also when the replacement starts between two replays. An
  answer from the server is a replay failure whatever its code, also when
  the close lands in the same tick.

- **A queued offline call stores and replays the arguments it was made
  with.** The queue kept the caller's own objects and serialized them only
  at replay, so a `$state` object edited after an offline `save(form)`
  replayed the edited values. IndexedDB cannot store a Svelte 5 `$state`
  proxy either, so with `persist: true` such a call was never written: it
  did not survive a reload, and a connection closed for good rejected it. A
  queued call now keeps a JSON copy of its arguments, the form the wire
  carries, taken when the call is made; that copy is what replays, what is
  stored, and what the offline hooks see. A call made through `.fresh()` or
  `.with()` whose arguments cannot be serialized (a `BigInt`, a cycle) is
  rejected at once instead of being queued.

- **A call queued while the stored offline queue is restored no longer
  takes a stored mutation's place.** Each stored mutation is kept under its
  sequence number, and the counter moved past the stored ones only once the
  restore had read them. A call queued in that window (offline right after
  `configure({ offline: { persist } })`) took a number a stored mutation
  already had, and one of the two was lost: either its write replaced the
  stored mutation before the restore read it, or the restored mutation's
  replay deleted the new call's copy, leaving a call that a reload would
  not replay. A call queued during the restore now gets its number, and its
  write, once the restore has read the stored queue. When the stored queue
  cannot be read in full, nothing is written, deleted or checkpointed for
  the rest of the page, so no call can take the place of a mutation nobody
  could read; the queue goes on in memory, with a warning in development.
  When only its checkpoint cannot be read, the checkpoint is left alone for
  the page and the queue is stored as usual. The built-in store's `getAll`
  now rejects when a read fails (it found nothing before, which read as an
  empty queue), and a custom store's `getAll` should too; an answer that is
  not an array counts as a failed read. A restored row takes its seq from
  its key, the key its settle deletes, and a corrupt checkpoint is ignored.

- **A `persistKey` that another one extends with `:` no longer restores
  the other's queue.** The restore took every stored row whose key began
  with its own, so with the keys `a` and `a:b`, a page under `a` restored
  `a:b`'s mutations and replayed them in `a`'s session, and never deleted
  them, so they replayed again on every load. The restore now takes only
  rows whose key is exactly its own persistKey and a sequence number, and
  ignores anything else a custom store returns.

- **An `onReplayError` that throws no longer stops the offline replay.** It
  ended the replay where it was: the failed call's promise never settled,
  and the calls behind it were never sent (with persistence they came back
  after a reload). `onReplayError` is now an observer whose errors are ignored
  (with a warning in development), like `onConflict`.

- **`offlineCheckpoint().gapDetected` follows the order mutations were
  queued in.** A failure counted against any mutation that succeeded after
  it in the same replay, so a concurrent replay reported a gap when a later
  mutation failed before an earlier one succeeded, and a failure never
  counted against a success in another replay, as when a drop put a call
  back after an earlier one failed. A call a full queue dropped never
  counted at all. The gap now opens when a mutation goes up while one
  queued before it failed or was dropped by a full queue, whichever settled
  first. When a lost connection or a page that closes cuts a replay off,
  the replay that carries it on, also after a reload, belongs to the same
  upload batch; a cut batch closes no gap, and neither does a batch that
  opened one. The gap closes when a later batch goes up in full, with
  nothing failing, nothing cut off and nothing left queued. After a reload,
  new mutations are numbered past `lastUploadedSeq` and past the seq a
  carried batch failed at, even when no stored mutation is left.

- **A call a custom `offline.replay` function leaves out is dropped, not
  forgotten.** The function picks the calls to replay, but a call it left
  out was never settled: its promise stayed pending, `pendingMutations`
  stopped counting it, and its stored copy replayed after the next reload.
  A function that threw lost the whole queue until a reload. A call the
  function leaves out now rejects with `STALE` (with `onReplayError`, its
  stored copy deleted) and counts toward `gapDetected` like any dropped
  call, and so does one it answers with `null` for (an `undefined` item
  reads as a forgotten `return`: it is warned about, and an answer made
  only of such items decides nothing); a call it returns twice replays
  once; a copy whose args cannot be serialized drops its call as `STALE`
  (unless the answer also holds a sendable copy of it),
  with the error as the cause; a returned copy is matched to its call by
  `resolve`, or, when its `resolve` is not a function (a JSON copy of the
  queue has none), by its `seq` and `idempotencyKey` (now on the `OfflineEntry` type), and its
  `path` and `args` are replayed under that call's idempotency key;
  anything else it returns is ignored with a warning in development; and a
  function that throws, returns a promise, returns no array or returns
  items other than `null` none of which is a queued call leaves the queue
  to replay as it is,
  with a warning in development. A queued call whose stored args cannot be
  serialized (stored by an earlier version with a `BigInt` or a cycle in it)
  is dropped as `STALE` before the function sees the rest. The function gets copies of the queued
  calls, so changing one no longer changes the call itself, its
  idempotency key or which stored copy its settle deletes. The README now
  documents `replay`.

- **A call the full offline queue drops is reported to `onReplayError`.** A
  call restored after a reload and dropped to make room had no promise
  anyone held and no other report, so it vanished silently. A call the
  queue drops now goes to `onReplayError` with `QUEUE_FULL`, like a `STALE`
  drop, once the call that pushed it out is queued (or the replays a lost
  connection cut off are put back). While the hook reports such a drop,
  each call it makes can push out another queued call: a restored one is
  reported in turn (so a hook that queues a call on every report can work
  through every restored call), and one whose caller holds its promise is
  only rejected, so a hook that queues a call cannot keep the queue
  evicting. `maxQueue` is rounded down, to at least one; a falsy value, or
  one that does not convert to a number, counts as unset (100).

- **A `pendingMutations` or `uploading` subscriber that throws no longer
  stops the offline queue.** Both were svelte/store writables, so a
  subscriber that threw broke off the queue logic that had set them: the
  replay could stop for the rest of the page, or a call made offline
  rejected with the subscriber's error though it was queued, and the throw
  left svelte/store's shared notification queue stuck. Both stores now call
  each subscriber on its own and report an error one throws (with
  `reportError`, else `console.error`) without keeping the other
  subscribers or the queue from running. They otherwise notify as
  svelte/store writables do (`invalidate` first; a value either store sets
  from inside a subscriber of either is delivered once the current
  delivery ends), except that a subscriber not yet called with a value
  that is then replaced gets only the newer one, and a subscription ended
  during a delivery is not called.

- **The `Failure` type matches what `failure` reports.** `class` can be
  `'DRAIN'` (a close the server announced with a drain advisory), and
  `diagnosticReason` is declared, with `reason` as its deprecated alias.

- **A `live.aggregate` tumbling window closes at its boundary, and once.**
  Boundaries and timer delays came from the runtime's cached clock, which is
  refreshed once a second, so a window closed up to a second late and took
  in events that belonged to the next one. When the cached clock still read
  before the boundary as the timer fired, the window closed a second time up
  to a second into the new period, publishing the new window's first events
  as a closing state and then discarding them. Boundaries now come from the
  exact clock. A timer that wakes early, as it does after the wall clock is
  stepped back, waits for the boundary. From 50 ms before a boundary each
  event checks the clock, so an event that arrives after the boundary while
  the timer is running late starts the new window first (unless the event
  loop was blocked through those 50 ms), as does one that arrives about a
  second or more after the wall clock jumped past it; a window load after
  the boundary always does. An app that names the current window from
  `Date.now()` agrees with the aggregate about which window an event is
  in. When an aggregate is fed by another aggregate's tumbling window,
  directly or through other aggregates, a closing state counts toward the
  downstream window that holds its boundary: the upstream window closes
  first at a boundary they share, whichever timer fires first. An
  aggregate in between that has a `debounce` passes the state on after
  that delay.

- **A tumbling window with a `tz` no longer closes over and over around a
  daylight saving change.** The local boundary was turned into an instant
  with the offset of the wrong side of the change, so a minute or hour
  window got a boundary at or before the current time and closed on every
  timer tick, for up to five hours (New York when the clocks go back,
  Berlin when they go forward). A period now follows the local calendar in
  `tz`: a day lasts 23 or 25 hours across a change, an hour the clocks skip
  has no window, an hour they repeat is one window, and a minute window
  closes every minute.

- **A monthly window no longer closes every millisecond for the first days
  of the month.** `setTimeout` turns any delay over about 24.8 days into
  1 ms, and every month is longer than that, so a `period: 'monthly'`
  window, or a `durationMs` window longer than 24.8 days, published and
  reset on every tick until less than 24.8 days were left. Long waits now
  run in capped steps.

- **A tumbling `anchor` that is a `Date`, a string or outside the `Date`
  range, and a tumbling `durationMs` under 1, are refused when the
  aggregate is defined.** A `Date` or a string turned the boundary
  arithmetic into string concatenation, an anchor that far out loses the
  precision that keeps a boundary after the current time, and a sub-ms
  duration closes the window on every 1 ms timer tick; the window closed
  at the wrong times or on every tick. `live.aggregate` now throws and
  says to pass `date.getTime()`. A falsy `anchor` still means 0.

- **A reducer `init()` that throws as a tumbling window starts a new period
  is reported instead of thrown.** The window keeps its previous state, and
  with it its k-anonymity cohort and noise, until the next boundary, and
  the error, logged once per boundary, no longer escapes the boundary timer
  or the publish or subscribe that closed the window.

- **A sliding window with `privacy` draws new noise on every slide.** The
  per-slide noise seed came from the cached clock, so slides shorter than a
  second shared a seed, and with it the noise offset, for several slides in
  a row, and a wall clock stepped back could bring back an earlier slide's
  seed. The seed now comes from the exact clock and moves forward on every
  slide.

- **A stream released before the server answered its subscribe no longer
  keeps the subscription.** The release reached the server only for a topic
  the client had already been told, so a stream let go within a round-trip
  of subscribing (a quick switch between boards, an `{#if}` that closes at
  once, a preload that is thrown away) left the socket subscribed until the
  tab closed; on a room's data stream that kept the user on the roster, and
  in the owner role, for the rest of the session. A subscribe and an
  unsubscribe in the same tick, as `get(store)` does, now send nothing. A
  request already sent is still answered, and the client then releases what
  the server subscribed, unless another stream on the page holds that topic.
  The same goes for an answer that arrives after the stream timed out, after
  a newer subscribe replaced it, or after the socket dropped with the
  request still in the send queue, and for a `loadMore()` page, which the
  server also subscribes for. A release frame also waits while a subscribe
  that a stream on the page is waiting for has not had its topic named by
  the server yet, for at most the RPC timeout, so it no longer reaches the
  server ahead of that subscribe to undo or cut it; when one tick releases
  a stream and subscribes another, as a room switch does, the release goes
  out first unless another subscribe is still in flight. Tests run the
  client stream against the server's dispatch with every frame held until
  the test delivers it.

- **A stream whose first subscribe never got through subscribes again when
  the socket opens.** A stream takes the first open it sees as its baseline
  rather than a reconnect, so one whose queued subscribe a failed connect
  attempt rejected, or that timed out while the socket was still
  connecting, kept the error and never loaded (while the request still
  reached the server), and one that loaded over a socket opened behind a
  hidden tab, which dropped and came back while the tab stayed hidden,
  never had its subscription restored. Such a resubscribe ages the replay
  cursor across the outage like any reconnect.

- **More than 50 streams subscribing in one tick no longer all fail.** The
  client sent them as one batch frame, which the server refuses whole above
  50 calls, so every one of them timed out. They now go out in frames of at
  most 50.

- **A room or multiplayer config written with shorthand keys, spreads or a
  named object generates the client it declares.** The Vite plugin read only
  the `name: value` and `name()` members written in the call, so
  `{ topic, presence }`, `{ ...shared, cursors: true }` and
  `live.multiplayer(config)` lost every other key: `board.room(...)` never
  held the data stream, so the user never joined, never appeared in
  `others`, could not hold the owner role, and had every cursor sample,
  presence field and reaction dropped; shorthand `presence` beside `typing`,
  `locks` or `selections` failed the build with "has no presence function".
  The plugin now reads the config the way JavaScript evaluates it, through
  the `const` declarations in the same file and through a wrapper given a
  single object such as `withDefaults({ ... })`; an expression it cannot
  read that way is read from the first object written in it, as before, and
  `room(...)` joins when a part it cannot read may supply `presence` or
  `owner`. A `merge`, `key` or `selections` value it reaches through a spread
  or a const meets the rule for one written in the call: a template literal
  with `${...}` fails the build, instead of the client quietly using the
  default. The same reading applies to `actions` and to a `live.aggregate()`
  `windows` option.
  A call inside an action's value (`rename: withAudit(fn)`) no longer
  generates an extra action, an `actions` identifier the plugin cannot read
  no longer picks up the keys of a later object, and `presence: null` counts
  as no presence, as it does on the server. A presence field whose value the
  plugin cannot evaluate no longer fails the build; the server's check when
  the module loads decides. The plugin's source scanner also stops taking a
  division after a name, a number or a closing bracket
  (`total / 4, // per quarter`) for the start of a regex, and stops ending a
  regex at a `/` inside a character class; either could hide the code after
  it from every generated stub. See "How the config is read" in the README.

- **A lock or selection the roster will not keep is no longer shown to live
  members.** The presence send path forwarded every field of a delta while
  the roster kept only the room's declared surfaces within their bounds, so
  a lock key outside a `locks` allowlist, a selection in a room without
  `selections`, a value over the 1 KB bound, or keys past the 64-per-delta
  limit showed in every live member's `room.locks` / `room.selections`
  while no late joiner ever saw them. The roster's per-field decision now
  governs the live frame too, and a delta left with nothing to send is not
  published. A release (`null`) always goes out, since it can only clear a
  field. Typing and app fields are unaffected. Tests assert the frame and
  the roster together for each case.

- **A Svelte too old for a rune feature gets a build error naming it.**
  `live.doc`, `live.smooth`, a `live.multiplayer` export with presence,
  cursors, an owner or a field surface, and an enumerable `live.room` ship
  Svelte 5 rune modules, so on Svelte 4 they failed inside the package (the
  lobby view once `rooms()` ran), on a Svelte error that named none of
  that. The Vite plugin now reads the Svelte version the project installs
  and, when a `$live` module needs one of those modules, stops with an
  error naming the module, the feature and the Svelte it needs: Svelte 5,
  and 5.7 or later for the multiplayer view (a module that imports several
  of them is held to the newest floor). The peer range keeps Svelte
  4, which the rest of the package supports. A
  room or multiplayer flag spelled out as `false` (`enumerable: false`,
  `cursors: false`, `typing: false`) no longer generates the surface it
  switches off, which pulled in the rune module and, for a presence field,
  failed the build asking for a presence function. Tests generate each rune
  feature against a fixture-installed Svelte 4 and Svelte 5, the
  multiplayer view against 5.6 and 5.7, and a plain stream module, the
  switched-off flags and an unreadable Svelte install against Svelte 4.

- **A late joiner now sees the locks and selections members already hold.**
  The roster persists them inside the member's presence payload, so the
  snapshot a joining client loads carried them under `data`, while the room
  view reads them where a live update puts them, beside `data`: a joiner's
  `room.locks` and `room.selections` stayed empty until the holder changed
  something. A multiplayer room's snapshot now lifts the fields it declares
  out of the payload onto the entry, and a live `join` is shaped the same
  way; rows already stored work as they are. A replica acquiring a member
  who is already present - a second tab landing on another instance - also
  no longer rewrites the member's row, which erased a held lock from the
  roster; a fresh join still replaces a row left over from an earlier
  membership. Tests build the room view from what the real presence loader
  returns after a lock and a selection, and pin the scoping, a live join, a
  second replica's acquire, a leftover row and the joiner's own sequenced
  entry against the shared roster.

- **Silent-topic dev warning no longer fires for topics the framework itself
  publishes.** The watchdog only observed `ctx.publish`, so every
  `live.aggregate` window output, single-state aggregate, derived recompute,
  `live.cron` tick, stale or invalidation reload, throttle trailing edge,
  replay-routed write, native `ctx.batch` list, out-of-band `publish()`,
  and every event relayed in from another instance left it armed and it
  warned about silence on a topic publishing at full rate, with remediation
  text pointing at handlers that do not exist. Every framework-internal
  publish now passes one choke point that marks the topic live (the local
  delivery of a cluster relay included), and a new check gate
  (`scripts/check-publish-routing.js`) fails the build on any bare
  `.publish()` or `.batch()` on a platform receiver outside it, aliases
  included. Regression tests hold a windowed aggregate output, a single-state
  aggregate, a cron tick, a throttled publish, a native batch, and an
  out-of-band publish past the threshold and assert no warning.

- **A peer's presence join published while your own subscribe was still
  loading is no longer lost.** The server registers the socket for fan-out
  before a stream's loader runs, and a batch answers only once every item's
  loader resolved, so a join delivered in that window reached a client with
  no store for the topic yet and was dropped: with a Redis-backed roster or
  any app await in the join, a few percent of two-visitor pairings left one
  side permanently blind to the other, with no resync. The early attach frame
  (see Changed) closes the window; the roster snapshot is unchanged and the
  buffered join fills the rest. Tests drive the real dispatch path with one
  joiner parked on an app await while a peer joins, and pin the wire order
  and the client-side replay.

- **Anonymous guest identities are salted per process.** The guest key was a
  bare per-process counter, so the first anonymous socket on each replica of
  a cluster shared one presence key: the shared roster held a single entry,
  each side filtered it out as itself, and two visitors on different
  instances never saw each other in any room. The key now carries a
  64-bit per-process salt drawn from the runtime seam (a pinned simulation
  stays reproducible; a fleet cannot collide); a socket keeps its key for its
  lifetime and an authenticated id still wins. The salt is visible to room
  members in each other's guest keys and carries nothing but process
  identity.

- **A no-op event in a frame no longer hides a modification made earlier in
  the same frame.** The per-frame dirty flag was assigned from the last event
  rather than accumulated, so a superseded cursor sample for one key (or an
  identical `set`) arriving after a fresh in-place update for another key
  skipped the store emission for the whole frame; subscribers saw the new
  value only on the next modifying frame.

- **A failed room subscribe no longer skips the leave grace of another room
  on the same socket.** The rollback marker was keyed by socket alone, so
  while one room's failed subscribe rolled back, any other room's ordinary
  unsubscribe on that socket released its presence immediately instead of
  through the grace window. The marker is now keyed by socket and topic.

- **A join's claim barrier slot no longer outlives the batch that consumed
  it.** The dispatch settle that runs after every join recreated a slot the
  paired loader had already consumed, and the stale slot lived until the
  membership drained. A null settle now only closes a slot that still exists.

- **A reordered cursor sample no longer parks a peer's cursor mid-gesture.**
  Cursor frames crossed the cross-instance relay with no ordering of their
  own and the client merge was unconditional last-write-wins, so a late
  sample from the first burst landed as the newest and stayed until the next
  move. See the ordered cursor frames under Changed; tests cover an older
  sample from one connection arriving after a newer one, a burst reordered
  within one animation frame, and a lock released from a new connection on
  a replica whose wall clock is behind.

- **`close()` drains a topic that was unsubscribed and then re-subscribed on
  the same socket.** The per-socket record of already-drained topics was never
  cleared on a fresh subscribe, so a join, leave, rejoin, close sequence
  skipped the final `onUnsubscribe` and left a ghost roster member and a
  locked room owner behind. A fresh subscribe now clears the record for that
  topic; the double-drain protection for a topic that stays unsubscribed is
  unchanged.

- **`SmoothEntity.shoot(cmd, options)` forwards its options argument.** The
  facade dropped it, so an app could not supply the capture-time render
  instant (`options.rt`) and `maxRewindMs` was unreachable from application
  code at any value. Declared on the type; a test drives the real adapter
  channel and asserts the supplied instant reaches the transport.

- **Duration histograms declare seconds-valued buckets.**
  `svelte_realtime_rpc_duration_seconds` and
  `svelte_realtime_perf_actual_seconds` registered with no buckets, so the
  extensions registry applied its millisecond-shaped default starting at 1 and
  a 5 ms call and a 900 ms call landed in the same bucket. Both now pass
  explicit bounds from 1 ms through 10 s (the list the adapter uses for its
  own durations); the documented shim and the registry contract forward
  `buckets`, and a test asserts the two calls separate in the serialized
  output.

- **Vite plugin: self-sustaining HMR loop through `$types.d.ts` regeneration - full-reload storm for every connected browser (reported in #9, fixed on the 0.5.x line in 0.5.12).** `handleHotUpdate` filtered only on the live directory, so the plugin's own generated `src/live/$types.d.ts` fed back into its own handler, and `_writeTypeDeclarations` rewrote the file unconditionally - a fresh mtime per pass scheduled the next change event. Once anything touched `$types.d.ts` after the watcher was armed (most commonly a second Vite instance on the same checkout, e.g. a Playwright test server next to the dev server, whose `buildStart()` write ignited it), the loop sustained itself forever: a full SSR registry reload per tick and a full reload of every connected client, since the file is not in the module graph and Vite falls back to `full-reload`. `handleHotUpdate` now returns `[]` for `.d.ts` files (handled, no affected modules) and skips test files like the add/unlink watcher, and `_writeTypeDeclarations` compares existing content before writing, so an unchanged regeneration is a no-op - which also removes the cross-process ignition entirely. Regression tests pin the ignored `.d.ts` event, the ignored test-file event, and the mtime-stable idempotent write.

- **A `$derived` or `$effect` that is the first to touch a `live.doc`
  container no longer sticks at the value it read.** Container mirrors and a
  document's lifecycle runes (`synced`, `degraded`, `access`, `status`) are
  built on first access, and Svelte deliberately does not track a `$state`
  created inside the reaction that reads it. So whichever reaction happened
  to build the mirror read the seeded content once and never re-ran, while
  every reader that arrived afterwards tracked normally: a text binding or a
  `$derived` over a map stayed frozen at the snapshot it started from, and
  the same component worked as soon as anything else had touched the
  document first. Mirrors and the shared document are now constructed and
  seeded inside a short-lived effect root of their own, so the reading
  reaction tracks them like any other state. The seeding belongs in that root
  too: filling a mirror that has already escaped it writes to tracked state
  from the caller's own run, which costs an effect a redundant second run and
  makes a `$derived` throw. Regression tests compile the shipped rune module
  and drive it through an effect and a `$derived` that each build the text,
  map, and array mirrors by reading them, a reaction that acquires the
  document itself, and the server build, whose compiled effect root never
  runs its callback.

- **`store.phase` no longer flashes `initialized` on the way to `detached`,
  nor depends on `failed` with no error to show.** The session reset stamped
  the phase back to the not-started state before a detach had settled, an
  edge the documented machine does not have; the phase now belongs to the
  lifecycle transitions alone, and a cold-started store depends on `detached`.
  Because a release keeps the topic's error setter registered, a subscribe
  denial can still mark the phase `failed` inside the resume-grace window -
  the reset clears the error, so it now clears that phase with it rather than
  leaving a stream reporting a failure it no longer holds.

- **A guarded room no longer subscribes a denied joiner to its reactions
  topic.** Every other sub-stream runs the room guard before the socket is
  subscribed at the wire; the reactions ring is built on top of the room
  export after it exists, so it was reachable only through its loader - which
  dispatch runs after the attach frame and after the subscribe. For as long
  as an async guard awaited (a membership lookup), a rejected joiner held a
  real subscription and received every reaction published in that window
  before being rolled back. It now carries the same pre-subscribe filter, and
  the loader skips the guard the filter already ran.

- **Two presence updates for one key inside one animation frame no longer
  lose the fields only one of them carried.** Frame dedup keeps the newest
  sample per key, which is right for a cursor - the frame is the sample - and
  wrong for a presence delta, which carries just the fields that changed: a
  lock release arriving beside a typing flag was dropped whole, and the
  per-field ordering guard never saw it. Presence updates are exempt from the
  dedup; their order is already settled per field by their ordering token.

- **The test harness speaks the attach frame instead of only sending it.**
  `createTestEnv().connect().subscribe()` installed its topic listener by
  claiming a subscription entry that, at attach time, the server has not
  created yet - so the claim silently did nothing, the buffer was always
  empty, and the harness reproduced the pre-attach behaviour: an app test for
  the join window could not fail on a regression. The listener now parks and
  the subscribe binds it. A second subscription to one topic on one
  connection also gets its own listener again, and `register()` wires a
  room's reactions stream so `__reactions` is reachable in tests at all.

### Security

- Dynamic derived outputs isolate caller identities and recompute from current subscribers, preventing departed privileged contexts from serving other callers.

- **DevTools retains metadata only unless payload capture is explicitly
  enabled.** RPC and volatile arguments, RPC results, stream payloads, stream
  topics, and error messages are omitted by default; records keep only type,
  count, timing, status, and stable structural fields. Setting
  `__devtools.unsafeCapturePayloads = true` restores the prior key-redacted
  payload previews. Turning it off again purges payload-bearing rings, pending
  entries, stream previews, topics, and messages.

- **A client can no longer publish multiplayer frames under another user's
  identity, or rename its own entry.** The cursor, presence-field and
  reaction send paths merged the caller's payload over the frame after
  stamping it with the caller's identity key, so a payload field named `key`
  replaced that identity: a client could move another user's cursor, set
  typing or a lock on their roster entry for every live member, or send a
  reaction in their name. A presence delta could likewise carry `data` and
  replace the presence payload the server computed for the caller's own
  entry, so every live member rendered whatever name it chose. The server
  roster was never affected, so late joiners and members disagreed as well.
  The caller's identity key is now set after the payload in all three paths
  and `data` is dropped from a delta; a test sends a foreign `key` through
  each path and a `data` through a delta and asserts neither reaches the
  published frame. The payload is also merged without `__proto__`,
  `constructor` or `prototype`, so it cannot choose the frame's prototype and
  hand an inherited `key` or `data` to server-side watchers of the topic.

## [0.6.0-next.90] - 2026-07-30

### Breaking Changes

- **Outbound webhook signatures are now timestamped: receivers must verify `HMAC_SHA256(secret, timestamp + '.' + rawBody)`.** The delivery engine lives in `svelte-adapter-uws/plugins/webhooks`, whose new release signs `<unix-seconds>.<rawBody>` and ships the timestamp alongside as `x-webhook-timestamp`, so a captured delivery can no longer be replayed indefinitely - the receiver bounds freshness against its own clock. A receiver still verifying the old body-only material rejects every delivery after this upgrade; the old signature is deliberately not emitted alongside the new one, because a receiver accepting either form keeps the replay hole open. Verify with the plugin's `verifyWebhookSignature`, or follow the four-step receiver contract documented on `secret`. The `svelte-adapter-uws` peer floor moves to `^0.6.0-next.87` accordingly, and the swarm/test toolchain tracks `svelte-adapter-uws-extensions` `^0.6.0-next.63`, which also carries the `createForgetStore` owner-succession envelope the next.89 forget fixes consume. The `faultMode` rename below lands in lockstep across all three packages.

- **The sim swarm's fault-enablement knob is renamed `faultMode`.** On `runLiveSimSwarm` and the smooth swarm, `buggify` becomes `faultMode`, `buggifyProbability` becomes `faultProbability`, and the per-run flag and summary counter `buggified` become `faulted`. Mirrors the same rename in `svelte-adapter-uws` and `svelte-adapter-uws-extensions`, whose swarm contract this tracks. The old name was a term coined by another project and explained nothing on its own; `faultMode` shares a stem with the `faultProfile` and `faultProbability` knobs beside it. The committed golden corpora were re-blessed, since the per-seed fault coin derives from a seed-suffixed string that changed with the rename; regenerate a local corpus with `npm run sim:golden -- --update`.

### Security

- **`guard({ authenticated: true })` now rejects anonymous connections.** It tested `ctx.user != null`, but `svelte-adapter-uws` always upgrades a socket with a userData object (an anonymous one arrives as `{ remoteAddress }`), so the gate never fired on a real connection and any handler whose only authentication was this guard was reachable unauthenticated. The gate now keys off an authenticated IDENTITY - `ctx.user.id` (or `user_id` / `userId`) - at every classification site including `live.scoped()`. A present-but-empty id (`{ id: session?.userId ?? '' }`, a common no-session sentinel) no longer authenticates; `id: 0` still does, and each alias is probed independently so an empty `id` cannot mask a valid `user_id`. Object ids keep working (Mongo `ObjectId`, Prisma `Decimal`, a `Buffer`/`Uint8Array` uuid, which is read as bytes rather than UTF-8-decoded), but a value whose only stringification is a generic `[object Promise]` / `[object Map]` tag is rejected - accepting one would collapse every connection onto a single identity, which is what a forgotten `await` on `{ id: db.getUserId() }` produces.

- **`live.access.owner()`, `.team()`, `.org()` and `.user()` now require a value that identifies somebody.** They tested `!= null`, which admits `''` - the standard no-session sentinel (`{ id: session?.userId ?? '' }`) - and also a boolean or a plain object. So the shipped access predicates carried the same anonymous-connection hole as the authenticated guard above, on the surface whose own documentation offers it as the way to close authorization-bypass holes around per-org streams and RPCs. On the comparing predicates it was worse: the caller supplies the value compared against the expected one, so `''` on both sides matched exactly and any client could satisfy `org()`/`user()` against an unauthenticated connection. All four now apply the same VALUE test as the guard (note it is the same value rule, not the same field probe: the guard tries `id`/`user_id`/`userId` in turn, while `owner(field)` reads the one field you name). `0` remains a valid id; object ids are accepted by `owner()`/`team()`, which only test the field. `org()`/`user()` still compare the **raw** value with `===`, so a numeric org id continues to require a numeric argument - and by the same token an `ObjectId`/`Buffer` there can never equal a wire value, so normalize via `from` for those shapes. **Breaking** only for code that relied on a *non-identifying* value passing - mainly `live.access.owner('someBooleanFlag')`, which used to pass on `true`.

- **`live.access.role()` no longer matches inherited `Object.prototype` keys, and `live.access.all()` no longer fails open.** `role()` tested `role in map`, which walks the prototype chain, so `ctx.user.role` of `'constructor'` or `'toString'` matched a map that never declared it; the looked-up "rule" was then an `Object.prototype` member, and because the gate is a truthy test, `map['constructor']` (the `Object` constructor, returning a truthy object) and `map['toString']` (returning `'[object Undefined]'`) both **admitted** the connection. Any app that maps a client-influenced role claim onto `ctx.user.role` was one such string away from passing a role gate it never declared. Lookup is now own-keys-only, a non-string role is rejected, and a mapped value that is neither `true` nor a function denies instead of being called - the documented `{ viewer: false }` shape previously threw a `TypeError` that surfaced as `INTERNAL_ERROR`, turning an ordinary denial into a reported server fault. Separately, `live.access.all()` with **no** predicates returned `true`, so a rule list that resolved empty (config-driven, env-gated, or a `.filter()` that matched nothing) admitted every connection including anonymous ones; it now denies, matching `any()`, which was already correct by vacuous falsity.

- **Differential-privacy noise is no longer removable by a subscriber.** The noise seed was a public hash of public inputs, so any subscriber recomputed the draws and subtracted them, recovering the exact aggregate from one observation. Noise is now drawn from a counter-mode `HMAC-SHA256` stream keyed by an operator secret (`realtime({ privacySecret })`), shared across replicas so they still agree. The uniforms come straight off the MAC rather than seeding a 32-bit PRNG - a 32-bit seed would leave the whole per-window noise vector one of 2^32 candidates, and for integer-valued fields the published fraction pins the draw. The documented within-window limitation is unchanged: the offset is constant for a window, so an observer still sees exact deltas between updates inside one, and for a single-state or `lifetime` aggregate that window is the process lifetime.

- **Short-code keys widened from 32 bits to a 256-bit HMAC key.** The Feistel key was a 32-bit value, so one known `(id, code)` pair recovered it by offline brute force in about 30 seconds, letting an attacker decode any code and mint valid ones. `rounds` now has a hard minimum of 4, because each round mixes only one 32-bit round key and a lower count collapses the effective key space regardless of secret strength.

- **Tenant isolation now covers every publish surface.** An unscoped (null-tenant) connection could reach a victim tenant's `@t/` wire channel through `ctx.publishThrottled`, `ctx.publishDebounced`, `ctx.throttle`, `ctx.debounce` and the `ctx.batch` list form, which passed the handler's topic through unprefixed and unguarded. All of them now apply the same namespace rule as `ctx.publish`. This also fixes the mirror-image bug: a tenant-scoped connection's deferred publishes were not prefixed into its own namespace. Two consequences worth knowing before you upgrade. The reserved-`__` guard now covers these surfaces on **every** app, single-tenant ones included, so code that reached a framework-internal topic through `ctx.publishThrottled` or `ctx.batch` (rather than through `platform.publish`) now throws where it previously published. And a `@t/`-prefixed *logical* topic is refused on any connection without a resolved tenant - both on the deferred publish surfaces and on stream subscribe, which returns `INVALID_REQUEST` "Reserved topic prefix" - and that includes every connection on an app with no tenant resolver. This is deliberately not conditional on tenancy being configured, so that switching tenancy on later does not silently re-interpret those topics. It is **not** a blanket reservation, though: `ctx.publish` on the no-tenancy fast path and the top-level `publish()` export both still accept a `@t/`-prefixed topic, so an app determined to use that prefix can still do so through them - and those call sites would start throwing the day a tenant resolver is added. Treat `@t/` as reserved. Tenant-scoped connections are unaffected - their logical topics are wrapped into their own namespace exactly as before.

- **The 64-level envelope depth cap now honours a custom `maxEnvelopeDepth` on the upload ingress.** Upload chunk-0 arg headers were checked against the built-in default rather than the value passed to `handleRpc`, so an app that raised or lowered the bound got a different limit on uploads than on the text and binary paths.

- **DevTools redaction now covers RPC args and results and volatile sends**, not just stream-event payloads - the RPC path is the canonical credential carrier (`login({ password })`). Error results keep their `name`, `message` and `code`, which a generic key walk drops when they are non-enumerable (on a real `Error`, `message` and `name` always are; `code` is an own enumerable property on this client's `RpcError`, so it survived either way). Stack traces are now dropped explicitly at **every** depth of an error result rather than by relying on non-enumerability: a real `Error` was already safe by accident, but an error-shaped plain object - a serialized or hand-built one, which the duck-type branch also matches - carries `stack` as an own *enumerable* property, and a nested `cause.stack` or a back-reference smuggled the trace in even when the top level was clean. The drop applies only to *rejections*, so a successful call that legitimately resolves to error-shaped data (an error-log row, say) keeps its `stack` field intact. Redaction key matching is now genuinely case-insensitive: only the payload key was being lowercased, never the key set, so a documented extension like `__devtools.redactKeys.add('paymentMethod')` silently never fired. Note that redaction is key-based and therefore cannot blank a bare string, so error *messages* are captured verbatim; keep secrets out of them.

- **The Vite dev server no longer serves the generated live-registry to the client graph**, which enumerated every registered RPC, stream, cron and webhook path and disclosed the developer machine's absolute filesystem path via the `/@fs/` rewrite.

### Changed

- **BREAKING (`shortCodes`): existing codes change.** The key derivation moved to HMAC-SHA256 over your `secret`, so the same secret now maps an id to a different code. Because `decode` is total over the code space an old link does not fail cleanly - it resolves to a *different* id. Validate the decoded id against your store (already the documented contract) or mint fresh codes and retire old links.

- **BREAKING (`live.aggregate({ privacy })`): a `perturb` or `hybrid` strategy now requires `realtime({ privacySecret })`** and fails at init rather than at the first noise draw, so a misconfigured `hybrid` aggregate cannot boot cleanly and start throwing later when its cohort first reaches `k`. `suppress` (k-anonymity only) needs no secret.

### Fixed

- **Admission rules recognize every adapter pressure reason.** The public,
  frozen `PRESSURE_REASONS` tuple now drives registration validation and the
  `live.PressureReason` type for `NONE`, `SUBSCRIBERS`, `PUBLISH_RATE`, `PSI`,
  `CPU_QUOTA`, `CAPACITY`, and `MEMORY`. Class-of-service and `ctx.shed()`
  policies can therefore refuse urgent host/protection pressure instead of
  rejecting the names at boot or silently admitting matching snapshots.

- **A transferred (detached) binary id no longer terminates the process.** `_scalarId` reads a `Buffer`/`Uint8Array` id as bytes by constructing a view over its backing buffer, and that construction THROWS once the buffer has been detached - which is what happens to an id transferred to a worker. The throw was not contained to the call: the unknown-path reply reads the identity from a site OUTSIDE the dispatch try/catch, on a path that is fired without a `.catch`, so it surfaced as an unhandled promise rejection - process termination under Node's default, a crash loop rather than one failed request. It now returns `null` like every other unusable id shape, demoting that connection to a guest identity. Binary ids are additionally capped at 64 bytes: the derived key is rebuilt per message and used as a Map key and topic fragment, so an uncapped id was megabytes of string churn per frame.

- **An app-supplied session object can no longer throw into dispatch.** `ctx.user` arrives verbatim from `ws.getUserData()`, so reading it - or any of the `id`/`user_id`/`userId` aliases - can hit a throwing getter or a Proxy trap. Guarding only the binary-id constructor left that door open, and the call site outside the dispatch `try`/`catch` turns an escaping throw into an unhandled rejection, i.e. process termination. The whole probe is now guarded and returns `null`, which reads as anonymous. Because that demotion is otherwise silent - and it widens `live.rateLimit` quotas to per-socket and drops the per-user scoping on idempotency keys, so two callers sharing a client-chosen key can collide in one slot - a **one-shot dev warning** now fires when an id is PRESENT but unusable. It stays silent for the documented empty-string sentinel and for a session with no id at all, and it is compiled out of production.

- **`live.access.owner()` now says so when it denies a session the authenticated guard accepts.** `owner(field)` reads the one field you name (default `id`), while `guard({ authenticated: true })` probes `id`, `user_id` and `userId` in turn - so a `{ user_id }`-shaped session passes the guard and is denied by `owner()`, which reads as a framework bug from the app side. Widening the probe would ADMIT connections that are denied today, which is an authorization change rather than a fix, so the behaviour is unchanged and a one-shot dev warning now names the alias it found and the two ways out. Dev-only, and silent for a genuinely anonymous connection, which has no alias to suggest.

- **Batched RPCs now appear in DevTools.** The `batch()` collection path returned before the instrumentation call and stored the raw `resolve`/`reject`, so nothing sent inside `batch()` ever reached `__devtools.pending` or the history ring - a blind spot over exactly the path bulk traffic uses. (A batch of one is still sent as a bare RPC frame, so it was always visible.)

- **`locks` now declares the `true` form it has always accepted.** The runtime treats a non-array as "enabled, no allowlist", but the type declared `string[]` and the README showed only the array form, so a JS app passing `true` was silently outside the typed surface. Widened to `string[] | true` and documented; prefer the array, which is what bounds the keys clients can create.

- **A throwing property accessor in an RPC result no longer hangs the caller.** DevTools capture runs inside the settle path, *before* the RPC's own `reject`, so anything that throws there leaves the caller's promise permanently unsettled - a hang, not a lost log line. Three reads could throw. The duck-type probe evaluated `typeof result.stack` on a non-`Error`, which is exactly the cross-realm or hand-built shape the branch exists to catch and exactly where `stack` is likely to be a getter; it now tests `stack` by PRESENCE and never invokes it. The error-branch extras walk and the generic redaction walk both read every own key; both are now guarded, and an unreadable value is captured as `[unreadable]`. A real `Error` was safe only by accident - `instanceof Error` short-circuited the probe - which is why the pre-existing test for this passed while the shape it was written for still hung.

- **A detached (transferred) binary RPC payload now rejects with a code instead of a bare `TypeError`.** Building the wire view over a transferred `ArrayBuffer` throws - hash a `File` in a worker, then upload it - and the throw escaped the promise executor with no `code`, breaking the documented binary-RPC error contract. The pending entry also survived with its 30s timer still armed, so the sweeper later wrote a fabricated `TIMEOUT` record for a call that was never sent. It now rejects `INVALID_REQUEST` and settles cleanly.

- **The DevTools pending map no longer leaks an entry when a binary RPC header is oversized.** `__binaryRpc` registers the call with `_devtoolsStart`, but the `header exceeds 65535 bytes` bail-out rejected through the raw promise-executor `reject` rather than the instrumented wrapper stored on the pending entry, and the `pending.delete(id)` beside it clears the RPC map, not `__devtools.pending`. The call - with its captured args - therefore stayed in the window-reachable pending map for the life of the page. The timeout branches beside it are the same shape and stay correct the same way, by calling `_devtoolsEnd` explicitly rather than by going through the wrapper. Relatedly, both RPC paths now call `_connect()` *before* registering with DevTools: `_connect()` can throw (it is not callable under SSR), and registering first stranded a pending entry that nothing could sweep, since no timer is armed until afterwards.

- **The `__devtools` volatile-drop counter no longer under-reports until a backpressure drop.** `fireAndForget` bumps one module-level counter for every dropped send, but only the backpressure branch mirrored it onto `__devtools.volatileDropped`, and it does so by assigning the WHOLE counter rather than incrementing. Offline drops were therefore invisible in the panel until the next backpressure drop, at which point the field jumped by every offline drop accumulated since. The offline branch now mirrors too; the field counts all drop reasons, as its documentation always said.

- **The shipped `__devtools` declaration now describes the whole runtime object.** It declared only `history`, `streams` and `pending`, so the redaction extension the README documents (`__devtools.redactKeys.add('paymentMethod')`) did not typecheck for a TypeScript consumer. `volatile`, `volatileDropped`, `redactKeys`, `paused` and `smooth` are now declared, `history` entries carry their `seq`, and the `streams` entry gained the five fields it was missing (`merge`, `lastEventTime`, `lastEvent`, `error`, `recentEvents`) - the last of which the library's own devtools panel reads, so the declared type contradicted in-repo usage. Both ring arrays are typed `| null` because they are fixed-size and pre-filled: code that indexes them directly has to filter the holes, which the old type silently allowed it to skip. The doc comments now also state what redaction cannot reach (bare error strings) and that `paused` gates per-stream payload capture only.

- **The shipped `UploadContext` type no longer fails to compile against its own base.** `UploadContext extends LiveContext` while redeclaring `signal` as an `AbortSignal`, which is a different concept from `LiveContext`'s point-to-point `signal(userId, event, data)` method - so the interface did not typecheck (TS2430) and consumers who check library types saw the whole upload surface as broken. It stayed invisible because `skipLibCheck: true` is the SvelteKit/TS default. The base member is now `Omit`ted rather than redeclared, which is also the honest description: the upload runtime assigns the `AbortSignal` onto the context, so the point-to-point method was already unreachable inside a `live.upload()` handler at runtime. No rename, no runtime change, and the upload docs now say so. `npm run check` gained a rung that typechecks every shipped declaration with `strict` on and `skipLibCheck` off, so a broken `.d.ts` fails in-repo instead of only for consumers.

- **A throwing watcher no longer silently kills the whole reactive layer.** The recursion-guard depth counter was incremented and decremented without `try`/`finally`, so a throw from any watcher leaked it; after nine leaks the guard was permanently tripped and every derived stream, effect, flag cell, aggregate and webhook fan-out stopped firing for the rest of the process lifetime. Windowed aggregates additionally re-arm their boundary and slide timers in a `finally`, so a failed window publish is reported and retried on the next boundary instead of stopping the window forever.

- **`live.smooth` re-syncs no longer serve stale entity state.** The sync roster is built fresh per call; a remembered roster handed back positions the authority had already replaced, and tick deltas could not repair it because a tick only carries entities that changed that tick - so an entity that moved and then stopped was never re-sent to a reconnecting client. Flooding is bounded by a per-connection re-sync allowance instead, which also caps the reply serialization a cache could not.

- **`live.smooth` centre reports no longer force a full relevancy pass on sub-threshold jitter.** Only a subscriber may steer relevancy, and a report must move the centre beyond a fraction of the interest radius (measured from the centre the last pass ran at, so a slow drift still accumulates into one) before it owes an `O(subscribers x entities)` recompute.

- **Multiplayer sticky presence fields are bounded consistently across single-node and cluster.** Both the in-memory and Lua merge paths now measure the entry cap in BYTES; the JS side counted UTF-16 code units, so a value built from multi-byte characters let the default no-Redis path admit roughly four times what the cluster path admitted. Undeclared lock keys, oversized values and over-cap merges now emit a one-time dev warning instead of being silently dropped.

- **The generated `$types.d.ts` quotes every interpolated string literal**, so a crafted filename cannot break out of a `declare module` name and inject ambient declarations.



- **Dev server: live functions were "not registered" on the very first `npm run dev`.** On a cold start (empty `node_modules/.vite`), Vite runs its first-pass dependency optimization and rebuilds the SSR module graph while the page loads. That teardown could split `svelte-realtime/server` into two module instances: the one `svelte-adapter-uws` bound its `message` handler to, and a second one the plugin's one-shot registry load (fired on the server's `listening` event) populated. The handler then read an empty registry, so every RPC and stream failed with `RpcError: Not found` / `[svelte-realtime] RPC call to '...' - no such live function registered`, and the page sat on "Connecting...". It self-healed only after a restart with a warm cache, so a brand-new user following the getting-started counter hit it on their first run while a warm-cache test suite never did. The Vite plugin now imports the generated registry directly from your `src/hooks.ws.*` module in dev, making the registry a dependency of the exact module graph the handler is bound to - the cold and warm paths are now identical. The injection is SSR-only, root-scoped, and idempotent; production builds are unaffected (packaging already injects the registry through the SSR input).

- **Removed a false "does not export a `message` handler" warning for the scaffold's own hooks form.** The scaffold and the e2e fixture write `import { message } from 'svelte-realtime/server';` followed by a bare `export { message };` (a re-export with no `from` clause). The hooks check only recognised `export { message } from '...'` and `export const/function message`, so it warned "WebSocket RPC calls will go unhandled" on a file that was, in fact, wired correctly. The check now recognises any `export { ... message ... }` specifier list, and probes `hooks.ws.mjs` in addition to `.js` / `.ts` for parity with the adapter's handler discovery.

- **`loadMore` on a keyed stream now upserts by key instead of blindly concatenating the page, so paginating past an entry already received as a live `created` event no longer crashes the keyed render.** A paginated `merge: 'crud'` (or `presence` / `cursor`) stream applied every `loadMore` page by plain array concat: an entry that had already landed in the client array via a live event and was later re-served inside a page slice appeared under the same key twice, and a Svelte 5 keyed `{#each}` throws `each_key_duplicate` on duplicates (dev AND prod) and aborts the render before the DOM commit - the visible list silently froze at its pre-click state while the data layer (`hasMore`, cursor) kept advancing, leaving a dead Load-more button. Page rows carrying the stream's key now dedupe against its key index: a row whose key already exists replaces the existing row in place (server-confirmed page data supersedes a plain optimistic row with the same key, matching the live reconcile semantics), duplicate keys inside a single page collapse to the last row, and only genuinely new rows concat (front for `prepend: true`, back otherwise). Rows served without the key field cannot be indexed and are still appended as-is. A `loadMore` resolving while an optimistic `mutate` is in flight now also applies the page to the un-overlaid server state and recomputes the display - previously the page was concatenated into the display overlay and silently discarded by the next queue replay. An in-flight mutation keeps overlaying the page until it settles: a page row is a snapshot of the row as of the page query, not a confirmation of a mutation that is still in flight, so it never marks the pending change as server-confirmed. `merge: 'set'` / `'latest'` keep plain concat (no key index exists). Superseding a row copies the array before replacing into it, so applying a page never writes through to an array a consumer already holds (including one adopted by `hydrate()`).

## [0.6.0-next.89] - 2026-07-17

### Security

- **RPC metrics no longer let an unauthenticated caller explode Prometheus series cardinality through unknown paths.** With `live.metrics()` enabled, `_recordRpcMetrics` labelled every RPC series with the raw request `path` - and an unregistered path carried the CLIENT's arbitrary string, so N distinct unknown paths created N series (`svelte_realtime_rpc_total{path=...}`, `..._errors_total{path,code}`), inflating registry memory and scrape/query cost with no authentication required (the extensions registry cap only sheds after the first 10,000). The RPC dispatch AND the streaming-upload handler now fold an unregistered path to `__unknown__` and a malformed pre-registry request to `__invalid__` before they emit - across text, binary, and upload (chunk-0 args-header) frames - so every not-found probe collapses to a single series; and `_recordRpcMetrics` length-bounds both the path and code labels (a non-string or over-length path folds to `__unknown__` / `__toolong__`, an over-length code to `__toolong__`) as a choke-point backstop for label SIZE. The cardinality fold lives at the emit sites (where a registered path can be told from an attacker's arbitrary one), not in the length backstop. Registered paths keep their real label (bounded by the registry), the cohort label stays bounded at 16, and metrics remain opt-in and otherwise unchanged.

### Fixed

- **A room join batch whose data-stream subscribe is DENIED no longer hangs the entire batch (and no longer leaks an in-flight request that stalls graceful shutdown).** A room's data-stream subscribe opens a per-socket claim barrier at dispatch topic-resolution - the owner first-joiner delivery, and now the presence self-delivery - which the paired `:owner` / `:presence` loader in the same parallel batch awaits. If the data subscribe was then refused (a per-topic subscribe hook that authorizes viewing the sub-stream but denies the data topic, or the `MAX_SUBSCRIPTIONS_PER_CONNECTION` boundary where the parallel sub-stream subscribe wins the last slot), the early return skipped the barrier settle, so the sub-stream loader awaited a resolution that never arrived: the batch's `Promise.all` never settled, the client got NO response for the whole batch, and the hung request's in-flight count leaked - deferring `onShutdown`'s drain indefinitely. Every early exit after the barrier opens (a stream-filter or class-of-service rejection, a subscribe throw, a subscribe denial) now settles both barriers to null, so the loader reads the shared store and the batch always responds. A guarded room's guard denies by THROWING (not returning a code), which escapes to the caller's error handler with the barrier still open; that path is settled too - so a refused guarded join cannot strand the barrier, which additionally closes a latent hang where a LATER lone `:presence` / `:owner` subscribe on the same socket awaited a barrier the failed join left open (the join never subscribed, so no unsubscribe drain ever cleared it). The owner-barrier variant of these hangs has existed since the owner first-joiner delivery shipped; all are fixed together.
- **A room member now always sees ITSELF in the presence roster - on a cluster, every joiner previously saw everyone except themselves.** The client batches a room's data-stream and `:presence` subscribes into one wire frame, and the batch executes its items in parallel: the `:presence` loader's shared-roster read could beat the data-join's cluster acquire (an `owner: true` room delays the acquire further behind the owner join's redis round-trips, making the loss deterministic there), and the acquire's live `join` reached the socket before the client had registered the `:presence` store, so it was dropped. Net effect with `platform.redis` wired: the joiner's own entry was in neither the snapshot nor the live stream - each member's roster showed only the OTHER members. The single-process path was immune (the in-memory ref is written before the race window), which is why it never surfaced outside a cluster. The joiner's own roster entry is now sequenced into the `:presence` subscribe response itself via the same per-socket claim barrier the owner first-joiner delivery uses: dispatch opens it before any loader in the batch runs, the data-join resolves it the moment the presence payload exists (before the owner join), and the `:presence` loader merges it into the snapshot. A lone `:presence` viewer with no paired data-join is never injected; `live.multiplayer` inherits the fix (it reuses the room presence stream); the in-memory path is unchanged. Barrier slots are scoped to the membership: the data-stream unsubscribe drain clears the socket's claim slots (presence AND owner), so a join that never paired with a sub-stream subscribe cannot serve a stale value to a later lone `:presence` or `:owner` subscribe on the same socket - the owner variant of that staleness existed since the owner first-joiner delivery shipped and is fixed by the same clearing.
- **`live.forget` now announces the owner successions the durable store already committed even when the erasure is signalled incomplete for retry.** The cluster-wide owner eviction erases the user room by room; if one room's hand-off commits but a sibling room hits a transient error, the store rejects the whole purge (the erasure is incomplete and the app must retry) - but it carries the already-committed successions on the thrown error. Previously that rejection published nothing, and the retry finds the committed room already handed off (it reports no succession the second time), so a committed `u1 -> u2` change reached the `:owner` stream on NEITHER the failing call nor the retry - already-subscribed clients kept the erased owner label until the next owner transition. `live.forget` now publishes those committed successions from the error before surfacing `FORGET_STORE_FAILED`, so each reaches the wire exactly once; the announcement is best-effort and fully guarded, so a throwing bus can never mask the retry signal. Needs the producing half in `svelte-adapter-uws-extensions`' `createForgetStore` (>= the release that carries `ownerSuccessions` on the incomplete-erasure error); an older store that never partially fails is unaffected.
- **Dropping a stream's last subscriber now releases the server-side subscription while the socket stays open - room registry counts, presence rosters, and owner succession no longer wait for the socket to close.** The adapter client (0.6.0-next.61+) sends no wire unsubscribe frame for a server-managed topic, reasoning it never sent the subscribe frame - but the server holds real wire state for it (the stream RPC ran `platform.subscribe`), and only the client knows when the last local ref let go. So a "leave" with the tab still open told the server nothing: the adapter kept delivering publishes to the socket, the app's `unsubscribe` hook chain never fired, and every unsubscribe drain - the room enumeration registry release, the presence `leave`, the owner succession - deferred to socket close. On a lobby this is the "member count climbs while one user cycles join/leave" leak, and it matches the production `subs.total-mismatch` adapter assert. The realtime client now refcounts the managed topics it marks and, when the last local stream ref releases one on an open socket, sends the explicit unsubscribe frame itself. Duplicate-safe against a future adapter-side fix (the server handles a redundant unsubscribe as a no-op), refcounted so two stream instances sharing one wire topic never cut each other off, and a no-op on older adapters without managed-topic marking (their own topic refcount already sends the frame). The frame is handed to the adapter's own send (gated on the socket being OPEN), so it still fires on a backgrounded (`'suspended'`) tab whose socket is live - the exact "unmount live views on hide" pattern that would otherwise re-leak - and is skipped only when the client is `terminated` by an explicit `connect().close()`, where there is no subscription to release and re-reading connection status would wrongly reconnect the closed socket. Reminder that a custom `unsubscribe` hook in `hooks.ws.js` must chain the framework's - now documented in the README.

## [0.6.0-next.88] - 2026-07-16

Settled the room claim barrier after a denied data-stream subscription so paired loaders, the batch response, and graceful shutdown can finish.

## [0.6.0-next.87] - 2026-07-16

### Fixed

- **A single-process `live.flag().set()` (and any out-of-band `publish()` to a flag's default replay topic) no longer prints a spurious "install the replay extension" warning.** The previous `[Unreleased]` fix routed the top-level `publish()` - and therefore `flag.set()` - through the replay buffer. A flag enables a single-entry replay buffer implicitly by default, so in a single-process app with no `platform.replay` that routing tripped the missing-extension dev warning on every flag's first `.set()` - advice that is wrong for a flag (the correct opt-out is `replay: false`, not installing an extension) and that contradicts `live.flag`'s documented "single-process apps lose nothing". The framework now marks a flag's DEFAULT buffer as an implicit opt-in and suppresses the missing-extension warning for it, exactly as the room-owner `:owner` default-replay topic is already suppressed; the buffer still engages normally when the replay extension is present. A flag declared with an EXPLICIT `replay` option is a real opt-in, so a missing extension there still warns. Only the dev warning changed - the wire behavior (bare `platform.publish` when no replay, buffer routing when the extension is present) is unchanged.
- **The outbound-webhook dead-letter forget tombstone now uses monotonic time, so a backward wall-clock step cannot resurrect an erased user's in-flight delivery.** The tombstone match (purge time vs delivery start time) read the ~1s-cached wall clock: a backward NTP correction between a delivery's start and a `live.forget` could make `purgeTime < startedAt` and RETAIN the forgotten user's payload past a confirmed erasure, and within one cached wall tick a purge and a genuinely-later new delivery could stamp identically and over-drop the new record. Both the purge stamp (`purgeUser`) and the delivery-start stamp (`_fireWebhookOut`) now read the runtime monotonic clock (step-immune, sub-ms), and the tombstone sweep matches; the operator-facing `failedAt` / TTL stay on the wall clock. A caller that does not thread `startedAt` falls back to the current monotonic time (never the wall `failedAt`), so the two are never compared across clock domains.
- **`live.forget` now publishes owner successions the durable store resolves cluster-wide, so an erased owner no longer survives on instances the forget never touched.** The remaining half of the cross-instance owner-succession gap: forget's succession trigger is double-gated on the forgetting instance's LOCAL presence ref and LOCAL room membership, so a forget running on an instance where the erased user never connected (a load-balanced forget request, a dedicated erasure job) triggered no succession at all - and even a locally-triggered leave only runs succession when the identity's cluster-wide connection count reaches zero, so a user still connected on another instance stayed owner-of-record past a confirmed erasure. Both need cluster-wide resolution, which lives with the durable forget store (the single authoritative cross-instance forget actor). The store seam now accepts a third `purgeUser` return shape - the envelope `{ rowsAffected, ownerSuccessions }` - where `ownerSuccessions` lists the `:owner` changes the store's cluster-wide owner eviction produced (`{ topic, owner, reason }` per room). `live.forget` publishes each on the room's `:owner` topic through the replay buffer (the same path a local forget succession uses), so live subscribers on every replica see the successor and a resuming or fresh client gap-fills it instead of the erased owner; the count surfaces as `surfaces.ownerSuccessions`. Plain count returns (every existing store) are byte-identical, single-instance apps are unchanged, and the room-level `onOwnerChange` hook deliberately does not fire for fan-in successions (it is bound to local join state the forgetting instance need not hold). The producing half - the durable store's owner-hash force-evict with a user-to-owned-rooms reverse index - ships in `svelte-adapter-uws-extensions`' `createForgetStore`.
- **The idempotency store's forget tombstone now uses monotonic time with an explicit grace window, so a backward wall-clock step cannot let an erased user's in-flight request commit and cache PII for the full TTL.** Same NTP-backward-step hole the dead-letter tombstone just closed, in the store that guards `live.idempotent`: a request acquired its slot at wall `W1`, a backward NTP step, then `live.forget(user)` stamped the tombstone at wall `W2 < W1`, so the racing commit's `tomb >= acquiredAt` test was FALSE and the forgotten user's freshly-computed result cached for the full TTL (a residual-PII window a purge that scans only already-committed keys never sees). The acquire stamp and the purge stamp now read the runtime monotonic clock (step-immune, sub-ms); the cached result's `expiresAt` and the sweep throttle stay on the wall clock. Because the old drop test leaned on the coarse 1Hz wall clock to conservatively over-drop a duplicate that re-acquired within the same tick as the purge, the monotonic test keeps that grace explicitly (`tomb + 1000ms >= acquiredAt`) rather than dropping it - an in-flight request is still dropped, a duplicate within 1s of the purge is still dropped, and a genuinely new request past the window caches again. Single-process and cluster behavior are otherwise unchanged; durable idempotency stores need the same monotonic tombstone.
- **A `piiRedact` factory (dynamic-topic) stream whose topic cannot be reduced to a safe cluster pattern now dev-warns instead of silently having no cluster-transient redaction coverage.** next.86 added send-side redaction for a resolved factory topic an instance never subscribed to, keyed by the factory's derived skeleton - but a topic read from `ctx` (the idiomatic multi-tenant `(ctx, room) => ctx.user.org + ':' + room`), a variable-first topic (`(ctx, id, kind) => id + ':' + kind`), or a constant compiles to no pattern and was skipped SILENTLY. So a developer's PII could relay raw on a never-subscribed cluster instance with no signal that their `piiRedact` was cluster-incomplete. Declaring such a stream now emits a one-shot dev warning naming the derived skeleton and the required shape (a leading literal namespace plus single-segment args, e.g. `chat:` + roomId). The README `piiRedact` section documents the cluster behavior and the narrow composite-id residual (a single arg that itself contains a `/` or `:`). Production stays silent; single-instance deployments and any topic a local subscriber has resolved are unaffected.
- **`live.forget` owner succession now advances the `:owner` replay buffer on any instance that runs the purge, not only one that locally subscribed `:owner`.** next.86 published the succession live and wrote the buffer, but only when the purge instance had locally registered the `:owner` topic as replay-eligible (a local claim or a local `:owner` subscribe). A forget that runs succession on an instance which never held a local `:owner` subscriber - a load-balanced forget request, or a dedicated erasure job - advanced no buffer, so a resuming or fresh client gap-filled the erased owner from the stale buffer instead of the successor (a privacy leak that survived the next.86 fix in the cross-instance case). The `:owner` sub-stream is replay-backed by construction, so the purge now registers it as replay-eligible whenever the replay extension is present (idempotent, mirroring the claim-time registration), while `_maybeReplayPublish` still owns the `WRAPPED_FOR_REPLAY` defer and the sync-throw fallback. Single-process apps (no `platform.replay`) are unchanged. Note: a forget that runs on an instance where the erased user has no local presence ref at all still resolves succession only from local membership - fanning forget across the cluster is a separate, broader concern.
- **`live.smooth` `hitTest.onHit` now fires - the server codegen registers the `__smooth/shoot` RPC.** The client always sends a shot to `<module>/<name>/__smooth/shoot` (the generated `view.shoot()` seam) and the server defines the `__smoothShoot` handler, but the Vite server-registry codegen registered only `command`, `sync`, and `center` - never `shoot` - so every shot hit an unregistered path and was silently dropped: `onHit` never ran, hits resolved to zero, even on a single instance. (Unit tests hand-registered the shoot handler, so they stayed green while the real wire path was dead.) The registry codegen now emits the `__smooth/shoot` registration alongside the others - one line that repairs the production build, dev startup, and hot reload, which all load the generated registry - and the direct-load fallback path (used only when the generated registry fails to load) is brought to parity, since it was additionally missing `center` as well as `shoot`.
- **The top-level `publish()` export (and `live.flag().set()`, which uses it) now applies a topic's `transform` before the replay buffer, matching `ctx.publish`.** next.86 routed `publish()` through the replay buffer and applied `piiRedact`, but it skipped the per-event `transform` step. So an out-of-band publish to a `{ replay, transform }` topic wrote the RAW value to the buffer while a live subscriber (served by `ctx.publish`) saw the projected shape - a resuming subscriber then gap-filled a frame inconsistent with the live stream, and any un-projected field the transform was meant to drop (e.g. an internal `secret`) rested in the replay store. `publish()` now applies the subscribe-registered `_topicTransform` for the topic before redaction and before the buffer write, in the same order `ctx.publish` uses (transform, then redact, then replay); a throwing transform routes to the stream's `onError` and drops the publish, or propagates when no observer is set. Only the subscribe-time transform registry carries transforms (there is no declaration-time transform map), so a topic with no active subscriber on the publishing instance is unchanged, as is any topic without a transform.

## [0.6.0-next.86] - 2026-07-13

### Fixed

- **`live.forget` now notifies subscribers when erasing a user who owned a room, so the successor is delivered instead of the erased owner lingering.** Purging a user runs owner succession (a new owner is chosen), but on the forget path the `:owner` change was published through a no-op, so connected `room.owner` stores kept showing the erased user indefinitely and a resuming client gap-filled the stale owner from the replay buffer (which was never written) - a stale-owner correctness bug and a privacy leak, and unlike a presence leave it does not self-heal on the forgotten user's later disconnect (its presence ref is already gone). The succession is now published through the platform, so live subscribers always see the successor; it also writes the `:owner` replay buffer when that topic's buffer is active on the instance running the purge (the normal case, once any client has subscribed to `:owner`), so a resuming client reads the successor too. Single-process apps and the normal (non-forget) succession paths are unchanged.
- **`live.forget` no longer leaves an erased user's data in the outbound-webhook dead-letter queue when a delivery was in flight during the purge.** `live.forget` purges the DLQ once, at purge time. But an outbound webhook delivery is fire-and-forget and long-lived (retries with backoff), and the record is written only when delivery finally fails - so a delivery that began before `forget(user)` and exhausted after it re-inserted that user's payload into the DLQ after `forget` had already returned success, where a later replay could re-fire the erased user's event. The dead-letter store now carries a forget tombstone (mirroring the idempotency store's racing-commit defense): `purgeUser` records the purge time, `_fireWebhookOut` threads the delivery start time into the store, and a capture whose delivery started at or before a purge is dropped instead of retained. A genuinely new delivery started after the purge, and other users' deliveries, are unaffected. A single delivery whose total duration exceeds the tombstone window (10 minutes, far above a default retry budget) is a narrow documented residual, and records captured without a `forgetUserId` extractor remain unattributable (the documented pre-existing limitation). Durable (cluster) dead-letter stores need the same tombstone in their `add`/`purgeUser`.
- **A cluster `live.alarm` armed on a non-leader instance now fires on time instead of up to `pollMs` late (or being silently dropped).** With a durable store and a leader configured, the precise in-memory timer was gated on leadership, so an alarm armed on a non-leader (the majority, since clients are load-balanced) never fired from its own timer - it fell to the leader's periodic recovery sweep (default 15s cadence), and any `misfireMs` smaller than that sweep interval dropped it entirely, in a perfectly healthy cluster. The store's atomic `delete`-claim already guarantees single-fire across every instance, so the leader gate on the precise path was redundant; it now applies only when there is no store to arbitrate. With a store, the arming instance fires precisely and the claim still prevents any double-fire with the leader's recovery sweep. The discouraged leader-without-store config is unchanged (leader-only firing), as is single-instance.
- **The top-level `publish()` export (and `live.flag().set()`, which uses it) now routes replay-eligible topics through the shared replay buffer.** Every other publish seam - `ctx.publish`, cron auto-publish - routes replay, but the out-of-band `publish()` applied redaction and then called the adapter's bare `publish`, so a publish to a `replay: true` topic broadcast live but never wrote the buffer and carried no authoritative seq. The sharpest case was `live.flag`: a flag defaults to a single-entry replay buffer, and `.set()` goes through this export - so a replica that booted after a `.set()`, or a subscriber offline during it, served the stale init value indefinitely, defeating the buffer's whole purpose. `publish()` now routes through the same replay path as `ctx.publish` (a jittered control event keeps the direct path; a topic with no replay registration is unchanged), so an out-of-band publish and a `flag.set()` land in the buffer with a seq and reach a late replica or a resuming subscriber. Single-process apps (no `platform.replay`) are unchanged.

- **`piiRedact` now covers a dynamic (factory) topic published from an instance that never subscribed to it.** Redaction runs on the publishing instance before the wire, so it needs that topic's redactor in hand. A static topic registers its redactor at declaration; a resolved dynamic topic registered one only when a local subscriber resolved it. In a cluster an instance can publish to a resolved dynamic topic it never subscribed to (a peer holds the subscriber) - it then had no redactor and relayed a RAW frame to the peer, which delivered it un-redacted, since the receiving side never re-redacts. A factory topic's redactor is now also registered at declaration time keyed by its derived pattern (`chat/{arg0}`), so a publish to any resolved instance of that topic redacts send-side, before the buffer and the cluster relay - closing the transient dynamic-topic gap without a cross-instance relay protocol. Only a topic with a leading literal prefix registers (`room:{id}`; a variable-first pattern like `{id}:{kind}` is skipped since it would match nearly every topic), and each variable matches one `/`- or `:`-delimited segment. A pattern match is a heuristic guess that a resolved topic belongs to the factory, so two guards keep it off co-located streams: a topic another stream or channel declared explicitly (a static `chat/typing` beside a `chat/{room}` factory) is never pattern-matched, and the match is fail-open - if the redactor throws on a matched topic, the publish passes through raw instead of being dropped (raw is exactly the pre-fix cluster-transient behavior, never worse). The narrow residuals: an undeclared ad-hoc publish to a topic inside the pattern's namespace under a fields redactor (that field is omitted - the message is still delivered); a co-located sibling written as a rare constant-returning factory rather than a static string (a topic factory is never invoked at declaration, so declare co-located topics as strings for ownership protection); and two distinct factory streams that derive the same skeleton (give them distinct topic shapes; dev-warned). Topics outside a registered pattern are untouched; static, tenant-static, and single-instance deployments are byte-identical.
- **`live.idempotent` no longer double-applies an effect when the commit fails after the handler ran.** The handler and the idempotency-record commit shared one `catch` that called `slot.abort()` on any throw. So a durable store that applied its record and then lost the acknowledgement (or rejected after a partial write) had that committed record DELETED, and a retry with the same key re-ran the handler and applied the effect twice. The handler and the commit now have separate error scopes: a pre-commit handler failure aborts the slot (a legitimate retry re-runs), while a commit failure leaves the slot intact and surfaces a typed `LiveError('IDEMPOTENCY_COMMIT_UNKNOWN')` so the caller reconciles rather than blindly retrying. The in-memory store's commit does not throw, so single-process apps are unchanged.

## [0.6.0-next.85] - 2026-07-12

### Fixed

- **The room `owner: true` first-joiner claim barrier now actually engages.** next.84 added the barrier that sequences the claimed owner into the `:owner` subscribe response, but it never opened: dispatch resolves a room subscribe to the DATA-stream handler and opens the barrier only when it reads `__hasOwner` off THAT handler, while the flag was set on the public room export object - a different object. So `_ownerClaimBegin` never fired, the `:owner` loader found no barrier and read the pre-claim `null`, and the first-and-only joiner never saw itself as owner. The flag is now also set on the data-stream handler dispatch reads. The regression test was rewritten to drive the real batched (data + `:owner`) subscribe frame through `handleRpc` and assert the value the client receives in the `:owner` response - the previous test hand-opened the barrier and so could not catch a barrier that never opens.

## [0.6.0-next.84] - 2026-07-11

### Fixed

- **A room `owner: true` now delivers ownership to the first-and-only joiner - sequenced, not timed.** The two prior attempts (next.82's replay-buffer seed, next.83's deferred targeted unicast) both raced and lost: the claim runs on the room's DATA-stream subscribe, while the client's owner value comes from the paired `:owner` sub-stream subscribe RESPONSE - two subscribes in one wire batch on one socket, settled by two independent async chains. Any value pushed off the data-join (a live `set`, or a `setTimer(0)` unicast) can reach the socket BEFORE the client has registered the `:owner` topic store from that response - which itself lags behind the owner subscribe's own replay round-trips by a variable amount - and is then dropped, leaving the pre-claim `null` snapshot as the surviving value. No fixed delay can order after a variable-latency response. The claimed owner is now SEQUENCED into the `:owner` subscribe response itself: a per-(socket, wire-topic) barrier is opened synchronously when the data-stream subscribe resolves its topic (before any loader in the batch runs), the data-join resolves it with the claimed owner, and the `:owner` loader awaits it and returns that value as its snapshot. The client registers its store from a response that already carries the owner - there is no racing second frame. A non-first subscriber (no in-flight claim) reads the shared store as before, and the loader never waits on a claim that will not come (a reconnect or early return settles the barrier to `null`).

## [0.6.0-next.83] - 2026-07-11

### Added

- **`alarm` on `live.room` and `live.multiplayer`.** A room now accepts an `{ alarm: { onAlarm } }` config - the surface the README, the `setAlarm` type doc, and the `ctx.setAlarm` error string already promised, but room construction silently dropped it, so `ctx.setAlarm` inside a room threw the very error that named rooms as supported. A room's data-stream loader, its `onJoin`, and any room action can now call `ctx.setAlarm` / `ctx.getAlarm` / `ctx.deleteAlarm`; the alarm is keyed by the room's wire topic (one pending alarm per room, exactly as on a stream) and a restart-recovered fire re-resolves `onAlarm` through the room's data-stream registry entry, so an alarm armed inside an action survives a restart. Declaring it validates the shape with a room-flavored error; a room without `alarm` is byte-identical.

### Fixed

- **A room `owner: true` now delivers ownership to the first-and-only joiner.** next.82 made the `:owner` sub-stream flag-shaped so a fresh subscriber is seeded the cluster-latest owner from the replay buffer, but that seeds only a subscribe that lands AFTER the buffer is written - and the first joiner's own owner-stream subscribe reads its snapshot (`null`) before its own join claims ownership and writes the buffer. The claim's live `set` emit then races that subscribe's response: the response (which is when the client attaches its `on(:owner)` listener) can be delayed behind the owner subscribe's replay round-trips, so the emit reaches the socket before the topic listener exists and is dropped, leaving the `null` snapshot as the surviving value. The data-stream join now also delivers the claimed owner as a deferred, targeted unicast to the joining socket, ordered after the subscribe batch's response (so the client has attached its listener) - the claiming first joiner now observes itself as owner. Targeted, so it does not depend on topic fan-out timing, and it runs single-instance as well as under a cluster.
- **`.shared.js` helper modules under `src/live` are no longer treated as live modules.** The `<name>.shared.js` convention (pure helpers - `apply`, geometry, validators - imported by both the client and the server) is the framework's own documented layout, but discovery collected these files like any live module, so prewarm, the registry, and type generation each warned that a shared export `is not wrapped in live()` (and that the file `has no live() exports`). They are now excluded from discovery. Separately, the documented `import { apply } from '$live/board.shared.js'` could not resolve - the resolver appended `.js` again (`board.shared.js.js`) and hard-errored, and the extensionless form served a generated stub that dropped the non-live exports - so `$live/<name>.shared(.js)` now resolves straight to the real file on disk, serving its plain exports untouched.

### Documentation

- **The multiplayer roster example reads `person.data.name`.** The entry shape is `{ key, data, color }` (the server builds `{ key, data }`; the client `others` adds `color` and never flattens `data`), so the example now renders `person.data.name` rather than the non-existent `person.name`.
- **The instance-level cursor example calls `room.move({ x, y })`.** A room instance from `board.room(boardId)` pre-binds the board id into its sends, so the previous `room.move(boardId, { x, y })` sent the id twice; the export-level `board.move(boardId, payload)` form is unchanged.
- **The smooth `initial` examples clarify client-vs-server shape.** A client `.smooth()` factory's `initial` must be a plain state value (its pre-sync placeholder and replay base); the `(key) => state` form is a server-side convenience. The two client snippets that reused the server's function-form `initial` now pass a value.
- **The Rooms section distinguishes a plain room from `live.multiplayer`.** A plain room exposes `presence` as the raw stream you iterate yourself; the aggregated roster (`me` / `others` with the current user excluded, plus `identify(key)`) is what `live.multiplayer` adds on top.

## [0.6.0-next.82] - 2026-07-11

### Fixed

- **A server-driven `live.smooth({ onTick })` topic now starts ticking when a client subscribes, not only when one sends input.** The smooth tick is demand-armed - a client command or a `reportCenter` armed it - but the subscribe/sync handlers only ensured the joining client's own entity and never armed the tick. A topic whose entities exist purely because `onTick` runs (moving NPCs, targets, projectiles) therefore stayed frozen for a client that subscribed and only watched: `onTick` never ran, so those server-driven entities never came into existence for it. Both sync paths (single-instance and the cluster owned path) now arm the tick when the subscribed topic has an `onTick` world, so a watching-but-idle subscriber sees server motion from the first tick. Gated on the presence of an `onTick` world, so a client-authority topic (no `onTick`) is byte-identical and still waits for the first command. Arming is idempotent and the existing idle-stop still applies, so a hook with nothing to do lets the tick rest.
- **A room `owner: true` now delivers ownership to the first joiner.** The owner value reached a subscriber over two uncoordinated channels - the `:owner` sub-stream's init snapshot (a point-in-time read) and the live emit published when the claim lands. For the first joiner the claim is caused by that same join, so under a cluster (`platform.redis`) the snapshot could read the pre-claim `null` while the claim's emit missed the just-subscribing socket, leaving the client's `owner` store `null` forever (a later subscriber read the claimed owner fine). The `:owner` sub-stream is now flag-shaped: a single-entry replay buffer seeds any fresh or racing subscriber the cluster-latest owner through the same path `live.flag` uses, and the data-stream join registers the `:owner` topic for replay before it emits so the claim reliably reaches the buffer. The buffer engages only when the replay extension is wired; a single-process app needs neither (its snapshot-plus-emit path already delivers) and does not register the topic, so it emits no "replay extension missing" warning.

## [0.6.0-next.81] - 2026-07-11

### Added

- **`protocol.schema.json` - the composable extension-frame schema.** This package extends the core wire protocol with its own control frames (today: the connect-time `{ type: 'proto', v }` revision advertisement), riding the core protocol's frame-level forward-compatibility rule. The published schema lets a consumer validating mixed ecosystem traffic accept a frame when it matches either the core schema (`svelte-adapter-uws/protocol.schema.json`, whose description now points here) or this one.

### Fixed

- **Graceful shutdown no longer waits the full drain budget after uploads.** The upload handler counted itself as in-flight work for the shutdown drain but never gave the count back - the paired decrement the code's own comment promised was missing on every exit path (success, handler throw, cancel, disconnect, early validation failure). One completed upload therefore inflated the in-flight count forever, so every later shutdown burned its whole drain budget (default 5 s) instead of resolving when idle, and `inFlightCount()` reported phantom work. The decrement now runs in the handler's `finally`, restoring the baseline on every path.
- **The SSR multiplayer `room()` stub now carries `bindDoc`.** The client `MultiplayerRoom.bindDoc(doc)` (binding a `live.doc` so CRDT-anchored selections resolve against the shared document) returns the room view for chaining, but the server-side stub's room view lacked the method entirely - a page calling `board.room(id).bindDoc(doc)` at component top level crashed server rendering with "bindDoc is not a function". The stub view now exposes `bindDoc` returning the same view, mirroring the client contract.
- **`live.flag` exports now get an SSR readable stub.** The SSR codegen collected every stream-shaped export except flags, so a flag fell through to the raw server-module re-export - a flag handle with no `.subscribe` - and any page reading `$flag` crashed server rendering with `store_invalid_shape`. Flags now take the same static-readable stub streams get (`readable(undefined)` + `.hydrate()` + `.load()` over the flag's registered direct-call path), matching the client stub's always-static shape, so `$flag` renders during SSR and `+page.server.js` hydration via `.load(platform)` works.

### Documentation

- **The `live.idempotent` distributed-store example now imports a real subpath.** The shipped typings (and an old changelog entry) said to import `createIdempotencyStore` from `svelte-adapter-uws-extensions/idempotency`, a subpath that package has never exported - copying the example produced `ERR_PACKAGE_PATH_NOT_EXPORTED`. The example now uses `svelte-adapter-uws-extensions/redis/idempotency` and mentions the Postgres twin.

## [0.6.0-next.80] - 2026-07-10

### Added

- **`ctx.alarm` - fire-time visibility inside `onAlarm`.** A durable alarm can fire late - a restart-recovered one arbitrarily so - but the handler could not tell: the pending entry is consumed before `onAlarm` runs, so `ctx.getAlarm()` is already `null` and the scheduled deadline existed nowhere the handler could reach. `ctx.alarm` now carries `{ at, firedAt, lateMs, recovered }` - the scheduled deadline, when the handler actually ran, the difference, and whether the cross-restart recovery poll (rather than the precise in-memory timer) fired it - so a time-sensitive handler can decide what a late fire means.
- **`alarm.misfireMs` - declarative misfire policy.** For handlers where a late fire would be *wrong* rather than merely delayed (an auction close, a game round end), `alarm: { onAlarm, misfireMs }` skips any fire that lands more than `misfireMs` past its deadline - on both the timer path and the recovery poll, with the durable row still consumed (a stale alarm is spent, never retried forever). A re-armed alarm inherits the policy. The default (unset) keeps fire-when-late, which is right for TTL cleanup and reminders. Validated at declaration time.

### Fixed

- **Stream `filter`/`access` typings now match the runtime.** The dispatch layer has always called subscribe-time predicates with the stream's call arguments after `ctx` (`filter(ctx, docId)` for a stream subscribed as `doc(docId)`), and the args-aware `live.access` helpers rely on it - but the declared types were ctx-only, so a TypeScript (or checkJS) user writing a per-argument predicate got a spurious type error steering them toward re-parsing the topic string. The declarations now carry `...args: any[]`, matching `live.gate`, `live.access.any/all`, and `live.scoped`.
- **The client's replay resume cursor is now monotonic.** A multi-node cluster can deliver two concurrently-published events with inverted seqs (seq is minted atomically, fan-out order is publish arrival). The events themselves apply fine in arrival order - the merge is key-based - but the retained gap-fill cursor took every event's seq verbatim, so an inverted pair could regress it and the next reconnect would re-deliver the whole gap. The cursor now only advances; a full rehydrate still reassigns it authoritatively.

## [0.6.0-next.79] - 2026-07-10

### Added

- **`ctx.batch(fn)` - atomic publish collector.** Pass a function instead of a list and `ctx.batch` becomes all-or-nothing: every `ctx.publish` the function makes - including after `await`s - is buffered, published together when it returns (or its promise resolves), and dropped ENTIRELY when it throws (or rejects). A rejected handler never leaves a partial publish trail - the contrast with bare `ctx.publish`, which flushes at each microtask boundary so a pre-await publish is already sent when a later throw happens. Buffered messages flush through the real publish path (tenant scoping, redaction, replay routing, and the wire auto-batch all still apply), nesting composes, and only `ctx.publish` is collected (`publishThrottled`/`publishDebounced`, `signal`, and `ctx.tenant(id).publish` pass through). The list form is unchanged; both forms are now typed on `LiveContext` and `createTestContext().batch` mirrors the production semantics instead of being a no-op.
- **Durable offline queue: mutations survive a reload.** `configure({ offline: { persist: true } })` persists queued mutations to IndexedDB (an injectable store contract with an in-memory fallback under SSR/node), restoring them on the next load and replaying on reconnect. Every persisted mutation is guaranteed an idempotency key (synthesized when the call supplied none), so a replay after reload always dedups server-side - a mutation that reached the server before the crash answers with its original result instead of applying twice. `persistKey` scopes the stored queue (pass your user id so one profile never replays user A's mutations as user B), a per-queue upload checkpoint (`offlineCheckpoint()`: `lastUploadedSeq` + `gapDetected` when a later mutation succeeded after an earlier one failed) persists alongside, and two new consumer stores ship: `pendingMutations` (the "N pending edits" count) and `uploading` (true while a reconnect drain is replaying - the UI backpressure signal). Persistence failures degrade to in-memory with one dev warning.
- **Offline conflict stance: `conflictResolution: 'server-win' | 'lww' | 'custom'`.** A REPLAYED mutation the server rejects with `LiveError('CONFLICT')` now resolves per policy: `'server-win'` (default) drops it (the server state stands; `onConflict` notified), `'lww'` re-issues it once (the local write wins by being applied last), `'custom'` asks `onConflict(call, error)` - return an args array to re-issue once with merged args, anything else to drop. One retry ever. CRDT documents never enter this path - merging is their own semantics.
- **Per-subscription attach lifecycle: `store.phase` + `attach()`/`detach()`.** Every stream store now exposes the attach state machine (`initialized -> attaching -> attached -> detached | failed`) as a read-only `phase` store, distinct from `status` (a health projection). `attach()` explicitly attaches - holding an internal retain so the stream stays attached with no UI subscriber, auto-reattaching across outages - and resolves once the server confirmed the subscription: the "don't publish until fully attached" pattern is `await store.attach()` before the RPC that publishes, turning best-effort send-on-subscribe into guaranteed delivery (events landing between the server-side subscribe and the confirmation were already buffered and drained). `detach()` releases the retain and, when no other subscriber remains, tears down immediately (no resume-grace retention - detach means done, not "maybe coming back"). No wire change: the loader response is the attach confirmation.
- **`createReactiveStream` - the first-class Svelte 5 fine-grained-reactivity primitive.** Wraps any store-shaped source (or bare subscribe function) into the `{ readonly current }` handle backed by Svelte's `createSubscriber` protocol: only the `$derived`/template expressions that actually read `.current` re-evaluate on updates, and the upstream subscription starts on first read and stops with the last reader. `.rune()` on every stream store now delegates to it. Svelte-5-guarded with a clear error; the `{ subscribe }` store contract remains the `^4 || ^5` baseline.
- **Performance discipline pack.** (1) `live.metrics(registry, { cohort })` stratifies the RPC series by client cohort (device class, network class, region - classified once per connection from its user data, bounded at 16 distinct labels) - never trust the aggregate: a healthy-looking p99 can hide a cohort that is entirely broken. (2) `live.perfBudget(subsystem, budgetMs)` declares per-subsystem performance budgets with drift tracking (`perf_budget_seconds` gauge, `perf_actual_seconds` histogram via `track(ms)`/`measure(fn)`, `perf_budget_exceeded_total` counter). (3) `live.metrics(registry, { lifeline: true })` pre-serializes the registry on a background interval and the admin route gains `GET <adminPath>/metrics` serving that snapshot - a scrape costs O(1) at request time (age on the `x-snapshot-age-ms` header), so metrics keep answering while the process is melting instead of adding serialization work to the overloaded loop. (4) `live.poll(fn, intervalMs)` works but nudges once (dev) toward the push primitives - polling burns work on unchanged data; prefer `invalidateOn`, `live.derived`, or `live.alarm`. (5) `svelte-realtime/testing` gains recorded-response fixtures: `recordResponse(ref, response)` / `replayResponse(ref)` (a fresh deep copy per call; unknown refs fail loudly) / `clearRecordedResponses()`.
- **`live.forget` erasure surface completed.** The purge cascade now also covers: the smooth/game state a user leaves behind (subscriber registry entry + its RTT tracker, cross-instance surrogates, interest state - a reported center is a literal user location - LOD memory, send cadence, and the lag-comp movement ring when the entity key is the identity); EVERY push session the user holds across sockets (not just the routing socket's); the webhook dead-letter queue (records are stamped with an authoring userId at capture via the new `createDeadLetterStore({ forgetUserId })` extractor - the same contract as the durable stores; unstamped records are not user-attributable, a documented limitation, and stores without `purgeUser` report 0 rather than lying); and the k-anonymity cohorts of every live aggregate (the user is withdrawn from the contributor sets, so the k-gate re-evaluates without them - reducer state is untouched: folds are non-invertible and the cohort governs publication). `cascade` gains an object form: `live.forget(userId, { cascade: { crdt: ['doc-topic'] } })` drops the named CRDT documents' loaded server replicas whole (edits are merged with no per-user attribution, so the whole-document drop is the only true erasure; needs `svelte-adapter-uws >= 0.6.0-next.71`; deleting the persisted copies is the app's `persist`-store half). The forget completeness guard is now reflective: a source scan fails the suite when a new identity-keyed collection appears in `src/server` without a purge descriptor or an exempt classification.

### Removed

- **The `mode: 'delete' | 'anonymize'` option was removed from the `live.forget` typing.** It was typed but never implemented, and it will not be: for durable JSONB rows the row DELETE is the only clean erasure (anonymize-in-place would leave the store schema-specific and unverifiable), and for transient in-memory maps anonymization is meaningless. Apps that want statistical retention use `live.aggregate({ privacy })` - aggregates already retain k-gated statistics without per-user rows.

## [0.6.0-next.78] - 2026-07-09

### Changed

- **The smoothed-entity owner tick sheds its two dead per-tick allocations on the interest path.** Every moving tick with interest culling on materialized a Map over the FULL post-drain catalog - O(entities) allocations and inserts, independent of how much actually moved - purely so the delivery walk could look up the current state of an entity a subscriber just moved into range of (the first-sight catch-up, typically a handful of keys per tick). The walk now reads the authority's own entity map through a lookup at exactly the keys it needs: the authority hands back the same state object the catalog carried, nothing mutates entries between the post-drain snapshot and delivery in the same tick, and the non-owner cull path already worked this way against its shadow - so owner and non-owner delivery are now symmetrical and the per-tick materialization is gone (measured 8.0us -> 1.0us per moving tick at 500 entities and 211us -> 1.4us at 8000 on the delivery-prep seam, `bench/smooth-deliver-lookup.mjs`; the cost used to scale with the lobby, the lookup scales with the actual catch-up traffic). The broadcast update collector rode along: it was allocated every tick but never written on the interest and cells paths (their delivery runs elsewhere), so it now allocates only when the broadcast path actually collects. Delivery bytes, ordering, echo suppression, and the interest-off path are byte-identical.

## [0.6.0-next.77] - 2026-07-09

### Changed

- **Smoothed-entity updates leave in one frame per tick when the platform offers the batched wire fan-out.** The tick's broadcast loop now collects its update frames and hands them to the adapter's `publishWireBatch` in one call - each entry still carrying its own author exclusion (a commanded update suppresses its author's socket, onMissing motion reaches its owner) - and the interest-culled walk hands each subscriber's whole visible set to `sendWireBatch` as one frame instead of one send per entity. On the wire that cuts the per-entity frame overhead (opcode, stamp, WebSocket framing, and the send syscall) to once per connection per tick, and it composes with `broadcastHz` (fewer, fuller flushes) and the adapter's repeat-set field delta (steady motion stops re-listing its field names). Fully feature-detected: an older installed adapter without the batch surface, a single-update tick, and a codec-less record keep the per-entity path byte-identical to before, acks/events/removes keep their own frames, cells mode is untouched (its cell-topic fan-out is already encode-once), and the cluster relay stays per-entity (each instance batches at its own egress). Batching engages with `svelte-adapter-uws` >= 0.6.0-next.68 installed; the declared peer range is unchanged.

## [0.6.0-next.76] - 2026-07-09

*Not published to npm; superseded before release.*

### Added

- **A resource-leak churn harness over the realtime layer's structural registries (`test/sim-leak.test.js`).** The registries that grow and shrink with connection life - the per-topic subscriber index, the refcounted transform/redact/volatile/coalesce registrations, the presence reference map with its leave grace timer, the smoothed-entity record map with its per-subscriber bookkeeping - now have a churn regression gate: clients join and leave across cycles under fresh identities and fresh topics every cycle (so a retained entry can never be masked by key reuse), the harness samples every registry's size at each cycle's end, and a monotonic growth trend fails the test. The trend verdict comes from the adapter's published leak kernel (`createResourceTracker` / `structuralResourceProbes` / `assertNoResourceGrowth` on `svelte-adapter-uws/sim`, dev-time only - the shipped package is unchanged), so both repos share one definition of what a leak looks like in a series. The harness proves its own teeth with a planted per-connection retention (detected) against the identical churn with a correct release path (clean), and the smoothed-entity leg churns players through a record held live by an anchor subscriber with interest culling on, so a per-subscriber entry that failed to shed would accumulate visibly instead of vanishing with a reclaimed record. Behavior is untouched: this is test surface only, plus the repo's installed adapter refreshed to `0.6.0-next.67`, which also means the smooth-runtime integration tests now exercise the adapter's current temporal-codec wire paths instead of the pre-codec plugin.

## [0.6.0-next.75] - 2026-07-09

### Added

- **The deterministic sims gain a committed golden-set regression gate (`buildSimGoldens` / `checkSimGoldens` on `svelte-realtime/sim`).** The seed swarms prove each seed reproduces itself, but a code change that deterministically alters sim behavior still reproduces the new behavior, so the swarms pass it unnoticed. The gate pins the per-seed structural fingerprints to a committed baseline: `buildSimGoldens` projects a swarm result - the live-dispatch swarm (`runLiveSimSwarm`) or the smooth lag-compensation swarm (`runSmoothSimSwarm`), one function serves both - into a corpus (`{ seed, weight, fingerprint, digest }` plus the swarm config the fingerprints are only comparable under), and `checkSimGoldens` re-runs those seeds and fails when the weighted sum of drifted fingerprints exceeds a budget (default `0` - any drift on a weighted seed fails; a `weight: 0` seed is a watch-list entry that reports but never gates, and a config mismatch fails loudly rather than comparing incomparable fingerprints). A `npm run sim:golden` runner verifies the committed corpora and `--update` re-blesses them all-or-nothing (refusing to write anything off a broken or nondeterministic tree - every seed is re-checked through the replay self-gate before it may enter a corpus). Two corpora are committed under `test/dst-goldens/` - the live RPC/stream dispatch under a seeded chaos drop, and the smooth shot-resolution path with faulted lag and teleports - and `test/sim-golden.test.js` runs both against HEAD as part of the ordinary suite, so the gate needs no separate CI wiring. An intentional behavior change is blessed by re-running `--update` and committing the corpus diff, which is the reviewable record of exactly what moved. Mirrors the adapter's golden gate contract (same corpus schema, same report shape), self-contained for the same publish-order-decoupling reason the swarm is.

## [0.6.0-next.74] - 2026-07-09

### Added

- **`interest.budget` is now live: a per-subscriber delivery ceiling on the area-of-interest cull, driven by each connection's real outbound backpressure.** The option existed as an accepted-but-inert reserved knob; it now does what it says. With `budget` set (an integer, the maximum entities delivered to one subscriber per tick), an over-budget tick trims the due set farthest-first - by level-of-detail band, then distance, then key, fully deterministically - so the fringe fades before the action around the player. A trimmed entity's delivery record is reverted, not advanced: it stays owed and delivers the moment the budget frees, so motion under pressure is throttled, never lost, and a trimmed-but-previously-delivered entity remains in the shooter's lag-compensation candidate set (it is still on screen) while a never-delivered one never enters it. The ceiling scales itself per subscriber from the connection's live outbound queue (`getBufferedAmount`, the same accessor the adapter's pressure sampler walks): full budget below a 64 KB queue, floored to one entity at the transport's 1 MB shedding limit, linear in between - so a congested client sheds its fringe smoothly instead of having the transport drop arbitrary frames at the cliff, and because the send-cadence estimator only counts real deliveries, a budget-throttled shooter's rewind reach widens automatically to match what it actually renders. Always-visible entities (a null `position`) and whole-board (uncentered) subscribers bypass the ceiling - the first is an explicit app statement, the second is the over-deliver safety polarity. The relevancy pass itself stays pure (the budget reader is injected, so the deterministic simulator and any clock-free harness are unaffected), platforms whose sockets do not expose a queue read as unbuffered, and a malformed `budget` (or combining it with `cells` mode, which fans out per cell and has no per-subscriber walk to bound) now throws at declaration instead of being silently ignored. Without `budget` the cull is byte-identical to before.

## [0.6.0-next.73] - 2026-07-09

### Added

- **`live.smooth({ broadcastHz })`: the wire broadcast cadence can now drop below the simulation tick rate.** A smoothed topic broadcasts every changed entity to every viewer each tick, and at scale that fan-out is bandwidth-bound long before it is CPU-bound - a 60Hz tick times a full room saturates the NIC while the cores idle. With `broadcastHz` set, the simulation keeps ticking at `tickMs` (commands drain, acknowledgements return, discrete events fire, the lag-compensation ring records - all per-tick, so the owner's reconciliation and one-shot actions never lag), but continuous entity updates go on the wire only every Nth tick. The authoritative drain reports per-tick deltas, so skipped ticks are not simply dropped: their movers accumulate, and the send tick re-reads each mover's CURRENT authoritative state - motion across skipped ticks is coalesced into one frame, never lost, and an entity that stops moving always gets its final rest state flushed immediately (the demand-armed tick may stop; viewers must not be left a frame behind). The owner-echo exclusion follows the LAST motion in the window: a trailing commanded change was acknowledged with the final state (excludable), a trailing `onMissing`/injected change was not (the owner receives the broadcast). The shipped client interpolation covers the widened gap out of the box (`interpolationMs: 'auto'` tracks the measured arrival interval), and the lag-compensation reach estimator seeds from the wire interval rather than the tick interval, so a gated topic's rewind window stays honest. Works unchanged across interest culling, cell-topic mode, and the cluster relay (the gate runs on the ticking owner; every instance re-emits what it receives). A 60Hz simulation broadcasting at 20Hz cuts steady-state fan-out bandwidth to a third, multiplying with the adapter's smooth-wire field delta (svelte-adapter-uws 0.6.0-next.66). Off by default: without the option every tick broadcasts, byte-identical to before.

## [0.6.0-next.72] - 2026-07-06

### Added

- **Outbound-webhook delivery controls: a retry budget and endpoint ejection (`realtime({ webhooks: { budget, breaker } })`).** Outbound webhooks fan out one fire-and-forget delivery per subscribed endpoint per publish with no ceiling, so a busy topic pointed at a slow or failing endpoint can pile up unbounded in-flight retries. Two opt-in controls bound that, both off by default and keyed by the webhook's registration id so one endpoint cannot trip or starve another. `budget` rations retry *amplification* - a token consumed before each backoff, distinct from the per-delivery `attempts` cap, so a storm of failing deliveries cannot launch unbounded retry work while every delivery's first attempt still proceeds. `breaker` ejects a persistently-failing endpoint: once its circuit opens, deliveries fast-fail straight to the dead-letter store without touching the network, and the endpoint heals automatically after a probe delivery succeeds. Each takes `true` for the built-in single-instance default (an in-process token bucket / circuit breaker from the adapter's `plugins/webhooks`), an instance for a cluster (a shared budget/breaker coordinator), or `false`/`null` to disable; also configurable at runtime via `configureWebhooks({ budget, breaker })`. Both apply to admin dead-letter replay too, so a bulk replay to a downed endpoint self-limits instead of re-hammering it. Requires `svelte-adapter-uws` >= `0.6.0-next.61` (peer dep bumped). Unconfigured, delivery is byte-identical to before.

## [0.6.0-next.71] - 2026-07-06

### Changed

- **Outbound-webhook delivery now rides the adapter's `plugins/webhooks` primitive - no behavior change.** The generic transport engine behind `live.webhooks.outbound` (SSRF gating with per-hop DNS pinning, HMAC signing, idempotency keys, and jittered exponential-backoff retry) moved into `svelte-adapter-uws/plugins/webhooks` (`deliverWebhook`), where a future cluster-wide retry-budget and per-endpoint ejection layer can build on it. realtime keeps the event-coupled glue: failure reporting (`onFailure` / the server error handler / a dev log) and dead-letter capture. Deliveries are byte-identical - same signatures, same headers, same retry semantics. (Peer dep bumped to `^0.6.0-next.60`.)

## [0.6.0-next.70] - 2026-07-06

### Fixed

- **A free-cam's area-of-interest center now survives a reconnect (it silently did not).** `SmoothEntity` re-sends a reported interest center on the first frame after a reconnect, because the server drops per-topic interest state when the prior connection closes. That re-send gated on the connection status reaching `'connected'` - a value the adapter status store never emits (it emits `'open'`), so the branch was dead: after a real reconnect a spectator or free-cam's culling silently reverted to own-entity, dropping the entities it was watching. Fixed to gate on `'open'`. A `'suspended' -> 'open'` refocus (the tab came back and the socket survived) is deliberately excluded - the server never reset interest, so re-sending would be a redundant request on every tab switch. Also corrected the stale connection-status vocabulary in the re-exported `status` doc.

### Added

- **`SmoothEntity.stalled` + per-entity `freshness(key)` - the client half of the adapter's blackout signals (needs adapter next.59).** `stalled` reports a REMOTE blackout - no inbound authority frame past the channel's stall window while entities are tracked, a world gone quiet on a still-open socket that `overflowed` (which watches the LOCAL command window) never catches - and folds into the shared `health` store as `'degraded'` alongside `overflowed`, so a `health`-driven banner covers both failure modes. `freshness(key)` returns `'live'`, `'coasting'` (dead-reckoned within the extrapolation cap), or `'stale'` (frozen on stale data) for a remote entity, so a renderer can dim or flag a coasting ghost; the same tag rides each `remote` state under the exported `SMOOTH_FRESHNESS` Symbol for a renderer that reads it inline.

## [0.6.0-next.69] - 2026-07-05

### Added

- **Room ownership with deterministic succession (`live.room({ owner: true })`).** A lobby needs someone in charge - the member who can start the game, kick a troll, close the room - and a host-as-boolean on app state breaks the moment that member disconnects. Opt in with `owner: true` and the room tracks an owner role: the first member to join claims it, the longest-joined remaining member inherits it when the owner leaves (after the same grace window presence uses, so an authenticated owner who reconnects in time keeps the role), and an emptied room clears it. Succession order is tracked join order (a monotonic per-room sequence), never message arrival order. The handoff is observable twice: clients get the generated `owner(...roomArgs)` sub-stream - a live `{ key, reason }` value with `reason` one of `claimed` / `succeeded` / `transferred` / `vacated` - and the server gets `onOwnerChange(change)`, fired exactly once per change cluster-wide (on the instance that performed it). `ownerOnly: ['start', 'kick']` gates named actions to the current owner (FORBIDDEN otherwise, fail closed - an ownerless room rejects too, and naming a nonexistent action throws at declaration); inside actions, `ctx.owner()` / `ctx.isOwner()` / `ctx.transferOwner(to)` read and hand off the role (transfer is a compare-and-set: caller must still hold it, target must be a member). Works with or without `presence` on the same join/leave transitions, passes through `live.multiplayer()` (the aggregated room view gains `room.owner` / `room.isOwner`), and is cluster-wide with `platform.redis`: every transition runs as one atomic script on a shared per-room roster (TTL-refreshed like cluster presence; a stale owner heals on the next join), so concurrent joins and leaves on different instances serialize and exactly one instance decides and announces each change. Off by default - a room without the knob is unchanged.

## [0.6.0-next.68] - 2026-07-05

### Added

- **`shortCodes()` - unguessable, sequential-free join / share codes.** Room enumeration hides a room's *existence* from callers who cannot see it, but a room joined by a code or share link has a second exposure: if the code is the room's sequential id (`?game=1`, `?game=2`, ...), anyone can scan the id space to find and address rooms. `shortCodes({ secret })` turns a monotonic counter into an unguessable, non-sequential, fixed-length Base62 code and back - `codes.encode(id)` for the public code, `codes.decode(code)` to recover the id (or `null` if malformed). It is built on a keyed Feistel network, so the mapping is bijective (collision-free, no lookup table) and reversible with your secret (no DB round-trip to resolve a code), keyed so adjacent ids scatter to unrelated codes, and deterministic so a code minted on any instance resolves on every instance and across restarts. `length` (default 6, ~56.8 billion codes; max 8) and `rounds` (default 4) are configurable; the codec is pure and determinism-clean (safe under the DST simulator). Set a stable `secret` for production/cluster stability; without one a per-process random key is used and a one-time dev warning fires. A code is a hard-to-guess handle, not proof of authorization - `decode` is total over the space, so keep your room `guard` and validate the decoded id, exactly as you would any client-supplied id.

## [0.6.0-next.67] - 2026-07-05

*Not published to npm; superseded before release.*

### Added

- **Wire-subscribe authorization (on by default): a client can no longer subscribe to a topic it was never granted.** realtime authorizes every subscription server-side in its stream RPC (the guard, the access filter, and tenant scoping all run there, then the socket is subscribed) - but that left the raw WebSocket layer open: a client could send a bare `{type:'subscribe', topic}` frame for a topic it never went through an RPC for - a private room's data topic, or another tenant's channel (`@t/<otherTenant>/...`, whose prefix is guessable and, deliberately, not `__`-blocked) - and receive that topic's fan-out, bypassing the room guard and tenant isolation. realtime now requests the adapter's strict wire policy, so every raw subscribe requires BOTH the existing server grant and an application subscribe-hook allow. A permissive hybrid hook can no longer replace the tenant or room grant. realtime's own client never sends such frames, so pure-realtime apps see no behavior change or extra wire traffic. Startup fails closed when the adapter cannot confirm strict support; upgrade the adapter or explicitly opt out with `realtime({ authorizeWireSubscribe: false })` only when the app accepts responsibility for every raw subscription.

## [0.6.0-next.66] - 2026-07-05

### Added

- **Per-caller room visibility: `enumerable` accepts a predicate `(ctx, room) => boolean | Promise<boolean>`.** Room enumeration listed every active room of an export to every caller in the tenant - private matches, clan lobbies and invite-only sessions had no way to hide. With a predicate, each caller sees only the rooms it is allowed to see, and a denied room never crosses the wire to that caller in any form: not in the `rooms()` snapshot, not in `list()`, not in an SSR load, and not in the live deltas - the enumeration channel stops broadcasting and delivers each `created`/`updated`/`deleted` per subscriber, evaluated with that subscriber's own `ctx`, so a hidden room leaks neither its existence nor its player count nor its meta. Visibility is live: an answer that changes later grants the room into that caller's lobby as a fresh entry or revokes it in place (carrying nothing but the key the caller already knew), with deltas strictly ordered per channel even under an async predicate. Fail closed everywhere: a throwing or rejecting predicate denies, and a platform without per-subscriber delivery drops the delta rather than degrading to a broadcast. `enumerable: true`, `meta`-only opt-in, and every non-enumerated stream keep the shared single-frame fan-out, byte-identical to before; cluster and multi-worker deploys evaluate each subscriber on the instance that holds it via the standard pub/sub bus wiring. The `room` argument is typed as `EnumeratedRoom` (`{ topic, args, count, meta }`).

## [0.6.0-next.65] - 2026-07-04

### Added

- **`live.smooth()` commands ride a binary frame instead of a JSON RPC.** A smoothed-entity channel flushes its predicted input at up to 60 Hz, and each flush was a JSON volatile RPC the server had to `JSON.parse` - about a million parses a second at scale. When the adapter offers binary ingress (`svelte-adapter-uws` >= `0.6.0-next.54`), the channel now negotiates an id-addressed binary frame and transmits each flush batch on it, decoded on the server straight into the same authority the JSON command RPC reached - so the applied commands are identical, guards, `wire.command` unpacking, ownership and cross-node relay all unchanged. The negotiation is automatic and transparent: it converges after the first sync (which is when the server has the topic's command route registered), and anything not negotiated - an older adapter, or a brief window before the binding is confirmed - transparently uses the existing JSON command path, so no command is ever lost. Nothing in the app changes; the win is purely on the wire. (Requires `svelte-adapter-uws` >= `0.6.0-next.54`; on an older adapter the JSON path is used unchanged.)

## [0.6.0-next.64] - 2026-07-03

### Added

- **`configure({ resumeMaxCursorAgeMs })` (default 60000) - a reconnect after a long outage rehydrates instead of trusting a stale cursor.** A live stream whose socket bounces re-subscribes carrying its retained replay cursor so the server gap-fills from its buffer - correct for an ordinary blip. But after a long outage (a backgrounded tab, a device sleep, a tunnel drop) the server may have pruned data by time while the sequence number is still within its ring, so a gap-fill would silently miss it and leave the stream permanently behind. The stream now stamps when the connection dropped and, when the outage exceeds this bound, drops the cursor and takes a full rehydrate - keeping the currently displayed value so there is no blank flash while the fresh data lands. Set to 0 to always rehydrate on reconnect; a very large value restores the previous always-gap-fill behavior. Independent of `resumeGraceMs`, which bounds the unsubscribe-retention window (a different axis).

## [0.6.0-next.63] - 2026-07-03

### Added

- **Outbound webhook signing-key rotation (`previousSecret`) - rotating the HMAC secret stops being an availability cliff.** While the retiring key is set alongside the current one, every delivery carries TWO comma-separated `x-webhook-signature` entries (current key first), so receivers still verifying against the old key keep accepting while the fleet converges; drop the option once every receiver holds the new key. Receiver contract: split the header on commas and accept when any entry matches - that convention is rotation-proof with either a single or a dual header. The default idempotency key stays keyed to the current secret only, so a rotation briefly reopens the leader-transition dedup window (retries of one delivery are unaffected - they reuse the computed headers). Both secrets are now validated at definition time (non-empty; `previousSecret` requires `secret`).
- **`realtime({ maskNotFound: true })` - enumeration-safe unknown paths.** By default an unregistered path answers `NOT_FOUND` while a guard-denied existing path answers `FORBIDDEN`/`UNAUTHENTICATED`, which lets an unauthenticated prober map which paths exist. With the flag set, an unknown path is answered exactly as a guard denial would answer the same caller (same code selection, same fixed message), so probing cannot separate "exists but forbidden" from "does not exist". Opt-in because clients legitimately key on `NOT_FOUND`; the RPC metric keeps recording `NOT_FOUND` server-side either way, and the dev-mode unknown-path console warning still fires.
- **Clustered `live.smooth` stands down on a fenced clock.** When the platform carries a clock fence (`platform.clockFence`, attached via the extensions clock-skew sampler's fence option and forwarded by `bus.wrap`), a topic owner whose instance is fenced demotes through the exact path a failed lease renewal takes - and proactively releases its ownership lease so a healthy-clocked sibling claims immediately instead of waiting out the TTL. A drifting wall clock skews the server-rewind time axis and the owner-stamped frame times silently; fencing converts that into a clean, already-tested owner handoff. No fence attached (or a healthy fence) is byte-identical.

### Fixed

- **Room guards now classify bare throws like every other guard.** `live.room({ guard })` called the app guard raw, so a guard that threw a plain `Error` surfaced to the client as `INTERNAL_ERROR` (5xx) with a distinguishable shape, unlike module guards. Room guards now route through the shared classifier: a bare throw maps to the uniform `FORBIDDEN`/`UNAUTHENTICATED` pair with the original error preserved server-side on `.cause`, and an app-thrown `LiveError` keeps its own code and message - across the data, presence, and cursor loaders and room actions.
- **A denied room join no longer perturbs the public rooms list or the roster, even transiently.** The room guard used to run at the loader stage - after the wire subscribe and after the hook that publishes the enumeration `created`/`updated` delta and the presence join - so a denied joiner briefly appeared before rollback. The guard now also runs as the stream's pre-subscribe filter: a denial happens before the subscribe and before any side-effect hook, and the request is stamped so the loader does not run the app guard a second time on the same join. Server-side `.load()` and the stale-reload re-run still guard at the loader as before.

## [0.6.0-next.62] - 2026-07-03

### Fixed

- **`SmoothEntity.local` / `.remote` no longer wrap states in a deep reactive proxy.** The view's fields now hold raw state (`$state.raw`): the channel replaces both wholesale on every frame, so reassignment already carries all the reactivity a consumer can use - but the deep proxy meant every nested read through `view.local` returned a fresh proxy wrapper, which silently broke any app comparing state internals by reference (a frozen shared record looked up in an identity-keyed `Map` stopped matching, e.g. a weapon-record wire codec throwing on its own record), and lazily proxied a large entity state on the render path for nothing. States read through the view are now the channel's own objects, nested references included, and the per-frame proxy allocation is gone.

## [0.6.0-next.61] - 2026-07-03

### Added

- **`ctx.key` in the smooth `apply` context - the attribution handle for authoritative side effects.** An `apply` that spawns the server's copy of a fired shot or logs a player action had no way to know WHOSE command it was applying: the state deliberately carries no identity, and threading one through every state would put it on the wire every tick. The server now names the entity for every application, and the owner's own prediction reports the same key (null until the first sync reply announces the identity), so an `apply` that reads it stays deterministic on both sides at zero wire cost. Requires svelte-adapter-uws >= 0.6.0-next.50. The `SmoothConfig.apply` context type also now declares `ctx.emitEvent`, which the README documented but the type omitted.

## [0.6.0-next.60] - 2026-07-02

### Added

- **`world.topic` on the `onTick` world view.** One `onTick` hook serves every room of its topic family, but the world view carried no room identity - server-side per-room state (a projectile world, a match clock, a scoreboard) had nowhere sound to key. `world.topic` is the resolved topic name (the same string the wire topic derives from), so a hook keys a `Map` per room and cleans up on the room's last departure. Additive; every existing hook is unchanged.

## [0.6.0-next.59] - 2026-07-02

### Added

- **Smooth wire views (`live.smooth({ wire })`) - app-owned codecs at the client wire boundary.** A rich simulation state serializes to kilobytes of verbose JSON per entity per tick: the binary framing is compact, but any state richer than a bare `{x,y}` rides inside it as a JSON string, and the command batch spells out every field name at the command rate. `wire.state = { pack, unpack }` declares the state's compact wire form - packed at every client delivery (tick updates, acknowledgements, the sync roster, cell snapshots) and nowhere else; `wire.command = { pack, unpack }` is the inverse for inbound commands and shots, unpacked at the RPC entry (a malformed packed command is dropped, never applied - it can never reach the authority). Everything internal runs on the full state: the authority, lag-compensation capture and rewind, interest culling, the cluster relay and the non-owner shadow catalog, the warm-handoff snapshot - each instance packs independently at its own client edge, so cells mode and cross-node relays compose untouched. The client channel must declare the SAME pairs (share the module, like `apply`). Off by default - without `wire`, every frame is byte-identical to before. Requires svelte-adapter-uws >= 0.6.0-next.49 for the client-side half (peer range bumped).

## [0.6.0-next.58] - 2026-07-02

### Added

- **`live.smooth({ onTick })` - the server world hook.** Until now the smooth authority changed state only through client commands (plus `hitTest`'s `applyTo` inside a shot): a knockback, a death teleport, a respawn, or an NPC had no entry point - server code could not even read the entity states from a game loop, and an entity that never received a command could never move under `onMissing` (its activation only ever started with a first client command, despite the docs selling `onMissing` for simulated entities). `onTick(world, t)` runs once per authoritative tick on the ticking instance (the topic owner on a cluster), after the command drain and before the broadcast, so reads see the tick's settled states and every write broadcasts atomically with that tick - it also lands in the same lag-compensation ring capture and interest/cells pass, so server-driven state is rewindable and culled exactly like commanded state. The `world` view: `get`/`catalog` (reads), `set(key, state)` (replace + broadcast + wake `onMissing` - teleports, respawns, scripted placement), `applyTo(key, cmd)` (through the shared `apply`, the same name and semantics as the shot context; lands on the next tick, since commands land on drains), `ensure(key, initialState?)` (a SERVER entity: no connection owns it, it starts active so `onMissing` drives it from its first tick, it is hit-testable and culled like any peer, and it lives until `remove`; an omitted `initialState` seeds like a client entity, including from a warm-handoff snapshot), and `remove(key)` (full departure broadcast). If an entity both moved by command and was written by the world in one tick, subscribers see ONE frame with the final state and the owner's acknowledgement carries that final state (the reconcile-in-one-step invariant server-initiated commands already held). Ticking stays demand-armed: `onTick` may return `true` to request the next tick (the heartbeat for time-based logic such as respawn timers); otherwise a fully rested world stops ticking as before. A throwing hook never kills the tick. Server entities share the key space with client identities - give them their own namespace (e.g. an `npc:` prefix); a collision warns once in dev. Off by default and null-gated in the tick, so topics without `onTick` are byte-identical. Requires `svelte-adapter-uws >= 0.6.0-next.47` (the authority's server-entity surface); an older adapter fails the topic's first sync with an actionable error. New `SmoothConfig.onTick` + `SmoothWorld` types.

## [0.6.0-next.57] - 2026-07-02

### Added

- **`interest.centerPolicy` - a server-side gate on reported area-of-interest centers.** The `view.reportCenter(x, y)` override was ungated: any connected client could recenter its replication anywhere, which on a server-authoritative game topic is a radar cheat - a modified client centers its area of interest on the flag carrier and reads the map (in per-client mode via the cull center, in cells mode via the subscribed cell block itself; it was never a hit exploit - the shot candidate gate is independently anchored to the shooter's rewound position). `centerPolicy: 'any'` (the default) keeps today's behavior byte-identical, which is the right polarity for self-selecting surfaces (cursors, canvases, dashboards) where choosing your own view is the feature. `centerPolicy: 'own-entity'` clamps every connection that owns a POSITIONED entity to that entity: its reports are rejected, and - because the precedence flips at every consumption site (the relevancy center, the join snapshot, the cell-block placement and follows) - an override accepted while the connection was still a spectator turns inert the moment it owns an entity, so there is no report-before-spawn race. A connection whose entity resolves no position (a spectator / free-cam state) keeps the free camera. The callback form `(ctx, center, ownPos) => boolean | { x, y }` decides per report: `false` rejects, `true` accepts, a point substitutes (clamp the radius instead of rejecting); it must be synchronous, and a throw or malformed verdict rejects - a broken policy never widens replication. A rejected report behaves like no report (the own-entity center applies, any previously-accepted override is dropped), clearing a center is allowed under every policy, the no-resolvable-center whole-board polarity is unchanged, and the gate applies identically in per-client and cells mode on whichever instance receives the report (centers are node-local; no relay path stores one). New `SmoothInterestConfig.centerPolicy` on the TypeScript surface.

## [0.6.0-next.56] - 2026-07-02

### Added

- **Cross-node cells: `interest: { cells: true }` now works across the cluster.** Cell-topic interest was single-instance: the tick's cell publishes reached only sockets connected to the topic's owning instance, no cluster sync path placed a cell subscription (even an owner-local joiner received nothing until its entity first moved or it reported a center), and a subscriber on a non-owning instance got a whole-board join roster stamped `cells: 1` with no deltas ever following. Now the owner relays each cell frame - update, and the transition/departure removes - with its cell topic over the smooth coordinator, on the same in-order channel and per-owner sequence watermark the base broadcasts already ride, and every other instance republishes it natively to its own subscribed sockets through its own codec (no frame bytes or wire ids cross the bus; each node runs its own cohort split, the same discipline the in-process worker relay uses). Each instance drives its own sockets' cell subscriptions: the cluster owner places a joiner's block at sync, a non-owner places it from the joiner's own entry in the owner's sync reply and then follows the subscriber's own entity from its acknowledgements and from relayed updates (covering server-driven motion), a reported center works on any instance and clearing it re-places from the last-known own position, and the client-facing join roster is cell-block scoped on every path (the owner's cross-instance reply stays the full catalog - it is the non-owner's own-position source). The cluster close drain now also releases a departed subscriber's cell bookkeeping (previously it accreted until topic teardown). No adapter or extensions change - the relay rides the existing coordinator surface, so any coordinator that carries smooth broadcasts carries cells. Residuals, documented in the README: a command-less remote entity teleported by `onMissing` beyond its subscriber's block stops the own-entity follow until a center report or resync, and a shot forwarded from a non-owning instance gates on the rewound-position radius rather than receipt-time cell membership (the same polarity per-client interest has on a cluster).

## [0.6.0-next.55] - 2026-07-02

### Added

- **`hitTest` now composes with cell-topic interest (`interest: { cells: true }`).** Lag-compensated shooting previously required per-client interest - a cells topic rejected `hitTest` at registration. The shoot path now resolves its candidate set from whichever interest mode the topic runs, through one mode-agnostic accessor: under cells, the shooter's receipt-time replicated set is the entities whose current cell is in its subscribed cell block (the transmit gate - what the client actually received is exactly cell-scoped), the departed-shell broadphase is the cell block around the shooter's rewound position widened by one radius (the same 2x-radius recovery shell the per-client broadphase queries; block quantization only ever over-includes, and the exact-radius rewind trim re-applies the final gate), and the reach's interpolation-delay leg uses the dense-path estimate - twice the tick interval, the cadence a cells subscriber actually sees, since cell fan-out has no per-subscriber send walk to measure and no level-of-detail throttle. Everything else is shared with per-client mode: the per-tick ring capture, the rewind-instant membership gate, the replay defense, the reach clamp, nearest-first penetration, `defenderAllowance`, and the `detectionHook`. The security invariant is unchanged - you cannot hit what was never replicated to you: a target beyond the subscribed block (and beyond the radius at the rewind instant) is not a candidate even when it sits on the ray within `maxDist`. The registration rejection is removed; a population-scale arena topic can now declare `cells` and `hitTest` together.

### Changed

- **The per-client-interest join snapshot is scoped to the joiner's area of interest.** A syncing subscriber on an `interest` topic (without `cells`) previously received the full catalog. It now receives the in-range roster around its center (a reported override, else its own entity's position), every always-visible entity, and always its own entity; entities it later approaches are caught up on first sight by the relevancy pass, exactly as ongoing delivery already worked. A subscriber with no resolvable center still gets the whole board (the over-deliver polarity), and a cluster owner's cross-instance sync reply intentionally stays the full catalog - it also seeds the requesting instance's receive-side shadow, which serves every local subscriber there. This also removes a frozen-ghost artifact: a joiner no longer renders distant entities from the join roster whose motion its interest cull would never deliver.

### Fixed

- **The cells-mode join snapshot always includes the joiner's own entity.** A cells subscriber with a far reported center (a free-cam spectator whose entity waits elsewhere) could receive a join roster without its own entity, degrading its reconciliation basis to `initial` on a resync until the next acknowledgement corrected it. The own entity is now unconditionally part of the join snapshot, in both cells mode and the new per-client scoping.
- **`interest.cells` was missing from the TypeScript surface.** `SmoothInterestConfig` now declares `cells?: boolean` (and documents `cell` as the cell-topic grid size in cells mode, default 256), so a TypeScript app can write `interest: { cells: true, ... }` without an excess-property error.
- **README: corrected the stale claim that a non-owner's shot is inert on a cluster.** Cross-instance shot forwarding shipped with `svelte-adapter-uws-extensions >= 0.6.0-next.21`; the hit-detection section now documents the edge-measured, forwarded-durations design instead.

## [0.6.0-next.54] - 2026-07-01

### Added

- **`live.smooth({ interest: { cells: true } })` - spatial cell-topic interest for population-scale area-of-interest.** Per-client interest culling (`interest` without `cells`) computes each subscriber's visible set on the server and delivers per subscriber, which forces a per-connection encode walk and caps throughput once a topic has thousands of subscribers - every client's frame differs, so it cannot use native fan-out. Cells mode flips that: the world is gridded into cells, each cell is a topic, and the server subscribes each socket to the cell block covering its view (server-driven from the reported center, or the subscriber's own entity position, with boundary hysteresis so a subscriber hovering on an edge does not thrash subscribe/unsubscribe). Each changed entity is published to its cell's topic via the stateless shared codec, so a cell's snapshot is identical to all its subscribers and fans out natively (one encode per cell, the C++ TopicTree does the sends) - egress becomes O(cells), not O(subscribers), and bandwidth rather than CPU is the binding constraint. Interest becomes SUBSCRIPTION (which cells), not per-client server-side filtering; a subscriber's own entity stays on the existing self channel (predicted + reconciled) and the client dedups its own key from cell broadcasts. The join snapshot is also interest-scoped - a joiner receives only the entities in its own cell block, not the whole roster, so join stays O(block) rather than the O(n^2) a full-catalog snapshot to every joiner would cost at population scale. (Lag-compensated shooting was already interest-scoped: the shooter's candidate set is gated by its replicated in-range membership.) Opt-in and additive: `interest` off and per-client `interest` on are byte-identical to before; choose cells mode for population scale, per-client cull for small N. Requires `svelte-adapter-uws >= 0.6.0-next.46` (the cell-snapshot codec); a cells topic on an older adapter falls back to JSON per-cell publishes. `hitTest` (lag-comp) with `cells` is not yet supported (a clear registration error points to per-client interest); the interest-scoped shooter candidate set for cells is a follow-up. Single-instance today; cross-node cell relay rides the forthcoming cluster mirror.

## [0.6.0-next.53] - 2026-06-28

### Added

- **`live.multiplayer({ selections: 'crdt' })` now anchors selections to a `live.doc` so they survive concurrent edits.** Previously `'crdt'` was recorded but behaved exactly like `'offset'` - a raw `{ start, end }` range that points at the wrong text the instant another user edits before it. A `'crdt'` room is now bound to its document with `room.bindDoc(doc)` (once, client-side); `room.setSelection({ field, start, end })` encodes the range against that document's named text container into a position anchor that survives concurrent inserts and deletes, and `room.selections` resolves every collaborator's anchor back to current `{ field, start, end }` offsets - reactively, so a rendered remote highlight re-resolves onto the right characters as the document is edited. The start binds right and the end binds left, so an edit exactly at a selection edge stays outside it while one strictly inside extends it; a selection whose text was deleted collapses to a caret. The selection value stays an opaque field on the presence roster - the server never interprets it, so this adds no server surface - and an anchor that cannot resolve (no bound doc, stale, deleted container) is dropped rather than rendered wrong. `'offset'` mode is unchanged and byte-identical. Requires `svelte-adapter-uws >= 0.6.0-next.45` (the `live.doc` text facet's `anchorRange`/`resolveRange`); a crdt selection on an older adapter or without `bindDoc` is dropped with a one-shot dev warning rather than sending a value peers cannot resolve.
- **Cross-instance area-of-interest culling for `live.smooth({ interest })` on a cluster.** Previously a topic's interest cull ran only on the owning instance: the owner delivered each of ITS local subscribers only the entities in its area of interest, but relayed every update to the other instances unculled, and each receiving instance re-broadcast all of them to all its local subscribers - so a player connected to a non-owning instance received every distant entity's updates. A non-owner now runs the SAME relevancy cull on the receive side: it maintains a shadow catalog (seeded from the owner's cold-join snapshot so a stationary in-range entity is never missed, then updated from inbound relay frames) and delivers each local subscriber only the relayed updates inside its area of interest. The last hop to a remote client is now culled too, cutting the bandwidth a non-co-located cluster sends to spectators and far-apart players, while preserving the never-under-deliver guarantee (the cull only narrows what a subscriber receives, never drops a needed update; `event` and `remove` frames stay on the over-deliver broadcast path). Off entirely when a topic does not opt into `interest` - the receive path stays byte-identical to before. The inter-instance relay itself still fans every update out to every instance (the owner cannot cull per remote subscriber, since it does not hold a remote subscriber's interest center); reducing that bus traffic is a separate future optimization. Realtime-only; no adapter or extensions version bump.

## [0.6.0-next.52] - 2026-06-28

### Added

- **Connect-time protocol-compat signal: `configure({ protocolVersion })` + `realtime({ protocolVersion })`.** An opt-in integer the app bumps only on a BREAKING wire/contract change, declared identically on the client and server (one shared constant). The client advertises its baked version once per connection; when the server's declared version is higher - an older, incompatible client bundle running against a freshly-deployed server, the whole-session staleness case that per-stream `schemaVersion` migration cannot catch - that one connection receives a one-shot, unicast `protocol-stale` notice (never broadcast). The notice surfaces the `health` store as a new sticky `'outdated'` state (it takes precedence over the transient `'degraded'`/`'healthy'` axis and never clears for the session, since the fix is to reload) and logs a one-shot dev console warning, so a long-lived client knows to prompt a reload. Off entirely when unset (no frame sent, no compare): zero-config and zero-cost. Realtime-only - it rides the existing wire and the `__realtime` health channel, no adapter change. Validated symmetrically (both sides reject a non-integer), deduped per connection, and wired through both the default message hook and a custom `createMessage(...)` hook (the clustered / rate-limited path).
- **Dev warning when `live.smooth()` runs on a platform without the binary wire.** A smooth topic needs the adapter's `publishWire`/`sendWire` to fan its tick out as compact binary frames and to exclude the author from its own broadcast echo. On a platform that implements only plain `publish`/`send` (a custom transport, an incomplete test double), the tick still delivers to peers and still applies interest culling, but degrades to uncompacted JSON and loses author-exclusion on the broadcast path. That silent degrade is now surfaced by a one-shot development console warning (zero production cost, gated behind `_IS_DEV`). Every published `svelte-adapter-uws` carries `publishWire`, so this never fires on a real adapter; it guards custom and portability-tier transports.

## [0.6.0-next.51] - 2026-06-27

### Added

- **`live.forget(userId, opts)` - right-to-erasure (GDPR Article 17).** A connection-less server action that purges every trace of a user across the framework's in-memory state and any wired durable store, scoped to one tenant. It is a SERVER action (not reachable from the wire), so your app owns the "may this user be erased" authorization at the call site. It cascades over an auditable surface - the push registry, presence refs (the grace timer is cleared and the cluster roster decremented), rate-limit buckets, and idempotency cached results (via a per-user reverse index, since the opaque cache key cannot be substring-matched) - and then awaits the durable `store.purgeUser` wired through `configureForget({ store })`, resolving ONLY after the durable delete confirms (resolving early would be a compliance lie). A durable failure rejects with `LiveError('FORGET_STORE_FAILED')` so an incomplete erasure can be retried. `opts.tenantId` is server-trusted (pass it from your own context, never the wire) and validated; `opts.onForget(record)` is a PII-free audit hook that receives a HASHED userId (never the raw id), the tenant, and the per-surface counts. The result is constant-shape (`{ ok: true, at, rowsAffected, surfaces }`) so re-exposing it to clients cannot turn it into a user-existence oracle. An in-flight idempotent RPC that commits during a `forget` is dropped (a per-user purge tombstone) so it cannot re-cache the erased user. Single-instance apps get complete erasure with no extra wiring; for a cluster, wire `configureForget({ store: createForgetStore({ ...your stores }), platform })` from `svelte-adapter-uws-extensions/forget-store`. New `live.forget`, `configureForget`, `ForgetResult`, and `ForgetStore` types in `server.d.ts`. Note: CRDT documents (`live.doc`/`map`/`array`) merge edits from many users into shared state, so a forgotten user's merged content is not erasable per person - use the `onForget` hook to delete app-owned documents.

## [0.6.0-next.50] - 2026-06-27

### Fixed

- **`live.aggregate({ privacy })` hardening (follow-up to next.49).** Several corrections of the differential-privacy layer: (1) a **sliding window's noise seed never rotated** - it was fixed at `0` for the process lifetime, so the noise offset was constant and an observer could difference consecutive published values to recover the exact true deltas; the seed now refreshes per slide on the wall-clock slide epoch (replica-aligned), bounding the constant-offset exposure to one slide the way tumbling bounds it to one window. (2) The **k-anonymity cohort `Set` grew unbounded** with contributor cardinality on lifetime / single-state aggregates; it now stops growing once it holds `k` distinct contributors (the gate only asks `size >= k`), bounding every cohort at O(k). (3) A `contributor` that returns `null`/`undefined` no longer silently collapses the cohort into permanent suppression - it is skipped with a one-shot dev warning. (4) The **Laplace draw** now clamps its inverse-CDF argument so the ~2^-32 edge draw yields a large-but-finite value instead of `+Infinity`. (5) `privacy.delta >= 1` is now rejected at declaration (it would make the Gaussian sigma `NaN`). (6) A stray NUL byte in `differential-privacy.js` (an escape that was written as a raw control byte) was removed, and the seed / window-refresh docstrings were corrected. Snapshot-restored privacy aggregates re-earn `k` from live contributors after a restart - now documented.

## [0.6.0-next.49] - 2026-06-27

### Added

- **`live.aggregate(source, reducers, { privacy })` - k-anonymity suppression and differential-privacy noise on a published aggregate.** Turns a live aggregate into a privacy-preserving one without touching its reducers. `privacy.strategy` selects the protection: `'suppress'` withholds the aggregate until at least `k` DISTINCT contributors have fed the window (counted via `privacy.contributor(data) => id`), holding the last published value below the threshold - never a null or a marker, because "the cohort just dropped below k" is itself the side-channel k-anonymity exists to close; `'perturb'` adds zero-mean Laplace (or Gaussian) noise to each numeric field; `'hybrid'` (default) does both. Defaults `k: 5`, `epsilon: 1.0`, `delta: 1e-5`, `sensitivity: 1`, `noise: 'laplace'`. The noise is drawn from a deterministic generator seeded by `(topic, window)`, so every cluster replica - each of which independently computes the full aggregate over the source firehose - emits IDENTICAL noise: a per-node random offset would let a client that reconnects to another node difference the two values and recover the truth. The initial-load subscribe and a held suppression both serve the last GATED value, never the live below-k aggregate. Works across all aggregate shapes: single-state, `lifetime` / `tumbling` / `sliding` windows (per-window cohort; a fresh window draws fresh noise; sliding counts the distinct-contributor union across active buckets). Default off - existing aggregates are unchanged. Known limitation (documented; a sequential-composition accountant is a follow-up): within one window the noise offset is constant, so an observer watching a live-updating aggregate sees exact deltas between updates; per-aggregate epsilon is independent, so budget correlated aggregates at the application layer. Realtime-only; no adapter or extensions bump. New `AggregatePrivacyConfig` type in `server.d.ts`.

## [0.6.0-next.48] - 2026-06-27

### Added

- **`piiRedact` stream option - uniform PII / sensitive-field redaction on a stream's wire egress.** Declare `live.stream(topic, loader, { piiRedact })` to strip, mask, or pseudonymize sensitive fields before they leave the process - the same projection for every subscriber, applied on EVERY egress path: the initial load, live publishes (including `ctx.publishThrottled` / `ctx.publishDebounced` / `ctx.batch`), server-pushed reloads (stale / invalidation), and replay. Redaction runs BEFORE the replay buffer, so raw PII never rests in the replay store and a reconnecting client's gap-fill cannot leak it. Three forms: `piiRedact: true` strips the built-in sensitive-key set (`token`/`secret`/`password`/`auth`/`session`/`cookie`/`jwt`/`credential`); `piiRedact: { fields: { email: 'mask', ssn: 'omit', userId: 'hash' }, hashSalt }` applies per-field modes (`omit` deletes, `mask` -> `'***'`, `hash` -> a stable salted HMAC pseudonym for join-without-identity); or a `(data) => projection` function for full control. Field rules match by key name at any nesting depth, and the redactor is non-mutating (your published object is never altered). Fail-closed by design: a throwing redactor drops the publish (or nulls the initial data) rather than broadcasting raw fields. For per-audience differences (admins see a field, members do not), compose with `guard` and separate streams - uniform redaction is what preserves native fan-out and the redact-before-buffer guarantee. Realtime-only; no adapter or extensions version bump required.

## [0.6.0-next.47] - 2026-06-26

*Not published to npm; superseded before release.*

### Added

- **`degradation` store - the precomputed mitigation for a server-side degradation, surfaced client-side.** When the extensions pub/sub bus is wired with a degradation policy (`svelte-adapter-uws-extensions >= 0.6.0-next.35`), a `degraded` event now carries a precomputed client mitigation (which streams/rpcs to treat as unavailable, how long to hold off, ready-to-render banner copy). The new `degradation` store surfaces it: `{ active, mitigation, recovery }` - read `$degradation.mitigation.bannerCopy` / `.retryAfterMs` to render a notice and schedule a retry with zero per-failure app code. The existing `health` store is unchanged (still `Readable<'healthy' | 'degraded'>`), so this is purely additive. Because the degraded event is pushed with the de-herd window, the `degradation` store (and the `health` flip) update after this client's own random delay, so 50k clients ramp their reactions across the cooldown instead of retrying in lockstep.

### Changed

- **The `__realtime` system-health subscription now honors the de-herd window.** The health consumer previously applied a `degraded` / `recovered` event immediately; it now routes through the same de-herd dispatcher as streams, so a degraded event the server pushed with `{ jitterMs }` staggers this client's reaction (the whole point of the proactive mitigation push) rather than flipping at t+0. Non-jittered events are unaffected.

### Added

- **`ctx.publish(topic, event, data, { jitterMs })` - de-herd thundering-herd reactions.** When a single broadcast makes many clients all act at once (retry, refetch, re-render), `jitterMs` makes each client wait a random delay in `[0, jitterMs)` before its handler runs, so N clients ramp their follow-up actions across the window instead of stampeding the server at t+0. The server sends one frame (its outbound fan-out is unchanged); each client rolls its OWN offset, so the receivers genuinely spread. Per-client and FIFO-safe: while a frame is deferred, later frames for the same stream are held behind it in arrival order (never overtaken), bounded so a flood cannot grow the hold queue. The window is validated to `[0, 60000]` ms at the call site and clamped again on the client. Ideal for the proactive degradation push, feature-flag ramps, and contract-evolution notices. Needs `svelte-adapter-uws >= 0.6.0-next.40` for the `j` wire field; cluster-wide via `svelte-adapter-uws-extensions >= 0.6.0-next.34` (the bus relay carries the window across nodes). `jitterMs` takes the direct publish path, so it does not combine with replay capture or publish batching (it is a rare control event, not a hot stream).

### Added

- **`live.alarm` now survives a restart and fires once cluster-wide** when a durable store is wired. `configureAlarm({ store, leader })` gains a leader-gated recovery poll: the elected instance periodically sweeps the store for alarms whose deadline passed but whose owning instance restarted (or crashed) before its in-memory timer ran, re-resolves their handler, and fires them. The owning instance still fires precisely via its in-memory timer when it stays up; the poll is the safety net for orphans. Single-fire is guaranteed by an atomic store claim - `store.delete(topic)` returns whether THIS call removed the row, and both the in-memory timer and the poll fire only on winning that claim, so they can never double-fire. A durable store + leader make an alarm fire exactly once across the cluster; the in-memory default is unchanged (zero-config, survives the room going idle within the process). The Postgres / Redis stores ship in `svelte-adapter-uws-extensions` (`createAlarmStore`, `>= 0.6.0-next.33`); wire one with `configureAlarm({ store: createAlarmStore(client), leader: () => leader.isLeader() })`. `configureAlarm` also accepts `pollMs` (default 15000) to tune the recovery cadence.

### Changed

- **`configureAlarm` store seam.** A store now persists resolver metadata so the recovery poll can re-find a handler after a restart: `set(topic, at, meta)` gains a third `meta` argument (the stream's RPC path + tenant), `delete(topic)` is now read for its return value (the atomic single-fire claim), and an optional `due(nowMs)` enables the recovery poll. A store without `due` still works (in-memory timers fire while the process lives) but logs once that cross-restart recovery is off. Existing in-memory usage and the `{ leader }`-only configuration are unchanged. Note: renaming an alarm-bearing stream's RPC path across a deploy abandons that stream's in-flight durable alarms (the poll resolves handlers by path; a removed/renamed path is garbage-collected, never fired).

## [0.6.0-next.46] - 2026-06-26

Added `ctx.publish` jitter windows with per-client deferred delivery and ordering for subsequent frames.

## [0.6.0-next.45] - 2026-06-26

Added leader-gated recovery polling and atomic durable-store claims for alarms whose owning instance restarted before its local timer fired.

## [0.6.0-next.44] - 2026-06-26

### Added

- **`live.alarm`: a per-room durable alarm primitive.** Declare a stream (or room) with `{ alarm: { onAlarm } }`, then from any of its handlers call `ctx.setAlarm(at)` to schedule a one-shot wake-up at an absolute epoch-ms time. When it arrives the framework runs `onAlarm` with a fresh server context - **even if every client has disconnected** - so it is ideal for TTL-style cleanup ("refresh the alarm on each write; if it ever fires, the room has gone untouched"), draft expiry, lobby timeouts, and deferred follow-ups. Exactly one pending alarm per room: `ctx.setAlarm` replaces, `ctx.getAlarm()` reads it (epoch-ms or null), `ctx.deleteAlarm()` cancels. Inside `onAlarm`, `ctx.publish(event, data)` publishes to that room and `ctx.setAlarm(...)` re-arms it. Different from `live.cron` (recurring, schedule-based, global) - an alarm is per-room, one-shot, and set imperatively. Long horizons are handled correctly: a multi-week alarm is chased to its deadline in capped timer hops, so it does not fall foul of the ~24.8-day `setTimeout` ceiling (it fires when you asked, not ~24 days early). Zero-config in-memory by default (survives the room going idle within the process); `configureAlarm({ store, leader })` plugs a durable cluster store + leader gate so an alarm survives a restart and fires exactly once cluster-wide (the Postgres/Redis store ships in `svelte-adapter-uws-extensions`).

### Fixed

- **`live.idempotent` no longer lets one user receive another user's cached result via a shared idempotency key.** When the key comes from the client envelope (`rpc.with({ idempotencyKey })`, i.e. no `keyFrom`), two different authenticated users sending the SAME key for the same RPC under the same tenant previously collided in one cache slot, so the second caller got the first's result - a cross-user leak, since the client controls the envelope key. The cache slot is now also isolated by a non-privileged fingerprint (sha256) of the caller's authenticated user id, so each user gets their own slot structurally. Same-user idempotency is preserved (the fingerprint is a pure function of the user id, not the connection). The `keyFrom` path is unchanged (it is app-owned - encode `ctx.user` yourself for per-user, or share deliberately), and anonymous callers are unchanged (a client-random key still dedupes as before). The user id is hashed, never placed raw in a Redis / Postgres key or a log. Pre-existing cached entries cold-miss once after the upgrade and age out.

### Added

- **`live.push({ topic })` / `live.notify({ topic })` now fan out across a cluster** when a topic-broadcast coordinator is wired. The single-instance version walked only this worker's subscribers; it now prefers `platform.topicBroadcast` (the new `svelte-adapter-uws-extensions/redis/topic-broadcast` coordinator, `>= 0.6.0-next.32`) to reach every subscriber of the topic on every instance and aggregate the replies cluster-wide, into the same `{ replies, errors, count, delivered }` shape. With no coordinator wired it falls back to the single-instance fan-out exactly as before - zero-config dev is unchanged. The coordinator's local-serve handler is wired automatically the first time a topic push runs.
- **`live.push({ sessionId })` / `live.notify({ sessionId })` now route cluster-wide** when the configured `remoteRegistry` exposes `requestSession` (the extensions connection registry created with a `sessionIdentify` option does). Previously the sessionId target was single-instance even in a cluster; it now mirrors the userId path - cluster-first with a local fallback on the brief registry-offline race after a fresh open. Without a `requestSession`-capable registry it stays single-instance, unchanged.

### Notes

- `live.push({ topic })` / `live.notify({ topic })` use the topic verbatim. Unlike `ctx.publish`, these connection-less calls have no `ctx` and so do NOT auto-apply tenant scoping; a multi-tenant caller must pass an already-tenant-qualified topic (the same contract as `live.cron` publishing).

## [0.6.0-next.43] - 2026-06-26

Isolated client-envelope idempotency cache keys by the authenticated user so callers sharing an idempotency key cannot receive another user's cached response.

## [0.6.0-next.42] - 2026-06-26

Added cluster fan-out for `live.push({ topic })` and `live.notify({ topic })` through a configured topic-broadcast coordinator, with session routing support.

## [0.6.0-next.41] - 2026-06-26

### Added

- **`live.push` / `live.notify` can now target a topic: `live.push({ topic }, event, data)`.** A broadcast-with-reply: it fans a request out to every subscriber of the topic (via the adapter's `platform.requestTopic`) and aggregates the replies into `{ replies, errors, count, delivered }` - partial success, so a subscriber that times out or errors lands in `errors` and never fails the whole call. `live.notify({ topic }, ...)` is the fire-and-forget broadcast. A target must still name exactly one of `userId` / `sessionId` / `topic` (naming zero, or more than one, throws `VALIDATION`). Single-instance today (walks this worker's subscribers); the cross-instance topic broadcast is a separate extensions primitive. Needs `svelte-adapter-uws >= 0.6.0-next.39` for `platform.requestTopic`; on an older adapter `live.push({ topic })` throws a clear `VALIDATION` error and `live.notify({ topic })` dev-warns and no-ops.

## [0.6.0-next.40] - 2026-06-26

### Changed

- **The webhook dead-letter store interface is now awaited end-to-end**, so a durable CLUSTER store (Redis / Postgres) with async methods can be wired via `configureWebhooks({ deadLetter })`, not just the default in-memory store. Capture (`store.add`), `replayDeadLetter`, and the admin `/dlq` commands all tolerate both a synchronous (in-memory) and an asynchronous (cluster) store; a rejected async `add` is swallowed so dead-letter capture can never break the (best-effort) webhook path. Pairs with `svelte-adapter-uws-extensions` `./redis/dead-letter` (>= 0.6.0-next.30). No behaviour change for the in-memory store.

## [0.6.0-next.39] - 2026-06-26

### Added

- **Dead-letter queue for undeliverable outbound webhooks, with admin inspection + replay.** When an outbound webhook (`live.webhooks.outbound`) exhausts its retries - or is blocked by the SSRF gate, loops, etc. - the event used to be reported then dropped. With a dead-letter store configured (`realtime({ webhooks: { deadLetter: true } })` or `configureWebhooks({ deadLetter })`), the undeliverable event is now RETAINED for an operator to inspect and replay once the endpoint recovers. Off by default (a DLQ retains attacker-influenced event data); `true` uses the default bounded in-memory store, or pass a store instance for a cluster. New exports: `createDeadLetterStore()`, `configureWebhooks()`, `getDeadLetter()`, `replayDeadLetter()`. Admin commands on the `/__realtime` plane: `GET /dlq` (counts-only summary), `GET /dlq/<topic>` (records), `POST /dlq/<topic>/replay` with `{ dryRun, ids }` - a dry-run reports what would replay; a confirm re-fires each event through its original webhook and removes it on success. Replay re-runs the COMPLETE delivery path (the SSRF gate is re-applied at fire time, re-resolving and re-pinning), so a dead-lettered event can never be replayed to a now-internal or rebinding host.

## [0.6.0-next.38] - 2026-06-26

### Changed

- **The `admin(request)` handler is now mount-prefix agnostic.** It routes on the final path segment instead of a hard-coded `/__realtime/` marker, so it serves the same commands whether mounted at the adapter's default `/__realtime`, a custom `svelte-adapter-uws` `websocket.adminPath`, or a SvelteKit `+server.js` route at any path - the mount path is configured in one place (the adapter option, or your route filename), never duplicated into the handler. Backward compatible: `GET /__realtime/introspect` is unchanged. The fail-closed auth gate still runs first, and the handler is only reached on a path it was explicitly mounted on, so matching the command segment within that namespace is safe.

## [0.6.0-next.37] - 2026-06-26

### Added

- **`introspect()` now composes the adapter's transport-layer health under a `transport` key.** Alongside the dispatch snapshot (handlers, topics, push, cron, reactive, capacity), the snapshot carries `transport`: the connection count, backpressure posture, protection level, payload cap, and framework-invariant counters read from the adapter platform captured at `init`. The adapter snapshot is itself PII-free (counts and enums only, no topic names), so it is always included when available - no opt-in flag. On an older adapter without `platform.introspect`, or before `init({ platform })` has run, `transport` is `null`; a throwing platform never breaks the rest of the snapshot. Needs `svelte-adapter-uws >= 0.6.0-next.36`, which also auto-wires the reserved `/__realtime/*` route to the `admin(request)` handler so `GET /__realtime/introspect` returns the full dispatch + transport picture from one call. No dep floor bump - the feature degrades gracefully.

## [0.6.0-next.36] - 2026-06-26

### Added

- **`realtime({ admin: { requires } })`: an opt-in, fail-closed admin / observability plane.** When configured, `realtime()` returns an `admin(request)` handler - a framework-agnostic Web `Request` -> `Response` router for the reserved `/__realtime/*` path. Today `GET /__realtime/introspect` serves the {@link introspect} snapshot (with `?handlers=true` / `?topics=true` opt-ins). The route is **fail-closed**: with no `admin` configured there is no handler at all, and when configured EVERY request runs your `requires(request)` auth check before any data is gathered - only a strict `=== true` admits (a non-true return, a thrown check, or a rejected promise all deny with 403, and the snapshot is never served on a denial). Responses carry `cache-control: no-store`. Because it returns a Web `Response`, it drops straight into a SvelteKit `+server.js` route (`export const GET = ({ request }) => admin(request)`), or the adapter can wire the reserved path to it.

## [0.6.0-next.35] - 2026-06-26

### Added

- **`introspect(options?)`: a structured, PII-free snapshot of the server's live dispatch state** for admin / observability. Counts and code structure only - handler totals + a per-kind breakdown (`rpc` / `stream` / `channel` / `upload` / `binary` / `lazy`) with overlay modifier counts (`deprecated` / `rateLimited` / `idempotent` / `volatile`), active topics + total subscribers, push registry sizes (users / sessions), cron jobs + scheduler state, reactive watcher counts, capacity-map sizes, tenant count, and the metrics/admission/shutdown flags - never user identifiers or presence rosters. It is counts-only by default; opt into the detail with `introspect({ handlers: true })` (registered paths) and `introspect({ topics: true })` (the top 20 topics by subscriber count, off by default because topic names can embed ids). Pure read (no mutation), cheap (in-memory registry sizes), safe to call on a scrape interval. This is the introspection substrate the (forthcoming) auth-gated `/__realtime` admin route serves; usable standalone behind your own authorization.

## [0.6.0-next.34] - 2026-06-26

### Added

- **DevTools: a "Smooth" tab - a per-stream inspector for `live.smooth` views (multiplayer prediction + lag compensation).** For each live smoothed channel it pulls the prediction/interpolation telemetry from the adapter on each refresh tick: `predicting` vs `prediction KILLED` (window overflow), the un-acked reconciliation window (`unacked`/`windowCap`), the most recent reconciliation `divergence` and whether a correction is still `easing`, the remote-entity count, the `interp delay`, and whether the server clock is `synced`. Pull-based (the view registers a `() => channel.stats()` accessor the panel calls only while open), so a smoothed view costs nothing until the tab is opened, and nothing in production (the overlay is stripped). Needs `svelte-adapter-uws >= 0.6.0-next.35` for the channel `stats()` surface; on an older adapter the row reads "telemetry unavailable" (the view optional-chains `stats()`, so it never throws). No dep floor bump - the feature degrades gracefully.

## [0.6.0-next.33] - 2026-06-25

### Added

- **`live.push` / `live.notify` can now target a session: `live.push({ sessionId }, ...)`.** Alongside the existing `{ userId }` target, a push or notify may name a `sessionId` to reach a specific session's connection rather than "whichever device this user last opened". The session id is read off the socket by a new `sessionIdentify` hook (configure via `live.configurePush({ sessionIdentify })`, default `ws.getUserData()?.session_id ?? ws.getUserData()?.sessionId`); the userId and sessionId registries are independent, so one connection can register under both, either, or neither, and the same `pushHooks.open` / `pushHooks.close` maintain both. Session routing is resume-aware by the same last-write-wins lifecycle as userId - a reconnecting session flips the target to its live socket. A target must name exactly one of `userId` / `sessionId` (naming neither, or both, throws `VALIDATION`); `NOT_FOUND` is thrown when no connection is registered for the sessionId. Session routing is single-instance (the cluster `remoteRegistry` is userId-keyed); a session-keyed cluster registry is a separate extensions primitive.

## [0.6.0-next.32] - 2026-06-25

### Added

- **Deterministic-netcode simulation: `svelte-realtime/sim` now exports `runSmoothSim`, `replaySmoothSim`, and `runSmoothSimSwarm` for the server-rewind lag compensation.** A seeded, latency-varying shot stream resolved against a moving board reproduces every hit - target, distance, rewind instant, impact point - bit for bit under the same seed; a divergence between two passes is a real determinism bug. The swarm runs thousands of randomized worlds and reports `{ summary, runs }` in the same shape as the other sims (`runLiveSimSwarm` / `runSimSwarm`), so a CI sweep or a status board can assert "N seeds, 0 violations". It drives the real resolution path - the reach measurement, the favor-shooter clamp, the candidate gate, the rewound narrowphase, the nearest-first `onHit` - over the real history ring, monotonic clock, interest relevancy, and round-trip tracker, so nothing is re-implemented. `faultMode` widens the shot lag past the reach and teleports a target into the rewindable window, exercising the reach clamp, the over-window fallback, and the ring's teleport guard. Per-shot domain invariants (bounded reach, no future or out-of-window rewind, a real `[0,1]` ray fraction) are checked inline; `checkRatio` re-runs a fraction of seeds for the two-pass determinism gate.

## [0.6.0-next.31] - 2026-06-25

### Fixed

- **`live.idempotent` now rejects a key reused with a different request payload instead of silently returning the first call's cached result.** A genuine idempotent retry must carry the same body, so the framework fingerprints the request args (a canonical, key-order-insensitive hash) and, on a mismatch for the same key, throws `LiveError('IDEMPOTENCY_KEY_REUSED')` rather than answering the second request with the first one's value. Same-key/same-payload calls are unchanged, and a payload whose args cannot be serialized simply skips the check. The fingerprint rides an opaque value envelope that is unwrapped before it reaches the caller, so it works through any store (the default in-process map or the extensions Redis/Postgres store); cached entries written before this release lack the envelope and are treated as legacy (the check is skipped for them and they age out within their TTL). Note: the envelope adds a few dozen bytes, so a result that sat exactly at a store's `maxResultBytes` limit may need a slightly higher cap.

## [0.6.0-next.30] - 2026-06-25

### Added

- **`live.deprecate(fn, options)`: mark a live function (RPC, stream, or channel) as deprecated.** Additive - wrap any registered handler (`live.deprecate(live.stream(init), { use: 'newFeed' })`) and the marker composes with the handler's other markers. The server attaches a one-shot `deprecation` signal to the first response each connection receives for the deprecated path, and the client surfaces it as a single dev-mode `console.warn` naming the path plus the optional `message` (what changed), `since` (version it was deprecated in), `use` (the replacement path), and `removeBy` (removal target). Negligible cost - one small field, sent once per connection per path, with the warning itself dev-only on the client; fire-and-forget calls never consume the one-shot. The marker composes with the handler's other markers in any wrap order. All option fields are optional. (Not wired for `live.upload` handlers.)

## [0.6.0-next.29] - 2026-06-25

### Added

- **Graceful shutdown: `realtime()` now returns a `shutdown` hook, and `onShutdown(handler, { drainMs })` is exported.** On `SIGTERM` the adapter calls the hook before it closes the listen socket and flushes the open WebSockets, so a rolling deploy drains cleanly. The server stops accepting new RPC, SSR `load()`, upload, and cron work (each rejected with an `UNAVAILABLE` code), waits up to `drainMs` (default 5000) for in-flight work to settle, then runs your registered `onShutdown` handlers in order - a throwing handler is logged and never aborts the rest, and `onShutdown` returns an unregister function. Use it for teardown the framework should time, such as releasing a leader lease or deactivating a cluster bus: `onShutdown(async () => { await leader.stop(); }, { drainMs: 3000 })`. Zero-config: even with no handler registered you get the in-flight drain for free. Re-export the hook for it to run - `export const { open, close, message, init, shutdown } = realtime()` - and keep `drainMs` under the adapter's `SHUTDOWN_TIMEOUT` (default 30s).

## [0.6.0-next.28] - 2026-06-24

### Fixed

- **Docs: corrected 6 README examples that threw or matched a non-canonical `UNAUTHORIZED` error code.** The framework emits `UNAUTHENTICATED` for a missing user (it never emits `UNAUTHORIZED`), so those examples - including a client `err.code === 'UNAUTHORIZED'` branch that could never match - taught a code that does not exist. Now `UNAUTHENTICATED` throughout. No API or runtime change.

## [0.6.0-next.27] - 2026-06-24

### Fixed

- **`live.stream({ invalidateOn })` is now typed.** The `invalidateOn` option (topic pattern(s) whose publishes re-run the loader and broadcast a `refreshed` event) has worked and been documented since it shipped, but was missing from the `StreamOptions` type - so a TypeScript app got a type error on a valid config. Added `invalidateOn?: string | string[]` to the interface. No runtime change.
- **The generated `.load()` stub now types its `fallback` and `onError` options.** A `$live` export's `.load(platform, { fallback, onError })` (partial-SSR degradation) worked at runtime and was documented, but the generated `.load()` type declared only `{ args, user }` - so TypeScript rejected `fallback` / `onError`. The codegen now emits them on every generated `.load()` signature (stream / channel / derived / aggregate / flag). No runtime change.

## [0.6.0-next.26] - 2026-06-23

### Fixed

- **`live.stream({ coalesceBy })` now delivers cross-instance in a cluster.** A coalesced publish previously fanned out only to subscribers on the publishing instance (the per-key latest-value-wins path never entered the cluster relay), so behind a load balancer a subscriber on another instance silently missed coalesced updates - the exact multi-instance case coalesceBy is meant for (prices, cursors, presence). The coalesce path now also relays a coalesced frame (when the pubsub extension is wrapped in) that every other instance re-coalesces onto its own subscribers, latest-value-wins preserved. Single-instance / no-extension behavior is byte-identical (no relay path). The cluster leg needs `svelte-adapter-uws-extensions >= 0.6.0-next.24`.

## [0.6.0-next.25] - 2026-06-23

### Added

- **`createSharedRandom` is now re-exported from `svelte-realtime` (server) and `svelte-realtime/client` (browser).** The deterministic reseedable generator `live.smooth`'s `apply` receives as `ctx.rng` (`{ reseed(seed), float(), u32() }`) is now reachable directly, so app/game code can draw the same reproducible randomness outside `apply` - world generation, spawns, deterministic tests - by reseeding from a stable id (a command id, an entity id, a world seed). Single-sourced from the adapter's `plugins/smooth/random` subpath (no duplicate generator). Requires `svelte-adapter-uws >= 0.6.0-next.31`.
- **`svelte-realtime/sim`: a deterministic simulation harness for the `live.X` dispatch (`runLiveSim`, `replayLiveSim`, `runLiveSimSwarm`).** Drives the real register -> RPC -> stream publish/subscribe path in-process over the `svelte-realtime/testing` harness under a seeded clock + RNG, so a seed reproduces a run bit-for-bit. It checks RPC-result correctness and stream convergence (every subscriber of a topic receives the identical event sequence - a divergence is a real fan-out bug; the chaos drop is all-or-nothing, so convergence holds under it). `runLiveSimSwarm` sweeps a seed range with a `faultMode` knob (off/on/random, layering a chaos drop), a `checkRatio` determinism re-check, and an 8-hex structural fingerprint per run - mirroring the adapter and extensions swarm runners. Self-contained: builds on the published testing harness, no new dependency.
- **`live.smooth({ hitTest: { defenderAllowance } })`: an opt-in, off-by-default grace for a defender who broke line of sight in flight.** Server-rewind lag compensation favors the shooter within the `maxRewindMs` cap; `defenderAllowance` leans further toward the holder for the case that stings most - getting shot after reaching cover. You supply `{ exposure(shooterState, targetState), allowanceMs }`: `exposure` is your occlusion test (the framework has positions, not line of sight), and a candidate the shooter could see at the rewind instant but that is occluded by `min(now, rewindAt + allowanceMs)` - it reached cover within the window - is dropped from that shot and cannot be hit. It is **strictly subtractive**: it can only ever turn a hit into a miss, never the reverse, so it can never help a shooter no matter how your occlusion relates to the shot ray; a throwing `exposure` fails safe to no grace; and it only ever relaxes the cap toward the present, never past it. Default off and byte-identical when unset. No new peer-dep - it rides the existing `hitTest` shoot path (which needs `svelte-adapter-uws >= 0.6.0-next.29`).
- **Multi-tenancy: `realtime({ tenant })` auto-scopes every topic and key by a server-trusted tenant id.** Configure one resolver - `realtime({ tenant: (user) => user.orgId ?? null })` - and the framework derives `ctx.tenantId` for each connection from the authenticated user (never read off the wire) and isolates every realtime surface, so two tenants can never share a stream, presence roster, cursor channel, room enumeration, smoothed entity, CRDT document, lag-compensation history, idempotency slot, lock, or rate-limit bucket. You write your handlers exactly as before: `ctx.publish('orders', ...)` from a tenant-A connection lands on tenant A's wire namespace and a tenant-B subscriber never sees it. `ctx.tenant(otherId).publish(...)` is the explicit cross-tenant escape for an admin / system handler, and `live.tenant(id, config)` is a server-side handle for code outside a request handler (it validates the id, records an opt-in per-tenant config carrier for the cluster quota / metrics slices, and publishes into the tenant's scope). Strictly opt-in and zero-cost: with no resolver every scoping helper is a single null-check and the single-tenant path is byte-identical to before. Tenant ids are validated to `[a-zA-Z0-9_-]` (at most 64 chars) at the trust boundary. A few surfaces have no per-connection tenant and are NOT auto-scoped - encode the tenant yourself: `live.cron` (no connection), static `live.derived` / `live.effect` / `live.aggregate` (use a dynamic `live.derived((tenantId) => ['orders:' + tenantId], ...)` for per-tenant reactivity), and `ctx.signal` (point-to-point by user id - use globally-unique user ids). See the README "Multi-tenancy" section.

## [0.6.0-next.24] - 2026-06-22

### Added

- **`<export>.rooms()` now aggregates active rooms across the whole cluster.** When `platform.redis` is wired (the same client presence uses), a room type's enumeration spans every instance: the first client to subscribe to a topic on any instance opens the room in the lobby, `count` is the live subscriber total summed across the cluster, and the room closes only when its last subscriber leaves anywhere. A lobby viewer connected to one instance sees the rooms open on all of them - the snapshot is a cluster-wide roster (a Redis hash, one per room export) and the live `created`/`updated`/`deleted` deltas ride the publish bus to every instance, so a lobby browser works behind a load balancer. `meta(args)` is resolved once per open by the instance that opens the room (cluster-wide, not per instance) and crosses the wire as JSON, so it must be a pure, JSON-serializable function of the room args. The roster is best-effort and eventually consistent (the right model for a discovery view, matching cluster presence): a Redis blip fails closed and is reconciled on the next subscribe/unsubscribe, and the TTL is refreshed on that activity so a dead instance cannot leak a phantom count while a room with no membership change for the whole window expires and reappears on its next change. Single-instance and zero-config (no `platform.redis`) behavior is byte-identical to before - the in-memory registry path is unchanged. Needs no `svelte-adapter-uws-extensions` change: the existing publish bus already fans the deltas cluster-wide.

## [0.6.0-next.23] - 2026-06-22

### Added

- **`live.room({ meta })` + `<export>.rooms()`: a lobby browser for a room type.** Opt a room into enumeration with a `meta(args)` function (or `enumerable: true` for a count-only list) and the generated export gains a `rooms()` view - a snapshot-then-stream reactive `Map` of the room type's ACTIVE rooms, each `{ args, count, meta }`. A room is "active" while it has a subscriber: the first client to subscribe to a topic opens it in the enumeration, the last to leave closes it, and `count` tracks the live subscriber count between. `meta(args)` is resolved once when a room opens (frozen; a throw never blocks the room - it appears with an empty meta) and is the room's display card (name, map, player cap). `lobby.rooms` is keyed by the room args (the single arg when the room takes one, else the joined args); `lobby.list()` is a one-shot snapshot array without a live subscription, for a server load. Off by default and byte-identical to a plain room when neither `meta` nor `enumerable` is set - the registry and the enumeration stream exist only when you opt in. Single-instance in this release (it lists the rooms active on the connected instance); cluster-wide aggregation over the Redis roster is an additive follow-up.

## [0.6.0-next.22] - 2026-06-22

### Added

- **`live.smooth({ hitTest })` now resolves a shot fired from any cluster instance, not just the topic owner.** Previously a `view.shoot(cmd)` from a client connected to a non-owning instance was inert (the authoritative rewind ring lives only on the instance that ticks the topic). Now the instance the shooter is connected to (the edge) measures the shot's latency and forwards it to the owner, which resolves it against its ring and broadcasts the hit back - so lag-compensated shooting works behind a load balancer. Latency is measured AT THE EDGE and only bounded durations are forwarded (a reach window width and a rewind age), never an absolute timestamp: the edge reconstructs the owner's clock from the server stamps it already relays, so the owner rebuilds the rewind on its own ring axis without folding the inter-instance hop into the window (which would hand the shooter free reach-back). A slow hop only ever shrinks the effective window (favor the defender); a replayed shot is dropped at the edge before it forwards. Needs `svelte-adapter-uws-extensions >= 0.6.0-next.21` for the coordinator's `relayShoot` / `onShoot`; without it, or single-instance, the behavior is unchanged - a non-owner's shot stays inert as before and the owner / single-instance path is byte-identical. Off by default and gated end to end on `hitTest`.

## [0.6.0-next.21] - 2026-06-21

### Fixed

- **A lag-compensated shot now accounts for how far in the past each shooter actually renders, so a sparsely-served shooter's honest shots are not dropped.** `live.smooth({ hitTest })` bounds a shot's rewind by `reach = measured uplink + interpolation delay`. The interpolation-delay term was a flat guess (twice the tick interval), but a client renders remote entities behind the present by an amount that tracks how often it RECEIVES frames - and a shooter whose neighbours are throttled by area-of-interest level-of-detail, or who sits in a quiet region, receives frames less often and so renders further in the past. The flat guess under-estimated that and clamped such a shooter's shots short of where it actually saw the target (an honest miss). The server now measures each shooter's own send cadence - the same interval the client measures to set its render delay - and derives the interpolation-delay term from it, so the reach matches the shooter's real render delay. Both legs of the rewind bound are now server-measured (uplink from acknowledgement round trips, interpolation from the send cadence), so neither can be forged: a densely-served low-latency shooter stays tight and cannot borrow a laggy player's budget, while a sparsely-served one gets the wider reach it genuinely needs. The estimate rises at once and falls only as fast as the client lowers its own render delay, so a target re-densifying into view does not drop honest shots during the transition. Off by default and byte-identical when `hitTest` is off.

### Added

- **`live.smooth({ hitTest: { detectionHook } })`: an opt-in per-shot anti-cheat signal.** When set, the framework calls `detectionHook({ identity, minUplink, maxUplink, reach, interpDelay, divergence })` once per resolved shot. The discriminating lag-switch tell is the `divergence` between the un-inflatable measured latency floor (`minUplink`) and the reach-driving recent maximum (`maxUplink`), plus an abrupt floor jump the consumer derives from the `minUplink` series - not the raw window-clamp rate, since honest jittery, mobile, or reconnecting players clamp routinely and must not be punished. This subsystem only emits the signal; the detection action (flag, kick, shadow) belongs to your own module. Off by default; a hook that throws never affects the shot.
- **Public TypeScript types and README docs for `live.smooth({ hitTest })` and `view.shoot()`.** The server-rewind lag-compensation surface that landed across earlier releases is now documented (a "Hit detection" section under Smoothed entities) and fully typed: `SmoothConfig` exposes `interest` and `hitTest` (new `SmoothInterestConfig`, `SmoothHitTestConfig`, `SmoothShotCtx`, `SmoothHitTarget`, and `SmoothPoint` interfaces) and `SmoothEntity.shoot(cmd)` is now on the client view type. No runtime behavior change - it makes the existing surface discoverable and type-checked. The README also documents the coordinate-space contract: `hitTest.position` defaults to `interest.position`, and a custom position in a different space falls back to receipt-time candidate membership.

## [0.6.0-next.20] - 2026-06-21

### Fixed

- **A server wall-clock step backward no longer corrupts lag-compensated shots.** `live.smooth({ hitTest })` records a position-history ring every tick and rewinds shots against it. The ring was keyed on the wall clock, so an NTP correction or a VM live-migration that resumes with an earlier clock could feed it a timestamp older than its newest record - which the forward-only discontinuity guard does not catch, since it watches for a forward gap rather than a backstep - and a rewind spanning the step then resolved against a garbage interpolation. The ring is now keyed on a monotonic axis derived from the wall clock: forward time passes through unchanged, so normal operation is byte-identical, and a backstep is absorbed so the axis never moves backward. The shot handler rewinds and runs its replay defense on that same axis, mapping the client's render-time across the step by the absorbed offset, so honest shots are not mistaken for replays and dropped while the client re-syncs to the stepped clock. Off by default and byte-identical when `hitTest` is off.

## [0.6.0-next.19] - 2026-06-21

### Fixed

- **A lag-compensated shot now decides which targets were hittable at the instant the shooter fired, not at the instant the shot arrived.** `live.smooth({ hitTest })` rewinds each candidate to the shooter's render-time, but it previously drew the candidate SET from the shooter's area-of-interest membership at receipt - a moment later. Two errors followed when a target crossed the area-of-interest boundary during the shot's brief flight: a target that drifted OUT was dropped though the shooter had it on screen when firing (a hit the player earned, silently missed), and a target that drifted IN only after the shot was fired could be struck though it was never on the shooter's screen then. Membership is now evaluated geometrically at the rewind instant - a target is a candidate only if it was within the shooter's interest radius when fired, measured from the same rewound history the hit test already uses - so both the missed hit and the over-permissive hit are corrected, with no extra per-entity memory. You still cannot hit what was never replicated to you; the gate is just evaluated at the right time. Off by default and byte-identical when `hitTest` is off.

## [0.6.0-next.18] - 2026-06-21

### Fixed

- **A lag-compensated shot can no longer register a "phantom" hit between a dead and a respawned entity.** The rewind history records a position every tick; when an entity dies (or is removed and respawns, often reusing its key) its history has a gap across the dead interval. A rewind landing in that gap previously interpolated a position along the straight line from the corpse to the respawn point - somewhere the entity never was - and could resolve a hit there. The ring now marks any record that resumes after a gap (more than ~2 ticks) as a discontinuity, and a rewind whose bracketing pair spans it misses. Always on and distance-independent, so it covers the respawn case the optional `hitTest.teleportThreshold` distance guard (off by default) does not. Off-path unchanged.

## [0.6.0-next.17] - 2026-06-21

### Changed

- **`live.smooth({ hitTest })` now bounds each shot's rewind to the shooter's server-measured latency, and defaults to a competitive rewind window.** Previously a shot rewound to the client's proposed render-time clamped only to a flat `maxRewindMs`. The server now derives a per-connection rewind window from latency it measures itself: the client echoes a server-authored stamp on the shot (`ackT`, requires `svelte-adapter-uws >= 0.6.0-next.29`), the server computes the round trip as `now - ackT` (both ends server wall times), and tracks the recent maximum (the favor-the-shooter reach, so a latency spike never clamps an honest hit) and minimum (an un-inflatable floor). The shot's render-time is the proposal of WHERE in time to rewind; the server bounds HOW WIDE the window may be - a client can inflate its measured latency only by genuinely lagging (which costs responsiveness), never fake a lower one, so a low-latency shooter can no longer borrow a laggy player's rewind budget. A replayed render-time (a captured shot resent to re-resolve an old enemy lineup) is rejected: render-time only advances per connection. **The `maxRewindMs` default changes from 1000ms to 100ms** - competitive and defender-friendly, suited to a ~60Hz topic: it fully compensates good connections (uplink plus the interpolation delay) while bounding the "shot around the corner" the defender eats to about one body-width at fast-game speeds. Raise it to favor the shooter or to support a high-ping community; keep it at or above one interpolation delay (~`2 x tickMs`). Off by default and byte-identical when `hitTest` is off; without the adapter `ackT` echo it degrades to the flat `maxRewindMs` clamp.

## [0.6.0-next.16] - 2026-06-21

### Added

- **`live.smooth({ hitTest })`: server-rewind lag compensation - a shot hits where the shooter saw the target, not where it has since moved.** Declare a `hitTest` on a smoothed topic and the framework resolves shots authoritatively against the rewound world: when a client calls `view.shoot(cmd)`, the server rewinds every candidate entity to the instant the shooter rendered it (the client's synced-clock render-time, clamped to a `maxRewindMs` window), tests the shot against those historical positions, and applies the result - removing the "I hit them on my screen but missed" that latency causes, without a bit-exact cross-host determinism contract. The declarative path owns broadphase plus narrowphase: give a `hitbox` (`{ shape:'circle', radius }` or `{ shape:'aabb', w, h }`) and a `shot` (`{ type:'ray', origin, dir, maxDist }`) and the framework emits a structured hit; or supply a `resolve(shot, target, ctx)` for a custom narrowphase (the rewound `target.state` carries the time-correct stance, so a crouch hitbox is honored) while the framework still owns the rewind and the candidate gate. `onHit(ctx, target, info)` runs nearest-first (penetration off unless you return without `{ stop: true }`); inside it `ctx.applyTo(victimKey, cmd)` applies an authoritative cross-entity mutation (a hit dropping the victim's health - a server-initiated, non-acknowledged update the victim still receives, so its own prediction is undisturbed) and `ctx.emitEvent(type, data, opts)` signals the hit on the existing `view.onEvent` channel. The candidate set is the area-of-interest relevancy (so `hitTest` requires `interest`): you cannot rewind or hit an entity that was never replicated to the shooter, and the set is server-computed - a client cannot widen it. The rewind never extrapolates and aborts for an entity whose path straddles a teleport (a respawn never resolves a shot against the post-warp position); a hostile or out-of-window render-time fails safe to the current position. The client's `view.shoot(cmd)` is fire-and-forget and bypasses the prediction ring; the hit arrives as a discrete `view.onEvent`. **Off by default and gated end to end on `hitTest`**, so the broadcast hot path and the wire are byte-identical when it is off. Single-instance and on a cluster topic's owning instance today (a non-owner shooter's shot is inert until the cross-instance forward lands). Requires `svelte-adapter-uws >= 0.6.0-next.28`.

## [0.6.0-next.15] - 2026-06-21

### Changed

- **Internal: the server-side lag-compensation foundation for `live.smooth()` (off by default, no public surface yet).** Groundwork for resolving a shot against where a target actually was on the shooter's screen, rather than where it has since moved to. A per-entity position-history ring records each entity's authoritative position every tick (extracted scalar coordinates plus a snap-to-previous state reference, so a rewind reads the time-correct stance while the framework only ever interpolates position); a rewind read bracket-interpolates between the two surrounding records, never extrapolates, fails safe to the current position outside its window, and aborts for an entity whose path straddles a teleport (a respawn must never resolve a shot against the post-warp position). The candidate set for a rewind is gated by the existing area-of-interest relevancy - you cannot rewind or hit an entity that was never replicated to you - so the security boundary is the same set that already governs delivery. The ring is fed each authoritative tick and dropped at every entity-removal site, and is entirely inert unless a topic opts in: the broadcast hot path and the wire are byte-identical when it is off. The public hit-resolution surface builds on this in a later release.

## [0.6.0-next.14] - 2026-06-20

*Not published to npm; superseded before release.*

### Added

- **`view.reportCenter(x, y)` / `view.clearCenter()`: a free-cam override for area-of-interest culling.** A `live.smooth({ interest })` topic culls each subscriber around its own entity by default. That is right for a player driving an avatar, wrong for a spectator or a free-cam whose view is somewhere else entirely - centred on its idle entity, such a viewer would be delivered only its own quiet corner instead of the action it is watching. Call `view.reportCenter(x, y)` to point culling at where the camera actually looks (in the topic's position units); the server measures relevance from there until `view.clearCenter()` reverts to the own-entity default. Report it when the camera moves, not every frame - an unchanged center is dropped client-side, and the report rides a volatile send (a lost one is corrected by the next). A reported center takes effect even on a still board (the relevancy pass re-runs on the report, not only on entity motion), so panning across a paused scene reveals what is there. Inert on a topic declared without `interest`. Single-instance and on a cluster topic's owning instance today; a center reported to a non-owning instance is stored but dormant until the cross-instance cull lands (the subscriber keeps its safe whole-relay delivery meanwhile). Realtime-only - no adapter or extensions change.

## [0.6.0-next.13] - 2026-06-20

*Not published to npm; superseded before release.*

### Added

- **`live.smooth({ interest })`: area-of-interest culling for an uncapped lobby.** A smoothed topic broadcasts every entity's motion to every subscriber - fine for a 32-player room, ruinous for a lobby of thousands where each client only ever sees its own neighbourhood. Opt into `interest` and the authoritative tick runs a per-subscriber relevancy pass before publishing, so each subscriber is delivered only the entities inside its area of interest instead of the whole board. The two required keys are `interest.radius` (the cull radius, in your position units) and `interest.position(state) => ({x,y}) | null` (where an entity is; `null` means always-visible, like a flag or an objective); the area-of-interest centre is the subscriber's own entity by default, so a player-centric game needs no extra wiring. Optional `interest.lod` is an ascending list of `{ within, rate }` level-of-detail bands - near entities update every tick, fringe entities at a throttled, id-staggered cadence (send every `rate` ticks) so distant motion fades rather than pops, with a small hysteresis margin on the band edges so an entity hovering on a ring does not flicker; an entity entering range, or crossing into a nearer band, is always delivered at once (never a perceptible omission). The relevancy is a delivery preference, never an authorization boundary - the `guard` stays the separate auth layer - and the safety polarity is to over-deliver: a subscriber with no resolvable centre (no own entity and no reported override) is delivered the whole board. **Off by default**, and gated end to end on `interest != null`, so the broadcast-all hot path is byte-identical when interest is off (a benchmark puts the gate overhead within measurement noise, well under 1%). At arena scale (48 entities) the cull delivers roughly 90% less per client, and the saving grows with the population because each client's delivery stays a bounded neighbourhood. Works single-instance and across a Redis-backed cluster: a topic's owner culls its own local subscribers against the full cluster-wide catalog, so a local player still sees nearby remote players. Self-contained - no new adapter or extensions version is required. _Current limits (refinements to follow): the area-of-interest centre is the own-entity position only (the optional spectator / free-cam `smooth-center` override frame is not wired yet), and in a multi-instance cluster a subscriber connected to a non-owning instance is delivered every relayed update (over-delivered, never under-delivered) until the cross-instance fine cull lands._

## [0.6.0-next.12] - 2026-06-20

### Added

- **`live.smooth({ snapshot: true })`: warm-handoff recovery across a cluster failover.** By default a clustered `live.smooth` topic recovers from an owner crash the way a single-instance restart does - the new owner starts a fresh authority and every entity resets to its declared `initial`, which for a game entity means snapping back to spawn. Opt into `snapshot: true` and the topic owner debounce-persists its state (the entity catalog) to Redis while it ticks; when a sibling takes over after the owner dies, it seeds each entity from that snapshot the moment the entity's own client re-syncs, so players resume where they were instead of teleporting. Seeding is lazy by design: a recovered state is applied only when its real client re-binds, so a client that never returns never enters the new authority and nothing leaks. Tune the persistence cadence with `snapshotDebounceMs` (default 1000 - at most that much state is lost on an abrupt crash) and the snapshot's lifetime with the coordinator's `snapshotTtlMs`. Cluster-only (it needs `platform.smooth`) and **off by default**, so the single-instance and default cluster paths stay byte-identical. A rapid second failover before clients finish reconnecting still recovers every entity - the new owner re-persists not-yet-rebound states alongside the live ones - while a client absent past a reconnect grace (~30s) is treated as departed and its entity resets to `initial`. Requires `svelte-adapter-uws-extensions >= 0.6.0-next.20` for the coordinator's `writeSnapshot` / `readSnapshot`.

## [0.6.0-next.11] - 2026-06-20

### Added

- **`live.smooth()` entities now work across a Redis-backed cluster.** Until now smoothed entities were single-instance: behind a load balancer the clients of one topic land on different instances, each runs its own authority, and the same command double-applies while one-shot events double-fire (the [0.6.0-next.10] event-channel note flagged this as the required follow-up). Wire `platform.smooth = createSmoothCluster(redisClient)` from `svelte-adapter-uws-extensions/redis/smooth` and the smoothed-entity layer detects it and routes through it automatically - no application change beyond the one wiring line, and the public surface (`live.smooth()`, the client store, `view.onEvent`) is identical. The model is single-owner-per-topic, because the authority's `apply` step is order-dependent and not idempotent (a converge-everywhere replica like documents would double-apply): exactly one instance holds a per-topic Redis lease and ticks that topic's authority; the other instances forward their clients' command batches to it (one envelope, already-acknowledged ids dropped on arrival) and re-broadcast its updates, acknowledgements, and events to their own local subscribers. Acknowledgements route back to the one instance the commanding client is on; one-shot events carry a per-topic sequence so a redelivered or ownership-overlap-duplicated event is dropped, so cross-instance events now fire exactly once (closing the next.10 cluster gap). On owner death the lease expires, another instance acquires a fresh authority, and clients re-sync - the same recovery a single-instance restart already triggers. Without `platform.smooth` the layer runs single-instance exactly as before (byte-identical wire and lifecycle). Wire it for any multi-instance deployment of smoothed entities. Requires `svelte-adapter-uws-extensions >= 0.6.0-next.19` for the `createSmoothCluster` coordinator.

## [0.6.0-next.10] - 2026-06-19

### Added

- **`view.onEvent` and `ctx.emitEvent`: discrete one-shot events on `live.smooth()` entities.** Smoothing reconciles continuous state, but a muzzle flash, a hit, or a pickup is a fire-once effect, not a position - replaying it as the prediction window reconciles would draw it N times, and broadcasting it back to the owner would draw it twice. The new event channel rides the existing `live.smooth()` surface (no new export, no new `live.*` family): the shared `apply` calls `ctx.emitEvent(type, data, opts?)`, and the component subscribes with `const off = view.onEvent((e) => ...)`. The owner draws the event optimistically the frame its command is issued (`origin:'local'`), suppressed on every reconciliation replay by the same `ctx.firstTime` gate that guards other side effects; the authority broadcasts it author-excluded (it reuses the same `excludeWs` discipline the commanded-update broadcast already uses) so other clients receive it (`origin:'server'`) while the owner never double-draws its own. The optimistic and authoritative copies of one event carry the same `<commandId>:<ordinal>` correlation key, minted identically on both sides, so a handler that receives both can match them. Two `opts` escape hatches: `{ toAuthor: true }` clears author-exclusion (the owner must also receive the authoritative copy - a hit it took), and `{ global: true }` likewise reaches the author (and, once interest culling lands, routes to the base topic). `view.onEvent` returns an unsubscribe and the view fans out one channel consumer to every subscriber; events are not buffered, so subscribe before the first command. The wire is the JSON envelope, additive over the existing `smooth.protocol:1` (a binary event op is a later step), and the SSR view exposes an inert `onEvent` no-op so isomorphic components do not crash. Requires `svelte-adapter-uws >= 0.6.0-next.26`. **Cluster note:** the built-in worker relay carries events cross-worker for free (author-exclusion is instance-local; the relay still fires once), but a Redis-backed multi-instance cluster needs the matching extensions mirror (a required follow-up) before events cross instances.

### Changed

- **BREAKING: the test-authoring subpaths are renamed.** `svelte-realtime/test` is now `svelte-realtime/testing`, and `svelte-realtime/test-client` is now `svelte-realtime/testing/client`. The exported helpers (`createTestEnv`, `createTestContext`, `expectGuardRejects`, `subscribeAt`) are unchanged - only the import specifiers move, disambiguating the framework test helpers from a test runner global `test`. See MIGRATION.md.
- **Internal: all package source moved under `src/`.** Every entry module (`server`, `client`, `vite`, `devtools`, `hooks`, the `client-*` runes, `cli`, the test helpers) and the `shared/` helpers now live under `src/`; the repository root holds only package metadata, docs, and config. The package `exports` map repoints transparently, so every import specifier (`svelte-realtime`, `svelte-realtime/server`, `/client`, `/vite`, `/doc`, `/smooth`, `/multiplayer`, `/devtools`, `/hooks`) is unchanged - a physical relocation only, with no public API change. The determinism guard now ratchets the entire `src/` tree, so any source extracted into new modules is checked automatically.
- **Internal: the server entry is broken into focused modules under `src/server/`.** The error type, validators, runtime fallbacks, shared dev flag, cross-module state, outbound-webhook SSRF/delivery, identity, admission, idempotency, metrics, presence, replay routing, publish helpers, history compensation, the cron parser, the bus/context/reactive core, push notifications, rate limiting, the document and smoothed-entity subsystems, the binary upload pump, the RPC dispatch path, deferred (lazy) registration, dev-mode warnings, the cron scheduling engine, and the `live.X` registration families (feature flags, derived streams, effects, and incremental aggregates; collaborative rooms; multiplayer; the stream circuit breaker; and inbound/outbound webhooks) each now live in their own file. `server.js` retains the `live()` factory, `live.stream`, the thin marker wrappers (`live.channel`/`binary`/`upload`/`middleware`/`access`/`public`/`volatile`/`validated`/`cron`/`gate`/`scoped`), the registry shims, the single subscription-bookkeeping site, lifecycle (`close`/`unsubscribe`), `publish`/`realtime`, the HMR seam, and the wiring that installs the modules - and re-exports the same public surface, so the exported names are byte-identical and there is no API change.

## [0.6.0-next.9] - 2026-06-13

### Added

- **`live.doc()` / `live.map()` / `live.array()`: conflict-free shared documents.** Today `live.stream` is last-writer-wins broadcast: a publish replaces, it does not merge - right for chat, wrong for a shared document where two people edit at once. The new document family adds merge-by-construction shared state: every client holds a local replica, so reads never await the network and the page renders offline; every write applies immediately - `board.map(id).set(key, value)` returns synchronously, the template re-renders against the just-written value in the same tick, and there is no pending state, no optimistic-then-confirmed dance, no rollback; and concurrent edits from any number of peers converge to the same value on every replica without a transform step. Server-side, a declaration looks like any other live export - `export const board = live.doc({ topic, guard, persist })` - and the component constructs its reactive store from the same import: `board.doc(id)` returns named containers (`.map(name)` / `.array(name)` / `.text(name)` - keyed, ordered, and character-level collaborative text over one shared update stream), while `live.map` / `live.array` are the single-container sugar whose store IS the container. Reads are rune-backed and granular (a write to one map key invalidates only readers of that key); multiple components mounting the same document share one replica through a reference-counted cache. Reconnects and offline sessions reconcile through one idempotent state-vector exchange - the server sends exactly what the client lacks, the client uploads exactly what the server lacks - so the local replica IS the offline queue and recovery is independent of how long the client was away; a detected gap (any lost frame, any cause) self-heals through the same exchange. The guard resolves to a per-document `{read, write, comment}` access record: return a boolean and it widens to all three rights, return a partial record and missing rights are false (`{read: true}` is a viewer), and the record is cached per connection per document at sync time - every inbound update is checked against it server-side, a downgrade applies at the next sync, and read-only mounts surface `readOnly` so the UI disables inputs up front (their mutators throw rather than silently fork). The `comment` right is carried in full for the coming rich-text marks surface; granting it changes nothing yet. Durable persistence is two hooks (`persist.load` / `persist.store` - your database calls) on a framework-owned schedule: debounced after the last edit, forced under sustained editing, compacted every N updates, and flushed once when the last subscriber leaves - with concurrent cold joins coalesced onto one load. A failing sync folds into the shared `health` store as `'degraded'` until one succeeds. Updates ride a new reliable no-reply send (`rpc.send(...)`) rather than the volatile tier - a dropped edit would desync the document where a buffered one merely arrives late - and document frames negotiate the binary wire per connection (`crdt.protocol:1`), degrading transparently to JSON envelopes. New `svelte-realtime/doc` subpath (Svelte 5 rune classes `DocHandle` / `DocMap` / `DocList` / `DocText`); requires `svelte-adapter-uws >= 0.6.0-next.25` (an older adapter fails the first use with an actionable version message, never a resolution crash). Documents survive dev-server hot reloads with their unsaved edits intact. **Cluster-aware:** wire `platform.crdt = createCrdtCluster(redisClient)` from `svelte-adapter-uws-extensions/redis/crdt` and the document layer detects it and routes through it automatically - every instance's replica converges via relay, snapshots persist single-writer per topic, and a cold-joining instance pulls the latest from a live peer; without it, documents run single-instance (correct on one process, divergent across a load-balanced cluster - so wire the coordinator for any multi-instance deployment).
- **`.send(...)` on RPC callables: a reliable no-reply send.** The same no-`id` wire frame as `.fireAndForget(...)`, but with no drop tiers: not dropped while offline (the frame queues and flushes FIFO on reconnect) and not dropped under WS backpressure. For one-way sends whose payloads are precious rather than lossy-by-contract.

## [0.6.0-next.8] - 2026-06-12

### Added

- **`live.smooth()`: server-authoritative entities with client-side prediction and reconciliation.** The app writes ONE pure `apply(state, command, ctx)` in a plain shared module; the server declaration runs it on an authoritative tick (default `tickMs: 50`), and the component constructs the view with the same import - `shape.smooth(boardId, { apply, initial })` - so the two sides can never drift. The local entity responds to input on the same frame (`view.command(cmd)` predicts immediately and transmits frame-batched, fire-and-forget commands); the server applies each owner's commands in arrival order and acknowledges with the resulting state; on disagreement the simulation adopts the server's answer instantly while the rendered position eases over `smoothTimeMs` (default 100ms) - corrections below `errorThreshold` (default 1) snap silently. Remote entities render slightly in the past, interpolated between server updates on a server-synced clock (`interpolationMs: 'auto'` tracks the measured update rate). Echo suppression is on by default (`noEcho`): broadcasts of an owner's own commanded updates skip that owner because the acknowledgement already carries the authoritative copy, while `onMissing` motion - which produces no acknowledgement - broadcasts to the owner too. One entity per identity per topic, keyed like presence rosters; entities depart on disconnect; a second tab takes ownership by constructing a view, never by racing commands. Replay safety is part of the contract: `ctx.firstTime` is true only on a command's first application (guard one-shot side effects on it) and `ctx.rng` is a deterministic generator reseeded per command id, identical on prediction, replay, and the server. If the server stops acknowledging past the command-window bounds (`windowCap` 256 / `windowMaxAgeMs` 3000ms), prediction is killed rather than allowed to run away: the view reports `overflowed`, the shared `health` store reads `'degraded'`, and a resync plus the next acknowledgement re-engage it. `view.now()` is the estimated server wall-clock time - the right stamp for `ctx.compensate()` command times, so lag compensation and prediction share one time axis. Binary frames negotiate per connection (`smooth.protocol:1`) and everything degrades additively to JSON. New `svelte-realtime/smooth` subpath (Svelte 5 rune class `SmoothEntity`); requires `svelte-adapter-uws >= 0.6.0-next.24` (an older adapter fails the first use with an actionable version message, never a resolution crash).

## [0.6.0-next.7] - 2026-06-12

### Added

- **Server-side lag compensation for room actions: `history` config + `ctx.compensate()`.** A `live.room()` / `live.multiplayer()` can declare `history: { capture }` - the app's own snapshot function over its authoritative state - and the framework records a bounded per-room-topic ring of snapshots, one after every successful action (`maxEntries` default 300, `maxAgeMs` rewind window default 2000ms, room topics LRU-capped via `maxTopics` default 100; entries are frozen, deeply in dev so accidental mutation throws at the site; entry times are clamped monotonic so a backwards wall-clock step cannot unsort the ring). `capture` receives only the room-identifying arguments - deliberately no ctx, since a snapshot recorded during one user's action is served to every room member's later evaluations - and must return plain data synchronously (a thenable is rejected loudly). Inside those actions, `ctx.compensate(commandTime, (state, meta) => ...)` evaluates against the snapshot recorded at-or-before the client-stamped command time - passed as an ordinary action argument, so there is no wire change and no cost to apps that never use it. Client stamps are honored only inside the window the server itself recorded: an unservable rewind (empty ring, stamp older than the window, nested compensate - including sibling nested calls) fails safe to current state - never the oldest marker - and reports `meta.fallback: true`; `meta.age` reports how far back the rewind reached; a per-call `tolerance` skips the ring lookup for fresh stamps. The eval function is ordinary action code: publishes inside it are delivered immediately, the same semantics as anywhere else in an action, and concurrent `ctx.compensate` calls in one action are safe. Without a `history` config the action path is unchanged and `ctx.compensate` throws a `VALIDATION` error with guidance. Recording a 32-player snapshot measures ~2-4us per action and a ring-hit rewind ~4us on top of dispatch (`NODE_ENV=production node bench/compensate.js`; dev mode reads several times that from the dev-only deep freeze).

## [0.6.0-next.6] - 2026-06-07

### Security

- **`live.webhooks.outbound` ships a complete SSRF defense.** Outbound delivery moves from `fetch` to `node:http`/`node:https` (no new dependency) so the guard controls the whole request, not just the first URL:
  - **DNS rebinding is closed.** In `strict`/`allowlist` mode a DNS-name target is resolved (via `node:dns`, or a custom `resolve` hook), **every** resolved address is range-checked, and the connection is **pinned** to the validated address - so a name that passes the check cannot rebind to a private address before the socket connects. The `Host` header and TLS server name stay the original hostname.
  - **Redirects are followed manually and re-checked on every hop** (up to `maxRedirects`, default 5), with loop detection and refusal of a private/metadata host, a non-http(s) scheme, or an https->http downgrade. (A plain `fetch` would silently follow such a redirect.)
  - **`validateUrl` is now an additional restriction (logical AND), not a replacement** - it can only narrow the allowed set, never re-open a blocked host, runs on every hop, and may be `async`. To reach a specific private endpoint, pair `urlMode: 'off'` (the explicit range opt-out; the http(s) scheme gate still applies) with a `validateUrl` that allows exactly that host.
  - The default `idempotency-key` is **keyed** with your `secret` (HMAC) when set, so it cannot be precomputed from public content; user callbacks are bounded by `callbackTimeoutMs`; the per-attempt `timeoutMs` covers DNS/connect/TTFB/body; retries are jittered; the response body is drained; and failure reports redact URL credentials and never include the secret. New config: `resolve`, `maxRedirects`, `callbackTimeoutMs`.

## [0.6.0-next.5] - 2026-06-07

### Added

- **`live.webhooks.outbound(sources, config)`: fire an outbound HTTP webhook when a topic publishes.** The mirror of the inbound `live.webhook` (now also `live.webhooks.inbound`, with `live.webhook` kept as a permanent alias). An outbound webhook watches `sources` topics and POSTs to an external endpoint on each matching publish - no `+server.js`, no client code. The body defaults to `{ event, data }` (override or skip via `transform`); the target URL is SSRF-checked against private/loopback/metadata ranges (strict by default) at definition time for a static url and again at fire time for a dynamic `(event, data) => url`, loosened via `urlMode: 'allowlist'` / `allow` or a custom `validateUrl`. Delivery is **at-least-once**, leader-gated for clusters: wire `configureCron({ leader })` (the same leader cron uses) so only the leader replica fires; without a leader every worker fires (single-process-correct). Strict exactly-once over HTTP is unachievable, so every POST carries a stable `idempotency-key` header (content-derived; identical across retries and a leadership-transition double-fire) - make receivers idempotent for effectively-once. Each POST is retried with exponential backoff on 5xx / 429 / network errors (a 4xx is permanent, not retried), optionally HMAC-signed (`x-webhook-signature: sha256=...`) when a `secret` is set, with an `onFailure` hook on exhaustion. Server-only; nothing is generated for the client. Requires `svelte-adapter-uws >= 0.6.0-next.15` (the outbound URL guard uses its `safe-url` export).

### Changed

- **The SSRF URL guard is now imported from `svelte-adapter-uws/safe-url`** instead of being a concern of any one extension. (Internal; no public surface change beyond the adapter peer-dependency floor moving to `^0.6.0-next.15`.)

## [0.6.0-next.4] - 2026-06-07

### Added

- **Collaborative field surfaces on `live.multiplayer()` rooms are now live: typing, selections, advisory locks, and reactions.** The room view returned by `board.room(...args)` exposes them as reactive projections and send methods:
  - `room.typing` - the user keys of remote collaborators currently flagged as typing. `room.setTyping(on)` publishes the local flag.
  - `room.selections` - remote selection ranges keyed by user (self excluded). `room.setSelection(range)` publishes the local offset-mode range (`{ start, end, nodePath }`); pass `null` to clear it.
  - `room.locks` - advisory lock holders as a `{ lockKey: holderUserKey }` map. `room.acquireLock(key)` announces a soft, collaborative-awareness claim and `room.releaseLock(key)` clears it; a holder disconnecting drops its claims automatically. These are awareness locks, not distributed mutual exclusion.
  - `room.reactions` - a bounded ring of recent ephemeral emotes. `room.react(token, point?)` emits one. Reactions ride a dedicated stream and are never coalesced, so a burst of taps all arrive.

  Typing, selections, and locks are published onto the room presence roster (the same roster `room.others` reads), so the field views add no extra subscription. Enable a surface by declaring it on the export: `typing: true`, `selections: 'offset'`, `locks: ['title', 'body']`, `reactions: true`. A multiplayer export that declares no field surface generates identical output to before, and a project with no `live.multiplayer` export is unchanged. Calling a field method off the room (on the namespace rather than a `room(...)` instance) remains a safe no-op.

- **Selections and advisory locks now persist on the presence roster, so a late joiner sees them immediately.** A `setSelection(range)` or `acquireLock(key)` is stamped onto the caller's roster entry after the live update is published, so a collaborator who subscribes afterwards loads the current selection and held locks from the roster snapshot instead of waiting for the next change. Clearing a selection (`setSelection(null)`) or releasing a lock (`releaseLock(key)`) removes the field from the entry. This works both single-instance and across a cluster (via `platform.redis`). `typing` stays ephemeral by design: it is a transient flag that never persists.

- **An injectable clock/RNG/timer runtime, surfaced on `ctx` as `ctx.now()` / `ctx.hlc()` / `ctx.random`.** Every wall-clock read, duration measurement, PRNG, UUID, and timer in the server and the browser client now routes through one swappable runtime module (its default binds the native primitives, no measurable cost). Loaders and RPC handlers can read the injectable clock and seeded RNG through `ctx.now()`, `ctx.random` (`{ float, u32, uuid, bytes }`), and `ctx.hlc()` (a hybrid logical clock), which forward the adapter platform's surface with a native fallback when running standalone. The cron tick now reads its date parts through `Intl` in a configurable time zone (default the system zone, so production behavior is unchanged). The browser client uses a browser-backed runtime (Web Crypto + global timers, no Node built-ins). A dependency-free `scripts/check-determinism.js` check, new to this package and wired into `pretest`, keeps raw native time/RNG/timer calls out of the routed source. Strictly additive and zero-config.

### Changed

- **A `live.multiplayer()` export that declares a presence field (`typing`, `locks`, or `selections`) now requires a `presence` function.** A presence field is stamped on a roster entry that only exists once presence is set, so declaring a field without presence is a configuration error - the field would publish live but never persist for a late joiner. This is caught at build time by the Vite plugin and at runtime by `live.multiplayer()`. `reactions` are exempt: they ride their own ephemeral stream and never touch the roster, so a reactions-only export needs no presence.

## [0.6.0-next.3] - 2026-06-06

### Added

- **`live.multiplayer(config)` - bundle live cursors and presence into one collaborative declaration with an aggregated roster.** A dedicated bundler that reuses the same data stream, presence auto-join, cursor stream, and scoped actions as `live.room()` (the data/presence/cursors sub-streams, the presence-ref grace handling, and the room actions are byte-identical), then exposes a connection-aware surface on the client. The generated client export carries the room sub-streams (`data` / `presence` / `cursors`) plus `status` (the connection-status store), the `move` / `reportViewport` cursor methods, `identify(key)`, and a `room(...args)` factory. `move(...args, payload)` and `reportViewport(...args, payload)` are volatile (fire-and-forget) calls that publish a keyed update to the room's cursor sub-topic, so every connected client sees the position on the `cursors` stream.

  `board.room(boardId)` returns a reactive roster view that aggregates the presence and cursor streams into the surface an app renders:
  - `others` - the presence roster deduped by user key (latest wins), each entry stamped with a deterministic color, with the local user excluded once it is known.
  - `cursors` - deduped by user key and colored (the local user is kept so it can render its own cursor).
  - `me` - the local user's key, or `null` until `identify(key)` is called.
  - `status` - the connection-status passthrough.

  The app names the current user once with `board.identify(key)` (the same identity it already supplies for presence, available from the SvelteKit page load). Calling `identify(key)` after `room(...)` lights up `me` and self-exclusion live. If it is never called the surface degrades gracefully: `others` is the full deduped roster and `me` reads `null`, never a crash. The Vite plugin detects the export, registers its sub-streams, cursor handlers, and actions lazily (and eagerly in dev) exactly like a room, generates the client namespace, and renders an empty collaborative state during SSR so a page that reads `board.status`, calls `board.move(...)`, or reads `board.room(...).others` before hydration does not crash. A project with no `live.multiplayer` export generates identical output to before. `MultiplayerConfig` and `MultiplayerExport` types are added to the `live` namespace in `server.d.ts`; the aggregated `MultiplayerRoom` view ships from the `svelte-realtime/multiplayer` subpath.

  ```js
  // src/live/collab.js
  export const board = live.multiplayer({
    topic: (ctx, boardId) => 'board:' + boardId,
    topicArgs: 1,
    init: async (ctx, boardId) => db.cards.forBoard(boardId),
    presence: (ctx) => ({ name: ctx.user.name }),
    cursors: true
  });
  ```

  ```svelte
  <script>
    import { board } from '$live/collab';
    let { data } = $props();        // data.userId from the SvelteKit load
    board.identify(data.userId);    // names self; me + self-exclusion light up
    const room = board.room(boardId);
  </script>

  {#each room.others as person (person.key)}
    <Avatar name={person.name} color={person.color} />
  {/each}
  ```

  The `typing` / `locks` / `selections` / `reactions` views and their methods (`setTyping` / `acquireLock` / `releaseLock` / `setSelection` / `react`) are present so the API shape is stable, but they are inert: the views read empty and the methods are safe no-ops that emit a single dev-mode note. They activate once the client-to-server field send path lands.

- **`colorForKey(key)` / `hueForKey(key)` - deterministic user colors.** Derive a stable color (or raw hue) from a user key with a 32-bit FNV-1a hash kept entirely in unsigned 32-bit space (`Math.imul` + `>>> 0`), so a server render and the first client paint compute the identical color for a key with no hydration mismatch. Exported from `svelte-realtime/client` and re-exported through `svelte-realtime/shared/color.js`. `colorForKey` draws saturation and lightness from a legible band using high bits of the same hash (windows disjoint from the bits the hue consumes), widening the palette from 360 hue-only buckets to 4320 distinct swatches (360 hues x 3 saturation bands x 4 lightness bands) so distinct collaborators are far less likely to share a color, while every swatch keeps a legible foreground contrast. The first band of each set is the original value, so the palette is a strict superset of the previous single band; `hueForKey` is unchanged and still returns the raw hue.

## [0.6.0-next.2] - 2026-06-05

### Changed

- **`realtime.health` now also reflects the connection's own flow-control pressure, not just server-pushed status.** When the underlying adapter connection signals sustained outbound back-pressure, `realtime.health` reports `degraded` (and recovers when it drains), OR-ed with the existing server `degraded` / `recovered` signal so neither input clobbers the other. No new API and no new surface; a connection or adapter without the flow-control signal behaves exactly as before.

## [0.6.0-next.1] - 2026-06-05

### Added

- **Client-side dev-mode publish-rate hint.** The server already warns when a topic publishes faster than the high-frequency threshold (`live.publishRateWarning`, reading `platform.pressure.topPublishers`). The client now mirrors that hint from the receiving side: in development it measures each stream's inbound frame rate at the dispatch hook and logs one warning per topic when it crosses the same threshold (200 events/sec), with the same `coalesceBy` / `volatile` suggestions and the same `https://svti.me/highfreq` link. The hint is suppressed for any stream declared with `coalesceBy` (the user already chose latest-value-wins), and warns at most once per topic per session with a FIFO-evicted dedup set. Silence it everywhere with `configure({ publishRateHint: false })`. The whole feature is gated by the `import.meta.env`-folded dev flag, so a production build dead-code-eliminates it - zero residue on the inbound dispatch path (verified by a production-mode bundle check and the unchanged `bench/onjsonmessage.js` dispatch numbers).

- **`live.flag(topic, initialValue?, options?)` - server-controlled feature flag exposed as a readable client store, cluster-consistent by default.** A flag is a thin wrapper over `live.stream`: it declares a `merge: 'set'` topic carrying the value, and the returned export carries a `.set(value)` method that publishes a new value to every subscriber. On the client, `$live/<module>` is a readable store carrying the current value - import it and read `$flag` like any other stream. `.set(value)` publishes through the framework-owned platform (the same path as the top-level `publish()` helper), so the new value reaches every local subscriber and relays across the cluster when a bus is wired; it requires the platform to have been captured (`realtime().init` / `setCronPlatform` / `_activateDerived`), matching cron and `publish()`. A single-entry shared replay buffer is enabled by default, so `.set()` writes the cluster-shared buffer and a client connecting fresh to any replica - including one that never set the flag locally - is served the cluster-latest value on connect; the fresh-subscribe seeding is gated strictly to flags so non-flag replay streams keep their loader-only fresh-subscribe behavior. An internal watcher on every running replica keeps the cached value fresh from boot within a tick of any inbound `set`, so synchronous `.get()` reflects the cluster-latest value on any running instance. The watcher is installed eagerly when the registry module loads - the same lifecycle that activates `live.effect` watchers - via a generated `__registerFlag(topic, initialValue?)` call keyed by topic, so it catches inbound sets from boot without waiting for the flag module's first local import or subscribe (the flag's stream registration stays lazy; only the watcher install is hoisted to boot). `getLatest()` reads the shared buffer asynchronously for the strict read on a replica that booted after the last `set` and has not yet received any inbound `set` (a flag read the moment a replica boots, before it has seen any traffic; the watcher catches only post-boot sets, `getLatest()` reads the shared buffer). Pass a custom `replay` object to size the buffer, or `{ replay: false }` to opt out - a single-process app loses nothing, since the locally cached value is authoritative in one process. The Vite plugin generates the client stub (a `merge: 'set'` `__stream`), the registry registration (stream + eager `__registerFlag` watcher install), and the `StreamStore` type declaration, mirroring the existing `live.derived` / `live.aggregate` codegen. Types added to the `live` namespace in `server.d.ts`.

  ```js
  // src/live/flags.js
  export const maintenance = live.flag('flag:maintenance', false);
  export const toggleMaintenance = live(async (ctx, on) => { maintenance.set(on); });
  ```

  ```svelte
  <script>
    import { maintenance } from '$live/flags';
  </script>
  {#if $maintenance}<Banner />{/if}
  ```

## [0.5.16] - 2026-10-29

### Fixed

- A derived stream accepts the server snapshot on subscribe, including after hydration and reconnect. This recovers changes published before subscription. Channels still retain their previous value when the server sends an empty placeholder.
- On a cold development start with a linked Realtime package, Vite pre-bundles the installed adapter client and uses the application's copy. The linked package stays in source form.

Both fixes are included in 0.6.0-next.92 under the derived subscription and linked-package development changes.

## [0.5.15] - 2026-10-23

### Fixed

- Vite pre-bundles the installed Realtime client and enabled development tools so discovering them on a cold first page load no longer reloads the page.
- On Windows, the scaffolder preserves version ranges passed through command shims and avoids the Node DEP0190 warning. The manual installation instructions quote both ranges.

The development optimizer and Windows command handling fixes are included in 0.6.0-next.92. The 0.6 scaffold installs pinned prerelease versions.

## [0.5.14] - 2026-10-20

Added SvelteKit 3 support alongside SvelteKit 2 on the 0.5 line; it requires svelte-adapter-uws 0.5.11 or later. New projects use sv 1.1.1 and SvelteKit 3 with adapter configuration in `vite.config.ts`. Live handlers register in the correct Vite SSR environment during SvelteKit 3 builds, development and hot reloads, including overlapping changes, newly added files and Windows working directories with a lowercase drive letter; a failure while handling an added or removed live file is logged instead of ending the dev server. The Vite plugin no longer declares `transformIndexHtml`, so development tools load through a Vite module and work with streamed HTML responses. The registry records no Git head; the source commit is listed under source reconstructions in the [release manifest](docs/release-manifest.md).

## [0.5.13] - 2026-10-10

The scaffolder pin to `sv@0.17.1` is described in the [folded scaffolder entry](#scaffolder-sveltekit-2-pin). The registry records no Git head; the source commit is listed under source reconstructions in the [release manifest](docs/release-manifest.md).

## [0.5.12] - 2026-08-29

Excluded generated declarations from live hot updates and skipped identical type-file rewrites to prevent a self-sustaining reload loop.

## [0.5.11] - 2026-07-21

Kept live functions registered through Vite's cold-start dependency optimization and corrected warnings for hooks exports.

## [0.5.10] - 2026-05-25

### Fixed

- **`live.push` and `live.notify`: cluster-first lookup when `configurePush({ remoteRegistry })` is configured.** Pre-fix, both delegates short-circuited on the local `_pushRegistry` whenever this instance had any entry for the target userId, even if a later registration on a different instance had become the cluster-canonical owner. Result on a multi-replica deploy with the same user open in multiple tabs across workers: the push routed to whichever tab happened to be on the caller's instance, not to the cluster-canonical (most-recently-opened) tab the documentation already promised. Routing was non-deterministic: the same `live.push({ userId })` call returned different recipients depending on which instance the caller was running on. Post-fix, `live.push` / `live.notify` consult the `remoteRegistry` first when one is configured. The registry's own self-targeting short-circuit (`registry.request`'s `ownerInstanceId === instanceId` fast path in `svelte-adapter-uws-extensions/redis/registry.js`) preserves single-tab performance -- no extra Redis hop when the canonical owner IS this instance. Multi-tab same-user across instances now routes deterministically to the cluster-canonical recipient. The local entry is consulted only as a fallback when `remoteRegistry` rejects with an "offline" error AND the local registry has an entry for the userId (covers the brief propagation race where `pushHooks.open` has populated local + Redis but the cluster pub/sub event hasn't yet applied to this instance's userToInstance index). Updates the three tests that previously codified the local-first behavior (`prefers the local registry over the remote registry...`, the symmetric notify test, `configurePush({ identify, remoteRegistry })`) and adds two new tests covering the propagation-race fallback for both push and notify. Single-instance deployments (no `remoteRegistry` configured) are unaffected -- the local-only path is preserved as-is.

## [0.5.9] - 2026-05-22

*Not published to npm; superseded before release.*

### Added

- **`createMessage({ onJsonMessage(ws, msg, platform) })` callback for plugin-layer JSON envelope dispatch.** Plugin frames (cursor `{type:'cursor',...}`, future presence/typing) reach a single callback with the parsed value, so user wiring doesn't re-parse on every frame. Two-tier lookup: (1) fast path uses the parsed `msg` field forwarded by `svelte-adapter-uws` (when prefix matched, parse succeeded, and no control type matched), avoiding a second parse; (2) fallback parses locally for frames the adapter didn't fast-path (older adapter, > 8 KiB frame, or non-`{"ty` prefix). The depth cap `maxJsonDepth` (default 64) mirrors `handleRpc`'s envelope-depth defense; deeper envelopes fall through to `onUnhandled` with raw bytes. No size cap here - the adapter's `maxPayloadLength` (default 1 MB) is the structural ceiling. `onUnhandled` continues to work for binary frames / non-JSON / parse-fail / depth-bust. Existing `createMessage({ onUnhandled })` wiring is unaffected; opt in by replacing `onUnhandled` with `onJsonMessage` where you currently re-parse manually. Type added to `CreateMessageOptions` in `server.d.ts`.

  **Bench (`bench/onjsonmessage.js`, 7 rounds x 50K iterations, median):**
  - small cursor envelope (~60 bytes): 470 -> 66 ns/dispatch, **7.15x speedup**
  - presence-snapshot envelope (~40 bytes): 341 -> 46 ns/dispatch, **7.35x speedup**
  - 400-byte chat-shaped envelope: 828 -> 99 ns/dispatch, **8.35x speedup**

  At cursor scale (1000 movers x 60 Hz = 60K dispatches/sec), the baseline burns ~28 ms/sec on parsing alone; the variant burns ~4 ms/sec. The structural cost saving compounds with every plugin that adds direct-wire frames.

- **`ctx.skip(key, ms)` per-key handler gate primitive on `LiveContext` (`LiveContext.skip` / `CronContext` does not include it - cron handlers don't have a `key` concept since they fire on a schedule, not on per-request input).** Pairs with `ctx.shed` semantically (both return `true` to early-return). Use inside a handler body to drop calls within a per-key cooldown window:

  ```js
  export const moveNote = live(async (ctx, noteId, x, y) => {
    if (ctx.skip(`move:${noteId}`, 16)) return;  // drop calls within 16ms
    await dbUpdateNote(noteId, x, y);
    ctx.publish(TOPICS.notes, 'updated', { noteId, x, y });
  });
  ```

  State is per-replica (CPU/DB shed, not cluster-wide rate limit; for cross-replica gating use `svelte-adapter-uws-extensions/redis/ratelimit`). Capped at `_THROTTLE_DEBOUNCE_MAX` (5000) entries; on overflow the gate fails open (returns `false`, dev-warns once) so a runaway dynamic-key generator cannot silently start blocking legitimate calls. Throws `LiveError('INVALID_ARG', ...)` on `key` not a string or `ms` not a positive finite number (matches `ctx.signal` / `ctx.shed` precedent of throw-on-misuse for new APIs with no back-compat exposure).

- **`ctx.publishThrottled(topic, event, data, ms)` and `ctx.publishDebounced(topic, event, data, ms)` as canonical names for the existing `ctx.throttle` / `ctx.debounce` helpers.** Pre-change, the names "throttle" and "debounce" in JS-land typically mean "gate a function's execution" (lodash, RxJS, Underscore). The realtime helpers actually scheduled outbound publishes - misreading the name as a gate led to calls like `ctx.throttle('move:noteId', 50)` (intending to gate the handler) which silently published garbage at full rate to a topic nobody subscribed to. Renaming to `publishThrottled` / `publishDebounced` puts "publish" central in the name so the misread becomes structurally impossible. Behavior is identical to the old names; same 4-arg shape `(topic: string, event: string, data: any, ms: number)`.

### Changed

- **`ctx.throttle` / `ctx.debounce` soft-deprecated in favour of `ctx.publishThrottled` / `ctx.publishDebounced`.** The old names keep working as aliases with identical behaviour; a one-time dev warning per process points at the new names. The aliases are kept indefinitely (no sunset date) to preserve existing deployments. MIGRATION.md has the rename guidance.

- **`ctx.publishThrottled` / `ctx.publishDebounced` (and the deprecated `throttle` / `debounce` aliases) emit a one-time dev warning per helper name when called with args that don't match the publish-helper shape `(topic: string, event: string, data: any, ms: number > 0)`.** Pre-change, calls like `ctx.throttle('move:id', 50)` (developer thought it was a handler gate) silently passed `event=50` (number), `data=undefined`, `ms=undefined` to `setTimeout` (coerced to 0), publishing junk frames to a non-existent topic at the full client rate. With the new warning, dev sees the issue immediately; production behaviour is unchanged (no throw) so existing deployments don't crash on upgrade. The warning points at `ctx.skip(key, ms)` for the actual gate primitive and `live.rateLimit()` for handler-wide rate limiting.

## [0.5.8] - 2026-05-22

### Added

- **`rpc.fireAndForget(...args)` client-side method + new `configure({ volatileBackpressureBytes })` knob + new `__devtools.volatile` ring buffer.** Pair with the server-side `live.volatile(fn)` marker that landed in the same release. Calling `myRpc.fireAndForget('arg')` sends `{rpc, args}` on the wire (no `id` field) and returns `void` synchronously - no Promise allocation, no dedup-map entry, no pending-Map entry, no timer allocation, no devtools-pending entry. At demo scale (60-120Hz cursor + drag, multiple movers) this removes 100K+ short-lived heap allocations per second on the client side that the existing `__rpc(path)(...)` path would have produced.

  Safety surface:
  - **Offline:** silent no-op while disconnected. `_volatileDropped` ticks; no offline-queue entry is created. Lossy under disconnect IS the contract.
  - **Backpressure (OOM defense):** before send, the client reads `conn.bufferedAmount` from the adapter; if it exceeds `volatileBackpressureBytes` (default `4 * 1024 * 1024` = 4 MB; configurable via `configure({ volatileBackpressureBytes })`), the send is dropped silently and `__devtools.volatileDropped` increments. The default is sized for 120Hz cursor + drag traffic (~24 KB/sec per client on volatile paths): 4 MB gives ~170s of buffer headroom before drops kick in - healthy demos never trip it, but a genuinely stuck connection drops volatile frames before the browser send buffer can OOM. Dev-mode emits a one-shot `console.warn` on first backpressure drop per session so devs notice in development; subsequent drops silently tick the counter.
  - **Inside `batch()`:** dev-mode `throw`, production silent no-op. Volatile bypasses batching by design - the existing `_batchCollector` short-circuit at the top of `__rpc().fireAndForget()` is the detection point.
  - **Terminated connection:** silent no-op (matches the existing `_terminated` guard in `_sendRpc`).

  Devtools: new `__devtools.volatile` ring buffer (100 entries, drop-oldest, `_DEVTOOLS_VOLATILE_MAX`), each entry recording `{path, args, time, seq}`. Send-only - there is no matching completion event because the wire shape carries no `id` and the server never replies. `__devtools.volatileDropped` is a monotonic counter of all dropped sends (offline + backpressure + future drop reasons). Both are bounded so a 120Hz mover cannot anchor unbounded dev-mode memory.

  Module-state additions: `_IS_DEV` (Vite-PROD-aware constant, also true under vitest where `import.meta.env.PROD` is undefined), `_DEFAULT_VOLATILE_BACKPRESSURE_BYTES`, `_volatileDropped`, `_volatileBackpressureWarned`, `_devtoolsVolatileSent(path, args)`, `_devtoolsVolatileIdx`, `_devtoolsVolatileSeq`. `client.d.ts` extends the `__rpc()` proxy shape with `fireAndForget(...args: any[]): void` and the `configure(...)` config type with `volatileBackpressureBytes?: number`.

  10 new tests in `test/client.test.js` cover the wire shape (bare `{rpc, args}`, no id field), return type (undefined), pending-Map non-allocation, devtools ring buffer capture, backpressure drop at default 4 MB, backpressure drop at a configured override, batch() rejection in dev, offline silent drop, one-shot dev warn, and coexistence with normal RPC calls on the same path. The test harness's existing `mockBufferedAmount` knob (already used by the upload backpressure tests) drives the threshold tests.

- **`live.volatile(fn)` server-side marker for fire-and-forget RPC handlers + `handleRpc()` now accepts wire frames with no `id` field as fire-and-forget calls.** Pre-fix, every RPC call carried `{rpc, id, args}` on the wire; the server allocated a response envelope, ran the handler chain, and emitted `{id, ok, data}` back to the client via `_respond()`. For one-way calls - cursor moves, drag updates, typing indicators, telemetry beacons, heartbeats - the response is discarded by the caller, so allocating it (server-side) and the client's pending Map + Promise + timeout (client-side) is pure overhead. At demo scale (1000 movers x 60Hz x 2 hot paths) that overhead crosses 100K allocations/sec on both sides for value that is never read.

  Fix: a wire frame with `rpc` present but `id` absent now routes through a new `_executeVolatileRpc` path. The handler still runs through the full chain (global middleware via `live.middleware`, per-module guards via `__registerGuard`, rate limits via `live.rateLimit` / `live.rateLimits`, validation via `live.validated`, idempotency via `live.idempotent`, locks via `live.lock`, circuit breakers via `live.breaker`, the registry-level rate-limit check inside `_executeSingleRpc`), and metrics still fire via `_recordRpcMetrics` for operational visibility. The single difference is `_respond()` is never called - per the fire-and-forget contract, the caller does not hear back. Errors (auth failures, validation rejections, handler throws) still route through the error path and remain visible to operators in metrics and dev-mode logs; they just never reach the wire.

  The `live.volatile(fn)` marker stamps `fn.__isLive = true` + `fn.__volatileRpc = true` and is the recommended way to declare intent. Per-call fire-and-forget on a non-volatile handler is also accepted - the wire shape (id absent) is the actual contract - and dev-mode emits a one-shot warning per path naming the handler when `__volatileRpc` is not set, so accidental fire-and-forget calls against handlers that have a meaningful return value surface in the server log. The warn dedup is bounded by `_VOLATILE_WARN_CAP = 256` distinct paths to prevent unbounded growth under a script-driven barrage.

  `handleRpc()` ingress safety: a no-id frame with empty `rpc` is rejected with `return false` BEFORE routing to `_executeVolatileRpc` (mirrors the existing `rpc:''` defense for id-bearing frames). A frame with non-string `id` (e.g. `id: 123`) is still rejected with `return false` - only `id === undefined` triggers the volatile branch. The envelope depth cap, args-array check, payload validation, path validation, and binary-RPC guard all still apply. The existing `realtime/handleRpc.envelope.non-empty` assertion still fires for id-bearing frames where either side is empty.

  No protocol bump required - the wire shape is purely additive. Old servers (without this change) see a no-id frame and reject it; the matching client-side `.fireAndForget()` returns void either way, so the worst case is a silent server-side drop, which IS the documented fire-and-forget contract. Apps not using `live.volatile()` see zero behavior change.

  The Vite plugin's client-stub codegen and `.d.ts` typegen detect `live.volatile(...)` exports via a new `VOLATILE_EXPORT_RE` and emit the same `__rpc(...)` stub line as plain `live()` exports (the `.fireAndForget()` method is attached by the `__rpc()` factory itself, so a single codegen path serves both call shapes). Without the codegen change, `import { moveCursor } from '$live/cursors'` would not resolve to a client stub. A new `test/vite.test.js` case pins the contract.

  The dev-mode "not marked volatile" warning walks the `__wrappedFn` chain produced by `live.rateLimit` / `live.idempotent` / `live.breaker` / `live.validated` / `live.lock` (bounded at depth 8), so a `live.rateLimit({...}, live.volatile(handler))` shape does not spuriously warn. New `test/server.test.js` case `'does NOT dev-warn when volatile is wrapped by live.rateLimit'` pins this.

  12 new tests in `test/server.test.js` cover the wire path (no-id frame routes to volatile, response is never sent, dev warn fires once per non-volatile handler, middleware/guards still run, non-volatile handler accepts fire-and-forget too, empty-rpc rejected, non-string-id rejected, wrapped-marker does not warn) plus 3 tests on `live.volatile()` itself (stamps both markers, validates fn argument, returns same reference).

### Changed

- **`batch()` sends a bare RPC frame when only one call was collected, skipping the batch envelope.** Pre-fix, `batch(() => [oneCall()])` always wrote `{batch: [{rpc, id, args}], sequential?}` to the wire and the server responded with `__batch` envelope `{batch: [result]}`. Defensive callers that wrap single writes in `batch()` for API symmetry - or codepaths that conditionally aggregate but happen to collect one call - paid envelope cost on every call. At the wire, a batch-of-1 is semantically identical to a bare RPC: there is no ordering to enforce, no batch-level response shape to consume, and `Promise.all([p])` resolves to `[await p]` either way. Post-fix, when `collected.length === 1`, the client sends the bare `{rpc, id, args}` frame and attaches a per-call timer to the pending entry (collected entries are created with `timer: null` inside the `__rpc` collector branch, so without this the batch-level timer would be the only timeout). The server's existing single-RPC path handles the frame and responds via `_respond(ws, id, ...)` directly - no protocol change. Batches of 2+ keep the existing envelope. Public API unchanged: `batch(fn)` still returns `Promise<any[]>` with results in declaration order and rejection still bubbles through `Promise.all`. Three new tests in `test/client.test.js` cover the bare-frame shape (`sent.rpc` set, `sent.batch` undefined), array-shape preservation on the return value, and rejection propagation through the single-element `Promise.all`. The existing `sequential` flag tests were rewritten to use 2-call batches since `sequential` is meaningless for a single call.

- **Peer dependency `svelte-adapter-uws` floor raised to `^0.5.3` (from `^0.5.1`); dev dependency `svelte-adapter-uws-extensions` floor raised to `^0.5.3` (from `^0.5.1`).** Picks up two coordinated upstream releases:
  - **0.5.2** - cursor plugin wire-format split (`catalog` / `join` roster channel + `update` / `bulk` / `remove` positions channel) so user metadata flows once per (ws, topic) instead of per frame; new `topicThrottle` option (default 16ms) coalesces dirty movers per topic; per-cursor throttle default lowered from 50ms to 16ms; new client-side `move(topic, data)` helper on `svelte-adapter-uws/plugins/cursor/client` that skips the RPC pipeline entirely and coalesces high-DPI mouse traffic via `requestAnimationFrame`. Extensions side: Redis cursor matches the split wire format; HSET writes coalesced onto a 100ms snapshot tick (~100x fewer HSETs at 1000 movers x 60Hz); cross-replica relay decoupled from per-call HSET success.
  - **0.5.3** - `plugins/presence/client.js` sends a `{type:'presence-snapshot', topic}` text frame on every `status === 'open'` (initial + reconnect) so per-board presence self-heals across reconnects, symmetric to the existing `cursor-snapshot` path; matching server-side handler ships in extensions 0.5.3 (`presence.hooks.message` re-emits a `presence_state` to the requesting ws). The adapter also adds an optional `ctx.msg` field on `MessageContext` carrying the pre-parsed JSON envelope from the adapter's control-frame detection - dispatchers wired through `createMessage({ onUnhandled })` no longer pay a second `TextDecoder + JSON.parse` on the same frame (svelte-realtime's `handleRpc` does its own parse on the raw `ArrayBuffer` today).

  Cursor-plugin and presence-plugin perf + reconnect wins land transitively; no code changes required in apps that consume the official `cursor(topic)` / `createPresence()` client stores. Apps that render cursor frames directly off the wire need to merge `catalog` (key -> user) with `positions` (key -> data) at draw time - see svelte-adapter-uws 0.5.2 CHANGELOG.

## [0.5.7] - 2026-05-22

### Fixed

- **Double-relay regression introduced by 0.5.6 - consolidated to a single publish-wrap site.** The 0.5.6 fix landed two `bus.wrap(...)` sites that stacked on top of each other under the standard wiring. On the RPC path, `_autoBusWrap` in `message` / `createMessage` wrapped the raw adapter platform with `bus.wrap(rawPlatform)` (outer scheduleRelay); when `_activateDerived(platform)` had also been called - which `realtime().init` always does - the raw platform's `publish` was the mutated `derivedPublish`, whose inner `_refreshBusCache` wrapped a surrogate with `bus.wrap(surrogate)` (inner scheduleRelay). Every `ctx.publish` from an RPC handler thus reached other replicas twice, and receiving replicas' `derivedPublish` fired reactive watchers twice per logical publish. Reproduced via `svelte-realtime-demo`'s `/demos/effect` on a 2-replica deploy: 5 `placeOrder` RPCs via the Burst (5) button fired the leader's `live.effect` ten times instead of five (`orders=5, audit=10, notif=10`), or ten times only when the user's WS landed on the non-leader replica (where the outer wrap was the relay path that reached the leader, and the leader's inner wrap fired the effect on receive + re-relayed). The same shape existed on the cron tick path: `_cronBus.wrap(_cronPlatform)` at every fire stacked on top of `derivedPublish`'s inner wrap.

  The `_BUS_WRAPPED` sentinel that 0.5.6 introduced was meant to catch this but checked the wrong side of the wrap. The sentinel was set on the OUTPUT of `bus.wrap` (the wrapped platform) but the guard ran on the INPUT to `_autoBusWrap` (the raw adapter platform), which never carried the sentinel under the standard wiring. The guard only ever fired for users who manually pre-applied the framework's own `bus.wrap` upstream (which nobody actually does).

  Fix: collapse to **one** `bus.wrap(...)` site in the whole framework. `_wrapPlatformPublish` is now the sole publish-wrap; `_autoBusWrap`, `_rpcBusWrapCache`, the `_BUS_WRAPPED` sentinel, and the cron-tick outer wrap are all deleted. A new internal `_ensureWrap(platform)` helper (idempotent via the existing `_activatedPlatforms` WeakSet) installs the wrap from any seam that captures or first sees a platform reference:
  - `setCronPlatform(platform)` installs immediately - covers pure-cron deployments that never call `_activateDerived`.
  - `_activateDerived(platform)` installs immediately - the previous "no reactive primitives -> skip wrap" gate is removed because the wrap is now also responsible for bus routing, not just watcher fan-out. Per-publish overhead in apps with no bus AND no reactive primitives is one function call plus a `Map.has` check on an empty `Map` (`O(1)`, branch-predicted to false) - well below noise.
  - `message` / `createMessage` returned hook installs on first invocation per platform - covers apps that wire only `setBus(bus)` and re-export `message` (no `init` hook, no `_activateDerived` call).

  Every wiring shape lands on exactly one relay per logical publish, by construction (only one site calls `bus.wrap`, so nothing can stack):
  - **`realtime({ bus, leader })` user**: `init` routes both `setCronPlatform` and `_activateDerived` through `_ensureWrap`, idempotent.
  - **Pure-RPC user with `setBus(bus)` + default `message`**: first message installs the wrap; ctx.publish single-relays.
  - **Pure-cron user with `setCronPlatform(platform)` + `configureCron({ leader, bus })`**: `setCronPlatform` installs the wrap directly.

  Inbound bus delivery is loop-safe: the extensions' `redis/pubsub` bus already passes `{ relay: false }` on inbound `activePlatform.publish` calls (see [pubsub implementation](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/src/redis/pubsub.js)), and `derivedPublish` propagates the option through to the inner `bus.wrap` output, which respects the flag and skips the re-relay (see [pubsub implementation](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/src/redis/pubsub.js)). Reactive watchers still fire on inbound (cluster-relayed messages reach `live.effect` / `live.derived` / `live.aggregate` on receiving replicas) because the surrogate's `publish` IS `derivedPublishLocal` (originalPublish + fireWatchers, no relay).

  Manual-callback migration: users with a pre-0.5.6 `createMessage({ platform: (p) => bus.wrap(p) })` callback still double-relay because the framework can't detect their wrap (user-built outputs don't carry our sentinel). Dev-mode emits a one-shot warning at receive time when a `platform` callback is used against a process-wide bus, pointing at the migration: drop the `platform` option. Production builds emit no warning regardless. Users with a non-bus `platform` callback (e.g. metrics instrumentation) can ignore the warning - the warning text explicitly covers the false-positive case.

  14 regression tests in `test/server.test.js` cover the invariant from every angle: (a) the demo's exact scenario - `realtime({ bus, leader })` + RPC `ctx.publish` = exactly 1 relay; (b) `realtime` + cron tick = exactly 1 relay; (c) RPC -> `live.effect` -> downstream publishes = exactly 1 relay per topic; (d) pure-RPC path (no `_activateDerived`) single-relays via the message hook's `_ensureWrap`; (e) pure-cron path single-relays via `setCronPlatform`'s `_ensureWrap`; (f) one-shot dev warn for legacy `platform: callback` callbacks; (g) false-positive on `platform: (p) => p` no-op callbacks; (h) first call to `message` installs the wrap (proves `_ensureWrap` covers pure-RPC); (i) first call to `setCronPlatform` installs the wrap (proves `_ensureWrap` covers pure-cron); (j) late reactive registration during an in-flight RPC does NOT cause a double-relay window (closes a narrow race); (k) 100 RPCs on a hot loop = exactly 100 relays (no fan-out drift under volume); (l) `setBus(null)` drops cluster relay overhead to zero (memory sanity); (m) inbound delivery with `{ relay: false }` does NOT re-relay (cluster loop prevention); (n) inbound delivery DOES fire reactive watchers on the receiving replica (cluster reactive correctness).

  Test fixture migration: `test/fixture/src/hooks.ws.js` (the e2e + chaos suite fixture) is updated to use `setBus(bus)` instead of the pre-0.5.6 per-message `bus.wrap(ctx.platform)` callback. The chaos suite's `bus.activate(ctx.platform)` call in `open` is preserved - it registers this instance's inbound Redis subscriber, and the single-wrap design + bus's existing `{ relay: false }` discipline on inbound makes this combination safe end-to-end. Memory: the refactor REMOVES the `_rpcBusWrapCache` WeakMap and the `_BUS_WRAPPED` sentinel entirely, so the post-fix memory profile is smaller than 0.5.6 (one fewer per-platform WeakMap entry, no per-RPC sentinel-write per wrapped output).

## [0.5.6] - 2026-05-22

### Added

- **`realtime(config?)` factory + process-wide cluster bus (`setBus` / `getBus`) + composed-platform accessors (`getPlatform` / `publish`).** One declaration of cluster intent now reaches every framework publish surface in lockstep. `realtime({ bus, leader })` returns the standard adapter hook set (`open`, `close`, `message`, `init`, optional `upgrade`) and wires `setBus`, `configureCron({ leader })`, `setCronPlatform`, and `_activateDerived` for you when the adapter's `init({ platform })` hook fires. Single-replica is `realtime()` with no config; cluster is `realtime({ bus, leader })` with the same handler-level code on both sides. Layered API: Layer 1 (the existing primitives - `setCronPlatform`, `_activateDerived`, `configureCron`, `pushHooks`, `createMessage`) remains the first-class expert surface with no deprecation; Layer 2 (`realtime()`) is sugar over those primitives for the typical case. `setBus(bus)` and `configureCron({ bus })` write the same backing state so apps mixing the two never end up with a split-brain config. `publish(topic, event, data)` is a top-level helper that routes through the composed platform - use it from a `+server.js` HTTP handler or any non-WS context to get the same cluster semantics as a publish inside an RPC / cron / effect handler. Eleven new regression tests in `test/server.test.js` cover the factory shape, end-to-end bus relay through effect handlers, single-replica fallthrough, RPC auto-wrap, idempotence with the manual `createMessage({ platform })` callback, bus-swap mid-process, and the `onError` config option.

### Fixed

- **`live.effect`, `live.derived`, `live.aggregate`, and `live.webhook` handler publishes now relay through the cluster bus when one is configured, fixing silent multi-replica data loss.** Pre-fix, the reactive seam captured the raw adapter platform inside `_wrapPlatformPublish` at activation time; the wrap installed `derivedPublish = originalPublish + fireWatchers` with no bus indirection. Cron and RPC seams DID get bus-wrapped (cron via `_cronBus.wrap(_cronPlatform)` per tick, RPC via the user's `createMessage({ platform: (p) => bus.wrap(p) })` callback in `hooks.ws.js`), so a leader-gated effect on replica A that did `platform.publish('audit', ...)` and `platform.publish('notifications', ...)` from inside the handler delivered to A's local subscribers only - the ~50% of users whose WS landed on replica B never saw audit / notifications. The asymmetry was invisible until the second replica spun up. Surfaced on `svelte-realtime-demo`'s `/demos/effect` page on a 2-replica deploy: clicking "Burst (5)" placed 5 orders, the leader's effect fired correctly, but audit / notifications reached the right user only ~50% of the time depending on which replica was holding their WS. Root cause: the reactive seam was the only framework publish surface that did not consult a bus.

  Fix: switched the reactive wrap to **compose-at-publish-time**. `_wrapPlatformPublish` now keeps the existing local-only fast path AND maintains a memoized `bus.wrap(surrogate)` cache whose `surrogate.publish` is a "local + fire-watchers, no relay" inner publish (`derivedPublishLocal`). `derivedPublish` (the mutated `platform.publish`) consults `_getBus()` at publish time and routes through the wrapped surrogate when a bus is configured; without a bus it falls through to the legacy local path with zero overhead. The same pattern applies to `derivedPublishBatched`. The surrogate's `publish` is `derivedPublishLocal` rather than `derivedPublish` so that inbound bus relays from other replicas fire reactive watchers on the receiving instance WITHOUT bouncing back out onto the bus (preventing the "every replica re-relays every event" loop). Bus-wrap composition is keyed on a monotonic `_busEpoch` counter that bumps on every `setBus(...)` call, so a runtime bus swap re-wraps cleanly on the next publish.

  Existing apps wired the pre-0.5.6 way (`setCronPlatform` + `configureCron({ leader, bus })` + `createMessage({ platform: (p) => bus.wrap(p) })`) pick up the reactive-seam fix for free - `configureCron({ bus })` now also writes the process-wide `_bus` so the reactive wrap consults the same bus. RPC `message` / `createMessage` (when called without a `platform` callback) now auto-wrap via `_autoBusWrap`, so apps that drop the manual `platform: (p) => bus.wrap(p)` get equivalent behaviour with one fewer line; apps that keep the callback are unchanged (the auto-wrap path is bypassed when a user transform is present, so no double-wrap can occur). `bus.wrap` outputs are tagged with `Symbol.for('svelte-realtime.busWrapped')` storing the bus identity, so the auto-wrap is idempotent against a platform that was already wrapped against the same bus.

  README "Redis multi-instance" section rewritten to lead with `realtime({ bus, leader })`; the manual-primitive Layer 1 pattern is preserved as a "for experts" subsection. New "Cluster wiring" rows in the Server API reference table. No demos need to change beyond optional cleanup of the now-redundant `createMessage({ platform })` callback.

## [0.5.5] - 2026-05-21

### Added

- **`configure({ resumeGraceMs })` on the client + resume-grace by default for every stream.** When the last subscriber of a stream unsubs, the stream now releases its WebSocket subscription immediately (releases the server slot, decrements quiescence) but keeps its in-memory data model -- `currentValue`, `_lastSeq`, `_lastVersion`, `_cursor`, `_hasMore`, `_schemaVersion`, history -- for `resumeGraceMs` (default `60000`). A new `subscribe()` inside the window re-attaches the lifecycle listeners and calls `fetchAndSubscribe()` with the retained cursors on the resume envelope, so the server fills the gap from its bounded replay buffer (or `delta.fromSeq`, or a truncated -> full rehydrate fallback) instead of cold-rehydrating. After the grace expires with no new subscriber, the data model is reset and the next subscribe is a true cold start. Set `resumeGraceMs: 0` to opt out and revert to pre-grace immediate-reset behavior; raise it to retain across longer navigation gaps. The grace only governs local retention; the server's replay-buffer and `delta.fromSeq` windows are independent.

### Fixed

- **Pause/resume on a stream-backed UI (e.g. `{#if active} <Sub /> {/if}` toggles, `$effect`-driven subscribe/unsubscribe, browser back-and-forward) now engages the gap-fill chain instead of cold-rehydrating.** Pre-fix (0.5.1 through 0.5.4), the deferred-cleanup microtask reset `_lastSeq` / `_lastVersion` / `_cursor` alongside `currentValue` (0.5.1 added this to fix a separate unmount/remount spinner-hang where a stale seq + reset currentValue + empty since-seq delta left `{#if $store === undefined}` spinners hanging forever). The 0.5.1 fix was correct for the back/forward spinner-hang but it killed the path that pause/resume UIs relied on: every resume sent no seq, the server treated it as a fresh subscribe, the loader ran, the recent window came back tagged `rehydrate`, and any rows the page had already shown got re-tagged via the by-id merge. Reproducer: `svelte-realtime-demo`'s `/demos/from-seq` page, Pause for 5-10s, Resume; pre-fix the rehydrate banner reappears, post-fix the events the server published during the pause stream in tagged `live`. The new resume-grace fixes both: state AND cursors are retained together for `resumeGraceMs`, so the server's delta merges into populated state (no spinner-hang, no false cold-start). The pre-0.5.1 back/forward bug stays fixed -- past the grace window the next subscribe is a true cold start with no stale seq.

## [0.5.4] - 2026-05-17

### Fixed

- **Dev-mode publish-rate sampler no longer pins platform references in Node's timer queue (CRITICAL leak).** Pre-fix, `_activatePublishRateWarning(platform)` armed a `setInterval` whose callback closure strongly captured `platform`, and tracked every activated platform in a strong-reference `Set` (`_publishRateActivePlatforms`). Node's timer queue holds Timer objects alive until `clearInterval` fires; while the timer was alive, the callback was reachable, the captured `platform` was reachable, and the `Set` independently retained it as well. The `_publishRateSamplers` WeakMap above it was rendered useless by both retention paths. Any call pattern that minted a fresh platform per invocation - mainly the framework's own cron tick wrapping `_cronPlatform` with `_cronBus.wrap(_cronPlatform)` on every fire - leaked one platform-plus-helpers graph per invocation indefinitely. At ~7 Hz across typical cron workloads the heap grew by ~100 MB/hour. Surfaced on a deployed demo (`svelte-realtime-demo` admission panel) where `NODE_ENV` was inadvertently unset in the container env, opening the `_IS_DEV` gate in production; root cause was the framework retention path, not the env-var miss. Fix: (1) the sampler callback now holds `platform` via `WeakRef`, derefs on each fire, and `clearInterval`s itself on null-deref (platform was GC'd elsewhere); (2) removed `_publishRateActivePlatforms` entirely; (3) added a per-process `_publishRateEpoch` that `_resetPublishRateWarning` and `live.publishRateWarning(false)` bump - samplers self-clear on the next fire when their captured epoch no longer matches. Net behavioural change: disable / reset takes effect within one `intervalMs` (default 5s) instead of synchronously, but no test in this repo relied on synchronous teardown. WeakMap entries clear naturally as the platform becomes GC-eligible.

- **`server.d.ts` now declares `MAX_PRESENCE_REF` and `MAX_PUSH_REGISTRY` alongside the existing `MAX_AGGREGATE_BUCKETS` declaration.** All three are runtime-exported from `server.js` and documented as importable tunables in README's "Capacity caps" section, but only `MAX_AGGREGATE_BUCKETS` had a matching `.d.ts` entry. TS consumers attempting the documented `import { MAX_PRESENCE_REF, MAX_PUSH_REGISTRY } from 'svelte-realtime/server'` hit a typecheck error even though the import works at runtime. Pure typing fix; no runtime behaviour change.

- **`_respond()` dev-warning text and thresholds re-tuned for the post-0.5 `maxPayloadLength` default.** The warning fired by `_respond()` in `_IS_DEV` for large RPC responses still said "may exceed maxPayloadLength (16KB)" and tripped at array length > 100 or string length > 12,000 - both tuned for the pre-0.5 16 KB cap. Under the 1 MB default the literal number was misleading AND the thresholds fired for ordinary list views (200-item dropdown, paginated page, markdown post body) where the actual response was nowhere near the cap. Reworded message to "may exceed maxPayloadLength (default 1 MB; raise `websocket.maxPayloadLength` in svelte.config.js if needed)" and raised thresholds proportionally to the new 64x-larger cap: array `> 5000` items (was `> 100`) and string `> 800_000` chars (was `> 12_000`). At a typical ~200 B/item, 5000 items is roughly 1 MB; at 800K chars the string is roughly 800 KB. Dev-only behaviour; no production-path change.

## [0.5.3] - 2026-05-17

### Fixed

- **`live.room({ presence })` now uses a cluster-shared Redis HASH for the per-room roster when `platform.redis` (a raw ioredis-shaped client with `hincrby` / `hset` / `hdel` / `hgetall` / `expire`) is wired by the host app.** Pre-fix, the per-room presence ref was an in-process `_presenceRef` Map. Cluster `join` / `leave` events DID fan out via `bus.wrap`, so existing subscribers on every replica saw the live transitions, but the loader returned local entries only - a new subscriber on a replica that had no prior joiners got an empty initial list and any users who joined before its loader ran were invisible until they re-joined. Visible in any multi-replica deploy as "Online" lists that show different users in different browsers and re-shrink to "1 online" (self only) on F5 from a replica with no other connected subscribers. The fix introduces three internal helpers (`_clusterPresenceAcquire` / `_clusterPresenceRelease` / `_clusterPresenceList`) backed by a single per-topic HASH (`__live-presence:{topic}`) with two field shapes per user: `c:{userKey}` for the cluster-wide refcount (atomic `HINCRBY`) and `d:{userKey}` for the JSON-encoded presence data. Cluster transition semantics: only the first replica to take a user's count from 0 to 1 publishes `join`; only the last replica to take a user's count from 1 to 0 publishes `leave`. Per-replica per-user tab refcount and the 5-second grace timer stay in the existing local `_presenceRef` Map; the cluster helpers only fire at local 0<->1 transitions, so a rapid reconnect burst on a single replica still doesn't churn the cluster counter. Loader reads `HGETALL` and reconstructs the `{key, data}` shape the merge:'presence' merge type expects. Without `platform.redis` the helpers fall through to the existing local `_presenceRef` iteration, preserving the zero-config dev path unchanged. Subtle race-safety detail: the acquire writes the `d:` data field BEFORE bumping the `c:` count, so a concurrent loader call (e.g. the same user's own `:presence` stream loader racing the data stream's acquire) cannot observe a count without a data field and return an empty roster - the user's own entry is visible from the loader as soon as the count is visible. The previous warning text "wire `platform.presence` (e.g. svelte-adapter-uws-extensions/presence)" is updated to "wire `platform.redis` (raw ioredis client)" to point at the new convention.

## [0.5.2] - 2026-05-17

### Fixed

- **`live.webhook(...).handle()` now `await`s `config.verify` and `config.transform`.** Pre-fix, both were called synchronously, so an async `verify` (e.g. one that consults a Redis-backed shared-secret store) or an async `transform` (e.g. one that RPUSHes the incoming payload into a cluster-shared list before publishing) returned a Promise that the framework treated as a synchronous result. The subsequent `req.platform.publish(topic, mapped.event, mapped.data)` then read `mapped.event` / `mapped.data` from a Promise (undefined for both), which crashed the adapter's wire-envelope builder in `esc(undefined)`. The original sync-only contract was undocumented and unenforced - any author whose verify or transform happened to call `await` would silently break webhook delivery without any framework-side error. The fix adds `await` to both call sites; sync handlers keep working unchanged because `await` on a non-Promise value resolves to the value itself.

- **Client `mutate()` defaults `_serverValue` to `[]` when `currentValue` is undefined and the merge type expects an array (`crud` / `presence` / `cursor` / `latest`).** Pre-fix, an optimistic mutate fired before the stream's loader had resolved (e.g. on a fast-clicking user, or a loader with a real-Redis round-trip that takes a few ms) captured `_serverValue = currentValue = undefined`. `_replayQueue()`'s `_applyChange(undefined, ...)` then ran the page's optimistic change function with `current = undefined`; idiomatic optimistic changes like `(current) => [...current, item]` throw synchronously on `[...undefined]`. The mutate rejected before the RPC was ever sent, the optimistic UI never appeared, and `tryMutate` style error toasts flashed-and-disappeared faster than test timeouts. The fix treats undefined as an empty array baseline for array-merge types, so the optimistic change has something sensible to spread. The eventual loader response replaces `currentValue` cleanly via the response path, and any still-in-flight optimistic entry replays against the new `_serverValue` when the server's confirming event arrives. Non-array merges (`set`) keep their original behaviour (`_serverValue = undefined`); the page's change function for a set-merge stream gets `current === undefined` and is already expected to handle it.

## [0.5.1] - 2026-05-16

### Fixed

- **Client stream `cleanup()` now resets session-resume cursors (`_lastSeq`, `_lastVersion`, `_schemaVersion`, `_cursor`, `_hasMore`, `_loadingMore`) alongside `currentValue`.** Pre-fix, when a dynamic-topic stream's last subscriber unsubscribed (e.g. a SvelteKit page unmounted), the deferred-cleanup microtask reset `currentValue = undefined` and `store.set(undefined)` but left the resume cursors set to their prior-session values. On the next mount (e.g. browser back / forward to the same page) the cached store's first subscribe sent the stale `seq` to the server, the server's `_executeStreamRpc` treated it as a session-resume, ran `platform.replay.since(topic, clientSeq)` which legitimately returned an empty array (no events occurred between unmount and remount on a quiet topic), and responded `{ data: [], replay: true, seq: currentSeq }`. The client's replay branch then looped over the empty array (zero `_applyMerge` calls) and called `store.set(currentValue)` -- but `currentValue` was still `undefined` from cleanup. Any `{#if $store === undefined}` spinner hung forever. Even when events DID occur during the unmount window (replay returned non-empty), the result was wrong: the user got only the delta since their last seen seq, not the full snapshot they expected on remount. The fix resets all session-resume state inside `cleanup()` so the next subscribe is genuinely fresh. In-session WS reconnects do NOT go through `cleanup()` (the reconnect path at the `status === 'open'` handler keeps `_lastSeq` so the replay-buffer gap-fill works for sleep/wake and transient drops), so the optimization is preserved for the cases it was designed for. Reproducer: open a board page with `{ replay: true }` streams, browser-back, click the same board link -- pre-fix hangs on spinner forever, post-fix loads cleanly.

## [0.5.0] - 2026-05-16

Stable release of the changes described under [0.5.0-next.22](#050-next22---2026-05-16), the changelog heading retained at the published Git head.

## [0.5.0-next.22] - 2026-05-16

### Added

- **`handleRpc()` rejects RPC envelopes whose parsed JSON exceeds a configurable nesting depth.** Pre-fix, an envelope's depth was bounded only by the adapter's `maxPayloadLength` (default 1 MB). A pathologically nested envelope that fit under the byte cap (a few MB of `{"w":{"w":...}}` nests fine) was passed to downstream RPC handlers and to any host-app instrumentation that recursively walks the parsed object - both potential stack-overflow paths. The new `maxEnvelopeDepth` option (default 64, well past any realistic application shape) caps the post-parse depth via an iterative stack-based walk that short-circuits on the first over-depth descendant. Envelopes past the cap are dropped at ingress (the same path as malformed JSON). The check is itself stack-safe so a 100k-deep envelope cannot blow up the depth-checker. Configurable per `handleRpc()` call; rejection is silent (the message was never a valid RPC) - same shape as the existing malformed-JSON path. 5 new regression tests in `test/server.test.js` cover shallow-accept, default-cap rejection, custom cap (lower + higher), and stack-safety on 5000-level-deep input.

- **`live.public(fn)` wrapper + `// realtime-allow-public` source comment + build-time "no _guard" warning.** The default-allow framework posture (any authenticated WS can invoke any registered handler) is the right starting point for "Hello, world" - it matches every other web framework. But quiet defaults are a foot-gun for apps that forget to add an auth gate to a non-trivial module. The vite codegen now emits a soft `console.warn` at build / dev time when a module exports any `live()` / `live.stream()` / `live.cron()` / etc. handlers but has no `_guard` export. The warning names the three opt-out paths: add a `_guard = guard(...)` export, wrap individual handlers in `live.public(fn)`, or add a `// realtime-allow-public` (or `/* realtime-allow-public */`) source comment. `live.public(fn)` is a runtime no-op (returns the handler unchanged) whose only job is intent: this RPC is intentionally public, don't warn. The comment is a lighter module-wide alternative. Runtime semantics are unchanged - the warning is a build-time nudge, not a hard error. 8 new regression tests in `test/vite.test.js` covering warn / suppress-via-guard / suppress-via-public / suppress-via-comment / suppress-via-block-comment / stream-only / verbose-warning-content / mixed-with-public.

### Changed

- **README: new `### Trust model: target.userId is whatever the caller passes` subsection inside `## Server-initiated push` + a one-line forward callout at the section top.** Pre-fix, the `live.push` / `live.notify` docs explained the API shape and the lookup order but never named in one place that the `userId` argument is identity-blind - the framework delivers to whoever is registered under whatever string the caller passes, full stop. The failure mode (a `live.notify({ userId: msg.to }, ...)` handler with a wire-supplied `to`) is the kind of bug that ships unnoticed because the code "looks right." The new subsection names the trust contract (server-trust primitive, caller decides), gives a wrong-way example (DM handler with `msg.to`) and a generic `mustOwnUser(ctx, targetUserId)` helper that names the four common ownership patterns (self-targeted, admin override, tenant peer, otherwise forbid), and enumerates safe vs. unsafe sources of a `userId` value (server-authored DB rows / `ctx.user.id` / verified webhook claims = safe; any wire field without an ownership check = unsafe). Forward-compatible: same contract applies to any future push-target shape (`{ group, role, tenant }`). No code change; docs only.

- **Scaffolded `hooks.ws.ts` from `npx svelte-realtime` now emits a runtime `console.warn` on every accepted connection until the developer deletes the `SCAFFOLD_PLACEHOLDER` marker.** Pre-fix, the scaffolded `upgrade()` returned `{ id: crypto.randomUUID() }` and the only nudge to replace it was a block comment at the top of the file - the kind of thing that decays into invisibility as the developer's eyes glaze over the header to scroll to the function body. Apps that scaffolded, built, and deployed without replacing the hook had no real identity guarantee (every connection got a fresh UUID); the comment-only deterrent provided no runtime signal. The fix keeps the permissive default so the first `npm run dev` works without identity wiring (zero-config "Hello, world" path stays intact), but adds a `const SCAFFOLD_PLACEHOLDER = true;` line whose presence triggers a `console.warn` on every connection: dev terminals get a per-connection nudge, prod log aggregators get unmissable noise until the developer deletes the single marker line. Deletion is the explicit "I have replaced this with real auth" action - it requires a code change, not a comment edit, so it cannot be skipped by accident. The block comment header is also rewritten to name the three real auth patterns (cookie-validated session, JWT/bearer token, signed query token) with concrete `req.getHeader(...)` snippets so the developer has something to copy rather than a vague "replace this!". Both `--template minimal` and `--template example` ship the same hook (the `--template demo` path is unaffected; it clones the external demo repo). `+4 new test cases` in `test/cli.test.js` pin: the three auth patterns are listed by name; the SCAFFOLD_PLACEHOLDER marker is present; the runtime `console.warn` references the file path so the developer can jump straight to it; both templates write the same hook (a regression to per-template hook content would fail this check).

- **`Math.random()` call sites marked as not security-relevant.** Three call sites (`client.js` `_idPrefix` for cross-tab RPC correlation IDs, `client.js` reconnect-jitter pair at attempt-counter < 2 and exponential-backoff branches, `test.js` chaos drop-rate check) all use `Math.random()` for collision avoidance or jitter - none produce auth tokens, session IDs, or values that cross a trust boundary. Comments-only change adding an explicit "not security-relevant" marker at each site so a future contributor reading the code does not "fix" it by swapping in `crypto.randomUUID()` (which would be wasted entropy plus the wrong API for jitter math). No runtime change.

- **CLI `run()` helper builds the child env via `delete env.NODE_ENV` rather than `{ ...process.env, NODE_ENV: undefined }`.** Both forms produce the same child-process env on Node >=22 (Node drops keys whose value is `undefined` from the env it hands to the OS exec call; the child sees `'NODE_ENV' in process.env === false`, not `process.env.NODE_ENV === 'undefined'`). The historical concern that `undefined` serializes to the literal string `'undefined'` does not reproduce in current Node - the historical bug, if it ever existed in production, was patched in an older Node release. The change is therefore semantics-clarity only: `delete env.NODE_ENV` is the unambiguous form that does not depend on Node-internal handling of `undefined` values, so the next reader does not have to look up which Node version started dropping `undefined` env values. No behavior change for any current user.

- **Stream RPC subscribe now routes through `platform.subscribe(ws, topic)` instead of `platform.checkSubscribe` + raw `ws.subscribe`.** Pre-fix, `_executeStreamRpc` called the adapter's `checkSubscribe` (gate-only) and then raw `ws.subscribe(topic)` to perform the actual subscription, which bypassed the adapter's per-connection subscription bookkeeping: `MAX_SUBSCRIPTIONS_PER_CONNECTION` was not enforced for stream-RPC subscribes, the per-connection `subs` Set was not updated, the `totalSubscriptions` counter was not bumped, and the close-hook's `ctx.subscriptions` parameter was missing every stream-RPC topic. Apps that walk `ctx.subscriptions` in a close hook (for per-topic cleanup, audit, billing) saw an incomplete set. The fix replaces the gate + raw subscribe pair with a single `platform.subscribe(ws, topic)` call which runs the same hook chain atomically, enforces the cap, and updates adapter-side state. The optional-chain on `platform.subscribe` keeps older adapters working: if the method isn't there, we fall back to raw `ws.subscribe` and only the in-realtime gates (`__streamFilter`, `live.room({ guard })`) remain the stream-RPC access checks. Test platform mock (`test.js` `createTestEnv()` and `test/helpers/mock-platform.js`) gains a default `platform.subscribe` that delegates to `ws.subscribe` and consults `p.checkSubscribe` if set, so existing denial-injection tests using `p.checkSubscribe = ...` keep working without changes. Two new regression tests in `test/server.test.js` pin: (a) the stream RPC calls `platform.subscribe` (not raw `ws.subscribe`) so the adapter sees the subscription; (b) a `platform.subscribe`-returned denial blocks the loader, suppresses the `__onSubscribe` 'join' broadcast, and surfaces the denial code on the RPC response.

### Fixed

- **`ctx.signal(userId, ...)`, `pushHooks.open(ws, ...)`, and `enableSignals(ws, ...)` now validate the `userId` before interpolating it into a system-topic name (`__signal:${userId}`).** Pre-fix, callers could pass arbitrary strings including CR / LF / NUL / quotes / backslash / oversized values, which would corrupt log lines, escape the `__signal:` namespace, or land in the adapter's topic name as a malformed byte sequence. A guard that shipped earlier blocks user code from publishing to `__`-prefixed topics via `ctx.publish`, but the three server-side builders that LEGITIMATELY publish/subscribe to `__signal:*` were exempt and consumed their `userId` arg unchecked. The fix adds a shared `_validUserIdReason(userId)` validator (rejects: non-string, empty, > 256 chars, control bytes 0x00-0x1F, DEL 0x7F, `"`, `\`) used at all three sites. `ctx.signal` throws `LiveError('INVALID_USER_ID', ...)` on bad input (mirrors `ctx.publish`'s `LiveError('INVALID_TOPIC', ...)`). `pushHooks.open` throws a plain Error (mirrors its existing non-string-throw behavior) but still silently skips null / empty / undefined for the anonymous-connection pattern. `enableSignals` also throws on bad input but still silently skips null / undefined. Non-ASCII bytes are accepted at all three sites for parity with the adapter's `allowNonAsciiTopics` opt-in. `+9 new test cases` covering all three sites x several invalid shapes x clean-userId-accept x anonymous-skip behaviors.

### Security

- **CRUD / presence / cursor merges now strip `__proto__` / `constructor` / `prototype` from envelope data at ingress.** Pre-fix, `_applyMergeFn` (client) and `_applyTestMerge` (test) stored user-supplied envelopes verbatim in reactive arrays without filtering own-property keys that mutate `Object.prototype` via downstream `Object.assign`. The framework itself never spreads stored items (the live exploit surface today is zero), so this is defense-in-depth: a future refactor that introduces `Object.assign({}, item)` or a host-app `for..in` over the array can no longer be made to pollute `Object.prototype` by an attacker landing a row with `JSON.parse('{"__proto__":{"polluted":1}}')` semantics.

  Fix: promoted the existing inline `_safeAssignSnapshot` helper (used by `live.aggregate` snapshot hydration) into a shared module at [shared/safe-assign.js](src/shared/safe-assign.js). The new module exports `safeAssign(dst, src)` (the original behavior), `sanitizeRowData(data)` (returns the input unchanged when no danger keys are present - zero allocation on the hot path - or a sanitized shallow clone with the danger keys stripped), `assertSafeMergeKey(keyValue)`, and the frozen `PROTO_POLLUTION_KEYS` list. The CRUD / presence / cursor branches of `_applyMergeFn` and `_applyTestMerge` now pass `envelope.data` through `sanitizeRowData` before storing or indexing. Arrays are processed element-by-element so the `refreshed` event (which replaces the whole array) cleans each row too. `set` and `latest` merges intentionally skip sanitization to preserve reference identity for callers who depend on `value === data` after a snapshot.

  Performance: 3 x `hasOwnProperty` checks per envelope when the data is danger-key-free (the universal case); zero allocation. One shallow clone when at least one danger key is present (extremely rare in legitimate traffic). The cost is unmeasurable against the surrounding merge-and-broadcast work.

  Apps see no behavior change for any legitimate envelope; the only observable difference is that an attacker-crafted envelope no longer lands in the store as-is. 20 regression tests in `test/safe-assign.test.js` cover the new helper, including an end-to-end PoC that confirms `Object.prototype` is not polluted after the sanitizer + a downstream `Object.assign`.

- **CLI `run()` helper migrated from `execSync` with template-string commands to `execFileSync` with explicit arg arrays.** Pre-fix, every `run()` invocation in `cli.js` assembled a shell-tokenized command string from interpolated variables (`\`git clone ${DEMO_REPO} "${name}"\``, `\`${agent} ${add} svelte-adapter-uws svelte-realtime\``, etc.). The `name` placeholder was already gated by `cli-utils.VALID_NAME_RE` (`/^[a-zA-Z0-9_-]+$/`) and the `agent` placeholder is a 4-value enum from `detectAgent`, so no exploit existed at any current call site - but the shape was fragile: a future contributor adding an unvalidated interpolated arg would reintroduce shell injection at the system-call boundary. The fix flips every call site to `run(file, [...args], cwd?)` so args reach the OS exec call without shell tokenization. Five call sites updated: git clone, sv create scaffold, three package-manager add/install commands. A new `bin(name)` helper resolves npm / pnpm / yarn / bun / npx to their `.cmd` shim names on Windows (Node >=22 EINVALs `.cmd` files under `shell: false`, so the run helper sets `shell: process.platform === 'win32'` per-call on that platform; the args are validated upstream so the DEP0190 escaping caveat does not apply here). Native binaries (git) work as-is on every platform. `+5 new test cases` in `test/cli.test.js` pin the contract: cli.js imports `execFileSync` (not `execSync`); no `run()` invocation uses a backtick template-string first argument; git clone, sv create, and the bin() helper match their expected array-shape signatures.

## [0.5.0-next.21] - 2026-05-14

### Changed

- **Auto-replay routing for `live.stream({ replay: true })`: framework owns the wrapping; user-side `wrapWithReplay` proxies are no longer needed.** Pre-fix, the user was responsible for wrapping the platform with a `wrapWithReplay` proxy at every seam (`createMessage({ platform: wrapWithReplay })` AND `setCronPlatform(wrapWithReplay(platform))`). The docs showed the wrap on the RPC seam only; cron-published events to a `replay: true` topic silently bypassed the buffer because the cron platform was captured separately and never went through replay.publish. The documented three-tier reconnect (`replay -> delta.fromSeq -> rehydrate`) was effectively broken end-to-end for cron-fed streams: pause+resume saw the loader rehydrate but never the buffered backfill. The fix moves replay routing into the framework. `live.stream(topic, loader, { replay: true })` registers the topic at declaration time (or at first-subscribe time for dynamic topic factories). When the adapter exposes `platform.replay`, every framework publish surface (`ctx.publish`, cron auto-publish, `ctx.publish` from inside cron handlers) auto-routes through `platform.replay.publish(...)` for registered topics regardless of which seam the publisher sits on. Users opt out of framework auto-routing by marking their proxy with the exported `WRAPPED_FOR_REPLAY` symbol (back-compat escape hatch); without the marker, the framework's auto-routing would run alongside the user's proxy and double-write to Redis. Most `wrapWithReplay` proxies were doing exactly what the framework now does built-in (regex-match topics + route to replay.publish); the framework's registry-from-declaration approach is more precise (sourced from `live.stream({ replay: true })`, not regex patterns) and removes the asymmetry between seams. Dev-mode warns once per topic when `replay: true` is declared but `platform.replay` is missing, with the install pointer for the replay extension. Production runs silently with zero per-publish overhead (one Map.has check on the publish hot path; gated by the per-topic registry which is empty when no streams use replay). Twelve new tests pin: static-topic ctx.publish auto-routing (1); non-eligible topic falls through to platform.publish (1); cron auto-publish to a replay-eligible topic auto-routes (1); cron auto-publish to non-eligible topic uses bare publish (1); dev-warns ONCE per topic on missing platform.replay (1); WRAPPED_FOR_REPLAY marker defers framework routing (1); dynamic-topic stream registers at first-subscribe time (1); publishBatched fast path is bypassed for replay-eligible topics so the extension stamps seq per-call (1); non-eligible topics still use publishBatched fast path (1); sync throw from replay.publish falls back to platform.publish so no event is lost (1); async rejection from replay.publish surfaces as dev warn but does not break the publisher (1); WRAPPED_FOR_REPLAY exported as stable Symbol.for marker (1). See `MIGRATION.md` for the rationale and migration shape; users without a custom `wrapWithReplay` proxy need to do nothing (the silent-bypass bug is fixed for free); users with one need to either drop the proxy or add the `[WRAPPED_FOR_REPLAY] = true` marker.

## [0.5.0-next.20] - 2026-05-14

### Changed

- **`live.upload`: `configure({ upload: { chunkSize } })` renamed to `frameSize`; framework now guarantees no wire frame ever exceeds the adapter's `maxPayloadLength`.** Pre-rename, `chunkSize` was raw payload bytes per chunk, with no clamp and no warn. A user reading "the adapter cap is 1MB" and setting `chunkSize: 1024 * 1024` was correctly following the docs and silently built frames slightly over the cap (envelope overhead added `12 + argsLen` bytes); uWS evaluated frame size on receive and closed the connection with code 1009. The failure was silent: the client error path never fired because the connection close beat the chunk send-ack. The fix shifts the knob's semantic to wire frame size (matching `platform.maxPayloadLength` 1:1), enforces a hard ceiling at the discovered adapter cap (with a one-time dev warn when clamping kicks in), and subtracts envelope overhead per chunk internally (10 bytes on chunks 1+, `12 + argsLen` on chunk 0; `argsLen` is computed once per upload from the actual args, not budgeted statically). `chunkSize` is accepted as a deprecated alias with a one-time dev warn pointing at the rename; existing config keeps working. The auto path drops the old 0.9 safety factor: frame size auto-defaults to the FULL discovered cap, since envelope subtraction is now done correctly. Eight new tests pin: clamp-down with one-time warn (1); does not warn a second time when the same clamp recurs (1); `chunkSize` alias works + emits one-time deprecation warn (1); `frameSize` wins when both fields set + no deprecation warn (1); per-chunk envelope overhead computed correctly (chunk 0 fills `frameSize` exactly, chunks 1+ leave `2 + argsLen` bytes unused) (1); longer args reduce per-chunk payload size (1); cold-start uses 12KB default + frames fit under it (1); post-discovery uses full cap not 90% (1). Six existing tests updated to use the new `frameSize` semantics via a `frameSizeForPayload(path, args, payloadBytes)` helper that computes the right frame value for a target payload size (replaces hard-coded `chunkSize: 4` patterns). See `MIGRATION.md` for the rationale and migration shape; the value passes through unchanged in nearly all cases.

## [0.5.0-next.19] - 2026-05-13

### Security

- **`live.access.any(...)` / `live.access.all(...)` no longer fail open when sub-predicates are async (HIGH).** Pre-fix, both helpers iterated sub-predicates via `Array.prototype.some` / `every`, which read a `Promise<false>` as truthy and either short-circuited to allow (`any`) or fell through to allow (`all`). Apps composing async predicates inside `any` / `all` (`live.access.any(asyncCheck1, asyncCheck2)`) silently bypassed every gate the developer wrote. An earlier runtime fix closed this for the TOP-LEVEL predicate but not for composed sub-predicates inside `any` / `all`; the docs page warned against this composition. The helpers now return `Promise<boolean>` and `await` each sub-predicate in order, preserving the correct short-circuit semantics: `any` returns `true` on the first truthy sub-predicate (sync or async), `all` returns `false` on the first falsy sub-predicate. Sync predicates work transparently because `await` unwraps non-Promise values.

  Type signatures for `live.access.any` and `live.access.all` widened from `(...predicates: Sync) => Sync` to `(...predicates: Sync | Async) => Async`. Runtime impact: callers using these helpers as a stream `access` option are unaffected (the runtime already awaits the top-level predicate). Callers invoking the returned predicate manually must `await` the result. The `live.access.org` / `live.access.user` / `live.access.role` / `live.access.owner` / `live.access.team` leaf helpers are unchanged (still sync) - the change is composition-only.

## [0.5.0-next.18] - 2026-05-10

### Fixed

- **`StreamOptions.filter` / `StreamOptions.access` / `live.gate` predicate return types widened to `boolean | Promise<boolean>`.** Runtime has been awaiting these predicates since the async-safety fix; the type declarations were stuck on sync-only `boolean`. TypeScript users with async predicates either had to assert their return type or risk the strict-mode error. The `live.gate` JSDoc claiming "Synchronous function checked before subscribing" was also stale; updated.

## [0.5.0-next.17] - 2026-05-10

### Changed

- **Bumped `engines.node` to `>=22.0.0` (was `>=20.0.0`).** Tracks `svelte-adapter-uws` 0.5, which pins `uWebSockets.js` v20.67.0 (Node 20 dropped upstream). Node 22 LTS, Node 24 current, and Node 26 supported. Also bumped `devDependencies.svelte-adapter-uws-extensions` from `^0.5.0-next.8` to `^0.5.0-next.9` to match current published version. See `MIGRATION.md` for the runtime-bump checklist.
- **Refreshed `node_modules` and ran `npm audit fix` to bump transitive `picomatch`, `postcss`, and `vite` past their CVE-affected ranges.** No source change; remaining low-severity advisories all trace to `cookie<0.7.0` via `@sveltejs/kit`.

### Security

- **Aggregate snapshot hydration skips `__proto__` and `constructor` (LOW).** Pre-fix, `Object.assign(entry.state, snapshotState)` accepted any keys present in the snapshot payload. A snapshot returned from a backend (Redis cache, JSON payload from another service) is a hostile-input boundary - a payload like `JSON.parse('{"__proto__":{"polluted":1}}')` would have stamped `polluted` on `Object.prototype`, reaching every other object in the process. Fix: snapshot hydration now copies own enumerable keys via a small helper that explicitly skips `__proto__`, `constructor`, and `prototype`. Both the single-snapshot path (`live.aggregate(..., { snapshot })`) and the per-window snapshot path (`live.aggregate(..., { snapshots: { ... } })`) go through the helper.
- **CLI scaffold `hooks.ws.ts` warns about the no-auth default (LOW).** The scaffolded `hooks.ws.ts` exports an `upgrade()` hook that returns `{ id: crypto.randomUUID() }` - there is no authentication. The file now opens with a multi-line SECURITY comment that explains the default, points to the right thing to replace before deploying, and notes that returning `false` rejects the connection. Apps that ship the scaffold to the public internet without replacing the upgrade hook still have no identity guarantee, but the warning lives at the call site rather than in docs that may never get read.

### Security

- **Global middleware `next()` is single-call-guarded; double-`next()` throws (MED).** Pre-fix, a buggy middleware written as `next().then(() => next())` re-entered the chain and executed the downstream handler twice. Side-effecting handlers (charge customer, send email, increment counter) silently doubled their effects on every request that flowed through the buggy middleware. Fix: each middleware frame in `_runWithMiddleware` now creates its own one-shot `next()`. The second call throws `Error('middleware: next() called more than once. Each middleware must call next() at most once...')` with a clear pointer to the bug. The throw lands inside the user's middleware function (typically caught by the surrounding RPC error handler) so the call fails loud rather than silently doubling. Mirrors the safer guard pattern already in `svelte-adapter-uws/plugins/middleware/server.js`.
- **`ctx.publish()` reserves the `__` prefix for framework-internal channels (MED).** Pre-fix, app code could call `ctx.publish('__signal:victim', ...)` or `ctx.publish('__rpc', { id: 'guess', ok: true, data })` to spoof framework-internal frames. Combined with the wire-side `__`-subscribe block, the only legitimate publisher of system channels should be the framework itself via the lower-level `platform.publish(...)`. Fix: `ctx.publish()` now throws `LiveError('INVALID_TOPIC', ...)` when the topic begins with `__`. Apps that genuinely need to broadcast on a `__`-prefixed topic should reach for the unwrapped `platform.publish(...)` directly so the intent is explicit at the call site. Server-side `live.signal()` and the plugin-side broadcasts (`__presence:*`, `__group:*`, `__replay:*`) are unaffected - they go through `platform.publish()`, not `ctx.publish()`.
- **Realtime rate-limit identity probes `id`, `user_id`, and `userId` (MED).** Pre-fix, the default per-handler rate-limit identity key read only `ctx.user.id`. Apps with sessions whose shape uses the Postgres-convention `user_id` or the camelCase `userId` field fell back to the per-connection guest bucket - defeating per-user rate limits exactly when they mattered most. Fix: `_getIdentityKey` now reads `ctx.user.id ?? ctx.user.user_id ?? ctx.user.userId` (mirrors `_defaultPushIdentify`'s probe order). Apps with custom session shapes can still override via `live.rateLimit({ identity: ctx => ... })`.
- **`live.upload({ reauthEvery })` opt-in re-runs the module guard mid-stream (MED).** Pre-fix, `_startUpload` ran the module guard once at chunk-0 arrival; if the user's session was revoked mid-upload (token expiry, explicit logout, role downgrade) the upload kept running with the original auth grant. Fix: passing `live.upload(handler, { reauthEvery: <bytes> })` re-runs the same guard against the live `ctx` every N bytes received past the last re-auth. If the guard rejects, the upload aborts with the error code (`UNAUTHENTICATED` / `FORBIDDEN`) and the consumer observes the abort signal. Default unset (legacy behavior: guard runs once at chunk-0 only); option must be opted into per upload because not every upload has a meaningful re-auth boundary (write-once short uploads do not need it; long-tail user uploads do). Reauth runs as a fire-and-forget async task off the chunk-receive path so the receive loop stays sync; concurrent re-auths on the same upload are coalesced.
- **Vite codegen path interpolation now JSON-quoted (MED).** Pre-fix, the Vite plugin emitted client stubs and server-bundle registrations as `__rpc('${modulePath}/${name}')` and `__register('${rel}/${name}', ...)`. Both `modulePath` and `rel` are derived from a filesystem walk; on platforms that allow `'` in filenames (Linux, macOS, even Windows) a hostile dependency or co-developer's bad rename could embed a single quote in the path, breaking out of the generated string literal. A working PoC reached RCE in the generated server bundle (`__rpc('x'); globalThis.__pwn=1; ('/ping')`). Fix: every `${modulePath}/${name}` and `${rel}/${name}` interpolation in the codegen now routes through `JSON.stringify(...)`, producing double-quoted JS string literals with proper escaping (matches the pattern already used for `import("...")` resolution). 33 codegen sites swept across `_generateClientStubs` (RPC stubs, stream stubs, channel stubs, binary stubs, upload stubs, derived stubs, room sub-streams, aggregate per-window streams) and the registry-bundle generator (`__register`, `__registerGuard`, `__registerCron`, `__registerDerived`, `__registerEffect`, `__registerAggregate`, `__registerRoomActions`, room sub-handler registrations).

### Added

- **`live.upload({ reauthEvery: number })` option.** Re-runs the module guard against the live `ctx` whenever the upload crosses an N-byte threshold past the previous re-auth. Defaults to unset (legacy behavior).

### Security

- **Stream `access` / `filter` predicates and `live.gate` predicates no longer fail open when async (CRITICAL).** Pre-fix, the wire-RPC stream path read `if (!streamFilter(ctx, ...))` and the SSR mirror read `if (!predicate(ctx, ...))` synchronously. An async predicate returns a `Promise`, which is truthy, which made the deny branch unreachable - async-deny became async-allow. Every stream guarded by `access: async (ctx) => ...` (the idiomatic shape for predicates that consult a DB / session store) silently bypassed the developer's intended gate. Fix: `_executeStreamRpc` and `_runDirectCall` now await the predicate before the truthiness check. The matching adapter-side fix (peerDep `^0.5.0-next.20`) makes `subscribe` / `subscribeBatch` async-safe and `platform.checkSubscribe` returns a `Promise<string|null>` - callers in this package now `await` it. Sync predicates and sync `checkSubscribe` returns are unaffected (await unwraps non-Promise values transparently).
- **`live.idempotent` cache key namespaced by RPC path (HIGH).** Pre-fix, the wrapper used the raw client-supplied `idempotencyKey` as the cache slot regardless of which RPC path was registered with it. A caller running `publicRpc.with({ idempotencyKey: 'abc' })` after a privileged `privateRpc.with({ idempotencyKey: 'abc' })` hit the same slot and read the private result without invoking the public handler. Fix: the wrapper now stamps `__idempotencyPath` on itself when registered (mirrors the existing `__rateLimitPath` propagation) and the cache key sent to `store.acquire(...)` is `'rpc:' + path + ':' + userKey`. Custom `keyFrom` callbacks should still encode tenant scope explicitly (the framework cannot guess the app's tenant shape) but the cross-RPC class is now closed at the framework boundary. Cap added: `idempotencyKey` longer than 256 characters now throws `LiveError('INVALID_REQUEST', ...)` - pre-fix, the stores accepted attacker-supplied 200KB keys.
- **Cache-key shape is NOT backward compatible.** In-flight cache entries from before this release become invisible after deploy (the namespaced key does not match the old un-namespaced key). For Redis-backed stores the old keys eventually TTL out; for in-memory stores the entries clear on process restart.

### Security

- **`live.upload` aggregate pre-handler buffer cap (HIGH).** Pre-fix, every concurrent upload stream got its own 16 MB pre-handler-resolution buffer with no aggregate cap. N concurrent connections opening streamId 0 with a 16 MB chunk-0 payload each = 16*N MB worker memory before any handler-side cap could fire. Default cap raised to 64 MB across all in-flight pending uploads; chunk-0 frames that would exceed are rejected with `OVERLOADED` and the streamId is never registered. Bytes are released back to the accumulator as each upload transitions from pending to running phase, so the cap only bounds the pre-handler window. Tunable via `_setCapsForTest({ uploadPendingMaxAggregate: bytes })` for tests; a runtime option is a follow-up.

## [0.5.0-next.16] - 2026-05-09

### Changed

- **Loud-fail upgrade for two silent-fail edges in the wrapper / RPC surface.** Two unrelated paper cuts that both fall in the same shape: the primitive's contract is correct, but the failure mode is silent and surprising, costing every developer 10-20 min of debug the first time they hit it. (1) `live.idempotent` and `live.lock` now reject unknown config fields at registration time with a cross-helper hint specifically calling out the `key` / `keyFrom` divergence (`live.idempotent` uses `keyFrom`; `live.lock` uses `key`, which accepts a string OR a function). Mistakenly mirroring the wrong helper's shape used to silently fall through to the no-key bypass on idempotent (every call ran unguarded, the one-per-key guarantee broke without warning) or to a different validation error on lock (loud, but only for the specific `key`-required case; typos like `maxWait` for `maxWaitMs` were silent there too). The new error message includes the helper name, the unknown field, the allowed fields, and - for the `key` / `keyFrom` case - a one-line cross-helper note that converts the debug into a 2-second eye-scan. (2) The client-side microtask RPC dedup ([RPC implementation](src/client/rpc.js)) is correct and needed for accidental double-taps, but `Promise.allSettled(Array.from({ length: 25 }, () => buyProduct('phone')))` collapses to one wire request with all 25 promises resolving to the same response and zero diagnostic. The client now logs a one-time `console.warn` on the first coalesce per RPC path per session, with a one-line pointer to `.fresh(...)` (the documented bypass). Dev-only (stripped under `NODE_ENV=production`); both the bare `__rpc` path and the `rpc.with({ idempotencyKey })` path go through the same warn-once gate; double-tap dedup on the same path warns once, never again. Eleven new tests pin: idempotent + lock unknown-field throws with cross-helper hints (4); dev-warn fires once on first coalesce with path + `.fresh` pointer (1); does not warn a second time on the same path within the session (1); does not warn when args differ / no coalesce happens (1); warns separately per path (1); also fires on the `.with({ idempotencyKey })` branch (1); silent under `NODE_ENV=production` (1); `.fresh()` bypasses dedup AND does not warn (1).

## [0.5.0-next.15] - 2026-05-09

### Added

- **`subscribeAt(stream, { schemaVersion })` for end-to-end schema-migration demos and e2e tests** - new module entry `svelte-realtime/test-client` that exports a single helper for constructing a parallel Svelte store at a chosen client-side `schemaVersion`. The helper walks the same wire path as a real reconnecting stale client: a `subscribe { schemaVersion: N }` envelope goes out, the server's existing `_executeStreamRpc` migration codepath sees `clientSchemaVersion < serverVersion`, runs `_migrateData` forward through the registered chain, and returns the migrated payload, which the parallel store renders. Plumbing change in `client.js`: stream factories now stamp `__streamPath` / `__streamOptions` / `__streamArgs` on the returned store (and `__streamIsDynamic` on dynamic factories) so `subscribeAt` can construct a parallel store from a stream reference without forcing the user to repeat the topic path. Also adds an internal `_createStreamAtSchemaVersion` factory and threads an optional `initialSchemaVersion` 4th param through `_createStream` so the very first subscribe envelope carries the chosen version. Use cases: (1) demo pages rendering "what would a stale v1 client see on reconnect right now?" side-by-side with the production v2/v3 store, all auto-updating on shared topic publishes; (2) Playwright e2e specs asserting that the migrate chain produces the expected current-version-shape from a v1-cached subscribe, walking the real wire path rather than a parallel-plumbing helper. Lives in `/test-client` (not `/client`) so the import path is loud at every call site - a public client-side schema-pin would let production code chain through migrations on every fetch, which is wasteful and confusing; schema migration is about long-disconnected clients catching up, not opt-in version pinning. Faithful production semantics: migration is applied ONCE on the initial subscribe response, then subsequent live publishes arrive as raw current-version events and merge into the migrated base, exactly as a real reconnected stale client would experience. Thirteen new tests pin: metadata stamping on static stream / dynamic factory / dynamic cached store; `schemaVersion` carried on the very first subscribe envelope for static and dynamic shapes; `schemaVersion: 0` rides the wire as a real version (not "unset"); parallel store renders a different (migrated) payload than the production store; both stores receive the same publish on the shared topic and update independently; arg validation rejects null / non-stream / bare-writable / missing options / non-integer / negative / non-finite / NaN / Infinity / fractional version inputs.

## [0.5.0-next.14] - 2026-05-08

### Changed

- **`live.push` now rejects with structured `LiveError` codes for every failure mode**, removing the message-substring sniff that callers needed for deadline expiry. Deadline expiry from the adapter primitive (`Error('request timed out')`) and any remote-registry rejection that uses the same wording are translated to `LiveError('TIMEOUT', ...)` - message text is preserved verbatim on `.message` (so existing `err.message.includes('timed out')` callers keep working) and the original error rides on `.cause`. Argument-validation throws (bad target / event / options / `timeoutMs`) lift from plain `Error` to `LiveError('VALIDATION', ...)`; `live.notify`'s validation throws lift to the same code for parity. Other rejection sources are untouched: a recipient-thrown `LiveError` propagates as-is (no double-wrap), `Error('connection closed')` from the adapter passes through, and registry-layer offline rejections keep whatever shape the registry chose. The full `live.push` failure surface now discriminates via `err.code` (`VALIDATION` / `NOT_FOUND` / `TIMEOUT` / caller-defined), matching the rest of the framework's error surface (`UNAUTHENTICATED` / `FORBIDDEN` / `RATE_LIMITED` / `LOCK_TIMEOUT` / etc). Six new tests pin the new contract: TIMEOUT translation on the local adapter path with verbatim message preservation, non-timeout adapter errors (e.g. `'connection closed'`) passing through unchanged, recipient-thrown `LiveError` not double-wrapping, TIMEOUT translation on the remote-registry path, non-timeout remote-registry errors passing through, and recipient-thrown `LiveError` from a remote-registry response not double-wrapping. Existing validation tests upgraded to also assert `code === 'VALIDATION'` (push) / synchronous `LiveError` instance (notify).

## [0.5.0-next.13] - 2026-05-08

### Added

- **End-to-end upload coverage against the production build.** Four new Playwright tests in `test/e2e/uploads.spec.js` exercise `live.upload` against both the Vite dev server AND the built production server (svelte-adapter-uws output via `node build/index.js`), proving the wire format, the chunk pump, the cancel-control-frame routing, and the progress event chain all round-trip cleanly through the bundled `ws-handler.js` path. Tests cover: single-chunk happy path with byte-content verification, multi-chunk with explicit small `chunkSize` (5 sequential frames for a 20-byte payload at 4-byte chunks), `cancel()` mid-upload rejecting with `RpcError('CANCELLED')`, and progress events with strictly-increasing `sent` counts. Total e2e suite is now 28 specs (14 dev + 14 prod), all green. Test fixture adapter bumped to `^0.5.0-next.19` to match this release's peer-dep, picking up the binary `sendQueued` fix without which `live.upload` chunks were silently text-frame-mangled to `'{}'`.

### Fixed

- **Vite plugin: SSR stub generation diverged from client stub classification, breaking pages that subscribe to ctx-only-topic streams during SSR.** The `0.5.0-next.8` plugin upgrade taught the client-side classifier (`_isDynamicExport`) that single-arity ctx-only topic functions like `(ctx) => 'inbox:' + ctx.user.id` are *static* (no client args, secure-by-construction), so the client stub became a `StreamStore` (readable directly) instead of a factory. The SSR stub generator (`_generateSsrStubs`) was missed in that pass and continued to use a coarse arity-blind regex (`DYNAMIC_STREAM_RE`) that tagged ANY function-form first arg as dynamic. Result: client said "static StreamStore", SSR said "factory function", and `$inbox` during SSR rendering called `factory.subscribe(...)` - crashing every affected page with `TypeError: store.subscribe is not a function` and a 500 response. Affected since next.8. Fix unifies both paths through the canonical `_isDynamicExport` classifier with a single source-of-truth - one classifier, both call sites, no possibility of drift. Two new regression tests pin: SSR stub uses static `readable(undefined)` shape for ctx-only topics matching the client-side `__stream(path, options)` (no trailing `, true`); SSR stub uses factory shape for ctx + client-arg topics matching the client-side `__stream(path, options, true)`. Updates the test fixture's `auth/+page.svelte` to drop the stale `inboxFor()` factory call now that the import is correctly typed as `StreamStore` end-to-end.

- **Vite plugin: server-side `__register` was missing for `live.upload()` exports.** The codegen at `vite.js:1117` emitted client-stub `__upload(path)` lines correctly but never matched the upload pattern in the server-side registry generation block (`vite.js:1877`), so resolved upload paths returned `null` from `_resolveRegistryEntry` - i.e. the server saw the chunk frame, looked up the path, and silently dropped the upload after responding `NOT_FOUND` (or hung when the response routing missed). Bug surfaced only in end-to-end tests against the built production registry; unit tests passed because `__register` was called by hand. Adds the missing detection block alongside the existing binary one. Same module path / lazy loader pattern as live.binary; nothing else to wire.

- **Backpressure-aware paced sending for `live.upload` chunks.** The client pump now checks `conn.bufferedAmount` (svelte-adapter-uws/client `0.5.0-next.19+`) after every chunk and pauses sends when the WS send queue exceeds a high-water mark, resuming when it drops below a low-water mark. Defaults: 4MB high-water, 1MB low-water, 50ms drain-poll interval. Configurable via `configure({ upload: { highWaterMark, lowWaterMark } })`. Keeps the browser send buffer bounded regardless of file size: a 1GB upload over a slow connection no longer materialises 1GB in the browser's send queue, which used to manifest as memory pressure on the tab and stalled UI rendering. Pacing is graceful on `cancel()` (the wait loop exits promptly and the cancel-control-frame still goes out), on disconnect, and on terminal close. Falls back to the previous unbounded-queue behaviour when the adapter does not expose `bufferedAmount` (older versions). Three new tests pin: pacing kicks in when `bufferedAmount > highWaterMark` and resumes when it drops below `lowWaterMark`, no-op when `bufferedAmount` is undefined, exit-promptly on cancel during pace.

### Changed

- **`peerDependencies` bump: `svelte-adapter-uws` `^0.5.0-next.17` -> `^0.5.0-next.19`.** Picks up four `live.upload`-shaped additions from the adapter: (1) the default `maxPayloadLength` raise from 16KB to 1MB, which lets `live.upload`'s auto-discovery upgrade chunk sizes from 12KB to ~943KB on the second upload onwards (~80x throughput improvement on subsequent uploads vs the conservative default); (2) `platform.maxPayloadLength: number` and `platform.bufferedAmount(ws): number` for backpressure-aware framework code; (3) `conn.bufferedAmount` getter on the client connection object, used by this release's paced-sending feature. Apps still on adapter `next.17` or earlier need to bump their adapter dep when they upgrade this one; the auto-discovery and paced-sending fall back to safe defaults if not present.

- **`live.upload` Vite plugin client-stub generation for `live.upload()` exports.** Mirrors the existing `live.binary` detection: regex-detect `export const NAME = live.upload(...)` in the live folder, emit `export const NAME = __upload('module/NAME');` in the generated client stub, and emit a typed `.d.ts` declaration `export const NAME: (source: Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>, ...args: any[]) => UploadHandle<any>;` referencing the new `UploadHandle<T>` interface from `svelte-realtime/client`. Three contract tests pin: client-stub generation for upload exports, mixed binary + upload in the same module, and `.d.ts` emission with the `UploadHandle` import. With this, the public surface is one import: `import { avatar } from '$live/uploads'` then `await avatar(file, name, mime)` - no client wiring, no path strings to keep in sync, full editor autocompletion on the typed callable.

- **Auto-discovery of adapter `maxPayloadLength` for upload chunk sizing.** The server reads `platform.maxPayloadLength` on first contact and piggybacks it as `__cap` on the first upload-response envelope per WS (tracked via `WeakSet`, omitted on subsequent responses to keep the wire clean). Client caches the value globally and computes `chunkSize = floor(maxPayloadLength * 0.9)` on every new upload, so the SECOND upload onwards uses near-optimal chunks without any user configuration. The first upload uses the conservative 12KB default. User-configured `configure({ upload: { chunkSize } })` always wins over discovery - explicit beats auto. Two server tests pin: `__cap` appears in the first response when `platform.maxPayloadLength` is set, and is omitted on subsequent responses to the same WS. Four client tests pin: 12KB default is used pre-discovery, post-discovery uploads use 90% of the announced cap (verified by chunk-count behaviour on a 800KB payload), user-configured wins over discovered, and a late response (after handle settled via cancel) still updates the cache for future uploads. The cap is also extracted at the listener level (not the handle level), so cancelled uploads' late server responses still teach the client about the server's frame size. Net effect: configure-free deployments get optimal chunk sizes after one round-trip; on a 1MB-cap adapter that's an 80x throughput improvement on subsequent uploads vs the conservative default.

- **Client-side `__upload(path)` factory + `UploadHandle` for streaming uploads.** The browser counterpart to the server-side primitive. `__upload(path)` returns a callable: `(source, ...args) => UploadHandle` where `source` is `Blob` / `File` / `ArrayBuffer` / any `ArrayBufferView` / `ReadableStream<Uint8Array>` and the rest of the positional args are forwarded to the server handler exactly like a normal RPC call. The handle is a thenable (`await handle` resolves with the server's return value or rejects with `RpcError`), an event emitter (`handle.on('progress' | 'complete' | 'error' | 'cancel', cb)` returning an unsubscribe), and abortable (`handle.cancel(reason?)` sends a `0x02` cancel frame and rejects with `RpcError('CANCELLED')`). Synchronous getters for `sent`, `total`, `chunks`, `progress` (0..1, undefined when total isn't known), `bytesPerSec` (smoothed over the last second), and `streamId` / `streamIdHex` for log correlation. Auto-starts on creation but pump kickoff is microtask-deferred so listeners attached on the same line as construction never miss early events. AbortController integration is one line: `ac.signal.addEventListener('abort', () => handle.cancel())`. Source normalisation handles all five input types via a single `_chunkUploadSource` async-iterator - Blob slicing is lazy (no full materialisation), `ReadableStream` is re-chunked to a fixed `chunkSize` so the producer's chunk boundaries don't matter, source-iter throws are caught and surfaced as `RpcError('SOURCE_ERROR')` after a best-effort cancel-frame to the server. Disconnect mid-upload rejects with `RpcError('DISCONNECTED')` in step with how RPCs are drained today; terminal close (`conn.ready()` rejection) drains uploads similarly with the underlying error code (`CONNECTION_CLOSED`). Default chunk size is 12KB - chosen to fit comfortably under the current `svelte-adapter-uws` `maxPayloadLength` cap (16KB) with room for the 12-byte frame header and the args JSON; raise via `configure({ upload: { chunkSize: 1024 * 1024 } })` once the adapter cap is bumped or auto-discovered. Sixteen contract tests pin: single-chunk happy path, multi-chunk with sequential `seq` and `isLast` only on the last frame, empty source emits one chunk-0-with-isLast frame and no payload, all five source types round-trip correctly, server error response surfaces the right `RpcError.code`, `cancel()` sends the `0x02` frame and rejects, disconnect rejects in-flight uploads, progress events carry `sent / total / percent / chunks`, `complete` / `cancel` / `error` event ordering is `cancel -> error`, AbortController integration via `cancel()`, concurrent uploads get unique streamIds, envelope routing ignores unknown streamIds, unsupported source types surface as `SOURCE_ERROR`. The Vite plugin client-stub generation lands in a later release; until then, hand-roll `const avatar = __upload('routes/avatars/upload/avatar')` next to your handler imports.

- **`live.upload(handler, options)` - streaming uploads as a first-class primitive (server-side).** New top-level registration alongside `live.binary` for the streaming case where `live.binary`'s atomic-one-frame contract starts to hurt: file uploads, large protobuf bundles, anything where the client wants progress, cancellation, and bounded server memory rather than "buffer the whole thing then call the handler". Wire format is a compact 0x01 chunk frame (10 bytes overhead per chunk, 0.015% on 64KB chunks) with chunk 0 carrying the rpc path + args header, plus a 0x02 control frame for client-side cancellation. Server side handles routing, capacity caps, async-iterable wrapping, abort plumbing, and cleanup-on-disconnect. Handlers consume `for await (const chunk of ctx.stream)` and return a JSON-serialisable result like a normal RPC; `ctx.signal` is an `AbortSignal` that fires on client cancel, WS close, or any cap exceeded mid-stream. Three caps with sensible defaults: `maxSize` (per-upload byte cap, 100MB), `maxConcurrentPerSession` (4), `maxConcurrentTotal` (unbounded; opt-in for capacity protection). A `maxBufferedChunks` cap (64) bounds memory if the handler stops draining. Pending-phase memory is bounded by 16MB / 64 chunks while the handler is being resolved so an unauthenticated client can't dump bytes at a non-existent path before path-resolution rejects. Frames with reserved flag bits are dropped (forward-compat for future flags). Drains in-flight uploads on the existing `close(ws, ctx)` hook so a single `export { close } from 'svelte-realtime/server'` wires everything as before. 18 contract tests pin: single-chunk happy path, multi-chunk arrival order, empty upload, positional args, out-of-order rejection, duplicate streamId, NOT_FOUND, "not an upload endpoint", initial / mid-stream PAYLOAD_TOO_LARGE, cancel via control frame (with handler signal aborting), connection close (with handler signal aborting), `maxConcurrentPerSession`, `FLOW_BACKPRESSURE`, LiveError propagation, INTERNAL_ERROR no-leak path, malformed-frame drop (reserved bits), and interleaved multi-stream routing per-WS. A client wrapper and generated Vite stubs come in a later version; until then, raw-frame access works and the test suite is the canonical wire-format reference.

- **`live.notify(target, event, data)` for fire-and-forget server-initiated delivery** - the counterpart to `live.push` for cases where the caller doesn't need a reply (progress notifications, "upload complete" pings, "new message available" hints, cron-driven price ticks fanned out to many users). Returns `Promise<void>` that resolves once the envelope is dispatched. Never rejects in normal operation: offline user, timeout, client handler error, cluster-route failure - all silent by design. The caller chose `notify` exactly because they don't want to deal with delivery state. Validation throws synchronously for programming errors (bad target, empty event name) - those are bugs at the call site, not request failures, and should surface loud. Wire shape is identical to `live.push` today (same `onPush(event, handler)` dispatcher client-side); the implementation discards the reply via a bounded internal timeout. When the adapter ships a true no-reply primitive in a future release, internals swap with no caller-side change. The `live.push` validation error message now points at `live.notify` directly so users hitting `live.push({ timeoutMs: 0 })` (which throws because `timeoutMs` must be positive) get a one-line fix, instead of the silent foot-gun where wrapping the throw in `.catch(() => {})` swallowed it and the push never fired.

## [0.5.0-next.12] - 2026-05-08

### Added

- **`configureCron({ bus })` for cluster-wide cron fan-out.** Mirror of `configurePush({ remoteRegistry })` for the cron path. With a leader configured, only the elected worker fires - but that worker's publishes only reached uWS subscribers on its own process; subscribers on non-leader instances saw nothing because no other worker independently produced the publish. The new `bus` field on `configureCron` plugs in the extensions-package pubsub bus (`svelte-adapter-uws-extensions/redis/pubsub` or `redis/sharded-pubsub`) so every cron fire wraps the captured platform with `bus.wrap(platform)` before publishing - both the `return value` auto-publish AND the cron handler's `ctx.publish(...)`. Wraps fresh per fire (cheap object-literal allocation, only happens at cron firing rate - 1Hz worst case for 6-field schedules) so any platform / bus mutation is picked up live without caching staleness. svelte-realtime consumes the bus structurally as `{ wrap(platform): wrapped }` - the same single-method shape used for `PushRemoteRegistry` - so any pubsub primitive that conforms works; the realtime layer never imports the extensions package directly. Why this is cron-specific: derived / aggregate watchers re-publish through the realtime-wrapped `platform.publish` captured at activation time, and every instance sees the source-topic firehose via its own bus subscriber and computes derived locally; bus-relaying derived publishes would cause double delivery. Cron is different because only the leader fires it, so the leader's publish must relay or remote subscribers see nothing. Single-instance dev (no `bus`, no `leader`) keeps using the raw platform with zero overhead.

- **Warn-once diagnostic for `configureCron({ leader })` without `bus`.** Setting `leader` declares cluster intent; not also wiring a `bus` means leader-only cron ticks publish on the elected worker only and remote subscribers will see nothing. Almost always a configuration bug. The warning fires once per process at `configureCron` call time, dev-only, with a pointer to the cluster-cron documentation; reset by `_clearCron` so HMR / tests get a fresh slate. Suppress via fixing the wiring rather than via a flag.

### Changed

- **`configureCron` now accepts a partial config**: at least one of `leader` or `bus` must be present (the previous "leader is required" rule has loosened to "either field, or both"). `configureCron({ bus })` alone is a valid shape for clustered apps that want the cron fan-out but stay single-firing-everywhere (uncommon but valid). Existing call sites that pass `{ leader: ... }` are unchanged. The validation error message updated from `"config must include a leader field"` to `"config must include at least one of leader or bus"`.

- **`peerDependencies` bump: `svelte-adapter-uws` `^0.5.0-next.15` -> `^0.5.0-next.17`.** Picks up two pure bug-fix releases from the adapter that downstream consumers of this package will hit: (1) **next.16** - `client.send` and `client.sendQueued` no longer mangle `ArrayBuffer` and `ArrayBufferView` payloads into the literal text `'{}'` via `JSON.stringify`. The mangling silently broke every `live.binary` RPC end-to-end - binary frames reached the wire as 2-byte text, the server's `handleRpc` failed its envelope check, the client-side promise hung to its 30s timeout. Pure unblock for the binary path with zero behavior change for current text callers. (2) **next.17** - the adapter's Vite plugin no longer drops its `ws-handler` entry under SvelteKit + Vite 7's environment API. Pre-fix, every shared module imported by both `hooks.ws` and SvelteKit routes was duplicated in the build output (each with its own singleton state); concrete impact for production deployments using Prometheus metrics: a registry exported from `src/lib/server/metrics.js` and imported by both `hooks.ws` (where this package's `wirePublishRateMetrics` and `connectionMetricsHook` write counters) and a `/metrics` route (where `metrics.export()` serializes them) became two disjoint registries - the `/metrics` scrape returned headers but no values. Same shape for any in-memory cache, leader-election state, or other singleton shared between hooks.ws and routes. No code change is required on this package's side - the bumped peer-dep range just documents which adapter version unblocks the canonical metrics-route + cluster-cron demo wiring.

## [0.5.0-next.11] - 2026-05-07

### Fixed

- **`pushHooks.close` now drains stream-subscription bookkeeping in addition to the push registry, so a single hook re-export covers both concerns.** The `live.push` JSDoc and README examples have always recommended `export const close = pushHooks.close;` as the canonical wiring - but `pushHooks.close` was push-only, leaving stream-subscription bookkeeping (`_topicWsCounts`, silent-topic watchdogs, `__onUnsubscribe` callbacks) un-drained. In short-lived test pages and e2e flows this manifested as a 30s-delayed flurry of `[svelte-realtime] Topic 'X' has subscribers but no events arrived within 30000ms` warnings firing AFTER every page closed - one warning per topic the page had subscribed to. The disarm path itself was already correct (`_disarmSilentTopicWatch` at `server.js:746`, wired into both per-topic unsubscribe and hard-close at `server.js:1133` and `server.js:6406`); the gap was that the realtime `close` hook never ran for users who followed the JSDoc example. Two-line fix: (1) the realtime `close(ws, ctx)` now also drains the per-userId push registry, so a single `export { close } from 'svelte-realtime/server'` covers everything; (2) `pushHooks.close(ws, ctx)` routes through the realtime `close` when the adapter passes `ctx` (production), so the existing JSDoc-style `export const close = pushHooks.close` re-export gets the same full cleanup with no doc-ordained migration. Direct one-arg `pushHooks.close(ws)` calls (tests, custom flows) still work as push-only via a fallback branch. Idempotent across repeat calls and across users who explicitly compose both hooks; both registries are clean either way. Six new contract tests pin: pushHooks.close drains the silent-topic watchdog under ctx; pushHooks.close drains push registry; pushHooks.close(ws) without ctx still drains push (legacy call shape preserved); realtime `close(ws, ctx)` drains push too; manual composition of both is idempotent; ctx-omitted call doesn't crash on missing platform.

### Changed

- **`devDependencies` bump: `svelte-adapter-uws-extensions` `^0.5.0-next.6` -> `^0.5.0-next.8`.** Picks up `createLeader(redis, options?)` from extensions next.7 (the canonical implementation already referenced from this package's `configureCron({ leader })` JSDoc and README) and the task-runner observability surface from extensions next.8 (`tasks.ready/list/counts/takeover`, `onStateChange` callback, `createPgClient({ pool })` overload - not consumed by this package directly, but available downstream now). All 1077 tests continue to pass under the new dev-dep tree.

- **`peerDependencies` bump: `svelte-adapter-uws` `^0.5.0-next.14` -> `^0.5.0-next.15`.** Aligns the peer-dep range with the `init({ platform })` and `shutdown({ platform })` lifecycle hooks shipped in adapter next.15, which this package's `0.5.0-next.8` documented as the canonical wire-up site for `setCronPlatform` and `live.configurePush({ remoteRegistry })`. Apps still on adapter next.14 need to upgrade their adapter dep when they upgrade this one; the legacy `open(ws, platform)` wire-up path still works on either adapter version.

## [0.5.0-next.10] - 2026-05-07

### Fixed

- **`_activateDerived(platform)` from `init({ platform })` now installs the publish-wrap for static aggregates / effects / derived too, not just dynamic-derived.** Latent bug surfaced by `0.5.0-next.9`'s windowed-aggregate adoption pattern (the canonical `/demos/topk` shape - one cron firehose feeding a windowed aggregate, with no client connections active during the boot window). Previously: `_activateDerived` early-returned when every source-watch index was empty; the static aggregate / effect / derived registration paths populated those indices later (via the lazy queue draining on first cron tick / RPC, or via the dev-mode SSR-load fallback) but had no late-activation hook to install the wrap retroactively. Only the dynamic-derived bind path had that hook (an open-coded copy at the per-instance bind site). Cron-driven publishes that fired before the first WS connection silently bypassed every watcher; manifest as empty leaderboards plus a `silentTopicWarning` after 30s. Two-part fix: (1) a new `_maybeLateActivate()` helper installs the wrap when a registration lands after `_activateDerived` ran against an empty registry, called from `__registerAggregate` (single-state and windowed paths), `__registerEffect`, the static branch of `__registerDerived`, and the existing dynamic-derived bind path (open-coded copy replaced with the helper for DRY). (2) An eager `_hasLazyReactive` flag is set the moment any reactive registration hits the lazy queue (mirrors the pre-existing `_hasDynamicDerived` flag's behavior, which had this signal for derived but not for aggregate / effect); `_activateDerived`'s gate consults it so the wrap installs synchronously in `init` rather than waiting for the lazy queue to drain. The two parts are belt-and-braces: the eager flag handles the canonical `init -> first cron tick` flow; the helper handles direct-registration paths and any timing edge that escapes the eager flag. Both are idempotent against `_activatedPlatforms`. Failure mode if the user never calls `_activateDerived` is unchanged: no wrap installs (the helper short-circuits on `!_derivedPlatform`), and the existing missing-`_activateDerived` warning at first dynamic-derived subscribe still fires. Eight contract tests pin: post-activate registrations for aggregate / windowed aggregate / static derived / effect all receive publishes; lazy-queue + activate-during-the-window installs the wrap; multiple registrations don't double-wrap; never-activate stays unwrapped; dynamic-derived bind path still works through the shared helper.

## [0.5.0-next.9] - 2026-05-07

### Added

- **`live.aggregate({ windows })` for native time-windowed aggregations.** New optional `windows` config maintains one state slice per declared window with its own output topic at `${topic}:${windowName}`, replacing the 4-registrations-and-hand-rolled-bucketing dance every leaderboard / trending / activity-feed surface previously required. Three window types ship: `lifetime` (never resets; named output for symmetry), `tumbling` (boundary-anchored via `period: 'minute' | 'hour' | 'daily' | 'monthly'` with optional `tz` for IANA-zoned boundaries, or `durationMs + anchor` for arbitrary fixed periods anchored to a custom epoch), and `sliding` (hop-window with `durationMs + slideMs` partitioning state into `ceil(durationMs / slideMs)` buckets, rotating on each slide tick). On boundary cross the closing tumbling window publishes one final pre-reset state before `init()` clears it for the new window. Sliding windows are not snapshot-restorable (the hop ring is tied to wall-clock time); tumbling and lifetime accept per-window restore via the new `snapshots: { [windowName]: () => Promise<state> }` option that hydrates in parallel during registration. Per-window debounce overrides via `WindowSpec.debounce` (e.g. zero on `last10min` for real-time trending, 100ms on `today` where staleness does not matter). Boundary calculation uses `Intl.DateTimeFormat` for DST-correct, leap-day-correct, leap-second-irrelevant zone arithmetic with no third-party dependency. Both runtime stub generation and `.d.ts` emission in the Vite plugin handle the namespace-object shape so `import { trending } from '$live/topk'; trending.last10min.subscribe(...)` Just Works on the client; SSR stubs follow the same namespace shape with one `readable(undefined)` per window. Strict superset of the current API: `windows` defaults to absent and the single-state path is unchanged.

- **`combineSum` / `combineMax` / `combineMin` / `combineCounts` / `combineMerge` exports** from `svelte-realtime/server`. Pass any of these as a reducer's `combine` field for sliding windows - they cover the common reducer state shapes (number sum, number max/min, `Record<string, number>` aggregation, last-write-wins object merge). Hand-roll your own `combine(...buckets)` for non-trivial reducers (top-K, percentile sketches, custom shapes) - the escape hatch is fully intact.

- **`MAX_AGGREGATE_BUCKETS` capacity cap** (default 1000) caps a single sliding window's hop-bucket count. Validated at module-load time with a clear error pointing at the offending window name; refuses to register so a mistake like "1ms slide on a 1s window" never silently allocates an oversized ring. A 10-hour sliding window with 1-minute slides uses 600 buckets, well under the cap.

- **Module-load validation for windowed aggregate configs.** Sliding windows without a `combine` on every reducer that has `reduce` throw at registration with the offending field name and a pointer to the built-in helpers. Tumbling specs require exactly one of `period` or `durationMs`. Unknown `type` values throw with the supported set in the message. Failing fast at module load is the difference between "the demo never boots and prints a clear stack trace" and "the demo boots and silently drops events into a non-existent bucket array."

### Documentation

- **README "Time windows" section under Aggregates** documents the three window types, the `combine`-helpers table, per-window snapshot semantics, the cluster-mode constraint (fanout-to-every-worker source topics required for cross-worker convergence; sharded sources will diverge until a future `configureAggregate({ leader })` lands), and the capacity bound.

## [0.5.0-next.8] - 2026-05-07

### Added

- **`configureCron({ leader })` for cluster-mode cron leader-election.** New top-level export gates the cron tick on a synchronous `() => boolean` predicate. Without it (the default), every worker fires every registered job on every matching tick - the correct single-process and dev behavior. With it, only the worker whose `leader()` returns truthy proceeds to evaluate per-job schedules; the rest exit the tick with a `cron{status:'not-leader'}` metric increment. svelte-realtime intentionally does not bundle the leader implementation - the cluster transport (Redis or otherwise) is downstream of the realtime layer. Canonical implementation lands in `svelte-adapter-uws-extensions/redis/leader` (Redis SETNX lease with background renewal); this slice ships only the consumption hook so the realtime package stays Redis-free for single-process apps. Pass `null` (in place of the whole config) to clear and revert to the default. Failure modes: a throwing `leader()` is fail-closed (skip the tick, `cron{status:'leader-error'}` metric, `console.error` in dev) - better to miss a tick than to double-fire because the leader-election machinery is broken; a non-boolean falsy return is treated as "not leader." Documented for both cluster styles svelte-adapter-uws supports: `CLUSTER_MODE=reuseport` on Linux (N kernel workers per replica) and acceptor mode on Windows / macOS (N internal workers per process), with multi-replica Docker compounding the count.

### Changed

- **`setCronPlatform` and `live.configurePush({ remoteRegistry })` recommended call site moved from `open(ws, platform)` to `init({ platform })`.** Requires `svelte-adapter-uws >= 0.5.0-next.15`, which adds the `init` lifecycle hook that fires once per worker after the listen socket is bound and before any upgrade / open / message hook runs. Calling these from `init` eliminates the boot-to-first-connect window where cron ticks were no-ops and `live.push` could not reach cross-instance users. README and JSDoc for both functions now lead with the `init` example; the legacy `open` call site continues to work and is documented as the fallback for older adapter versions. No code change is required to keep working on older adapters; the recommendation is purely about the canonical example users will copy when wiring fresh.

### Fixed

- **`live.configurePush()` typings now accept `remoteRegistry` and treat both fields as optional.** `server.d.ts` typed `identify` as required and omitted `remoteRegistry` entirely, so the documented cluster-routing call shape (`live.configurePush({ remoteRegistry: registry })`) hit a TS error on the important line of every README copy-paste, and identify-less identify-only callers had to assert their way past a phantom required field. The runtime accepts either field individually and rejects only when neither is present (a `{}` argument). Typed surface now mirrors that contract via a discriminated union: `{ identify: ...; remoteRegistry?: ... } | { identify?: ...; remoteRegistry: ... } | null`, so `live.configurePush({})` becomes a compile-time error and `live.configurePush({ remoteRegistry: registry })` typechecks cleanly. The new structural `PushRemoteRegistry` interface describes the consumed surface (`request<TReply>(target, event, data?, options?)`) without taking a hard import dependency on `svelte-adapter-uws-extensions/redis/registry`, so any registry implementation that conforms is accepted.

- **Vite plugin classifies single-arity `(ctx) => topic` topic-fns as static streams instead of dynamic factories.** `_isDynamicExport` previously returned true for any function-form first argument regardless of arity, so the natural per-user / per-tenant shape `live.stream((ctx) => 'events:' + ctx.user.id, async (ctx) => loadEvents(ctx.user.id), { merge: 'set' })` produced a factory-shaped client stub typed as `((...args: any[]) => StreamStore<any>) & { load(...) }` - which the type-checker rejected on `myStream.subscribe(...)` and which threw `TypeError: myStream.subscribe is not a function` at runtime in plain JS. The stub is now arity-aware via the existing `_isCtxParam` check, mirroring the server's existing `_callTopicFn` / `_tagTopicFn` arity-dispatch contract: 0-param topic-fns and 1-param ctx-only topic-fns (named `ctx` / `context` / `_ctx`, or typed as `Ctx` / `Context` / `RequestContext` / `ServerContext` / `LiveContext`) are static; everything else (1 non-ctx param, 2+ params, destructured first param) stays dynamic. Beyond fixing the broken client stub, this removes the security trap the previous workaround invited: pushing the userId out to a client-supplied arg required a hand-rolled `if (userId !== ctx.user?.id) throw new LiveError('FORBIDDEN', ...)` identity check that the type system could not enforce, and forgetting it let any client subscribe to any user's stream by passing the target userId. The static `(ctx) => topic(ctx.user.id)` form is secure-by-construction: the topic is computed server-side from the authenticated `ctx.user`, with no client-controllable parameter that could be tampered with. Applies to `live.stream`, `live.channel`, and `live.derived` across both runtime stub generation and `.d.ts` emission. 10 new tests in `test/vite.test.js` cover: `(ctx) => topic`, `()` zero-param, `(context)` / `(_ctx)` alternate names, `(ctx: LiveContext)` typed, async `(ctx) => ...`, non-arrow `function (ctx) { ... }`, `(roomId)` single non-ctx param staying dynamic (server interprets as omitted-ctx + 1 client arg), `({ roomId })` destructured staying dynamic via the existing safe fallback, and `.d.ts` emission confirming `StreamStore` rather than the factory shape.

- **`live.cron` "fired but no platform captured" warning is now deduped to once per process lifetime.** With a 6-field schedule registered the tick runs at 1Hz, so before this fix a server idle from boot until the first WebSocket connection emitted this warning every second - producing hundreds of identical lines in stderr that drowned out other diagnostics. The warning now fires once and stays silent until `setCronPlatform(platform)` is called or `_clearCron` resets state (HMR / tests). Reset on platform capture so a defensive future platform-loss re-arms it; reset on `_clearCron` so test isolation is preserved. The warning copy is also updated to point at the `init({ platform })` hook (svelte-adapter-uws >= 0.5.0-next.15) as the canonical wire-up site, with the older `open(ws, platform)` hook called out as the fallback. Pre-existing behavior of `_IS_DEV`-gating the warning is unchanged - production never saw the spam.

## [0.5.0-next.7] - 2026-05-06

### Added

- **`live.cron` accepts 6-field expressions for sub-minute schedules.** A leading seconds field unlocks Quartz / node-cron-style sub-minute granularity: `live.cron('*/3 * * * * *', 'tick', ...)` fires every 3 seconds, `live.cron('30 * * * * *', 'half-min', ...)` fires at second `:30` of every minute. 5-field expressions parse and behave unchanged. Once any 6-field schedule is registered the cron tick adapts from 60s to 1Hz (sticky for the process lifetime; cleared by `_clearCron` for HMR). 5-field schedules running under the 1Hz tick fire only at second `:00` of any matching minute, so they keep their once-per-matching-minute semantics instead of bursting 60 times. Internal: `__cronParsed` is 5-element for 5-field input and 6-element for 6-field input; existing introspection of `__cronParsed[0]` (the minute matcher) on 5-field schedules is unchanged. Sub-second schedules are out of scope for cron syntax; a future `live.interval(ms, fn)` will be the primitive for that.

### Fixed

- **`live.cron` no longer fires concurrently with itself.** Previously a long-running cron handler whose schedule matched again before it finished would be invoked again in parallel (masked at the prior 60s tick because most jobs finish within a minute, but a real concurrency bug all the same). The tick now skips a path whose previous invocation is still in flight and increments `cronCount{status: 'skipped'}` so the overlap is visible in metrics. Single-flight applies to both 5-field and 6-field schedules.

## [0.5.0-next.6] - 2026-05-05

### Security

- **Stream-RPC subscribes now consult the adapter's wire-level subscribe gate.** A `live.stream`/`live.room` subscribe used to run the loader, deliver its initial data, and (for rooms) publish the presence `'join'` event BEFORE the adapter's `subscribe` / `subscribeBatch` hook chain ever fired - because that hook only fires on the client's follow-on `subscribe-batch` wire frame, which arrives AFTER the stream RPC has already returned. Apps gating private rooms via `subscribeBatch` (rather than via `live.stream({ access })` / `live.room({ guard })`) saw their loader output reach denied users, and `_presenceRef` accumulated phantom entries (one per denied visit, since the rollback path was unreachable - nothing threw). For rooms with `init` returning `[]` the impact was cosmetic; for any non-trivial loader, it was a real data leak. `_executeStreamRpc` now calls `platform.checkSubscribe?.(ws, topic)` after `__streamFilter` and admission checks but before `ws.subscribe(topic)`, `__onSubscribe`, and the loader. A truthy denial early-exits with `{ ok: false, code: <denial>, error: ... }`. The `?.` keeps older adapters working: when the method isn't there (pre-`0.5.0-next.14`), the new gate degrades to current behavior and the in-realtime gates remain the only stream-RPC access checks. New regression tests cover (1) `FORBIDDEN` denial blocks loader/subscribe/onSubscribe; (2) `UNAUTHENTICATED` surfaces the right code+message; (3) older adapter (no `checkSubscribe`) degrades correctly.

### Changed

- **`svelte-adapter-uws` peerDependency bumped from `^0.5.0-next.10` to `^0.5.0-next.14`.** Required for the `platform.checkSubscribe` gate above. The adapter side ships the new method in `0.5.0-next.14` along with the matching `runSubscribeHook` / `runSubscribeBatchHook` precedence (batch hook wins, falls back to per-topic).

## [0.5.0-next.5] - 2026-05-05

### Fixed

- **`live.room` zero-config presence now shows the user themselves.** A subscriber alone in a room used to see presence count 0, and two users would each see only the other (never themselves). The race: the data stream's `onSubscribe` publishes a `join` to `${topic}:presence` synchronously, and only THEN does the client subscribe to that presence topic, so the user's own join was missed. The presence stream's init only consulted `platform.presence.list`, which isn't wired in zero-config dev. The init now falls back to reconstructing the roster from the in-memory `_presenceRef` map when `platform.presence.list` isn't a function. To make the reconstruction possible, `_presenceRef` entries now carry the user-supplied presence payload alongside `count` and `timer`. Production stays unchanged: when a Redis-backed `platform.presence.list` is wired, the fallback is bypassed and cluster-wide consistency takes over. New regression tests under `live.room()` cover the single-user and two-user cases.

### Added

- **`MAX_PRESENCE_REF` exported as a tunable cap (default 1,000,000).** The in-memory presence-ref map (`_presenceRef`) now joins the documented capacity-model taxonomy alongside `MAX_PUSH_REGISTRY`, `TOPIC_WS_COUNTS_WARN_THRESHOLD`, etc. Saturation behavior: entries with a pending leave timer are evicted first; if still full, the new join is dropped silently (no entry created, no `'join'` published) and a one-shot warning surfaces pointing at `platform.presence` wiring. The cap was previously an unexported `10_000` internal that bounded only refcount bookkeeping. Now that it backs the zero-config presence-roster fallback added above, it's correctness-needed and deserves the same surface as the other caps. Wired into `_setCapsForTest({ presenceRef })` for fast saturation tests, and documented in the README "Capacity model" section.

## [0.5.0-next.4] - 2026-05-05

### Fixed

- **`live.stream` no longer fires a spurious unsubscribe + refetch on the first WS open.** When a stream subscribed during page hydration (the common case, since `_connect()` is lazy on the first subscriber), the WS was usually still `'connecting'` at that moment. The internal `firstStatus` flag flipped on the synchronous `'connecting'` callback, so the next transition to `'open'` - the actual first connect, not a reconnect - entered the reconnect branch and produced the wire sequence `subscribe -> subscribed -> unsubscribe -> __rpc(replay:true) -> subscribe -> subscribed`. Every stream paid one extra RPC round trip per page load, and `replay: true` streams immediately transitioned into resume-mode on first connect, masking the fresh-subscribe path. The status listener now filters on `'open'` first and tracks "has been open at least once" instead of "have we seen any callback", so the first `'open'` is the lifetime baseline. New regression test `__stream() initial-connect status handling` exercises the previously-uncovered mid-connect subscribe path; the existing test mock unconditionally fired `'open'` synchronously, which is why no test caught this before.

### Internal

- **`key` default no longer leaks onto non-`crud` streams.** `live.stream`, `live.channel`, `live.derived`, `live.aggregate`, plus the matching client-stub emitters in `vite.js` (`_extractStreamOptions`, `_extractChannelOptions`, `_extractRoomInfo`, plus the per-derived/aggregate/room `__stream(...)` literals) now only stamp `key: 'id'` when the merge strategy is actually `crud`. `set` and `latest` ignore key entirely; `presence` and `cursor` use a fixed `'key'` field on the data shape, not the option. Stamping the default everywhere just bloated each subscribe response with `"key":"id"` (~8 bytes per subscribe per non-crud stream). User-specified keys still flow through unchanged. Test `live.channel "uses default options"` updated to `{ merge: 'set' }`. No public-API change; client behavior unchanged because the client's runtime defaults already cover the omitted key.

## [0.5.0-next.3] - 2026-05-03

### Fixed

- **`live.metrics()` documentation now matches a working integration.** Backport of the `0.4.23` fix from `main`: the README's "Prometheus metrics" example imported a non-existent `createMetricsRegistry` from `svelte-adapter-uws-extensions/prometheus`, and the `server.d.ts` JSDoc example imported a non-existent `createRegistry`. The real export is `createMetrics`, and its registry methods take positional args (`counter(name, help, labelNames)`) where `live.metrics()` calls them with options-object form (`counter({ name, help, labelNames })`). The README now shows a six-line adapter that bridges the two and is paired with `metrics.handler` for the `/metrics` endpoint. JSDoc and type declarations updated to match.

### Added

- **`MetricsRegistry` interface in `server.d.ts`.** Backport of `0.4.23`. TypeScript users now get autocomplete and structural validation on the registry shape passed to `live.metrics()`, replacing the previous `registry: any` signature.
- **Integration test exercising the real extensions registry.** Backport of `0.4.23`. `test/server.test.js` now imports `createMetrics` from `svelte-adapter-uws-extensions/prometheus` and runs the documented adapter shim against it, asserting that RPC counters, the duration histogram, the error counter, the stream subscription gauge, and the cron counter all flow through to the registry's serialized output. The merge bumped the `svelte-adapter-uws-extensions` devDependency from `^0.4.2` (as pinned on `main`) to `^0.5.0-next.3` so it tracks the rest of the dev-line ecosystem.

## [0.5.0-next.2] - 2026-05-03

### Internal

- **`shared/` directory for cross-cutting helpers.** Mirrors the `svelte-adapter-uws-extensions/shared/` layout. New `shared/assert.js` is the only source for the `realtime/`-prefixed `assert` / `getAssertionCounters` / `_resetAssertCounters` API exported from both `server` and `client`; the server wires its Prometheus counter via `wireAssertionMetrics(...)` from the metrics-init site. New `shared/merge.js` exports `mergeKeyField(merge, defaultKey)` and `rebuildIndex(value, index, merge, defaultKey)` so the `(merge === 'presence' || merge === 'cursor') ? 'key' : key` literal stops appearing in four places and the index-rebuild logic has one home. Tests, public API surface, and runtime behavior unchanged; the package's `files` array now includes `shared`.

- **`_executeSingleRpc` split into a stream / non-stream pair.** The 280-line monolith now hands the stream branch off to a module-level `_executeStreamRpc(ws, platform, fn, ctx, args, msg, subscribedRef)` helper. The catch-block rollback path now reads the subscribed-topic out of a `subscribedRef` container that the helper writes into on successful subscribe, so a throw mid-load still rolls back the registration. The non-stream branch keeps its original shape inline.

- **`vite.js` export-detection compressed.** The five wrappers whose client stubs and registry entries are identical (`live` / `live.validated` / `live.lock` / `live.idempotent` / `live.rateLimit`) now drive a single `for (const re of [...])` loop in both `_buildTopicsRegistry` and the SSR registry generator, replacing five copies of the same 8-line `RE.lastIndex = 0; while ((match = RE.exec(source))...)` block in each pass. Roughly 80 lines deleted; behavior unchanged.

- **`_topicInvalidationWatch` publish path now skips the regex engine on the common case.** Each pattern's compiled entry now carries its literal prefix and a `prefixOnly` flag (true for `prefix*` shapes). The publish hot path fast-fails with `topic.startsWith(entry.prefix)` before invoking `regex.test`, and skips the regex entirely when the pattern is `prefix*` and the topic has at least one character beyond the prefix. With N registered patterns and a high publish rate this turns N regex.test calls per publish into N startsWith calls plus regex.test only for the rare patterns that actually match the prefix.

- **`process.env.NODE_ENV !== 'production'` checks consolidated.** Sixteen inline `typeof process !== 'undefined' && process.env(?.)?.NODE_ENV !== 'production'` checks across `server.js` now reference the existing `_IS_DEV` constant. Minifier-friendly and single-source.

- **Dev-mode hoist in `_executeBatch`.** The lazy-resolve await is now called once at the top of a batch instead of once per entry; with 50-entry batches this drops 49 redundant microtask awaits.

- **Stale JSDoc cleanup.** An orphaned JSDoc block that had drifted onto `_trackStreamSub` was removed; the misplaced `close()` JSDoc that was sitting above `enableSignals` was reattached to the actual `close()` definition.

### Removed

- **Dead `pipe.filter().transformEvent` field.** `pipe.filter()` returned `{ transformInit, transformEvent }` but `pipe()` only ever consumed `transformInit`, so the `transformEvent` field had no effect at runtime. The README at the access-control section also incorrectly suggested `pipe.filter()` for per-event filtering. The dead field is removed from `server.js` and `server.d.ts` (`PipeTransform` no longer declares `transformEvent`); the README pointer now correctly directs per-event projection to the `transform` option on `live.stream({ transform })`. The pipe table at "Server transforms" was already correct (filter / sort / limit / join are all "Initial data only").

## [0.5.0-next.1] - 2026-05-03

### Fixed

- **Rooms now SSR-render correctly.** The Vite plugin's `_generateSsrStubs` collected stream-like exports from `[STREAM_EXPORT_RE, CHANNEL_EXPORT_RE, DERIVED_EXPORT_RE, AGGREGATE_EXPORT_RE]` but had no case for `ROOM_EXPORT_RE`, so SSR fell through to `export * from <serverPath>` which re-exported the SERVER-side `live.room()` namespace (with `__dataStream`, `__presenceStream` etc.) instead of the CLIENT-shaped namespace (with `data: factory(...)`, `presence: factory(...)`, etc.). Pages that rendered `board.data(boardId)` during SvelteKit SSR crashed with `TypeError: board.data is not a function` and returned 500. The SSR generator now emits a per-room namespace stub: `data` / `presence` / `cursors` are factory-shaped readables (returning `readable(undefined)` with `.hydrate()`) and actions are no-op `() => Promise.resolve(undefined)` so they don't break post-hydration handler wiring.

- **Derived / effect / aggregate watchers now fire on the batched fast path.** `_wrapPlatformPublish` only wrapped `platform.publish`; it left `platform.publishBatched` untouched. Since `ctx.publish` falls through to `platform.publishBatched` when no per-topic coalesce or transform is registered (the default with the uWS adapter), source-topic publishes from any RPC handler that took the batched path failed to trigger derived recomputes / effects / aggregate updates in production. Vitest never caught this because `mockPlatform()` has no `publishBatched`, forcing the unbatched code path. The wrap now installs on both methods, iterating each batch entry and firing watchers per topic.

- **`_activateDerived` now wraps the prototype platform, not the per-connection clone.** The svelte-adapter-uws handler exposes per-connection platforms as `Object.create(basePlatform)`. `_activateDerived(ctx.platform)` was wrapping the per-connection wsPlatform's own `publish`, so every other connection's inherited lookup walked the prototype chain to the un-wrapped base and bypassed the wrap entirely. The activator now resolves to the prototype when the prototype owns a `publish` function (the production path), and wraps the input directly when it doesn't (test mocks). Combined with the `publishBatched` wrap fix above, `live.derived()` now works correctly across multiple connected clients.

- **`live.webhook()` docstring corrected.** The previous comment claimed the Vite plugin auto-generates a SvelteKit `+server.js` endpoint for webhook exports. The plugin only marks them as known so they're not flagged "not wrapped in `live()`"; users are expected to wire the endpoint themselves by importing the handler and calling `.handle({ body, headers, platform })` from a POST handler. README "Webhooks" section already showed the correct pattern; only the JSDoc was misleading.

### Internal

- **Channels / rooms / cron / derived multi-page e2e** (24 new scenarios x 2 dev/prod = 48 cases, total e2e 78 -> 168). New spec files: `test/e2e/{channels,room,derived,cron}.spec.js`. New fixtures: `test/fixture/src/live/{channels,room,derived,cronjobs}.js` plus matching pages under `test/fixture/src/routes/`. Channels coverage proves cross-client static + presence + dynamic-topic isolation. Rooms coverage proves data + presence + cursors + cross-client `addCard` action + auto-leave-on-disconnect (the latter required adding `close` and `unsubscribe` re-exports to `test/fixture/src/hooks.ws.js`; the existing fixture had no close hook so realtime's per-subscription cleanup never fired on WS drop). Derived coverage proves cross-client recompute fan-out, multi-source, debounce coalescing, dynamic per-arg isolation, and late-join initial-fetch hydration. Cron coverage proves auto-publish (return value -> `set` event), manual `ctx.publish`, multi-client fan-out, late-join, and a sanity check that cron is independent of pubsub triggers (uses an exported `_tickCron()` for deterministic firing instead of clock-minute alignment).

- **Multi-instance docker-compose chaos harness for cross-instance pubsub.** New `test/chaos/` directory with `docker-compose.yml` (one Redis container with OS-assigned host port, so it never collides with productive Redis instances on the same machine), `instance-server.js` (fixture prod-build entrypoint that reads `REDIS_URL` from env), `global-setup.js` / `global-teardown.js` (orchestrates docker compose up + spawns two svelte-realtime instances on OS-assigned ports), `multi-instance.spec.js` (5 scenarios), and a separate `playwright.config.js`. The fixture's `hooks.ws.js` now wires the extensions Redis pubsub bus when `REDIS_URL` is set: `bus.activate(platform)` in the `open` hook subscribes the local instance to incoming Redis fan-out, and `bus.wrap(platform)` in the `message` hook routes outgoing publishes through Redis + local. When `REDIS_URL` is unset, behavior is identical to the previous fixture (existing 168 e2e cases pass unchanged). New `npm run test:chaos` script. Fixture deps now include `ioredis` and `svelte-adapter-uws-extensions`.

### Added

- **Production assertions with structured metrics.** New `assert(cond, category, context)` helper exported from `svelte-realtime/server` and `svelte-realtime/client` instruments invariants at 7 hot-path sites (envelope shape on incoming RPC frames, subscription bookkeeping consistency, push-registry compare-and-delete, lock-waiter shape, optimistic-queue server-state pairing, drain-precondition, settle entry shape). On violation: increments a per-category in-memory counter (read via `getAssertionCounters()`), fires the new Prometheus counter `svelte_realtime_assertion_violations_total{category}` when `live.metrics(...)` is wired, and logs a `[realtime/assert] {...}` line. In test mode (`VITEST` or `NODE_ENV=test`) the assert throws so vitest surfaces the failure; in production it does NOT throw because a thrown exception inside a publish hot-path microtask could leave a half-applied bookkeeping update. Categories are stable strings prefixed `realtime/<module>.<invariant>` so the Prometheus label cardinality is bounded (~7 today) and does not collide with the adapter's `extensions_assertion_violations_total`. README "Production assertions" section documents every category and their site.

- **Bounded-by-default capacity caps with documented saturation behavior.** Five new caps surface a "Capacity model" section in the README that maps every internal Map / Set / array with caller-driven growth to a default value plus a saturation behavior (REJECT, WARN-ONLY, FIFO-evict, or WARN-then-skip). New exports from `svelte-realtime/server`: `MAX_PUSH_REGISTRY` (10,000,000, WARN-then-skip on the per-userId connection registry), `TOPIC_WS_COUNTS_WARN_THRESHOLD` (1,000,000, WARN-only on the per-topic subscriber index since eviction would corrupt routing), `SILENT_TOPIC_WARN_DEDUP_MAX` (1,000,000, FIFO-evict), `PUBLISH_RATE_WARN_DEDUP_MAX` (1,000,000, FIFO-evict). New export from `svelte-realtime/client`: `MAX_OPTIMISTIC_QUEUE_DEPTH` (1,000, REJECT). All five mirror the canonical sizing from svelte-adapter-uws + svelte-adapter-uws-extensions so an app reading docs across the three packages sees consistent scales. Existing caps (rate-limit identities, throttle/debounce timers, idempotency results, presence refs, history, devtools rings) are now documented in the same section.

### Fixed

- **Vite plugin now generates client stubs for `live.lock(...)` and `live.idempotent(...)` exports.** Previously the static-analysis regex only matched `= live(` / `= live.stream(` / `= live.validated(` / `= live.rateLimit(`, so a top-level export like `export const settleInvoice = live.lock(...)` was silently warned as "not wrapped in live()" and produced no client stub. The exports were callable from the server but not from any page that imported them via `$live/<module>`. The plugin now treats `live.lock` and `live.idempotent` exports identically to a plain `live(...)` export: client stub generated, registered in the live registry, type declarations emitted. The runtime side was already correct.

- **Pre-existing crash in the Vite plugin's `configureServer` hook.** A dead `const originalLoad = this.load;` line at `vite.js:785` crashed dev-server boot under newer Vite versions (`Cannot read properties of undefined (reading 'load')`) because `this` is not bound to the plugin in modern Vite. The line was unused and has been removed.

### Internal

- **End-to-end coverage for `live.validated()` and the `presence` / `cursor` merge strategies.** Three new spec files run twice per CI pass (dev + prod): `test/e2e/schema-validation.spec.js` (9 scenarios x 2 = 18 cases) proves that `live.validated(schema, fn)` rejects invalid payloads with `RpcError('VALIDATION', ...)` carrying the structured `issues` array, accepts valid payloads, surfaces deep paths (`user.name`, `items.<index>`) on nested-schema failures, and isolates per-call failures across concurrent contexts. `test/e2e/presence.spec.js` (6 x 2 = 12 cases) proves `merge: 'presence'` join / leave / refreshed events round-trip across multiple connected clients, including late-join initial-fetch hydration and key-stable in-place updates. `test/e2e/cursor.spec.js` (6 x 2 = 12 cases) covers `merge: 'cursor'` update / remove with the same multi-page coverage. Fixture additions: `test/fixture/src/live/{schema,presence,cursor}.js` plus matching pages under `test/fixture/src/routes/`. e2e total goes from 78 to 120 cases per pass.

- **End-to-end test harness mirroring the adapter pattern.** New `test/fixture/` (in-tree minimal SvelteKit app declaring `"svelte-realtime": "file:../.."`) and `test/e2e/` (Playwright config, dev/prod server starters, global setup/teardown). 39 scenarios run twice per CI pass: once against the Vite dev server, once against the built production server (`vite build` + `node build/index.js`). Coverage: 10 queue-replay scenarios (single mutate happy/fail, concurrent A+B failures, A succeeds B fails, A fails B succeeds, server-confirm absorb, server-unrelated interleave, free-form mutate concurrent fail, three concurrent mixed outcomes, drain + post-drain hot path), 2 lock scenarios (FIFO serialization with non-overlap invariant, `maxWaitMs` `LOCK_TIMEOUT`), 3 smoke scenarios (initial fetch, RPC roundtrip, server publish reflected in subscribed UI), 13 multi-page scenarios using parallel `BrowserContext`s to prove cross-connection pubsub fan-out, late-join replay, cross-client optimistic absorb (success and failure paths), cross-client lock contention, and a 10-key stress publish; 4 reconnect scenarios that force a server-initiated WS close mid-mutate and prove the optimistic queue rolls back cleanly + auto-reconnect catches up missed events; and 6 per-user auth scenarios using `BrowserContext.addCookies()` to give each context a distinct fake identity (proves `ctx.user` reaches RPC handlers, per-user stream isolation via dynamic topics keyed on `ctx.user.id`, cross-user routing, and role-gated guards). 78 total test cases per CI pass. Fixture pages expose a `window.__test` API so test scenarios drive the full client-side flow via `page.evaluate` (no `expect.poll` workarounds masking real ordering bugs). New `npm run test:e2e` script. `test-results/` and `playwright-report/` ignored.

- **Property-based test coverage for `store.mutate` queue-replay correctness.** Added `fast-check` as a dev dependency and 4 property tests under `__stream() mutate queue-replay property tests` that drive random sequences of (server-event, mutate-start, mutate-settle) operations against a real stream and compare the final displayed value to a brute-force reference model. The reference is a straight transcription of the design contract in plain JS: server events build a server-state, in-flight mutate-starts open queued entries, mutate-settles either graduate (success + not absorbed) or just remove the entry. Properties run 100 / 60 / 25 / 60 random iterations per `it` block (245 total per test run) covering: final-state matches reference, all-fail leaves only initial + applied server events (no phantoms), absorbed mutate yields the same state as the server event alone, post-drain server events apply via the hot path. No production code change.

### Changed

- **`store.mutate(asyncOp, optimisticChange)` now uses always-on queue replay.** Pending mutations are tracked in an in-flight queue and the displayed value is recomputed by replaying that queue against the un-overlaid server state after every server event and every settle. The public API is unchanged; the win is that concurrent mutates roll back independently. If A and B are both in flight and both fail, the displayed state returns to the latest server state with no phantom traces of either A or B (the prior snapshot/restore approach could leak state between overlapping rollbacks). Server events with a key matching a queue entry's optimistic key absorb the entry, so the typical "client generates UUID, server confirms with same id" flow continues to reconcile without flicker.

  Steady-state hot path is unchanged: when no `mutate` is in flight, the per-event work is identical to before plus a single `_optimisticQueue.length === 0` branch check. Free-form mutator semantics are also unchanged: shallow draft (slice for arrays, object spread otherwise), top-level shape changes participate in replay cleanly, in-place item field mutations are NOT isolated.

### Added

- **Bounded wait for `live.lock` via `maxWaitMs`.** Pass `maxWaitMs` (in the config-object form) to bound how long a queued caller will wait before giving up. On timeout the wrapper rejects with `LiveError('LOCK_TIMEOUT', ...)` so the client receives a typed error with `.code === 'LOCK_TIMEOUT'`, plus `.key` and `.maxWaitMs` fields for observability. The current holder's handler is **not** interrupted; only the waiting caller gives up. Subsequent waiters on the same key are unaffected and continue in their original FIFO position.

  ```js
  export const settleInvoice = live.lock(
    { key: (ctx, id) => `invoice:${id}`, maxWaitMs: 5000 },
    async (ctx, id) => settle(id)
  );
  ```

  The default in-process lock and `createDistributedLock` from the extensions package both honor it; for custom lock implementations, the option is forwarded as the third argument: `lockInst.withLock(key, fn, { maxWaitMs })`. Validation runs at registration: non-numeric, non-finite, or negative values throw with a `[svelte-realtime]`-prefixed error.

### Changed

- **Peer-dep bump: `svelte-adapter-uws` `^0.5.0-next.10`** (was `^0.5.0-next.7`). Required for the new `lock.withLock(key, fn, { maxWaitMs })` primitive consumed by `live.lock`'s `maxWaitMs` option above. The intervening `next.8` and `next.9` releases also ship framework invariant assertions, bounded-by-default capacity caps across adapter core and bundled plugins, and additional chaos scenarios on the test harness; consumers can opt into those independently. Heads-up if you call the adapter's lock plugin directly: `lock.clear()` now rejects pending waiters with a typed `LOCK_CLEARED` error instead of leaving them hanging, so any code that ignored `clear()`-driven rejections needs a `catch`.

- **Default in-process lock backing `live.lock` rewritten as a per-key FIFO waiter queue.** Replaces the prior `Map<string, Promise>` chain so that `maxWaitMs` cancellations can skip cancelled waiters cleanly without breaking FIFO ordering for the rest of the queue. Behavior for existing call sites without `maxWaitMs` is identical: same FIFO, same parallelism across keys, same handler-error propagation that unblocks the next waiter.

### Documentation

- **New "Request correlation" section** documenting how `ctx.requestId` flows from the wire envelope (or `X-Request-ID` header) through `live()` handlers and into the `svelte-adapter-uws-extensions` postgres tasks/jobs APIs. Includes both call shapes (explicit `{ requestId: ctx.requestId }` and the `{ platform: ctx.platform }` auto-extract form), a SQL example showing how to join `ws_tasks` and `ws_jobs` rows back to the originating RPC, and a note about keeping the id out of Prometheus label sets to avoid cardinality blowup.

### Changed

- **`live.push({ userId }, ...)` gains cluster-routing fallback via `live.configurePush({ remoteRegistry })`.** When a `remoteRegistry` is configured (the connection registry from `svelte-adapter-uws-extensions/redis/registry` is the intended consumer), `live.push` falls back to `remoteRegistry.request(userId, event, data, options)` whenever the userId is not registered on the calling instance. The local in-process Map populated by `pushHooks.open` / `pushHooks.close` continues to win when an entry is present, so single-instance setups see no behavior change.

  ```js
  import { live } from 'svelte-realtime/server';
  import { createConnectionRegistry } from 'svelte-adapter-uws-extensions/redis/registry';

  const registry = createConnectionRegistry(redis, { identify: (ws) => ws.getUserData()?.userId });
  live.configurePush({ remoteRegistry: registry });
  // live.push({ userId: 'u-on-other-server' }, 'event', data) now reaches that user.
  ```

  `live.configurePush` accepts the new field independently of `identify`; both can be set in one call. Errors from the remote registry layer (offline / timeout / handler error) propagate as-is rather than being translated to `LiveError('NOT_FOUND')` so callers can distinguish "no connection anywhere in the cluster" from "connection found but the request failed in transit." Single-instance behavior (no registry configured, unknown userId) still throws `LiveError('NOT_FOUND')`.

- **Transform throws on the publish path now route to per-stream `onError`.** When a `live.stream()` is configured with both `transform` and `onError`, an exception thrown from inside the transform on a `ctx.publish()` call now fires the configured `onError(err, null, topic)` observer (with `null` ctx, since the transform runs in the publish-helper closure rather than a handler context). The publish itself is dropped silently for that frame because the projected wire data is invalid.

  Streams configured with `transform` but no `onError` keep the prior behavior: the throw propagates up out of `ctx.publish()`, surfacing as an `INTERNAL_ERROR` on the originating RPC. Apps that haven't opted into the observer pattern still see failures the way they did before.

  Closes the documented remaining-delta from the per-stream `onError` boundary: loader throws were already routed (initial subscribe, stale-reload, `.load()` SSR), but per-publish transform throws went unobserved. Apps with a `transform` typo or unexpected null-field can now catch the failure once via `onError` instead of cascading into every RPC that touches the topic.

- **`coalesceBy` extractor throws on the publish path now route to per-stream `onError`.** Symmetric closure of the same publish-path observability gap for the other user-supplied function in the closure. When a `live.stream()` is configured with both `coalesceBy` and `onError`, an exception thrown from inside the coalesce-key extractor on a `ctx.publish()` call now fires the configured `onError(err, null, topic)` observer (with `null` ctx, same contract as the transform path). The publish itself is dropped silently for that frame because there is no key to fan out under.

  Streams configured with `coalesceBy` but no `onError` keep the prior behavior: the throw propagates up out of `ctx.publish()`, surfacing as an `INTERNAL_ERROR` on the originating RPC.

  Apps with a `coalesceBy` extractor that may throw on edge-case payloads (null fields, unexpected shapes) can now catch the failure once via `onError` instead of cascading into every RPC that touches the topic.

### Added

- **DevTools per-stream payload preview.** Click any stream row in the dev-mode overlay to expand a list of the 20 most recent pub/sub envelopes (time + event + JSON data). Pretty / Raw toggle controls JSON rendering verbosity (Pretty truncates at ~200 chars, Raw at ~500). Pause stops capture without affecting the live `last:` timestamp; Clear events drops every stream's ring buffer.

  Captured payloads are walked once at write time with key-based redaction. Default redact list: `password`, `token`, `apiKey` / `api_key`, `secret`, `authorization`, `cookie`, `sessionid` / `session_id`, `csrf` / `csrftoken`. Match is case-insensitive and exact-key. Override at runtime:

  ```js
  import { __devtools } from 'svelte-realtime/client';
  if (__devtools) __devtools.redactKeys.add('ssn');
  ```

  Recursion capped at depth 5 (deeper objects show `'[depth-cap]'`); arrays capped at 50 items (overflow shows `'[+N more]'`). Pretty/Raw and Pause states persist across reloads via `localStorage`. Production builds are unaffected: the entire instrumentation is gated behind `import.meta.env.PROD`.

- **Curried form for `rpc.createOptimistic`.** Pass two arguments instead of three (`store, change`) and the call returns a `(...callArgs) => Promise` callable bound to that store + change. Useful when one optimistic-update setup applies to many call sites with different args.

  ```js
  const optimisticSend = sendMessage.createOptimistic(
    messages,
    (current, args) => [...current, { id: tempId(), text: args[0] }]
  );
  await optimisticSend('Hello!');
  await optimisticSend('There!');
  ```

  The three-argument direct form (`rpc.createOptimistic(store, callArgs, change)`) continues to work unchanged. Arity-2 vs arity-3 detection at call site.

- **Stream-side `store.createOptimistic(rpc, callArgs, change)`.** Same flow as `rpc.createOptimistic(store, callArgs, change)`, expressed from the stream's perspective. Identical semantics; pick whichever reads more naturally for the call site.

- **`createTestContext({ user })` builder in `svelte-realtime/test`.** Returns a `ctx`-shaped object suitable for direct unit tests of guards or predicates: `expect(myGuard(createTestContext({ user })))`. Mirrors the production `_buildCtx` shape; helper methods (`publish`, `throttle`, `signal`, `shed`, etc.) are no-ops returning sensible defaults so predicates that read `ctx.user` / `ctx.cursor` work without setup. Reach for `createTestEnv()` only when you need full publish/subscribe round-trips.

- **`stream.simulatePublish(event, data)` on the test stream return.** Discoverable shorthand for `env.platform.publish(stream.topic, event, data)` that lives where tests are already focused. Throws a clear error if called before the stream's topic is known (i.e. before the initial subscribe round-trip lands).

- **Chaos harness on `createTestEnv`.** Pass `chaos: { dropRate, seed }` to drop a configurable fraction of `platform.publish` events at the platform layer; pair with a string `seed` for deterministic, replayable drop sequences. Used to write resilience tests against pub/sub message loss without spinning a real cluster.

  ```js
  import { createTestEnv } from 'svelte-realtime/test';

  const env = createTestEnv({ chaos: { dropRate: 0.5, seed: 'rep-1234' } });
  env.register('chat', chat);
  // ... half of every publish dropped, same sequence across runs.

  // Runtime control:
  env.chaos.set({ dropRate: 1.0 }); // drop everything
  env.chaos.disable();
  env.chaos.dropped; // counter
  env.chaos.resetCounter();
  ```

  Currently models the `drop-outbound` scenario only - pub/sub events to subscribers are dropped. RPC replies (`platform.send`) are exempt because timing them out would just hang test code.

- **`invalidateOn` option on `live.stream()` for topic-driven loader reruns.** Declare a glob-style pattern (or array of patterns) and any `ctx.publish` whose topic matches triggers a rerun of the stream's loader, with the result broadcast as a `refreshed` event so every subscriber gets the new state. Useful for mutations whose effects don't fit the merge-strategy model cleanly (bulk operations, server-side recomputation, cascading writes).

  ```js
  export const todos = live.stream('todos', loadTodos, {
    merge: 'crud',
    invalidateOn: 'todos:*'
  });

  // Anywhere in your live functions:
  ctx.publish('todos:bulk-imported', 'created', { count: 42 });
  // -> matches 'todos:*', the todos loader reruns, the result is broadcast
  //    as a 'refreshed' event, every subscriber gets the new state.
  ```

  `*` is the wildcard (matches any sequence of one or more characters; other regex specials are escaped). Multiple patterns are OR-ed. Reloads dedupe via a per-watcher `reloading` flag, so concurrent triggers while a reload is in flight collapse to one rerun. `refreshed` events are excluded from the invalidation check so a pattern that happens to match its own stream's topic does not loop.

  Reuses the staleness-watchdog machinery for the rerun (captures the first subscriber's `ctx` + args, applies the init `transform` if configured, broadcasts as `refreshed`). Loader throws on the reload path route through the same `onError(err, ctx, topic)` observer as the staleness path.

- **DevTools Streams tab now shows merge strategy, last-event age, and per-stream error state.** The dev-mode overlay panel (toggle with `Ctrl+Shift+L`) gains three new fields per stream entry: `merge` (the configured merge strategy), `last:<event> <age>` (event name and relative age of the most recent pub/sub frame), and `err: <code> - <message>` (when the stream is in the error state, cleared on recovery). Existing fields (path, topic, subscriber count) unchanged. The RPC and Connection tabs are unchanged.

  Production builds are unaffected - the overlay and its instrumentation are stripped via the `import.meta.env.PROD` gate.

- **`rpc.createOptimistic(store, callArgs, optimisticChange)` shorthand on every generated RPC stub.** Sugar for `store.mutate(() => rpc(...callArgs), wrappedChange)` that threads `callArgs` into the optimistic-change callback so call sites don't have to capture them in a closure.

  ```js
  import { sendMessage, messages } from '$live/chat';

  await sendMessage.createOptimistic(
    messages,
    ['Hello!'],
    (current, args) => [...current, { id: tempId(), text: args[0] }]
  );
  ```

  `callArgs` is always an array (single-arg RPCs use `[arg]`). The third argument accepts the same two shapes as `store.mutate()`: a `(current, args) => newValue` function or a `{ event, data }` object. Behavior on success/rollback/server-confirmation is identical to `store.mutate()`; the shorthand is purely syntactic. Reach for `store.mutate()` directly when the asyncOp isn't an RPC (third-party API call, multi-step flow).

- **Build-time `defineTopics` registry check in the Vite plugin.** When the plugin sees a `defineTopics({...})` call anywhere under `src/`, it parses the patterns and validates string-literal topics passed to `live.stream(...)` and `live.channel(...)` against the registry. A literal that does not match any registered pattern triggers a one-shot warning naming the file and the offending topic, suggesting either adding the topic to `defineTopics` or calling `TOPICS.<name>(...)` instead.

  ```
  [svelte-realtime] src/live/feed.js: live.stream topic 'mistyped-topic' is not in
  your TOPICS registry. Either add it to defineTopics({...}) or call TOPICS.<name>(...)
  instead of passing a string literal.
  ```

  Covers static-string patterns and arrow-return template literals; template interpolations are matched as `.+` so any value satisfies the placeholder. Dynamic values (function references, spreads) are silently skipped at parse time. Projects without any `defineTopics` call get no warnings - the check is opt-in via adopting the registry helper.

  Closes the most-common-by-far class of "I changed the SQL trigger but forgot to update the topic string" bugs at build time, without runtime overhead.

- **`expectGuardRejects(promise, expectedCode?)` helper in `svelte-realtime/test`.** Ergonomic wrapper for the common "this call should be denied" assertion: awaits the promise, asserts it rejected with a `LiveError` of the expected code (default `'FORBIDDEN'`), and returns the rejected error so further assertions can run on it.

  ```js
  import { createTestEnv, expectGuardRejects } from 'svelte-realtime/test';

  const env = createTestEnv();
  env.register('admin', adminModule);

  const user = env.connect({ role: 'viewer' });
  await expectGuardRejects(user.call('admin/destroyAll'));
  await expectGuardRejects(env.connect(null).call('admin/destroyAll'), 'UNAUTHENTICATED');

  const err = await expectGuardRejects(user.call('admin/destroyAll'));
  expect(err.message).toMatch(/admin role/);
  ```

  Throws a clear `[svelte-realtime]`-prefixed error if the promise resolves, rejects with a non-`LiveError`, or rejects with a different code. Pairs with the existing `createTestEnv()` harness; no separate setup needed.

- **Dev-mode silent-topic warning via `live.silentTopicWarning()`.** When a stream subscribes to a topic and no events arrive within a configurable window (default 30 seconds), the framework logs a one-shot `console.warn` naming the topic and the common causes - a missing `pg_notify` trigger, a missing handler-side `ctx.publish()`, or an intentionally low-traffic topic the user can suppress. Closes the most-common-by-far class of "the realtime stream isn't updating" debugging sessions.

  ```js
  import { live } from 'svelte-realtime/server';

  // Lower the bar (default 30s)
  live.silentTopicWarning({ thresholdMs: 5000 });

  // Suppress per-topic for known-quiet streams
  live.silentTopicWarning({ suppress: ['admin:audit', 'cron:reports'] });

  // Disable globally
  live.silentTopicWarning(false);
  ```

  Topics starting with `__` (system topics: `__realtime`, `__signal:*`, `__custom`) are skipped automatically; users don't need to populate `suppress` for them. Each topic warns at most once per process; the warning never fires for a topic that has seen at least one event, and re-subscribing after a warn does not re-fire. The watchdog arms on the first subscriber to a topic, observes every publish, and disarms when the last subscriber leaves.

  Hard-gated to `NODE_ENV !== 'production'`: the activation gate is constant-folded by Vite/Rollup so production builds carry zero overhead regardless of configuration. The watchdog state is never touched in production paths.

  Reuses the same lifecycle hook points as the existing staleness watchdog (`staleAfterMs`); apps using both features share the per-topic registry machinery.

- **Svelte 5 store helpers `store.rune()` and `store.map(fn)` on every stream store.** Generated `$live/*` streams now expose a `.rune()` method that returns a Svelte-5 reactive object backed by the stream's value, and a `.map(fn)` method that projects each item of an array stream through `fn` and returns a composable mapped store.

  ```svelte
  <script>
    import { todos } from '$live/todos';

    // Svelte 5: reactive { current } via fromStore
    const items = todos.rune();

    // Per-item projection (works in both Svelte 4 and 5)
    const titles = todos.map(t => t.title);

    // Composes with rune() for Svelte 5 fine-grained reactivity
    const titlesRune = todos.map(t => t.title).rune();
  </script>

  <p>{items.current?.length ?? 0} items</p>
  {#each $titles as title}<li>{title}</li>{/each}
  ```

  `rune()` calls `fromStore` from `svelte/store` under the hood; reading `current` inside an effect or component subscribes via Svelte's `createSubscriber` for fine-grained reactivity, and reading it outside an effect synchronously returns the latest value. Throws under Svelte 4 (where `fromStore` is not exported) so apps still on Svelte 4 see a clear error instead of silent confusion - they should keep using the existing `Readable<T>` interface via `$store` auto-subscribe.

  `.map(fn)` returns an object with the same `{ subscribe, rune, map }` shape as the source, so it composes with `$`-prefix auto-subscription (`$mapped`), with `.rune()` for Svelte 5 fine-grained reactivity, and chains via further `.map()` calls. Semantics match the documented `($stream ?? []).map(fn)` pattern: a `null` or `undefined` source emits `[]`, an array source emits `source.map(fn)`, and a non-array source (set-merge stream, paginated wrapper) emits `[]` after a dev-mode `console.warn`. Subscriptions are lazy: the source is only subscribed while at least one mapped consumer is active. Sidesteps the `$derived(() => ...)` trap where storing a function reference instead of its return value silently breaks rendering.

  No new exports beyond the methods on the stream store. The existing `subscribe` interface is unchanged; apps that don't call `.rune()` or `.map()` see no behavior change.

### Changed

- **Editing a `src/live/*.js` file now triggers an HMR update instead of a full page reload.** The Vite plugin's generated client stubs (the virtual `$live/*` modules) now emit `if (import.meta.hot) import.meta.hot.accept();`, which lets Vite re-execute the stub in place when the source file changes. The server-side handler reload was already wired (the registry virtual module reloads via `_hmrReloadRegistry`); the client-side accept directive was the missing piece that made Vite fall back to a full page reload.

  Wire from any consumer that already had HMR working (Svelte components, `+page.server.js` files): editing a handler updates without losing scroll position, form state, or open subscriptions. Pure addition to the generated stub output. Production builds dead-strip the `if (import.meta.hot)` block.

  No API change; no per-app wiring needed. Apps that import from `$live/...` automatically benefit.

- **Multi-stream page mounts now batch their wire-level subscribes into one frame.** When several streams subscribe in the same microtask (the typical multi-widget page mount), the underlying WebSocket subscribe frames now collapse into one `subscribe-batch` frame instead of N individual `subscribe` frames. Apps that wired their auth check via `hooks.ws.js`'s `subscribeBatch` export now see one auth call covering every topic on the page, instead of N per-topic `subscribe` calls.

  Wire-frame count for a 5-stream page mount drops from 6 (one batched RPC envelope plus 5 subscribe frames) to 2 (one batched RPC envelope plus one `subscribe-batch` frame). On reconnect the same shape was already emitted; this closes the gap on initial mount.

  Transparent improvement - no realtime API change. Apps automatically benefit when the adapter peer is on `^0.5.0-next.7` (the new floor). Apps that haven't wired `subscribeBatch` server-side still get the wire-frame reduction; the user's per-topic `subscribe` hook continues to work via the adapter's per-topic fallback.

### Added

- **Stream staleness watchdog and per-stream `onError` boundary on `live.stream()`.** Two new `StreamOptions` fields for streams whose underlying source can quietly stop emitting (CDC drops, polling stalls, upstream cache evicts the key) or whose loader can fail mid-flight (database timeouts, transient backend errors).

  ```js
  // src/live/dashboard.js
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

  `staleAfterMs` arms a per-topic watchdog on the first subscribe. Every `ctx.publish` to the topic resets the timer; if no events arrive for the configured duration, the realtime layer re-runs the stream's loader and broadcasts the result as a `refreshed` event. The client merges `refreshed` as a full-state replacement across every merge strategy: `crud` swaps the array and rebuilds its key index, `set` replaces the value, `latest` swaps the buffer, `presence` and `cursor` swap and rebuild indexes. Optimistic-key tracking from `store.optimistic()` / `store.mutate()` is cleared on receive (the server's snapshot is authoritative).

  Watchdog state is per-topic, not per-subscriber. Multiple subscribers to the same topic share one timer; the timer arms on the first subscribe and clears when the last subscriber leaves. The reload uses the first subscriber's `ctx` and `args`, which is correct for shared topics since the loader's output is identical regardless of which subscriber's ctx triggers it.

  `onError(err, ctx, topic)` is an observer-only hook: it fires when the loader throws on the initial subscribe path, on the staleness-driven reload, or on the `.load()` SSR path. Errors thrown inside `onError` are silently swallowed so a buggy logger never breaks the original error path. The original error continues to propagate to the caller (or, on stale-reload, drives the timer re-arm). Sibling to the global `onError` setter from `svelte-realtime/server` - per-stream observers fire alongside the global one, not instead of it.

  Apps that want a topic-scoped degraded signal can publish a system event from inside the handler:

  ```js
  onError: (err, ctx, topic) => {
    ctx.publish(`__system:${topic}`, 'degraded', { reason: err.message });
  }
  ```

  Both options are independent: a stream can declare `staleAfterMs` without `onError`, or vice versa. Apps that don't use either pay zero overhead - the publish-helper's watchdog reset is gated behind a Map size check, and the loader try/catch only inspects `__streamOnError` when set.

  Validation runs at registration: `staleAfterMs` must be a positive finite number; `onError` must be a function. Misconfiguration fails fast at app boot with a `[svelte-realtime]`-prefixed error.

- **Server-initiated push via `live.push()` and client-side `onPush()`.** New primitive on the `live` function namespace for sending a request to a connected user and awaiting their reply. Routes through a per-instance userId -> WebSocket registry maintained by a small pair of hooks.

  ```js
  // hooks.ws.js - wire the registry once
  import { pushHooks } from 'svelte-realtime/server';
  export const open = pushHooks.open;
  export const close = pushHooks.close;
  ```

  ```js
  // anywhere on the server (admin RPC, cron, webhook receiver, etc.)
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
  <script>
    import { onPush } from 'svelte-realtime/client';

    onPush('confirm-delete', async ({ itemId }) => {
      return { confirmed: confirm(`Delete item ${itemId}?`) };
    });
  </script>
  ```

  Default identifier reads `ws.getUserData()?.user_id ?? ws.getUserData()?.userId`. Override with `live.configurePush({ identify: (ws) => ... })` for custom userData shapes; pass `null` to restore the default. Anonymous connections (identify returning null/undefined) are silently skipped at registration so they cannot be push targets.

  Returns whatever the client's `onPush` handler returns. Throws `LiveError('NOT_FOUND')` if no connection is registered for the userId. Propagates `Error('request timed out')` from the underlying platform primitive on the configurable `timeoutMs` (default 5000ms), and `Error('connection closed')` if the WebSocket closes before reply.

  Multi-device users see most-recent-connection-wins routing: a second connection by the same user replaces the first as the push target; older connections still receive topic publishes via their own subscriptions, only push routing flips. The reverse index handles fast device-swap sequences correctly so `close` on a stale ws does not deregister the active connection.

  Client-side `onPush(event, handler)` multiplexes multiple events over the adapter's single `onRequest` channel, so apps install one handler per event without overwriting each other. Returns an unsubscribe function. Throwing from a handler rejects the server-side promise.

  Single-instance routing only in this version: a user's connection must live on the same server process that calls `live.push`. Cluster-wide push (any instance routing to any user's WebSocket) requires the connection-registry primitive in the extensions package.

  Requires `svelte-adapter-uws@^0.5.0-next.4` for the underlying `platform.request` and `onRequest` primitives.

- **`realtimeTransport()` SvelteKit transport hook preset.** New `svelte-realtime/hooks` entry point. Registers serialization for a caught `RpcError` or `LiveError` returned inside server load or form action data. Browser code can read its `code`, `message` and any `params` or `details`.

  ```js
  // src/hooks.js
  import { realtimeTransport } from 'svelte-realtime/hooks';

  export const transport = realtimeTransport();
  ```

  Compose with app-defined types (user entries win on key conflict):

  ```js
  // src/hooks.js
  import { realtimeTransport } from 'svelte-realtime/hooks';
  import { Vector } from '$lib/geometry';

  export const transport = realtimeTransport({
    Vector: {
      encode: (v) => v instanceof Vector && [v.x, v.y],
      decode: ([x, y]) => new Vector(x, y)
    }
  });
  ```

  Wire from `src/hooks.js` (the shared hook), NOT `hooks.server.js`. SvelteKit's transport primitive needs both encode (server-side) and decode (client-side hydration) visible at build time. `RpcError`'s optional `issues` field (carried by `live.validated()` failures) survives the round-trip. Validation runs at registration: malformed extras (missing or non-function `encode`/`decode`) throw immediately so misconfiguration fails fast at app boot.

- **`fallback` + `onError` options on `.load()` for partial SSR degradation.** When you wire many streams into a `+page.server.js` `load()`, a single failing loader currently throws and SvelteKit shows the error page, taking down every other stream on the page. The new opt-in options let one failure render an empty placeholder while the rest of the page loads:

  ```js
  // +page.server.js
  import { auditFeed, presence, reactions } from '$live/dashboard';

  export async function load({ locals, platform }) {
    const [audit, presenceData, reacts] = await Promise.all([
      auditFeed.load(platform, {
        user: locals.user,
        args: [locals.user.organization_id],
        fallback: [],
        onError: (err) => locals.log.error({ err }, 'audit feed SSR failed')
      }),
      presence.load(platform, { user: locals.user, fallback: {} }),
      reactions.load(platform, { user: locals.user, fallback: [] })
    ]);
    return { audit, presenceData, reacts };
  }
  ```

  The client hydrates the fallback value for the failing stream; the WebSocket subscribe attempts the load again on connect once the page is interactive, so the user sees a placeholder during SSR and the live stream once the connection comes up.

  Opt-in via the PRESENCE of the `fallback` key - the value itself can be anything (empty array, sentinel object, even `null` or `undefined`). Without `fallback`, errors propagate as before (back-compat). `onError` is optional; observer hooks throwing are silently swallowed so a buggy logger never breaks SSR. Errors caught: loader throws, validation, guard, access filter, missing handler. `null` returns from gated streams (`live.gate`) pass through unchanged - the gate's "no data" decision is not treated as an error.

- **`health` store on the client for system-wide degraded / recovered detection.** A new top-level Readable from `svelte-realtime/client` reflects the realtime system's health, sourced from `degraded` / `recovered` events on the `__realtime` topic. Apps can render a "real-time updates paused, reconnecting..." banner when the upstream pub/sub bus's circuit breaker trips, without wiring the system topic by hand:

  ```svelte
  <script>
    import { health } from 'svelte-realtime/client';
  </script>

  {#if $health === 'degraded'}
    <Banner severity="warn">Real-time updates paused, reconnecting...</Banner>
  {/if}
  ```

  Initial value is `'healthy'`. Flips to `'degraded'` on a server-published `degraded` event, back to `'healthy'` on `recovered`. Subscription is lazy: the realtime client only subscribes to `__realtime` once a consumer first reads the store. Apps that never use `health` pay no cost for the subscription.

  The store deliberately exposes only the state, not the underlying payload. Apps that need richer detail (reason strings, timestamps, etc.) can listen to the topic directly via `import { on } from 'svelte-adapter-uws/client'; on('__realtime').subscribe(...)`. Server-side wiring lives outside this package - the extensions package's pub/sub bus publishes the events when its circuit breaker changes state; this is the consumer side.

- **`store.mutate(asyncOp, optimisticChange)` for optimistic mutations with auto-rollback.** Wraps the existing per-stream `optimistic()` pattern with the missing async pairing: applies a local change synchronously, awaits the async operation, leaves the store as-is on success (server's confirming event reconciles), rolls back on failure. The asyncOp's result becomes the method's return value.

  ```js
  // Event-based: server's confirming `created` event replaces the placeholder.
  const todo = await todos.mutate(
    () => createTodo({ title: 'Buy milk' }),
    { event: 'created', data: { id: tempId(), title: 'Buy milk' } }
  );

  // Free-form mutator: bypass the merge strategy for arbitrary local changes.
  await todos.mutate(
    () => removeTodo('foo'),
    (current) => current.filter(t => t.id !== 'foo')
  );
  ```

  Two patterns for the optimistic change argument:

  - **`{ event, data }`** uses the stream's merge strategy (`crud` / `set` / `latest` / `presence` / `cursor`) - same path as the existing `store.optimistic(event, data)` returning a manual rollback. The typical client-generated-UUID pattern with crud merge composes naturally: the server's confirming `created` event replaces the placeholder via key match, leaving the store with the real server-assigned record.
  - **`(current) => newValue`** runs a free-form mutator on a copy of the current value. Return the new value, OR mutate in place and return undefined (both styles work). Useful for changes that don't fit a single merge event (filters, multi-item rearrangements, complex updates).

  The existing `store.optimistic(event, data)` returning a manual rollback is unchanged. `mutate()` is a higher-level wrapper for the common "RPC + matching local update + auto-rollback on failure" pattern.

  Replay-safety caveat: snapshot/restore. Concurrent optimistic mutations or interleaved server events on the same stream can lose state on rollback. Snapshot is shallow (slice for arrays); top-level shape changes (push, pop, filter, splice) are rolled back cleanly, in-place mutations of individual item fields are NOT (the snapshot and draft share item references). Replace whole items rather than mutating fields: `draft[i] = { ...draft[i], name: 'x' }`.

- **`defineTopics(map)` helper for centralizing topic patterns.** A small registry helper so stream definitions and any out-of-band consumers (SQL triggers, Postgres NOTIFY shapes, doc generators, devtools panels) reference one source of truth instead of scattering string literals across the codebase.

  ```js
  // src/lib/topics.js
  import { defineTopics } from 'svelte-realtime/server';

  export const TOPICS = defineTopics({
    audit:    (orgId)       => `audit:${orgId}`,
    security: (orgId)       => `security:${orgId}`,
    feed:     (orgId, kind) => `feed:${orgId}:${kind}`,
    systemNotices: 'system:notices'
  });
  ```

  Stream definitions reference the registry directly:

  ```js
  import { TOPICS } from '$lib/topics';
  import { live } from 'svelte-realtime/server';

  export const auditFeed = live.stream(
    (ctx, orgId) => TOPICS.audit(orgId),
    loadAudit
  );
  ```

  Returned object exposes the same entries the input did, plus two non-enumerable metadata properties for tooling and docs:

  - `__patterns` - `name -> pattern string` map derived by calling each function with sentinel placeholders matching its arity (`{arg0}`, `{arg1}`, ...). Useful for generating SQL trigger comments or doc-site cross-references that won't drift from the live registry.
  - `__definedTopics: true` - runtime marker tools can use to detect a topic registry.

  Validation runs at registration: empty entries, non-string-non-function entries, or use of reserved names (`__patterns`, `__definedTopics`) throws immediately so misconfiguration fails fast at app boot.

  Doesn't solve the SQL/TypeScript boundary by itself, but makes mismatches greppable (one canonical reference per topic name) and registry-checkable (tooling can compare `TOPICS.__patterns` against the actual SQL or NOTIFY shapes).

- **`onUnsubscribe(ctx, topic, remainingSubscribers)` - third argument exposes the remaining subscriber count.** When the last consumer of a stream leaves, the hook can now tear down the upstream feed without app-side bookkeeping. Backwards-compatible: existing handlers ignoring the extra argument keep working unchanged.

  ```js
  export const orderFeed = live.stream(
    (ctx, orgId) => `orders:${orgId}`,
    loadOrders,
    {
      onSubscribe: (ctx, topic) => upstream.subscribe(topic),
      onUnsubscribe: (ctx, topic, remaining) => {
        if (remaining === 0) upstream.unsubscribe(topic);
      }
    }
  );
  ```

  `remainingSubscribers` is the count of OTHER WebSockets still holding a realtime-stream subscription to the topic after the current one drops. The hook fires once per logical subscription on the dropping connection (mirroring `onSubscribe` firings); every firing for one drain sees the same `remainingSubscribers` value, so the `=== 0` check inside the hook is meaningful regardless of how many logical subs the dropping ws had.

  Replaces the common app-side pattern of "maintain my own per-topic ws set" - the realtime layer was already tracking exactly this information for its own bookkeeping.

- **`quiescent` store on the client for "all streams settled" detection.** A new top-level Readable from `svelte-realtime/client` emits `true` when every active stream has finished loading (or errored) and `false` while at least one is fetching or recovering. Drop a single page-level loading state at the moment all streams settle, instead of flickering one spinner per stream:

  ```svelte
  <script>
    import { quiescent } from 'svelte-realtime/client';
    import { auditFeed, presence, reactions } from '$live/dashboard';
    const a = auditFeed.subscribe(/* ... */);
    const p = presence.subscribe(/* ... */);
    const r = reactions.subscribe(/* ... */);
  </script>

  {#if !$quiescent}
    <Spinner />
  {:else}
    <Dashboard />
  {/if}
  ```

  The same signal also detects "all streams have caught up after a reconnect" - watch for a `false -> true` transition while the adapter's connection status is `'open'`. Pair with the `failure` store and the adapter's `status` store to render a complete connection state per page.

  Streams contribute to the in-flight count from their first subscriber until they reach `'connected'` or `'error'`. A stream defined but never subscribed does not count. Initial value is `true` (no streams yet).

- **`live.lock(keyOrConfig, fn)` for per-key serialization.** Wraps an RPC handler so concurrent calls that resolve to the same lock key run one at a time in FIFO order; calls on different keys run in parallel. Same composable shape as `live.validated` / `live.idempotent` / `live.rateLimit`.

  ```js
  // Per-org leaderboard recompute: only one in-flight recompute per org
  export const recomputeLeaderboard = live.lock(
    (ctx) => `leaderboard:${ctx.user.organization_id}`,
    async (ctx) => {
      const rows = await db.expensive.recompute(ctx.user.organization_id);
      ctx.publish(`org:${ctx.user.organization_id}:leaderboard`, 'set', rows);
      return rows;
    }
  );

  // Static key (single global section)
  export const rebuildSearchIndex = live.lock(
    'search-index-rebuild',
    async (ctx) => { /* ... */ }
  );

  // Custom lock implementation (multi-instance via Redis, etc.)
  // Any object exposing withLock(key, fn) works.
  export const settleInvoice = live.lock(
    { key: (ctx, id) => `invoice:${id}`, lock: customLock },
    live.validated(InvoiceIdSchema, async (ctx, id) => settle(id))
  );
  ```

  Use for cron-ish triggers, expensive recompute, single-flight cache fills, and atomic read-modify-write on shared records.

  Key resolver returning `null`, `undefined`, or `''` bypasses the lock entirely for that call (the handler runs unguarded). Handler errors propagate to the caller and do NOT block subsequent waiters. Composes with the rest of the `live.*` wrapper family.

  Default lock is in-process. For multi-instance deployments, pass any object exposing `withLock(key, fn)` matching the contract via `{ lock }`.

- **Typed subscribe-denial codes on stream `error` stores.** When the server's `subscribe` hook denies a stream subscription, the denial reason now arrives on the stream's existing `error` store as a typed `RpcError` whose `code` is the canonical denial code. Apps can render targeted UI per cause instead of decoding a generic `INTERNAL_ERROR`:

  ```svelte
  <script>
    import { auditFeed } from '$live/audit';
    const err = auditFeed.error;
  </script>

  {#if $err?.code === 'UNAUTHENTICATED'}
    <p>Please sign in to view audit history.</p>
  {:else if $err?.code === 'FORBIDDEN'}
    <p>You don't have access to this organization's audit log.</p>
  {:else if $err?.code === 'RATE_LIMITED'}
    <p>Too many requests. Please wait a moment.</p>
  {:else if $err?.code === 'INVALID_TOPIC'}
    <p>Invalid feed identifier.</p>
  {:else if $err}
    <p>Audit feed unavailable: {$err.message}</p>
  {/if}
  ```

  Canonical codes: `UNAUTHENTICATED`, `FORBIDDEN`, `INVALID_TOPIC`, `RATE_LIMITED`. Custom strings the server's `subscribe` hook returns are passed through verbatim as `code` (e.g. `KYC_PENDING`, `PLAN_LOCKED`), so apps can switch on app-specific reasons too. The denial routes via the adapter's `denials` Readable; `stream.error` is the existing `RpcError | null` store, no new public API.

  Same denial naturally fans out to every stream subscribed to the same topic. Stream lifecycle handles the listener wiring: registers on first successful stream RPC (when the topic is known), deregisters on `cleanup()` so HMR / unsubscribe / re-subscribe behave predictably.

- **Dev-mode publish-rate warning.** When a topic crosses 200 events/sec (default, configurable), a one-shot `console.warn` fires pointing at the two natural mitigations:

  ```
  [svelte-realtime] Topic 'cursor:42' is publishing 800 events/sec.
    For high-frequency streams, consider one of:
      live.stream(topic, loader, { coalesceBy: (data) => data.userId })  // latest-value-wins, queued per subscriber
      live.stream(topic, loader, { volatile: true })                     // drop on backpressure, best-effort
    See: https://svti.me/highfreq
  ```

  The two strategies have different intents: `coalesceBy` keeps the latest value per key and replaces the pending value on each new publish (best for cursors, prices, presence - you want the latest value to land); `volatile: true` drops on backpressure with no buffering (best for typing indicators, telemetry pings - a missed frame is gone for good). Pick the one that matches the topic's intent.

  Topics already configured with EITHER `coalesceBy` or `volatile: true` are silently skipped - the user has already chosen their tool, no need to nag. The warning surfaces a real optimization apps miss because they don't know it exists. It runs only in development builds (hard-gated to `NODE_ENV !== 'production'`); production has zero cost. One warning per topic per process so the output never gets noisy. The sampler reads `platform.pressure.topPublishers` which the adapter is already maintaining, so the only added cost in development is one `setInterval` per platform with no per-publish overhead.

  Configurable via `live.publishRateWarning(...)`:

  ```js
  // hooks.ws.js or a startup module

  // Disable entirely (CLI tooling, noisy environments)
  live.publishRateWarning(false);

  // Lower the bar for noisier insight
  live.publishRateWarning({ threshold: 50 });

  // Sample more frequently than the 5s default
  live.publishRateWarning({ threshold: 200, intervalMs: 1000 });
  ```

  Validation runs at registration: invalid `threshold` / `intervalMs` (non-positive, non-finite, wrong type) throws immediately so misconfiguration fails fast.

- **`failure` store on the client for typed reconnect-failure UI.** A new top-level export from `svelte-realtime/client` carries the cause of the most recent non-open connection-status transition, so apps can render targeted UI per failure class instead of decoding close codes themselves.

  ```svelte
  <script>
    import { failure } from 'svelte-realtime/client';
    import { status } from 'svelte-adapter-uws/client';
  </script>

  {#if $failure?.class === 'TERMINAL'}
    <p class="error">Session expired. <a href="/login">Sign in again</a></p>
  {:else if $failure?.class === 'EXHAUSTED'}
    <button onclick={() => location.reload()}>Reconnect</button>
  {:else if $failure?.class === 'THROTTLE'}
    <p class="warn">Server is busy, retrying shortly...</p>
  {:else if $failure?.class === 'AUTH'}
    <p class="error">Could not authenticate (HTTP {$failure.status})</p>
  {:else if $status === 'disconnected'}
    <span>Reconnecting...</span>
  {/if}
  ```

  Discriminated union on `kind`:

  - `{ kind: 'ws-close', class: 'TERMINAL' | 'EXHAUSTED' | 'THROTTLE' | 'RETRY', code, reason }` for WebSocket closes.
  - `{ kind: 'auth-preflight', class: 'AUTH', status, reason }` for `configure({ auth: true })` preflight failures. HTTP `status` (not `code`) so `4401` close vs `401` preflight cannot be confused.

  Five classes:

  - `TERMINAL` - server permanently rejected the client (1008 / 4401 / 4403). Retry loop stopped.
  - `EXHAUSTED` - `maxReconnectAttempts` hit; the network never recovered.
  - `THROTTLE` - server signalled rate-limiting (4429). Reconnect still scheduled, jumped ahead in the backoff curve.
  - `RETRY` - normal transient drop (1006 abnormal, network blip, server restart). Reconnect in progress.
  - `AUTH` - `configure({ auth: true })` HTTP preflight failed before the WebSocket was opened. 4xx is terminal; 5xx and network errors retry.

  Lifecycle: `null` while connected (or before any failure), set on the failing transition, cleared on the next successful `'open'`. NOT set on intentional `close()` - the deliberate-end state is `failure === null` paired with the underlying `status === 'failed'`. Types `Failure` and `FailureClass` are exported alongside.

  Requires `svelte-adapter-uws@^0.5.0-next.5` (peer floor bumped from `next.4`); the store is a one-line re-export of the adapter's `failure` primitive with no transformation.

- **`ctx.requestId` for correlation logging.** The adapter assigns a correlation id per WebSocket connection (stable across every event on that connection) and per HTTP request, honoring an inbound `X-Request-ID` when present. Surfaced on `LiveContext` and `CronContext` so handlers can structured-log the same id from every step of one user's interaction without piping it through their handler signatures.

  ```js
  export default live(async (ctx, input) => {
    log.info({ requestId: ctx.requestId, userId: ctx.user?.id }, 'order received');
    const order = await db.orders.create(input);
    return order;
  });
  ```

  Requires `svelte-adapter-uws@^0.5.0-next.4` (already the peer floor) for the underlying `platform.requestId`. Platforms that don't set it leave `ctx.requestId` as `undefined`.

- **`volatile: true` option on `live.stream()` for fire-and-forget streams.** Marks a stream as intentionally drop-on-backpressure - typing indicators, cursor positions, telemetry pings, anything where a missed frame is gone for good. Two effects:

  - Disables per-event seq stamping for the topic (passes `seq: false` through to the adapter). A reconnect carrying `lastSeenSeq` won't try to backfill the gaps, which is the correct semantic for these stream shapes.
  - Declares intent so the option's presence makes the stream's volatility self-documenting at the call site.

  ```js
  export const cursors = live.stream(
    (ctx, roomId) => `room:${roomId}:cursors`,
    async () => loadInitialCursors(),
    { merge: 'cursor', volatile: true }
  );

  // Per-call form (e.g. inside an RPC handler that fires telemetry pings):
  ctx.publish('telemetry/ping', 'tick', { ts: Date.now() }, { volatile: true });
  ```

  Wire-level "drop on backpressure" is the adapter's default behavior across `platform.publish`, `platform.publishBatched`, and `platform.send` - uWS auto-skips any subscriber whose outbound buffer is over `maxBackpressure` (default 64 KB), per-connection, while non-backpressured subscribers still receive the frame. So `volatile: true` is mostly an intent-declaration + seq-stamping decision on this side; the actual frame-drop happens automatically below us.

  Cannot combine with `coalesceBy` (latest-value-wins requires a queue; volatile drops on backpressure - different intents) or `replay` (volatile messages aren't buffered for resume). Both combinations throw at registration with a guiding error message.

- **Dev-mode shape check on `.hydrate()`.** When `.hydrate()` is called with a value that doesn't match the stream's merge strategy (`crud` / `latest` / `presence` / `cursor` expect arrays; `set` accepts anything), a one-shot `console.warn` fires with the stream path, the configured merge strategy, and the actual type that was passed. Caught early, the fix is usually a missing `.data` unwrap on a paginated SSR response or a typo in the merge option. Stripped from production builds via the existing `process.env.NODE_ENV` gate. `null` and `undefined` are treated as "no data yet" and never warn.

- **`live.rateLimits({ default, overrides, exempt })` for registry-level RPC rate limiting.** Configure rate limits centrally instead of wrapping every handler with `live.rateLimit(...)`. The default rule applies to every RPC path that doesn't have its own per-handler wrapping; per-path overrides tighten or loosen specific paths; `exempt` opts paths out entirely.

  ```js
  // hooks.ws.js or a startup module
  live.rateLimits({
    default: { points: 200, window: 10_000 },
    overrides: {
      'chat/sendMessage': { points: 50, window: 10_000 },
      'orders/create':    { points: 5,  window: 60_000 }
    },
    exempt: ['presence/moveCursor', 'cursor/move']
  });
  ```

  Resolution order per call: `exempt` -> per-handler `live.rateLimit(...)` wrapping (explicit wins over central) -> `overrides[path]` -> `default` -> none. Per-path buckets are keyed by `(path, ctx.user.id)` and use the same sliding-window logic as the existing `live.rateLimit` decorator - both share one bucket map and one sweep timer. Rejected calls return `{ ok: false, code: 'RATE_LIMITED', retryAfter }` matching the existing wrapper's failure shape.

  Stream subscribes are not rate-limited by this primitive (subscribe-rate shaping is the adapter's concern). Pass `null` to clear the registry. Validation runs at registration: invalid `points` / `window` / unknown shape throws immediately so misconfiguration shows up at boot rather than mid-traffic.

- **Automatic wire-level publish batching.** Every `ctx.publish()` made within one microtask now flushes as a single batched WebSocket frame to each subscriber, instead of one frame per call. A handler that publishes 50 items in a `for` loop produces ONE outbound frame per subscriber, not 50. No code change required - handlers keep using `ctx.publish` exactly as before. Subscribers that don't advertise the `'batch'` capability fall back to per-event delivery automatically.

  ```js
  // Bulk import: 50 ctx.publish calls => 1 frame per subscriber
  export const importItems = live(async (ctx, items) => {
    const created = await db.bulkInsert('items', items);
    for (const row of created) {
      ctx.publish(`org:${ctx.user.organization_id}:items`, 'created', row);
    }
  });
  ```

  Behavior preserved across the existing per-topic features:

  - Streams configured with `coalesceBy` continue to use `platform.sendCoalesced` per-subscriber (latest-value-wins replacement). Those publishes do not enter the batched path - the two primitives produce different wire shapes intentionally.
  - Streams configured with `transform` apply the projection BEFORE queuing into the batch. Subscribers see the projected wire data; `coalesceBy` extractors still see the original.
  - `ctx.batch([msgs])` (the documented 0.4.0 list form) is unchanged.
  - `ctx.throttle`, `ctx.debounce`, and `ctx.signal` retain their own scheduling and are not auto-batched.

  Each `await` boundary inside a handler crosses a microtask, so publishes interleaved with awaits flush in their natural order rather than being held until handler exit - the timing semantics every existing handler depends on still hold. Requires `svelte-adapter-uws@^0.5.0-next.4` for the underlying `platform.publishBatched` primitive; older adapters fall back transparently to per-event publishes.

- **Org/user-scoped access predicates + `guard({ authenticated })` + `live.scoped()`.** Four small pieces that close the most common authorization-bypass holes without per-handler boilerplate or magic auto-detection.

  ```js
  // Module-level auth declarative shorthand
  export const _guard = guard({ authenticated: true });

  // Stream: subscriber's org must match the topic arg
  export const auditFeed = live.stream(
    (ctx, orgId) => `audit:${orgId}`,
    loader,
    { access: live.access.org() }
  );

  // RPC: the input's orgId must match the caller's org
  export const updateOrg = live.scoped(
    live.access.org({ from: (ctx, input) => input.orgId }),
    live.validated(schema, async (ctx, input) => updateOrg(input))
  );

  // Compose multiple predicates (e.g. own-user OR admin)
  const isAdmin = (ctx) => ctx.user?.role === 'admin';
  export const adminOrSelfFeed = live.stream(
    (ctx, userId) => `notes:${userId}`,
    loader,
    { access: live.access.any(isAdmin, live.access.user()) }
  );
  ```

  - **`guard({ authenticated: true })`** - declarative shorthand. Throws `UNAUTHENTICATED` when `ctx.user` is null. Composes with function-style middleware via `guard(...)`'s variadic args: `guard({ authenticated: true }, customCheck)`.
  - **`live.access.org(opts?)`** - predicate returning `true` when an extracted value (default arg 0) equals `ctx.user.organization_id` (default field). Returns `false` for null users (anonymous never passes). Configurable via `from` and `orgField`.
  - **`live.access.user(opts?)`** - predicate returning `true` when an extracted value (default arg 0) equals `ctx.user.user_id` (default field, matching `[table]_id` convention). Configurable via `from` and `userField`.
  - **`live.scoped(predicate, fn)`** - wraps an RPC handler with a predicate. Throws `UNAUTHENTICATED` (no user) or `FORBIDDEN` (user present) when the predicate returns false. Async predicates are awaited. Composes with `live.validated`, `live.rateLimit`, etc. Streams use the `access` option instead.
  - **Stream `access` predicates now receive args.** `access(ctx, ...args)` lets the new args-aware helpers fire on the right value. Existing predicates that take only `ctx` are unaffected (extra args ignored).
  - **`live.access.any` / `.all` forward args** so `org()` and `user()` predicates compose. Existing call sites are unchanged.

  Defaults follow the SQL `[table]_id` convention (`user_id`, `organization_id`). Override per-helper if your data shape differs (e.g. `live.access.org({ orgField: 'tenant_id' })`).

- **`transform` option on `live.stream()` for server-side projection.** Define the wire shape once; the framework applies it to BOTH the initial loader result AND every subsequent live publish for that topic. Typical 80-90% payload reduction on data-heavy streams (audit logs, dashboards, anything where the database row has 30 columns and the client needs 4).

  ```js
  export const auditFeed = live.stream(
    (ctx, orgId) => `audit:${orgId}`,
    async (ctx, orgId) => db.auditRows.recent(orgId, 50),
    {
      merge: 'crud', key: 'id',
      transform: (row) => ({
        id: row.record_id,
        op: row.operation,
        at: row.changed_at
      })
    }
  );
  ```

  Applied per-item for array results (covers `crud` / `latest` / `presence` / `cursor` merge) and to the whole value for non-arrays (covers `set` merge). Paginated loader responses (`{ data, hasMore, cursor }`) transform `.data` only. Composes with `coalesceBy` (the key extractor sees ORIGINAL pre-transform data; subscribers see the transformed wire shape). Streams without `transform` are unaffected. Works through `.load()` for SSR. The transform must be synchronous.

  Implementation note: pre-subscribe publishes for a topic go through raw (the per-topic transform registry is populated when the first subscriber arrives). For typical app patterns this is invisible since publishes follow subscribes.

- **`args` schema option on `live.stream()`.** Validates the stream's argument tuple at subscribe time, BEFORE the topic function runs - prevents topic injection via malformed dynamic-topic args. Accepts any Standard Schema-compatible schema (Zod, ArkType, Valibot v1+, etc.); the schema validates the whole args tuple, so use `z.tuple([...])` or the equivalent.

  ```js
  import { z } from 'zod';

  export const auditFeed = live.stream(
    (ctx, orgId) => `audit:${orgId}`,
    async (ctx, orgId) => loadFeed(orgId),
    { args: z.tuple([z.string().uuid()]) }
  );
  ```

  Validation failures reject the subscribe with code `VALIDATION` and a populated `issues` array, matching the existing `live.validated()` shape. Validated/coerced args reach the topic function and the loader, so Zod transforms (e.g. `z.string().toLowerCase()`) apply downstream. Streams without `args` are unaffected - back-compat preserved. Works through `.load()` for SSR too.

- **Per-RPC `timeout` override via `.with({ timeout })`.** Long-running queries no longer have to share the global 30s timeout. Pass a per-call override to wait longer:

  ```js
  // Wait up to 2 minutes for this report
  const report = await generateReport.with({ timeout: 120_000 })(params);

  // Composes with idempotency
  await charge.with({ idempotencyKey: 'k1', timeout: 90_000 })(payload);
  ```

  Resolution order: per-call `timeout` > global `configure({ timeout })` > 30s default. Timeout-only `.with()` calls do NOT dedup against the base path within a microtask - the longer-waiting caller would otherwise be rejected at the shorter call's timeout. Idempotency dedup still applies when `idempotencyKey` is set. Per-call `timeout` is ignored inside `batch(fn)` (the batch-level timer governs all collected calls).

  The error message now reflects the actual timeout (`RPC 'foo/bar' timed out after 120s` instead of always saying "30s"), and the device-sleep detection threshold scales with the effective timeout so longer overrides don't misfire as `SLEEP_TIMEOUT`.

- **Structured guard error codes + descriptive `.load()` error.** Two ergonomics fixes that work together:

  - **Bare `Error` thrown from a `guard()` is now auto-classified.** Previously, `throw new Error('login required')` from a guard reached the client as `INTERNAL_ERROR` (5xx-class, generic "Internal server error" message). Now it becomes `UNAUTHENTICATED` when `ctx.user` is null, `FORBIDDEN` when present - 4xx-class with the matching generic message ("Authentication required" / "Access denied"). The original error is preserved on `.cause` for server-side logging without leaking to the wire. Throwing `new LiveError('FORBIDDEN', 'Account suspended')` directly continues to propagate code AND message verbatim, for guards that want a specific reason.

  - **`.load()` on a guarded stream now throws a descriptive Error when called without a user.** Previously it warned in dev and called the guard with `ctx.user = null`, producing a confusing downstream failure. Now omitting `user` entirely is treated as a developer mistake and surfaces immediately:

    ```
    [svelte-realtime] 'audit/feed' has a guard but .load() was called without a user.
      Pass it explicitly:    stream.load(platform, { user: locals.user })
      Or opt into anonymous: stream.load(platform, { user: null })
      See: https://svti.me/ssr
    ```

    Passing `user: null` explicitly continues to bypass this check (anonymous opt-in), so apps that legitimately call guarded streams without a user (e.g., a public read with a permissive guard) keep working.

  - **Access predicates now pick the right code too.** `live.stream({ access: () => false })` previously always returned `FORBIDDEN`; now returns `UNAUTHENTICATED` when `ctx.user` is null and `FORBIDDEN` otherwise.

  Standard guard / framework codes are now documented on `LiveError`: `UNAUTHENTICATED`, `FORBIDDEN`, `RATE_LIMITED`, `VALIDATION`, `OVERLOADED`, `CONFLICT`, `SERVICE_UNAVAILABLE`, `NOT_FOUND`, `INVALID_REQUEST`, `INTERNAL_ERROR`. User-thrown codes (e.g. `INSUFFICIENT_FUNDS`) continue to pass through unchanged.

- **`live.admission({ classes })` + `ctx.shed(className)` + `classOfService` option** - pressure-aware shedding. Configure named classes of service, each mapped to either an array of pressure reasons or a `(snapshot) => boolean` predicate; the framework evaluates them against the adapter's `platform.pressure` snapshot.

  Two ways to act on the result:

  - **Manual**: `if (ctx.shed('background')) throw new LiveError('OVERLOADED', 'try again later');` - the handler decides what to do (throw, return cached, log, etc.).
  - **Declarative**: `live.stream(topic, loader, { classOfService: 'background' })` - the server auto-rejects new subscribes to that stream with `OVERLOADED` when the class's rule matches current pressure. Existing subscribers are unaffected.

  ```js
  // hooks.server.js
  import { live } from 'svelte-realtime';

  live.admission({
    classes: {
      critical:    [],                                          // never shed
      interactive: ['MEMORY'],                                  // shed only on memory pressure
      background:  ['MEMORY', 'PUBLISH_RATE', 'SUBSCRIBERS']    // shed on any pressure
    }
  });

  // src/live/browse-list.ts
  export const browseList = live.stream('browse:list', loader, {
    classOfService: 'background'
  });
  ```

  Zero overhead when never called: `ctx.shed` returns `false` and `classOfService` is a no-op without `live.admission(...)`. Unknown class names throw at runtime (typo defense). Pressure reasons are validated at registration: `MEMORY`, `PUBLISH_RATE`, `SUBSCRIBERS`, `NONE` - mirroring the adapter's enum.

- **`delta.fromSeq(sinceSeq)` on `live.stream()`** - the user-provided bridge tier for three-tier reconnect. When a client reconnects with a `seq` older than the bounded replay buffer can satisfy, the server now calls `delta.fromSeq(clientSeq)` to fetch missed events from the durable store (typically Postgres) before falling back to a full rehydrate. Resolution order on subscribe-with-seq is now:

  1. **Replay buffer** (`platform.replay.since`) - bounded, fast.
  2. **`delta.fromSeq(clientSeq)`** - user-provided database query, unbounded.
  3. **Full rehydrate** via the loader - always safe.

  Returning `null`/`undefined` falls through to the next tier. Returning `[]` means "nothing missed" (no-op for the client). Each event should carry a `seq` field so the client's `_lastSeq` advances; if events lack `seq`, the response's top-level `seq` falls back to `platform.replay.seq(topic)` when available.

  ```js
  export const auditFeed = live.stream(
    (ctx, orgId) => `audit:${orgId}`,
    async (ctx, orgId) => loadRecentAudit(orgId),
    {
      replay: true,
      delta: {
        fromSeq: async (sinceSeq) => db.audit
          .where('seq', '>', sinceSeq)
          .orderBy('seq', 'asc')
          .get()
      }
    }
  );
  ```

  Coexists with the existing schema-version `delta.version` / `delta.diff` (orthogonal - schema vs event continuity).

- **`coalesceBy` option on `live.stream()`** turns a stream into a latest-value stream under backpressure. With `coalesceBy: (data) => data.auctionId` set, every `ctx.publish(topic, event, data)` for that stream's topic fans out via the adapter's per-socket `sendCoalesced` instead of broadcasting via `publish`. Each subscriber holds at most one pending message per `(topic, coalesceBy(data))` key: if a newer publish arrives before the previous frame drains to the wire, the older value is dropped in place. Latest value wins. Use for high-frequency streams where intermediate values are noise: price ticks, cursor positions, presence state, scrub positions. For at-least-once delivery, leave the option unset and the broadcast path is byte-identical to today.

  ```js
  export const auctionPrice = live.stream(
    (ctx, auctionId) => `auction:${auctionId}`,
    async (ctx, auctionId) => loadCurrentPrice(auctionId),
    { merge: 'set', coalesceBy: (data) => data.auctionId }
  );
  ```

- **`live.idempotent({ keyFrom?, store?, ttl? }, fn)`** wraps an RPC handler so that retries with the same key return the cached result without re-running the handler. Two ways to supply the key:
  - **Server-derived:** `keyFrom: (ctx, input) => \`order:${ctx.user.id}:${input.clientOrderId}\`` - the framework computes the key, the client doesn't need to know about idempotency.
  - **Client-supplied:** the client calls `createOrder.with({ idempotencyKey: crypto.randomUUID() })(payload)` and the key rides on the wire envelope.

  Default TTL is 48 hours. Default store is a bounded in-process map (zero-config). Concurrent in-flight calls with the same key share one handler invocation; only successful results are cached, so a thrown handler aborts the slot and the next caller re-runs. Composes with `live()`, `live.validated()`, `live.rateLimit()`, and other wrappers. For multi-instance deployments, pass `store: createIdempotencyStore(redis)` from `svelte-adapter-uws-extensions/redis/idempotency` - the in-process store and the distributed store implement the same three-state `acquire(key, ttlSec)` contract, so the swap is a one-line change.

  Until now, the only client-side dedup was a microtask-window collapse of identical RPC calls (`_dedupMap`). That helped against double-clicks but did nothing for a retry 200 ms later: the server happily re-ran the handler. This closes that gap.

## [0.4.23] - 2026-04-27

### Fixed

- **`live.metrics()` documentation now matches a working integration.** The README's "Prometheus metrics" example imported a non-existent `createMetricsRegistry` from `svelte-adapter-uws-extensions/prometheus`, and the `server.d.ts` JSDoc example imported a non-existent `createRegistry`. The real export is `createMetrics`, and its registry methods take positional args (`counter(name, help, labelNames)`) where `live.metrics()` calls them with options-object form (`counter({ name, help, labelNames })`). The README now shows a six-line adapter that bridges the two and is paired with `metrics.handler` for the `/metrics` endpoint. JSDoc and type declarations updated to match.

### Added

- **`MetricsRegistry` interface in `server.d.ts`.** TypeScript users now get autocomplete and structural validation on the registry shape passed to `live.metrics()`, replacing the previous `registry: any` signature.
- **Integration test exercising the real extensions registry.** `test/server.test.js` now imports `createMetrics` from `svelte-adapter-uws-extensions/prometheus` and runs the documented adapter shim against it, asserting that RPC counters, the duration histogram, the error counter, the stream subscription gauge, and the cron counter all flow through to the registry's serialized output. Catches future regressions in either package's exports or method shape.

---

## [0.4.22] - 2026-04-17

### Added

- **`configure({ auth })` forwards to the adapter's connect preflight.** Pass `true` to use the default `/__ws/auth` path or a string to override it. Required behind Cloudflare Tunnel and other strict edge proxies that silently drop `Set-Cookie` on WebSocket `101 Switching Protocols` responses, and to opt into the `authenticate` hook shipped in `svelte-adapter-uws` 0.4.12. Fully backwards compatible - callers that don't pass `auth` behave identically. Until now this required reaching past `svelte-realtime/client` to seed the adapter singleton manually.
- **Cloudflare-Tunnel symptom detector.** When the client observes two consecutive WebSocket `open -> close` cycles inside one second with no time spent in the open state, it logs a one-shot `console.warn` pointing at `https://svti.me/cf-cookies` with the fix. The warning is suppressed when `configure({ auth })` is already set. This catches the silent-1006 production failure mode that traditionally takes hours to diagnose.

### Changed

- **Peer dependency `svelte-adapter-uws` bumped to `>=0.4.12`** so the new `auth` option and `authenticate` hook are guaranteed to be available. Older versions silently ignored unknown `connect()` options anyway, but pinning the floor makes the new docs trustworthy.

---

## [0.4.21] - 2026-04-16

### Breaking Changes

- **Stream store errors no longer replace the data value.** Previously, connection failures, timeouts, and rejected fetches set the store value to `{ error: RpcError }`, replacing whatever data was there. This caused `($store ?? []).filter(...)` and similar patterns to crash with a TypeError because the error object is truthy but not an array. The store value now always holds your data type (or `undefined` while loading). Errors are surfaced on a separate `.error` store instead.

  **Migration:** Replace `$store?.error` checks with `store.error` (a `Readable<RpcError | null>`):

  ```diff
  - {#if $messages?.error}
  -   <p>{$messages.error.message}</p>
  + const err = messages.error;
  + {#if $err}
  +   <p>{$err.message}</p>
  ```

  Code that only uses `$store === undefined` for loading and otherwise treats the value as data requires no changes.

### Added

- **`.error` and `.status` reactive stores on every stream.** `store.error` is a `Readable<RpcError | null>` that holds the current error (or `null` when healthy). `store.status` is a `Readable<'loading' | 'connected' | 'reconnecting' | 'error'>` that tracks connection state. Both clear automatically on successful reconnect and reset on cleanup.

---

## [0.4.20] - 2026-04-14

### Fixed

- **`live.derived()` recomputation now receives `ctx.user` from the subscribing client.** Dynamic derived compute functions that check `ctx.user` (e.g. auth guards like `if (orgId !== ctx.user.organization_id)`) previously crashed with a TypeError because `ctx.user` was always null during recomputation. The user data from the first subscriber is now stored on the derived instance and passed through to the compute function.
- **Lazy-registered derived streams no longer prevent `_activateDerived` from wrapping `platform.publish`.** When `__registerDerived` received a lazy loader, it returned before setting `_hasDynamicDerived = true`, causing `_activateDerived` to skip wrapping if called before the lazy queue resolved. The flag is now set eagerly when the lazy entry is queued.
- **Dynamic derived topic separator changed from `\x00` to `~`.** The null byte separator was rejected by svelte-adapter-uws at multiple levels: the `esc()` envelope quoter throws on control characters, and subscribe validation silently drops topics containing them. Dynamic derived topics now use `~` (e.g. `dashboard/stats~org_123`), which is printable and compatible with the adapter's topic constraints.

### Added

- **Dev-mode warning when `_activateDerived(platform)` was not called.** When a client subscribes to a `live.derived()` stream and `_activateDerived` has never been called, a one-time console warning is emitted in non-production environments. This catches the silent misconfiguration where SSR hydration works but live updates never arrive.

---

## [0.4.19] - 2026-04-13

### Added

- **Standard Schema support for `live.validated()`.** Any [Standard Schema](https://standardschema.dev/)-compatible validator now works out of the box - Zod, ArkType, Valibot v1+, and others. The `~standard` interface is checked first; existing Zod `.safeParse` and Valibot `._run` paths are preserved as legacy fallbacks. Async schemas are rejected with a clear error. (PR #3 by @joshua1)

---

## [0.4.18] - 2026-04-12

### Fixed

- **`live.derived()` streams now subscribe correctly via RPC.** Derived streams were using an auto-generated `__derived:` topic prefix that collided with the reserved-prefix validation in the RPC handler, silently rejecting every subscription. `__registerDerived` now overrides the topic to use the stream path (e.g. `dashboard/stats` instead of `__derived:7`), which is consistent with how every other stream type works. Dynamic derived topics use the same path base with args appended (`dashboard/stats~orgId`). No special-case exemption needed in the validation layer.
- **Hydrated `live.derived()` stores preserve SSR data through initial subscription.** The server marks derived stream responses with a `derived` flag so the client keeps the existing hydrated value instead of replacing it with a potentially stale result. Live updates via WebSocket still apply normally on top of the hydrated data.

---

## [0.4.17] - 2026-04-12

### Fixed

- **Hydrated channel and derived stores no longer flash to empty on initial subscribe.** Added the `derived` response flag to the server and extended the client-side hydration guard to cover derived streams alongside channels.

---

## [0.4.16] - 2026-04-12

### Added

- **Dynamic `live.derived()` streams.** Source topics can now be parameterized with runtime arguments. Pass a factory function instead of a static array as the first argument: `live.derived((orgId) => [\`members:\${orgId}\`], async (ctx, orgId) => { ... })`. Each unique set of args creates an independent server-side instance with its own source subscriptions and debounce timer. Instances are created when the first subscriber connects and cleaned up automatically when the last subscriber disconnects. On the client, dynamic derived streams are called as functions, just like dynamic `live.stream()`.

---

## [0.4.15] - 2026-04-11

### Added

- **`max` option for `crud` merge strategy.** When set, the client-side buffer drops the oldest items after a `created` event exceeds the cap. In prepend mode, items are trimmed from the end of the array. In append mode, items are trimmed from the start. The key index is maintained correctly after trimming. The default for `crud` is 0 (unlimited), so existing streams are unaffected. The `latest` default remains 50. Use `{ merge: 'crud', prepend: true, max: 200 }` to cap live feeds.
- **`empty` store export.** A `Readable<undefined>` store is now exported from `svelte-realtime/client` and automatically re-exported from every generated `$live/` module. Use it as a fallback for conditional streams without needing `import { readable } from 'svelte/store'`. The generated `$types.d.ts` includes the typed export.

---

## [0.4.14] - 2026-04-10

### Changed

- Added "What the extensions handle" summary to the Redis multi-instance section, documenting cross-instance echo suppression, microtask-batched pipelines, distributed presence with zombie cleanup, replay buffer sequencing, cross-instance rate limiting, and circuit breakers.
- Added "Failure modes" section documenting what happens when Redis goes down, an instance crashes, a client reconnects after a long disconnect, send buffers overflow, and batch/queue limits are hit.
- Expanded "Clustering" section with worker architecture details: SO_REUSEPORT vs acceptor mode, batched cross-worker IPC, health monitoring with heartbeat/timeout, exponential backoff restart, and graceful shutdown behavior.
- Renamed "Limits and gotchas" to "Production limits" and added per-limit behavior descriptions, plus previously undocumented limits: presence refs (10,000), rate-limit identities (5,000), throttle/debounce timers (5,000), and topic length (256 characters).
- Mentioned Postgres LISTEN/NOTIFY as a peer alternative to Redis for cross-instance pub/sub.
- Clarified the benchmarks section to describe what is being measured (full-stack overhead including serialization, routing, and context construction, not transport protocol latency).

## [0.4.13] - 2026-04-09

### Fixed

- `.load()` now warns in dev mode when a guarded module runs with `ctx.user = null`, which usually means `{ user }` was not passed in the options. The warning fires once per path and includes the fix: `stream.load(platform, { user: locals.user })`.
- Generated `$types.d.ts` `.load()` signatures now include `user?` in the options type. Previously only `args?` was typed, so passing `{ user: locals.user }` triggered a TypeScript error even though it worked at runtime.

### Changed

- The SSR hydration example in the README now shows `{ user: locals.user }` being passed to `.load()`.
- Expanded the cross-origin and native app usage section in the README with a standalone client example using `__rpc()` and `__stream()`, and a dual cookie/token auth pattern for the upgrade hook.

## [0.4.12] - 2026-04-09

### Fixed

- RPC path validation now allows hyphens in module names. A live module at `src/live/email-queue.ts` produces the path `email-queue/queueStats`, which was rejected by the server before the handler was even resolved.

## [0.4.11] - 2026-04-09

### Fixed

- Hydrated channel streams no longer flash to empty on initial subscribe or WebSocket reconnect. Channel responses from the server return an empty placeholder (`null` or `[]`) since they have no loader. Previously this overwrote the hydrated SSR data, causing a visible glitch where derived values briefly dropped to zero or empty before live events arrived. The server now marks channel responses so the client can hold the existing value instead of replacing it.

## [0.4.10] - 2026-04-08

### Added

- `configure({ url })` option for cross-origin and native app usage. When set, the client connects to the given WebSocket URL instead of the same-origin default. This enables Svelte Native, React Native, and standalone clients to use a remote SvelteKit backend as their realtime server. Requires `svelte-adapter-uws` 0.4.8+.

## [0.4.9] - 2026-04-07

### Fixed

- SSR stubs for stream exports now include a `.hydrate()` method. Previously, calling `messages.hydrate(data)` or `stats(orgId).hydrate(data)` during server-side rendering crashed because the SSR stub was a bare `readable(undefined)` with no `.hydrate()` method.

## [0.4.8] - 2026-04-07

### Fixed

- `live()`, `live.stream()`, `live.channel()`, `live.binary()`, `live.rateLimit()`, `live.validated()`, `middleware()`, guards, rooms, pipes, and `compose()` now accept `LiveContext<UserData>` in callback signatures. Previously, annotating `ctx` as anything other than `LiveContext` (default `LiveContext<unknown>`) caused a TypeScript error due to contravariant parameter checking.
- Generated `$types.d.ts` declarations now use `StreamStore<T>` instead of `Readable<T>` for stream, channel, derived, and aggregate exports. This exposes `.hydrate()`, `.optimistic()`, `.loadMore()`, and other `StreamStore` methods in autocomplete and type checking.
- Generated `$types.d.ts` declarations now include a `.load()` method type on all stream-like exports, matching the runtime SSR stubs. `messages.load(platform)` in `+page.server.ts` no longer requires a type assertion.

## [0.4.7] - 2026-04-02

### Fixed

- Added missing type declarations for `unsubscribe`, `onError`, `live.metrics`, `live.breaker` in `server.d.ts` and `onDerived` in `client.d.ts`. These exports existed at runtime since 0.4.0 but were absent from the `.d.ts` files, causing "has no exported member" errors in TypeScript projects.

## [0.4.6] - 2026-03-22

### Changed

- Added docs site branding to README and replaced inline error URLs with svti.me short URLs across client, server, and vite plugin error messages.

## [0.4.5] - 2026-03-20

### Fixed

- Batched stream subscribes (multiple streams subscribing in the same microtask) now correctly receive their topic, merge strategy, and initial data. The batch response handler was resolving stream entries with `result.data` instead of the full response envelope, so the topic subscription was never created and initial data was lost.

## [0.4.4] - 2026-03-20

### Fixed

- Streams using `set` or `latest` merge strategies now receive live events after reconnection. Server-provided stream options (merge, key, prepend, max) were applied after the delta sync `unchanged` early return, so reconnecting clients kept the default `crud` merge and silently dropped events.

## [0.4.3] - 2026-03-20

### Fixed

- CLI scaffolder: fixed missing `package.json` file reference, added `--no-add-ons` and `--no-install` flags to `sv create` to prevent interactive prompts hanging under `stdio: pipe`, and updated stale vite config template.

## [0.4.2] - 2026-03-20

### Fixed

- CLI scaffolder: fixed failure on Windows where `sv create` prompted interactively and hung because `stdio: pipe` swallowed the prompts, causing the project directory to never be created.

## [0.4.1] - 2026-03-20

### Fixed

- Added missing `cli-utils.js` to package.json `files` array, fixing `npx svelte-realtime` failing with a module-not-found error.

---

## [0.4.0] - 2026-03-20

### Breaking Changes

#### Package

- **Peer dependency changed from `svelte-adapter-uws >=0.2.0` to `>=0.4.0`.** Core adapter must be upgraded first.
- **Version bumped from 0.1.9 to 0.4.0** to align with the adapter release.

#### Server Hooks

- **New `unsubscribe` hook must be exported from `hooks.ws.js`.** Previously only `message` and `close` were needed. Now export all three: `export { message, close, unsubscribe } from 'svelte-realtime/server';`. The `unsubscribe` hook fires in real time when a client drops a topic (adapter 0.4.0+). **Action:** add the `unsubscribe` export to your `hooks.ws.js`.
- **`close` hook signature changed.** Now receives `{ platform, subscriptions }` instead of `{ platform }`. The `subscriptions` parameter is the Set of topics still active at disconnect time. Existing code that destructures only `platform` is unaffected.
- **`close` hook only fires `onUnsubscribe` for topics still active at disconnect time.** Previously it fired for all topics tracked in an internal map. Now the `unsubscribe` hook handles real-time topic drops; `close` only handles remaining topics. There is no double-firing.

#### Room API

- **`live.room()` with actions now requires `topicArgs` config option.** Previously the room inferred the argument count from `topicFn.length`. Now you must explicitly set `topicArgs` to the number of room-identifying args (excluding `ctx`). **Action:** add `topicArgs: N` to your room config if you use actions.
- **`onLeave` callback signature changed.** Now receives `(ctx, topic)` instead of `(ctx)`. **Action:** update your `onLeave` handlers to accept the topic parameter.
- **`onJoin` now runs after `initFn` succeeds.** Previously `onJoin` ran before `initFn`. If `initFn` throws, `onJoin` is not called (prevents orphaned side effects).

#### Validation

- **`live.validated()` now rejects unrecognized schema types.** Previously it passed input through without validation and logged a dev warning. Now it returns an error. Only Zod (`.safeParse`) and Valibot (`._run`) are supported. **Action:** ensure you are using a supported validation library.

#### Error Handling

- **`onCronError()` is deprecated.** Use `onError()` instead. `onCronError` still works but delegates to the same handler. `onError` covers cron, effects, and derived stream errors.

#### Client

- **`__binaryRpc` now accepts `ArrayBuffer | ArrayBufferView`** instead of just `ArrayBuffer`. Not breaking for callers passing `ArrayBuffer`, but the type signature changed.
- **Stream reconnect backoff changed.** Old: fixed 50-200ms random delay. New: first two attempts use 20-100ms, then exponential backoff up to 5 minutes with jitter. Observable timing difference, not an API change.
- **`batch()` listener merged into the main RPC listener.** The separate `ensureBatchListener()` function was removed. Batch responses are now handled inside the main `__rpc` topic subscriber. No API change, but internal wiring is different.

### Added

#### CLI Scaffolding

- **`npx svelte-realtime my-app`** - interactive project scaffolder. Creates a SvelteKit project with adapter, vite plugins, WebSocket hooks, and a working counter example.

#### Server API

- `ctx.batch(messages)` - publish multiple messages in one call via `platform.batch()`.
- `live.metrics(registry)` - opt-in Prometheus metrics for RPC calls, stream subscriptions, and cron executions.
- `live.breaker(options, fn)` - circuit breaker wrapper. When open, returns a fallback value or throws `SERVICE_UNAVAILABLE`.
- `onError(handler)` - global error handler for server-side errors (cron, effects, derived streams). Replaces `onCronError`.
- `unsubscribe` export from `svelte-realtime/server` - ready-made unsubscribe hook for `hooks.ws.js`.
- Room `.hooks` property - one-liner wiring: `export const { message, close, unsubscribe } = myRoom.hooks;`.

#### Client API

- `onDerived` re-exported from `svelte-adapter-uws/client` - reactive derived topic subscription.
- `configure({ timeout })` - configurable RPC timeout (default 30s).
- Terminal close code handling - codes 1008, 4401, 4403 stop reconnection. After terminal close, all pending RPCs reject with `CONNECTION_CLOSED`, stream stores receive `{ error }`, and the offline queue is drained with errors.
- Device sleep detection - if a timeout fires >90s after its scheduled time, assumes device was sleeping and rejects with `DISCONNECTED` instead of `TIMEOUT`.
- Microtask-batched stream subscribes - multiple subscribe RPCs within one microtask are sent as a single batch frame.

#### Stream Enhancements

- Replay truncation handling - when the replay extension sends `{ reqId, truncated: true }`, the client resets its sequence number and triggers a full refetch.
- Server-provided stream options (merge, key, prepend, max) are now applied BEFORE processing diffs/replay, ensuring the correct merge strategy is used from the start.
- `unchanged` response now drains buffered events after re-subscribing to the topic.
- Topic listener is attached BEFORE flipping `initialLoaded`, preventing events from being dropped during the window between server-side `ws.subscribe(topic)` and client-side listener setup.

#### Validation

- Reserved topic prefix `__` is now rejected at definition time for `live.stream()` and `live.channel()`.
- Async topic functions are rejected at definition time with a clear error message.
- Binary RPC header size validated (rejects >65535 bytes with `PAYLOAD_TOO_LARGE`).

#### Documentation (README)

- Quick start section with `npx svelte-realtime my-app`.
- `ctx.batch()` documentation and server-side batching example.
- Terminal close codes section.
- Prometheus metrics section.
- Circuit breaker section.
- Tauri and Capacitor integration guide.
- Room hooks shortcut documentation.
- Replay truncation handling documentation.

### Changed (Under the Hood)

#### Performance

- **Swap-remove for array deletions** in crud, presence, and cursor merge strategies. Replaces `Array.splice()` + index rewrite (O(n)) with O(1) swap-and-truncate. Applies to both client stores and benchmarks.
- **Double-buffer swap pattern** for RAF event batching. Reuses two pre-allocated arrays per frame instead of allocating new ones.
- **RAF dedup** for idempotent events (updated, update, join). Within a single frame, keeps only the last event per entity key.
- **Reusable binary frame buffer** for binary RPC calls. Grows by 2x to avoid frequent reallocation.
- **Ring buffer for devtools history** (O(1) insertion instead of array.shift).
- **O(1) stream cache eviction** using an evictable set instead of full cache scan.
- **Deferred stream cleanup via queueMicrotask** prevents thrashing on rapid unsubscribe+resubscribe cycles.
- **Overflow dedupe map** for stream cache - active stores that exceed the main cache limit are tracked separately.
- Dedupe key encoding uses typed prefixes (`S`, `#`, `B`, `N`, `U`) to avoid ambiguity between types.
- `_dirty` flag skips store.set when merge produces no change (e.g. `set` merge with identical value).
- Cron field parser accepts field index for better error messages.
- `_copyStreamMeta()` consolidates metadata copying for `gate()`, `pipe()`, and wrappers.
- `_buildCtx()` factory ensures monomorphic V8 hidden class for ctx objects.
- `_propagateRateLimitPath()` walks wrapper chains (validated -> rateLimit) to set path on nested wrappers.
- Rate limit identity uses stable per-connection guest IDs instead of `'anon'` for unauthenticated users.
- Rate limit hard cap only applies to new buckets - existing identities always pass through.
- Stream history recording skips arrays >200 items to avoid excessive memory.
- Aggregate `__registerAggregate` hydrates snapshot asynchronously at registration time.

#### Reliability

- Stream subscription rollback (`_rollbackStreamSubscribe`) - if `initFn` throws after `ws.subscribe(topic)`, the subscription is undone and `onUnsubscribe` fires.
- Per-socket stream ownership tracking (`_wsStreamOwners`) with refcounting replaces the old `_dynamicSubscriptions` WeakMap.
- Room presence uses per-topic+userId refcounting with grace period timers to handle multi-tab scenarios without phantom leaves.
- Reconnect attempts tracked per stream with exponential backoff (base 2.2, max 5min, 25% jitter). Reset on successful fetch.
- Vite plugin: `_warnUnsafeExports()` checks for export names with characters invalid in RPC paths.
- Vite plugin: improved stream option extraction with proper brace/bracket/string parsing.

---

## [0.1.9] - 2026-03-15

See [git history](https://github.com/lanteanio/svelte-realtime/commits/main) for changes prior to 0.4.0.

## [0.1.8] - 2026-03-15

This published version was previously covered by the [0.1.9 and earlier archive](#019---2026-03-15). Its exact artifact identity is retained in the [release manifest](docs/release-manifest.md); separate original release notes are unavailable.

## [0.1.7] - 2026-03-15

This published version was previously covered by the [0.1.9 and earlier archive](#019---2026-03-15). Its exact artifact identity is retained in the [release manifest](docs/release-manifest.md); separate original release notes are unavailable.

## [0.1.6] - 2026-03-15

This published version was previously covered by the [0.1.9 and earlier archive](#019---2026-03-15). Its exact artifact identity is retained in the [release manifest](docs/release-manifest.md); separate original release notes are unavailable.

## [0.1.5] - 2026-03-15

This published version was previously covered by the [0.1.9 and earlier archive](#019---2026-03-15). Its exact artifact identity is retained in the [release manifest](docs/release-manifest.md); separate original release notes are unavailable.

## [0.1.4] - 2026-03-14

This published version was previously covered by the [0.1.9 and earlier archive](#019---2026-03-15). Its exact artifact identity is retained in the [release manifest](docs/release-manifest.md); separate original release notes are unavailable.
