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

For a canvas or WebGL renderer with its own frame loop, pass `mode: 'pull'` in the same options object. For example, create `const view = shape.smooth(boardId, { apply, initial: { x: 0, y: 0 }, mode: 'pull' })`. Each frame, call `const frame = view.sample(drawRemote)` once to advance prediction, flush commands and visit interpolated peers. Reuse a visitor with the signature `drawRemote(key, x, y, state, freshness)`. Draw the local entity from `frame.local`. Use `view.forEachRemote(drawRemote)` to revisit the same sample without advancing time.

The adapter reuses the frame and local record. Read them before the next sample or teardown, and copy any data your renderer needs to retain. Stop the loop before `view.destroy()`. The default push mode owns frame scheduling and provides the reactive `local` and `remote` snapshots used above. Choose one mode per view.

## Prediction and delivery

- **The local entity is predicted.** `view.command(cmd)` applies your function immediately, so `view.local` moves this frame, and transmits the command (frame-batched, fire-and-forget - loss is recovered by reconciliation, never retransmission). The server applies the same commands through the same function on its authoritative tick and acknowledges each owner with the resulting state.

  When the acknowledged state disagrees with the prediction, the simulation adopts the server's answer immediately and the *rendered* position eases over a short window (`smoothTimeMs`, default 100) - unless the divergence is below `errorThreshold` (default 1), where easing would smear precision for nothing and the correction snaps silently.
