# Smoothed entities

Use `live.smooth()` for a dragged shape or an avatar. The server owns the
state. The client predicts local movement and interpolates remote updates.
Start with a [shared function](#share-the-update-function) that both sides can run.

## Encoding and deployment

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

Use the generated `$live` factory for entities a user drives continuously, such as a dragged shape or an avatar. The server declares `live.smooth()`. The generated client imports `createSmoothView` from `svelte-realtime/smooth`. It returns a reactive `SmoothEntity` by default. With `mode: 'pull'`, it returns a pull view for reading state from your own render loop.

The local entity responds on the same frame as the input; remote entities animate between updates; clients send commands and the server owns state. Each resolved name identifies one smooth world in its tenant or untenanted scope. Give each declaration a disjoint topic range across workers and rollouts. Realtime refuses duplicate literal topics and overlaps it can detect on the worker.

Callbacks whose values are used immediately must be synchronous: `initial`, `apply`, `onMissing`, `wire.state.pack`, `interest.position`, `hitTest.position`, and `hitTest.shot.origin` and `dir`. Native async functions are refused at declaration. A synchronous function that returns a promise has its rejection handled; the server treats it as a callback failure. A promised initial state or a failure packing the joining entity refuses sync. A failed simulation step enters the entity's normal tick backoff, a failed interest position uses the unpositioned fallback, a failed hit-test position leaves the entity out of the rewind history, and a failed shot origin or direction drops that shot.

## Share the update function

Write a pure function in a module that both client and server import.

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
  const view = $derived(shape.smooth(boardId, { apply, initial: { x: 0, y: 0 } }));
  $effect(() => {
    const current = view;
    return () => current.destroy();   // on unmount and when boardId changes
  });

  function onpointermove(e) {
    view.command({ dx: e.movementX, dy: e.movementY });
  }
</script>

<Box x={view.local.x} y={view.local.y} />
{#each [...view.remote] as [key, s] (key)}
  <Box x={s.x} y={s.y} ghost />
{/each}
```

If your canvas or WebGL renderer schedules its own frames, pass `mode: 'pull'`. For example, create `const view = shape.smooth(boardId, { apply, initial: { x: 0, y: 0 }, mode: 'pull' })`.

1. Reuse a visitor with the signature `drawRemote(key, x, y, state, freshness)`.
2. Call `const frame = view.sample(drawRemote)` once per frame. This advances prediction, flushes commands and visits interpolated peers.
3. Draw your own entity from `frame.local`. To revisit the same sample without advancing time, call `view.forEachRemote(drawRemote)`.

The adapter reuses the frame and local record. Read them before sampling again or tearing down the view. Copy anything you want to keep. Stop your loop before calling `view.destroy()`.

Choose one mode per view. The default push mode schedules frames for you and exposes the reactive `local` and `remote` snapshots shown above.

From the repository root, run `node --expose-gc --max-semi-space-size=32 bench/smooth-client.mjs` to compare push and pull at 100 and 150 peers. The benchmark checks the same interpolated positions before timing the compiled views. It excludes network traffic and drawing.

## Prediction and delivery

- **The local entity is predicted.** `view.command(cmd)` applies your function immediately, so `view.local` moves this frame, and transmits the command (frame-batched, fire-and-forget - loss is recovered by reconciliation, never retransmission). The server applies the same commands through the same function on its authoritative tick and acknowledges each owner with the resulting state.

  When the acknowledged state disagrees with the prediction, the simulation adopts the server's answer immediately and the *rendered* position eases over a short window (`smoothTimeMs`, default 100) - unless the divergence is below `errorThreshold` (default 1), where easing would smear precision for nothing and the correction snaps silently.
- **Remote motion.** Peers render slightly in the past. A server-synced clock lets the client interpolate `x` and `y` between updates to cover late or missing frames. Other fields use the latest values.

  The default `interpolationMs: 'auto'` tracks twice the measured update interval. As updates approach display rate, the delay approaches its minimum.

  The server sends an entity only while it changes. When it stops, its last state goes out once more after two ticks without a change, so that viewers hold it there and do not take the silence for lost frames. The server waits longer when the entity pauses between its changes, for example because commands arrive less often than the room ticks. After a single change it waits half a second. The room does not tick while it waits. An entity at rest costs nothing after that. Viewers only interpolate states with numeric `x` and `y` coordinates. A state missing either coordinate, such as a hand of cards, goes out once. Sending it cancels any pending repeat of the same entity's previous position, even when `interest.position` still places it in the room.
- **Broadcast rate.** By default every tick broadcasts. Lower `broadcastHz` to send motion less often while the simulation keeps ticking at `tickMs`. Each broadcast combines skipped updates and sends the current state. Interpolation covers the gap. Events and removals still go out each tick.

  A view draws the others late by twice the time between two broadcasts, about 100 ms at 20 Hz and 200 ms at 10 Hz. With [hit detection](#set-a-rewind-limit), set `maxRewindMs` above that. For a shorter delay, set `interpolationMs` on the view; the others then jump more often when an update is late.

  For example, a 60 Hz simulation broadcasting at 20 Hz sends continuous motion every third tick. This cuts motion traffic to about a third when bandwidth limits the number of viewers.
- **Spread publication work** with `stagger: true` alongside a lower `broadcastHz` on broadcast or cell rooms. A 60 Hz simulation broadcasting at 20 Hz spreads continuous motion over three ticks, with 50 ms between samples of each entity. Cell arrivals and crossings publish immediately. Set `interpolationMs: 100` on the client for this example, twice the interval between samples. Automatic interpolation measures the shorter gap between frames across all entities and can render too early.

  Staggering can increase total CPU time and frames per viewer. Compare tick latency and CPU with `node bench/smooth-phases.mjs --base HEAD` in a checkout before enabling it. The default keeps publications aligned. Per-viewer interest always stays aligned.
- **Owner acknowledgements** normally go out for every tick that processes input. When one callback catches up several overdue ticks it sends the latest acknowledgement per player. Use `ackHz: 20` with a 60 Hz simulation to confirm continuous inputs every third tick.

  A pending acknowledgement carries the latest committed state when the owner sends it. If `onMissing` moves the entity after its last input, the acknowledged position can already include some of that motion. For example, a coast of 20, 15, 10 and 5 pixels per tick has only 30 pixels left when the acknowledged velocity is 15.

  The target must be at least 1 Hz and rounds to a whole number of ticks. Discrete events and `world.set` corrections flush that player's pending acknowledgement immediately. The room flushes all remaining acknowledgements when it goes idle. Keep the interval shorter than the client prediction window, allowing for network delay and the number of inputs the window can hold.
- **Echo suppression.** By default `noEcho` skips sending a player's commanded motion back to that player. The acknowledgement already contains the authoritative state. Motion from `onMissing` creates no new acknowledgement, so the owner receives the broadcast too.
- **One controller.** Each identity has one entity per topic. Keys follow presence rules, with `identify`-style user keys and per-connection guest keys. The last view to sync owns the entity, so opening a second tab transfers control.

  The server silently ignores commands from the previous view. If that view fills its unacknowledged command window, recovery sync takes control back. Send commands from only one view per identity.

  When the controlling connection closes while another open tab of the same identity is still in the room, the server keeps the entity and its state for up to five seconds and prompts the older tabs each second to resync. The first tab that rejoins takes over from the kept state without peers seeing the entity disappear; if none rejoins in five seconds, the entity is removed.
- **Entity lifetime and keeping state.** Calling `view.destroy()` (for example when navigating to another page in the same app) leaves the room after five seconds if no new view of the room has joined on that connection in the meantime: peers no longer see the entity, the browser stops receiving frames for that room, `onEmpty` runs once the last participant has left, and returning later starts from `initial`. A remount or quick navigation back within five seconds keeps the entity and its state without peers seeing it disappear.

  An entity also ends when the controlling connection closes and no other open tab of the user takes it over. There is no reconnect grace window as for room presence: after a connection drop or a page reload, peers see the entity disappear and the next join starts from `initial`. `snapshot: true` restores state when another server takes over the room on a cluster. The saved state outlasts an empty room by up to 30 seconds by default, so whoever was in it last and returns within that time resumes as well. While others are still in the room, a player who returns starts from `initial`.

  To keep state across reconnects, store it in your application (for example in a bounded `Map` updated from `onTick`) and return it synchronously from `initial(key)` (never a Promise). `initial` receives the user's key but not the room or the tenant, so this fits a declaration with one room. With several, a user would start each room where they left the last one:

  <!-- doc-code: ambient names="live" -->
  ```js
  const MAX_SAVED = 10000;
  const saved = new Map();

  function spawn(key) {
    return { x: 0, y: 0, score: 0 };
  }

  export const lobby = live.smooth({
    topic: 'lobby',
    apply: (state, cmd) => ({ ...state, x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
    initial: (key) => saved.get(key) ?? spawn(key),
    onTick(world) {
      for (const { key, state } of world.catalog()) {
        saved.delete(key);
        saved.set(key, state);
        if (saved.size > MAX_SAVED) saved.delete(saved.keys().next().value);
      }
    }
  });
  ```
- **Side effects in `apply` must guard on `ctx.firstTime`** - reconciliation replays commands, and the flag is true only on a command's first application. Randomness inside `apply` must come from `ctx.rng` (reseeded per command id, identical on prediction, replay, and the server); `Math.random()` there is the documented mistake that turns every random command into a misprediction. The page knows the numbers of `ctx.rng` before it sends a command, and a changed page can pick them. Use them for what a player may choose, such as spread or sparks, and [draw everything of value on the server](#draw-dice-and-loot-on-the-server) in `onTick`, `onHit` or a `live()` function.

  `ctx.key` names the entity whose command is being applied - the attribution handle for authoritative side effects (who fired the shot, whose action to log): the server sets it for every application, and the owner's own prediction reports the same key (null until the first sync reply announces the identity).
- **One-shot events.** Use `ctx.emitEvent(type, data, opts?)` inside `apply` for a muzzle flash, hit or pickup. Listen with `const off = view.onEvent((e) => { if (e.type === 'shot') flash(e.data); })`.

  The owner draws it immediately (`origin:'local'`). The `ctx.firstTime` check suppresses repeats during reconciliation. The server sends the event to everyone else (`origin:'server'`), so the owner draws it only once.

  The optimistic and authoritative copies of one event share a `<commandId>:<ordinal>` key, so a handler that receives both can correlate them.

  Under `interest.cells`, non-global events publish to the spatial cell topic resolved from `opts.pos` (`{ x, y }` or `null` for the always-visible cell), `opts.entity`, or the emitting entity's current cell, so distant clients outside that cell receive no event traffic.

  Escape hatches on `opts`: `{ toAuthor: true }` (the owner also receives the authoritative copy - delivered directly if outside that cell) and `{ global: true }` (room-wide base-topic broadcast including the author). `view.onEvent` returns an unsubscribe; events are not buffered, so subscribe before the first command.
- **`onMissing(state, lastCommand)`** runs on the server for entities with no commands that tick - the hook for genuinely simulated entities that keep moving between inputs. Omitted, an idle entity simply holds position and costs nothing.
- **Callback failures.** Validate client commands, including `lastCommand` in `onMissing`. Return unchanged state for invalid input. The server drops commands without an object and a non-negative integer `id` before queueing or forwarding.

  A thrown callback does not stop the room. Already committed updates, acknowledgements and events go out once, including commands applied before a failed `applyTo`. Unreached entities run on the next tick. Failed work is discarded.

  Backoff starts at one tick and doubles for each further failure within a minute, up to 30 seconds.

  | Failure | Recovery |
  | --- | --- |
  | `apply` | Drop all queued commands for that entity, including valid ones. Discard new commands during backoff. The next applied acknowledgement reconciles the owner. |
  | `onMissing` | Stop coasting during backoff. Client commands still run. |
  | `applyTo` | Drop the failed injection. Other injections wait through backoff. Client commands and coasting continue. At most `queueCap` injections (default 1,024) wait per entity. Overflow evicts the oldest. |
  | `interest.position` in cells mode | Treat the entity as unpositioned in the always-visible cell. |
  | `wire.state.pack` | Drop only that frame and keep publishing other entities. |

  Publication errors reach `onError` with the thrown value. Drain failures reach the [standalone handler](error-reporting.md#standalone-onerror) with the topic and `SmoothDrainError`. Its `cause` is the thrown value and its `partial` output has already been delivered.

  Without a handler, [`REALTIME-ERR-SMOOTH-DRAIN`](errors.md#realtime-err-smooth-drain) reaches the operational sink at most once a minute per declaration, with phase and suppression count.
- **Joining together.** When several servers share a room, each server includes changes that arrive with the room owner's roster before sending it to the page. The page also applies peer updates and departures that arrive with its copy. A person who joined just after the server took that snapshot appears even if they stand still.
- **Recovery.** Prediction stops if outstanding commands exceed the window (`windowCap` defaults to 256 commands and `windowMaxAgeMs` to 3000ms). The view shows the last authoritative state and resyncs. During recovery `view.overflowed` is true and the shared `health` store reads `'degraded'`. The next acknowledgement restarts prediction.
- **The remote world has its own health signal.** `view.overflowed` watches the *local* command window; a blackout where the server stops sending *remote* frames on a still-open socket is invisible to it. `view.stalled` covers that gap - true once no authority frame has arrived for the channel's stall window (`stallMs`, default 1000) while a remote entity was moving, clearing when frames resume, and folding into the same `health` `'degraded'` state so one banner covers both. A room in which everybody stands still is healthy. States without numeric `x` and `y` always count as moving, and with `svelte-adapter-uws` up to `0.6.0-next.99` every entity does.

  Per entity, `view.freshness(key)` reports `'live'` (also at rest), `'coasting'` (dead-reckoned within the extrapolation cap), or `'stale'` (frozen on stale data), so a renderer can dim a coasting ghost: `<Box ... class:stale={view.freshness(key) === 'stale'} />`. The same tag also rides each `remote` state under the exported `SMOOTH_FRESHNESS` Symbol.
- **`view.now()`** is the estimated server wall-clock time, maintained from the server's frame stamps and the acknowledgement round trips. It is the right stamp for lag-compensated action arguments (see below).
- **The wire is negotiated.** Binary frames engage per connection (`smooth.protocol:1`); everything degrades to JSON additively - old clients ignore the new events, and a server without the smooth plugin fails the first sync or command with an actionable version message, never a resolution crash.

  Commands switch to binary frames once the connection negotiated them (`smooth.command:1`, after the JSON sync); each frame runs exactly what the JSON command call from that connection runs (the message hook's platform transform, `beforeExecute`, `onError`, middleware, guards, rate limits), and a binding that names anything but a smooth command handler runs nothing.

All options below are optional. Larger `interpolationMs` survives more dropped frames at the cost of rendering remote entities further in the past. Because the view is a rune class, smoothed entities require Svelte 5.

**Server options (`live.smooth`)**

| Option | Default | Notes |
| --- | --- | --- |
| `tickMs` | `50` | Authoritative simulation tick interval in milliseconds. |
| `broadcastHz` | off | Broadcast cadence cap; omitted sends every tick. |
| `ackHz` | off | Acknowledgement cadence cap; omitted acknowledges every tick. |
| `noEcho` | `true` | Omits the commanding socket from its own entity broadcast. |
| `queueCap` | `1024` | Max queued commands or injections per entity before dropping oldest. |
| `maxCommandsPerTick` | off | Optional per-entity command drain limit per tick. |
| `guard` | none | Access guard evaluated before joining or commanding. Refuses by throwing or by returning `false` ([what refuses](access-control.md#what-refuses)). |
| `onMissing` | none | Coasting callback when no client command arrives for a tick. |
| `snapshot` | `false` | Enables debounced warm-handoff snapshots on cluster coordinators. |
| `snapshotDebounceMs` | `1000` | Debounce window in milliseconds between warm-handoff snapshots. |

**Client options (`shape.smooth`)**

| Option | Default | Notes |
| --- | --- | --- |
| `interpolationMs` | `'auto'` | Remote render delay buffer in milliseconds. |
| `extrapolateMs` | `250` | How long to continue at the last observed velocity after the newest remote sample, in milliseconds. |
| `snapGapMs` | `500` | Gap threshold in milliseconds above which remotes snap instead of smoothing. |
| `smoothTimeMs` | `100` | Local reconciliation easing duration in milliseconds. |
| `errorThreshold` | `1` | Position error threshold before applying reconciliation smoothing. |
| `computeError` | none | Custom error-distance function for non-standard state shapes. |
| `cmdRate` | `60` | Max command flushes per second. |
| `windowCap` | `256` | Max unacknowledged local commands before marking overflowed. |
| `windowMaxAgeMs` | `3000` | Max unacknowledged command age in milliseconds before overflow. |

A viewer can draw past a stop while the last unchanged position is still in transit. This can also happen when a busy browser resumes painting before it processes a pending message. At 600 pixels per second, 100 ms of extrapolation adds 60 pixels. The limit is a duration, so faster movement can carry the drawing farther. The default 250 ms of extrapolation starts at the last moving sample. A browser that misses the end of that interval can resume with a stale frame already returning toward the stop. The repeat tells the viewer where to settle. It does not move the entity on the server.

## Limit work per tick

**Command budgets:** `maxCommandsPerTick` is an optional positive integer limiting client commands applied per entity per authoritative tick. Omission drains all queued commands. The waiting tail stays ordered and acknowledgements cover only commands actually applied; `queueCap` still drops the oldest waiting commands when full. A value of `1` permits one command step per tick; larger values permit bounded catch-up.

Trusted server injections remain unpaced. If `apply` throws, the tick discards the entity's queued commands, the uncommitted prefix and the waiting tail alike, as described for contained callbacks above; callback side effects are not rolled back. Keep application callbacks pure.

The option requires an adapter with command drain limits. An older adapter rejects an explicitly configured budget on first use with an upgrade error, while the omitted default remains compatible.

## Coordinate workers

**Cluster-aware:** install a coordinator on `platform.smooth` implementing the [fenced ownership contract](smooth-cluster.md) (`SmoothCluster`, `ownershipVersion: 1`). One lease owner ticks each topic; other instances forward commands and deliver its relayed frames. Every tenure has a monotonic epoch shared by base and cell topics. Expired owners stop before applying queued commands or emitting local updates, and receivers reject older epochs.

Acquisition failures stay non-authoritative. Upgrade every coordinator together. A coordinator without `ownershipVersion` (boolean leases) runs on the [pre-v1 path](smooth-cluster.md#pre-v1-coordinators) with one warning: a replaced owner is not fenced, and a failed acquisition keeps a working local authority. A server with one worker needs no coordinator. Several worker threads of one server (`CLUSTER_WORKERS` above 1) need it as several servers do: without it every worker runs its own copy of the room, people on different workers do not see each other or see old positions, and each worker logs [`deployment.workers.unshared`](errors.md#diagnostic-deployment.workers.unshared) once.

## Area of interest

By default, every subscriber gets every entity's motion. Set `interest` to deliver only nearby entities when clients each see a small part of a large scene.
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

## Limit deliveries per viewer

`budget` puts a hard per-subscriber ceiling on how many entities one tick delivers: past it the due set trims farthest-first (band, then distance - the fringe fades before the duel next to you), and a trimmed entity stays owed, delivering the moment the budget frees, so motion is throttled, never lost.

The server checks each socket's outbound queue during culling. As the queue approaches the transport's shedding limit, the budget shrinks gradually to a minimum of one. Distant entities drop out first, reducing arbitrary frame loss. Always-visible entities stay outside this limit.

Slower delivery also extends a shooter's rewind reach to match the measured cadence. With `cells: true`, a budget requires `perViewer: true`.

For sustained updates, see [buffer sizing](production-limits.md#maxbackpressure-default-1mb) and [TLS termination](production-limits.md#tls-termination-for-heavy-websocket-traffic).

## Choose the center

A subscriber's own entity is the default center. A spectator can call `view.reportCenter(x, y)` to follow a camera, then `view.clearCenter()` to revert. Reports use a volatile send, ignore unchanged points and take effect even while the scene is still.

For a moving camera, pass `center: { minDelta: 4, minIntervalMs: 100 }` to `shape.smooth(...)`. Both settings default to zero.

- Send the first report immediately.
- Require later reports to move at least `minDelta` world units from the last transmitted point. During the interval keep the latest point and send it if it qualifies.
- Clear or destroy cancels pending reports.

Centers must resolve to finite safe integer grid endpoints for the configured radius and cell size. Unsupported reports leave the previous center in place. A `centerPolicy` callback can clamp the report.

Ordinary interest falls back to a bounded flat scan when the index is unsafe or too costly. Cells mode allows 4,096 spatial cells including one cell of hysteresis, plus the always-visible cell.

A configuration that exceeds that bound throws at declaration. Increase `interest.cell` or reduce `interest.radius`.

The spatial index keeps the last tick's coordinates available for hit tests
while clients join. A rewind to an exact sample uses its recorded position.
The gap and teleport checks prevent interpolation between separated samples.

## Restrict camera reports

Choose `interest.centerPolicy` to control what the client can ask to see. This also controls cell subscriptions. Use `guard` separately for authorization. A viewer with no resolvable center gets the whole board.

| Policy | Effect |
| --- | --- |
| `'any'` (default) | Let clients choose a view, for example on a shared canvas. A modified client can request any part of the map. |
| `'own-entity'` | For authoritative games, keep a positioned player centered on their own entity. Spectators without positions keep the free camera. |
| `(ctx, center, ownPos) => boolean \| { x, y }` | Accept, reject or return a clamped point. Throwing rejects the report. |

Rejection removes a previous override. Clearing is always allowed.

## What gets delivered

A join snapshot includes in-range entities, always-visible entities and the viewer's own entity for reconciliation. Entering range or a nearer `lod` band triggers immediate delivery. Otherwise distant motion updates less often, staggered by ID. Hysteresis prevents flicker near band edges.

Return a **new object** from `apply` when state changes. In-place mutation looks like no movement and prevents resending an entity. Without `interest`, the broadcast path is unchanged. At arena scale, culling can reduce client traffic by roughly 90%. With interest disabled, measured overhead is below 1%.

The owner filters for local subscribers using the cluster-wide catalog. Receiving workers seed their own catalogs from the owner's cold-join snapshot, including stationary entities, then apply relayed updates. Each filters the final hop for its own subscribers. The relay carries all updates because the owner does not hold remote subscribers' centers.

**Distance and density controls.** Shared delivery with `cells: true` ignores `lod`. Set `perViewer: true` to enable it. Each worker, including a receiving worker, then uses the index to compute each viewer's set and sends updates individually.

The sync reply omits `cells: 1` in this mode. Measure CPU before switching a large room.

For example, set `lod: [{ within: 200, rate: 1 }, { within: 500, rate: 2 }]` at radius 500. The outer band gets every second delivery pass during steady motion. Adding `hotspot: { nearest: 50, rate: 4 }` keeps the nearest 50 positioned peers on their normal band cadence and spreads other peers across at least four passes.

First sight, band changes, wakeups and final idle delivery can send more. Use `budget` for a ceiling on positioned updates. Run `node bench/smooth-tiers.mjs` from a checkout to compare counts and server time with simulated transport.

In either mode, `sleepKey: state => state.resting ? state.revision : null` suppresses unchanged updates after the first one for a revision. Use the same string or finite number only while the entire replicated state stays equivalent, including its position. Returning `null` wakes the entity. Simulation and acknowledgements continue, and joins see the current state, including changes made while a subscribe hook still checks the new socket.

With staggered cell broadcasts, a new viewer can see a change in the join snapshot before the next broadcast. A pending stop waits for that broadcast. The server repeats the previous position only if the sleep key still marks the two states as equivalent.

When a subscriber or camera enters a shared cell, the server sends that viewer up to 256 missing sleeping entities per frame. Other subscribers receive no extra traffic. Cluster edges use the owner's clock for these frames. If the viewer enters just after a move, it can also receive the scheduled repeat of the final position that tells all viewers the entity has stopped.

The client keeps entities when it leaves a cell. On return it needs only those that came to rest in the meantime. A fresh sync replaces the roster, so returning after a sync outside the cell sends the missing entities again. If a sleeping entity leaves the room or moves to another cell, every viewer loses it, including viewers who saw it only on join.

## Cell subscriptions

Per-client filtering encodes a different frame per subscriber. In a large arena, set `interest: { cells: true }` to group subscribers by location and share deliveries.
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

The world is gridded into cells; each cell is a topic. The server subscribes each socket to the cell block covering its view - from the subscriber's own entity position by default, or a reported `view.reportCenter(x, y)` for a spectator/free-cam - and (un)subscribes as it crosses cell boundaries (with a one-cell hysteresis margin so hovering on an edge does not thrash).

Each changed entity is published to its cell's topic, and because that snapshot is identical to every subscriber of the cell it fans out natively (one encode per cell, uWS does the sends) instead of a per-connection walk. Egress is then **O(cells), not O(subscribers)** - CPU steps aside and bandwidth becomes the binding constraint, which is the goal.

A subscriber's own entity still rides the self channel (predicted + reconciled); the client renders it from its own prediction and drops its own key from the cell broadcasts, so there is no ghost twin.

Choose by population: per-client `interest` (above) for a small-to-mid room where each client's view is individual; `interest: { cells: true }` for an arena of thousands. Both leave the `interest`-off broadcast path byte-identical. `hitTest` composes with `cells`: the shooter's candidate set is then its cell subscription - the exact set replicated to it - instead of the per-client relevancy membership, with the same rewind-instant radius gate on top.

Authorize the base topic and both logical cell topics in the subscription hook, `__smoothcell:<topic>#<x>,<y>` and `__smoothcell:<topic>#all`. Camera subscriptions belong to each socket, even for spectators who place a camera before sync.

- Sync and explicit camera placement wait for all grants. A refusal rolls back new subscriptions.
- While following a moving entity, the server drops distant cells immediately. It keeps granted cells within the hysteresis margin and retries missing grants on subsequent movement.

A cell topic carries changes only:

- A viewer who comes near does not see an entity that stands still until it changes again. Set `sleepKey`, with a key for everything that rests: the server then sends the resting entities of a cell the viewer enters. `perViewer: true` sends them too.
- An entity in a cell the viewer has left stays at its last place on the page. Draw only what is inside the camera or the radius of `interest`.

## Spectators

For a pure spectator, set `interest.observer: (identity, topic) => roomRoles.get(topic)?.get(identity) === 'spectator'` alongside `cells: true`. Use the normalized identity and resolved wire topic (including `@t/<tenant>/` when scoped). Use the same synchronous lookup on every worker. A throw or non-boolean result rejects sync with `UNAVAILABLE`.

A spectator joins without creating an entity. With no camera center, the initial roster contains the current players, including stationary ones, and ongoing updates use the always-visible cell. The spectator uses `view.reportCenter(x, y)` to subscribe to nearby cells. Clearing the center drops those spatial subscriptions.

The ordinary `position(state) === null` still marks a replicated entity as always visible. To promote or demote someone, update the room role and resync or reconnect their client.

## Relays between workers

Cells mode works single-instance and across the cluster. The topic's owner relays each cell frame - with its cell topic - over the smooth coordinator (the same in-order channel and per-owner sequence the base broadcasts ride), and every other instance republishes it natively to its own subscribed sockets through its own codec: no frame bytes or wire ids ever cross the bus.

Each instance drives its OWN sockets' cell subscriptions - a joiner's block is placed at sync (on the owner from its ensured entity; on a non-owner from its own entry in the owner's reply), follows the subscriber's own entity via its acknowledgements and relayed updates, and honors a reported `view.reportCenter(x, y)` locally - and the join roster stays cell-scoped on every path.

Two residuals to know: a command-less remote entity that `onMissing` teleports beyond its subscriber's block breaks the own-entity follow until a center report or resync, and a shot forwarded from a non-owning instance gates on the rewound-position radius rather than receipt-time cell membership (the same polarity per-client interest has on a cluster - the gate stays server-side either way).

## Hit detection

For [lag compensation](rooms.md#lag-compensation), set `hitTest`. The server rewinds each candidate to its position when the client rendered the scene, tests against those positions and applies the result. It does not require bit-exact results across hosts.

Enable `interest` first. It limits candidates to the viewer's replicated set or, with `cells: true`, the viewer's cell subscription.

A page can send any command, including `damage`. This arena accepts only `{ angle }` from the page. The server calls `wire.command.unpack` for both commands and shots and drops the input if it throws. The wire format stays the same, so the page needs no encoder. Only `onHit` deals damage here. Its `ctx.applyTo` call stays on the server and skips `unpack`.

The two players have keys `alice` and `bob`. They start 100 units apart with 100 hit points each. [Share this `apply` function](#share-the-update-function) with the page.
<!-- doc-code: ambient names="live" -->
```js
function apply(state, cmd) {
  if (cmd.type !== 'damage') return state;
  return { ...state, hp: Math.max(0, state.hp - cmd.amount) };
}

export const arena = live.smooth({
  topic: (ctx, arenaId) => `arena:${arenaId}`,
  apply,
  initial: (key) => ({ x: key === 'alice' ? 0 : 100, y: 0, hp: 100 }),
  wire: {
    command: {
      pack: (cmd) => cmd,
      unpack(cmd) {
        if (!Number.isFinite(cmd?.angle) || Object.keys(cmd).length !== 1) {
          throw new Error('Expected only a shot angle');
        }
        return { angle: cmd.angle };
      }
    }
  },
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
  const view = arena.smooth(arenaId, { apply, initial: { x: 0, y: 0, hp: 100 } });   // client: initial is a plain placeholder value (the server may use (key) => state)
  view.onEvent((e) => { if (e.type === 'hit') spark(e.data.at); });

  function onfire(angle) {
    view.shoot({ angle });   // fire-and-forget; the framework stamps the timing
  }
</script>
```

How it behaves:

- **The server limits rewind time.** The client reports the instant it rendered the scene and echoes a server timestamp. The server estimates uplink delay from recent round trips, adds the interpolation delay, and caps the result at `maxRewindMs`. The echo must be positive, finite, and no older than the greater of one second or twice `maxRewindMs` plus one broadcast interval.

  This accommodates round trips longer than the one-way rewind cap. Missing, stale or future echoes allow only the capped interpolation delay. Without a usable render time the server uses the present.
- **The candidate set is the shooter's replicated set, evaluated at the rewind instant.** You cannot rewind or hit an entity that was never replicated to the shooter, so the candidate set is exactly the `interest` membership - the per-client relevancy set, or under `cells: true` the entities in the shooter's subscribed cells - and the client supplies none of it: it cannot widen the set.

  Membership is measured geometrically at the rewound instant, not at receipt: a target the shooter had on screen when it fired is a valid hit even if it drifted out of range while the shot was in flight, and one that drifted in only after the shot was fired is not.
- **Ray tests.** Choose a `hitbox` of `{ shape:'circle', radius }` or `{ shape:'aabb', w, h }` for a built-in ray test. For custom geometry, supply `resolve(shot, target, ctx)`.

  In both cases the framework rewinds and selects candidates. `target.state` reflects the stance at the time of the shot, including a crouch or raised shield.
- **`onHit(ctx, target, info)` is the consequence, run nearest-first.** `target` is `{ key, pos, state }` (rewound) and `info` is `{ dist, point, fraction, rewindAt, rewindMs, fallback }`. `rewindMs` is the server-applied rewind duration in milliseconds, after the measured reach and `maxRewindMs` bounds; it is `0` when no rewind is requested or `fallback: true` uses current state because history could not serve the rewind.

  Forward `rewindMs` in the hit event to display the duration. Never subtract `rewindAt` from `Date.now()`. It uses the room's monotonic clock.

  - Use `ctx.applyTo(victimKey, cmd)` to apply damage. The victim receives the authoritative update without disrupting local prediction.
  - Use `ctx.emitEvent(type, data, opts?)` to send a hit event through `view.onEvent`. The key defaults to the shooter. Override it with `opts.key`.
  - With `interest.cells`, events route to `opts.pos`, `opts.entity` or the shooter's cell. Pass `{ global: true }` to reach the whole room.

  The ray penetrates by default - `onHit` fires for every body it passes through, nearest first - so return `{ stop: true }` for the common hitscan-blocks-on-the-first-body case. `onHit` may be async.
- **Shooting.** `view.shoot(cmd)` bypasses prediction. A shot changes no local entity state. Listen for the outcome on `view.onEvent`. The framework never retransmits a lost shot, so handle retries yourself. Without `hitTest` the call has no effect.
- **Ambiguous timing.** Rewind never extrapolates. A path crossing a death and respawn gap misses. An invalid, out-of-window or replayed render time uses the current position. This prevents a repeated shot from targeting an old lineup.

## Set a rewind limit

The one knob to understand is **`maxRewindMs`** (default `100`): the furthest back any shot may rewind, i.e. the worst-case "shot around the corner" a defender can eat. It is the security-critical setting - a latency-faker can at most look like a real player at this latency.

The default is competitive and defender-friendly for a ~60Hz topic (it fully compensates a good connection - uplink plus interpolation - while bounding the peeker's advantage to about one body-width at speed); raise it to favor the shooter or support a high-ping community (the casual value is `1000`), but keep it above the delay with which views draw the others, or honest players are clamped on every shot. That delay is twice the time between two broadcasts: `2 x tickMs`, or `2000 / broadcastHz` with `broadcastHz`. A room with `broadcastHz: 10` needs 200 ms plus the time on the network. In development, `live.smooth()` warns when `maxRewindMs` is below the delay. It does not see an `interpolationMs` that your views set.

Other knobs (all optional): `teleportThreshold` (position units - abort the rewind for a candidate whose path jumps more than this across the rewind bracket; off by default, since the always-on gap guard already covers respawns), `broadphase: { maxDist, cone }` (tune the distance / cone-of-fire cull; `cone` is a cosine in `[-1, 1]`), `position` (the function the rewind and candidate gate read; defaults to `interest.position`), and `detectionHook`.

The interpolation leg of the reach is **server-measured and never client-trusted** by design - that is the trust boundary the whole rewind window rests on. For application-owned projectiles, see [custom projectile simulation](custom-projectiles.md).

> **Coordinate spaces.** Leave `hitTest.position` unset or reuse the same function as `interest.position` to check membership at the instant of rewind. A different function, even one returning the same coordinates, uses membership at receipt time. The same fallback applies when the shooter's rewound position is missing.

The optional `detectionHook` receives `{ identity, minUplink, maxUplink, reach, interpDelay, divergence, ackMissing }` when render timing is available. If `ackMissing` is true, the current sample lacks a usable echo. Uplink estimates can still reflect earlier samples.

Client reports and network jitter affect these measurements. A throwing hook leaves the result unchanged. To support quick reconnects under the same identity, each topic keeps timing history for up to `maxRewindMs` for 1,024 recently departed players.

**`defenderAllowance`** (opt-in, off by default) leans further toward the holder than the flat `maxRewindMs` cap does, but only for the case that stings most - getting shot after reaching cover.

Because the framework has positions, not occlusion, you supply `defenderAllowance: { exposure(shooterState, targetState), allowanceMs }`: `exposure` is your wall / cover test (do these two see each other), and a candidate visible to the shooter at the rewind instant but occluded by `min(now, rewindAt + allowanceMs)` - it reached cover within the window - is dropped from that shot.

This option can turn a hit into a miss only. A throwing `exposure` grants no grace. `allowanceMs` can move the `maxRewindMs` bound toward the present but never beyond it.

The default favors the shooter within the cap. To favor a defender who reached cover, enable the option and tune the allowance to your arena.

The client echoes the server-authored stamp the rewind window is computed from. **Off by default and gated end to end on `hitTest`**, so the broadcast hot path and the wire are byte-identical when it is off.

On a single instance the owner measures and resolves the shot. In a cluster, the receiving edge reconstructs the owner's clock to check for replay and measure latency. It forwards bounded durations so the owner can use its own history without counting the network hop as rewind time.

Choose a coordinator that forwards shots. Without forwarding, a shot received by a non-owner has no effect.

## Server logic

Use `onTick` to update NPCs, scripted motion, respawns or other server-controlled state. It runs once per authoritative tick after commands and before broadcast. It reads settled state and its changes go out atomically on that tick.

Without this hook, state changes through client commands and `hitTest` calls to `applyTo`.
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

One hook serves every room in a topic family. Use the `world` members to read the room, update entities and manage server-controlled characters.

| Member | How to use it |
| --- | --- |
| `topic` | Key per-room state, such as projectiles, by this resolved room name. |
| `get` / `catalog` | Call `get(key)` for the current state or `undefined`. Use `catalog()` for a snapshot of all entities after processing commands. |
| `tickHealth()` | Read the room's tick timing and overrun counters. |
| `set(key, state)` | Replace the state, wake the entity and broadcast the change. Use this for teleports and respawns. |
| `applyTo(key, cmd)` | Queue a command for the next tick through the shared `apply`, just like `applyTo` in a shot handler. |
| `ensure(key, initialState?)` | Create a server entity if absent. It starts active so `onMissing` runs from the first tick. |
| `remove(key)` | Remove the entity and broadcast its departure. |

Server entities appear as remote peers to every client, participate in hit tests and live until `remove`. Omit `initialState` to use the same initialization as a client entity, including any warm-handoff snapshot.

Everything composes downstream unchanged - interest culls NPCs like players, cells mode routes their updates to cell topics, `hitTest` rewinds them.

An NPC that shoots needs no lag compensation (server aim has zero latency): resolve its attack in `onTick` and `applyTo` the victim.

### Draw dice and loot on the server

The command only asks for a roll. The server draws the number in `onTick`, after the commands of the tick, and keeps it.

```js
// src/lib/dice.js - imported by the page as well
export const apply = (state, cmd) => cmd?.roll && state.die === 0 ? { ...state, die: -1 } : state;
```

```js
// src/live/table.js
import { randomInt } from 'node:crypto';
import { live } from 'svelte-realtime/server';
import { apply } from '$lib/dice.js';

const MAX_ROLLED = 10000;
const rolled = new Map();

export const table = live.smooth({
  topic: 'table',
  apply,
  initial: (key) => ({ die: rolled.get(key) ?? 0 }),
  onTick(world) {
    for (const { key, state } of world.catalog()) {
      if (state.die !== -1) continue;
      const die = randomInt(1, 7);
      rolled.set(key, die);
      if (rolled.size > MAX_ROLLED) rolled.delete(rolled.keys().next().value);
      world.set(key, { ...state, die });
    }
  }
});
```

- An entity starts from `initial` again when its connection closes. Without the `Map`, reconnecting would give a new roll. A guest gets a new key with every connection, so a result that has to stay needs a signed-in user.
- The `Map` lives in one process. Draw in a `live()` function and store the result in your database if it has to survive a restart or a move of the room to another server.
- The page chooses the whole command. `apply` cannot tell whether the page sent it or the server called `applyTo`. Without the check in [hit detection](#hit-detection), a changed page could send `{ type: 'damage', amount: -900 }` and heal itself. Throw in [`wire.command.unpack`](#compact-wire-views) for commands that only the server may send. The server then drops them, and its own `applyTo` still works.

## Tick scheduling

Active ticks follow monotonic deadlines, so callback work does not add to every tick period. A delayed timer runs every owed tick, up to eight per timer callback with a yield to other work in between, so simulation time keeps pace with wall time when timers fire late, as long as a tick costs less than `tickMs`. A room catches up at most two seconds or 120 ticks of debt, whichever is less, and older debt is dropped.

When two bursts of eight ticks in a row end owing more than they started, the room drops its debt and waits a full period, and does so again after every further burst that loses ground, so an overloaded room slows down instead of running back to back. A single slow tick, such as a garbage-collection pause, keeps its debt and is paid off.

In `onTick`, `world.tickHealth()` reports current `lagMs`, `peakLagMs`, `lateTicks` that started at least one period late, `droppedTicks`, `overrunBackoffs`, and `achievedHz` from the last completed one-second-or-longer active sample. `achievedHz` starts at `null` on wake, and counts and peak lag are local to the room record.

Use `tickMs` for fixed simulation steps and the hook's `t` for wall-clock deadlines. Catch-up ticks can share a wall timestamp.

On one server, ticks stop when every entity rests, apart from one tick to repeat a final state about half a second later. Return `true` from `onTick` to keep ticking, or return the time until the next turn.

#### Wait for a moment

When the room has nothing to do before a certain moment, return the milliseconds until then instead of `true`. It rests in between, and a tick starts when the time is over:
<!-- doc-code: ambient names="live" -->
```js
const turns = new Map(); // room topic -> { player, endsAt }

export const match = live.smooth({
  topic: (ctx, matchId) => `match:${matchId}`,
  topicArgs: 1,
  apply: (state, cmd) => ({ ...state, x: state.x + cmd.dx }),
  initial: { x: 0, y: 0, turn: 0 },
  onTick(world, t) {
    let turn = turns.get(world.topic);
    if (turn === undefined) turns.set(world.topic, turn = { player: 0, endsAt: t + 20000 });
    if (t >= turn.endsAt) {
      turn.player = 1 - turn.player;
      turn.endsAt = t + 20000;
    }
    // Keep the turn on the players so the last departure closes the match.
    for (const { key, state } of world.catalog()) {
      if (state.turn !== turn.player) world.set(key, { ...state, turn: turn.player });
    }
    return turn.endsAt - t;
  },
  onEmpty: (topic) => { turns.delete(topic); }
});
```

- A command, a join, a shot or a camera starts a tick at the normal `tickMs`. When a player leaves, `onTick` gets a turn with the remaining entities. The last entity leaving closes the room. The room also ticks while an entity moves and once more to repeat its last state. Each call to `onTick` replaces its previous answer, so return the time left until the deadline.
- A number up to `tickMs` means the next tick, also 0 and a negative one, so a moment that has just passed is not missed. `Infinity` and `NaN` name no moment, and the room rests as after `false`. `Math.min(...deadlines) - t` therefore works with an empty list.
- The tick after a wait is one normal tick, like the first one of a room that was at rest. The wait is no lag and is not caught up, and `achievedHz` starts at `null` again. Use `t` for the time that has passed.
- With `platform.smooth` the owner keeps ticking every `tickMs` to renew its lease. A number lets the owner skip `onTick` until the first tick at or after the deadline, unless something happens earlier. Other return values keep the hook running on every owner tick.

#### Wake a resting room

When a live function changes something the room reads, call `wake` on the server declaration. Pass the live context and the same room arguments as for a join. A timer can also call `match.wake(ctx, matchId)` with that context.

<!-- doc-code: ambient names="live,match,saveScore" -->
```js
export const score = live(async (ctx, matchId, points) => {
  await saveScore(ctx, matchId, points);
  await match.wake(ctx, matchId);
});
```

`wake` checks the declaration's guard and resolves the topic in the caller's scope. It asks for the next tick, keeps an earlier deadline and combines repeated requests before that tick. It never joins a player or creates a room. A room without `onTick` has nothing to wake.

In a cluster any server can request a tick from the owner, even without a local player. The promise resolves after requesting the relay. The coordinator can drop requests and provides no delivery confirmation. Redis counts wakes from one server to the same room against a shared command limit, so combine bursts of changes into one wake. Store the change where the owner can read it. An in-memory variable in the calling process stays local to that process.

In a cluster only the topic owner runs `onTick`. Server entities live with that tick. After a handoff, call `ensure` again on the new owner's first tick. With `snapshot: true`, server entities recover through the same warm handoff as client entities.

Reserve a key prefix such as `npc:` for server entities. Client identities share the same key space. A matching identity takes control of the entity on sync.

A throwing `onTick` never kills the tick. It is synchronous: only a returned `true` or number requests another tick, and a rejection is reported like a throw. Off by default.

Free per-room state in `onEmpty(topic)`. The hook runs once after the instance discards the room when its last entity or local subscriber leaves. A hook that throws or rejects cannot interrupt cleanup and is reported as `smooth.empty.failed`.

A handoff with local subscribers keeps the room open. After cleanup, a later join creates a fresh record.

## Compact wire views

Binary frames encode state beyond `{ x, y }` as JSON. Field names and full-precision values can add up across entities, ticks and command batches. Set `wire` in the same shared module as `apply` to define a compact representation.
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

States pack at every client delivery - tick updates, acknowledgements, the sync roster, cell snapshots - and unpack on the client before prediction and interpolation consume them; within a tick, each distinct entity state packs once and is reused across updates, culled deliveries and acknowledgements. If a peer's state fails to pack for a sync, the server reports the error and omits that peer from the reply. A failure packing the joining connection's own state refuses its sync.

Commands (and shots) pack on transmit and unpack at the server's RPC entry, where a malformed packed command is dropped, never applied. Two guarantees make this safe to reach for.

Everything internal runs on the full state - the authority, lag-compensation rewind, interest culling, the cluster relay and shadow catalog, the warm-handoff snapshot - each instance packs independently at its own client edge, so `interest`, `cells`, `hitTest`, and the cluster compose untouched.

And the client's prediction always replays its ORIGINAL command objects - packing touches only the transmit copy, so quantizing in `pack` (rounding floats to a few decimals is the biggest single win) costs at most a sub-threshold reconciliation nudge, which the correction machinery absorbs by design. By default, frames travel without `wire` packing.
