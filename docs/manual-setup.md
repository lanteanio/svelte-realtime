# Manual setup

Add Realtime to an existing SvelteKit app. These steps cover SvelteKit 2 and 3. If you're starting from scratch, try the [quick start](../README.md#quick-start).

Plain WebSockets need only the adapter. Follow [its WebSocket guide](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/websocket.md#quick-start-websocket) and come back here for typed calls and live stores.

## Step 1: Install everything

Run the install and native preflight commands in [Version compatibility](compatibility.md).

Continue when the last command prints `preflight OK`. On failure it names the missing prerequisite and the install or platform change to make.

**Yarn users** can follow the adapter's [package-manager table](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/native-security.md#package-managers). The scaffolder handles these steps for new Yarn apps.

1. Set `"resolutions": { "uWebSockets.js": "https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz" }` in `package.json`.
2. Set `nodeLinker: node-modules` in `.yarnrc.yml`.
3. Add `uWebSockets.js@<archive URL>` using that same archive.

`svelte-adapter-uws` runs the SvelteKit server, `svelte-realtime` provides RPC and streams, `uWebSockets.js` supplies the native HTTP/WebSocket server, and the dev-only `ws` dependency supports `npm run dev`.

## Step 2: Configure the adapter and Vite plugins

Use one adapter per app and pair it with the matching Vite plugin.
This example pairs `svelte-adapter-uws` with `svelte-adapter-uws/vite`.

It takes the place of the adapter your app uses now. Coming from `@sveltejs/adapter-node`, change the import below and run `npm uninstall @sveltejs/adapter-node`. The build still lands in `build` and starts with `node build`. `HOST`, `PORT` and `ORIGIN` keep working. Check your other settings against the adapter's [environment variables](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/environment.md) and [options](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/adapter-options.md).

The [adapter reference](https://svelte-realtime.dev/docs/ecosystem/adapter)
covers [configuration](https://svelte-realtime.dev/docs/ecosystem/adapter/config),
the [platform API](https://svelte-realtime.dev/docs/ecosystem/adapter/platform)
and [plugin contracts](https://svelte-realtime.dev/docs/ecosystem/adapter/plugins).

**SvelteKit 3** requires adapter configuration in `sveltekit({ ... })`. **SvelteKit 2.62 and later 2.x versions** also support this layout. Keep the adapter and both Vite plugins in `vite.config.ts` or `vite.config.js`.

```ts
// vite.config.ts
import adapter from 'svelte-adapter-uws';
import { sveltekit } from '@sveltejs/kit/vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ websocket: true })
    }),
    uws(),
    realtime()
  ]
});
```

To migrate, move `kit.adapter` to the top-level `adapter` option in
`sveltekit({ ... })`. Transfer the remaining settings, then remove
`svelte.config.js` or `svelte.config.ts`.

If you leave either file in place, SvelteKit 3 stops with
`config_file_unsupported`. On SvelteKit 2.62 and later 2.x versions,
passing options to `sveltekit()` makes it warn and ignore that file.

**SvelteKit 2 before 2.62** requires the two-file layout below. You can keep it on later 2.x versions too. Set the adapter in `svelte.config.js` and call `sveltekit()` without arguments in `vite.config.js`.

```js
// svelte.config.js
import adapter from 'svelte-adapter-uws';
export default { kit: { adapter: adapter({ websocket: true }) } };
```

```js
// vite.config.js
import { sveltekit } from '@sveltejs/kit/vite';
import uws from 'svelte-adapter-uws/vite';
import realtime from 'svelte-realtime/vite';
import { defineConfig } from 'vite';
export default defineConfig({ plugins: [sveltekit(), uws(), realtime()] });
```

## Step 3: Create the WebSocket hooks file

Create `src/hooks.ws.js`. This local-only demo accepts every connection with a fresh identity; replace `upgrade` with verified session authentication before deployment.

```js
// src/hooks.ws.js
import { realtime } from 'svelte-realtime/server';
export const { open, close, message, unsubscribe, init, shutdown } = realtime();
export function upgrade() {
  return { id: crypto.randomUUID() };
}
```

`init` arms strict wire-subscribe authorization at startup (`open` arms each connection); `message` routes RPC and streams; `unsubscribe` and `close` release stream and connection state; `shutdown` drains in-flight work.

> **This file is required.** The Vite plugin will warn at startup if it finds live modules in `src/live/` but no `src/hooks.ws.js` (or `.ts`). Without it, WebSocket messages have nothing on the server side to route them, and all RPC calls will silently time out. TypeScript apps can [declare the connection user type once](user-types.md) for all live handlers and guards.

## Step 4: Add an in-memory counter

Create the `src/live/` directory. Every `.js` file in this directory becomes a module of callable server functions.

```js
// src/live/counter.js
// realtime-allow-public
import { live } from 'svelte-realtime/server';

let count = 0;
export const increment = live((ctx) => {
  count++;
  ctx.publish('count', 'set', count);
  return count;
});
export const counter = live.stream('count', () => count, { merge: 'set' });
```

The counter is public to every connected client, so `// realtime-allow-public` suppresses the warning about a missing `_guard` without changing access. For restricted modules, use [per-module auth](module-auth.md) instead. `live()` marks a function as callable over WebSocket. The first argument is always `ctx` (context), which contains the user data from `upgrade()`, the WebSocket connection, and a `publish` function for sending events to all subscribers.

`live.stream()` creates a reactive subscription. When a client subscribes, it gets the initial data from the function, then receives live updates whenever someone publishes to that topic.

## Step 5: Replace the home page

```svelte
<!-- src/routes/+page.svelte -->
<script>
  import { counter, increment } from '$live/counter';
  const status = counter.status;
  const error = counter.error;
  let pending = $state(false);
  let failure = $state('');
  async function increase() {
    if (pending) return;
    pending = true;
    failure = '';
    try { await increment(); }
    catch (error) { failure = error instanceof Error ? error.message : 'Please try again.'; }
    finally { pending = false; }
  }
</script>

<h1>Shared counter</h1>
<p role="status" aria-live="polite">
  {#if failure || error.current}{failure || error.current.message}
  {:else if counter.current === undefined || status.current !== 'connected'}Connecting...
  {:else}Count: {counter.current}{/if}
</p>
<button onclick={increase} disabled={status.current !== 'connected'} aria-disabled={pending}>
  Increase count by one
</button>
```

The plugin generates `$live/counter` from `src/live/counter.js`. Call
`increment` as an async RPC and read `counter` as a store. It receives
the initial count and each published update. This single-process example
runs without a database, Redis or a separate backend.

## Step 6: Start, try and stop

1. Run `npm run dev -- --host 127.0.0.1`.
2. Open the URL Vite prints (usually `http://127.0.0.1:5173`) in two tabs.
   Check that both show `Count: 0`.
3. Click **Increase count by one** in either tab. Both should show
   `Count: 1` without a refresh.
4. Refresh one tab. The count stays at 1 because the server holds it in memory.
5. Press Ctrl+C, restart the command and reload both tabs. The count
   returns to zero.

Reloading the server module also resets the counter. Before deployment,
replace the demo identity and use durable storage for any data you need
to retain.

If the button stays disabled, check the browser console and terminal. Confirm the hook exports from step 3 and both Vite plugins, then reload. Use Vite's printed URL if the port is busy. For native-addon or Node errors, rerun the preflight in step 1.

To check the production build, run `npm run build`, then `node build/index.js`. Stop the server with Ctrl+C.
