# Throttle and debounce

Use `ctx.publishThrottled()` and `ctx.publishDebounced()` to limit outgoing updates. The handler still runs for every request. Every [worker](clustering.md#what-each-worker-keeps-for-itself) has its own timers.
<!-- doc-code: ambient names="live" -->
```js
export const updatePosition = live(async (ctx, x, y) => {
  // Send the first position immediately and the latest pending position after 50 ms.
  ctx.publishThrottled('cursors', 'update', { key: ctx.user.id, x, y }, 50);
});

export const saveSearch = live(async (ctx, query) => {
  // Wait for 300 ms of silence before publishing.
  ctx.publishDebounced('search:' + ctx.user.id, 'set', { query }, 300);
});
```

Each timer groups calls by topic, event and optional `data.key`. `ctx.publishThrottled` sends at most one value per interval and key. The first goes out immediately. Values that follow wait for the end of the interval, which sends the latest one and starts the next interval. `ctx.publishDebounced` restarts the timer on each call and sends the latest value after silence. The delay is a number of milliseconds from 0 to 2147483647; anything else throws `INVALID_ARG`. Topic and event names are validated inside the call (`INVALID_TOPIC` / `INVALID_EVENT`), and any trailing-edge or debounced delivery failure is reported through operational event `publish.deferred.failed` without leaving the timer stuck.

A [graceful stop](graceful-shutdown.md) sends values that are still waiting. A crash loses them.
