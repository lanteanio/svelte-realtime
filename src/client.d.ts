/// <reference path="./optional-adapters.d.ts" />
import type { ErrorMetadata, ErrorJsonValue } from './shared/error-metadata.js';
export type { ErrorMetadata, ErrorJsonValue } from './shared/error-metadata.js';
import type { Readable } from 'svelte/store';
type ConnectionRevocation = import('svelte-adapter-uws/client').ConnectionRevocation
	| import('svelte-adapter-ws/client').ConnectionRevocation
	| import('svelte-adapter-bunserve/client').ConnectionRevocation;
type WSEvent = import('svelte-adapter-uws/client').WSEvent
	| import('svelte-adapter-ws/client').WSEvent
	| import('svelte-adapter-bunserve/client').WSEvent;

/** Maximum number of in-flight optimistic mutations per stream. */
export const MAX_OPTIMISTIC_QUEUE_DEPTH: number;

/**
 * Count and log a failed invariant. Throws in tests and returns in production.
 * Use a stable category and keep sensitive data out of the logged context.
 */
export function assert(cond: boolean, category: string, context?: Record<string, unknown>): void;

/** Live assertion counts keyed by category. */
export function getAssertionCounters(): Map<string, number>;

/** A store with a cached value, reactive when read in a Svelte 5 reaction. */
export interface CurrentReadable<T> extends Readable<T> {
	readonly current: T;
}

/**
 * A store that always holds `undefined`. Use as a fallback for conditional
 * streams so you don't need to import `readable` from `svelte/store`:
 *
 * ```svelte
 * import { todos, empty } from '$live/todos';
 * const items = $derived(user ? todos(orgId) : empty);
 * ```
 */
export const empty: CurrentReadable<undefined>;

/**
 * Typed error for RPC failures.
 * Contains a `code` field for programmatic handling.
 */
export class RpcError extends Error {
	/** Source-English fallback. Resolve code and params for localized display. */
	message: string;
	readonly params?: ErrorMetadata['params'];
	readonly details?: ErrorJsonValue;
	/** Milliseconds the server asked the caller to wait before retrying. */
	readonly retryAfter?: number;
	/**
	 * For `OVERLOADED`: the RPC admission limit that refused the call, or why a
	 * stream was refused (`shed` by `classOfService`, `topic_limit`).
	 */
	readonly reason?: 'concurrency_limit' | 'queue_full' | 'shed' | 'topic_limit';
	/** For `OVERLOADED` from RPC admission: where the limit sits; `client` is `rpc.maxPending`. */
	readonly scope?: 'connection' | 'route' | 'global' | 'client';
	/** For `PROTOCOL_MISMATCH`: the server's compatibility range and mismatch classification. */
	readonly protocol?: {
		readonly code: 'PROTOCOL_MISMATCH';
		readonly reason: 'missing' | 'invalid' | 'too-old' | 'too-new';
		readonly server: { readonly current: number; readonly minimum: number };
		readonly client: number | null;
		readonly action?: 'notify' | 'reject';
	};
	code: string;
	/** Structured validation issues (present when code === 'VALIDATION'). */
	issues?: Array<{ path: string[]; message: string }>;
	constructor(code: string, message?: string, metadata?: ErrorMetadata);
}

type RpcOverloadEntries<T> = T extends {
	(...args: infer P1): infer R1; (...args: infer P2): infer R2;
	(...args: infer P3): infer R3; (...args: infer P4): infer R4;
	(...args: infer P5): infer R5; (...args: infer P6): infer R6;
	(...args: infer P7): infer R7; (...args: infer P8): infer R8;
	(...args: infer P9): infer R9; (...args: infer P10): infer R10;
	(...args: infer P11): infer R11; (...args: infer P12): infer R12;
} ? [
	[P1, R1], [P2, R2], [P3, R3], [P4, R4],
	[P5, R5], [P6, R6], [P7, R7], [P8, R8],
	[P9, R9], [P10, R10], [P11, R11], [P12, R12]
] : never;
type RpcLastSignature<T> = T extends (...args: infer A) => infer R ? (...args: A) => R : never;
type RpcVoidEntry<S> = S extends [infer P extends any[], any] ? (...args: P) => void : never;
type RpcVoidCallable<Fn extends (...args: any[]) => Promise<any>, Args extends any[] = Parameters<Fn>> =
	[0] extends [1 & Fn] ? (...args: Args) => void :
	RpcLastSignature<Fn> extends Fn ? (...args: Args) => void :
	RpcOverloadEntries<Fn> extends infer O extends [any, any, any, any, any, any, any, any, any, any, any, any]
		? [O[0], O[11]] extends [O[11], O[0]] ? (...args: Args) => void :
			RpcVoidEntry<O[0]> & RpcVoidEntry<O[1]> & RpcVoidEntry<O[2]> & RpcVoidEntry<O[3]>
			& RpcVoidEntry<O[4]> & RpcVoidEntry<O[5]> & RpcVoidEntry<O[6]> & RpcVoidEntry<O[7]>
			& RpcVoidEntry<O[8]> & RpcVoidEntry<O[9]> & RpcVoidEntry<O[10]> & RpcVoidEntry<O[11]>
		: (...args: Args) => void;
type RpcOptimisticStore = { mutate: (asyncOp: () => Promise<any>, change: any) => Promise<any> };
type RpcOptimisticChange<Args extends any[]> = ((current: any, args: Args) => any) | { event: string; data: any };
type RpcOptimisticDirectEntry<S> = S extends [infer P extends any[], infer R]
	? (store: RpcOptimisticStore, callArgs: P, optimisticChange: RpcOptimisticChange<P>) => Promise<Awaited<R>>
	: never;
type RpcOptimisticArgsUnion<O extends [any, any, any, any, any, any, any, any, any, any, any, any]> =
	O[number] extends infer S ? (S extends [infer P extends any[], any] ? P : never) : never;
type RpcOptimisticHelper<
	Fn extends (...args: any[]) => Promise<any>,
	Args extends any[] = Parameters<Fn>,
	Result = Awaited<ReturnType<Fn>>
> = [0] extends [1 & Fn]
	? {
		(store: RpcOptimisticStore, callArgs: Args, optimisticChange: RpcOptimisticChange<Args>): Promise<Result>;
		(store: RpcOptimisticStore, optimisticChange: RpcOptimisticChange<Args>): (...callArgs: Args) => Promise<Result>;
	}
	: RpcLastSignature<Fn> extends Fn
		? {
			(store: RpcOptimisticStore, callArgs: Args, optimisticChange: RpcOptimisticChange<Args>): Promise<Result>;
			(store: RpcOptimisticStore, optimisticChange: RpcOptimisticChange<Args>): (...callArgs: Args) => Promise<Result>;
		}
		: RpcOverloadEntries<Fn> extends infer O extends [any, any, any, any, any, any, any, any, any, any, any, any]
			? [O[0], O[11]] extends [O[11], O[0]]
				? {
					(store: RpcOptimisticStore, callArgs: Args, optimisticChange: RpcOptimisticChange<Args>): Promise<Result>;
					(store: RpcOptimisticStore, optimisticChange: RpcOptimisticChange<Args>): (...callArgs: Args) => Promise<Result>;
				}
				: RpcOptimisticDirectEntry<O[0]> & RpcOptimisticDirectEntry<O[1]> & RpcOptimisticDirectEntry<O[2]> & RpcOptimisticDirectEntry<O[3]>
					& RpcOptimisticDirectEntry<O[4]> & RpcOptimisticDirectEntry<O[5]> & RpcOptimisticDirectEntry<O[6]> & RpcOptimisticDirectEntry<O[7]>
					& RpcOptimisticDirectEntry<O[8]> & RpcOptimisticDirectEntry<O[9]> & RpcOptimisticDirectEntry<O[10]> & RpcOptimisticDirectEntry<O[11]>
					& ((store: RpcOptimisticStore, optimisticChange: RpcOptimisticChange<RpcOptimisticArgsUnion<O>>) => Fn)
			: {
				(store: RpcOptimisticStore, callArgs: Args, optimisticChange: RpcOptimisticChange<Args>): Promise<Result>;
				(store: RpcOptimisticStore, optimisticChange: RpcOptimisticChange<Args>): (...callArgs: Args) => Promise<Result>;
			};

/**
 * Helper methods attached to a generated RPC callable on the client.
 * Matches the runtime stub created by `__rpc()`.
 */
export interface RpcClientHelpers<
	Fn extends (...args: any[]) => Promise<any> = (...args: any[]) => Promise<any>
