# Benchmarks

The benchmark reports in-process RPC dispatch, copied merge kernels and non-RPC rejection.

Dispatch measures CPU time in a closed loop with one request in flight. A mock checks response correlation, success and returned data. Requests are pre-encoded. Timings exclude the network, request serialization and response encoding.

Set `NODE_ENV=production` for production results. All other values select development mode.

Each run records the package version, Node runtime, CPU model and logical cores, platform, execution mode and command arguments. It also reports successes, errors and the number of non-RPC diagnostics.

From a clone of this repository, run `npm ci` and then the command below. Add `--check` for a short correctness check without throughput timings.

```bash
node bench/rpc.mjs
```

| Measurement | Scope |
| --- | --- |
| RPC dispatch overhead | Compare a direct call with `handleRpc` parsing the request, looking up the handler, building `ctx`, executing the call and responding, once without and once with a `live.rateLimit`. |
| Stream merge throughput | Run copies of the `crud`, `latest`, `set`, `presence` and `cursor` kernels over varying array sizes. |
| Fast-path rejection | Measure how quickly the dispatcher identifies and skips non-RPC messages. |

The merge examples use `Map<key, index>` lookups and array copies. CRUD and presence use swap-remove deletion. Merge timings exclude the live client store, subscribers, optimistic queue and delivery to the client.

Before timing starts, the benchmark checks each rejection fixture against the real dispatcher. An invalid RPC outcome fails the run and never counts toward successful throughput.

## What a call costs, against another version

Calls arrive at the message hook on 64 connections, each with a platform object of its own as the adapter makes it: alone, ten in one frame, with an idempotency key, behind a guard, with a validated argument, in a lock, with a rate limit, and with a publish. Name one or two other checkouts or installed copies of the package to compare them with this one.

```bash
node bench/calls.mjs ../svelte-realtime-0.6.0
```

On Linux with `perf` it counts the instructions of the main thread, which differ by less than one percent between runs, also on a busy machine. Elsewhere it reports CPU time. Without a folder it runs this checkout twice, to show the noise. It ends with an error if this checkout needs more than 5 percent above the first folder.

## Work of a start

Every start of a server loads `svelte-realtime/server` with everything it imports, and so does every worker thread. Name other checkouts or installed copies of the package to compare them with this one. The version of the adapter that each of them finds is part of the result.

```bash
node bench/start.mjs ../svelte-realtime-0.6.0
```

On Linux with `perf` it counts instructions, elsewhere it reports CPU time. It ends with an error if this checkout needs more than 3 percent above the first folder.

## Memory of a connected page

On a real test server, 750 pages connect, follow a shared list and join a room of 50. The result is what each of these steps adds to the heap of the server for one page, including the part of the adapter. Name other checkouts or installed copies of the package to compare them with this one.

```bash
node bench/connection-memory.mjs ../svelte-realtime-0.6.0
```

Runs differ by less than one percent. The buffers of uWebSockets.js and of the operating system are not in it. It ends with an error if this checkout needs more than 3 percent above the first folder.

## Updates to a 1,000-row list

Run the production client against a local WebSocket server. For an A/B comparison, put the other checkout's `src/` under a directory that resolves the same installed adapter and pass that directory to `--baseline`.

```bash
node bench/client-frames.mjs --scenarios crudSingle,crudBurst --rounds 7
```

Both scenarios start with 1,000 rows. The server sends one or ten updates every 16 ms for 400 ticks. Each run checks the event count, final row order and values, including untouched rows.

The Node client uses a 16 ms timer to simulate animation frames. `pathUsPerEvent` measures topic callbacks, queued work and subscriber publication in microseconds per event. It excludes network latency and WebSocket decoding. Timer scheduling can combine bursts, so check `eventsPerFrame` too. Compare the individual runs as well as the medians, since garbage collection and code warmup can affect short runs.

## Event batching (browser)

In the browser, a stream folds incoming pub/sub events into its next display value in arrival order. Cursor streams group short bursts of samples. The stream publishes the resulting value to Svelte subscribers on the next `requestAnimationFrame`. This batching is automatic.

Before its subscribe answer, a stream can hold up to 1,024 frames and 4 MiB of estimated payloads. On overflow, a loader-backed stream requests a full snapshot. An ephemeral `live.channel` resumes future events because its server stores no history.

For example, 1,000 cursors sending 20 updates per second produce 20,000 incoming updates per second. At 60 frames per second, Svelte can usually diff and render about 60 times per second while the stream still runs every merge.

After 1,024 arrivals in one frame, a microtask flushes the batch early. The [client timing guide](client-timing.md#animation-frames) covers this limit, hidden tabs and the order of local and received changes.

In Node/SSR (tests, `__directCall`, etc.), events apply synchronously - no batching overhead.

See [bench/rpc.mjs](https://github.com/lanteanio/svelte-realtime/blob/dev/bench/rpc.mjs) for the full source.

## Run the package's own tests

From a fresh clone, install both the root dependencies (`npm ci`) and the scaffold fixture (`npm ci --prefix test/fixture`) first.

```bash
npm test
```
