# Locked Svelte 4 support

The [Svelte 4 fixture](https://github.com/lanteanio/svelte-realtime/blob/dev/test/fixtures/svelte4/package.json) tests this
checkout as an installed package. The fixture manifest pins the framework
and tools. Its [lockfile](https://github.com/lanteanio/svelte-realtime/blob/dev/test/fixtures/svelte4/package-lock.json) records
the resolved dependencies. For Svelte 5 rune support, see
[version compatibility](compatibility.md).

Use the Node version from the fixture's
[.nvmrc](https://github.com/lanteanio/svelte-realtime/blob/dev/test/fixtures/svelte4/.nvmrc).
On Linux use a distribution with glibc 2.38 or newer, such as Debian 13 or
Ubuntu 24.04. Debian 12 and Alpine cannot load the native addon.

Run these commands from the repository root.

~~~sh
cd test/fixtures/svelte4
npm ci --install-links
npm exec -- svelte-adapter-uws-preflight
npm exec -- playwright install --with-deps chromium
npm run build
npm run check
npm run stores
npm run smoke
~~~

`npm ci --install-links` packages the local checkout. Build before checking
types so the Vite plugin can generate the `$live` declarations. The store
check exercises subscriptions, hydration, mapping, cached current reads and
the rune alias. The browser check starts the production server on a free
loopback port, checks SSR, RPC and updates across two tabs and a reload, then
stops the server. Its demo identity is for local testing only.

When changing dependencies, run
`npm install --package-lock-only --install-links --ignore-scripts` in the
fixture and repeat the checks above. Run `npm run check:svelte-support` from
the repository root to verify the fixture lock, packed checkout metadata and
CI commands. The check also detects tracked build output, installed
dependencies and generated fixture declarations.
