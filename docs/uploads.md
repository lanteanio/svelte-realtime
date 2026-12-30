# Streaming uploads

Use `live.upload()` to send a large file in chunks over a slow connection. It supports progress and cancellation while bounding server memory. Use `live.binary()` for a payload that fits in one frame.

The handler reads an async iterable of chunks and returns a JSON-serializable result. Its `AbortSignal` fires when the client cancels, the WebSocket disconnects or a capacity limit rejects the transfer.

```js
// src/live/uploads.js
import { live } from 'svelte-realtime/server';
import { mkdir, open, rm } from 'node:fs/promises';

export const avatar = live.scoped(live.access.owner(), live.upload(async (ctx, name, mime) => {
  const key = `${ctx.user.id}/${crypto.randomUUID()}`;
  await mkdir(`/var/uploads/${ctx.user.id}`, { recursive: true });
  const sink = await open(`/var/uploads/${key}`, 'w');
  let bytes = 0;
  try {
    for await (const chunk of ctx.stream) {
      ctx.abortSignal.throwIfAborted();
      await sink.appendFile(chunk); // write() can stop halfway when the disk is full
      bytes += chunk.byteLength;
    }
    await sink.close();
  } catch (err) {
    await sink.close().catch(() => {});
    await rm(`/var/uploads/${key}`);
    throw err;
  }
  return { url: `/uploads/${key}`, name, bytes, mime };
}, {
  maxSize: 50 * 1024 * 1024,         // hard cap per upload (default 100MB)
  maxConcurrentPerSession: 2,         // protect a node from one chatty client (default 4)
  maxConcurrentPerTenant: 20,         // per ctx.tenantId across sessions (default 100)
  maxBufferedChunks: 64,              // receiver window - the client pauses while this many chunks wait (default 64)
  reauthEvery: 5 * 1024 * 1024,       // re-run module guards every 5 MB received (default unset)
  diagnostics: true                   // debug upload.stream.started / .ended events (default false)
}));
```

`maxSize` is a number of bytes above 0 and `maxConcurrentPerSession` a positive integer. Either can be `Infinity`. Anything else, such as `'50MB'` or the `NaN` that a missing environment variable gives, throws when the file loads: such a limit would never apply. A plain number as text, such as `'52428800'`, works.

The server chooses where the file goes, and the name from the browser is only a label. A path built from that name could contain `../` or hit another user's file. The same goes for `ctx.user.id` if your login fills it with a name or an email address: use an ID that your server assigned.

The handler signature is `(ctx, ...args)` like a regular RPC. `ctx` carries the usual fields plus these upload fields:

- `ctx.stream` - `AsyncIterable<Uint8Array>` yielding chunks in arrival order.
- `ctx.abortSignal` - `AbortSignal` that aborts on client cancel, WS disconnect, `maxSize` exceeded, a sender exceeding its `maxBufferedChunks` credit, `timeout` or `chunkTimeoutMs` expiration, or a `reauthEvery` rejection. Wire cleanup and cancellable work to it.
- `ctx.signal` - deprecated alias for `ctx.abortSignal`. It replaces the point-to-point `ctx.signal(userId, event, data)` method inside upload handlers. Send point-to-point events from a regular `live()` handler.
- `ctx.upload` - `{ id }` for log correlation.

## Wrapping an upload

You can wrap an upload with `live.public`, `live.deprecate`, `live.validated`, `live.rateLimit`, `live.scoped`, `live.breaker`, `live.lock` and `live.idempotent`, or put any of them inside `live.upload`. Inside it, TypeScript needs the handler's first parameter as `ctx: UploadContext`. The client still gets an upload handle with progress and cancellation. The endpoint keeps its upload limits and timeout. Set those on `live.upload` itself.

```js
import { live } from 'svelte-realtime/server';

export const measure = live.rateLimit(
  { points: 5, window: 60000 },
  live.upload(async (ctx) => {
    let bytes = 0;
    for await (const chunk of ctx.stream) bytes += chunk.byteLength;
    return bytes;
  })
);
```

Wrapper predicates and keys receive `UploadContext`. Use `ctx.abortSignal` to check for cancellation. To reuse a key function across RPCs and uploads, type its argument with just the fields it reads, such as `Pick<LiveContext, 'user'>`.

