# First run

Run the [example scaffold](../README.md#quick-start) in a new directory. The CLI checks the native addon and builds the application before it prints the development command.

## Choose a template

Run `npx svelte-realtime@0.6.0-next.93 my-app` in a terminal to answer prompts. In CI or with piped input, pass the project name and `--template minimal`, `--template example` or `--template demo`. Missing arguments stop the command with an example.

The CLI checks Node, OS, architecture and Linux libc before fetching a template or creating a directory. Svelte, SvelteKit, Vite and the adapters are optional npm peers, so `npx` can do these checks first. Your app still needs the framework and one active adapter.

With pnpm 10 or later the CLI writes two settings before installing, to `package.json` on pnpm 10 and to `pnpm-workspace.yaml` from pnpm 11. They allow the uWS adapter's native check and install the pinned native archive directly. If the install fails, fix the reported issue in the new project and run `pnpm install`, `pnpm exec svelte-adapter-uws-preflight` and `pnpm run build`.

The scaffold installs [compatible versions](compatibility.md), writes the Vite config for `sv`, checks the native addon and builds the app before printing `Verified`. The example contains a counter. The demo uses a [pinned revision](releasing.md#demo-template-provenance) verified before installation or build.

Run `node build` after a build to start the production server on port 3000. Set `PORT` to use another port. In a new project `npm run preview` runs the same command, because `vite preview` serves the pages but not the WebSocket. The generated README lists these commands.

## Example output

```text
Checking Node, OS, architecture, libc, and uWebSockets.js
preflight OK - Node, platform/libc, and the pinned native addon are ready.
Building the production app
Production build verified
Verified. cd my-app && npm run dev
First browser connection (expected until authentication is replaced):
[SR-ONBOARD-001] Scaffold authentication is still permissive: Every connection receives a random UUID. Replace upgrade() in src/hooks.ws.ts and delete SCAFFOLD_PLACEHOLDER before deployment.
```

The authentication warning is expected until you replace the example identity. Before deploying, authenticate the connection in `upgrade()` in `src/hooks.ws.ts` and remove `SCAFFOLD_PLACEHOLDER`. If native preflight or the production build fails, fix the reported error before starting the server.
