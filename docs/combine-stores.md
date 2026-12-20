# Combine stores

Compose multiple stream stores into a single derived store. When any source updates, the combining function re-runs.

```svelte
<script>
  import { combine } from 'svelte-realtime/client';
  import { orders, inventory } from '$live/dashboard';

  const dashboard = combine(orders, inventory, (o, i) => ({
    pendingOrders: o?.filter(x => x.status === 'pending').length ?? 0,
    lowStock: i?.filter(x => x.qty < 10) ?? []
  }));
</script>

<p>Pending: {dashboard.current.pendingOrders}</p>
```

`combine()` has typed overloads for two to six stores and a variadic fallback for more inputs.

When the combined store has no subscribers, reading `.current` uses cached values for realtime inputs. For each ordinary Svelte input it briefly subscribes to get the latest value. This can run that store's start and stop callbacks.