When defining an access predicate separately, give its callback the upload context explicitly, for example `live.access.org<UploadContext>({ from: (_ctx, id) => id })`. Without a surrounding endpoint, TypeScript defaults such callbacks to the RPC context.

With `live.idempotent`, derive a key from the upload arguments using `keyFrom`. Use a new key for each distinct upload. The server compares the JSON arguments on a retry. The file bytes are outside that comparison, so the same key and arguments can return the previous result even if the bytes changed. Include a content digest in the arguments if you need changes to produce a key conflict. Put access checks and rate limits outside `live.idempotent` to apply them on replays too. Redis and PostgreSQL stores limit the JSON answer to `maxResultBytes` (262,144 by default). Return a file ID to keep the answer small enough to replay. During long uploads, `live.idempotent` renews supported claims. Allow for pauses and database delays in `acquireTtl` (60 seconds by default). With a store that lacks renewal, set it above the longest upload. After expiry a retry may run the upload again. See [storage and capacity](idempotency.md#storage-and-capacity).

`live.validated` checks the first argument, never the file. The handler does not run when it refuses:

<!-- doc-code: ambient names="live, z, storageBreaker, storage" -->
```js
export const avatar = live.scoped(
  live.access.owner(),
  live.validated(
    z.object({ name: z.string().min(1) }),
    live.breaker(
      { breaker: storageBreaker },
      live.upload(async (ctx, meta) => {
        const key = crypto.randomUUID();
        await storage.put(key, ctx.stream, { signal: ctx.abortSignal });
        return { key, name: meta.name };
      })
    )
  )
);
```

`live.breaker` counts what fails behind the handler. With a breaker that has `guard()`, an upload ended by a cancel, a lost connection, a limit or an upload deadline does not count, because one slow client could otherwise close the endpoint for everybody. Give the storage driver its own timeout to count a store that hangs. Set `timeout` on the upload too and pass `ctx.abortSignal` to the driver: a recovering breaker lets one call through as a test, and an upload holds that place until its handler ends. An open breaker refuses with `SERVICE_UNAVAILABLE` or answers with its `fallback`. Put `live.scoped` outside `live.breaker`.

Uploads always return a result. An existing `live.upload(live.volatile(fn))` declaration works as an ordinary upload. Wrapping the upload itself in `live.volatile`, `live.binary`, `live.gate` or `pipe` fails on the server and during the Vite build. Upload responses carry no deprecation notice, so tell callers about a deprecated endpoint separately.

Declare the `live.upload(...)` in the file under `src/live` that exports it, inline or in a constant of that file. The build reads that file alone to decide which client stub an export gets. An upload that is imported from another module, or held in a variable that is assigned again, gets a plain RPC stub without progress or cancel, and the build warns about it. The code the handler calls can live anywhere.

## Authorization during upload

Guards and global middleware run before the first chunk reaches the handler. By default this is the only check. For revocable sessions, set `reauthEvery` to a byte count. The module guard rechecks the live `ctx` each time that many more bytes arrive.

Chunks crossing the threshold and any following chunks are held before reaching `ctx.stream` until the check settles, and flow-control credits are withheld while a check is in flight. EOF and a success response wait for required checks. A denial aborts with `UNAUTHENTICATED` or `FORBIDDEN`, releases held byte quotas and sets `ctx.abortSignal.aborted`. Your application still owns any side effects and chunks already delivered before the threshold.

## Admission limits

Each endpoint's options decide whether to admit a new upload. Limits span sessions and endpoints, and each [worker](clustering.md#what-each-worker-keeps-for-itself) counts on its own. Pass `Infinity` to lift a limit.

| Scope | Concurrent uploads | Unread bytes |
| --- | --- | --- |
| Authenticated user within a tenant | `maxConcurrentPerUser` (16) | |
| Tenant | `maxConcurrentPerTenant` (100) | `maxBufferedBytesPerTenant` (256 MiB) |
| Worker | `maxConcurrentTotal` (1,000) | `maxBufferedBytesTotal` (1 GiB) |

Anonymous uploads count per connection. Require sign-in or use the adapter's connection limits to bound anonymous clients across connections. Without a tenant resolver there is no tenant limit. With one, unscoped uploads share a tenant quota.

An upload keeps its slot, including `maxConcurrentPerSession`, until it ends and the handler returns. Ignoring `ctx.abortSignal` can tie up a slot after cancellation.

- A start over a concurrency limit fails with `TOO_MANY_UPLOADS`.
- A chunk over a byte limit fails the upload with `OVERLOADED`. This also covers a start with too many bytes queued during authorization. A waiting handler consumes chunks directly without buffering.

While authorization is pending, uploads share a separate 64 MiB staging allowance across the process. That allowance has no per-tenant reservation.

## Upload deadlines

By default, the server waits up to **120 seconds** for the next chunk. The wait restarts after each chunk that carries data. It pauses while the receiver withholds credit or checks authorization again, and ends with the last chunk. Socket pings do not count as progress.

For longer pauses, pass `{ chunkTimeoutMs: 300_000 }` to `live.upload` for five minutes. Set `chunkTimeoutMs: Infinity` to disable the idle limit. A stalled sender can then hold a slot indefinitely.

Use the separate `timeout` option in milliseconds to limit the entire running upload, including handler work after the final chunk. There is no total deadline by default. Either deadline returns `TIMEOUT` and aborts `ctx.abortSignal`. Return promptly on abort to release the slot.

## Client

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

## Upload diagnostics

**`diagnostics: true` traces each stream.** The endpoint emits one `upload.stream.started` operational event when an upload resolves to it and one `upload.stream.ended` when it settles, with `outcome` (`completed`, `cancelled`, `disconnected`, `backpressure`, `cap-exceeded`, `invalid`, `rejected` or `handler-failed`), `code`, `bytes`, `chunks` and `durationMs`. Both are `debug` severity and `pseudonymous`, carry the stream id that matches `ctx.upload.id`, and never carry payload bytes; they reach the sink set with `setOperationalEventSink`.

`upload.stream.started` also carries `credits`, true when the client sends with receiver credits. `invalid` names a malformed stream; an `INVALID_REQUEST` raised by the guard or admission checks (such as a path that is not an upload endpoint) ends as `rejected`.

**A slow handler pauses the sender.** After guards and middleware pass, the server grants credit for at most `maxBufferedChunks` chunks ahead of the handler. Reading from `ctx.stream` replenishes that credit.

The handler can wait for disk or network writes between chunks without losing bytes. A sender that exceeds its credit gets `FLOW_BACKPRESSURE`.

## Frame size

**Frame size is auto-discovered, hard-capped, and structurally safe.** The server announces its `platform.maxPayloadLength` on the first RPC or upload response per connection, and the client sizes every later frame from it, subtracting envelope overhead (10 bytes on chunks 1+, `12 + argsLen` on chunk 0).

An upload that is the first message on a connection sends chunk 0 at a conservative 12KB and switches to the cap from chunk 1.

To pin an explicit value (e.g. for memory-constrained clients), `configure({ upload: { frameSize: 32 * 1024 } })` -- user-configured wins over discovery, but is silently clamped down to the discovered cap with a one-time dev warn if it exceeds the adapter's limit. No frame ever exceeds the adapter's `maxPayloadLength`.

The `chunkSize` field is accepted as a deprecated alias for `frameSize`; existing config still works, with a one-time dev warn pointing at the rename. See `MIGRATION.md` for the rationale and migration shape.

The handle auto-starts but the first chunk is sent on the next microtask, so attaching listeners on the same line as construction (`const h = avatar(file); h.on('progress', ...);`) never misses early events.

## Wire format

Two frame markers join `0x00` (binary RPC) and `0x7B` (JSON RPC) on the existing realtime channel: `0x01` carries a chunk (10-byte header; chunk 0 adds the JSON header naming the endpoint) and `0x02` carries a cancel.

Server responses and credit grants ride the `__upload` topic.

The [upload wire format v1](upload-wire.md) is the full contract for clients outside the browser, with test vectors; a client speaking the format from before receiver credits still works, and the server then fails it with `FLOW_BACKPRESSURE` once `maxBufferedChunks` chunks are queued.
