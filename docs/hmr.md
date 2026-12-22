# Server-Side HMR

Keep `npm run dev` running as you edit `src/live/`. Saving, adding or
deleting a live module makes the Vite plugin register all handlers again.

## What changes in the browser

Pages that import the edited module through `$live` get updated client
code without a page reload. A [multiplayer](multiplayer.md) export keeps
the key passed to `identify(...)`. Saving a module no page imports, such
as one containing only cron jobs, leaves those pages alone.

When the dev server closes open WebSockets after a handler change,
clients reconnect automatically within a few seconds. Streams keep
their last data on screen until they have [subscribed again](reconnection.md)
to the new handlers.

An open `live.derived()` stream with
[dynamic sources](derived-streams.md#dynamic-derived-streams) moves to the
new handlers without subscribing again. It computes its value once after each
save, so an edited function shows its result at once.

Vite updates `*.shared.js` and `*.shared.ts` like other modules. If a
handler imports the shared file, the plugin also registers the handlers
again.

## What changes on the server

1. Vite invalidates the edited module in its server module graph.
2. The plugin saves the current registrations and clears the server
   registry. Incoming RPCs and loads wait during the reload.
3. The plugin imports the registry again to run the `__register*` calls
   with the updated handlers. Cron timers restart with the new schedules
   and handlers.

This covers `live()`, `live.stream()`, `live.cron()`, `live.derived()`,
`live.effect()`, `live.aggregate()`, `live.room()`, `guard()` and every
other handler type.

If a syntax error prevents the reload, the plugin restores the previous
handlers so the server can keep serving requests. Fix the error and save
the file again. If you save another file in the meantime, a handler of the
broken file that was not called since its last good save answers
`INTERNAL_ERROR` until the file is fixed.