> {
	/** Bypass deduplication - always send a fresh request. */
	fresh: Fn;
	/**
	 * Attach per-call options. Returns a callable bound to those options.
	 *
	 * - `idempotencyKey` is forwarded in the wire envelope; the server-side
	 *   handler must be wrapped with `live.idempotent({...})` for the key
	 *   to take effect. Calls with the same key and the same arguments
	 *   share one request within a microtask, apart from calls without a
	 *   key. Use a new key for each operation: the server refuses a key
	 *   that comes with other arguments with `IDEMPOTENCY_KEY_REUSED`.
	 * - `timeout` overrides the global RPC timeout (default 30s) for this
	 *   call only. Use for known-slow queries; the call waits up to
	 *   `timeout` ms before rejecting with `RpcError('TIMEOUT', ...)`.
	 *   Callers that share a request each wait for their own time. Per-call `timeout` is ignored inside `batch(fn)` - the
	 *   batch-level timer governs all collected calls there. The server
	 *   keeps its own budget: declare a slow function with
	 *   `live(fn, { timeout })`, which sets both ends.
	 *
	 * Calling `.with({})` (or omitting both options) returns the base
	 * callable unchanged.
	 *
	 * @example
	 * ```js
	 * // Idempotent retry: make the key once per order, outside the click handler.
	 * // A second click or a retry has to send the same key.
	 * const draft = { key: crypto.randomUUID(), order: { sku: 'A-1', quantity: 1 } };
	 * const submit = () => createOrder.with({ idempotencyKey: draft.key })(draft.order);
	 *
	 * // Slow query, on the server: both ends wait up to 2 minutes
	 * export const generateReport = live(runReport, { timeout: 120_000 });
	 *
	 * // Wait up to 10 seconds for this one call. The server's budget stays.
	 * const report = await generateReport.with({ timeout: 10_000 })(params);
	 *
	 * // Both at once
	 * await charge.with({ idempotencyKey: crypto.randomUUID(), timeout: 90_000 })(payload);
	 * ```
	 */
	with: (opts: { idempotencyKey?: string; timeout?: number }) => Fn;
	/**
	 * Bind this RPC to a stream store as an optimistic mutation. Two
	 * call shapes:
	 *
	 * - **Direct**: `rpc.createOptimistic(store, callArgs, change)` runs
	 *   immediately and returns the asyncOp's result Promise. Equivalent
	 *   to `store.mutate(() => rpc(...callArgs), wrapped)` where `wrapped`
	 *   forwards `callArgs` into a `(current, args)` callback so users
	 *   don't have to capture them in a closure at the call site.
	 * - **Curried**: `rpc.createOptimistic(store, change)` returns a
	 *   `(...callArgs) => Promise` callable bound to that store +
	 *   change. Useful when one optimistic-update setup applies to many
	 *   call sites with different args.
	 *
	 * @example
	 * ```js
	 * import { sendMessage, messages } from '$live/chat';
	 *
	 * // Direct form - one-shot
	 * await sendMessage.createOptimistic(
	 *   messages,
	 *   [{ id: crypto.randomUUID(), text: 'Hello!' }],
	 *   (current, [message]) => [...current, message]
	 * );
	 *
	 * // Curried form - bind once, call many times
	 * const optimisticSend = sendMessage.createOptimistic(
	 *   messages,
	 *   (current, [message]) => [...current, message]
	 * );
	 * await optimisticSend({ id: crypto.randomUUID(), text: 'Hi' });
	 * await optimisticSend({ id: crypto.randomUUID(), text: 'There' });
	 * ```
	 */
	createOptimistic: RpcOptimisticHelper<Fn>;
	/**
	 * Send a fire-and-forget RPC. Returns `void` synchronously - no Promise,
	 * no pending entry, no timeout, no devtools-pending. The wire frame is
	 * `{rpc, args}` with no `id` field; the server runs the full handler
	 * chain but does not write a response. Errors are silently dropped on
	 * the wire.
	 *
	 * Pair with `live.volatile(fn)` server-side. Use for high-frequency
	 * one-way RPCs - cursor moves, drag updates, telemetry beacons, heartbeats.
	 *
	 * Safety:
	 * - Offline: silent no-op (no offline queue).
	 * - Backpressure: dropped when `conn.bufferedAmount` exceeds the
	 *   configured `volatileBackpressureBytes` (default 4 MB);
	 *   `__devtools.volatileDropped` ticks.
	 * - Inside `batch()`: throws in dev, no-op in prod.
	 *
	 * @example
	 * ```js
	 * import { moveCursor } from '$live/cursors';
	 * moveCursor.fireAndForget('board-1', { x, y });
	 * ```
	 */
	fireAndForget: RpcVoidCallable<Fn>;
	/**
	 * Send a RELIABLE no-reply RPC. Same `{rpc, args}` no-`id` wire frame as
	 * `fireAndForget`, but with NO drop tiers: not dropped while offline (the
	 * frame queues and flushes FIFO on reconnect) and not dropped under WS
	 * backpressure. For one-way sends whose payloads are precious rather than
	 * lossy-by-contract (a CRDT document update is the canonical case).
	 *
	 * Pair with `live.volatile(fn)` server-side. Inside `batch()`: throws in
	 * dev, no-op in prod (one-way sends bypass batching by design).
	 */
	send: RpcVoidCallable<Fn>;
}

/** A generated RPC callable (possibly overloaded) together with its client helper methods. */
export type RpcClient<Fn extends (...args: any[]) => Promise<any>> = Fn & RpcClientHelpers<Fn>;

/** Typed client handle for a single-signature RPC callable and its helper methods. */
export type RpcClientHandle<Args extends any[] = any[], Result = any> =
	RpcClient<(...args: Args) => Promise<Result>>;

/**
 * Create a callable RPC function for a given path.
 * Used by generated client stubs - not called directly by users.
 *
 * @param path - RPC path (e.g. `'chat/sendMessage'`)
 * @returns An async function that sends the RPC and returns the result
 *
 * @internal
 */
export function __rpc(path: string, defaults?: { timeout?: number }): RpcClientHandle<any[], any>;

/**
 * A reactive stream store with live update merging, optimistic updates,
 * SSR hydration, and cursor-based pagination.
 */
