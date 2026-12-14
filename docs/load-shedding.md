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

`platform.pressure.reason` is a precedence-ordered enum (`MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS > NONE`); class rules using a string-array match if the active reason is in the array. `PRESSURE_REASONS` is the frozen, least-to-most-severe contract shared by runtime validation and the exported `live.PressureReason` type. Predicate rules receive the full pressure snapshot. Existing subscribers are unaffected - shedding applies to NEW subscribes and RPC calls only.

`live.admission()` validates rules at registration; unknown reasons throw with a `[svelte-realtime]`-prefixed error so typos fail fast at boot. Pass `null` to clear.
