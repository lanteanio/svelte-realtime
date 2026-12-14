# Gates

Conditional stream activation. The server checks authorization first, then evaluates stacked gates from the outermost in until one denies or every gate passes. Gates also work in `live.stream` and `live.derived` loaders and in the data-stream `init` of rooms and multiplayer. On the client, `.when()` manages the subscription lifecycle. See [server gate and wrapper composition](stream-gates.md) for declaration order and supported forms.

Wrapping a stream in `live.gate`, `live.scoped`, `pipe`, or `live.breaker` preserves its `invalidateOn` reload sources, `classOfService` admission rule and `coalesceBy` delivery key; wrapped flags still seed a fresh subscription from replay when available, wrapped derived streams retain their debounce interval, and wrapped aggregates keep reducing source events.

```js
// src/live/beta.js
import { live } from 'svelte-realtime/server';

export const betaFeed = live.gate(
  (ctx) => ctx.user?.flags?.includes('beta'),
  live.stream('beta-feed', async (ctx) => db.betaFeed.latest(50), { merge: 'latest' })
);
```

```svelte
<script>
  import { betaFeed } from '$live/beta';

  import { writable } from 'svelte/store';

  const tabActive = writable(true);
  const feed = betaFeed.when(tabActive);
</script>

{#if feed.current}
  {#each feed.current as item (item.id)}
    <p>{item.title}</p>
  {/each}
{/if}
```

When the predicate returns false, the server responds with a graceful no-op (no error, no subscription). The client store holds `null`. `.when()` accepts a boolean, a Svelte store, or a getter function. When given a store, it subscribes/unsubscribes reactively as the value changes. Getter functions are evaluated once at subscribe time; for reactivity with Svelte 5 `$state`, wrap in `$derived` or pass a store.