export interface StreamStore<T = any> extends CurrentReadable<T> {
	/**
	 * Reactive store holding the current error, or null when healthy.
	 * Errors never replace the data store value.
	 *
	 * Carries typed `code` for subscribe-denials surfaced by the
	 * adapter's `denials` store: `'UNAUTHENTICATED'`, `'FORBIDDEN'`,
	 * `'INVALID_TOPIC'`, `'RATE_LIMITED'`, or any custom string the
	 * server's `subscribe` hook returned. RPC failures (timeouts,
	 * connection drops, server-side `LiveError` throws) carry their
	 * own canonical codes (`TIMEOUT`, `DISCONNECTED`, etc.) on the
	 * same store.
	 *
	 * @example
	 * ```svelte
	 * <script>
	 *   import { auditFeed } from '$live/audit';
	 *   import { errorText } from '#lib/error-text.js';
	 *
	 *   let { data } = $props();
	 *   const feed = $derived(auditFeed(data.orgId));
	 *   const err = $derived(feed.error.current);
	 * </script>
	 *
	 * {#if feed.current !== undefined && !err}
	 *   <p>{feed.current.length} audit entries</p>
	 * {:else if err?.code === 'UNAUTHENTICATED'}
	 *   <p>Please sign in to view audit history.</p>
	 * {:else if err?.code === 'FORBIDDEN'}
	 *   <p>You don't have access to this organization's audit log.</p>
	 * {:else if err?.code === 'RATE_LIMITED'}
	 *   <p>Too many requests. Please wait a moment.</p>
	 * {:else if err}
	 *   <p>Audit feed unavailable: {errorText(err)}</p>
	 * {/if}
	 * ```
	 */
	readonly error: CurrentReadable<RpcError | null>;
	/** Reactive store holding the connection status: 'loading', 'connected', 'reconnecting', or 'error'. */
	readonly status: CurrentReadable<'loading' | 'connected' | 'reconnecting' | 'error'>;
	/** Delayed attach indicator. False during SSR; observing it does not attach the stream. */
	readonly pending: CurrentReadable<boolean>;
	/**
	 * The per-subscription attach lifecycle, distinct from `status` (a health
	 * projection): `initialized -> attaching -> attached -> detached | failed`.
	 * `attaching` covers every in-flight subscribe (first attach, reconnect,
	 * resume); `attached` means the server confirmed the subscription;
	 * `detached` means the WS handles are released (explicit `detach()` or the
	 * resume-grace release); `failed` holds until a retry re-enters
	 * `attaching`.
	 */
	readonly phase: CurrentReadable<'initialized' | 'attaching' | 'attached' | 'detached' | 'failed'>;
	/**
	 * Explicitly attach the subscription; resolves once the server confirmed
	 * it (`attached`). Rejects on failure or with `CANCELLED` when detached
	 * while waiting. Holds a retain so the stream stays attached with no UI subscriber, and the
	 * auto-reattach machinery re-attaches it across outages. The
	 * "don't publish until fully attached" pattern: `await store.attach()`
	 * before issuing the RPC that publishes - delivery is then guaranteed
	 * rather than racing the subscribe. Idempotent.
	 */
	attach(): Promise<void>;
	/**
	 * Explicitly detach: release the `attach()` retain and, when no other
	 * subscriber remains, tear the subscription down immediately (no
	 * resume-grace retention), resting in the `detached` phase. With live UI
	 * subscribers the stream stays attached on their behalf. A later
	 * `subscribe()`/`attach()` re-attaches from scratch.
	 */
	detach(): void;
	/** Apply a local update. Rollback preserves later server updates on crud, latest, set, presence, and cursor streams. */
	optimistic(event: string, data: any): () => void;
	/**
	 * Apply an optimistic update + run an async operation with auto-rollback.
	 * The optimistic change is computed first (a change that throws rejects
	 * with no call made), then asyncOp is called, so the request it sends is
	 * on the wire before any subscriber sees the change; the change then
	 * shows synchronously, before `mutate` returns.
	 * Store subscribers must not throw. One that throws is reported through
	 * `reportError` and does not fail the mutate, which settles as its call
	 * did; Svelte's stores stop notifying after a subscriber throws, so the
	 * page's stores stay stale until it reloads.
	 * On success, returns the asyncOp's result and the change stays in place.
	 * The server's confirming event with the same key replaces it, so make the
	 * id of a new row once, before the call, and send it in the RPC arguments.
	 * A function change runs again after server events and must not create ids.
	 * On failure, the optimistic change is rolled back and the rejection
	 * propagates to the caller.
	 *
	 * Two patterns for the optimistic change:
	 *
	 * 1. Event-based (uses the stream's merge strategy):
	 *    `{ event: 'created', data: { id, title: 'X' } }`
	 *
	 * 2. Free-form mutator (bypasses merge strategy; full control):
	 *    `(current) => current.filter(t => t.id !== 'foo')`
	 *    The mutator receives a copy of the current value. It can mutate
	 *    and return undefined, OR return a new value.
	 *
	 * @example
	 * ```js
	 * // Event-based: the server keeps the id, and its `created` event replaces the placeholder.
	 * const row = { id: crypto.randomUUID(), title: 'Buy milk' };
	 * const todo = await todos.mutate(
	 *   () => createTodo(row),
	 *   { event: 'created', data: row }
	 * );
	 * ```
	 *
	 * @example
	 * ```js
	 * // Free-form: arbitrary local change with auto-rollback.
	 * await todos.mutate(
	 *   () => removeTodo('foo'),
	 *   (current) => current.filter(t => t.id !== 'foo')
	 * );
	 * ```
	 *
	 * Replay-safety: snapshot/restore. Concurrent optimistic mutations or
	 * interleaved server events on the same stream can lose state on
	 * rollback. The typical client-generated-UUID pattern with `crud` merge
	 * works correctly because the server event REPLACES the placeholder via
	 * key match, so no rollback conflict arises in practice.
	 *
	 * Snapshot is shallow (slice for arrays). Top-level shape changes
	 * (push, pop, filter, splice) are rolled back cleanly; in-place
	 * mutations of individual items (e.g. `draft[0].name = 'x'`) are NOT,
	 * because the snapshot array and the draft array share item references.
	 * Replace rows rather than edit them in place: an in-place edit also
	 * changes the server state the change replays over, and is not undone
	 * when the call fails or the change throws. To change an item field,
	 * replace the whole item:
	 * `draft[i] = { ...draft[i], name: 'x' }`.
	 */
	mutate<R>(
		asyncOp: () => Promise<R> | R,
		optimisticChange:
			| { event: string; data: any }
			| ((current: Exclude<T, undefined>) => any)
	): Promise<R>;
	/**
	 * Stream-side counterpart to `rpc.createOptimistic`. Equivalent to
	 * calling `rpc.createOptimistic(this, callArgs, change)`. Reads more
	 * naturally when the call site is stream-focused and the RPC is the
	 * variable being passed in.
	 *
	 * @example
	 * ```js
	 * import { sendMessage, messages } from '$live/chat';
	 *
	 * await messages.createOptimistic(
	 *   sendMessage,
	 *   [{ id: crypto.randomUUID(), text: 'Hello!' }],
	 *   (current, [message]) => [...current, message]
	 * );
	 * ```
	 */
	createOptimistic(
		rpc: { createOptimistic: Function },
		callArgs: any[],
		optimisticChange:
			| ((current: Exclude<T, undefined>, args: any[]) => any)
			| { event: string; data: any }
	): Promise<any>;
	/** Pre-populate with SSR data to avoid loading spinners. */
	hydrate<D extends T>(initialData: D): StreamStore<0 extends (1 & D) ? Exclude<T, undefined> : undefined extends D ? T : Exclude<T, undefined>>;
	/** Load the next page of data (cursor-based pagination). */
	loadMore(...extraArgs: any[]): Promise<boolean>;
	/** Whether more pages are available for loading. */
	readonly hasMore: boolean;
	/** Opaque server cursor for the next page, or null when none was supplied. */
	readonly cursor: any;
	/** Enable undo/redo on the client. The history is kept in this tab and also holds live events from other users. During SSR history methods do nothing and both controls stay disabled. */
	enableHistory(maxSize?: number): void;
	/** Show the state before the last change, which may be a live event from another user. Changes only this tab and sends nothing to the server. */
	undo(): void;
	/** Show the state after the last undone change. Changes only this tab and sends nothing to the server. */
	redo(): void;
	/** Whether there are entries to undo. */
	readonly canUndo: boolean;
	/** Whether there are entries to redo. */
	readonly canRedo: boolean;
	/** Pause history recording. Events still apply but no snapshots are saved. */
	pauseHistory(): void;
	/** Resume history recording. Records current state as a snapshot. */
	resumeHistory(): void;
	/** Return a wrapper store that only activates when `condition` is truthy. Accepts a boolean, a Svelte store, or a getter function. Getter functions are evaluated once at subscribe time; for reactivity, pass a store. */
	when(condition: boolean | Readable<any> | (() => any)): CurrentReadable<T | undefined>;
	/** Compatible alias of this store; prefer reading `.current` directly. */
	rune(): this;
	/**
	 * Project each item of the stream's array through `fn`. Returns a mapped
	 * store with the same `{ subscribe, rune, map }` shape as the source,
	 * so it composes with `$`-prefix auto-subscription, with `.current`
	 * for Svelte 5 fine-grained reactivity, and chains via further `.map()`.
	 *
	 * Semantics match the documented `(stream.current ?? []).map(fn)` pattern:
	 * a null or undefined source emits `[]`; an array source emits
	 * `source.map(fn)`; a non-array source emits `[]` after a dev-mode
	 * console.warn (set-merge streams and paginated wrappers are not
	 * arrays at the top level - users should `.map()` over the array
	 * field themselves).
	 *
	 * Avoids the `$derived(() => ...)` trap: the value is a store, not a
	 * function reference, so no rune-helper confusion is possible.
	 *
	 * @example
	 * ```svelte
	 * <script>
	 *   import { todos } from '$live/todos';
	 *   const titles = todos.map(t => t.title);
	 * </script>
	 *
	 * {#each titles.current as title}<li>{title}</li>{/each}
	 * ```
	 */
	map<U>(fn: (item: [NonNullable<T>] extends [never] ? any : NonNullable<T> extends readonly (infer Item)[] ? Item : any) => U): MappedStore<U>;
}

/**
 * The return value of `StreamStore.map(fn)`. Composes the same way as the
 * source: subscribe via `$` auto-subscription, project further via `.map`,
 * or read reactively in Svelte 5 via `.current`.
 */
export interface MappedStore<U> extends CurrentReadable<U[]> {
	/** Compatible alias of this store. */
	rune(): this;
	/** Chain another projection. Same composability as `StreamStore.map`. */
	map<V>(fn: (item: U) => V): MappedStore<V>;
}

/**
 * Create a reactive stream store for a given path.
 * Used by generated client stubs - not called directly by users.
 *
 * The store value is:
 * - `undefined` while loading
 * - The initial data once loaded
 * - Automatically updated with live pub/sub events
 *
 * Errors never replace the store value. On failure, the last known data
 * is preserved and the error is available via the `.error` store.
 *
 * @param path - Stream path (e.g. `'chat/messages'`)
 * @param options - Merge strategy and options
 *
 * @internal
 */
export function __stream(
	path: string,
	options?: {
		timeout?: number;
		merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor';
		key?: string;
		/** `crud` only: the row field whose newer value wins (see the server's `rowVersion`). */
		rowVersion?: string;
		prepend?: boolean;
		max?: number;
		replay?: boolean;
		/** Attach indicator delay in integer milliseconds. Default 100; 0 is immediate. */
		pendingDelay?: number;
	},
	isDynamic?: false
): StreamStore;

export function __stream(
	path: string,
	options: {
		timeout?: number;
		merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor';
		key?: string;
		/** `crud` only: the row field whose newer value wins (see the server's `rowVersion`). */
		rowVersion?: string;
		prepend?: boolean;
		max?: number;
		replay?: boolean;
		/** Attach indicator delay in integer milliseconds. Default 100; 0 is immediate. */
		pendingDelay?: number;
	} | undefined,
	isDynamic: true
): (...args: any[]) => StreamStore;

