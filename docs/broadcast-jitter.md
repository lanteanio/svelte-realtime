# Stagger broadcast delivery

A read-only notice can trigger thousands of retries. A feature flag change can re-render every screen, and a data change can make everyone refetch at once. Pass `{ jitterMs }` to spread out the work.

```js
// One event; each client waits a random 0-5s before its handler runs.
ctx.publish('route:i95', 'reroute', detour, { jitterMs: 5000 });
```

The server sends the delay window in a single frame. **Each client chooses its own delay** in `[0, jitterMs)` before calling its handler. In the example, even 50,000 clients can spread their reactions over five seconds.

The server fans out the broadcast as usual and keeps no per-subscriber timers.

- Each client queues later frames for the same stream behind the delayed frame, preserving arrival order.
- The server accepts a window of 0 to 60,000 ms. The client clamps the value to the same range.
- In a cluster, the bus forwards the window to every worker.

Reserve jitter for occasional control events. A positive `jitterMs` takes the direct publish path and bypasses replay capture and publish coalescing.

On a `replay: true` stream such an event is not stored. A page that is offline at that moment never gets it: when the page comes back, the buffer says that nothing was missed. `ctx.publishThrottled` and `ctx.publishDebounced` have the same effect, and in development a warning says so once per topic. For a change that every page has to see, publish without `jitterMs` or leave `replay: true` off the stream.
