# Vite plugin options

Import from `svelte-realtime/vite`.

```js
import realtime from 'svelte-realtime/vite';

export default {
  plugins: [sveltekit(), uws(), realtime({ dir: 'src/live' })]
};
```

| Option | Default | Description |
|---|---|---|
| `dir` | `'src/live'` | Directory containing live modules |
| `typedImports` | `true` | Generate `.d.ts` for typed `$live/` imports |
| `devtools` | `true` | Enable the in-browser DevTools overlay in dev mode |
| `offline` | `undefined` (automatic) | Include the [offline queue](offline-queue.md) when Vite detects offline configuration or cannot rule it out. Use `true` for generated configuration. With `false`, the browser build omits the queue and rejects `configure({ offline })`. |
| `crdt.reconcileIntervalMs` | `30000` | Background reconciliation interval in milliseconds for generated document channels; `0` disables it; finite intervals cap at `2147483647` |

## Generated imports

The plugin resolves `$live/chat` to `src/live/chat.js`, generates client stubs, supports nested paths such as `$live/rooms/lobby` and watches files in development.

With `typedImports`, RPC and stream types come from the server module. Generated declarations omit `ctx`, preserve inferred returns and aliases, and use the schema's input type for validated calls.

- Enable TypeScript's `allowJs` for JSDoc inference. JavaScript without `allowJs` or a matching declaration falls back to `any`.
- If a type depends on its own generated client, add an explicit return type to the server handler.

## Generate types before checking the app

Create `scripts/generate-live.mjs`.

`import { generateTypes } from 'svelte-realtime/vite'; generateTypes();`

Run this from your project root, for example in the package's `check` script.

```bash
node scripts/generate-live.mjs && svelte-kit sync && svelte-check --tsconfig ./tsconfig.json
```

`generateTypes({ root, dir })` refreshes `$types.d.ts` synchronously without a production build or running server modules. Defaults are the working directory and `src/live`.

The function does not load Vite configuration. Pass the plugin's `dir` for a custom location and include the generated file in your TypeScript configuration.

Repeated calls reflect additions, edits and removals, leave unchanged output alone and report filesystem failures. If the live directory is missing, the warning prints its resolved path. Check `root` and `dir`.