/**
 * Build the reserved field-surface members of a generated `live.multiplayer()`
 * namespace: the empty `typing` / `locks` / `selections` / `reactions` views
 * and the no-op `setTyping` / `acquireLock` / `releaseLock` / `setSelection` /
 * `react` methods. The codegen spreads the result into the namespace object and
 * adds the live `data` / `presence` / `cursors` / `status` / `move` /
 * `reportViewport` members on top.
 *
 * @internal
 */
export function __mpFields(): Record<string, any>;

/** @internal Validate a generated cursor RPC on a namespace without a room view. */
export function __bindCursorRpc<T extends (...args: any[]) => any>(rpc: T, kind: 'move' | 'reportViewport', topicArgs?: number): T;

/**
 * Group multiple RPC calls into a single WebSocket frame.
 * All calls are sent together. Each settles when its own answer arrives, and
 * the returned promise after the last one.
 *
 * @param fn - Function that returns an array of RPC call promises
 * @param options - Optional: `{ sequential: true }` to run in order on the server
 * @returns Array of results in the same order as the calls
 *
 * @example
 * ```js
 * import { batch } from 'svelte-realtime/client';
 * import { addTodo, assignUser } from '$live/boards';
 *
 * const [todo, user] = await batch(() => [
 *   addTodo('Buy milk'),
 *   assignUser(todoId, userId)
 * ]);
 * ```
 */
export function batch<T extends Promise<any>[]>(
	fn: () => [...T],
	options?: { sequential?: boolean }
): Promise<{ [K in keyof T]: Awaited<T[K]> }>;

/**
 * First-class reactive-stream primitive for Svelte 5 fine-grained reactivity:
 * wrap any store-shaped source (an object with `subscribe`, or a bare
 * subscribe function) into a `{ readonly current }` handle backed by Svelte's
 * `createSubscriber` protocol - only the `$derived` / template expressions
 * that actually READ `.current` re-evaluate when the source updates, and the
 * upstream subscription starts on first read and stops when the last
 * reader's effect tears down. A realtime store is returned unchanged.
 * Foreign sources require Svelte 5 and use fromStore semantics, including a
 * temporary subscription for reads outside a reaction.
 *
 * @example
 * ```svelte
 * <script>
 *   import { createReactiveStream } from 'svelte-realtime/client';
 *   import { writable } from 'svelte/store';
 *   const count = writable(0);
 *   const value = createReactiveStream(count);
 * </script>
 * <p>{value.current}</p>
 * ```
 */
export function createReactiveStream<T = any>(
	source: { subscribe: (fn: (value: T) => void) => () => void } | ((fn: (value: T) => void) => () => void)
): { readonly current: T };

/**
 * Create a callable binary RPC function for a given path.
 * Sends the first argument as raw binary and remaining args as JSON in a header.
 * Used by generated client stubs for `live.binary()` exports.
 *
 * @param path - RPC path (e.g. `'upload/avatar'`)
 * @returns A function that sends binary data over WebSocket
 *
 * @internal
 */
export function __binaryRpc(path: string, defaults?: { timeout?: number }): (buffer: ArrayBuffer | ArrayBufferView, ...args: any[]) => Promise<any>;

/**
 * Progress event payload emitted by `UploadHandle.on('progress', ...)`.
 */
export interface UploadProgress {
	/** Bytes sent so far. */
	sent: number;
	/** Total bytes if known (Blob/Buffer); undefined for ReadableStream. */
	total: number | undefined;
	/** 0..1 if total known; undefined otherwise. */
	percent: number | undefined;
	/** Chunks sent so far. */
	chunks: number;
	/** Smoothed throughput over the last ~1s, in bytes/sec. */
	bytesPerSec: number;
}

/**
 * Handle returned by an upload call. Thenable (`await handle`), event
 * emitter (`handle.on(...)`), and abortable (`handle.cancel()`).
 *
 * Promise-shaped: `await handle` resolves with the server's return value
 * or rejects with `RpcError`. Codes seen at this layer:
 *   - `CANCELLED`            - caller cancelled (or AbortSignal aborted)
 *   - `DISCONNECTED`         - the connection dropped mid-upload
 *   - `CONNECTION_CLOSED`    - the connection closed for good, before or during the upload
 *   - `SOURCE_ERROR`         - the source iterator threw
 *   - `INVALID_REQUEST`      - the upload arguments could not be JSON-encoded (nothing is sent)
 *   - `PAYLOAD_TOO_LARGE`    - the encoded arguments exceed 65535 bytes or leave chunk 0 no room
 *                              under the server's frame size (nothing is sent); the server also
 *                              answers with it for an upload over `maxSize`
 *   - any other code from the server (`NOT_FOUND`, `FORBIDDEN`, ...)
 */
export interface UploadHandle<T = any> extends Promise<T> {
	/** Bytes sent so far. */
	readonly sent: number;
	/** Total bytes if known (Blob/Buffer); undefined for ReadableStream. */
	readonly total: number | undefined;
	/** Chunks sent so far. */
	readonly chunks: number;
	/** 0..1 if total known; undefined otherwise. */
	readonly progress: number | undefined;
	/** Smoothed throughput over the last ~1s, in bytes/sec. */
	readonly bytesPerSec: number;
	/** Numeric streamId (uint32 client-assigned). */
	readonly streamId: number;
	/** 8-char hex matching server-side `ctx.upload.id`. */
	readonly streamIdHex: string;

	/**
	 * Subscribe to a handle event. Returns an unsubscribe function.
	 */
	on(event: 'progress', cb: (payload: UploadProgress) => void): () => void;
	on(event: 'complete', cb: (result: T) => void): () => void;
	on(event: 'error', cb: (err: RpcError) => void): () => void;
	on(event: 'cancel', cb: (reason: string | undefined) => void): () => void;

	/**
	 * Cancel the upload. Sends a control frame to the server (best-effort)
	 * and rejects the promise with `RpcError('CANCELLED')`. Idempotent.
	 *
	 * Compose with `AbortController`:
	 *   `ac.signal.addEventListener('abort', () => handle.cancel())`
	 */
	cancel(reason?: string): void;
}

/**
 * Create a callable upload function for a given path. The returned function
 * takes `(source, ...args)` and returns an `UploadHandle`.
 *
 * Source types: `Blob` / `File` / `ArrayBuffer` / any `ArrayBufferView` /
 * `ReadableStream<Uint8Array>`. Args are forwarded positionally to the
 * server-side `live.upload(handler)` after `ctx`.
 *
 * Used by generated client stubs for `live.upload()` exports.
 *
 * @param path - RPC path (e.g. `'uploads/avatar'`)
 *
 * @internal
 */
export function __upload<T = any>(path: string, defaults?: { timeout?: number }): (
	source: Blob | ArrayBuffer | ArrayBufferView | ReadableStream<Uint8Array>,
	...args: any[]
) => UploadHandle<T>;

/**
 * An entry in the offline mutation queue.
 */
export interface OfflineEntry {
	path: string;
	args: any[];
	queuedAt: number;
	resolve: Function;
	reject: Function;
	/** The call's place in the queue, unique per call. A copy whose `resolve` is not a function (a JSON copy has none) is matched to its call by this and `idempotencyKey` together. */
	readonly seq?: number;
	/** The idempotency key the call replays under. */
	readonly idempotencyKey?: string;
	/** When the call was first sent, if its answer never came back. It may have run. */
	readonly sentAt?: number;
}

/**
 * Configure client-side connection hooks.
 *
 * @example
 * ```js
 * import { configure } from 'svelte-realtime/client';
 *
 * configure({
 *   onConnect() { console.log('Connected'); },
 *   onDisconnect() { console.log('Disconnected'); }
 * });
 * ```
 */
