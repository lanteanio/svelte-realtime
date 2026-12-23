# Load shedding

Under sustained pressure, drop low-priority traffic before it reaches the handler.

- `live.admission(config)` registers named pressure rules. Call it in `src/hooks.ws.js` or a file that this one imports, where it is in place before the first call.
- `ctx.shed(className)` checks them in a handler.
- The `classOfService` stream option gates new subscribes automatically.

```js
// src/hooks.ws.js
import { live, PRESSURE_REASONS } from 'svelte-realtime/server';

const ACTIVE_PRESSURE_REASONS = PRESSURE_REASONS.filter((reason) => reason !== 'NONE');

live.admission({
  classes: {
    background: ACTIVE_PRESSURE_REASONS,                    // shed under any active pressure
    nonCritical: ['MEMORY'],                                  // shed only on memory pressure
    realtime: (snapshot) => snapshot.publishRate > 8000      // custom predicate
  }
});
```

```js
// src/live/browse.js
import { live, LiveError } from 'svelte-realtime/server';

// Stream gating: new subscribes shed under matching pressure
export const browseList = live.stream('browse:list', loader, {
  merge: 'crud',
  classOfService: 'background'
});

// RPC gating: per-call decision
export const expensiveSearch = live(async (ctx, query) => {
  if (ctx.shed('background')) {
    throw new LiveError('OVERLOADED', 'Server is busy, try again shortly');
  }
  return search(query);
});
```

Shedding affects new subscriptions and RPC calls. Existing subscribers
keep receiving updates.

A page whose stream is shed [asks again](reconnection.md#when-the-server-refuses-a-subscription)
until the pressure is gone, at most every 15 to 30 seconds. Each question
runs the access check and the rule, not the loader. If the pressure lasts
longer than a few seconds, `.error` shows `OVERLOADED` with
`reason: 'shed'` meanwhile.

An array rule matches when it contains `platform.pressure.reason`.
If several conditions apply, the first one in this precedence order wins.

`MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS > NONE`

The frozen `PRESSURE_REASONS` array lists the same values from least to
most severe. It defines both the runtime validation rules and the exported
`live.PressureReason` type. Use a synchronous predicate to inspect the full
pressure snapshot.

`live.admission()` checks your rules at registration. An unknown reason
throws an error prefixed with `[svelte-realtime]` at startup. Pass `null`
to clear the rules.
