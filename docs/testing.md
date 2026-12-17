# Testing

Use `createTestEnv()` to exercise live handlers with connected test clients.
For a single handler you can also [build its context directly](#direct-ctx-unit-tests).

## Test a live module

Import `createTestEnv()` from `svelte-realtime/testing`. It needs no WebSocket server.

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

## Test your subscription hooks

Pass your `hooks.ws` exports or the result of `realtime(...)` as `createTestEnv({ hooks })` to exercise subscription gates.

- The harness runs `subscribeBatch`, or `subscribe` if there is no batch hook. It runs `unsubscribe` when it cleans up a revoked or denied subscription.
- It ignores `open`, `close`, `message`, `init`, `shutdown` and `upgrade`. A plugin membership your gate created is therefore not left through `hooks.close` on `disconnect()`.
- Pass `hooks: {}` to test a missing tenant hook export. Without the option the built-in tenant guard applies.
- The harness keeps subscriptions as in-memory membership, not as adapter wire state. It does not model presence or cursor taps, publish grants, derived taps, or the raw frames the adapter sends when a socket unsubscribes. Test those against a running adapter.
- A subscribe on a socket after `disconnect()` answers `CONNECTION_CLOSED`. The adapter answers `null` there and counts the call as aborted on a closed socket.

## Reference

**TestEnv API:**

| Method | Description |
|---|---|
| `register(moduleName, exports)` | Register a module's live functions |
| `connect(userData)` | Create a fake connected client |
| `cleanup()` | Remove this environment's registrations and restore any it replaced, without interrupting other environments or calls in flight (call in `afterEach`) |
| `platform` | The mock platform object |
| `tick(ms?)` | Deprecated no-op. In Vitest, call `vi.useFakeTimers()` before setup and `vi.advanceTimersByTime(ms)` to advance the clock. |

**TestClient API:**

| Member | Description |
|---|---|
| `userData` | This socket's copy of the data passed to `connect()`. Change its fields to simulate an identity change on the same connection. |
| `call(path, ...args)` | Call a `live()` function |
| `subscribe(path, ...args)` | Subscribe to a `live.stream()` |
| `binary(path, buffer, ...args)` | Call a `live.binary()` function |
| `upload(path, source, ...args)` | Stream a Uint8Array, ArrayBuffer, Blob, ReadableStream, async iterable or string to a `live.upload()` endpoint over the real upload protocol |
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

## Chaos harness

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

It drops `platform.publish` events to subscribers. RPC replies always arrive, because a lost reply would only hang your test.

For genuine concurrent Yjs map, array and text operations over native document RPCs, use [`runCrdtConvergence`](crdt-convergence.md) from `svelte-realtime/sim` in an isolated Node process. Its seeded reorder/duplicate schedule checks an independent final-state ledger and reports actual execution counts and source provenance; drop/corrupt modes must fail.

## Direct ctx unit tests

`createTestContext({ user })` builds a `ctx`-shaped object suitable for direct unit tests of guards and predicates. Publish helpers do nothing; `now`, `random` and `hlc` use the platform's clock and random sources; `setAlarm`, `deleteAlarm` and `compensate` throw as they do outside an alarm stream or history. The user / cursor / connectionId / requestId / traceContext / rerun can be overridden. A supplied Platform's `trace` surface is mirrored onto the context. Use this when the function under test takes `ctx` and synchronously returns a value; reach for `createTestEnv()` only when you need full publish/subscribe round-trips.

```js
import { createTestContext } from 'svelte-realtime/testing';

const adminOnly = (ctx) => ctx.user?.role === 'admin';

expect(adminOnly(createTestContext({ user: { role: 'admin' } }))).toBe(true);
expect(adminOnly(createTestContext({ user: { role: 'viewer' } }))).toBe(false);
expect(adminOnly(createTestContext())).toBe(false);
```

The context carries `user`, `ws`, `platform`, `publish`, `cursor`, `throttle`, `debounce`, `signal`, `batch`, `shed`, `connectionId`, `requestId`, `traceContext`, `trace`, `tenant`, `skip`, `now`, `random`, `hlc`, `publishThrottled`, `publishDebounced`, `compensate`, `setAlarm`, `getAlarm` and `deleteAlarm`. Helpers default to stubs that do nothing (`publish` returns `true`, `shed` returns `false`), which suits predicates that only read `ctx.user` or `ctx.cursor`.

`ctx.batch` mirrors the production semantics in both forms - the list form publishes through `ctx.publish` (observable when your test overrides it), and the collector form buffers/flushes/drops exactly like the server, so handler code that relies on the all-or-nothing guarantee tests truthfully.

## Recorded-response fixtures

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

## Asserting guard rejections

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

## Random sequences and simulations

To share a random sequence between prediction and the server, import `createSharedRandom` from `svelte-realtime/client` or `svelte-realtime/server`. Call `createSharedRandom(seed)` with the same numeric seed on both sides and draw values in the same order.

- `float()` returns a number from zero (inclusive) to one (exclusive).
- `u32()` returns an unsigned 32-bit integer.
- `reseed(seed)` restarts the sequence.

For deterministic runs across seeds, see [Reproduce a live or smooth simulation](simulations.md).