export function configure(config: {
	/** Upload framing and backpressure, in bytes. */
	upload?: {
		/** Maximum wire frame size. Defaults to the adapter's maxPayloadLength (12 KiB until discovered) and cannot exceed it. */
		frameSize?: number;
		/** Pause sending above this many buffered bytes. Defaults to 4 MiB. */
		highWaterMark?: number;
		/** Resume sending at or below this many buffered bytes. Defaults to 1 MiB. */
		lowWaterMark?: number;
		/** @deprecated Use frameSize. This alias has the same units and default. */
		chunkSize?: number;
	};
	/**
	 * Full WebSocket URL to connect to. Enables cross-origin and native app usage
	 * (Svelte Native, React Native, standalone clients). When set, the default
	 * same-origin URL is bypassed entirely. Ignored, with a warning in
	 * development, once the connection has closed for good.
	 * @example 'wss://my-app.com/ws'
	 */
	url?: string;
	/**
	 * Run an HTTP preflight before each WebSocket upgrade so cookies set by the
	 * server's `authenticate` hook ride a normal HTTP response (not a 101 Switching
	 * Protocols frame). Required behind Cloudflare Tunnel and other strict edge
	 * proxies that silently drop `Set-Cookie` on WebSocket upgrades.
	 *
	 * Pass `true` to use the default `/__ws/auth` path, or a string to override it
	 * (must match the adapter's `websocket.authPath` option).
	 *
	 * Requires `svelte-adapter-uws` >= 0.4.12 and an `authenticate` export in
	 * `src/hooks.ws.{js,ts}`. Ignored, with a warning in development, once the
	 * connection has closed for good.
	 *
	 * @default false
	 * @example configure({ auth: true })
	 */
	auth?: boolean | string;
	/** Called when the WebSocket connection opens: the first time after `configure()`, once a hidden tab is shown, and on every reconnect, also in a hidden tab. */
	onConnect?(): void;
	/** Called when the WebSocket connection closes. */
	onDisconnect?(): void;
	/** Default RPC timeout in ms; per-call `.with({ timeout })` overrides. @default 30000 */
	timeout?: number;
	rpc?: {
		/**
		 * Calls (RPC, binary and batched calls) the connection may have
		 * awaiting a response. A call past it rejects at once with
		 * `RpcError('OVERLOADED')`, `reason: 'concurrency_limit'`,
		 * `scope: 'client'`, and is not sent. Stream subscribes, uploads and
		 * the offline queue do not count. 0 disables the cap.
		 * @default 256
		 */
		maxPending?: number;
	};
	/**
	 * Stream resume-grace window in ms. When the last subscriber of a stream
	 * unsubs, the WS subscription is released immediately but the data model
	 * (currentValue, seq, version, cursor) is kept for this long. A new
	 * subscribe within the window sends the retained sequence and version.
	 * An active replay buffer supplies covered events. Without a buffer,
	 * a stream can use fromSeq. The loader supplies a fresh snapshot if needed. Covers
	 * pause/resume UIs and browser back/forward navigation. Set to 0 to
	 * disable the grace window.
	 * @default 60000
	 */
	resumeGraceMs?: number;
	/**
	 * Maximum connection-downtime for which a still-subscribed stream trusts
	 * its retained replay cursor across a reconnect. A brief socket bounce
	 * sends the retained sequence for recovery from the active replay buffer
	 * or, on a stream without one, fromSeq. After a longer outage - a backgrounded tab, a device
	 * sleep, a tunnel drop - the stream drops the cursor and takes a full
	 * rehydrate, since the server may have pruned data by time in a way the seq
	 * alone does not reveal. Set to 0 to always rehydrate on reconnect.
	 * A new subscribe within `resumeGraceMs` is bound by it too: once the cursor
	 * is older than this, the retained rows stay visible while a full snapshot
	 * loads. Raise both options to gap-fill after a longer pause.
	 * @default 60000
	 */
	resumeMaxCursorAgeMs?: number;
	/**
	 * Opt-in protocol/contract version, an integer the app bumps only on a
	 * BREAKING wire/contract change. Declare it identically here and in
	 * `realtime({ protocolVersion })` on the server (one shared constant). The
	 * client advertises it once on connect; a server running a higher version
	 * replies with a one-shot notice that surfaces the `health` store as
	 * `'outdated'` and logs a dev console warning, so a long-lived client running
	 * a stale bundle after a breaking deploy knows to reload. Omit to leave the
	 * signal off.
	 */
	protocolVersion?: number;
	/**
	 * `WS.bufferedAmount` threshold (in bytes) at which `.fireAndForget()`
	 * sends are dropped silently and `__devtools.volatileDropped` ticks.
	 * Sized for 120Hz cursor + drag traffic; raise it if your app
	 * legitimately bursts above 4 MB of in-flight volatile traffic,
	 * lower it on mobile-constrained targets where the OS send buffer
	 * is tighter.
	 * @default 4_194_304 (4 MB)
	 */
	volatileBackpressureBytes?: number;
	/**
	 * Enable the dev-mode publish-rate hint: a one-shot console warning logged
	 * when an inbound stream's frame rate crosses the high-frequency threshold,
	 * suggesting `coalesceBy` / `volatile`. Set `false` to silence it.
	 * Production builds strip the hint entirely, so this flag only has an effect
	 * in development.
	 * @default true
	 */
	publishRateHint?: boolean;
	/** Offline mutation queue configuration. */
	offline?: {
		/** Enable queuing RPCs when disconnected. */
		queue?: boolean;
		/** Maximum queue size before oldest entries are dropped, rounded down, to at least 1; a falsy value, or one that does not convert to a number, counts as unset. @default 100 */
		maxQueue?: number;
		/** Drop queued mutations older than this (ms) at replay time. @default 0 (no age limit) */
		maxAge?: number;
		/** Persisted mutation retention in milliseconds. Positive and finite; default seven days. */
		retentionMs?: number;
		/** Replay strategy on reconnect: 'sequential' (default), 'concurrent' (10-at-a-time), or a synchronous function that gets copies of the queued calls (oldest first; changing one changes no queued call) and returns the ones to replay, in order: the entries it got, or copies of them (one that keeps the entry's `resolve`, or a JSON copy, matched by `seq` and `idempotencyKey`), whose `path` and `args` (taken as JSON when it returns; a copy whose args cannot be taken as JSON drops its call, STALE with the error as the cause, unless the answer also holds a sendable copy of it) are replayed under the queued call's idempotency key. A call it leaves out, or answers with `null` for, rejects with STALE (`onReplayError` is called); an `undefined` item reads as a forgotten `return` and is warned about, its call left out like any other. A function that throws, returns a promise, returns no array, or returns items other than `null` none of which is a queued call decides nothing, and the queue replays as it is. A queued call whose stored args cannot be serialized (a custom store's, or one an earlier version stored with a BigInt or a cycle) is dropped as STALE before the function sees the rest. To refuse calls, use `beforeReplay`. 'batch' is accepted as an alias for 'concurrent'. Like the other offline hooks, a function sees each call's arguments as the JSON copy taken when it was queued. */
		replay?: 'sequential' | 'concurrent' | 'batch' | ((queue: OfflineEntry[]) => Array<OfflineEntry | null>);
		/** Filter function called before replaying each queued call. Return a falsy value to drop it (a filter that returns nothing drops every call). A filter that throws drops the call too (STALE, with its error as the cause), and so does one that returns a promise: it must answer synchronously. Both warn in development. `call.args` is the JSON copy taken when the call was queued (a `Date` arrives as its ISO string), here and in `onReplayError` and `onConflict`. `call.sentAt` is there only if the call was sent before and no answer came back, so that it may have run. */
		beforeReplay?(call: { path: string; args: any[]; queuedAt: number; sentAt?: number }): boolean;
		/** Called for a queued call the queue gives up on: a replay that failed (also one a CONFLICT resolution drops), or a call dropped as STALE or QUEUE_FULL, also one that expired while the page was closed. Also called, without giving up, each time a temporary refusal (`IDEMPOTENCY_IN_PROGRESS`, `IDEMPOTENCY_CAPACITY`, `OVERLOADED` from admission, or `RATE_LIMITED` or `UNAVAILABLE` with `retryAfter`) sets a call aside because its wait (the refusal's `retryAfter`, or a backoff doubling from one second up to five minutes) would hold the queue past 30 seconds in all: it stays queued and replays once that wait has passed. The same goes for a call whose stored copy can be neither updated nor deleted (`OFFLINE_STORE_FAILED`), and for an `UNAUTHENTICATED` refusal when the queue has a `persistKey`: the call waits until the page loads again, or until `resumeOnline()` after `simulateOffline()`, so ask for the sign-in here. A later success of that call raises no event here; its pending caller, if any, resolves, and `offlineCheckpoint()` shows it. Not called for a call a lost connection cut off (it stays queued), or one rejected because the connection closed for good (its promise reports that). While this hook reports a QUEUE_FULL drop, each call it makes can push out another queued call: a restored one is reported in turn (one report per restored call at most), and one whose caller holds its promise is only rejected, so the hook cannot keep the queue evicting. An observer: an error it throws is ignored. */
		onReplayError?(call: { path: string; args: any[]; queuedAt: number; sentAt?: number }, error: any): void;
		/**
		 * Durable persistence: queued mutations survive a page reload. `true`
		 * uses IndexedDB in a browser (an in-memory fallback under SSR/node);
		 * pass a custom `OfflineStore` to own the storage. Every persisted
		 * mutation is guaranteed an idempotency key (synthesized when the call
		 * supplied none), so a handler wrapped in `live.idempotent` can answer
		 * a replay after reload with its original result instead of applying
		 * the mutation twice. If it no longer knows whether the mutation ran,
		 * it refuses the replay with IDEMPOTENCY_KEY_EXPIRED. Tabs sharing a durable queue use Web Locks when
		 * available. A peer can return its result via BroadcastChannel. If a
		 * stored call disappears without a known outcome, its caller rejects
		 * with OFFLINE_OUTCOME_UNKNOWN. Persistence failures
		 * degrade to in-memory, with a warning in development. Only a call whose
		 * stored copy can be neither updated nor deleted waits, and `onReplayError`
		 * reports it with OFFLINE_STORE_FAILED: sent now, the next page would send
		 * it again.
		 * @default false
		 */
		persist?: boolean | OfflineStore;
		/**
		 * Opaque account scope for the persisted queue. Changing it or the store
		 * rejects former callers with OFFLINE_SCOPE_CHANGED, retains their stored
		 * rows, and restores the new scope before storing new calls.
		 * @default 'default'
		 */
		persistKey?: string;
		/**
		 * What a REPLAYED mutation does when the server rejects it with
		 * `LiveError('CONFLICT')` (the canonical "server state moved under
		 * this write" code): `'server-win'` (default) drops it (the server
		 * state stands), `'lww'` re-issues it once (the local write wins by
		 * being applied last), `'custom'` asks `onConflict`. One retry ever;
		 * a second CONFLICT drops. CRDT documents never enter this path -
		 * merging is their own semantics.
		 * @default 'server-win'
		 */
		conflictResolution?: 'lww' | 'server-win' | 'custom';
		/**
		 * Conflict hook. Under `'custom'`: return an args array to re-issue
		 * the call once with merged args (taken as JSON; an array that cannot
		 * be serialized drops the call), anything else to drop. Under
		 * `'server-win'`: a pure notification (return value ignored).
		 * Required when `conflictResolution` is `'custom'`.
		 */
		onConflict?(call: { path: string; args: any[]; queuedAt: number; sentAt?: number }, error: any): any;
	};
}): void;

