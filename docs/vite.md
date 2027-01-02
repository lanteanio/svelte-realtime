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

- For `live(async (ctx, text: string, count = 5) => text.length + count)`, the client can omit `count` or pass a number, and the call returns `Promise<number>`. Inline handlers infer defaults after up to 16 leading required client arguments. Give a type to a rest parameter (`...ids: any[]`) and to a default that does not hold every field you read (`{ page }: { page?: number } = {}`, `opts: any = {}`), also in JavaScript with `checkJs`. The [upgrade guide](0.6-upgrade.md#inline-rpc-parameters-without-a-type) lists which forms fail with `strict`, without it and in JavaScript.
- A stream value has the type the client reads: the rows of a [page](pagination.md), the result of `transform`, and the field a [`pipe.join`](pipes.md) adds. `.load()` keeps the page around its rows.
- A position is `any` when the types cannot tell what arrives: a `Date`, `Map` or class instance (JSON turns it into something else), a first value that holds only `null`, `[]` or `{}`, a custom pipe step, and a stream with `piiRedact`.
- Later events are not checked against the loader. If they bring more than the first value shows, annotate the loader's return type.
- In a JavaScript module a parameter without a JSDoc type can be left out.
- Enable TypeScript's `allowJs` for JSDoc inference. JavaScript without `allowJs` or a matching declaration falls back to `any`.
- If a type depends on its own generated client, add an explicit return type to the server handler.

## What a page loads

A production build gives each page the parts of the stream client it uses. Nothing has to be configured.

| Part | Who loads it |
|---|---|
| Merge kind (`crud`, `set`, `latest`, `presence`, `cursor`) | Pages with a stream, for each kind declared in the live file it comes from |
| Numbered events | The same, when a stream of the live file has `replay` or `delta`, or the file has a flag or a room with an owner |
| [Optimistic edits](optimistic-updates.md) | Pages whose code names `mutate` or `createOptimistic` |
| [Edits without a call](optimistic-updates.md) | Pages whose code names `optimistic` |
| [Options of one call](idempotency.md) | Pages whose code names `with` or `createOptimistic` of anything |
| A stream for each argument | Pages with a stream whose topic is a function, or with a room |
| `live.smooth`, `live.multiplayer` and `live.doc` | Pages that use such an export, not other pages of the same live file |
| [Further pages](pagination.md) | Pages whose code names `loadMore` |
| [Undo](undo-redo.md) | Pages whose code names `enableHistory`, `undo`, `redo`, `pauseHistory` or `resumeHistory` |
| [Page data](ssr-hydration.md) | Pages whose code names `hydrate` |
| `when()` and `rune()` | Pages whose code names `when` or `rune` |
| Updates of `.current` | Pages whose code reads `.current`, `.hasMore`, `.cursor`, `.canUndo` or `.canRedo` of anything |

- The code of a page includes its components, the modules they import and dependencies. A module loaded later brings its parts with it.
- Write the options of a stream as an object in the call, with `merge` as a string. For options from a variable, a spread or a function the build cannot tell the kind, and the page loads all of them. It also does when the live file takes `live` or `pipe` from anywhere but `svelte-realtime/server`, changes `live` or hands it to a function. The build does not see a change of `live` made in another file.
- If the server uses a merge kind that a page was built without, the stream stops: its `status` becomes `'error'`, and its `error` and the console say why. A new page shows no rows, an open one keeps those it has, so show the [`error`](error-handling.md) next to rows too, not only in their place. To ask for a reload after such a deploy, raise [`protocolVersion`](schema-evolution.md#rename-retype-or-remove-a-field). If the server numbers the events of a stream and the page was built without that, for example a page that is still open after `replay` was added, the stream goes on as it did before, without an `error`. It loads everything after a reconnect, but does not notice an event that is lost in between. The console says so once.
- Write a method by its name. A name put together at runtime (`stream['mu' + 'tate']`) works in development, but in a build the call throws an error that says so. So does a method that is named only in another bundle, for a stream one bundle of a page hands to the other. A `.current` that no code names still has the right value, but the page does not update with it, and the console says so once.
- A page that only calls functions opens the connection without the topics of the adapter's client. The first page with a stream adds them to the same connection, without the code for topics that a page subscribes itself. This needs an adapter with [`withManagedTopics()`](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/docs/client.md#rpc-only-clients). With adapter `0.6.0` a page of calls loads 0.5 KB more, and one with a stream 3.7 KB more.
- Development, Vitest, a library build (`build.lib`) and a direct import from `svelte-realtime/client` have all parts.

What Realtime and the adapter add to a page of a SvelteKit 3 app, minified and compressed with Brotli. The adapter is the one released with this version. In an app with one kind of page:

| Page | `0.5.17` | `0.6.0` | Now, at the start | Now, all files |
|---|---|---|---|---|
| Calls a function | 5.8 KB | 12.1 KB | 10.8 KB | 10.8 KB |
| Shows rows | 10.2 KB | 30.1 KB | 23.8 KB | 23.8 KB |
| Shows rows and changes them with `mutate()` | 10.2 KB | 36.1 KB | 26.5 KB | 26.5 KB |
| Imports such a list after the start | - | 1.3 KB | 1.2 KB | 26.9 KB |

A bundler shares code between pages by whole files, so a page starts with more when other pages of the app use other parts. The seven kinds here are calls, calls next to a stream, rows, rows with page data, rows with `mutate()`, a room and a smooth view. The app for `0.5.17` has the first five:

| Page, in an app with seven kinds of pages | `0.5.17` | `0.6.0` | Now, at the start |
|---|---|---|---|
| Calls a function | 12.3 KB | 19.0 KB | 18.5 KB |
| Shows rows | 12.5 KB | 38.6 KB | 32.7 KB |
| Shows rows and changes them with `mutate()` | 12.5 KB | 45.5 KB | 36.0 KB |
| Shows a `live.smooth()` view | - | 50.2 KB | 49.4 KB |

### Open the connection while the page loads

A page whose components read a stream while the server renders them opens the connection while the browser reads the HTML. That takes no code, see [the guide of the adapter](https://github.com/lanteanio/svelte-adapter-uws/blob/main/docs/client.md#the-connection-opens-while-the-page-loads) for the pages it leaves out and for `websocket.earlyConnection`. Rooms, smooth views and documents open the connection when their code has loaded, unless the page reads a stream as well. On a slow phone (150 ms to the server, 1.6 Mbit/s, TLS, a processor six times slower than a desktop) a list had its rows after 1.67 seconds. It took 2.20 with `0.6.0` and 2.04 with `0.5.17`.

A page that only calls functions opens the connection with its first call, because the server cannot see whether a visitor will make one. If each visitor does, call `configure({})` in the script of the page. The server sees that, and the HTML opens the connection:

```svelte
<script>
  import { configure } from 'svelte-realtime/client';

  configure({});
</script>
```

Put the options of the app there if it has some. With `auth` or `url` in them the client opens the connection itself, as before. The same call in `src/hooks.client.js` runs before the code of the page has arrived, but the server does not see it there.

### Load a list after the start

To show the page before the client is there, put the list into a component of its own and import that in `onMount()`: `({ default: List } = await import('./List.svelte'))`, with `let List = $state.raw()`. In an app with only that page it then starts with 1.2 KB, but the rows arrive one download later and are not in the HTML from the server. If the import fails, for example without a network, it rejects: catch that, show a button, and import again when it is pressed, which loads the list in Chromium.

## Which exports count

The plugin reads the text of each live module. It finds a declaration that is exported by a name made of letters, digits and underscores, in any of these forms:

<!-- doc-code: ambient names="live, cleanUp, sendMail, save" -->
```ts
export const nightly = live.cron('0 3 * * *', 'cleanup', cleanUp);
export const typed: ReturnType<typeof live.cron> = live.cron('0 4 * * *', 'cleanup', cleanUp);
export const loose = (live.effect(['orders'], sendMail)) as any;

const store = live(save);
export { store, store as keep };
```

- A call can have several names. A stream in a wrapper, such as `live.gate(isAdmin, feed)`, is an endpoint next to `feed` if its topic is a function; two streams cannot have the same fixed topic. A job, and a stream that is only exported again, have the first name.
- `live.public()` and `live.deprecate()` do not make a job callable. Around a value that another file or a function of your own decides, they count only as `export const name = live.deprecate(value)`. Around a choice that can be a job the build stops.
- A name that a variable cannot have, such as `delete`, is left out with a warning.
- A default export is not available through `$live`.
- Nothing calls a cron job, an effect or an outbound webhook by its name, so a missing one would not show. The build and the dev server therefore stop with an error when such a job is exported in a form that cannot be registered, for example `enabled ? live.cron(...) : null` or a default export. Export the call by itself and decide inside the handler.
- The plugin reads one file at a time and knows the calls by the name `live`. It does not see a job that a live module only passes on from another file, one that a function of your own returns, or one that is made with `live` under another name, `live['cron']`, in a class, or assigned through a pattern or a loop. Such a job never runs.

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
