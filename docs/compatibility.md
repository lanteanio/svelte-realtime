# Version compatibility

Match the adapter and extensions to your Realtime release. Check the [CI support matrix](ci-support.md) for the exact versions tested together.

| `svelte-adapter-uws` | `svelte-realtime` | `svelte-adapter-uws-extensions` | Notes |
| --- | --- | --- | --- |
| `0.4.x` | `0.4.x` | `0.4.x` | Legacy. |
| `^0.5.11` | `0.5.x` | `0.5.x` | Stable. Node `>=22.0.0` required. |
| `0.6.0-next.99` | `0.6.0-next.93` | `0.6.0-next.66` | Minimum uWS adapter for current development. Node `>=22.0.0` required; Vite 8 / Rolldown development needs Node 22.12 or later. |

For uWS, choose one of the installs below. Pin the three packages together and commit the lockfile. If you skip extensions, pin just the adapter and Realtime.

npm checks peer ranges, so even one install command can resolve a combination outside this table. Published Realtime `0.6.0-next.93` requires `svelte-adapter-uws@^0.6.0-next.97`, `svelte` and `@sveltejs/kit` as peers. npm 7 and later install missing required peers by default. Only `vite` is optional in that release.

In releases after `0.6.0-next.93` all three are optional peers. An app upgrading from `next.93` should list its adapter, Svelte and SvelteKit explicitly, because npm does not install them on Realtime's behalf. The uWS peer range is `^0.6.0-next.99`, which accepts later prereleases of 0.6.0 and compatible stable releases.

Realtime has no extensions peer. Extensions declares its own adapter range. For example, npm also accepts extensions `0.6.0-next.65` with the versions in the last row because its adapter range starts at `0.6.0-next.97`.

A conflict can produce a warning or stop installation. If your app names an adapter below the peer range, npm stops with `ERESOLVE`, so upgrade the packages in one command.

Even after a successful install, compare `npm ls --all` with the table. The startup banner shows the resolved versions and protocol revision. It does not enforce this combination.

**Without extensions**

```bash
npm install --save-exact svelte-adapter-uws@0.6.0-next.99 svelte-realtime@0.6.0-next.93
```

**With extensions**

```bash
npm install --save-exact svelte-adapter-uws@0.6.0-next.99 svelte-adapter-uws-extensions@0.6.0-next.66 svelte-realtime@0.6.0-next.93
```

The adapter brings its native addon. If you installed uWebSockets.js directly for 0.5, run `npm uninstall uWebSockets.js` after the upgrade. Install `ws` for development, then check the dependency tree and run the native preflight.