/**
 * The durable-offline-queue storage contract (`offline.persist`). Async
 * key-value with prefix scans; `createIndexedDbStore()` (browser default) and
 * `createMemoryStore()` implement it, and tests inject fakes through it.
 */
export interface OfflineStore {
	/**
	 * Every entry whose key starts with `prefix`, key-sorted. Rejects when the
	 * entries could not be read (an answer that is not an array counts the
	 * same). When the queue itself cannot be read, the queue stores nothing for
	 * the rest of the page rather than write over rows it could not see; when
	 * only the upload checkpoint cannot be read, the checkpoint is left alone
	 * for the page. Entries under a key the queue did not write are ignored.
	 */
	getAll(prefix: string): Promise<Array<{ key: string; value: any }>>;
	/** Optional keys-only scan. Implement with get to restore around unreadable rows. */
	keys?(prefix: string): Promise<string[]>;
	/** Optional single-value read. Rejects if the value cannot be read. */
	get?(key: string): Promise<any>;
	/**
	 * Resolves once the value is stored and rejects when it could not be. A
	 * queued mutation whose write rejected exists only in memory, so a
	 * connection closed for good rejects it instead of keeping it for a later
	 * page load.
	 */
	put(key: string, value: any): Promise<void>;
	/**
	 * Atomically read the current value and delete only when its expiry is <= now.
	 * Expiry is the earlier of finite expiresAt and queuedAt + retentionMs; absent
	 * expiresAt falls back to queuedAt + seven days. Rows with neither timestamp never expire automatically.
	 * Return true only after deletion commits, false when absent or not expired;
	 * reject when the read/deletion cannot be confirmed. Required when a custom
	 * store permits concurrent external writers; legacy delete assumes exclusive use.
	 */
	deleteExpired?(key: string, options: { now: number; retentionMs: number }): Promise<boolean>;
	delete(key: string): Promise<void>;
	clear(prefix: string): Promise<void>;
}

/**
 * The IndexedDB `OfflineStore` (database `svelte-realtime`, lazy open). `put`
 * resolves once its transaction commits and rejects when the database cannot
 * open or the transaction aborts (a write past its five-second budget is
 * aborted, and one already committing settles as stored); `delete` and `clear` also settle only once
 * their transaction has committed or failed, and swallow a failure; `getAll`
 * rejects when a read fails or the database cannot open. Optional keys/get isolate unreadable rows.
 */
export function createIndexedDbStore(): OfflineStore;
/**
 * The in-memory `OfflineStore` (SSR / node / test fallback). Nothing it holds
 * outlives the page, so mutations queued with it count as not stored.
 */
export function createMemoryStore(): OfflineStore;

/**
 * Live count of queued offline mutations waiting to be sent - the consumer
 * surface for "N pending edits" indicators. Enqueue, drops and the restore
 * move it; a replay takes its calls out of the count before it sends them
 * (`uploading` is true meanwhile), and puts back the ones a lost connection
 * stopped it from settling.
 */
export const pendingMutations: CurrentReadable<number>;

/**
 * True while a reconnect drain is replaying the offline queue - the UI
 * backpressure signal ("pause local writes while the upload pipe is busy").
 */
export const uploading: CurrentReadable<boolean>;

/**
 * The current upload checkpoint for the configured queue: `lastUploadedSeq`
 * is the highest enqueue seq that replayed successfully; `gapDetected` is
 * true when the upload order got a hole (consider refetching affected
 * streams): a mutation went up while one queued before it failed or was
 * dropped in the same upload batch, or a mutation failed below one that had
 * already gone up. An upload batch is the calls one reconnect replays,
 * together with the replays that carry on one a lost connection or a page
 * that closed cut off; a call the full queue drops counts in the batch that
 * replays next. The gap clears when a later batch goes up in full,
 * with nothing failing, nothing cut off and nothing left queued. Persisted
 * alongside the queue when `persist` is on.
 */
export function offlineCheckpoint(): { lastUploadedSeq: number; gapDetected: boolean };

/**
 * Current persistence health without mutation contents or storage keys.
 * disabled: persistence is off; restoring: reads are in progress; ready: durable
 * storage is available; degraded: some rows/checkpoint could not be read or a
 * queued write or expiry deletion failed; memory: persistence is unavailable or the store is ephemeral.
 * Unreadable rows remain stored, reserve their seq, and retry on a later restore.
 * Built-in storage includes unreadable rows found across namespaces during open.
 * failedWrites counts queued mutation writes in the current scope.
 */
export function offlinePersistence(): { status: 'disabled' | 'restoring' | 'ready' | 'degraded' | 'memory'; unreadableRows: number; failedWrites: number };

/**
 * Erase one persistKey from the configured store (defaults to the current key).
 * The active queue is emptied and pending callers reject with OFFLINE_CLEARED.
 * Waits for prior writes and verifies queue/checkpoint deletion; rejects with
 * OFFLINE_CLEAR_FAILED when erasure cannot be confirmed. Already-sent operations
 * can still complete on the server. New calls after this invocation are retained.
 */
export function clearOffline(options?: { persistKey?: string }): Promise<void>;

/**
 * Register a handler for point-to-point signals.
 * Signals are sent by `ctx.signal(userId, event, data)` on the server.
 *
 * The userId must match the one used by `enableSignals()` on the server,
 * because the server publishes to `__signal:${userId}`.
 *
 * @param userId - The current user's id (must match server-side enableSignals)
 * @param callback - Called with (event, data) for each received signal
 * @returns Unsubscribe function
 *
 * @example
 * ```js
 * import { onSignal } from 'svelte-realtime/client';
 *
 * const unsub = onSignal(currentUser.id, (event, data) => {
 *   if (event === 'call:offer') showIncomingCall(data);
 * });
 * ```
 */
export function onSignal(userId: string, callback: (event: string, data: any) => void): () => void;
/** @deprecated Pass userId as the first argument so the topic matches the server. */
export function onSignal(callback: (event: string, data: any) => void): () => void;

/**
 * Register a handler for a server-initiated push event. The server calls
 * `live.push({ userId }, event, data)` and awaits a reply; the value
 * returned (sync or async) is sent back as the reply. Throwing rejects
 * the server-side promise.
 *
 * Multiple events register independently. Calling `onPush` again with the
 * same event name replaces the previous handler. The returned function
 * unregisters the handler if it is still the active one.
 *
 * Internally backed by the adapter's `onRequest`; the realtime client
 * multiplexes by event name so apps install one handler per event without
 * overwriting each other.
 *
 * A push to `{ userId }` or `{ sessionId }` goes only to the newest connection,
 * so register the handler where every tab runs it, for example in the root
 * `+layout.svelte`. A newest tab that never called `onPush` drops the request:
 * `live.push` rejects with `TIMEOUT` and `live.notify` is lost.
 *
 * @returns Unsubscribe function.
 *
 * @example
 * ```svelte
 * <!-- src/routes/+layout.svelte -->
 * <script>
 *   import { onPush } from 'svelte-realtime/client';
 *   let { children } = $props();
 *
 *   $effect(() => onPush('confirm-delete', ({ itemId }) => {
 *     return { confirmed: confirm(`Delete item ${itemId}?`) };
 *   }));
 * </script>
 *
 * {@render children()}
 * ```
 */
export function onPush<TData = any, TReply = any>(
	event: string,
	handler: (data: TData) => TReply | Promise<TReply>
): () => void;

