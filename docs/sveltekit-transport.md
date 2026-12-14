# SvelteKit transport

`realtimeTransport()` from `svelte-realtime/hooks` lets a server `load` function or form action return a caught `RpcError` or `LiveError` inside its data. In the browser, read the error's `code`, `message` and any `params` or `details`. For an `RpcError`, you can also use `instanceof RpcError` with the class from `svelte-realtime/client`.

SvelteKit runs a universal `+page.js` or `+layout.js` load again in the browser during hydration, so its return value needs no transport.

If a load throws an unexpected error, use SvelteKit's `handleError` hook to choose the fields that `+error.svelte` receives.

```js
// src/hooks.js  (NOT hooks.server.js - the shared hook is required)
import { realtimeTransport } from 'svelte-realtime/hooks';

export const transport = realtimeTransport();
```

Compose with app-defined types via the optional `extras` parameter. Your entries win on key conflicts. This example assumes your app exports a `Vector` class from `src/lib/geometry.js`.

```js
// src/hooks.js
import { realtimeTransport } from 'svelte-realtime/hooks';
import { Vector } from '#lib/geometry.js';

export const transport = realtimeTransport({
  Vector: {
    encode: (v) => v instanceof Vector && [v.x, v.y],
    decode: ([x, y]) => new Vector(x, y)
  }
});
```

Wire from `src/hooks.js`, NOT `hooks.server.js`. SvelteKit's transport primitive needs both encode (server-side) and decode (client-side hydration) visible at build time - the wrong file silently half-works (encode runs but decode never reaches the client). `RpcError`'s optional `issues` field and explicit `params`/`details` on either error survive the round-trip. Validation runs at registration: malformed extras throw immediately so misconfiguration fails fast at app boot.
