# Load shedding

Under sustained pressure, drop low-priority traffic before it reaches the handler.

- `live.admission(config)` registers named pressure rules.
- `ctx.shed(className)` checks them in a handler.
- The `classOfService` stream option gates new subscribes automatically.

```js
import { live, LiveError, PRESSURE_REASONS } from 'svelte-realtime/server';

const ACTIVE_PRESSURE_REASONS = PRESSURE_REASONS.filter((reason) => reason !== 'NONE');

// Register classes once at startup
live.admission({
  classes: {
    background: ACTIVE_PRESSURE_REASONS,                    // shed under any active pressure
    nonCritical: ['MEMORY'],                                  // shed only on memory pressure
    realtime: (snapshot) => snapshot.publishRate > 8000      // custom predicate
  }
});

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