/**
 * Combine multiple stores into a single derived store.
 * When any source updates, the combining function re-runs. A detached `.current`
 * read uses realtime snapshots and briefly subscribes to ordinary Svelte inputs.
 *
 * @example
 * ```js
 * import { combine } from 'svelte-realtime/client';
 * import { orders, inventory } from '$live/dashboard';
 *
 * const dashboard = combine(orders, inventory, (o, i) => ({
 *   pendingOrders: o?.filter(x => x.status === 'pending').length ?? 0,
 *   lowStock: i?.filter(x => x.qty < 10) ?? []
 * }));
 * ```
 */
export function combine<A, B, R>(a: Readable<A>, b: Readable<B>, fn: (a: A, b: B) => R): CurrentReadable<R>;
export function combine<A, B, C, R>(a: Readable<A>, b: Readable<B>, c: Readable<C>, fn: (a: A, b: B, c: C) => R): CurrentReadable<R>;
export function combine<A, B, C, D, R>(a: Readable<A>, b: Readable<B>, c: Readable<C>, d: Readable<D>, fn: (a: A, b: B, c: C, d: D) => R): CurrentReadable<R>;
export function combine<A, B, C, D, E, R>(a: Readable<A>, b: Readable<B>, c: Readable<C>, d: Readable<D>, e: Readable<E>, fn: (a: A, b: B, c: C, d: D, e: E) => R): CurrentReadable<R>;
export function combine<A, B, C, D, E, F, R>(a: Readable<A>, b: Readable<B>, c: Readable<C>, d: Readable<D>, e: Readable<E>, f: Readable<F>, fn: (a: A, b: B, c: C, d: D, e: E, f: F) => R): CurrentReadable<R>;
export function combine(...args: [...Readable<any>[], (...values: any[]) => any]): CurrentReadable<any>;

/**
 * Dev-mode instrumentation data.
 * `null` in production builds (tree-shaken).
 */
export const __devtools: {
 /** Purge captures and undo state, disable unsafe payloads, and pause stream capture.
  * Called on disconnect. Call when changing account without reconnecting.
  */
 clear(): void;
 /** Clear stream previews, keeping one undo snapshot for 30 seconds. */
 clearEvents(): void;
 /** Restore cleared previews alongside new arrivals within the per-stream cap. */
 undoClearEvents(): void;
 /** Number of cleared events still available to restore. */
 readonly undoClearCount: number;
 /** Connection metadata; external close reasons and auth text are never retained. */
 connection: {
  state: string;
  since: number;
  failure: { kind: string; class: string; code?: number; status?: number } | null;
 };
	/**
	 * Fixed-size ring, pre-filled with `null` and overwritten in place - filter
	 * the holes out and sort by `seq` before reading it as a timeline.
	 */
	history: Array<{
		path: string;
		args: any[];
		ok: boolean;
		result: any;
		duration: number;
		time: number;
		seq: number;
	} | null>;
	streams: Map<
		string,
		{
			path: string;
			topic: string | null;
			subCount: number;
			/** Merge strategy reported by the server, passed through verbatim. */
			merge: string | null;
			lastEventTime: number | null;
			lastEvent: string | null;
			error: { code: string; message: string } | null;
			/** FIFO ring of the most recent events, capped at 20. */
			recentEvents: Array<{ event: string; data: any; ts: number }>;
		}
	>;
	pending: Map<string, { path: string; args: any[]; startTime: number }>;
	/**
	 * Fixed-size ring of fire-and-forget sends, `null`-filled like `history`.
	 * Its `seq` runs on a counter of its own, so it does NOT interleave with
	 * `history[].seq` - sort within one ring, never across both.
	 */
	volatile: Array<{ path: string; args: any[]; time: number; seq: number } | null>;
	/** Volatile sends dropped since page load, across every drop reason. */
	volatileDropped: number;
	/**
	 * Explicitly unsafe payload-retention opt-in. False by default: RPC args and
	 * results, volatile args, stream payloads, stream topics, and error messages
	 * retain metadata only. Setting this to true stores redacted payload values;
	 * setting it back to false purges the payload-bearing rings and maps.
	 */
	unsafeCapturePayloads: boolean;
	/**
	 * Keys blanked to `[REDACTED]` only while `unsafeCapturePayloads` is true.
	 * Matching is on the whole key and case-insensitive. This is defense in depth,
	 * not a guarantee: unexpected keys and bare strings can still carry secrets.
	 */
	redactKeys: Set<string>;
	/**
	 * True by default. When true, per-stream event capture is suspended (the panel's pause
	 * button). `lastEvent`/`lastEventTime` still update, and RPC history, pending
	 * and volatile capture are unaffected.
	 */
	paused: boolean;
	/** Pull-based smoothed-channel telemetry accessors, called on panel refresh. */
	smooth: Set<() => any>;
} | null;

/**
 * Reactive derived topic subscription that auto-switches when a source store changes.
 * The adapter's `onDerived`, with its topic stores on the connection this client
 * is bound to, so after a close for good it opens no new connection.
 *
 * With `realtime()` it receives only topics the server has already subscribed
 * this connection to: while a stream on that topic is open, or after server code
 * called `platform.subscribe(ws, topic)`. Any other topic is denied with
 * `FORBIDDEN` and the store stays `null`. With a tenant resolver that includes
 * the name of an open stream, because its topic has a tenant prefix.
 *
 * To follow a changing room, use a dynamic stream. It subscribes on the server,
 * runs the stream's access check and loads the current rows.
 *
 * @param topicFn - Function that computes the topic from the store value
 * @param store - Readable store whose value drives the topic
 *
 * @example
 * ```svelte
 * <script>
 *   import { roomMessages } from '$live/rooms';
 *   let { roomId } = $props();
 *   const messages = $derived(roomMessages(roomId));
 * </script>
 * ```
 *
 * @example
 * ```js
 * // The last raw event of a topic that a stream on this page already holds.
 * // roomId is a Svelte store.
 * const lastEvent = onDerived((id) => `chat:${id}`, roomId);
 * ```
 */
export function onDerived<T = unknown>(
	topicFn: (value: T) => string,
	store: Readable<T>
): CurrentReadable<WSEvent | null>;

/**
 * Discriminated union describing the cause of the most recent non-open
 * connection-status transition. The `kind` field tells you whether the
 * failure came from a WebSocket close frame (`'ws-close'`, with a numeric
 * `code`) or from the HTTP auth preflight (`'auth-preflight'`, with an
 * HTTP `status`). The same shape as the adapter's `Failure`.
 *
 * - `TERMINAL` - server permanently rejected the client (1008 / 4401 / 4403). Retry loop stopped.
 * - `EXHAUSTED` - `maxReconnectAttempts` hit; the network never recovered.
 * - `THROTTLE` - server signalled rate-limiting (4429). Reconnect still scheduled, jumped ahead in the backoff curve.
 * - `RETRY` - normal transient drop (1006 abnormal, network blip, server restart). Reconnect in progress.
 * - `DRAIN` - the server asked the client to reconnect before it closed (a drain or restart). Reconnect follows the server's dispersed schedule.
 * - `AUTH` - auth preflight (`{ auth: true }`) failed before the WebSocket was opened. 4xx is terminal; 5xx and network errors retry.
 *
 * `diagnosticReason` is the close reason or HTTP status text, for telemetry
 * and debugging; `reason` is a deprecated alias of it.
 */
export type Failure =
	| {
		kind: 'ws-close';
		class: 'TERMINAL' | 'EXHAUSTED' | 'THROTTLE' | 'RETRY' | 'DRAIN';
		code: number;
		diagnosticReason: string;
		/** @deprecated Use `diagnosticReason`. */
		reason: string;
		/** Incompatible welcome on RETRY or EXHAUSTED. A missing or invalid server revision is null. */
		wireMismatch?: { clientRevision: number; serverRevision: number | null };
	}
	| { kind: 'auth-preflight'; class: 'AUTH'; status: number; diagnosticReason: string; /** @deprecated Use `diagnosticReason`. */ reason: string };

/**
 * The `class` field of a `Failure`, for apps that need to type a switch over
 * the failure class without importing the full union.
 */
export type FailureClass = 'TERMINAL' | 'EXHAUSTED' | 'THROTTLE' | 'RETRY' | 'AUTH' | 'DRAIN';

