# Smooth cluster ownership

`platform.smooth` implements the exported `SmoothCluster` interface with
`ownershipVersion: 1`. Deploy compatible coordinators on every worker together;
mixed ownership protocols do not provide fencing. A deployment without
`platform.smooth` keeps the single-instance authority path. A coordinator that
declares another version, or lacks `acquireOwner`, `renewOwner` or
`releaseOwner`, is rejected with an actionable error before acquisition.

## Pre-v1 coordinators

A coordinator that does not declare `ownershipVersion` speaks the pre-v1
contract: `acquireOwner(topic)` and `renewOwner(topic)` resolve `true` or
`false`, and relays carry no epoch. Realtime runs it on the pre-v1 path and logs
one warning per coordinator:

- A tenure starts when `acquireOwner` resolves `true`. It ends when a renewal, or
  the acquisition that every sync on the owner repeats, resolves `false`, when a
  configured clock fence trips, when the instance forgets the topic (it releases
  the lease), or after 2^31-1 ms (about 24.8 days) without a renewal. A failed
  acquisition keeps a working local authority and a failed renewal keeps the
  tenure, so entities keep moving through a coordinator outage.
- A lease answer other than `true` or `false` fails closed with
  [`REALTIME-ERR-SMOOTH-LEASE-ANSWER`](errors.md#realtime-err-smooth-lease-answer)
  and ends a tenure as `false` does: the sync that acquired fails, and an owner
  stops ticking. An object answer usually means a coordinator that implements
  the v1 contract below without declaring `ownershipVersion: 1`.
- Realtime numbers each local tenure itself, so a new tenure still starts with
  fresh command queues and simulation state.
- Received broadcasts are deduplicated per owner instance: a new owner starts a
  new sequence, and an instance continues its own sequence across its tenures.
  This needs an `instanceId` that no other process uses, including a later one
  after a restart. An owner ignores relayed broadcasts. Acknowledgements and
  sync replies are accepted as they arrive.
- Realtime awaits an in-flight pre-v1 `releaseOwner(topic)` before calling
  `acquireOwner(topic)` again on the same instance, and releases any grant it
  cannot adopt (for example, a grant that arrives after a concurrent demotion,
  clock fence, or hot reload). Coordinators should bound `releaseOwner(topic)`
  with a command timeout; realtime caps its local wait at 30 s so an unsettled
  release cannot fence a topic permanently. A pre-v1 release that completes
  after that wait can delete the new lease, so a new owner on the same instance
  steps down at once and stops ticking without a lease.
- Realtime also stops waiting for `acquireOwner(topic)` and
  `readSnapshot(topic)` after 30 s. An acquisition that has not answered by
  then counts as not granted, and a grant that arrives later is released. A
  snapshot read that has not answered ends the tenure instead of starting an
  empty world that could overwrite the stored one.
- Nothing fences a replaced owner. During a takeover, its late broadcasts can
  interleave with the new owner's until it learns it lost the lease.

The Redis coordinator in `svelte-adapter-uws-extensions` up to
`0.6.0-next.65` is a pre-v1 coordinator.

## Lease and epoch

`acquireOwner(topic, heldEpoch)` resolves to `{ epoch, leaseMs }` for a live
lease or `null` when another instance owns it. Failures never create an isolated
local owner. `epoch` is a positive canonical decimal string without leading
zeros. It is never converted to a JavaScript number: compare its length, then
its characters. Realtime always passes both arguments on `ownershipVersion: 1`
coordinators: the currently valid local `epoch` when confirming an active
tenure, and `null` whenever the record does not hold one (a fresh or forgotten
record, local expiry, demotion, or hot reload). A clock-fenced worker releases
any held tenure and does not acquire or adopt a lease while fenced. The backend
keeps the existing epoch only when `heldEpoch` equals this instance's live lease
epoch, and otherwise atomically mints a strictly greater epoch for every new
tenure of a logical topic, including a reacquisition by the same instance that
replaces a leftover lease. A continuing acquisition reports the live lease's
remaining guaranteed `leaseMs` without extending it; only `renewOwner` extends a
tenure. The epoch counter must survive lease expiry, release, snapshot expiry,
process restart, and backend recovery. A renewed existing tenure keeps its
epoch. Older v1 coordinators that ignore the second argument stay compatible,
though they cannot distinguish a continued tenure from a local reset while the
backend lease is still live; pre-v1 coordinators keep the single-argument call.

`leaseMs` is a positive safe integer duration guaranteed by the coordinator.
For a new tenure, realtime sets its local deadline to the monotonic time
immediately before the call plus `leaseMs`; waiting for the backend or a
snapshot consumes this budget, and an already-expired reply is unusable. For a
continuing acquisition of a still-valid local tenure, realtime keeps its
existing deadline and renewal cadence unless the reply strictly advances the
deadline, so a non-extending reply or concurrent renewal cannot regress the
lease or trigger extra renewals. The backend must not grant another tenure
before this guaranteed duration has elapsed, except after an explicit conditional
release. Its lease clock must not expire earlier than the caller's monotonic
duration clock. A backend failover must preserve both this guarantee and the
epoch counter; a store that can lose acknowledged leases needs a stronger lease
authority before advertising this capability.

`renewOwner(topic, epoch)` atomically extends only that instance's matching LIVE
lease and returns the same shape and epoch, or `null`. It must not recreate an
expired lease. Realtime starts renewals before draining, at most every three
seconds or one third of the granted duration. A renewal reply extends ownership
only while the original local lease is still valid. Failure, a higher observed
epoch, or expiry permanently fences that tenure. Late replies cannot revive it
or affect a subsequent acquisition.

`releaseOwner(topic, epoch)` conditionally releases only the matching instance
and epoch. Realtime relinquishes local ownership before invoking it, and also
calls it to release a grant it never adopted (for example, an acquisition whose
snapshot load or record was superseded, or whose tenure was demoted or
clock-fenced before adoption). An old queued release must never delete a
replacement's lease. Coordinators should bound `releaseOwner` calls with a
command timeout; realtime caps local tracking of an in-flight release at 30 s
so an unsettled promise cannot wedge a topic indefinitely. A new acquisition
clears old command queues and simulation history; clients rebind using the
configured snapshot or their declared initial state.

## Authoritative transport

Forward a server-side `wake` through the command channel. An empty batch with
identity `'\0wake'` requests the next tick on the current owner. Preserve
both fields when delivering it to `onCommand`. The client command handler
discards empty batches before forwarding. A wake has no player, command
sequence or acknowledgement. All requests from one coordinator to a given
room share the same identity for command rate limiting.

The final argument is the epoch on `relayBroadcast`, `relayAck`, `sendSyncReply`,
and `writeSnapshot`. The backend must atomically compare the publishing instance,
epoch, and unexpired lease at the actual publish or write operation. Enqueue-time
validation is insufficient: buffered commands may execute after a disconnect or
takeover. A failed condition drops the operation. Transport must not replay an
unchecked publish or write from an offline queue. For Redis, the lease check and
publish/write belong in the same atomic backend operation and compatible key
slot; resolving a publish node before an unconditional `PUBLISH` is insufficient.

`onBroadcast(topic, event, data, excludeIdentity, sequence, ownerInstance, epoch)`
receives the original epoch and sequence unchanged. Base and cell topics share
one owner lease, epoch, ordered transport, and sequence counter per logical
topic. For example, `__smoothcell:room#0,0` uses the lease for `__smooth:room`.
Sequences are nonnegative safe integers. The receiver shares one watermark across
both topic families, rejects lower epochs and duplicate/regressing sequences,
and resets the sequence only for a greater epoch. Changing instance identity
alone cannot reopen a sequence range. The same epoch cannot name two owners.
Pass `data` on whole: in rooms with interest per viewer an update can carry
`rest: true`, which tells the other servers that it repeats the last state of an
entity that has stopped.

When a server forwards a command, its RPC can finish before the room owner
processes the input. The acknowledgement carries the owner's resulting state
back to the player's connection after the tick.

`onAck(topic, identity, payload, epoch)` and
`onSyncReply(topic, correlation, payload, epoch)` also reject lower epochs. Their
epoch is transport metadata; it does not change client state, acknowledgement,
event, or snapshot shapes. Snapshot reads return the last conditionally committed
state. Snapshot writes from expired owners cannot overwrite that state.

To resume state after an owner crash, pass `snapshot: true` to `live.smooth()` and
provide both snapshot methods. The owner writes a debounced snapshot, and the new
owner restores it before answering sync requests. `snapshotDebounceMs` controls
the write cadence (default 1000 ms). Without snapshots, takeover starts each
entity from its declared initial state.

If a forwarded join arrives while a worker is acquiring the lease or loading a
snapshot, the worker holds it until acquisition finishes. Only the worker that
acquired the lease answers. A matching leave cancels a held join.

After two seconds without a reply, the requesting worker tries to acquire the
lease again. If another worker still owns the room, it forwards the same join
again. This continues for up to 12 seconds from the first request, covering the
default 10-second lease even if the previous owner stopped. If no owner answers
and the worker cannot take over, the sync fails with `UNAVAILABLE` and the new
subscription is rolled back. Call `view.resync()` to try again.

Commands, sync requests, leaves, and shots are requests to the current owner.
They retain their existing argument order. `relayLeave(topic, identity, origin,
erased)` has an optional last argument: `true` when `live.forget` sends the leave.
Pass it on as the last argument of `onLeave`. The owner then takes the person out
of the snapshot at once. A coordinator that does not pass it on works as before,
and the snapshot of a room that empties this way expires by itself. The owner checks its local lease
before accepting them, before draining, and again before every local or relayed
update, acknowledgement, event, removal, and snapshot write. Application callbacks
and wire packing can consume a lease, so emission checks run after that work too.
Asynchronous shot callbacks retain their original tenure and cannot inject into
or publish from a later one. Sync replies retain their ownership condition through
middleware and single or batch RPC dispatch; it is checked immediately before the
actual response send. An older sync basis fails with `UNAVAILABLE`. A configured
clock fence also relinquishes ownership.

The executable coverage is in `test/smooth-ownership.test.js` and the real
WebSocket takeover scenario in `test/smooth-idle-join.test.js`.

With `REDIS_URL` set, run the multi-server cases from the repository root:

```sh
node node_modules/vitest/vitest.mjs run test/smooth-forget.redis.test.js test/smooth-wait.redis.test.js test/smooth-leave.test.js test/smooth-tab-handover.test.js
```

Each case uses fresh Node processes. They have 90 seconds to load their
modules in parallel before receiving any configuration. On a busy Windows
host imports alone can take more than 30 seconds. Once configured, each
server has 10 seconds to start and report its WebSocket URL. The case clock
includes server startup and the exchanges between players, servers and Redis.
