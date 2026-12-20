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
| RPC dispatch overhead | Compare a direct call with `handleRpc` parsing the request, looking up the handler, building `ctx`, executing the call and responding. |
| Stream merge throughput | Run copies of the `crud`, `latest`, `set`, `presence` and `cursor` kernels over varying array sizes. |
| Fast-path rejection | Measure how quickly the dispatcher identifies and skips non-RPC messages. |

The merge examples use `Map<key, index>` lookups and array copies. CRUD and presence use swap-remove deletion. Merge timings exclude the live client store, subscribers, optimistic queue and delivery to the client.

Before timing starts, the benchmark checks each rejection fixture against the real dispatcher. An invalid RPC outcome fails the run and never counts toward successful throughput.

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