/**
 * Cause of the most recent non-open status transition. `null` while
 * connected, or before any failure has occurred. Set on TERMINAL /
 * THROTTLE / RETRY close codes, on a close the server announced with a
 * drain advisory (`'DRAIN'`), on the reconnect cap being exhausted
 * (`'EXHAUSTED'`), and on auth-preflight failures (`'AUTH'`). Cleared
 * on the next successful `'open'`. NOT set on an intentional `close()`
 * call - `failure === null` paired with the underlying status of
 * `'failed'` is the deliberately-ended state.
 *
 * Pair with the connection status to render targeted UI per failure
 * cause: "Session expired" for `class: 'TERMINAL'`, "Server is busy"
 * for `'THROTTLE'`, generic "Reconnecting" for `'RETRY'`, etc.
 *
 * The adapter's failure store, read from the connection this client is bound
 * to: after a close for good it keeps reporting that connection instead of
 * opening a new one.
 *
 * @example
 * ```svelte
 * <script>
 *   import { failure, status } from 'svelte-realtime/client';
 * </script>
 *
 * {#if failure.current?.class === 'TERMINAL'}
 *   <p class="error">Session expired. <a href="/login">Sign in again</a></p>
 * {:else if failure.current?.class === 'EXHAUSTED'}
 *   <button onclick={() => location.reload()}>Reconnect</button>
 * {:else if failure.current?.class === 'THROTTLE'}
 *   <p class="warn">Server is busy, retrying shortly...</p>
 * {:else if failure.current?.class === 'AUTH'}
 *   <p class="error">Could not authenticate (HTTP {failure.current.status})</p>
 * {:else if status.current === 'disconnected' || status.current === 'connecting'}
 *   <span>Connecting...</span>
 * {/if}
 * ```
 */
export const failure: CurrentReadable<Failure | null>;

/** The bound connection's latest revocation, with the adapter's code and reason. */
export const revoked: CurrentReadable<ConnectionRevocation | null>;

/**
 * Reactive store holding the connection status: the adapter's status store,
 * read from the connection this client is bound to. After a close for good it
 * keeps reporting `'failed'` instead of opening a new connection, and the
 * client settles its pending requests on each status before these
 * subscribers run. The
 * generated `live.multiplayer()` namespace exposes this as its `status` view.
 */
export const status: CurrentReadable<string>;

/**
 * Bound connection's inbound topic-event stream.
 * Used by generated smooth client stubs - not called directly by users.
 * @internal
 */
export const __events: Readable<WSEvent | null>;

/**
 * Take the connection offline as a dropped network would, until
 * `resumeOnline()`: the socket closes, `status` reads `'disconnected'`, calls
 * wait in the offline queue (when enabled) and streams wait to resubscribe.
 * Browser `online` events and retry timers do not reconnect while paused, and
 * the pause spends none of the reconnect budget. Repeated calls do nothing;
 * after a close for good it does nothing. For demos and tests of offline
 * behavior.
 */
export function simulateOffline(): void;

/**
 * Reconnect a connection paused by `simulateOffline()` at once: streams
 * resubscribe and the offline queue replays as after any reconnect. Does
 * nothing when the connection is not paused.
 */
export function resumeOnline(): void;

/** A reseedable deterministic generator: the same seed yields the same draws. */
export interface SharedRandom {
	/** Restart the stream from a new seed. */
	reseed(seed: number): void;
	/** A draw in [0, 1). */
	float(): number;
	/** A draw over the full unsigned 32-bit range. */
	u32(): number;
}

/**
 * Create a reseedable deterministic generator (re-exported from the adapter's
 * smooth plugin). Reseed from a stable id - a command id, an entity id, a world
 * seed - to get the identical draw sequence on the client, the server, and every
 * replay. The same generator `live.smooth`'s `apply` receives as `ctx.rng`.
 */
export function createSharedRandom(seed?: number): SharedRandom;

/**
 * Deterministic `hsl(...)` color for a stable user key. The same key yields
 * the same color on the server and on every client, so server-rendered markup
 * and the first client paint agree without a hydration mismatch. Use it to
 * stamp a per-user color on a roster or cursor entry.
 */
export function colorForKey(key: string): string;
/** Raw deterministic hue (0..359) for a stable user key. */
export function hueForKey(key: string): number;

/**
 * Reactive store that emits `true` when every active stream has
 * finished loading (or errored) and `false` while at least one is
 * fetching or recovering. Initial value is `true` (no streams yet).
 *
 * Useful for rendering a single page-level loading state instead of
 * per-stream spinners, and for detecting "all streams have caught up
 * after a reconnect" - watch for a `false -> true` transition while
 * the adapter's connection status is `'open'`.
 *
 * Streams contribute to the in-flight count from their first
 * subscriber until they reach `'connected'` or `'error'`. A stream
 * with no consumers does not count.
 *
 * @example
 * ```svelte
 * <script>
 *   import { quiescent } from 'svelte-realtime/client';
 *   import { auditFeed, presence, reactions } from '$live/dashboard';
 * </script>
 *
 * {#if !quiescent.current}
 *   <Spinner />
 * {/if}
 * <Dashboard audit={auditFeed.current} online={presence.current} reactions={reactions.current} />
 * ```
 *
 * @example
 * ```js
 * // Detect "we just caught up after a reconnect"
 * import { quiescent, status } from 'svelte-realtime/client';
 *
 * let prev = true;
 * let up = false;
 * let sawDisconnect = false;
 * status.subscribe((s) => {
 *   // 'suspended' is a hidden tab whose connection is still open.
 *   if (s === 'open' || s === 'suspended') up = true;
 *   else if (up) sawDisconnect = true;
 * });
 * quiescent.subscribe((q) => {
 *   if (q && !prev && sawDisconnect) {
 *     sawDisconnect = false;
 *     console.log('reconnected and all streams caught up');
 *   }
 *   prev = q;
 * });
 * ```
 */
export const quiescent: CurrentReadable<boolean>;

/**
 * Reactive store reflecting the realtime system's health, sourced from
 * `degraded` / `recovered` events on the `__realtime` system topic.
 * Initial value is `'healthy'`; flips to `'degraded'` on a server-
 * published `degraded` event, back to `'healthy'` on `recovered`.
 *
 * Used to render a "real-time updates paused - reconnecting" banner
 * when the upstream pub/sub bus's circuit breaker trips. The
 * extensions package's `createPubSubBus` publishes these events on
 * the default `__realtime` channel.
 *
 * The client needs no wiring. The server has to give the bus a `breaker` and
 * call `bus.hooks.open(ws, ctx)` next to the realtime `open`, otherwise no
 * event arrives. See
 * https://github.com/lanteanio/svelte-realtime/blob/dev/docs/redis.md#tell-clients-about-a-redis-outage
 *
 * Subscription is lazy: the realtime client only subscribes to
 * `__realtime` once a consumer first subscribes to this store. Apps
 * that never read `health` pay no cost for the subscription.
 *
 * The store deliberately exposes only the state, not the underlying
 * payload. Apps that need richer detail (reason, timestamp, etc.)
 * can listen to the topic directly:
 * `import { on } from 'svelte-adapter-uws/client'; on('__realtime').subscribe(...)`.
 *
 * @example
 * ```svelte
 * <script>
 *   import { health } from 'svelte-realtime/client';
 * </script>
 *
 * {#if health.current === 'degraded'}
 *   <Banner severity="warn">Real-time updates paused, reconnecting...</Banner>
 * {/if}
 * ```
 */
export const health: CurrentReadable<'healthy' | 'degraded' | 'outdated' | 'incompatible'>;

/** Localizable notice metadata. Application catalogs own the translated text. */
export interface DegradationNotice {
	/** Application code, at most 128 ASCII letters, digits, dots, underscores or hyphens. */
	messageKey?: string;
	/** Plain interpolation object: at most 64 entries, 1024 UTF-8 bytes per string, 4096 bytes serialized. */
	messageParams?: Record<string, string | number | boolean | null>;
}

/** The precomputed client mitigation a degradation policy attached to the `degraded` event. */
export interface DegradationMitigation extends DegradationNotice {
	/** Stream topics to treat as unavailable while degraded. */
	streams?: string[];
	/** RPC paths to treat as unavailable while degraded. */
	rpcs?: string[];
	/** How long (ms) to hold off before retrying. */
	retryAfterMs?: number;
}

/** The recovered-event hint a degradation policy attached. */
export interface DegradationRecovery extends DegradationNotice {
	refetch?: boolean;
	clearCache?: boolean;
}

/**
 * Richer companion to `health`: the server-pushed degradation detail. `active` tracks
 * the server breaker state (not the local flow / smooth / crdt inputs that also move
 * `health`); `mitigation` carries the precomputed client action while degraded;
 * `recovery` carries the recovered-event hint. Sourced from the same `__realtime`
 * system events; when the degraded event was pushed with a jitter window, this store
 * updates after this client's local de-herd delay. Additive - `health` stays a string.
 *
 * The client needs no wiring. The server has to give the bus a `breaker` and
 * call `bus.hooks.open(ws, ctx)` next to the realtime `open`, otherwise no
 * event arrives. See
 * https://github.com/lanteanio/svelte-realtime/blob/dev/docs/redis.md#tell-clients-about-a-redis-outage
 *
 * @example
 * ```svelte
 * <script>
 *   import { degradation } from 'svelte-realtime/client';
 *   let { formatNotice } = $props();
 * </script>
 *
 * {#if degradation.current.active}
 *   {@const notice = degradation.current.mitigation}
 *   <p>{formatNotice(notice?.messageKey, notice?.messageParams)}</p>
 * {/if}
 * ```
 */
export const degradation: CurrentReadable<{ active: boolean; mitigation: DegradationMitigation | null; recovery: DegradationRecovery | null }>;
