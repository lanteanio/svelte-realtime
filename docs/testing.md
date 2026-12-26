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

The test can lie next to the module in `src/live`. A file named `*.test.js`, `*.test.ts`, `*.spec.js` or `*.spec.ts` is never loaded as a live module, and a page cannot import it through `$live`.

## Replace a live file

To test a `load` function, an endpoint, a hook or a component without its live file, mock the import from `$live/...`. The mock reaches every file that imports it.

```js
import { expect, it, vi } from 'vitest';
import { load } from '../src/routes/+page.server.js';

vi.mock('$live/orders', () => ({ orders: { load: vi.fn(async () => [{ id: 7 }]) } }));

it('loads the orders', async () => {
  expect(await load({ platform: {}, locals: {} })).toEqual({ orders: [{ id: 7 }] });
});
```

Without a mock, a live function called through `$live/...` is refused in a test too. Import the file by its path to call the function itself.

A mock of the file by its path, such as `vi.mock('../src/live/orders.js')`, also replaces the live functions that other files import from `$live/orders`, but not the streams. A spy without an answer of its own runs the real handler there, which the server refuses, so give it one with `mockResolvedValue()` or `mockImplementation()`.

## Test your subscription hooks

Pass your `hooks.ws` exports or the result of `realtime(...)` as `createTestEnv({ hooks })` to exercise subscription gates.

- The harness runs `subscribeBatch`, or `subscribe` if there is no batch hook. It runs `unsubscribe` when it cleans up a revoked or denied subscription.
- It reads the answers of your hooks [as the server does](multi-tenancy.md): only `true`, `null` and `undefined` allow.
- It ignores `open`, `close`, `message`, `init`, `shutdown` and `upgrade`. A plugin membership your gate created is therefore not left through `hooks.close` on `disconnect()`.
- It calls your `unsubscribe` hook as `svelte-adapter-uws` does after `0.6.0-next.99`: also when a topic was unsubscribed while your `subscribe` hook was still deciding, once that hook has answered. If your hook had joined it already, that is a second call.
- Pass `hooks: {}` to test a missing tenant hook export. Without the option the built-in tenant guard applies.
- The harness keeps subscriptions as in-memory membership, not as adapter wire state. It does not model presence or cursor taps, publish grants, derived taps, or the raw frames the adapter sends when a socket unsubscribes. Test those against a running adapter.
- A subscribe on a socket after `disconnect()` answers `CONNECTION_CLOSED`. The adapter answers `null` there and counts the call as aborted on a closed socket.

## Names of idempotent wrappers

Keep the `svelteRealtime()` plugin in the Vite config that Vitest uses. A test then uses the same [names for `live.idempotent()`](idempotency.md#concurrent-requests-and-isolation) as the built app. Without the plugin `createTestEnv()` cannot see where a wrapper was made and counts one that a live module imports from another folder as a part of that module. A test can then see one run where the app has two.

## Reference

**TestEnv API:**

| Method | Description |
|---|---|
| `register(moduleName, exports)` | Register a module's live functions |
| `connect(userData)` | Create a fake connected client. `connect()` and `connect(null)` make a guest, as after an `upgrade` hook that returned `{}`. Test separately what your `upgrade` returns: `svelte-adapter-uws` newer than `0.6.0-next.99` refuses the connection when it returns `null` or nothing |
| `cleanup()` | Remove this environment's registrations and restore any it replaced, without interrupting other environments or calls in flight (call in `afterEach`) |
| `platform` | The mock platform object. It has the `now()` and `monotonic()` of the real one. |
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
| `simulatePublish(event, data)` | Send a server event with `env.platform.publish(stream.topic, event, data)`. Pass the original row, because `transform` and `piiRedact` apply. Await the first subscription. The call throws if the topic is still unknown. |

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

Use `createTestContext({ user })` to test a synchronous guard or predicate that takes `ctx`. For a full publish/subscribe round trip use `createTestEnv()`.

- Override `user`, `cursor`, `connectionId`, `requestId`, `traceContext` or `rerun` as needed.
- `now`, `random` and `hlc` use the platform's clock and random sources. A supplied Platform also exposes its `trace` on the context.
- Publish helpers do nothing. `setAlarm`, `deleteAlarm` and `compensate` throw, just as they do outside an alarm stream or history.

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

`expectGuardRejects(promise, expectedCode?)` waits for a rejection, checks for a `LiveError` with the expected code and returns that error. The default code is `'FORBIDDEN'`.

Check the user or session ID to determine authentication. As on the adapter, an anonymous connection accepted by `env.connect()` or `env.connect(null)` still has user data with a loopback `remoteAddress`.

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
