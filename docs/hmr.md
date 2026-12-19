# Server-Side HMR

Changes to files in `src/live/` are hot-reloaded on the server without restarting `npm run dev`. When you save a file, the plugin:

1. Invalidates the changed module in Vite's server module graph
2. Clears all server-side registrations (RPC handlers, guards, cron jobs, derived streams, effects, aggregates)
3. Re-imports the registry module so every `__register*` call runs with the updated handler functions

This applies to all handler types - `live()`, `live.stream()`, `live.cron()`, `live.derived()`, `live.effect()`, `live.aggregate()`, `live.room()`, `guard()`, and everything else. Adding or deleting files in `src/live/` also triggers a full re-registration.

**Open pages:** a page that imports the module through `$live` receives the new client code without a reload and keeps the key it passed to `identify(...)` on a [multiplayer](multiplayer.md) export. Saving a module that no page imports, such as one with only cron jobs, leaves open pages as they are. A `*.shared.js` or `*.shared.ts` file updates like any other Vite module, and also registers the handlers again when one of them imports it.

**Error recovery:** if the edited file has a syntax error, the previous handlers are restored so the server keeps working. Fix the error and save again.

**Active subscriptions:** after a handler change the dev server closes the open WebSocket connections. Clients reconnect on their own within a few seconds, and their streams keep the last data on screen until they have [subscribed again](reconnection.md) to the updated handlers.

**Cron jobs:** old intervals are cleared and restarted with the updated schedule and handler.
