# Throttle and debounce

Use `ctx.publishThrottled()` and `ctx.publishDebounced()` to limit outgoing updates. The handler still runs for every request.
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

Each timer groups calls by topic, event and optional `data.key`. `ctx.publishThrottled` sends the first value immediately and the latest pending value at the end of the interval. `ctx.publishDebounced` restarts the timer on each call and sends the latest value after silence. Topic and event names are validated inside the call (`INVALID_TOPIC` / `INVALID_EVENT`), and any trailing-edge or debounced delivery failure is reported through operational event `publish.deferred.failed` without leaving the timer stuck.