If your environment blocks GitHub archives, use the [ws adapter](#adapter-startup-checks) from the coordinated release.

```bash
npm install -D ws
npm ls --all
npm exec -- svelte-adapter-uws-preflight
```

**pnpm 11 and 12** can report `ERR_PNPM_EXOTIC_SUBDEP` if the adapter uses an upstream Git or archive URL. Keep the default `blockExoticSubdeps` policy. Remove only the adapter's optional transitive copy in the root `pnpm-workspace.yaml`.

```yaml
overrides:
  "svelte-adapter-uws>uWebSockets.js": "-"
```

In the `package.json` of the app, not the one of the workspace root, add `uWebSockets.js` as a direct production dependency. `pnpm deploy` copies only what the app itself declares. Use the upstream archive URL for the version your adapter requires. Then run `pnpm install` and `pnpm exec svelte-adapter-uws-preflight`.

You need both changes. A direct dependency alone leaves the blocked transitive URL in the graph. Setting `blockExoticSubdeps: false` allows transitive URLs across the entire workspace.

Follow the [0.6 upgrade guide](0.6-upgrade.md#installation) for source edits and verification in adapter, extensions and Realtime order.

## Platform requirements

- The client works in current Chromium, Firefox and WebKit browsers.
- The scaffolder and SvelteKit 3 require Node 22.17+ on 22.x or Node 24+. SvelteKit 2 also works.
- The pinned native server needs Node 22+ and a binary for your OS and architecture. Run the preflight above before building. It checks the addon, Node, OS, architecture and libc.
- Use glibc 2.38+ on Linux. musl distributions such as Alpine cannot run this addon.

## Svelte versions

Svelte 4 and 5 both work. See the [Svelte 4 profile](svelte-support.md) for exact versions and executable checks. Every store caches `.current`. Reading it in a Svelte 5 reaction subscribes automatically.

These features use runes and require Svelte 5. On older versions, the Vite build names the `$live` module, the feature and the version it needs.

- `live.doc`
- `live.smooth`
- `live.multiplayer` with presence, cursors, an owner or a field surface (Svelte 5.7+)
- Enumerable `live.room` declarations with a `rooms()` lobby view

## Adapter startup checks

The 0.6 development build supports three individually optional adapter peers. Install your WebSocket provider and use its matching Vite plugin. You can have several providers installed. Realtime uses the same provider for the browser, the server and lazy plugins.

| Provider | SvelteKit adapter name | Vite import |
| --- | --- | --- |
| `svelte-adapter-uws` | `adapter-uws` | `svelte-adapter-uws/vite` |
| `svelte-adapter-ws` | `adapter-ws` | `svelte-adapter-ws/vite` |
| `svelte-adapter-bunserve` | `adapter-bunserve` | `svelte-adapter-bunserve/vite` |

If you rename the adapter in a wrapper, use `adapter-node` or `adapter-static`, or omit the adapter, the provider's Vite plugin selects the WebSocket server.

Without the plugin, these setups default to `svelte-adapter-uws`, which you must install explicitly. HTTP and static builds still need a WebSocket server at runtime.

Use only one provider plugin. The build stops if two are present or if a plugin conflicts with a recognized adapter name. Before SvelteKit 2.62, add the plugin for ws or Bunserve so Vite can select it before SvelteKit reports the name.

Use the coordinated 0.6 builds. The ws and Bunserve adapters need their new platform and plugin entry points. Only uWS needs the native preflight.

With multiple providers installed, TypeScript uses your `App.Platform` declaration or the `adapter` field on `Register` in `svelte-realtime/server`. For example, set `adapter: 'svelte-adapter-ws'`.

A standalone typecheck reads these declarations independently of Vite and environment variables. If you use uWS, add the following to `src/app.d.ts` to keep its subscriber sockets, cluster bus method signatures and any `Platform.redis` augmentation.

```ts
import 'svelte-realtime/server';

declare module 'svelte-realtime/server' {
	interface Register { adapter: 'svelte-adapter-uws' }
}
```

Without either hint, stick to operations shared by all providers. These type hints leave the build selection unchanged. For example, when routing JSON messages to the uWS cursor and presence plugins, select `adapter: 'svelte-adapter-uws'` as shown on `onJsonMessage`. Otherwise the socket could be a Bunserve socket, whose `cork()` returns a different type.

`realtime().init({ platform })` checks for worker methods available since `svelte-adapter-uws` `0.6.0-next.99`. The standard adapter needs no extra setup. For `PLATFORM_ACTIVATION_FAILED`, verify the version and each member named in the error.

For an alternate adapter, build a declaration with `definePlatformContract` from `svelte-adapter-uws/platform-contract` and pass it to `realtime({ platformContract })`.

- Always declare worker-level `publish` and `send`.
- For strict subscriptions, include `authorizeWireSubscribe`.
- If you configure delivery authorization, include `authorizeDelivery`.

An invalid declaration raises `INVALID_PLATFORM_CONTRACT`. Setting `authorizeWireSubscribe: false` alone leaves the standard platform contract in place.

## Deprecated names

A deprecated name keeps working until the next major version. This does not cover prereleases (`-next`): names can change between them.

This promise starts with stable 0.6.0. While the version starts with 0, the next major version is 1.0.
