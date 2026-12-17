# Version compatibility

Match the adapter and extensions to your Realtime release. Check the [CI support matrix](ci-support.md) for the exact versions tested together.

| `svelte-adapter-uws` | `svelte-realtime` | `svelte-adapter-uws-extensions` | Notes |
| --- | --- | --- | --- |
| `0.4.x` | `0.4.x` | `0.4.x` | Legacy. |
| `^0.5.11` | `0.5.x` | `0.5.x` | Stable. Node `>=22.0.0` required. |
| `0.6.0-next.99` | `0.6.0-next.93` | `0.6.0-next.66` | Minimum uWS adapter for current development. Node `>=22.0.0` required; Vite 8 / Rolldown development needs Node 22.12 or later. |

For uWS, choose one of the installs below. Pin the three packages together and commit the lockfile. If you skip extensions, pin just the adapter and Realtime.

npm checks peer ranges, so even one install command can resolve a combination outside this table. Published Realtime `0.6.0-next.93` requires `svelte-adapter-uws@^0.6.0-next.97`, `svelte` and `@sveltejs/kit` as peers. npm 7 and later install missing required peers by default. Only `vite` is optional in that release.

Starting with the next release, all three become optional peers. An app upgrading from `next.93` should list its adapter, Svelte and SvelteKit explicitly. npm will no longer install them on Realtime's behalf. The uWS peer range moves to `^0.6.0-next.99`, which accepts later prereleases of 0.6.0 and compatible stable releases.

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

For either setup, install the matching native addon from upstream and `ws` for development, then check the dependency tree and native runtime. Keep the upstream dependency when upgrading from 0.5. If your environment cannot fetch GitHub archives, use the [ws adapter](#adapter-startup-checks) with its coordinated release.

```bash
npm install https://github.com/uNetworking/uWebSockets.js/archive/refs/tags/v20.69.0.tar.gz
npm install -D ws
npm ls --all
npm exec -- svelte-adapter-uws-preflight
```

**pnpm 11 and 12.** If the adapter depends on an upstream Git or archive URL, pnpm can stop with `ERR_PNPM_EXOTIC_SUBDEP`. Keep the default `blockExoticSubdeps` policy and remove only the adapter's optional transitive copy in the root `pnpm-workspace.yaml`.

```yaml
overrides:
  "svelte-adapter-uws>uWebSockets.js": "-"
```

Add the matching upstream archive URL as the application's direct production dependency named `uWebSockets.js` in `package.json`. Use the version required by your adapter. Run `pnpm install` and `pnpm exec svelte-adapter-uws-preflight`. A direct dependency alone leaves the blocked transitive URL in the graph. Projects that already set `blockExoticSubdeps: false` allow transitive URLs for the entire workspace.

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

A renamed adapter wrapper, a separate HTTP adapter such as `adapter-node` or `adapter-static`, and an omitted adapter all leave the WebSocket choice to the provider's Vite plugin. Without that plugin Realtime uses `svelte-adapter-uws` by default, so install it explicitly. An HTTP or static build still needs a WebSocket server at runtime. Two provider plugins or a plugin that conflicts with a recognized adapter name stop the build. With SvelteKit before 2.62, add the provider plugin so Vite can select ws or Bunserve before SvelteKit reports the name.

Use the coordinated 0.6 builds. The ws and Bunserve adapters need their new platform and plugin entry points. Run the uWS native preflight only for uWS. With multiple packages installed, TypeScript uses your `App.Platform` declaration or an explicit `adapter` field such as `adapter: 'svelte-adapter-ws'` on `Register` in `svelte-realtime/server`. With neither hint, use the common operations. These type hints do not change the build selection.

`realtime().init({ platform })` checks the worker methods supplied by `svelte-adapter-uws` starting with `0.6.0-next.99`. The standard adapter needs no extra configuration. If startup reports `PLATFORM_ACTIVATION_FAILED`, check the installed adapter version and each member listed in the error.

For an alternate adapter, pass its declaration as `realtime({ platformContract })`. Build it with `definePlatformContract` from `svelte-adapter-uws/platform-contract`. Declare worker-level `publish` and `send`, plus `authorizeWireSubscribe` for strict subscriptions and `authorizeDelivery` when configuring delivery authorization. Realtime rejects an invalid declaration with `INVALID_PLATFORM_CONTRACT`. Setting `authorizeWireSubscribe: false` alone still selects the standard platform contract.

## Deprecated names

A deprecated name keeps working until the next major version. This does not cover prereleases (`-next`): names can change between them.

This promise starts with stable 0.6.0. While the version starts with 0, the next major version is 1.0.