- **Remote entities render slightly in the past.** Their positions interpolate between server updates on a server-synced clock, so a dropped or late frame is invisible. `interpolationMs: 'auto'` (the default) tracks twice the measured update interval and collapses toward its floor when updates arrive at display rate. State fields beyond `x`/`y` are latest-value.
- **The wire cadence can drop below the tick rate** (`broadcastHz`): the simulation keeps ticking at `tickMs`, but entity updates go out every Nth tick, with the motion of skipped ticks coalesced into the next frame (each entity's *current* state, never a stale one) and the interpolation above covering the widened gap - a 60Hz simulation broadcasting at 20Hz cuts the fan-out bandwidth to a third, which is usually the scaling ceiling long before CPU. Discrete events and removals stay per-tick. By default every tick broadcasts.
- **Spread publication work** with `stagger: true` alongside a lower `broadcastHz` on broadcast or cell rooms. A 60 Hz simulation broadcasting at 20 Hz spreads continuous motion over three ticks, with 50 ms between samples of each entity. Cell arrivals and crossings publish immediately. Set `interpolationMs: 100` on the client for this example, twice the interval between samples. Automatic interpolation measures the shorter gap between frames across all entities and can render too early.

  Staggering can increase total CPU time and frames per viewer. Compare tick latency and CPU with `node bench/smooth-phases.mjs --base HEAD` in a checkout before enabling it. The default keeps publications aligned. Per-viewer interest always stays aligned.
- **Owner acknowledgements** normally go out for every tick that processes input. When one callback catches up several overdue ticks it sends the latest acknowledgement per player. Use `ackHz: 20` with a 60 Hz simulation to confirm continuous inputs every third tick.

  The target must be at least 1 Hz and rounds to a whole number of ticks. Discrete events and `world.set` corrections flush that player's pending acknowledgement immediately. The room flushes all remaining acknowledgements when it goes idle. Keep the interval shorter than the client prediction window, allowing for network delay and the number of inputs the window can hold.
- **Echo suppression is on by default** (`noEcho`): broadcasts of an owner's own commanded updates skip that owner - the acknowledgement already carries the authoritative copy, so the echo would be wasted bytes that fight the prediction. `onMissing` motion produces no acknowledgement and broadcasts to the owner too.
- **One entity per identity per topic**, keyed like presence rosters (`identify`-style user keys, or per-connection guest keys). A second tab takes ownership by constructing a view (its sync re-binds the entity); it never races commands against the first. Ownership is last-sync-wins: a dispossessed view's commands are silently ignored until its un-acked window overflows, and the overflow recovery resync re-takes ownership - so exactly one view per identity should be commanding at a time.
- **Side effects in `apply` must guard on `ctx.firstTime`** - reconciliation replays commands, and the flag is true only on a command's first application. Randomness inside `apply` must come from `ctx.rng` (reseeded per command id, identical on prediction, replay, and the server); `Math.random()` there is the documented mistake that turns every random command into a misprediction.

  `ctx.key` names the entity whose command is being applied - the attribution handle for authoritative side effects (who fired the shot, whose action to log): the server sets it for every application, and the owner's own prediction reports the same key (null until the first sync reply announces the identity).
- **Discrete one-shot events ride the channel, not state.** A muzzle flash, a hit, a pickup is a fire-once effect, not a position. Call `ctx.emitEvent(type, data, opts?)` inside `apply` and subscribe with `const off = view.onEvent((e) => { if (e.type === 'shot') flash(e.data); })`. The owner draws it the instant its command is read (`origin:'local'`, suppressed on every reconciliation replay by the same `ctx.firstTime` gate), and the authority broadcasts it author-excluded so other clients see it (`origin:'server'`) while the owner never double-draws its own.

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
- **Recovery is explicit.** If the server stops acknowledging long enough that the un-acked command window overflows (`windowCap` 256 commands or `windowMaxAgeMs` 3000ms), prediction is killed rather than allowed to run away: the entity renders the last authoritative state, `view.overflowed` reads true, the shared `health` store reads `'degraded'`, and the view resyncs; the next acknowledgement re-engages prediction.
- **The remote world has its own health signal.** `view.overflowed` watches the *local* command window; a blackout where the server stops sending *remote* frames on a still-open socket is invisible to it. `view.stalled` covers that gap - true once no authority frame has arrived for the channel's stall window (`stallMs`, default 1000) while remote entities are tracked, clearing when frames resume, and folding into the same `health` `'degraded'` state so one banner covers both.

  Per entity, `view.freshness(key)` reports `'live'`, `'coasting'` (dead-reckoned within the extrapolation cap), or `'stale'` (frozen on stale data), so a renderer can dim a coasting ghost: `<Box ... class:stale={view.freshness(key) === 'stale'} />`. The same tag also rides each `remote` state under the exported `SMOOTH_FRESHNESS` Symbol.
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
| `guard` | none | Access guard evaluated before joining or commanding. |
| `onMissing` | none | Coasting callback when no client command arrives for a tick. |
| `snapshot` | `false` | Enables debounced warm-handoff snapshots on cluster coordinators. |
| `snapshotDebounceMs` | `1000` | Debounce window in milliseconds between warm-handoff snapshots. |

**Client options (`shape.smooth`)**

| Option | Default | Notes |
| --- | --- | --- |
| `interpolationMs` | `'auto'` | Remote render delay buffer in milliseconds. |
| `extrapolateMs` | `250` | Max dead-reckoning window past the newest remote sample. |
| `snapGapMs` | `500` | Gap threshold in milliseconds above which remotes snap instead of smoothing. |
| `smoothTimeMs` | `100` | Local reconciliation easing duration in milliseconds. |
| `errorThreshold` | `1` | Position error threshold before applying reconciliation smoothing. |
| `computeError` | none | Custom error-distance function for non-standard state shapes. |
| `cmdRate` | `60` | Max command flushes per second. |
| `windowCap` | `256` | Max unacknowledged local commands before marking overflowed. |
| `windowMaxAgeMs` | `3000` | Max unacknowledged command age in milliseconds before overflow. |

## Limit work per tick

**Command budgets:** `maxCommandsPerTick` is an optional positive integer limiting client commands applied per entity per authoritative tick. Omission drains all queued commands. The waiting tail stays ordered and acknowledgements cover only commands actually applied; `queueCap` still drops the oldest waiting commands when full. A value of `1` permits one command step per tick; larger values permit bounded catch-up.

Trusted server injections remain unpaced. If `apply` throws, the tick discards the entity's queued commands, the uncommitted prefix and the waiting tail alike, as described for contained callbacks above; callback side effects are not rolled back. Keep application callbacks pure.

The option requires an adapter with command drain limits. An older adapter rejects an explicitly configured budget on first use with an upgrade error, while the omitted default remains compatible.

## Coordinate workers

**Cluster-aware:** install a coordinator on `platform.smooth` implementing the [fenced ownership contract](smooth-cluster.md) (`SmoothCluster`, `ownershipVersion: 1`). One lease owner ticks each topic; other instances forward commands and deliver its relayed frames. Every tenure has a monotonic epoch shared by base and cell topics. Expired owners stop before applying queued commands or emitting local updates, and receivers reject older epochs.

Acquisition failures stay non-authoritative. Upgrade every coordinator together. A coordinator without `ownershipVersion` (boolean leases) runs on the [pre-v1 path](smooth-cluster.md#pre-v1-coordinators) with one warning: a replaced owner is not fenced, and a failed acquisition keeps a working local authority. Single-instance deployments need no coordinator.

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

The ceiling also tightens itself for a subscriber whose socket is backpressured - the server reads each connection's outbound queue as it culls, scaling the budget down smoothly (to a floor of one) as the queue approaches the transport's shedding limit - so a congested client sheds its fringe gracefully instead of having the transport drop arbitrary frames, and a lagging shooter's rewind reach widens automatically with its real delivery cadence. Always-visible entities ride above the ceiling. With `cells: true`, a budget requires `perViewer: true`.

## Choose the center

A subscriber's own entity is the default center. A spectator can call `view.reportCenter(x, y)` to follow a camera, then `view.clearCenter()` to revert. Reports use a volatile send, ignore unchanged points and take effect even while the scene is still.

For a moving camera, pass `center: { minDelta: 4, minIntervalMs: 100 }` to `shape.smooth(...)`. Both settings default to zero.

- Send the first report immediately.
- Require later reports to move at least `minDelta` world units from the last transmitted point. During the interval keep the latest point and send it if it qualifies.
- Clear or destroy cancels pending reports.

Centers must resolve to finite safe integer grid endpoints for the configured radius and cell size. Unsupported reports leave the previous center in place. A `centerPolicy` callback can clamp the report.

Ordinary interest uses a bounded flat scan if the index is unsafe or too costly. Cells mode allows 4,096 spatial cells including one cell of hysteresis plus the always-visible cell. Increase `interest.cell` or reduce `interest.radius` if configuration exceeds that bound.

## Restrict camera reports

Choose `interest.centerPolicy` to control what the client can ask to see. This also controls cell subscriptions. Use `guard` separately for authorization. A viewer with no resolvable center gets the whole board.

| Policy | Effect |
| --- | --- |
| `'any'` (default) | Let clients choose a view, for example on a shared canvas. A modified client can request any part of the map. |
| `'own-entity'` | For authoritative games, keep a positioned player centered on their own entity. Spectators without positions keep the free camera. |
| `(ctx, center, ownPos) => boolean | { x, y }` | Accept, reject or return a clamped point. Throwing rejects the report. |

Rejection removes a previous override. Clearing is always allowed.

## What gets delivered

A join snapshot includes in-range entities, always-visible entities and the viewer's own entity for reconciliation. Entering range or a nearer `lod` band triggers immediate delivery. Otherwise distant motion updates less often, staggered by ID. Hysteresis prevents flicker near band edges.

Return a **new object** from `apply` when state changes. In-place mutation looks like no movement and prevents resending an entity. Without `interest`, the broadcast path is unchanged. At arena scale, culling can reduce client traffic by roughly 90%. With interest disabled, measured overhead is below 1%.

The owner filters for local subscribers using the cluster-wide catalog. Receiving workers seed their own catalogs from the owner's cold-join snapshot, including stationary entities, then apply relayed updates. Each filters the final hop for its own subscribers. The relay carries all updates because the owner does not hold remote subscribers' centers.

**Distance and density controls.** With `cells: true`, shared delivery keeps ignoring `lod` unless you add `perViewer: true`. This switches the room to indexed per-viewer delivery, including on receiving workers. The server computes each viewer's set and sends individually. The sync reply omits `cells: 1`. Measure CPU before switching a large room.

For example, set `lod: [{ within: 200, rate: 1 }, { within: 500, rate: 2 }]` at radius 500. The outer band gets every second delivery pass during steady motion. Adding `hotspot: { nearest: 50, rate: 4 }` keeps the nearest 50 positioned peers on their normal band cadence and spreads other peers across at least four passes.

First sight, band changes, wakeups and final idle delivery can send more. Use `budget` for a ceiling on positioned updates. Run `node bench/smooth-tiers.mjs` from a checkout to compare counts and server time with simulated transport.

In either mode, `sleepKey: state => state.resting ? state.revision : null` sends the sleeping state once per revision. Use the same string or finite number only while the entire replicated state stays equivalent, including its position. Returning `null` wakes the entity. Simulation and acknowledgements continue, and joins see the current state, including changes made while a subscribe hook still checks the new socket.

When a camera or a moving subscriber enters a shared cell, the server sends that subscriber the sleeping entities it does not have yet, up to 256 per frame. The client keeps the entities of a cell it left, so coming back only brings those that came to rest in the meantime. Existing subscribers receive no extra updates. A cluster edge uses the owner's clock for these frames, as for all others. An entity that leaves the room or jumps to another cell while asleep disappears for every viewer, also for one that only knows it from a join.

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

Authorize the logical cell topics `__smoothcell:<topic>#<x>,<y>` and `__smoothcell:<topic>#all` in your subscription hook as well as the base topic. A sync or explicit camera placement waits for all required grants. A refusal rolls back new subscriptions. While following a moving entity, the server drops distant cells immediately, keeps granted cells within the hysteresis margin and retries missing grants on subsequent movement. Camera subscriptions belong to each socket, including spectators that position a camera before sync.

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

- **The server limits rewind time.** The client reports the instant it rendered the scene and echoes a server timestamp. The server estimates uplink delay from recent round trips, adds the interpolation delay, and caps the result at `maxRewindMs`. The echo must be positive, finite, and no older than the greater of one second or twice `maxRewindMs` plus one broadcast interval.

  This accommodates round trips longer than the one-way rewind cap. Missing, stale or future echoes allow only the capped interpolation delay. Without a usable render time the server uses the present.
- **The candidate set is the shooter's replicated set, evaluated at the rewind instant.** You cannot rewind or hit an entity that was never replicated to the shooter, so the candidate set is exactly the `interest` membership - the per-client relevancy set, or under `cells: true` the entities in the shooter's subscribed cells - and the client supplies none of it: it cannot widen the set.

  Membership is measured geometrically at the rewound instant, not at receipt: a target the shooter had on screen when it fired is a valid hit even if it drifted out of range while the shot was in flight, and one that drifted in only after the shot was fired is not.
- **Narrowphase is yours to pick.** Give a declarative `hitbox` (`{ shape:'circle', radius }` or `{ shape:'aabb', w, h }`) and the framework runs the ray test, or supply `resolve(shot, target, ctx)` for custom geometry. Either way the framework owns the rewind and the candidate gate, and the rewound `target.state` carries the time-correct stance - a crouch or a raised shield that was up when the shooter fired is honored.
- **`onHit(ctx, target, info)` is the consequence, run nearest-first.** `target` is `{ key, pos, state }` (rewound) and `info` is `{ dist, point, fraction, rewindAt, rewindMs, fallback }`. `rewindMs` is the server-applied rewind duration in milliseconds, after the measured reach and `maxRewindMs` bounds; it is `0` when no rewind is requested or `fallback: true` uses current state because history could not serve the rewind.

  Forward this duration in a hit event to display it; `rewindAt` is on the room's monotonic clock and must not be subtracted from `Date.now()`. Inside it, `ctx.applyTo(victimKey, cmd)` applies an authoritative cross-entity mutation - a hit dropping the victim's health, a server-initiated update the victim still receives, so its own prediction is undisturbed - and `ctx.emitEvent(type, data, opts?)` signals the hit on the `view.onEvent` channel (the shooter's hit marker and the victim alike see it; `opts.key` overrides the event key, default the shooter; under `interest.cells`, non-global events route to `opts.pos`, `opts.entity`, or the shooter's cell unless `{ global: true }` is passed).

  The ray penetrates by default - `onHit` fires for every body it passes through, nearest first - so return `{ stop: true }` for the common hitscan-blocks-on-the-first-body case. `onHit` may be async.
- **`view.shoot(cmd)` is fire-and-forget and never predicted.** A shot owns no entity state to predict, so it bypasses the prediction ring entirely; its outcome arrives as a discrete `view.onEvent`, not a reconciliation, and a lost shot is yours to retransmit (the framework never does). Inert on a topic declared without `hitTest`.
- **Safe by construction.** The rewind never extrapolates; a candidate whose path straddles a death/respawn gap misses rather than resolving against a phantom position between the corpse and the spawn point; and a hostile, out-of-window, or replayed render-time (a captured shot resent to re-resolve an old enemy lineup) fails safe to the current position - every ambiguity favors the defender.

## Set a rewind limit

The one knob to understand is **`maxRewindMs`** (default `100`): the furthest back any shot may rewind, i.e. the worst-case "shot around the corner" a defender can eat. It is the security-critical setting - a latency-faker can at most look like a real player at this latency.

The default is competitive and defender-friendly for a ~60Hz topic (it fully compensates a good connection - uplink plus interpolation - while bounding the peeker's advantage to about one body-width at speed); raise it to favor the shooter or support a high-ping community (the casual value is `1000`), but keep it at or above one interpolation delay (~`2 x tickMs`) or honest players whose interp buffer alone exceeds it clamp every shot.

Other knobs (all optional): `teleportThreshold` (position units - abort the rewind for a candidate whose path jumps more than this across the rewind bracket; off by default, since the always-on gap guard already covers respawns), `broadphase: { maxDist, cone }` (tune the distance / cone-of-fire cull; `cone` is a cosine in `[-1, 1]`), `position` (the function the rewind and candidate gate read; defaults to `interest.position`), and `detectionHook`.

The interpolation leg of the reach is **server-measured and never client-trusted** by design - that is the trust boundary the whole rewind window rests on. For application-owned projectiles, see [custom projectile simulation](custom-projectiles.md).

> **Coordinate spaces.** `hitTest.position` defaults to `interest.position` so the rewind gate and the relevancy set share one space. Supplying a *custom* `position` in a different coordinate space makes the framework skip the rewind-instant candidate gate (mixing spaces would be unsound) and fall back to receipt-time membership - still interest-space correct, just not rewind-instant precise. Keep `hitTest.position` and `interest.position` in the same coordinate space unless you have a specific reason not to.

**`detectionHook`** is optional. When render timing is available it receives `{ identity, minUplink, maxUplink, reach, interpDelay, divergence, ackMissing }`. `ackMissing` means that this sample had no usable echo. The uplink estimates may still reflect earlier samples. These measurements depend on client reports and ordinary network jitter. A throwing hook does not change the result. A quick reconnect under the same identity retains the timing history for up to `maxRewindMs`, with space for 1,024 recently departed players per topic.

**`defenderAllowance`** (opt-in, off by default) leans further toward the holder than the flat `maxRewindMs` cap does, but only for the case that stings most - getting shot after reaching cover.

Because the framework has positions, not occlusion, you supply `defenderAllowance: { exposure(shooterState, targetState), allowanceMs }`: `exposure` is your wall / cover test (do these two see each other), and a candidate visible to the shooter at the rewind instant but occluded by `min(now, rewindAt + allowanceMs)` - it reached cover within the window - is dropped from that shot.

It is **strictly subtractive**: it can only ever turn a hit into a miss, never the reverse, so it can never help a shooter regardless of how your occlusion relates to the shot geometry; a throwing `exposure` fails safe to no grace; and `allowanceMs` only ever relaxes `maxRewindMs` toward the present, never past it. Leave it off to favor the shooter within the cap (the default); turn it on, tuned to your arena, to give a holder who reached cover the benefit of the doubt.

The client echoes the server-authored stamp the rewind window is computed from. **Off by default and gated end to end on `hitTest`**, so the broadcast hot path and the wire are byte-identical when it is off.

Works single-instance and across the cluster: a shot from an instance that does not own the topic is measured at that edge (the replay defense and the latency picture run against the reconstructed owner clock) and forwarded as bounded durations to the owner, which resolves it on its own ring axis - the inter-instance hop is never folded into the rewind window. Forwarded shots need a coordinator that carries them. Without forwarding, a shot on a non-owner has no effect.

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

The `world` view is the whole surface: `topic` (the resolved room name - one hook serves every room of its topic family, so per-room server state like a projectile world keys off it), `get`/`catalog` (reads), `set(key, state)` (replace + broadcast + wake - teleports, respawns), `applyTo(key, cmd)` (through the shared `apply`, exactly like the shot context's `applyTo`; lands on the next tick, since commands land on drains), `ensure(key, initialState?)` (a server entity - it starts active so `onMissing` drives it from its first tick, is remote to every client like any other peer, is fully hit-testable, and lives until `remove`; omitting `initialState` seeds it like a client entity, including from a warm-handoff snapshot), and `remove(key)` (departure broadcast).

Everything composes downstream unchanged - interest culls NPCs like players, cells mode routes their updates to cell topics, `hitTest` rewinds them.

An NPC that shoots needs no lag compensation (server aim has zero latency): resolve its attack in `onTick` and `applyTo` the victim.

## Tick scheduling

Active ticks follow monotonic deadlines, so callback work does not add to every tick period. A delayed timer runs every owed tick, up to eight per timer callback with a yield to other work in between, so simulation time keeps pace with wall time when timers fire late, as long as a tick costs less than `tickMs`. A room catches up at most two seconds or 120 ticks of debt, whichever is less, and older debt is dropped.

When two bursts of eight ticks in a row end owing more than they started, the room drops its debt and waits a full period, and does so again after every further burst that loses ground, so an overloaded room slows down instead of running back to back. A single slow tick, such as a garbage-collection pause, keeps its debt and is paid off.

In `onTick`, `world.tickHealth()` reports current `lagMs`, `peakLagMs`, `lateTicks` that started at least one period late, `droppedTicks`, `overrunBackoffs`, and `achievedHz` from the last completed one-second-or-longer active sample. `achievedHz` starts at `null` on wake, and counts and peak lag are local to the room record.

Use `tickMs` for fixed simulation steps and the hook's `t` for wall-clock deadlines. Catch-up ticks can share a wall timestamp.

Three things to know. Ticking stays demand-armed: when every entity rests, ticks - and `onTick` - stop until the next command or sync; return `true` from `onTick` to request the next tick anyway (the heartbeat for time-based logic like respawn timers - return it while timers are pending, and the topic goes fully idle when you stop).

On a cluster, `onTick` runs on the topic's owning instance only (where the authoritative tick runs); server entities live with that tick, and after an ownership handoff the new owner's first `onTick` simply re-ensures them (with `snapshot: true`, their states recover through the same warm-handoff path as everyone else). And server entities share the key space with client identities, so give them their own namespace (an `npc:` prefix) - a client whose identity matched a server key would take the entity over at sync.

A throwing `onTick` never kills the tick. Off by default.

Use `onEmpty(topic)` to release per-room state when the instance discards a room after its last entity or local subscriber leaves. It runs once, synchronously, after cleanup; an ownership handoff with local subscribers does not count as empty. A later join creates a fresh record. A throwing hook does not interrupt cleanup.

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
