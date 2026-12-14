# Benchmarks

The benchmark reports in-process RPC dispatch, copied merge kernels and non-RPC rejection.

Requests are encoded before timing; response delivery is mocked and validates correlation, success and returned data. Network, request serialization and response encoding are excluded. Dispatch is a CPU microbenchmark with one request in flight in a closed loop.

Output records the package version, Node runtime, CPU model and logical cores, platform, execution mode, command argument vector, success/error counts and non-RPC diagnostic count. Set `NODE_ENV=production` in your environment for production-mode results; other values use development mode.

From a clone of this repository, run `npm ci` and then the command below. Add `--check` for a short correctness check without throughput timings.

```bash
node bench/rpc.mjs
```

What gets measured:
- **RPC dispatch overhead**: time for `handleRpc` to parse, look up the registry, build ctx, execute, and respond - compared to calling the function directly
- **Stream merge throughput**: copied `crud`, `latest`, `set`, `presence` and `cursor` kernels over varying array sizes; excludes the live client store, subscribers and optimistic queue
- **Fast-path rejection**: how quickly non-RPC messages are identified and skipped

These kernel examples use `Map<key, index>` lookups and array copies; the CRUD and presence examples use swap-remove deletion. Their numbers describe these kernels, not end-to-end client delivery. Every rejection fixture is checked against the real dispatcher before timing, and an invalid RPC outcome fails the run instead of being counted as successful throughput.

## Event batching (browser)

In the browser, a stream folds incoming pub/sub events into its next display value in arrival order. Cursor streams group short bursts of samples. The stream publishes the resulting value to Svelte subscribers on the next `requestAnimationFrame`. This batching is automatic.

Before its subscribe answer, a stream can hold up to 1,024 frames and 4 MiB of estimated payloads. On overflow, a loader-backed stream requests a full snapshot. An ephemeral `live.channel` resumes future events because its server stores no history.

With high-frequency streams (e.g. 1000 cursors at 20 updates/sec), this reduces reactive store updates from ~20,000/sec to ~60/sec (one per frame, or in a microtask after 1,024 arrivals within one frame). All merge operations still run, but Svelte only diffs and re-renders once per batch. The [client timing guide](client-timing.md#animation-frames) describes the 1,024-arrival flush, hidden-tab behavior, and the order of local and received changes.

In Node/SSR (tests, `__directCall`, etc.), events apply synchronously - no batching overhead.

See [bench/rpc.mjs](https://github.com/lanteanio/svelte-realtime/blob/dev/bench/rpc.mjs) for the full source.

## Run the package's own tests

From a fresh clone, install both the root dependencies (`npm ci`) and the scaffold fixture (`npm ci --prefix test/fixture`) first.

```bash
npm test
```
