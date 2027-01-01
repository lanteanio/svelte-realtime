import type { ErrorMetadata, ErrorJsonValue } from './shared/error-metadata.js';
export type { ErrorMetadata, ErrorJsonValue } from './shared/error-metadata.js';
import type { Platform, OperationPlatform, WebSocket, PlatformContract, WebhookAdmission, RetryBudget, WebhookBreaker } from './adapter-types.js';

/** Issue a replay response while the admitted membership is still active. Stop on false. */
export type ReplaySend = (event: string, data?: unknown) => boolean;
/** Read history only here. Use the sanitized request id and send every frame through send. */
export type ReplayAdmittedHandler = (reqId: number | string | undefined, send: ReplaySend) => void | Promise<void>;
/** Wait for confirmed membership. Resolves to null on success or the adapter's denial reason. */
export function authorizeReplay(ws: WebSocket<any>, topic: string, platform: Platform, reqId: number | string | undefined, replay: ReplayAdmittedHandler): Promise<string | null>;
export function authorizeReplay(ws: WebSocket<any>, topic: string, platform: Platform, replay: ReplayAdmittedHandler): Promise<string | null>;

/** Every pressure reason emitted by the supported adapter, least to most severe. */
export const PRESSURE_REASONS: readonly [
	'NONE',
	'SUBSCRIBERS',
	'PUBLISH_RATE',
	'PSI',
	'CPU_QUOTA',
	'CAPACITY',
	'MEMORY'
];

/** A metric descriptor of the background work schema. */
export interface BackgroundMetricDescriptor<T extends 'counter' | 'histogram' | 'gauge', L extends readonly string[]> {
	readonly type: T;
	readonly name: string;
	readonly help: string;
	readonly labelNames: L;
}

/**
 * The background work metric schema: one set of series for cron, alarm, poll,
 * derived, effect, outbound webhook and dead-letter work in this package and
 * for the durable jobs and tasks of svelte-adapter-uws-extensions. `kind` and
 * `result` take only the listed values, and no label carries a topic, path,
 * tenant, user or payload. Every producer registers these exact descriptors
 * and reports only its own kinds. See docs/background-metrics.md.
 */
export const BACKGROUND_METRICS: {
	readonly kinds: readonly ['cron', 'alarm', 'poll', 'derived', 'effect', 'webhook', 'dlq', 'job', 'task'];
	readonly results: readonly ['ok', 'error', 'timeout', 'skipped', 'rejected', 'coalesced'];
	/** Items by how they ended. */
	readonly total: BackgroundMetricDescriptor<'counter', readonly ['kind', 'result']>;
	/** Run time in seconds of items that finished (`ok`, `error`). */
	readonly duration: BackgroundMetricDescriptor<'histogram', readonly ['kind', 'result']> & { readonly buckets: readonly number[] };
	/** Items running in this process. */
	readonly inflight: BackgroundMetricDescriptor<'gauge', readonly ['kind']>;
	/** Items waiting to start. */
	readonly queued: BackgroundMetricDescriptor<'gauge', readonly ['kind']>;
	/** Age in seconds of the oldest waiting item, 0 when none waits. */
	readonly oldestAge: BackgroundMetricDescriptor<'gauge', readonly ['kind']>;
	/** Items that failed on the last attempt their retry policy allows. */
	readonly retriesExhausted: BackgroundMetricDescriptor<'counter', readonly ['kind']>;
};

/** The `kind` label of the background work metrics. */
export type BackgroundWorkKind = (typeof BACKGROUND_METRICS.kinds)[number];

/** The `result` label of the background work count and duration. */
export type BackgroundWorkResult = (typeof BACKGROUND_METRICS.results)[number];

/** Validated W3C distributed-trace carrier. */
export interface OperationTraceContext {
	readonly traceparent: string;
	readonly tracestate?: string;
}

/** Minimal span surface exposed to realtime handlers. */
export interface OperationTraceSpan {
	setAttribute?(name: string, value: string | number | boolean): void;
	recordException?(error: unknown): void;
	end?(): void;
}

/** Optional adapter-projected, vendor-neutral operation tracing surface. */
export interface OperationTrace {
	readonly enabled: boolean;
	current(): OperationTraceContext | null;
	extract(carrier: Headers | Record<string, unknown>): OperationTraceContext | null;
	inject<T extends Headers | Record<string, string>>(carrier: T, context?: OperationTraceContext | null): T;
	run<T>(
		name: string,
		options: {
			kind?: 'server' | 'consumer' | 'producer' | 'internal';
			parent?: OperationTraceContext | null;
			attributes?: Readonly<Record<string, string | number | boolean>>;
		},
		fn: (span: OperationTraceSpan | null) => T
	): T;
	withContext<T>(context: OperationTraceContext | null, fn: () => T): T;
}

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
 * seed - to get the identical draw sequence on the server, the client, and every
 * replay. The same generator `live.smooth`'s `apply` receives as `ctx.rng`. Who
 * knows the seed knows every number, so it is not for draws of value.
 */
export function createSharedRandom(seed?: number): SharedRandom;

/**
 * Report an external change-source delivery gap for one concrete stream topic.
 * Mounted streams validate the notice before discarding resume cursors and
 * reloading authoritative state. The adapter marks valid notices after
 * checking the complete wire frame.
 * Returns false when the adapter refuses the publish; retry the signal.
 */
export function sourceGap(
	platform: Platform,
	topic: string,
	options: { source: string; reason?: string; jitterMs?: number }
): boolean;

/**
 * Context passed to `live.cron()` functions.
 * No `user` or `ws` since cron jobs run outside a connection.
 */
export interface CronContext extends Pick<LiveContext,
	'abortSignal' | 'hlc' | 'lockSignal' | 'now' | 'publishBatched' | 'random' | 'shed' | 'skip'
> {
	/** The platform API (publish, send, topic helpers). */
	platform: Platform;
	/**
	 * Publish an event on a topic, honoring every stream declaration (`replay`,
	 * `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`,
	 * `coalesceBy`, and the dev silent-topic watchdog). Refuses `__`-prefixed
	 * topics (and `@t/` on unscoped tenant-aware connections). Plain publishes
	 * microtask-batch through `platform.publishBatched` when supported. The
	 * data is not copied: it is read when that microtask runs,
	 * so finish the object before publishing it, or publish a copy.
	 */
	publish: Platform['publish'];
	/**
	 * Publish a value to a topic at most once per `ms` milliseconds (0 to
	 * 2147483647). The latest value always arrives (trailing edge). Outbound publish
	 * helper - does NOT gate handler execution. For per-key handler gating
	 * use `ctx.skip(key, ms)`.
	 *
	 * Publishes unsequenced (`{ seq: false }`), applies tenant scoping,
	 * `transform` then `piiRedact`, and notifies the dev silent-topic
	 * watchdog, while intentionally bypassing `replay`, `coalesceBy`
	 * and `invalidateOn`. Do not feed a `replay: true`
	 * stream through `publishThrottled`. The data is not copied: a value held
	 * for the trailing edge is read when the timer runs.
	 */
	publishThrottled(topic: string, event: string, data: any, ms: number): void;
	/**
	 * Publish a value to a topic after `ms` milliseconds of silence (0 to
	 * 2147483647). Outbound
	 * publish helper - does NOT gate handler execution. For per-key handler
	 * gating use `ctx.skip(key, ms)`.
	 *
	 * Publishes unsequenced (`{ seq: false }`), applies tenant scoping,
	 * `transform` then `piiRedact`, and notifies the dev silent-topic
	 * watchdog, while intentionally bypassing `replay`, `coalesceBy`
	 * and `invalidateOn`. Do not feed a `replay: true`
	 * stream through `publishDebounced`. The data is not copied: it is read
	 * when the timer runs.
	 */
	publishDebounced(topic: string, event: string, data: any, ms: number): void;
	/**
	 * @deprecated Use `publishThrottled`. The old name reads like a
	 * handler gate, but it is a publish helper. For per-key handler gating
	 * use `ctx.skip(key, ms)`. A one-time dev warning fires on first call.
	 */
	throttle(topic: string, event: string, data: any, ms: number): void;
	/**
	 * @deprecated Use `publishDebounced`. The old name reads like a
	 * handler gate, but it is a publish helper. For per-key handler gating
	 * use `ctx.skip(key, ms)`. A one-time dev warning fires on first call.
	 */
	debounce(topic: string, event: string, data: any, ms: number): void;
	/** Send a point-to-point signal to a specific user. */
	signal(userId: string, event: string, data: any): void;
	/**
	 * Correlation id from the adapter platform. May be `undefined` for cron
	 * platforms that don't set one. See `LiveContext.requestId` for the
	 * RPC-handler shape.
	 */
	requestId: string | undefined;
	/** Validated W3C context for the active cron operation, when traced. */
	traceContext: OperationTraceContext | null;
	/** Vendor-neutral span boundary projected by the adapter, or null on older platforms. */
	trace: OperationTrace | null;
	/** Explicit publisher targeting `scope: 'shared'` surfaces (`@s/<logical>`). */
	shared: SharedScope;
	/** Publish a list of messages in one call. See `LiveContext.batch`. */
	batch(messages: Iterable<{ topic: string; event: string; data?: any; options?: any }>): void;
	/** Collect every publish of `fn` and send all of them, or none if it throws. See `LiveContext.batch`. */
	batch<T>(fn: (ctx: this) => T): T;
	/**
	 * A job has no user, so this is what your tenant resolver returns for
	 * `null`: usually `null`. Use `tenant(id)` to publish into one tenant.
	 */
	tenantId: string | null;
	/**
	 * Publisher for one tenant, for a job that goes through your tenants.
	 *
	 * @example
	 * ```js
	 * for (const org of await db.orgs.all()) {
	 *   ctx.tenant(org.id).publish('stats', 'set', await db.stats(org.id));
	 * }
	 * ```
	 */
	tenant(id: string): TenantScope;
}

/**
 * Addressing scope for a realtime surface declaration:
 * - `'tenant'` (default): isolated per caller tenant (`@t/<tenantId>/<logical>` when
 *   a tenant resolver is configured, or bare `<logical>` for unscoped callers).
 * - `'shared'`: explicitly shared across unscoped visitors and all tenants under
 *   the disjoint `@s/<logical>` wire namespace while preserving `ctx.tenantId`
 *   for guards, access checks, and accounting.
 */
export type SurfaceScope = 'tenant' | 'shared';

/**
 * Explicit publisher for `scope: 'shared'` surfaces (`@s/<logical>`), exposed
 * as `ctx.shared`. Every method validates a logical topic (refusing `__`,
 * `@t/`, and `@s/`) and routes into the shared wire namespace. `publish`,
 * `batch`, and `publishBatched` participate atomically inside `ctx.batch(fn)`.
 */
export interface SharedScope {
	/** Publish to an explicitly shared logical topic (`@s/<topic>`). */
	publish: Platform['publish'];
	/** Publish a list or iterable of messages to explicitly shared logical topics. */
	batch(messages: Iterable<{ topic: string; event: string; data?: any; options?: any }>): void;
	/** Publish a list or iterable of messages to explicitly shared logical topics using native wire batching when supported. */
	publishBatched(
		messages: Iterable<Parameters<Platform['publishBatched']>[0][number]>,
		options?: Parameters<Platform['publishBatched']>[1]
	): ReturnType<Platform['publishBatched']>;
	/** Throttled publish to an explicitly shared logical topic (`@s/<topic>`). */
	publishThrottled(topic: string, event: string, data: any, ms: number): void;
	/** Debounced publish to an explicitly shared logical topic (`@s/<topic>`). */
	publishDebounced(topic: string, event: string, data: any, ms: number): void;
}

/**
 * Server-side handle exposed as `live.shared` for publishing to `scope: 'shared'`
 * surfaces outside a request handler and building canonical `@s/<logical>` wire
 * topic strings for low-level wire utilities such as `sourceGap` or `live.push`.
 */
export interface SharedHandle {
	/** Publish to an explicitly shared logical topic (`@s/<topic>`) using the active server platform. */
	publish(topic: string, event: string, data: any, options?: any): any;
	/** Validate a logical topic and return its canonical shared wire topic (`@s/<logical>`). */
	topic(logical: string): string;
}

/**
 * Context passed to every `live()` and `live.stream()` function.
 */
/**
 * A publisher scoped to a specific tenant - returned by `ctx.tenant(id)` (the
 * explicit cross-tenant escape) and exposed on the `live.tenant(id)` handle. The
 * topic is prefixed to the tenant's wire namespace exactly once.
 */
export interface TenantScope {
	/** The target tenant id. */
	tenantId: string;
	/** Publish into the target tenant's scope. Refuses `__`-prefixed topics. */
	publish(topic: string, event: string, data: any, options?: any): any;
}

/** Declared ceilings for an application's admission policy. Storing them installs no enforcer. */
export interface TenantCaps {
	/** Positive safe integer window in milliseconds for actions, bytes and recipientDeliveries. */
	readonly windowMs: number;
	/** Optional non-negative safe integer actions per window; zero declares no allowance. */
	readonly actions?: number;
	/** Optional non-negative safe integer payload bytes per window. */
	readonly bytes?: number;
	/** Optional non-negative safe integer recipient deliveries per window (fan-out counts each recipient). */
	readonly recipientDeliveries?: number;
	/** Optional non-negative safe integer retained bytes ceiling; independent of the window reset. */
	readonly storedBytes?: number;
}

/** Unenforced policy metadata. Omitted caps declare no ceiling for that dimension. */
export interface TenantMetadata {
	/** Attribution label: 1-64 characters from [a-zA-Z0-9_-]. */
	readonly entitlement?: string;
	readonly caps?: TenantCaps;
}

/** Validated, copied and deeply frozen at registration; no adapter or extension consumes it automatically. */
export interface TenantConfig {
	readonly metadata?: TenantMetadata;
}

/**
 * Server-side handle returned by `live.tenant(id, config)`. For use OUTSIDE a
 * request handler; inside one prefer `ctx.tenant(id)`.
 */
export interface TenantHandle {
	/** The validated tenant id. */
	id: string;
	/** The registered application metadata, or `null`; no automatic quota enforcement. */
	readonly config: TenantConfig | null;
	/** Publish into this tenant's scope using the active server platform. */
	publish(topic: string, event: string, data: any, options?: any): any;
}

/** Hash commands used by the shared room stores. */
interface RoomRedisCommands {
	hincrby(key: string, field: string, increment: number): Promise<number>;
	hgetall(key: string): Promise<Record<string, string>>;
	hget(key: string, field: string): Promise<string | null>;
	hset(key: string, field: string, value: string): Promise<number>;
	hdel(key: string, ...fields: string[]): Promise<number>;
	expire(key: string, seconds: number): Promise<number>;
}

// Keep an application's existing adapter Platform augmentation authoritative.
type RoomPlatform<P = Platform> = 'redis' extends keyof P ? P : P & {
	/**
	 * Set this in the worker init hook to share room presence, ownership and
	 * the room directory. Pass the extensions client itself to apply its
	 * keyPrefix. A raw ioredis client receives the original room keys.
	 */
	redis?: RoomRedisCommands | { readonly redis: RoomRedisCommands; key(name: string): string };
};

/**
 * Adapter platform view scoped to one live operation. `requestId` identifies
 * the current operation; `connectionId` remains stable for the WebSocket.
 */
export interface LiveOperationPlatform extends RoomPlatform<OperationPlatform> {
	readonly connectionId?: string;
	/** The adapter-declared trace surface, spelled the way the adapter spells it. */
	readonly traceContext: Platform['traceContext'];
	readonly trace: Platform['trace'];
}

/**
 * Augment with `user` for upgrade data. If several adapters are installed and
 * App.Platform does not distinguish them, set `adapter` to the active package
 * name (for example `'svelte-adapter-ws'`) for provider-specific types.
 */
export interface Register {}

/** Registered upgrade user data; unregistered apps keep permissive callback types. */
export type RegisteredUser = Register extends { user: infer User } ? User : any;

/**
 * The context of one operation. At runtime it is an instance of the internal
 * `LiveCallContext` class, not a plain object: pass `ctx` itself to
 * helpers. Spreading it (`{ ...ctx }`) copies only its own data fields, not
 * `abortSignal`, `lockSignal` or any accessor added later.
 */
export interface LiveContext<UserData = RegisteredUser> {
	/**
	 * Present in a `live.lock` handler. Aborts on reported lease loss or an
	 * execution deadline, including an enclosing lock's. Read it once at the
	 * start and pass it on: in a callback that starts outside the handler it
	 * is undefined or belongs to a different lock.
	 */
	lockSignal?: AbortSignal;
	/**
	 * This call's own signal. It fires within one 250 ms tick after the call's
	 * server budget (reason `LiveError('TIMEOUT')`) or when its connection
	 * closes (reason `LiveError('CONNECTION_CLOSED')`), and never after the
	 * call settled. Pass it to abort-aware work such as `fetch` or a database
	 * driver; a handler that must finish a side effect after the client gave up
	 * ignores it. The call keeps its admission place until the handler settles.
	 * Created on first read, so an unread signal costs nothing. Work outside a
	 * wire call (cron, effects, direct calls, loader re-runs) gets a signal that
	 * never fires. An accessor: `{ ...ctx }` does not copy it.
	 */
	abortSignal: AbortSignal;
	/** User data attached during the WebSocket upgrade handshake. */
	user: UserData;
	/** The raw WebSocket connection. */
	ws: WebSocket<UserData>;
	/** The platform API (publish, send, topic helpers). */
	platform: LiveOperationPlatform;
	/**
	 * Publish an event on a topic, honoring every stream declaration (`replay`,
	 * `transform`, `piiRedact`, `invalidateOn`, `staleAfterMs`, `volatile`,
	 * `coalesceBy`, and the dev silent-topic watchdog). Refuses `__`-prefixed
	 * topics (and `@t/` on unscoped tenant-aware connections). Plain publishes
	 * microtask-batch through `platform.publishBatched` when supported. The
	 * data is not copied: it is read when that microtask runs,
	 * so finish the object before publishing it, or publish a copy.
	 */
	publish: Platform['publish'];
	/** Cursor value sent by the client for paginated stream requests. `null` if not paginated. */
	cursor: any;
	/**
	 * Publish a value to a topic at most once per `ms` milliseconds (0 to
	 * 2147483647). The latest value always arrives (trailing edge). Outbound publish
	 * helper - does NOT gate handler execution. For per-key handler gating
	 * use `ctx.skip(key, ms)`.
	 *
	 * Publishes unsequenced (`{ seq: false }`), applies tenant scoping,
	 * `transform` then `piiRedact`, and notifies the dev silent-topic
	 * watchdog, while intentionally bypassing `replay`, `coalesceBy`
	 * and `invalidateOn`. Do not feed a `replay: true`
	 * stream through `publishThrottled`. The data is not copied: a value held
	 * for the trailing edge is read when the timer runs.
	 */
	publishThrottled(topic: string, event: string, data: any, ms: number): void;
	/**
	 * Publish a value to a topic after `ms` milliseconds of silence (0 to
	 * 2147483647). Outbound
	 * publish helper - does NOT gate handler execution. For per-key handler
	 * gating use `ctx.skip(key, ms)`.
	 *
	 * Publishes unsequenced (`{ seq: false }`), applies tenant scoping,
	 * `transform` then `piiRedact`, and notifies the dev silent-topic
	 * watchdog, while intentionally bypassing `replay`, `coalesceBy`
	 * and `invalidateOn`. Do not feed a `replay: true`
	 * stream through `publishDebounced`. The data is not copied: it is read
	 * when the timer runs.
	 */
	publishDebounced(topic: string, event: string, data: any, ms: number): void;
	/**
	 * @deprecated Use `publishThrottled`. The old name reads like a
	 * handler gate, but it is a publish helper. For per-key handler gating
	 * use `ctx.skip(key, ms)`. A one-time dev warning fires on first call.
	 */
	throttle(topic: string, event: string, data: any, ms: number): void;
	/**
	 * @deprecated Use `publishDebounced`. The old name reads like a
	 * handler gate, but it is a publish helper. For per-key handler gating
	 * use `ctx.skip(key, ms)`. A one-time dev warning fires on first call.
	 */
	debounce(topic: string, event: string, data: any, ms: number): void;
	/**
	 * Send a point-to-point signal to a specific user. Keyed by `userId` and NOT
	 * tenant-scoped (the client keys its `onSignal` store on the logical
	 * `__signal:<userId>` topic): under multi-tenancy use globally-unique user ids
	 * so signals stay isolated.
	 */
	signal(userId: string, event: string, data: any): void;
	/**
	 * Publish a list or iterable of messages in one call, mapped into the
	 * connection's tenant scope. Refuses non-iterable, array-like, and malformed
	 * inputs with `LiveError('VALIDATION')` before anything is published.
	 *
	 * Honors every stream declaration on each member's topic: `replay`,
	 * `transform`, `piiRedact` (a throwing redactor drops the member rather
	 * than broadcasting raw), `invalidateOn`, `staleAfterMs`, `volatile`,
	 * `coalesceBy`, and the dev silent-topic watchdog. Members requiring
	 * `replay`, `coalesceBy`, or `jitterMs` divert through those paths in
	 * order while remaining contiguous members use the adapter's native
	 * `platform.batch` (or per-message fallback when absent). If an unguarded
	 * `transform` or `coalesceBy` callback throws on a later member after an
	 * earlier member already diverted and flushed preceding entries, those
	 * earlier members have already been delivered (partial batch result).
	 */
	batch(messages: Iterable<{ topic: string; event: string; data?: any; options?: any }>): void;
	/**
	 * Publish a list or iterable of messages on logical topics in the
	 * connection's tenant scope using native wire batching (`platform.publishBatched`)
	 * when supported. Refuses non-iterable, array-like, and malformed inputs
	 * with `LiveError('VALIDATION')` before anything is published.
	 *
	 * Honors every stream declaration on each member's topic: `replay`,
	 * `transform`, `piiRedact` (a throwing redactor drops the member rather
	 * than broadcasting raw), `invalidateOn`, `staleAfterMs`, `volatile`,
	 * `coalesceBy`, and the dev silent-topic watchdog. Members requiring
	 * `replay`, `coalesceBy`, or `jitterMs` divert through those paths in
	 * order while remaining contiguous members share one wire batch frame
	 * when all interested local subscribers support batching and receive
	 * the same events. If an unguarded `transform` or `coalesceBy` callback
	 * throws on a later member after an earlier member already diverted and
	 * flushed preceding entries, those earlier members have already been
	 * delivered (partial batch result).
	 *
	 * On a custom platform without `platform.publishBatched`, falls back to
	 * `ctx.batch` / per-entry publish, dropping batch-level `compress` and
	 * per-entry wire-batch `coalesceKey`.
	 */
	publishBatched(
		messages: Iterable<Parameters<Platform['publishBatched']>[0][number]>,
		options?: Parameters<Platform['publishBatched']>[1]
	): ReturnType<Platform['publishBatched']>;
	/**
	 * Atomic publish collector: runs `fn`, buffers every `ctx.publish`,
	 * `ctx.batch(list)`, and `ctx.publishBatched(list, options)` it makes
	 * - across `await`s - then publishes them all in call order when `fn`
	 * returns (or its promise resolves) and drops them ALL when it throws
	 * (or rejects). A rejected handler never leaves a partial publish trail.
	 *
	 * Contrast with bare `ctx.publish`, which flushes at each microtask
	 * boundary (an `await` splits publishes into separate wire batches, and a
	 * pre-await publish is already sent when a later throw happens) - inside
	 * the collector, publishes are held across awaits precisely so a
	 * post-await throw can retract them. Note the client-side `batch(fn)`
	 * shares the shape but settles each collected RPC independently; the
	 * server collector is deliberately all-or-nothing.
	 *
	 * `ctx.publish`, `ctx.batch(list)`, and `ctx.publishBatched(list, options)`
	 * are collected (list iterables are validated and snapshotted at call time);
	 * `publishThrottled` / `publishDebounced`, `signal`, and `ctx.tenant(id).publish`
	 * pass through immediately. Buffered calls flush through the real publish/batch
	 * path (tenant scoping, redaction, transform, replay routing, coalescing,
	 * invalidation, and wire batching all apply). Nesting composes. Returns
	 * `fn`'s return value.
	 */
	batch<T>(fn: (ctx: this) => T): T;
	/**
	 * The connection's server-trusted tenant id, or `null` when no tenant resolver
	 * is configured (`realtime({ tenant })`). When set, the framework auto-scopes
	 * every topic and key by it. Never read off the wire - resolved from the
	 * authenticated `user`.
	 */
	tenantId: string | null;
	/**
	 * A publisher scoped to ANOTHER tenant - the explicit cross-tenant escape for
	 * an admin / system handler that must publish into a different tenant. Validates
	 * the target id; refuses `__`-prefixed (framework-internal) and `@s/`-prefixed topics.
	 */
	tenant(id: string): TenantScope;
	/**
	 * Explicit publisher targeting `scope: 'shared'` surfaces (`@s/<logical>`).
	 * Refuses `__`, `@t/`, and `@s/` prefixes on logical topics; `publish`,
	 * `batch`, and `publishBatched` participate atomically inside `ctx.batch(fn)`.
	 */
	shared: SharedScope;
	/**
	 * Per-key handler gate. Returns `true` to skip the call (key is within
	 * its cooldown window), `false` to run it (no entry, or window elapsed).
	 * Pair with an early `return` inside the handler body.
	 *
	 * A skipped call is dropped and never runs later, so put everything that
	 * makes one call different from the next into the key. The last value of a
	 * series (the final position of a drag, a slider) must not depend on this:
	 * save it in a call without the gate and send the live updates before it
	 * with `ctx.publishThrottled`, which delivers the latest pending value.
	 *
	 * State is per-replica - this is a CPU/DB shed, not a cluster-wide rate
	 * limit. For cross-replica gating use
	 * `svelte-adapter-uws-extensions/redis/ratelimit`.
	 *
	 * With a tenant resolver, keys are scoped to the caller's tenant: the same
	 * key in two tenants (or a tenant and an unscoped caller) gates separately.
	 * The 5000-entry capacity is shared across tenants.
	 *
	 * Throws `LiveError('INVALID_ARG', ...)` if `key` isn't a string or `ms`
	 * isn't a positive finite number. Capped at 5000 active entries with
	 * fail-open semantics on overflow (returns `false`, dev-warns once).
	 *
	 * @example
	 * ```js
	 * export const nudge = live(async (ctx, targetUserId) => {
	 *   if (!ctx.user?.id) throw new LiveError('UNAUTHENTICATED', 'Sign in first');
	 *   // A second click within a second sends nothing new.
	 *   if (ctx.skip(`nudge:${ctx.user.id}:${targetUserId}`, 1000)) return;
	 *   ctx.signal(targetUserId, 'nudge', { from: ctx.user.name });
	 * });
	 * ```
	 */
	skip(key: string, ms: number): boolean;
	/**
	 * Pressure-aware shed check. Returns `true` if a request of the given
	 * class of service should be shed under current `platform.pressure`.
	 *
	 * Returns `false` when admission has not been configured via
	 * `live.admission({...})`, or when no `platform.pressure` snapshot is
	 * available. Throws if `className` is not a registered class (typo defense).
	 *
	 * @example
	 * ```js
	 * export const buildReport = live(async (ctx, input) => {
	 *   if (ctx.shed('background')) throw new LiveError('OVERLOADED', 'try again later');
	 *   return await heavyWork(input);
	 * });
	 * ```
	 */
	shed(className: string): boolean;
	/**
	 * Stable identifier for the WebSocket connection. Every operation on one
	 * socket shares this value while `requestId` changes per operation. It is
	 * `undefined` for direct HTTP/SSR and background contexts.
	 */
	connectionId: string | undefined;
	/**
	 * Correlation label for this operation. Pair it with connectionId when logging or joining.
	 * Client-chosen labels may collide or be reused; never use them as authentication or idempotency keys.
	 * For WebSocket RPCs this is the bounded
	 * printable-ASCII envelope id (maximum 128 characters), or a fresh safe id
	 * when an internal/malformed call has no usable envelope id. For direct
	 * HTTP/SSR work it is the adapter's per-request id. Threaded through the
	 * realtime layer's `ctx`, `ctx.platform.requestId`, and (when used)
	 * downstream task-runner work via
	 * `svelte-adapter-uws-extensions/postgres/tasks` - structured-log against
	 * it to correlate every step of one operation without piping the value
	 * through your handler signatures.
	 *
	 * @example
	 * ```js
	 * export const createOrder = live(async (ctx, input) => {
	 *   log.info({ connectionId: ctx.connectionId, requestId: ctx.requestId }, 'order received');
	 *   const order = await db.orders.create(input);
	 *   return order;
	 * });
	 * ```
	 *
	 * On custom platforms that don't set `requestId`, direct/background
	 * contexts may expose `undefined`; WebSocket RPC contexts always receive a
	 * bounded string.
	 */
	requestId: string | undefined;
	/**
	 * `null` on a client call. On a loader the server re-runs later on behalf
	 * of a topic's subscribers it names the trigger: an `invalidateOn` or
	 * `staleAfterMs` stream reload, or a per-argument `live.derived`
	 * recompute. Lets middleware skip (return without calling `next`) or
	 * label re-runs. A stream reload keeps the subscribe's `requestId`; a
	 * derived recompute's ctx carries no subscriber's.
	 */
	rerun: 'invalidateOn' | 'staleAfterMs' | 'derived' | null;
	/** Validated W3C context for this RPC/stream operation. */
	traceContext: OperationTraceContext | null;
	/** Vendor-neutral span boundary projected by the adapter, or null on older platforms. */
	trace: OperationTrace | null;

	/**
	 * Wall-clock time in epoch milliseconds, refreshed about once a second:
	 * everything in that second gets the same value, and it can be up to a
	 * second behind. Use `Date.now()` for an exact time, the difference of two
	 * `ctx.platform.monotonic()` readings for a duration and `ctx.hlc()` for an
	 * order. Where a second does not matter, this value lets a simulation with
	 * a seeded clock repeat the run exactly. It is read through the adapter
	 * platform, or from the framework's own clock when that has none.
	 *
	 * @example
	 * ```js
	 * export const invite = live((ctx) => ({ expiresAt: ctx.now() + 86_400_000 }));
	 * ```
	 */
	now: () => number;

	/**
	 * Randomness read through the injectable runtime RNG the adapter platform
	 * exposes (falling back to the framework's own runtime RNG on older
	 * adapters / mock platforms). Prefer this over `Math.random()` /
	 * `crypto.randomUUID()` inside a handler/loader so a seeded simulation
	 * harness can reproduce random-dependent output.
	 *
	 * @example
	 * ```js
	 * export const newId = live((ctx) => ({ id: ctx.random.uuid() }));
	 * ```
	 */
	random: {
		/** Uniform float in [0, 1), like `Math.random()`. */
		float(): number;
		/** Unsigned 32-bit integer. */
		u32(): number;
		/** RFC 4122 v4 UUID string. */
		uuid(): string;
		/** `n` cryptographically-strong random bytes. */
		bytes(n: number): Uint8Array;
	};

	/**
	 * A hybrid logical clock stamp for events that must order consistently
	 * across workers (or across a coarse / briefly-backward wall clock).
	 *
	 * - `wall` is a non-decreasing wall-clock value in epoch milliseconds; it
	 *   never moves backward, so a same-millisecond or backward clock read
	 *   holds the previous value.
	 * - `logical` is a tiebreaker that resets to `0` whenever `wall` advances
	 *   and increments when two stamps share a millisecond, making the
	 *   `(wall, logical)` pair a strict per-process ordering.
	 * - `nodeId` is a short, stable per-process identity; in clustered mode it
	 *   is effectively the worker identity.
	 *
	 * Comes from the adapter platform's injectable runtime when present, so a
	 * seeded simulation harness can replay causally-ordered behavior exactly;
	 * older adapters and mock platforms fall back to the framework's own
	 * runtime-backed stamp of the same shape.
	 *
	 * @example
	 * ```js
	 * export const stampEvent = live((ctx) => ({ stamp: ctx.hlc() }));
	 * ```
	 */
	hlc: () => { wall: number; logical: number; nodeId: string };

	/**
	 * Lag-compensated evaluation against the room's recorded state history.
	 * Available inside the actions of a `live.room()` (or `live.multiplayer()`)
	 * that declares a `history` config; anywhere else it throws a
	 * `VALIDATION` `LiveError` with guidance.
	 *
	 * The eval function receives the snapshot recorded closest at-or-before
	 * `commandTime` (the client-stamped moment the player acted, passed as an
	 * ordinary action argument) plus a `meta` record: `time` (the snapshot's
	 * wall time), `age` (how far back the rewind reached, ms), and `fallback`
	 * (`true` when the requested rewind could not be served and current state
	 * was used instead - an empty ring, a command older than the history
	 * window, or a nested compensate call). A missing or non-finite
	 * `commandTime` evaluates against current state with `fallback: false`.
	 *
	 * Client-supplied times are trusted only inside the window the server
	 * itself recorded: a rewind can never reach past `history.maxAgeMs`, and
	 * anything unservable falls back to current state - never the oldest
	 * marker. The stamp is compared against the server's wall clock, so it
	 * must share the server's epoch within the window budget: derive it from
	 * a server-synced clock rather than a raw device clock when client
	 * clocks cannot be trusted to be NTP-accurate.
	 *
	 * The eval function is ordinary action code: publishes inside it are
	 * delivered immediately, exactly like publishes anywhere else in an
	 * action. The recommended pattern is evaluate first, publish from the
	 * result.
	 *
	 * @example
	 * ```js
	 * export const match = live.room({
	 *   topic: (ctx, gameId) => 'match:' + gameId,
	 *   topicArgs: 1,
	 *   init: async (ctx, gameId) => games.players(gameId),
	 *   history: { capture: (gameId) => ({ players: games.positions(gameId) }) },
	 *   actions: {
	 *     async shoot(ctx, gameId, targetId, firedAt) {
	 *       const result = await ctx.compensate(firedAt, (state, meta) => {
	 *         const target = state.players[targetId];
	 *         return { hit: hitscan(state.players[ctx.user.id], target), rewoundMs: meta.age };
	 *       });
	 *       if (result.hit) ctx.publish('hit', { by: ctx.user.id, target: targetId });
	 *       return result;
	 *     }
	 *   }
	 * });
	 * ```
	 */
	compensate: <R>(
		commandTime: number | null | undefined,
		evalFn: (state: any, meta: CompensateMeta) => R | Promise<R>,
		options?: CompensateOptions
	) => Promise<R>;

	/**
	 * Arm the room's single pending alarm. Available only inside a
	 * `live.stream` (or `live.room`) declared with an `{ alarm: { onAlarm } }`
	 * config; calling it elsewhere throws. `at` is an absolute epoch-ms time. When
	 * it arrives the framework runs `onAlarm` with a fresh server ctx - even if
	 * every client has disconnected. Exactly one alarm per room: calling again
	 * replaces the pending one. A past `at` fires on the next tick.
	 *
	 * Durable across restart + cluster single-fire when a store + leader are wired
	 * via `configureAlarm`; in-memory (survives the room going idle within the
	 * process) otherwise. Await the returned promise: it resolves after durable
	 * commit and timer installation, and rejects on storage failure or when another
	 * instance reserved a newer schedule for the same room before this one committed.
	 * Capacity refusal rejects with `LiveError('ALARM_CAPACITY')` on both paths.
	 * Invalid deadlines reject with `LiveError('VALIDATION')` before mutation.
	 * Same-process writes to a room execute in invocation order.
	 *
	 * @example
	 * ```js
	 * // TTL-style cleanup: refresh on activity, fire if untouched for 30 days.
	 * await ctx.setAlarm(Date.now() + 30 * 24 * 60 * 60 * 1000);
	 * ```
	 */
	setAlarm: (at: number) => Promise<void>;

	/** The locally acknowledged timer's epoch-ms time, or null; does not read storage. */
	getAlarm: () => number | null;

	/** Await durable cancellation of the observed generation; a newer schedule is preserved. */
	deleteAlarm: () => Promise<void>;

	/**
	 * Fire-time visibility, present ONLY inside `onAlarm`: the scheduled
	 * deadline (`at`), the wall time observed at dispatch (`firedAt`), how late that
	 * is (`lateMs`, >= 0), and whether the cross-restart recovery poll rather
	 * than the precise in-memory timer fired it (`recovered`). If the clock moves
	 * below `at` during a durable claim, `firedAt` is the wall time at which
	 * the worker observed that the alarm was due. A recovered
	 * alarm can run arbitrarily late - check `lateMs` before a time-sensitive
	 * action, or declare `alarm.misfireMs` to skip stale fires declaratively.
	 */
	alarm?: {
		at: number; firedAt: number; lateMs: number; recovered: boolean;
		/** Durable generation and stable effect key; null for in-memory alarms. */
		generation: string | null;
		idempotencyKey: string | null;
		/** Starts at one and increases when the same durable generation is requeued. */
		attempt: number;
	};

	/**
	 * The room's current owner identity key, or `null` when the room has none.
	 * Available only inside the actions of a `live.room` / `live.multiplayer`
	 * declared with `owner: true`.
	 */
	owner?: () => Promise<string | null>;

	/**
	 * Whether the calling identity currently holds the room's owner role.
	 * Available only inside the actions of a room declared with `owner: true`.
	 */
	isOwner?: () => Promise<boolean>;

	/**
	 * Hand the owner role to another member of the room. The caller must hold
	 * the role and the target must be a current member; a refused transfer
	 * returns `false` and changes nothing. A successful transfer publishes the
	 * handoff on the room's owner stream and fires `onOwnerChange`. Available
	 * only inside the actions of a room declared with `owner: true`.
	 */
	transferOwner?: (to: string) => Promise<boolean>;
}

/**
 * Snapshot metadata handed to a `ctx.compensate()` eval function.
 */
export interface CompensateMeta {
	/** Wall time (epoch ms) of the snapshot the eval function received. */
	time: number;
	/** How far back the rewind reached, in milliseconds (`0` for current state). */
	age: number;
	/**
	 * `true` when a requested rewind could not be served and current state was
	 * evaluated instead (empty ring, command older than the history window, or
	 * a nested compensate call).
	 */
	fallback: boolean;
}

/**
 * Options for `ctx.compensate()`.
 */
export interface CompensateOptions {
	/**
	 * Skip the ring lookup when the command time is within this many
	 * milliseconds of now and evaluate a fresh capture of current state
	 * instead - fresh commands see fresh state. Semantic, not a perf knob:
	 * the fresh path still pays one capture.
	 * @default 0
	 */
	tolerance?: number;
}

/**
 * History config for `live.room()` / `live.multiplayer()`: a bounded,
 * per-topic ring of app-captured state snapshots backing `ctx.compensate()`.
 * The app owns what a snapshot contains; the framework owns the ring.
 */
export interface RoomHistoryConfig {
	/**
	 * Snapshot of the room's authoritative state, recorded after every
	 * successful action on the room. Receives only the room-identifying
	 * arguments - deliberately no ctx: a snapshot is served to EVERY room
	 * member's later evaluations, so it must be room-global, and an API that
	 * cannot see the acting user cannot accidentally record one user's
	 * private view into state another user will read. Return plain data
	 * (objects/arrays) synchronously - the framework freezes each snapshot
	 * (deeply in dev, so accidental mutation throws at the mutation site).
	 * Capture every field your evaluation (and any client prediction
	 * reconciliation) reads: position-only snapshots are sufficient for
	 * hitscan but not for replaying movement.
	 */
	capture: (...roomArgs: any[]) => any;
	/** Ring capacity in snapshots per room topic. @default 300 */
	maxEntries?: number;
	/**
	 * Rewind window in milliseconds: entries older than this are evicted and
	 * unreachable. Production game servers run 500-2000ms; longer windows
	 * widen the advantage a high-latency client gets against moving targets.
	 * @default 2000
	 */
	maxAgeMs?: number;
	/** Concurrently-tracked room topics; least-recently-used is evicted. @default 100 */
	maxTopics?: number;
}

/** Values a callback can return when the server needs its result immediately. */
type SynchronousOptionValue = string | number | boolean | bigint | symbol | void | null | (object & { then?: never });

/**
 * Options for `live.stream()`.
 */
export interface StreamAlarmConfig {
	/**
	 * Stable resolver identity persisted with durable alarms. Keep this value
	 * unchanged when renaming the stream RPC path so both forward deployment and
	 * rollback can recover in-flight rows. Stage the id before the first path
	 * rename and keep the old release deployable until every pre-id row has fired,
	 * been cancelled, or been explicitly drained.
	 */
	id?: string;
	/**
	 * Runs when a handler's `ctx.setAlarm(at)` reaches its scheduled time - with a
	 * fresh server ctx, even if every client has disconnected. `ctx.publish(event,
	 * data)` inside it publishes to this room; `ctx.setAlarm(...)` re-arms it.
	 *
	 * Inside the handler, `ctx.alarm` carries fire-time visibility:
	 * `{ at, firedAt, lateMs, recovered }` - the scheduled deadline, the
	 * dispatch timestamp described by `LiveContext.alarm`, its lateness, and whether the cross-restart
	 * recovery poll (rather than the precise in-memory timer) fired it. A
	 * restart-recovered alarm can run arbitrarily late; check `ctx.alarm.lateMs`
	 * when the action is time-sensitive.
	 */
	onAlarm: (ctx: RoomActionContext) => void | Promise<void>;
	/**
	 * Misfire threshold in ms. When set, an alarm that fires later than its
	 * scheduled time plus this threshold is SKIPPED instead of run (the durable
	 * row is still consumed, so a stale alarm is spent, not retried forever).
	 * Unset (the default) keeps fire-when-late: a delayed or restart-recovered
	 * alarm always runs, which is right for TTL cleanup and reminders; set a
	 * threshold when a late fire would be wrong (auction close, game round end).
	 */
	misfireMs?: number;
}

/**
 * Redaction mode for a single field in a {@link PiiRedactConfig}.
 *
 * - `omit` - delete the key.
 * - `mask` - replace the value with `'***'` regardless of type.
 * - `hash` - replace the value with a short stable HMAC-SHA256 pseudonym
 *   (join-without-identity for analytics); requires `hashSalt`.
 */
export type PiiRedactMode = 'omit' | 'mask' | 'hash';

/**
 * Declarative form of the `piiRedact` stream option.
 *
 * Field rules are matched by key NAME at ANY nesting depth. `defaults`
 * (default `true`) additionally strips the built-in sensitive-key set
 * (token/secret/password/auth/session/cookie/jwt/credential) via omit;
 * explicit `fields` entries always win over the default strip. `hashSalt` is
 * required when any field uses `'hash'` - it keys the pseudonym so it is
 * stable across restarts and cluster instances yet not reversible. Any other
 * key throws at declaration.
 */
export interface PiiRedactRules {
	fields?: Record<string, PiiRedactMode>;
	defaults?: boolean;
	hashSalt?: string;
}

/**
 * Configuration for the `piiRedact` stream option (uniform wire-egress
 * redaction). Either `true` (strip the default sensitive-key set), a custom
 * `(data) => projection` redactor, or declarative {@link PiiRedactRules}.
 */
export type PiiRedactConfig = true | ((data: any) => any) | PiiRedactRules;

export interface StreamOptions<
	Schema extends ValidationSchema | undefined = ValidationSchema | undefined, Projection = any, Rules extends true | PiiRedactRules = true | PiiRedactRules, Redacted = any
> extends LiveOptions {
	/**
	 * Surface addressing scope. Defaults to `'tenant'` (isolated per caller tenant).
	 * Set to `'shared'` to unite unscoped visitors and all tenants on one shared
	 * `@s/<logical>` wire topic while keeping `ctx.tenantId` intact for authorization.
	 * @default 'tenant'
	 */
	scope?: SurfaceScope;
	/** Client pending indicator delay in integer milliseconds (0..2147483647). Default 100; 0 is immediate. Use a numeric literal. */
	pendingDelay?: number;
	/**
	 * Per-room alarm. When set, a handler can call `ctx.setAlarm(at)`
	 * to schedule a one-shot wake-up that runs `onAlarm` at time `at`, even if the
	 * room has gone idle. Exactly one pending alarm per room. Durable + cluster
	 * single-fire when a store + leader are wired via `configureAlarm`.
	 */
	alarm?: StreamAlarmConfig;

	/**
	 * Merge strategy for live updates.
	 * - `'crud'` - append/update/delete by key (default)
	 * - `'latest'` - ring buffer of last N events
	 * - `'set'` - replace entire value
	 * - `'presence'` - presence join/leave tracking by key
	 * - `'cursor'` - cursor position tracking by key
	 * @default 'crud'
	 */
	merge?: 'crud' | 'latest' | 'set' | 'presence' | 'cursor';

	/**
	 * Key field for `crud` merge mode.
	 * @default 'id'
	 */
	key?: string;

	/**
	 * `crud` only: the row field that orders writes to one row. The publisher
	 * sets it from a monotonic source (a counter in the shared store, a row
	 * revision); a `created` or `updated` row whose version is not greater
	 * than the held row's is dropped, and a `deleted` below it is ignored.
	 * Whole numbers compare by value, also as text, which is how database
	 * drivers return a BIGINT column. Other text (ULIDs, ISO times) compares by
	 * character and needs a fixed width. A row without a comparable version
	 * applies. An `updated` for a row the page does not have is ignored, so
	 * publish saves that can meet another server or worker as `created`.
	 * Without it, crud applies writes in arrival order, and
	 * `seq` cannot order them: it numbers delivery per subscriber.
	 */
	rowVersion?: string;

	/**
	 * Prepend new items instead of appending (crud mode only).
	 * @default false
	 */
	prepend?: boolean;

	/**
	 * Initial window size for `crud` and `latest`. The oldest items are
	 * dropped once the window fills. For `latest` and for `crud` with
	 * `prepend: true`, `loadMore()` expands the window to retain fetched
	 * history until the next full snapshot or session reset.
	 *
	 * For `latest`, defaults to 50. For `crud`, defaults to 0 (unlimited).
	 */
	max?: number;

	/**
	 * Enable replay on reconnection. A cursor resumes only when the buffer's
	 * checked read covers every missed event in the same generation. Live frames
	 * without generation proof still update the view and require a snapshot on
	 * the next resume. If the buffer was reset, trimmed, or lacks checked reads, the loader
	 * supplies a fresh snapshot. No effect together with `coalesceBy`, whose values
	 * are not stored: there the loader answers every resume.
	 * @default false
	 */
	replay?: boolean | { size?: number };

	/**
	 * Called when a client subscribes to this stream.
	 * Receives the context and resolved topic string.
	 */
	onSubscribe?(ctx: LiveContext, topic: string): void | Promise<void>;

	/**
	 * Called when a client disconnects from this stream. Fires for both
	 * static and dynamic topics.
	 *
	 * `remainingSubscribers` is the count of OTHER WebSockets still
	 * holding a realtime-stream subscription to this topic after the
	 * current one drops, when the hook runs. When several leave at once,
	 * only the last hook gets zero. Use it to tear down upstream resources when
	 * the last subscriber leaves:
	 *
	 * ```js
	 * live.stream(
	 *   (ctx, room) => `feed:${room}`,
	 *   loader,
	 *   {
	 *     onSubscribe: (ctx, topic) => startUpstream(topic),
	 *     onUnsubscribe: (ctx, topic, remaining) => {
	 *       if (remaining === 0) stopUpstream(topic);
	 *     }
	 *   }
	 * );
	 * ```
	 *
	 * The hook fires once per logical subscription on the dropping
	 * connection (mirroring the per-sub `onSubscribe` firings). Every
	 * firing for one drain sees the same `remainingSubscribers` value.
	 */
	onUnsubscribe?(ctx: LiveContext, topic: string, remainingSubscribers: number): void | Promise<void>;

	/**
	 * Subscribe-time access predicate. Checked once when a client subscribes.
	 * Return `false` (or a `Promise` resolving to `false`) to deny the
	 * subscription with an "Access denied" error. The framework awaits the
	 * return before inspecting it, so async predicates that consult a DB
	 * or session store are safe.
	 *
	 * After that every subscriber of a topic receives every event on it. Give rows
	 * that not everybody may see a topic of their own, per user or group, such as
	 * `(ctx) => 'tasks:' + ctx.user.id`, or check each delivery with
	 * `realtime({ authorizeDelivery })`. `pipe.filter()` filters the first load
	 * only, and `transform` gives every subscriber the same result.
	 *
	 * Receives the stream's call arguments after `ctx` - for a dynamic topic
	 * like `live.stream('doc:current', ...)` subscribed as `doc(docId)`, the
	 * predicate is called `filter(ctx, docId)`, so per-argument authorization
	 * needs no re-parse of the topic string.
	 */
	filter?(ctx: LiveContext, ...args: any[]): boolean | Promise<boolean>;

	/**
	 * Subscribe-time access predicate (alias for `filter`). Sync or async.
	 * Receives the stream's call arguments after `ctx`, same as `filter`, and
	 * like it decides only who may subscribe, not who gets which event.
	 * Use `live.access` helpers to build predicates.
	 */
	access?(ctx: LiveContext, ...args: any[]): boolean | Promise<boolean>;

	/**
	 * Schema version number. Increment when the data shape changes.
	 * Clients send their version on reconnect; the server applies migrations if behind.
	 */
	version?: number;

	/**
	 * Migration functions keyed by the version to migrate FROM.
	 * E.g., `{ 1: (item) => ({ ...item, newField: 'default' }) }` migrates v1 to v2.
	 * Each function must return a row synchronously. An async function is refused
	 * at declaration; a returned promise fails that subscriber's answer.
	 */
	migrate?: Record<number, (item: any) => SynchronousOptionValue>;

	/**
	 * Delta sync configuration for efficient reconnection. Two orthogonal modes:
	 *
	 * - **Schema-version delta** (`version` + `diff`): client sends its
	 *   `version`; server compares and sends only the items that changed
	 *   since that version. Useful when the data shape has a coarse
	 *   version stamp (e.g., a `last_modified_at` aggregate).
	 *
	 * - **Seq-based delta** (`fromSeq`): a bridge to the application log. On a resume the server calls
	 *   `fromSeq(clientSeq, ctx, ...args)` to fetch missed events from the
	 *   durable store (e.g., Postgres). With replay enabled, a complete application-numbered
	 *   buffer read answers first. A gap or failed read uses this hook.
	 *
	 *   Returning `null`/`undefined` falls through to rehydrate. Returning
	 *   `[]` means "nothing missed" (no-op for the client). The client resumes
	 *   from the `seq` of the last event it received, so publish every live
	 *   event of the stream with the same number:
	 *   `ctx.publish(topic, 'created', row, { seq: row.seq })`. With several
	 *   worker threads the number needs `realtime({ bus })`, or a source of your
	 *   own that hands the event to every worker, which publishes it with
	 *   `{ seq: row.seq, relay: false }`.
	 *   A full loader snapshot clears any cursor it cannot verify.
	 *
	 * Every hook receives, after its cursor, the `ctx` and arguments the
	 * loader receives. A stream with a topic factory reads only the changes of
	 * the topic they name; a hook that ignores them would answer every
	 * subscriber with every topic's changes, and declaring one with at most
	 * one parameter on such a stream warns in dev.
	 */
	delta?: {
		/**
		 * Return the current version of this topic's data. Must be fast. It has to
		 * change with every write, deletes included, and never return to an earlier
		 * value, like the number of the last entry in a change log. With a hash,
		 * `diff` has to return `null`.
		 */
		version?(ctx: LiveContext, ...args: any[]): any | Promise<any>;
		/**
		 * Return the original rows changed since that version, and each deleted one as
		 * its key with `_deleted: true`. A row that is left out stays on the page.
		 * Return null when the changes are not all known any more, and always with a
		 * merge other than `crud`, which would show rows twice or leave them out: the
		 * client then tries sequence recovery or loads everything. Keep projected keys
		 * and row order intact in a custom redactor. Piped streams reload on a version
		 * change.
		 */
		diff?(sinceVersion: any, ctx: LiveContext, ...args: any[]): any[] | Promise<any[] | null> | null;
		/**
		 * Read missed events when a complete replay is unavailable. Returns the `{ event, data, seq }` envelopes the client
		 * missed, oldest first, or `null`/`undefined` to reload. Supply the original
		 * payload in `data` for projection and redaction as on a live publish.
		 *
		 * @example
		 * ```js
		 * delta: {
		 *   fromSeq: async (sinceSeq, ctx, orgId) => {
		 *     const rows = await db.audit
		 *       .where({ orgId })
		 *       .where('seq', '>', sinceSeq)
		 *       .orderBy('seq', 'asc')
		 *       .get();
		 *     return rows.map((row) => ({ event: 'created', data: row, seq: row.seq }));
		 *   }
		 * }
		 * ```
		 */
		fromSeq?(sinceSeq: number, ctx: LiveContext, ...args: any[]): any[] | null | undefined | Promise<any[] | null | undefined>;
	};

	/**
	 * Schema validating the stream's arguments. Runs at subscribe time
	 * BEFORE topic resolution - prevents topic injection via malformed
	 * dynamic-topic args. Accepts any Standard Schema-compatible schema
	 * (https://standardschema.dev/), Zod, ArkType, Valibot v1+, etc.
	 *
	 * Schema validates the WHOLE args tuple (use `z.tuple([...])` or the
	 * equivalent in your schema library). Validated/coerced args reach
	 * the topic function and the loader.
	 *
	 * Validation failures reject the subscribe with code `VALIDATION` and
	 * a populated `issues` array, matching the `live.validated()` shape.
	 *
	 * @example
	 * ```js
	 * import { z } from 'zod';
	 * export const auditFeed = live.stream(
	 *   (ctx, orgId) => `audit:${orgId}`,
	 *   async (ctx, orgId) => loadFeed(orgId),
	 *   { args: z.tuple([z.string().uuid()]) }
	 * );
	 * ```
	 */
	args?: Schema;

	/**
	 * Class of service for pressure-aware shedding. Names a class registered
	 * via `live.admission({ classes })`. When the adapter reports pressure
	 * matching the class's rule, new subscribes to this stream are rejected
	 * with `OVERLOADED`, and their pages ask again until the pressure is
	 * gone. Existing subscribers are unaffected.
	 *
	 * @example
	 * ```js
	 * export const browseList = live.stream('browse:list', loader, {
	 *   merge: 'crud',
	 *   classOfService: 'background'   // shed first under any pressure
	 * });
	 * ```
	 */
	classOfService?: string;

	/**
	 * Server-side projection applied to the loader result, changed rows from
	 * `delta.diff`, each `delta.fromSeq` payload and live publishes, those on
	 * `platform.publish`, `batch`, `publishBatched` and `topic()` too. Lets
	 * you ship a wide row from the database and emit a narrow shape on
	 * the wire (typically 80-90% payload reduction on data-heavy streams).
	 *
	 * Applied per-item for array data (covers `crud`, `latest`,
	 * `presence`, `cursor` merges) and to the whole value for non-array
	 * data (covers `set` merge). Paginated loader responses
	 * (`{ data, hasMore, cursor }`) transform `.data` only.
	 *
	 * Must be synchronous. `coalesceBy` reads the original value.
	 * Register declarations on every publisher. Opaque factories need
	 * `transformTopic` to cover publishes without a local subscription.
	 *
	 * @example
	 * ```js
	 * export const auditFeed = live.stream(
	 *   (ctx, orgId) => `audit:${orgId}`,
	 *   async (ctx, orgId) => db.auditRows.recent(orgId, 50),
	 *   {
	 *     merge: 'crud', key: 'id',
	 *     transform: (row) => ({
	 *       id: row.record_id,
	 *       op: row.operation,
	 *       at: row.changed_at
	 *     })
	 *   }
	 * );
	 * ```
	 */
	transform?(data: any): Projection;

	/**
	 * Pure synchronous selector for a transformed topic factory. Match its
	 * entire family of names without the tenant prefix. Use it when the
	 * factory depends on context or cannot be inferred from string arguments.
	 * Replaces inference. Exact static names take priority. Other dynamic
	 * families must be disjoint.
	 */
	transformTopic?: (logicalTopic: string) => boolean;

	/**
	 * PII / sensitive-field redaction applied to this stream's wire egress,
	 * UNIFORMLY for every subscriber. Redaction runs immediately AFTER
	 * `transform` and BEFORE the data reaches the replay buffer or the
	 * fan-out, so raw PII never rests in the replay store and resume/gap-fill
	 * cannot leak it. It applies to the initial load, live publishes (also on
	 * `platform.publish`, `batch`, `publishBatched` and `topic()`), server-pushed
	 * reloads (stale / invalidation), and replay. `platform.send`, `sendTo` and
	 * the wire publishes send what you pass.
	 *
	 * For per-audience differences (admins see a field, members do not),
	 * compose with `guard` + separate streams - redaction here is uniform by
	 * design, which is what preserves native fan-out and the redact-before-
	 * buffer guarantee.
	 *
	 * Fail-closed: a throwing redactor drops the publish (or nulls the initial
	 * data) rather than broadcasting un-redacted fields. Field rules match by
	 * key NAME at any nesting depth.
	 *
	 * - `true` - strip the default sensitive-key set
	 *   (token/secret/password/auth/session/cookie/jwt/credential), omit mode.
	 * - `(data) => projection` - a custom redactor (use for scalar payloads).
	 * - `{ fields, defaults?, hashSalt? }` - declarative per-field modes.
	 *   Use a plain or null-prototype object. Own rules are read on each
	 *   projection. Supply hashSalt up front for later hash rules.
	 *
	 * Built-in projections preserve dates, unbox scalar wrappers and skip
	 * functions and custom toJSON methods. HTTP(S) URL objects retain only
	 * the origin and path. Other URL objects become {}. URL strings pass
	 * through unchanged unless a field rule applies.
	 *
	 * @example
	 * ```js
	 * live.stream(topic, loader, {
	 *   piiRedact: { fields: { email: 'mask', ssn: 'omit', userId: 'hash' }, hashSalt: env.PII_SALT }
	 * });
	 * ```
	 */
	piiRedact?: Rules | ((data: any) => Redacted);

	/**
	 * Coalesce-key extractor for publishes to this stream's topic.
	 *
	 * When set, every `ctx.publish(topic, event, data)` for this topic fans
	 * out via the adapter's per-socket `sendCoalesced` instead of broadcasting
	 * via `publish`. Each subscriber holds at most one pending message per
	 * `(topic, coalesceBy(data))` key: if a newer publish for the same key
	 * arrives before the previous frame drains to the wire, the older value
	 * is dropped in place. Latest value wins.
	 *
	 * Use for high-frequency latest-value streams (auction prices, cursor
	 * positions, presence state, scrub positions). For at-least-once delivery
	 * leave this option unset.
	 *
	 * The extractor must be synchronous and total (no throws on valid data).
	 * Returning `null` or `undefined` collapses to a single per-topic key.
	 *
	 * Static topics and pure, context-independent literal-prefix factories with
	 * single-segment string arguments keep relaying coalesced through a platform
	 * with `relayCoalesced` when this instance has no local subscribers.
	 * A factory may run again on publish to verify a topic and must be side-effect free.
	 * The origin relays the original-data key and transformed payload.
	 * Context-dependent factories need a local subscription to resolve metadata.
	 *
	 * Subscribers tracked via the standard stream subscribe path are
	 * fanned-out automatically. Manual `ws.subscribe()` to a coalescing
	 * topic is unsupported.
	 *
	 * @example
	 * ```js
	 * export const auctionPrice = live.stream(
	 *   (ctx, auctionId) => `auction:${auctionId}`,
	 *   async (ctx, auctionId) => loadCurrentPrice(auctionId),
	 *   { merge: 'set', coalesceBy: (data) => data.auctionId }
	 * );
	 * ```
	 */
	coalesceBy?(data: any): string | number | null | undefined;

	/**
	 * Mark this stream as volatile - intentionally fire-and-forget. Wire-level
	 * "drop on backpressure" is the adapter's default behavior (uWS skips any
	 * subscriber whose outbound buffer is over `maxBackpressure`, default
	 * 1 MB), so volatile is mostly an intent declaration. The realtime side
	 * uses it to disable per-event seq stamping for this topic, which means
	 * a reconnect carrying `lastSeenSeq` won't try to backfill the gaps. That
	 * is correct for cursor positions, telemetry pings and other streams where
	 * a missed frame is simply gone.
	 *
	 * Cannot combine with `coalesceBy` (latest-value-wins requires a queue;
	 * volatile drops on backpressure - the two are different intents).
	 * Cannot combine with `replay` (volatile messages aren't buffered for
	 * resume).
	 *
	 * @example
	 * ```js
	 * export const cursors = live.stream(
	 *   (ctx, roomId) => `pointers:${roomId}`,
	 *   loader,
	 *   { merge: 'cursor', volatile: true }
	 * );
	 * ```
	 */
	volatile?: boolean;

	/**
	 * Per-topic staleness watchdog. If no event arrives on the topic
	 * for `staleAfterMs`, the realtime layer
	 * re-runs this stream's loader and broadcasts the result as a
	 * `refreshed` event. The client merges `refreshed` as a full-state
	 * replacement across every merge strategy.
	 *
	 * Watchdog state is per-topic, not per-subscriber. Multiple
	 * subscribers to the same topic share one timer; the timer arms on
	 * the first subscribe for the topic and clears when the last
	 * subscriber leaves. The reload runs once under one current
	 * subscriber's `ctx` and `args` (skipping a subscriber whose auth
	 * check throws `UNAUTHENTICATED` or `FORBIDDEN` to try the next
	 * binding) and broadcasts `refreshed` to every subscriber of the
	 * topic. Because the broadcast is shared, the loader's output must
	 * be identical for all subscribers of that topic - use a per-viewer
	 * dynamic topic for user-specific data, and do not combine
	 * `staleAfterMs` with per-subscriber `pipe` transforms such as
	 * `pipe.filter` (refused with `VALIDATION` at declaration).
	 *
	 * Every event on the topic restarts the window, also one from another
	 * server or from a database trigger. A dev-only static heuristic warns when the
	 * loader's own source reads `ctx.user`, `ctx.ws`, or `getIdentityKey(ctx)`
	 * on a shared topic (indirect helper calls are not traced). On reload,
	 * `onError` fires for non-auth loader throws or when every bound
	 * subscriber is refused (`UNAUTHENTICATED`/`FORBIDDEN`); if an earlier
	 * refused binding is skipped and a later binding succeeds, `onError` does
	 * not fire. The watchdog re-arms on failure so transient errors don't
	 * leave the topic permanently stale.
	 *
	 * Useful for streams whose underlying source can quietly stop
	 * emitting (a CDC connection drops, a polling loop stalls, an
	 * upstream cache evicts the key). Pairs naturally with `onError`
	 * for observability into the reload itself.
	 *
	 * Must be a positive finite number of milliseconds.
	 *
	 * @example
	 * ```js
	 * export const auditFeed = live.stream(
	 *   (ctx, orgId) => `audit:${orgId}`,
	 *   async (ctx, orgId) => loadAudit(orgId),
	 *   {
	 *     merge: 'crud',
	 *     key: 'id',
	 *     staleAfterMs: 30_000,
	 *     onError: (err, ctx, topic) => log.warn({ err, topic }, 'audit reload failed')
	 *   }
	 * );
	 * ```
	 */
	staleAfterMs?: number;

	/**
	 * Topic pattern(s) that invalidate this stream's cached load. When an
	 * accepted application publish on this worker hits a matching topic, the
	 * loader reloads even without source-topic subscribers. Supported publishers
	 * are `ctx.publish`, `ctx.batch`, `ctx.publishBatched`, server `publish()`,
	 * inbound webhook publications, and cron return values. Deferred publish
	 * helpers, raw adapter publishes, and incoming bus events bypass invalidation.
	 * Each reload runs once under a current subscriber (skipping subscribers refused
	 * with `UNAUTHENTICATED` or `FORBIDDEN` to try the next binding) and a
	 * `refreshed` event is broadcast to every subscriber of the topic. The
	 * resulting `refreshed` event does not trigger another reload. A single
	 * glob-style pattern, or an array of them. Because the broadcast is
	 * shared, loader output must be identical across subscribers of the
	 * topic and per-subscriber `pipe` transforms such as `pipe.filter` are
	 * refused at declaration.
	 */
	invalidateOn?: string | string[];

	/**
	 * Per-stream error observer. Called when the loader throws, on
	 * the initial subscribe path, the `.load()` SSR path, or a background
	 * reload (`staleAfterMs` / `invalidateOn`) when a non-auth error occurs
	 * or every bound subscriber is refused (`UNAUTHENTICATED`/`FORBIDDEN`).
	 * Receives the thrown error, the `ctx` available at the call site,
	 * and the resolved topic string when available.
	 *
	 * Observer-only: it may be async, nobody waits for it, and a throw or
	 * a rejection is ignored, so a buggy logger never breaks the original
	 * error path.
	 * The original error continues to propagate to the caller (or, on
	 * stale-reload, drives the timer re-arm). Sibling to the global
	 * `onError` setter - per-stream observers fire alongside the
	 * global one, not instead of it.
	 *
	 * Apps that want a topic-scoped degraded signal can `ctx.publish`
	 * a `__system:<topic>` event from inside the handler:
	 *
	 * ```js
	 * onError: (err, ctx, topic) => {
	 *   ctx.publish(`__system:${topic}`, 'degraded', { reason: err.message });
	 * }
	 * ```
	 *
	 * Existing 2-argument `(err, ctx) => void` handlers continue to
	 * work; the `topic` arg is silently ignored.
	 */
	onError?(err: unknown, ctx: LiveContext, topic?: string): void | Promise<void>;
}

/**
 * Options for `handleRpc()`.
 */
export interface HandleRpcOptions {
	/**
	 * Optional async hook that runs after the guard but before the live function.
	 * Throw `LiveError` to reject the call.
	 * Use for rate limiting, logging, metrics.
	 * These options apply to RPCs routed through `handleRpc()`. To share the
	 * policy with binary smooth commands, configure the message hook through
	 * `realtime({ message: createMessage(options) })` and export its `open` hook.
	 */
	beforeExecute?(ws: WebSocket<RegisteredUser>, rpcPath: string, args: any[]): Promise<void> | void;

	/**
	 * Called when an RPC handler throws a non-LiveError or context creation fails.
	 * Context creation failures pass null because no LiveContext was admitted.
	 * Use for server-side error reporting (Sentry, logging, etc.). It may be
	 * async: nobody waits for it, and its own failure is ignored.
	 */
	onError?(path: string, error: unknown, ctx: LiveContext | null): void | Promise<void>;

	/**
	 * Maximum nesting depth allowed in an inbound RPC envelope. Envelopes
	 * whose parsed JSON has any descendant deeper than this are dropped at
	 * ingress (the same path as malformed JSON). Defense in depth against
	 * downstream handlers / instrumentation that recursively walk the
	 * parsed object and would stack-overflow on pathological depth.
	 *
	 * The adapter's `maxPayloadLength` (default 1 MB) is the primary cap
	 * - it bounds the bytes `JSON.parse` ever sees. This is a second
	 * line of defense for the post-parse shape.
	 *
	 * A number above 0 or `Infinity`. `0` and `NaN` mean the default. With a
	 * value that is no number, such as `'deep'`, every `handleRpc` call throws.
	 *
	 * @default 64
	 */
	maxEnvelopeDepth?: number;
}

/**
 * Options for `createMessage()`.
 */
export interface CreateMessageOptions {
	/**
	 * Transform the platform before passing to `handleRpc`, for example to give
	 * handlers another member on `ctx.platform`. Not for a Redis bus: that belongs
	 * in `realtime({ bus })`, which relays every publish once and starts the
	 * subscriber. With a bus, development warns once about any callback here.
	 * The wrapper gets rows after the stream's `transform` and `piiRedact`. Pass
	 * them on unchanged: the platform given here projects a row it does not know.
	 * The publish methods of the returned object are replaced for that.
	 * Also runs on binary smooth commands when this hook is configured in
	 * `realtime({ message: createMessage(options) })` and its `open` hook is
	 * exported. If the transform throws, that frame is refused without running any handler
	 * (`smooth.command.frame-refused` with reason `platform`).
	 *
	 * @example
	 * ```js
	 * createMessage({
	 *   // Handlers called through this hook read it as ctx.platform.audit.
	 *   platform: (platform) => Object.assign(Object.create(platform), { audit })
	 * })
	 * ```
	 */
	platform?(platform: Platform): Platform;

	/**
	 * Optional async hook that runs before each RPC call.
	 * Throw `LiveError` to reject.
	 * Binary smooth command frames run it too, with the path and args the JSON
	 * command call would pass, and on the platform this hook's transform returns.
	 */
	beforeExecute?(ws: WebSocket<RegisteredUser>, rpcPath: string, args: any[]): Promise<void> | void;

	/**
	 * Called when an RPC handler throws a non-LiveError or context creation fails.
	 * Context creation failures pass null because no LiveContext was admitted.
	 * Use for server-side error reporting (Sentry, logging, etc.). It may be
	 * async: nobody waits for it, and its own failure is ignored.
	 */
	onError?(path: string, error: unknown, ctx: LiveContext | null): void | Promise<void>;

	/**
	 * Called when a non-RPC text frame parses as a JSON object envelope.
	 * The framework runs `TextDecoder + JSON.parse` once (or, when the
	 * adapter already parsed the frame for its own control-message routing,
	 * uses the adapter-forwarded value directly - one parse total), and
	 * hands the parsed value to this callback.
	 *
	 * Hand every frame to the `hooks.message` of each cursor and presence
	 * instance you created with `createCursor` and `createPresence`, from the
	 * adapter's plugins or the Redis extensions. Each ignores what is not its
	 * own. Pass the value as `data` and as `msg`: together all of them read it.
	 *
	 * With several adapters installed, tell TypeScript which one supplies
	 * the socket. For the uWS plugins below, put this in `src/app.d.ts`
	 * unless your `App.Platform` already selects uWS:
	 *
	 * ```ts
	 * import 'svelte-realtime/server';
	 * declare module 'svelte-realtime/server' {
	 *   interface Register { adapter: 'svelte-adapter-uws' }
	 * }
	 * ```
	 *
	 * Frames that don't look like a JSON object (first byte not `{`),
	 * fail to parse, or sit at nesting depth greater than `maxJsonDepth`,
	 * fall through to `onUnhandled` with the original raw bytes.
	 *
	 * The adapter's `websocket.maxPayloadLength` already bounds the bytes
	 * `JSON.parse` ever sees, so there's no separate size cap here.
	 *
	 * May be async. A failure, thrown or rejected, is reported by the adapter
	 * and closes this connection with code 1011, so catch what you expect.
	 *
	 * @example
	 * ```js
	 * createMessage({
	 *   onJsonMessage(ws, msg, platform) {
	 *     const ctx = { data: msg, msg, platform };
	 *     cursors.hooks.message(ws, ctx);
	 *     presence.hooks.message(ws, ctx);
	 *   }
	 * })
	 * ```
	 */
	onJsonMessage?(ws: WebSocket<RegisteredUser>, msg: any, platform: Platform): void | Promise<void>;

	/**
	 * Maximum nesting depth allowed in a parsed `onJsonMessage` envelope.
	 * Frames deeper than this fall through to `onUnhandled` unparsed.
	 * Mirrors `handleRpc`'s `maxEnvelopeDepth` semantics; same default. A
	 * value that is no number throws in `createMessage()`.
	 *
	 * @default 64
	 */
	maxJsonDepth?: number;

	/**
	 * Called when a message is not an RPC request and either no
	 * `onJsonMessage` is set, or the frame is binary / non-JSON / parses
	 * to a non-object / exceeds `maxJsonDepth`.
	 * Use for mixing RPC with custom message handling. May be async; a
	 * failure closes this connection with code 1011, as for `onJsonMessage`.
	 */
	onUnhandled?(ws: WebSocket<RegisteredUser>, data: ArrayBuffer, platform: Platform): void | Promise<void>;
}

/**
 * Object-style metric factories. The extensions registry can also be passed
 * directly to `live.metrics()` without an adapter (see `docs/metrics.md`).
 */
export interface MetricsRegistry {
	serialize?(): string | Promise<string>;
	counter(opts: { name: string; help: string; labelNames?: string[] }): {
		inc(labels?: Record<string, string | number>): void;
	};
	histogram(opts: { name: string; help: string; labelNames?: string[]; buckets?: number[] }): {
		observe(labels: Record<string, string | number>, value: number): void;
	};
	gauge(opts: { name: string; help: string; labelNames?: string[] }): {
		inc(): void;
		dec(): void;
		/**
		 * Write a value, labelled or not. The background work gauges, the lock
		 * waiter gauge and the performance budget gauge are written this way;
		 * a gauge without it leaves them empty. Realtime supplies string labels.
		 */
		set?: {
			(value: number): void;
			(labels: Record<string, string>, value: number): void;
		};
	};
}

/** Positional factories returned by `createMetrics()` in the Prometheus extension. */
interface PrometheusRegistry {
	counter(name: string, help: string, labelNames?: string[]): ReturnType<MetricsRegistry['counter']>;
	gauge(name: string, help: string, labelNames?: string[]): ReturnType<MetricsRegistry['gauge']>;
	histogram(name: string, help: string, options: { labelNames?: string[]; buckets?: number[] }): ReturnType<MetricsRegistry['histogram']>;
	serialize(): string;
	tokenEquals(presented: unknown, expected: unknown): boolean;
	mapTopic(topic: string): string;
}

/**
 * Options for `live(fn, options)`.
 */
export interface LiveOptions {
	/**
	 * Default client request budget in milliseconds (integer, 1..2147483647).
	 * The generated client stub waits this long before rejecting with
	 * TIMEOUT; `.with({ timeout })` on a call overrides it, and functions that
	 * declare none use `configure({ timeout })`. For `live()`,
	 * `live.stream()` and `live.binary()` it is the call's budget on the
	 * server too: `ctx.abortSignal` fires within one 250 ms tick after it,
	 * where a function without one uses `realtime({ rpc: { timeout } })`
	 * (default 30000). For `live.upload()` it is enforced on the server as a
	 * total upload deadline (unset by default; fires `TIMEOUT` and aborts
	 * `ctx.abortSignal`). A per-call `.with({ timeout })` changes only the
	 * client's budget; the budget is not sent with the call.
	 */
	timeout?: number;
	/**
	 * Calls of this function that may run at once in a worker; further calls
	 * wait in the shared admission queue. Replaces `realtime({ rpc: {
	 * perRouteConcurrent } })` (default 256) for this route; 0 removes the
	 * route bound. A stream holds its place only while it subscribes.
	 */
	perRouteConcurrent?: number;
}

/**
 * RPC admission limits for one worker, passed as `realtime({ rpc })` or to
 * `configureRpc()`. Every limit is a non-negative integer, and 0 disables it.
 * A wire call (text, batch entry, binary call, fire-and-forget call or stream
 * subscribe) holds one place in its connection, its route and the worker
 * until its handler settles. A call that finds a scope full waits in one
 * shared FIFO queue, of which one connection holds at most
 * `perConnectionQueue` calls; a full or disabled queue refuses it at once with
 * `OVERLOADED`, `reason` `queue_full` or `concurrency_limit` and `scope`
 * `connection`, `route` or `global`. A refused call never runs and is not
 * retried. Uploads keep their own limits and are not counted here.
 */
export interface RpcAdmissionOptions {
	/** Calls one connection may run at once, across routes. @default 32 */
	perConnectionConcurrent?: number;
	/**
	 * Calls of one connection that may wait in the queue; one more is refused
	 * with `queue_full`, scope `connection`. 0 lets one connection use the
	 * whole queue. @default 32
	 */
	perConnectionQueue?: number;
	/** Calls of one route that may run at once; a route's own `perRouteConcurrent` replaces it. @default 256 */
	perRouteConcurrent?: number;
	/** Calls the worker may run at once. @default 1024 */
	globalConcurrent?: number;
	/** Calls that may wait for a place; 0 refuses a call that cannot start at once. @default 256 */
	maxQueue?: number;
	/**
	 * Server budget of a call in milliseconds, counted from its arrival, up to
	 * 2147483647; a function's own `timeout` replaces it. `ctx.abortSignal`
	 * fires within one 250 ms tick after it, and a call still queued then is
	 * refused. Keep it equal to the client's `configure({ timeout })` so both
	 * ends give up together. 0 gives calls no deadline.
	 * @default 30000
	 */
	timeout?: number;
}

/**
 * Configure RPC admission for this worker; the same as `realtime({ rpc })`.
 * Omitted keys take their defaults and `null` restores every default. A
 * value that is not a non-negative integer throws.
 */
export function configureRpc(options: RpcAdmissionOptions | null): void;

// Fixed-arity contextual signatures give `ctx` the `LiveContext` type while
// leaving trailing default and optional positions uncontexted (`undefined`), so
// TypeScript infers defaults from their initializers without narrowing
// unannotated optional or trailing parameters to `never`. A shorter generic
// intersection cancels each fixed arity until the handler has that many leading
// required parameters; the zero-arg gate cancels arity 1 for `(...args)` so
// untyped spread handlers keep `any[]`. Beyond 16 leading required arguments,
// the trailing rest branch supplies `LiveContext` while keeping `any` fallback.
type ShorterRpc<A extends any[]> = <C extends LiveContext>(ctx: C, ...args: A) => any;
type ZeroArgRpcGate = <C extends LiveContext>() => any;
type RpcAny16 = [any, any, any, any, any, any, any, any, any, any, any, any, any, any, any, any];
type FixedRpc<A extends any[]> = A extends [...infer Shorter, any]
	? (((ctx: LiveContext, ...args: A) => any) & ShorterRpc<Shorter>) | FixedRpc<Shorter>
	: (((ctx: LiveContext) => any) & ZeroArgRpcGate);
type RpcHandler = (((ctx: LiveContext, ...args: any[]) => any) & ShorterRpc<RpcAny16>) | FixedRpc<RpcAny16>;

/**
 * Mark a function as RPC-callable over WebSocket.
 *
 * The first argument is always `ctx: LiveContext`. Additional arguments
 * come from the client call. Each declaration returns a separate callable
 * so a shared handler can use different options on different routes.
 *
 * @example
 * ```js
 * export const sendMessage = live(async (ctx, text) => {
 *   const msg = await db.messages.insert({ userId: ctx.user.id, text });
 *   ctx.publish('messages', 'created', msg);
 *   return msg;
 * });
 * ```
 */
export function live<T extends RpcHandler>(fn: T, options?: LiveOptions): T;
export function live<T extends (ctx: LiveContext, ...args: any[]) => any>(fn: T, options?: LiveOptions): T;

/**
 * The shape of a single entry on a `defineTopics` map: either a static
 * string or a function returning a string from one or more args.
 */
/**
 * Privacy configuration for `live.aggregate({ privacy })` - k-anonymity
 * suppression and keyed statistical noise on the published aggregate.
 * No differential privacy guarantee: contributions are not clipped, releases
 * are not budgeted, and a constant per-window offset exposes exact changes.
 * Erasure resets change the noise generation. With aggregateGenerationStore,
 * that generation persists across restarts and is shared by workers. One known true value removes that offset from
 * past and future releases of that field in the same window and generation. A sliding window draws
 * fresh noise on each slide that changes its value (an unchanged slide keeps the
 * offset and publishes nothing); a continuous subscriber learns each bucket's
 * exact change, links the releases around every changing slide, and can average
 * those draws away over many slides.
 */
export interface AggregatePrivacyConfig {
	/** k-anonymity threshold: minimum distinct contributors before the aggregate publishes. Default 5. */
	k?: number;
	/** Noise-scale divisor; smaller values add more noise. Not a privacy budget. Default 1.0. */
	epsilon?: number;
	/** Gaussian scale parameter, not an enforced disclosure probability. Default 1e-5. */
	delta?: number;
	/** Caller-declared noise-scale multiplier. Contributions are not clipped. Default 1. */
	sensitivity?: number;
	/** Noise distribution. Default 'laplace'. */
	noise?: 'laplace' | 'gaussian';
	/**
	 * 'suppress' = k-anonymity only; 'perturb' = noise only; 'hybrid' = both.
	 * Default 'hybrid'. 'suppress' and 'hybrid' require `contributor`.
	 */
	strategy?: 'suppress' | 'perturb' | 'hybrid';
	/**
	 * Extracts the contributor identity from each source event, used to count
	 * the k-anonymity cohort. Required for 'suppress' / 'hybrid'.
	 */
	contributor?(data: any): string | number;
	/** Restrict noise to these numeric field names (default: all numeric fields). */
	fields?: string[];
}

/** A durable, store-issued aggregate erasure identity. Contains no user identity. */
export interface AggregateErasureToken {
	/** Stable store namespace: 1-128 ASCII letters, digits, underscores or hyphens. */
	readonly namespace: string;
	/** Canonical unsigned 128-bit decimal sequence; issued identities start at 1. */
	readonly sequence: string;
}

/**
 * Durable aggregate reset generations. Configure before aggregates are used.
 * Every worker uses the same store namespace and persisted topic high-water marks.
 * Coordinated erasure issues one token and records it for all workers and retries.
 * When managing delivery yourself, issue and retain one token per erasure and
 * pass it to every worker and retry.
 * See docs/aggregate-generations.md for ordering, bootstrap and capacity rules.
 */
export interface AggregateGenerationStore {
	readonly namespace: string;
	/** Durably allocate a never-reused, increasing positive sequence. Refuse exhaustion. */
	issueErasure(): Promise<AggregateErasureToken>;
	/** Read the topic high-water mark, or sequence "0" for a never-reset topic. */
	readGeneration(topic: string): Promise<AggregateErasureToken>;
	/**
	 * Validate the issued token and atomically persist max(current, token).
	 * Return the durable current generation, including on duplicate/older tokens.
	 * Never evict high-water marks or reuse their namespace. Refuse capacity limits.
	 */
	advanceGeneration(topic: string, erasure: AggregateErasureToken): Promise<AggregateErasureToken>;
}

/**
 * Time-window specification for `live.aggregate({ windows })`. Three
 * discriminated variants, matching the three semantic models the
 * primitive supports.
 */
export type WindowSpec =
	| {
		type: 'lifetime';
		/** Per-window debounce override (defaults to the aggregate's top-level `debounce`). */
		debounce?: number;
	}
	| {
		type: 'tumbling';
		/** Boundary-anchored period. Resets at the configured `tz`'s natural boundary. */
		period: 'minute' | 'hour' | 'daily' | 'monthly';
		/** IANA time zone for boundary calculation. Default 'UTC'. */
		tz?: string;
		debounce?: number;
	}
	| {
		type: 'tumbling';
		/** Fixed-duration tumbling. Resets every `durationMs` from `anchor`. */
		durationMs: number;
		/** Epoch-ms anchor for boundary alignment. Default 0 (UTC epoch). */
		anchor?: number;
		debounce?: number;
	}
	| {
		type: 'sliding';
		/** Total window duration in milliseconds. */
		durationMs: number;
		/** Hop interval in milliseconds. Bucket count = ceil(durationMs / slideMs). */
		slideMs: number;
		debounce?: number;
	};

/**
 * Cluster-wide leader gate consumer signature for `live.aggregate`
 * (reserved for a future `configureAggregate({ leader })` symmetric to
 * `configureCron`). Exported for forward-compat type stability.
 */
export type AggregateLeader = () => boolean;

/**
 * Built-in `combine(...buckets)` helpers for sliding-window reducers.
 * Pass any of these as `combine` on a reducer to recombine per-bucket
 * state across hop boundaries. Hand-roll your own for non-trivial
 * reducer shapes (top-K, percentile sketches, etc.).
 *
 * @example
 * ```js
 * import { live, combineCounts } from 'svelte-realtime/server';
 *
 * export const views = live.aggregate('page-views', {
 *   counts: {
 *     init: () => ({}),
 *     reduce: (acc, event, data) => ({ ...acc, [data.id]: (acc[data.id] ?? 0) + 1 }),
 *     combine: combineCounts
 *   }
 * }, {
 *   topic: 'view-counts',
 *   windows: { last10min: { type: 'sliding', durationMs: 600_000, slideMs: 30_000 } }
 * });
 * ```
 */
export const combineSum: (...buckets: number[]) => number;
export const combineMax: (...buckets: number[]) => number;
export const combineMin: (...buckets: number[]) => number;
export const combineCounts: (...buckets: Array<Record<string, number> | undefined>) => Record<string, number>;
export const combineMerge: <T extends object>(...buckets: Array<T | undefined>) => T;

/**
 * Deterministic `hsl(...)` color for a stable user key. The same key yields
 * the same color on the server and on every client, so server-rendered markup
 * and the first client paint agree without a hydration mismatch.
 */
export function colorForKey(key: string): string;
/** Raw deterministic hue (0..359) for a stable user key. */
export function hueForKey(key: string): number;

/** A keyed short-code codec returned by {@link shortCodes}. */
export interface ShortCodes {
	/**
	 * Encode a sequence number in `[0, space)` to its unguessable, fixed-length
	 * Base62 code. Throws if `n` is out of range.
	 */
	encode(n: number): string;
	/**
	 * Decode a code back to its sequence number, or `null` for a malformed code
	 * (wrong length, or an out-of-alphabet character). A well-formed code decodes
	 * to some in-range number even if this key never minted it - the mapping is
	 * total - so validate the decoded id against your store, like any client input.
	 */
	decode(code: string): number | null;
	/** The fixed code length in Base62 characters. */
	readonly length: number;
	/** The size of the code space (`62 ** length`); valid sequence numbers are `[0, space)`. */
	readonly space: number;
}

/**
 * The store that `live.idempotent` uses without its `store` option, by name.
 * It keeps the results in the memory of one worker thread. Pass it as `store`
 * on a server with several workers when the handler may run once in each.
 *
 * @example
 * ```js
 * import { live, workerIdempotencyStore } from 'svelte-realtime/server';
 *
 * export const warmCache = live.idempotent(
 *   { keyFrom: (ctx, id) => id, store: workerIdempotencyStore },
 *   async (ctx, id) => rebuild(id)
 * );
 * ```
 */
export const workerIdempotencyStore: live.IdempotencyStore;

/**
 * Mint unguessable, sequential-free short codes from a monotonic counter - the
 * companion to room enumeration for join-by-code and share-link rooms. Hand out
 * `encode(id)` as the public code and recover the id with `decode(code)`, so a
 * scanner cannot walk the id space to find or address rooms it has no code for.
 * Bijective (collision-free, no lookup table), reversible with your `secret`, and
 * deterministic across replicas. Pair it with a room `guard` - a code is a
 * hard-to-guess handle, not proof of authorization.
 *
 * @param config
 *   - `secret`: the operator key (strongly recommended - makes codes stable
 *     across restarts and identical across cluster instances, and is what makes
 *     them unguessable). Without it a per-process random key is used and a
 *     one-time dev warning fires.
 *   - `length`: code length in Base62 chars (fixed, zero-padded). Default 6; max 8.
 *   - `rounds`: Feistel rounds. Default 4, and 4 is also the MINIMUM (max 64) -
 *     each round mixes one 32-bit round key, so a lower count caps the effective
 *     key space however strong `secret` is. A value outside the range throws.
 */
export function shortCodes(config?: { secret?: string; length?: number; rounds?: number }): ShortCodes;

/**
 * Maximum number of hop buckets a single sliding window may allocate.
 * Sliding state is `O(bucketCount * per-bucket state)`. Default 1000;
 * override via test setup.
 */
export const MAX_AGGREGATE_BUCKETS: number;

/**
 * Maximum tracked connections in the per-process connection registry that
 * backs `live.revoke`, `live.push`, and `live.notify`. At the cap, logs a
 * warning once and closes additional identified connections with WebSocket
 * close code `1013` (`revocation_registry_full`) until existing connections
 * close. Default 10,000,000.
 */
export const MAX_PUSH_REGISTRY: number;

/** Warn when the topic subscriber index reaches this size. No topics are evicted. */
export const TOPIC_WS_COUNTS_WARN_THRESHOLD: number;

/** Maximum distinct topics remembered for silent-topic warnings in development. */
export const SILENT_TOPIC_WARN_DEDUP_MAX: number;

/** Maximum distinct topics remembered for publish-rate warnings in development. */
export const PUBLISH_RATE_WARN_DEDUP_MAX: number;

/**
 * Maximum room members one worker tracks for `live.room`, counted per
 * user and room. Setting `platform.redis` shares the roster across
 * instances and leaves this per-worker cap in place. At the cap new
 * members are skipped and a warning appears once. Default 1,000,000.
 */
export const MAX_PRESENCE_REF: number;

export type TopicEntry<T extends string | ResolvedTopicName = string> = string | ((...args: any[]) => T);

/**
 * The map type accepted by `defineTopics` - a record of name -> entry.
 */
export type TopicMap<T extends string | ResolvedTopicName = string> = Record<string, TopicEntry<T>>;

/**
 * The map returned by `defineTopics` - the input map plus two
 * non-enumerable metadata properties used by tooling and docs.
 */
export type DefinedTopics<M extends TopicMap<string | ResolvedTopicName>> = M & {
	readonly __patterns: Record<keyof M, string>;
	readonly __definedTopics: true;
};

/**
 * Centralize topic patterns so stream definitions and any out-of-band
 * consumers (SQL triggers, NOTIFY shapes, doc generators, devtools)
 * reference one source of truth. Each entry is either a string (a
 * static topic) or a function returning a string or live.topic token.
 *
 * The returned object exposes the same entries the input did, plus
 * `__patterns` (a map of `name -> pattern string` derived by calling
 * each function with sentinel placeholders matching its arity) and
 * `__definedTopics: true` (a runtime marker for tooling).
 *
 * @example
 * ```js
 * // src/lib/topics.js
 * import { defineTopics } from 'svelte-realtime/server';
 *
 * export const TOPICS = defineTopics({
 *   audit:    (orgId)       => `audit:${orgId}`,
 *   security: (orgId)       => `security:${orgId}`,
 *   feed:     (orgId, kind) => `feed:${orgId}:${kind}`,
 *   systemNotices: 'system:notices'
 * });
 *
 * // Documentation / SQL comment generation:
 * TOPICS.__patterns;
 * // => { audit: 'audit:{arg0}', security: 'security:{arg0}',
 * //      feed: 'feed:{arg0}:{arg1}', systemNotices: 'system:notices' }
 * ```
 *
 * @example
 * ```js
 * // src/live/notices.js
 * import { live } from 'svelte-realtime/server';
 * import { TOPICS } from '#lib/topics.js';
 *
 * export const notices = live.public(live.stream(TOPICS.systemNotices, () => []));
 * ```
 */
export function defineTopics<M extends TopicMap<string | ResolvedTopicName>>(map: M): DefinedTopics<M>;

/**
 * Hook functions for apps that do not use `realtime()`, whose `open` and
 * `close` already do the same. They let `live.push({ userId })` route to the
 * right WebSocket: `open` registers the connection, `close` deregisters it.
 *
 * Compose with other hooks by calling `pushHooks.open(ws, ctx)` /
 * `pushHooks.close(ws)` from within your own handlers.
 *
 * @example
 * ```js
 * // hooks.ws.js without realtime()
 * import { pushHooks } from 'svelte-realtime/server';
 *
 * export const open = pushHooks.open;
 * export const close = pushHooks.close;
 * ```
 */
export const pushHooks: {
	/**
	 * Register the connection in the push registries. A connection with no
	 * userId (identify(ws) -> null/undefined) is skipped for userId routing but
	 * may still register a sessionId (sessionIdentify(ws)), and vice versa - the
	 * two registries are independent. Numbers, bigints and binary ids register
	 * under their text. An id that push and revoke cannot name closes the
	 * connection with 1008, which clients do not retry, is reported as
	 * `push.identity.refused`, and throws so that your own hook stops.
	 */
	open(ws: WebSocket<RegisteredUser>, ctx: { platform: any }): void;
	/**
	 * Adapter close hook. Drains the per-userId AND per-sessionId push registries
	 * AND the realtime stream-subscription bookkeeping (ws-counts, silent-topic
	 * watchdogs, `__onUnsubscribe` callbacks) when the adapter passes a `ctx` - a
	 * single `export const close = pushHooks.close` covers all of them with no
	 * separate wiring needed. Falls back to push-only behavior when called
	 * directly without `ctx` (test setups, custom flows). Looks up each id via its
	 * reverse index so it works even when `getUserData` has been cleared. Only
	 * removes a registry entry if this exact ws is still the registered one
	 * (handles fast device-swap / resume sequences correctly).
	 */
	close(ws: WebSocket<RegisteredUser>, ctx?: { platform: any; subscriptions?: Set<string> | string[]; code?: number; leave?: boolean }): void;
};

/**
 * Options for `live.upload()`.
 */
export interface UploadOptions extends Omit<LiveOptions, 'perRouteConcurrent'> {
	/**
	 * Hard cap on total bytes per upload. Bytes received past this point
	 * abort the upload with `LiveError('PAYLOAD_TOO_LARGE')`. A number above 0
	 * or `Infinity`; anything else throws at the declaration.
	 * @default 104857600 (100 MB)
	 */
	maxSize?: number;

	/**
	 * Maximum concurrent uploads per WebSocket connection. Excess upload
	 * starts reject with `LiveError('TOO_MANY_UPLOADS')`. A cancelled upload
	 * keeps counting until its handler has returned.
	 * @default 4
	 */
	maxConcurrentPerSession?: number;

	/**
	 * Maximum uploads one authenticated user (`ctx.user` id, within its
	 * tenant) may have admitted at once, across every session and upload
	 * endpoint in the process. An anonymous upload is charged to its
	 * connection, the only boundary it carries. Excess starts reject with
	 * `LiveError('TOO_MANY_UPLOADS')`. An upload occupies its slot until it
	 * has ended and its handler has returned. A positive integer, or
	 * `Infinity` to lift the limit.
	 * @default 16
	 */
	maxConcurrentPerUser?: number;

	/**
	 * Maximum uploads one tenant (`ctx.tenantId`) may have admitted at once,
	 * across every session and upload endpoint in the process. Excess starts
	 * reject with `LiveError('TOO_MANY_UPLOADS')`. Applies only with a tenant
	 * resolver; uploads it leaves unscoped share one quota. An upload occupies
	 * its slot until it has ended and its handler has returned. A positive
	 * integer, or `Infinity` to lift the limit.
	 * @default 100
	 */
	maxConcurrentPerTenant?: number;

	/**
	 * Maximum uploads admitted at once across the process, every session and
	 * upload endpoint counted. Excess starts reject with
	 * `LiveError('TOO_MANY_UPLOADS')`. An upload occupies its slot until it has
	 * ended and its handler has returned, so a handler that ignores
	 * `ctx.abortSignal` keeps it. A positive integer, or `Infinity` to lift
	 * the limit.
	 * @default 1000
	 */
	maxConcurrentTotal?: number;

	/**
	 * Maximum bytes queued in `ctx.stream` and not yet read, summed over one
	 * tenant's uploads across sessions and endpoints. A chunk that would pass
	 * it fails its upload with `LiveError('OVERLOADED')`, and a start whose
	 * queued chunks would pass it rejects with it before its handler runs. Chunks a
	 * handler is already waiting for are never queued. Applies only with a
	 * tenant resolver. A positive integer, or `Infinity` to lift the limit.
	 * @default 268435456 (256 MiB)
	 */
	maxBufferedBytesPerTenant?: number;

	/**
	 * Maximum bytes queued in `ctx.stream` and not yet read across the
	 * process. Enforced like `maxBufferedBytesPerTenant`. A positive integer,
	 * or `Infinity` to lift the limit.
	 * @default 1073741824 (1 GiB)
	 */
	maxBufferedBytesTotal?: number;

	/**
	 * Receiver window, a positive integer. At most this many chunks queue
	 * ahead of the handler's draining; the client pauses until consuming
	 * `ctx.stream` frees room. A sender that keeps sending past its credit
	 * (or a client without credit support that overflows the queue) fails
	 * with `LiveError('FLOW_BACKPRESSURE')`.
	 * @default 64
	 */
	maxBufferedChunks?: number;

	/**
	 * Re-run the module guard against the live `ctx` every N bytes
	 * received past the last re-auth. On rejection the upload aborts
	 * with the guard's error code (`UNAUTHENTICATED` / `FORBIDDEN`)
	 * and the consumer observes `ctx.abortSignal.aborted`.
	 *
	 * Default unset: the guard runs once at chunk-0 only. Pass a byte
	 * threshold (e.g. `5 * 1024 * 1024`) for long uploads where the
	 * user's session can be revoked mid-stream. Chunks crossing the threshold
	 * and subsequent chunks are held until the async re-auth completes, and
	 * flow-control credits are withheld while re-auth is in flight. EOF and
	 * successful completion wait for required pending checks. Bytes already
	 * read before the threshold are not rolled back.
	 */
	reauthEvery?: number;

	/**
	 * Maximum inactivity duration in milliseconds allowed between incoming
	 * upload chunks while the client holds flow-control credit (or in legacy
	 * mode) before the server aborts the upload with `TIMEOUT`. Pass `Infinity`
	 * to disable chunk inactivity timeouts.
	 * @default 120000
	 */
	chunkTimeoutMs?: number;

	/**
	 * Emit debug operational events for this endpoint's streams: one
	 * `upload.stream.started` once the endpoint resolves and one
	 * `upload.stream.ended` with `outcome` (`completed`, `cancelled`,
	 * `disconnected`, `backpressure`, `cap-exceeded`, `invalid`, `rejected`,
	 * `handler-failed`), `code`, `bytes`, `chunks` and `durationMs`. Records
	 * are `pseudonymous` and never carry payload bytes. `started` also carries
	 * `credits` (whether the client sends with receiver credits). An
	 * `INVALID_REQUEST` from the guard or admission checks ends as `rejected`.
	 * @default false
	 */
	diagnostics?: boolean;
}

/**
 * Context passed to `live.upload()` handlers. Provides an upload stream and
 * cancellation signal. The deprecated `signal` alias replaces the point-to-point
 * method on `LiveContext`; use `ctx.publish()` to send events from uploads.
 */
export interface UploadContext<UserData = RegisteredUser> extends Omit<LiveContext<UserData>, 'signal'> {
	/** Async iterable yielding `Uint8Array` chunks in arrival order. */
	stream: AsyncIterable<Uint8Array>;
	/**
	 * Aborts on client cancel, WS disconnect, `maxSize` exceeded,
	 * `maxBufferedChunks` overflow, `timeout` or `chunkTimeoutMs` expiration,
	 * or a `reauthEvery` rejection.
	 */
	abortSignal: AbortSignal;
	/** @deprecated Use `abortSignal`. */
	signal: AbortSignal;
	/** 8-char hex id matching the client-side `UploadHandle.streamIdHex`. */
	upload: { id: string };
}

// Wrappers must distinguish an upload even when the handler ignores ctx.
type UploadHandler<Args extends any[] = any[]> = ((ctx: UploadContext, ...args: Args) => any) & { readonly __isUpload?: true };
type RegularHandler<Args extends any[] = any[]> = ((ctx: LiveContext, ...args: Args) => any) & { readonly __isUpload?: never };
type AccessContext = LiveContext | UploadContext;
type AccessPredicate<C> = (ctx: C, ...args: any[]) => boolean | Promise<boolean>;
// The consuming endpoint types inline predicates. A set of shared checks
// such as owner() and team() stays usable with either kind of endpoint.
type CombineAccess = <C extends AccessContext = LiveContext, P extends AccessPredicate<NoInfer<C>>[] = AccessPredicate<C>[]>(
	...predicates: P
) => (ctx: C | (P extends AccessPredicate<AccessContext>[] ? AccessContext : never), ...args: any[]) => Promise<boolean>;

/** Runtime validator shapes supported by `live.validated()` and `live.stream({ args })`. */
export type ValidationSchema =
	| {
		readonly '~standard': {
			readonly version?: number;
			readonly vendor?: string;
			validate(value: unknown): unknown;
			readonly types?: { readonly input: unknown; readonly output: unknown } | undefined;
		};
	}
	| { safeParse(value: unknown): unknown }
	| { readonly _run: (...args: any[]) => unknown };

// Read the optional Standard Schema type metadata structurally. Older Zod and
// Valibot validators and schemas without metadata keep the handler's own type.
type ValidationTypes<S> = S extends { readonly '~standard': { readonly types?: infer Types | undefined } }
	? Types extends { readonly input: unknown; readonly output: unknown } ? Types : never
	: never;
type ValidationOutput<S> = [ValidationTypes<S>] extends [never] ? any : ValidationTypes<S>['output'];
type ValidatedRpc<S, T, Input = ValidationTypes<S>['input']> = ([ValidationTypes<S>] extends [never] ? T :
	T extends (ctx: infer C, input: any, ...args: infer A) => infer R
		// Omission is valid whenever the schema accepts undefined (e.g. defaults/optionals)
		// and no required trailing arguments follow.
		? [undefined, []] extends [Input, A]
			? (ctx: C, input?: Input, ...args: A) => R
			: (ctx: C, input: Input, ...args: A) => R
		: never) & { readonly __validated?: true } & Pick<T, keyof T & '__isUpload'>;

// Preserve validated schema input types verbatim (including explicit `null`,
// `null | undefined`, and `never[]`) while applying default widening to trailing args.
type ValidatedClientArgs<A extends any[]> = A extends [] ? [] :
	A extends [infer _First, ...infer Rest]
		? A extends [...infer Head, ...Rest] ? [...Head, ...ClientArgs<Rest>] : A
		: A extends [(infer First)?, ...infer Rest]
			? [(First)?, ...ClientArgs<Rest>]
			: A;

/** Arguments sent by a generated RPC, excluding context and any binary payload. */
export type RpcClientArgs<T, Binary extends boolean = false> = [0] extends [1 & T] ? any[] :
	Binary extends true
		? T extends (ctx: any, buffer: any, ...args: infer A) => any ? ClientArgs<A> : never
		: T extends (ctx: any, ...args: infer A) => any
			? '__validated' extends keyof T ? ValidatedClientArgs<A>
			: IsGeneric<T> extends true ? { [K in keyof A]: any } : ClientArgs<A>
			: never;

// A default of null or [] says nothing about the value a caller passes.
type ClientArgs<A extends any[]> = { [K in keyof A]: [A[K]] extends [null | undefined] ? any : A[K] extends never[] | undefined ? any[] : A[K] };

/**
 * Arguments of a JavaScript handler. A parameter without a JSDoc type can be
 * left out, and a list without any JSDoc type is not checked.
 */
export type JsClientArgs<A extends any[]> = number extends A['length'] ? A :
	false extends { [K in keyof A]: 0 extends (1 & A[K]) ? true : false }[number] ? OptionalAnyArgs<A> : [...Partial<A>, ...any[]];
// Head is First with its parameter name.
type OptionalAnyArgs<A extends any[]> = A extends [infer First, ...infer Rest]
	? A extends [...infer Head, ...Rest]
		? [0 extends (1 & First) ? true : false, []] extends [true, OptionalAnyArgs<Rest>]
			? [...Partial<Head>, ...OptionalAnyArgs<Rest>]
			: [...Head, ...OptionalAnyArgs<Rest>]
		: A
	: A;

// Inferring up to twelve signatures repeats the first one of a shorter overload list.
// Beyond twelve overloads, earlier signatures fail closed rather than widening to `any`.
type Overloads<T> = T extends {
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
type LastSignature<T> = T extends (...args: infer A) => infer R ? (...args: A) => R : never;
type RpcCall<S, Js extends boolean = false> = S extends [infer P extends any[], infer R]
	? (P extends [] ? () => Promise<RpcResult<R, Js>>
		: P extends [any?, ...infer A]
			? (...args: Js extends true ? JsClientArgs<ClientArgs<A>> : ClientArgs<A>) => Promise<RpcResult<R, Js>>
			: () => Promise<RpcResult<R, Js>>)
	: never;
type OverloadCalls<O, Js extends boolean = false> = O extends [infer S1, infer S2, infer S3, infer S4, infer S5, infer S6, infer S7, infer S8, infer S9, infer S10, infer S11, unknown]
	? RpcCall<S1, Js> & RpcCall<S2, Js> & RpcCall<S3, Js> & RpcCall<S4, Js> & RpcCall<S5, Js> & RpcCall<S6, Js>
		& RpcCall<S7, Js> & RpcCall<S8, Js> & RpcCall<S9, Js> & RpcCall<S10, Js> & RpcCall<S11, Js>
	: unknown;

/** The calls of an overloaded handler besides its last signature (up to twelve overloads). */
export type RpcOverloads<T, Js extends boolean = false> = [0] extends [1 & T] ? unknown :
	LastSignature<T> extends T ? unknown :
	Overloads<T> extends infer O extends [any, any, any, any, any, any, any, any, any, any, any, any]
		? [O[0], O[11]] extends [O[11], O[0]] ? unknown :
			OverloadCalls<O, Js>
		: unknown;
// Each call of a generic handler chooses its own types.
type IsGeneric<T> = keyof T extends never
	? LastSignature<T> extends T ? false
		: Overloads<T> extends infer O extends [any, any, any, any, any, any, any, any, any, any, any, any]
			? [O[0], O[11]] extends [O[11], O[0]] ? true : false
			: false
	: false;

/*
 * The client holds what JSON carried: a Date, a Map or any other object with
 * methods arrives as something else, so its position is `any`. So is a position
 * the server only ever filled with null, [] or {}, because later events bring
 * the real shape. With Json = false the value has not crossed the wire yet.
 */
type LiteralKeys<K extends PropertyKey> = K extends unknown ? ({} extends { [P in K]: unknown } ? never : K) : never;
type IsAnyArray<T> = 0 extends (1 & T) ? false : T extends readonly (infer Item)[] ? (0 extends (1 & Item) ? true : false) : false;
type HasAnyArray<U> = true extends (U extends unknown ? IsAnyArray<U> : never) ? true : false;
type PlainObjectKeys<U> = 0 extends (1 & U) ? never : U extends object
	? U extends readonly unknown[] | Function ? never
		: [HasMethod<U>, { [K in keyof U]: U[K] }] extends [false, U] ? LiteralKeys<keyof U> : never
	: never;
type HasPlainObject<U> = [PlainObjectKeys<U>] extends [never] ? false : true;
type Received<T, Json extends boolean = true, Js extends boolean = false, All = T, Depth extends unknown[] = []> =
	0 extends (1 & T) ? any : unknown extends T ? any :
	[T] extends [never] ? never :
	Depth['length'] extends 8 ? (Json extends true ? any : T) :
	Json extends true
		? ([T] extends [null] ? any :
			Js extends true
				? ([HasAnyArray<T>, HasPlainObject<T>] extends [true, true] ? any :
					[NonNullable<T>] extends [readonly unknown[]]
						? number extends NonNullable<T>['length']
							? ([HasAnyArray<NonNullable<T>[number]>, HasPlainObject<NonNullable<T>[number]>] extends [true, true]
								? any[] | Extract<T, null | undefined>
								: ReceivedPart<T, Json, Js, All, Depth>)
							: ReceivedPart<T, Json, Js, All, Depth>
						: ReceivedPart<T, Json, Js, All, Depth>)
				: ReceivedPart<T, Json, Js, All, Depth>)
		: ReceivedPart<T, Json, Js, All, Depth>;
type ReceivedPart<T, Json extends boolean, Js extends boolean, All = T, Depth extends unknown[] = []> =
	T extends string | number | boolean | null | undefined ? T :
	T extends void ? undefined :
	T extends bigint | symbol | Function ? Json extends true ? any : T :
	T extends readonly unknown[] ? ReceivedList<T, Json, Js, All, Depth> :
	[Extract<keyof T, string | number>] extends [never] ? (Json extends true ? any : T) :
	// Private members make a class differ from a copy of its own fields.
	[HasMethod<T>, { [K in keyof T]: T[K] }] extends [false, T]
		? (Js extends true ? ReceivedUnionFields<T, Json, All, Depth> : ReceivedFields<T, Json, Js, Depth>)
		: Json extends true ? any : T;
type HasMethod<T> = true extends {
	[K in keyof T]: 0 extends (1 & T[K]) ? false : [T[K]] extends [null | undefined] ? false : T[K] extends Function ? true : false
}[keyof T] ? true : false;
type ReceivedFields<T, Json extends boolean, Js extends boolean = false, Depth extends unknown[] = []> =
	{ [K in keyof T]: Received<T[K], Json, Js, T[K], Depth> };
type ReceivedUnionFields<T, Json extends boolean, All, Depth extends unknown[] = []> =
	Exclude<PlainObjectKeys<All>, keyof T> extends never
		? ReceivedFields<T, Json, true, Depth>
		: ReceivedFields<T, Json, true, Depth> & { [K in Exclude<PlainObjectKeys<All>, keyof T>]?: never };
type ReceivedList<T, Json extends boolean, Js extends boolean, All, Depth extends unknown[] = []> = T extends readonly (infer Item)[]
	? [Item] extends [never] ? (Json extends true ? ([All] extends [readonly never[] | null | undefined] ? any[] : T) : T) :
		[Item[], T] extends [T, Item[]] ? Received<Item, Json, Js, Item, Depth>[] :
		[readonly Item[], T] extends [T, readonly Item[]] ? readonly Received<Item, Json, Js, Item, Depth>[] :
		{ [K in keyof T]: Received<T[K], Json, Js, T[K], [...Depth, 0]> }
	: never;

type HandlerResult<T> = T extends (...args: any[]) => infer R ? Awaited<R> : never;
type RpcResult<R, Js extends boolean = false, Result = Awaited<R>> = 0 extends (1 & Result) ? any : [Result] extends [void] ? undefined : Received<Result, true, Js>;

/** The result a client receives from a generated RPC. */
export type LiveResult<T, Js extends boolean = false> = 0 extends (1 & T) ? any : IsGeneric<T> extends true ? any : RpcResult<HandlerResult<T>, Js>;

// What happens to a loader's rows on the way out: pipe steps, then the
// transform, then redaction. A step the types cannot follow leaves `any`.
type Shaped<T, D> = 0 extends (1 & D) ? any :
	[T extends { readonly __streamRedact?: () => infer R } ? R : never] extends [never]
		? T extends { readonly __streamTransform?: (data: any) => infer P }
			? [P] extends [never] ? Piped<T, D> : Transformed<D, P>
			: Piped<T, D>
		: any;
type Transformed<D, P> = D extends null | undefined ? D : D extends readonly any[] ? P[] : P;
type Piped<T, D> = '__streamRepiped' extends keyof T ? any : T extends { readonly __streamSteps: infer Steps } ? PipeSteps<D, Steps> : D;
type PipeSteps<D, Steps> = Steps extends [] ? D :
	Steps extends [infer Step, ...infer Rest]
		? '__streamStep' extends keyof Step
			? Step extends { readonly __streamStep?: infer Kind }
				? PipeSteps<NonNullable<Kind> extends { as: infer As; value: infer V } ? Joined<D, As, V> : D, Rest>
				: any
			: any
		: any;
type Joined<D, As, V> = D extends readonly (infer Row)[] ? JoinedRow<Row, As, V>[] : D;
type JoinedRow<Row, As, V> = 0 extends (1 & Row) ? any : string extends As ? any :
	Row extends object ? { [K in keyof Row as K extends As ? never : K]: Row[K] } & { [K in As & string]: V } : any;

// A page answers with its rows and keeps hasMore and cursor beside them.
type PageData<R> = R extends { data: infer D; hasMore: unknown } ? D : R;

/** A direct load answers on the server, with the page metadata around the rows. */
export type StreamLoadResult<T, Js extends boolean = false> = 0 extends (1 & T) ? any : LoadedPage<T, HandlerResult<T>, Js>;
type LoadedPage<T, R, Js extends boolean = false, Rows = Exclude<R, { data: unknown; hasMore: unknown }>, AllData = PageData<R>> = 0 extends (1 & R) ? any : [R] extends [void] ? any :
	| (R extends { data: infer D; hasMore: unknown }
		? { [K in keyof R]: K extends 'data' ? Received<Shaped<T, D>, false, Js, Shaped<T, AllData>> : Received<R[K], false, Js> } : never)
	| ([Rows] extends [never] ? never : Received<Shaped<T, Rows>, false, Js>);

/** The value a client reads from a generated stream store. */
export type StreamValue<T, Js extends boolean = false> = 0 extends (1 & T) ? any : [HandlerResult<T>] extends [void] ? any :
	WithErrorMember<Received<Shaped<T, PageData<HandlerResult<T>>>, true, Js>>;
type StreamErrorMember = {
	/** @deprecated Never set. Errors arrive on `store.error`; this keeps an `'error' in value` test compiling. */
	error: import('./client.js').RpcError;
};
type WithErrorMember<D> = 0 extends (1 & D) ? any :
	'error' extends (D extends object ? keyof D : never) ? D :
	D | (Extract<D, object> & StreamErrorMember);

type StreamOutput<S> = [ValidationTypes<S>] extends [never] ? any[] :
	ValidationOutput<S> extends readonly any[] ? [...ValidationOutput<S>] : any[];
type StreamTopic<S> = (ctx: LiveContext, ...args: StreamOutput<S>) => string | ResolvedTopicName;
type StreamHandler<T, Topic, S, P, Redact> = T & {
	readonly __streamTopic: Topic; readonly __streamArgs?: S;
	readonly __streamTransform?: (data: any) => P; readonly __streamRedact?: () => Redact;
};

// The topic decides how a stream is called. The loader adds the types of the
// arguments behind the ones the topic names, and those stay optional.
type LoaderOnlyArgs<Topic extends any[], Loader extends any[]> =
	number extends Topic['length'] ? [] :
	Required<Topic> extends [unknown, ...infer TopicRest]
		? Loader extends [unknown?, ...infer LoaderRest] ? LoaderOnlyArgs<TopicRest, LoaderRest> : []
		: Partial<Loader>;

// Channels carry only the topic type. Streams also carry their loader signature.
type StreamCallbackArgs<T, Topic> =
	Topic extends string ? Partial<RpcClientArgs<T>> :
	'__streamArgs' extends keyof T
		? [...RpcClientArgs<Topic>, ...LoaderOnlyArgs<RpcClientArgs<Topic>, RpcClientArgs<T>>]
		: RpcClientArgs<Topic>;

/** Subscription validation precedes topic resolution. Only the wire input is public. */
export type StreamClientArgs<T> = 0 extends (1 & T) ? any[] :
	T extends { __streamArgs?: infer S; __streamTopic: infer Topic }
		? [ValidationTypes<S>] extends [never]
			? StreamCallbackArgs<T, Topic>
			: ValidationTypes<S>['input'] extends readonly any[] ? [...ValidationTypes<S>['input']] : any[]
		: T extends { __derivedSourceFactory: (...args: infer A) => any } ? A : any[];

/**
 * A direct load checks a literal argument list. An array variable has no
 * positions to compare, and the loader ignores arguments it does not name.
 */
export type StreamLoadArgs<Given extends any[], Args extends any[]> =
	number extends Given['length'] ? Given : number extends Args['length'] ? Args : [...Args, ...any[]];

/** An opaque value returned by a tagged topic factory. */
declare const topicNameBrand: unique symbol;
export interface ResolvedTopicName {
	readonly [topicNameBrand]: true;
	/** Use this string with ctx.publish. Throws if any substitution was invalid. */
	readonly text: string;
}

type DerivedSources = (...args: any[]) => string[];
// A source can require an argument the loader defaults or accepts more broadly.
type LoaderArgs<T> = T extends (ctx: any, ...args: infer Args) => any ? Args : never;
type LoaderSources<T, Extra extends any[] = []> = { sources(...args: [...LoaderArgs<T>, ...Extra]): string[] }['sources'];
interface DerivedOptions {
	/** For `latest`, each array replaces the rows and each single value appends one entry. */
	merge?: StreamOptions['merge'];
	debounce?: number;
	/** Source-triggered recomputation deadline in ms. Default 30000. Infinity disables it. */
	timeoutMs?: number;
	/** Called after a client successfully attaches to a derived output. */
	onSubscribe?(ctx: LiveContext, topic: string): void | Promise<void>;
	/** Called when an observer unsubscribes or disconnects. Counts other local sockets. */
	onUnsubscribe?(ctx: LiveContext, topic: string, remainingSubscribers: number): void | Promise<void>;
	/** Surface addressing scope (`'shared'` watches and emits shared topics). @default 'tenant' */
	scope?: SurfaceScope;
	/** Enable replay buffering on the derived output topic. @default false */
	replay?: boolean | { size?: number };
	/**
	 * Recompute and publish only on the worker elected by `realtime({ bus, leader })`.
	 * While `leader()` throws, this worker skips the recompute.
	 * @default false
	 */
	leaderOnly?: boolean;
}
type DynamicDerivedOptions<Sources extends DerivedSources, Leader extends boolean = false> = Omit<DerivedOptions, 'leaderOnly'> & {
	/** A dynamic source runs on the worker with its subscribers. */
	leaderOnly?: Leader & (false extends Leader ? unknown : never);
	/** Defaults to authenticated identity or guest connection. Include permissions when different sessions see different data. */
	scopeKey?: (ctx: LiveContext, ...args: Parameters<Sources>) => string | number;
};

export namespace live {
	/** Build a topic from literal strings and raw primitive substitutions. Return the token directly from a topic factory. */
	export function topic(parts: TemplateStringsArray, ...values: (string | number | boolean)[]): ResolvedTopicName;
	/**
	 * Mark an RPC as intentionally public while preserving its handler type.
	 * Suppresses the module's missing-guard build warning; existing module
	 * guards, middleware and transport authorization still run.
	 */
	function public<T extends (ctx: LiveContext, ...args: any[]) => any>(fn: T): T;
	function public<T extends (ctx: UploadContext, ...args: any[]) => any>(fn: T): T;

	/**
	 * Mark a function as a stream provider with a static topic.
	 *
	 * Passing a realtime declaration or lazy wrapper as `initFn` throws
	 * `REALTIME-ERR-NESTED-STREAM-LOADER` at declaration. Pass the underlying
	 * loader function directly and compose access checks with `live.scoped()` or
	 * the `access` option.
	 *
	 * @param topic - Pub/sub topic name
	 * @param initFn - Function that returns the initial data
	 * @param options - Merge strategy and options
	 *
	 * @example
	 * ```js
	 * export const messages = live.stream('messages', async (ctx) => {
	 *   return db.messages.latest(50);
	 * }, { merge: 'crud', key: 'id', prepend: true });
	 * ```
	 */
	function stream<
		T extends (ctx: LiveContext, ...args: StreamOutput<S>) => any,
		S extends ValidationSchema | undefined = undefined, P = never, Rules extends true | PiiRedactRules = never, Redacted = never
	>(
		topic: string,
		initFn: T,
		options?: StreamOptions<S, P, Rules, Redacted>
	): StreamHandler<T, string, S, P, Rules | Redacted>;

	/**
	 * Mark a function as a stream provider with a dynamic topic.
	 *
	 * The topic function receives the same context and arguments as the init function,
	 * enabling per-entity streams (e.g., per-room, per-user). Passing another stream
	 * or realtime primitive as `initFn` throws `REALTIME-ERR-NESTED-STREAM-LOADER` at
	 * declaration; pass the underlying loader function directly and compose access
	 * checks with `live.scoped()` or the `access` option.
	 *
	 * @param topicFn - Function that computes the topic from context and arguments
	 * @param initFn - Function that returns the initial data
	 * @param options - Merge strategy and options
	 *
	 * @example
	 * ```js
	 * export const roomMessages = live.stream(
	 *   (ctx, roomId) => 'chat:' + roomId,
	 *   async (ctx, roomId) => db.messages.forRoom(roomId),
	 *   { merge: 'crud', key: 'id' }
	 * );
	 * ```
	 */
	function stream<
		T extends (ctx: LiveContext, ...args: StreamOutput<S>) => any,
		S extends ValidationSchema | undefined = undefined, Topic extends StreamTopic<S> = StreamTopic<S>, P = never,
		Rules extends true | PiiRedactRules = never, Redacted = never
	>(
		topicFn: Topic,
		initFn: T,
		options?: StreamOptions<S, P, Rules, Redacted>
	): StreamHandler<T, Topic, S, P, Rules | Redacted>;

	// With only the loader type supplied, TypeScript cannot infer the schema
	// or projection generics. Keep inferred calls on the precise overloads.
	function stream<T extends (ctx: LiveContext, ...args: any[]) => any = never>(
		topic: string,
		initFn: NoInfer<T>,
		options?: StreamOptions
	): NoInfer<StreamHandler<T, string, ValidationSchema | undefined, any, any>>;
	function stream<T extends (ctx: LiveContext, ...args: any[]) => any = never>(
		topic: StreamTopic<undefined>,
		initFn: NoInfer<T>,
		options?: StreamOptions
	): NoInfer<StreamHandler<T, StreamTopic<undefined>, ValidationSchema | undefined, any, any>>;

	/**
	 * Create an ephemeral pub/sub channel with no database initialization.
	 * Channels have no initFn - clients subscribe and receive live events immediately.
	 * A `presence` or `cursor` entry stays until the app publishes `leave` or `remove`
	 * for it, also when its tab was closed. Use a room for presence and typing.
	 *
	 * @param topic - Static topic string
	 * @param options - Merge strategy and options
	 *
	 * @example
	 * ```js
	 * export const notices = live.channel('notices:lobby', { merge: 'latest', max: 20 });
	 * ```
	 */
	function channel(
		topic: string,
		options?: { merge?: StreamOptions['merge']; key?: string; max?: number; scope?: SurfaceScope }
	): (ctx: LiveContext, ...args: any[]) => Promise<any>;

	/**
	 * Create an ephemeral pub/sub channel with a dynamic topic.
	 *
	 * @param topicFn - Function that computes the topic
	 * @param options - Merge strategy and options
	 *
	 * @example
	 * ```js
	 * export const cursors = live.channel(
	 *   (ctx, docId) => 'cursors:' + docId,
	 *   { merge: 'cursor' }
	 * );
	 * ```
	 */
	function channel<Topic extends StreamTopic<unknown>>(
		topicFn: Topic,
		options?: { merge?: StreamOptions['merge']; key?: string; max?: number; scope?: SurfaceScope }
	): ((ctx: LiveContext, ...args: any[]) => Promise<any>) & { readonly __streamTopic: Topic };

	/**
	 * Mark a function as a binary RPC handler.
	 * The handler receives `(ctx, buffer, ...jsonArgs)` where buffer is the raw ArrayBuffer.
	 *
	 * @param fn - Handler function (ctx, buffer, ...jsonArgs)
	 *
	 * @example
	 * ```js
	 * export const uploadAvatar = live.binary(live.scoped(live.access.owner(), async (ctx, buffer, filename) => {
	 *   // The server picks the key. The name comes from the browser and is only a label.
	 *   const key = `avatars/${ctx.user.id}/${crypto.randomUUID()}`;
	 *   await storage.put(key, buffer);
	 *   return { url: `/${key}`, name: filename };
	 * }));
	 * ```
	 */
	function binary<T extends (ctx: LiveContext, buffer: ArrayBuffer, ...args: any[]) => any>(
		fn: T,
		options?: {
			/**
			 * Largest payload in bytes. The call is one WebSocket frame, and one above the
			 * adapter's `websocket.maxPayloadLength` (1 MiB by default) closes the connection
			 * before this limit is checked. Use `live.upload` for larger files.
			 * A number above 0 or `Infinity`; anything else throws at the declaration.
			 * @default 10485760
			 */
			maxSize?: number;
			/** The call's budget in milliseconds, on the client stub and as the server deadline; see {@link LiveOptions.timeout}. */
			timeout?: number;
			/** Calls of this function that may run at once in a worker; see {@link LiveOptions.perRouteConcurrent}. */
			perRouteConcurrent?: number;
		}
	): T;

	/**
	 * Mark a function as a streaming upload handler.
	 *
	 * The handler consumes `ctx.stream` (an async iterable of `Uint8Array`
	 * chunks), can react to `ctx.abortSignal` for cancel / disconnect / cap-
	 * exceeded events, and returns a JSON-serialisable result when done.
	 * The Vite plugin generates a client stub returning `UploadHandle<T>`
	 * (see `svelte-realtime/client`).
	 *
	 * Use `live.upload` over `live.binary` when:
	 * - the file or payload is multi-megabyte
	 * - you want progress / cancellation
	 * - you need bounded server memory rather than "buffer the whole
	 *   thing then call the handler"
	 *
	 * Errors thrown from the handler propagate to the client as
	 * `RpcError`. Throw `LiveError(code, message)` for typed codes;
	 * `ctx.publish('__*', ...)` from a handler throws
	 * `LiveError('INVALID_TOPIC')` because `__`-prefixed topics are
	 * reserved for framework-internal channels (use `ctx.platform.publish`
	 * directly if a handler genuinely needs to broadcast on one).
	 *
	 * @param fn - Handler function. Receives an `UploadContext` plus
	 *             positional args forwarded from the client call.
	 * @param options - Optional caps and re-auth controls.
	 *
	 * @example
	 * ```js
	 * export const avatar = live.scoped(live.access.owner(), live.upload(async (ctx, name, mime) => {
	 *   // The server picks the key. The name comes from the browser and is only a label.
	 *   const key = `uploads/${ctx.user.id}/${crypto.randomUUID()}`;
	 *   await storage.put(key, ctx.stream, { signal: ctx.abortSignal });
	 *   return { url: `/${key}`, name, mime };
	 * }, {
	 *   maxSize: 50 * 1024 * 1024,
	 *   reauthEvery: 5 * 1024 * 1024
	 * }));
	 * ```
	 */
	function upload<T extends (ctx: UploadContext, ...args: any[]) => any>(
		fn: T,
		options?: UploadOptions
	): T & { readonly __isUpload: true };

	/**
	 * Register a global middleware that runs before per-module guards for every RPC/stream call.
	 * Call it in `src/hooks.ws.js` or a file that this one imports, where it is
	 * in place before the first call.
	 *
	 * Middleware receives `(ctx, next)` - call `next()` to continue the chain and
	 * return its result. Throw a LiveError, or return `{ ok: false, code, error }`,
	 * to reject the call at once (a handler already started runs to its end).
	 * Applies to RPC, stream and upload calls. Returning anything else without
	 * calling `next()` fails the call with `INTERNAL_ERROR`; calling `next()`
	 * after the call was answered rejects without running the handler.
	 *
	 * The chain encloses the guard, `beforeExecute` and the handler, and also
	 * the background loader re-runs made for a topic's subscribers
	 * (`invalidateOn` and `staleAfterMs` reloads, per-argument `live.derived`
	 * recomputes), so `next` inside `AsyncLocalStorage.run()` scopes a store
	 * to one invocation. A re-run carries `ctx.rerun` and runs under one
	 * current subscriber; returning without calling `next` skips it (nothing
	 * is published), and throwing before `next` refuses that subscriber so
	 * the re-run tries the next one. A derived recompute's ctx has `ws: null`.
	 *
	 * @param fn - Middleware function
	 *
	 * @example
	 * ```js
	 * // src/hooks.ws.js
	 * live.middleware(async (ctx, next) => {
	 *   const start = Date.now();
	 *   const result = await next();
	 *   console.log(`RPC took ${Date.now() - start}ms`);
	 *   return result;
	 * });
	 * ```
	 */
	function middleware(fn: (ctx: LiveContext, next: () => Promise<any>) => Promise<any>): void;

	/**
	 * Mark a handler as fire-and-forget (volatile). The server still runs
	 * the full middleware / guard / rate-limit / validation chain, but does
	 * NOT write a response frame back. The matching client surface is
	 * `rpc.fireAndForget(...args)`, which sends a no-id wire frame and
	 * returns void synchronously.
	 *
	 * Use for high-frequency one-way RPCs where the caller has no reply
	 * to await: cursor moves, drag updates, telemetry beacons, heartbeats.
	 *
	 * Errors on a volatile call still run through the handler's error
	 * path (metrics, server logs) but are not transmitted - per the
	 * fire-and-forget contract.
	 *
	 * @param fn - Handler function (ctx, ...args)
	 *
	 * @example
	 * ```js
	 * export const moveCursor = live.volatile(async (ctx, boardId, pos) => {
	 *   cursor.update(ctx.ws, `board:${boardId}`, pos, ctx.platform);
	 * });
	 * ```
	 *
	 * @example
	 * ```js
	 * // Client
	 * import { moveCursor } from '$live/cursors';
	 *
	 * moveCursor.fireAndForget('board-1', { x: 100, y: 200 });
	 * ```
	 */
	function volatile<T extends RegularHandler>(fn: T): T;

	/**
	 * Mark a live function (RPC, stream, or channel) as deprecated. Additive -
	 * wrap any registered handler and the marker composes with its other markers.
	 * The server sends a one-shot `deprecation` signal on the first response to
	 * each connection for the deprecated path; the client surfaces it as a single
	 * dev-mode console warning (no per-call overhead, no production cost).
	 * A plain handler stays unmarked, so `live(fn)` can serve the replacement.
	 *
	 * @param fn - the handler to mark (any live function)
	 * @param options - `message` (why/what changed), `since` (version deprecated
	 *   in), `use` (replacement path to point callers at), `removeBy` (when it
	 *   will be removed); all optional free-form strings.
	 *
	 * @example
	 * ```js
	 * export const legacyFeed = live.deprecate(
	 *   live.stream('legacy-feed', async (ctx) => loadFeed(ctx)),
	 *   { since: '0.6', use: 'feed', removeBy: '0.7' }
	 * );
	 * ```
	 */
	function deprecate<T extends (ctx: LiveContext, ...args: any[]) => any>(
		fn: T,
		options?: { message?: string; since?: string; use?: string; removeBy?: string }
	): T;
	function deprecate<T extends Function>(
		fn: T,
		options?: { message?: string; since?: string; use?: string; removeBy?: string }
	): T;

	/**
	 * Wrap a stream with a server-side gate predicate.
	 * If the predicate returns false (or a `Promise` resolving to false),
	 * the client receives a graceful no-op (`{ data: null, gated: true }`)
	 * instead of an error. Runs after stream `access` and `live.scoped`
	 * authorization checks so an unauthorized caller receives `UNAUTHENTICATED`
	 * or `FORBIDDEN` rather than learning the gate's verdict. Stacked
	 * `live.gate()` wrappers compose and evaluate outer-to-inner with
	 * short-circuiting so every declared gate must pass before subscribing.
	 * Gates on `live.stream()` and `live.derived()` loaders apply to their
	 * stream. Gates on room or multiplayer `init` apply to the data stream.
	 * A gated callback registered as an RPC throws `VALIDATION`.
	 *
	 * @param predicate - Function checked before subscribing. Sync or async;
	 *                    the framework awaits the return.
	 * @param fn - The stream, channel, aggregate, or stream loader to gate
	 *
	 * @example
	 * ```js
	 * export const betaFeed = live.gate(
	 *   async (ctx) => (await getFlags(ctx.user))?.includes('beta'),
	 *   live.stream('beta-feed', async (ctx) => db.betaFeed.latest(50))
	 * );
	 * ```
	 */
	function gate<T extends Function>(
		predicate: (ctx: LiveContext, ...args: any[]) => boolean | Promise<boolean>,
		fn: T
	): T;

	/**
	 * Declarative per-function rate limiting.
	 * Wraps a live() function with a sliding window rate limiter.
	 *
	 * Wrapping a completed stream, channel, derived, aggregate, flag, room,
	 * multiplayer, document, or smooth declaration throws `VALIDATION`
	 * (`REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`); wrap the stream's loader
	 * function inside the stream declaration instead.
	 *
	 * @param config - Rate limit configuration
	 * @param fn - Handler function (ctx, ...args)
	 *
	 * @example
	 * ```js
	 * export const sendMessage = live.rateLimit({ points: 5, window: 10000 }, async (ctx, text) => {
	 *   const msg = await db.messages.insert({ userId: ctx.user.id, text });
	 *   ctx.publish('messages', 'created', msg);
	 *   return msg;
	 * });
	 * ```
	 */
	function rateLimit<T extends RegularHandler>(
		config: {
			/** Maximum number of calls allowed within the window. */
			points: number;
			/** Time window in milliseconds. */
			window: number;
			/** Custom key function. Defaults to `ctx.user.id`. */
			key?(ctx: LiveContext): string;
			/**
			 * Share one budget with all limiters of this name (1 to 128 printable ASCII
			 * characters without spaces), wherever they are created.
			 */
			name?: string;
		},
		fn: T
	): T;
	function rateLimit<T extends UploadHandler>(
		config: {
			/** Maximum number of calls allowed within the window. */
			points: number;
			/** Time window in milliseconds. */
			window: number;
			/** Custom key function. Defaults to `ctx.user.id`. */
			key?(ctx: UploadContext): string;
			/**
			 * Share one budget with all limiters of this name (1 to 128 printable ASCII
			 * characters without spaces), wherever they are created.
			 */
			name?: string;
		},
		fn: T
	): T;

	/**
	 * Configure registry-level rate limits. The default rule applies to every
	 * RPC path that doesn't have its own per-handler `live.rateLimit(...)`
	 * wrapping; per-path overrides and per-path opt-outs (`exempt`) layer on top.
	 *
	 * Resolution order per RPC call:
	 *   1. Path is in `exempt` -> no rate limit.
	 *   2. Outermost wrapper is `live.rateLimit(...)` -> per-handler rule applies
	 *      immediately (registry is bypassed for that path).
	 *   3. A per-handler `live.rateLimit(...)` sits below another wrapper
	 *      (`live.scoped`, `live.validated`, `live.lock`, `live.breaker`,
	 *      `live.idempotent`) -> calls refused or short-circuited before reaching
	 *      it count against `overrides` / `default`; calls that reach it refund
	 *      the pre-charge before the inner check. The inner limiter charges
	 *      calls it admits. A refusal at the inner check uses neither bucket.
	 *   4. Path is in `overrides` -> override rule applies.
	 *   5. `default` is set -> default rule applies.
	 *   6. Otherwise -> no rate limit.
	 *
	 * Applies to JSON RPCs, `live.binary()` calls, `live.upload()` starts (once per
	 * upload, not per chunk), and binary smooth commands. Stream subscribes and
	 * server-side `.load()` calls are NOT rate-limited by this primitive
	 * (subscribe-rate shaping is the adapter's concern). Pass `null` to clear
	 * the registry.
	 *
	 * @example
	 * ```js
	 * // hooks.ws.js or a startup module
	 * live.rateLimits({
	 *   default: { points: 200, window: 10_000 },
	 *   overrides: {
	 *     'chat/sendMessage': { points: 50, window: 10_000 },
	 *     'orders/create':    { points: 5,  window: 60_000 }
	 *   },
	 *   exempt: ['presence/moveCursor', 'cursor/move']
	 * });
	 * ```
	 */
	function rateLimits(config: {
		default?: { points: number; window: number } | null;
		overrides?: Record<string, { points: number; window: number }>;
		exempt?: string[];
		/**
		 * Windows one worker keeps for guests, and again for signed-in callers.
		 * A caller has one window per limited path. Also covers `live.rateLimit()`.
		 * @default 5000
		 */
		maxBuckets?: number;
		/**
		 * What a caller without a window gets when the table is full. `'reject'`
		 * refuses the call. `'evict'` drops a little-used window of the same pool
		 * and tenant, never a used-up one; a dropped window starts again at zero,
		 * so keep `'reject'` when a limit protects a login or a payment.
		 * @default 'reject'
		 */
		overflow?: 'reject' | 'evict';
	} | null): void;

	/**
	 * Configure the dev-mode publish-rate warning. Off in production builds
	 * regardless of configuration; on in development with sensible defaults.
	 *
	 * When enabled, every connected platform is sampled at `intervalMs`
	 * (default 5000 ms). The first time a topic's measured publish rate
	 * exceeds `threshold` (default 200 events/sec), a one-shot
	 * `console.warn` fires pointing at the `coalesceBy` documentation. One
	 * warning per topic per process. The sampler reads
	 * `platform.pressure.topPublishers` directly - the underlying counters
	 * are already maintained by the adapter, so the cost in development is
	 * a single `setInterval` per platform with no additional per-publish
	 * overhead.
	 *
	 * Pass `false` to disable entirely (useful for noisy dev environments
	 * or for CLI tools that mount `live()` without a UI). Pass `true` (or
	 * call without arguments) to re-enable. Pass an object to override
	 * threshold or interval; either field can be omitted to keep its
	 * current value.
	 *
	 * @example
	 * ```js
	 * // Quiet the warning for a CLI script that doesn't need it
	 * live.publishRateWarning(false);
	 *
	 * // Lower the bar for a noisier environment
	 * live.publishRateWarning({ threshold: 50 });
	 *
	 * // Sample more frequently
	 * live.publishRateWarning({ threshold: 200, intervalMs: 1000 });
	 * ```
	 */
	function publishRateWarning(
		config?: false | true | { threshold?: number; intervalMs?: number }
	): void;

	/**
	 * Configure the dev-mode silent-topic warning. When a stream subscribes
	 * to a topic and no events arrive within `thresholdMs` (default 30000),
	 * the framework logs a one-shot `console.warn` naming the topic and
	 * the common causes - missing `pg_notify` trigger, missing
	 * handler-side `ctx.publish()`, or an intentionally low-traffic topic
	 * the user can suppress.
	 *
	 * Off in production builds regardless of configuration; on by default
	 * in development. Topics starting with `__` (system topics like
	 * `__realtime`, `__signal:*`, `__custom`) are skipped automatically;
	 * users only need to populate `suppress` for application topics that
	 * are intentionally quiet.
	 *
	 * Pass `false` to disable entirely (useful for CI runs or for CLI
	 * tools that mount `live()` without subscribing). Pass `true` (or
	 * call without arguments) to re-enable. Pass an object to override
	 * threshold or per-topic suppression list; either field can be
	 * omitted to keep its current value.
	 *
	 * @example
	 * ```js
	 * // Disable globally
	 * live.silentTopicWarning(false);
	 *
	 * // Lower the bar for a noisier insight (5s instead of 30s)
	 * live.silentTopicWarning({ thresholdMs: 5000 });
	 *
	 * // Suppress per-topic for known-quiet streams
	 * live.silentTopicWarning({ suppress: ['admin:audit', 'cron:reports'] });
	 * ```
	 */
	function silentTopicWarning(
		config?: false | true | { thresholdMs?: number; suppress?: string[] }
	): void;

	/**
	 * Three-state idempotency store contract. Compatible with `createIdempotencyStore`
	 * from `svelte-adapter-uws-extensions/redis/idempotency` or
	 * `svelte-adapter-uws-extensions/postgres/idempotency`.
	 */
	interface IdempotencyStore {
		acquire(key: string, ttlSec: number): Promise<
			| {
				acquired: true;
				commit(value: any): Promise<void>;
				abort(): Promise<void>;
				/** Supply both members to keep a pending claim alive while a handler runs. */
				readonly renewAfterMs?: number;
				/** Return false if the claim has expired or changed hands. */
				renew?(): Promise<boolean>;
			}
			| { pending: true }
			| { result: any }
		>;
	}

	/**
	 * Wrap an RPC handler with idempotency. Identical calls (matched by key)
	 * return the cached result without re-running the handler. Composes with
	 * `live()`, `live.validated()`, `live.rateLimit()`, etc.
	 *
	 * The key is derived from `config.keyFrom(ctx, ...args)` if provided, otherwise
	 * from the client envelope's `idempotencyKey` (set on the client via
	 * `rpc.with({ idempotencyKey })`). When neither is present the call runs
	 * as if the wrapper were absent.
	 *
	 * The cache slot is isolated by RPC path and by the connection's tenant, so
	 * the same key across different RPCs or tenants never collides. When the
	 * key comes from the client envelope (no `keyFrom`), it is also isolated by
	 * the caller's authenticated identity, so one user can never receive another
	 * user's cached result by sending the same key. The `keyFrom` path is
	 * app-owned: encode `ctx.user` into the returned key yourself for per-user
	 * idempotency, or omit it for a deliberately shared slot. Anonymous envelope
	 * keys are isolated into a separate segment from authenticated callers (still
	 * shared among anonymous callers), and envelope keys containing ASCII control
	 * characters are rejected with `INVALID_REQUEST`.
	 *
	 * Only successful results are cached. A throwing handler aborts the slot
	 * so the next caller re-runs. Reusing the same key with a DIFFERENT request
	 * payload throws `LiveError('IDEMPOTENCY_KEY_REUSED')` instead of returning
	 * the first call's result (a genuine idempotent retry must carry the same
	 * body); the framework fingerprints the request args to detect the mismatch.
	 *
	 * The default in-process store holds up to 10,000 running keys and cached
	 * results, with at most 1,000 per tenant. Without a tenant resolver, calls may
	 * use all of them; with one, calls it leaves unscoped share one 1,000-slot
	 * bucket. Inside that share each identity (each connection, for anonymous
	 * callers) may hold a tenth of it: 100 per identity in a tenant, 1,000 without
	 * tenants. The last tenth of each level admits only holders below a hundredth
	 * of it. New guest slots cannot use this reserve. They can be refused at
	 * 9,000 slots overall or 900 within a tenant. Cached results remain readable.
	 * A caller holding its whole identity share replaces its own oldest
	 * result for a client envelope key, so a retry of that key runs again; a
	 * `keyFrom` key may be shared by design and is never replaced. At every other
	 * limit (the store, the tenant, a reserve), or with nothing of its own to give
	 * up, a new key gets `LiveError('IDEMPOTENCY_CAPACITY')` before the handler
	 * runs and every cached result stays, so no caller's traffic evicts another
	 * caller's result. A refusal at the caller's own share carries `retryAfter`,
	 * the milliseconds until the earliest of its results can expire, counting a
	 * running call as committed now, and none while a call on a key of its own
	 * still runs. Server-side calls without a user (`.load()`, form
	 * actions) share one identity-sized bucket per tenant that never replaces.
	 * Cron jobs and alarms have pools of 1,000 of their own that callers cannot
	 * fill; with a tenant resolver each tenant's alarms may hold 100 of theirs.
	 * Pending durable slots are polled for up to five seconds, then return
	 * retryable `IDEMPOTENCY_IN_PROGRESS`; retry the same key and payload.
	 *
	 * A client that repeats a call whose answer was lost says when it sent it
	 * first. If the server may have forgotten the result since, the call
	 * gets `LiveError('IDEMPOTENCY_KEY_EXPIRED')` and the handler does not run.
	 * Waiting never cancels the original owner.
	 * The default store belongs to one worker thread. For several workers or
	 * servers, pass `store: createIdempotencyStore(redis)` from
	 * `svelte-adapter-uws-extensions/redis/idempotency` (or the durable
	 * Postgres twin from `svelte-adapter-uws-extensions/postgres/idempotency` -
	 * same three-state `acquire` contract). With `CLUSTER_WORKERS` above 1 and no
	 * `store`, a call with a key rejects with `UNAVAILABLE` and the handler does
	 * not run. `store: workerIdempotencyStore` keeps one store in each worker.
	 *
	 * Wrapping a completed stream, channel, derived, aggregate, flag, room,
	 * multiplayer, document, or smooth declaration throws `VALIDATION`
	 * (`REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`); wrap the stream's loader
	 * function inside the stream declaration instead.
	 *
	 * @param config - Idempotency configuration
	 * @param fn - Handler function (ctx, ...args)
	 *
	 * @example
	 * ```js
	 * // Server-derived key, default in-memory store, 24h TTL
	 * export const createOrder = live.idempotent(
	 *   {
	 *     keyFrom: (ctx, input) => `order:${ctx.user.id}:${input.clientOrderId}`,
	 *     ttlSeconds: 24 * 3600
	 *   },
	 *   live.validated(OrderSchema, async (ctx, input) => {
	 *     return db.orders.insert({ ...input, userId: ctx.user.id });
	 *   })
	 * );
	 * ```
	 *
	 * @example
	 * ```js
	 * // Client-supplied key, one store for all workers and servers
	 * import { createIdempotencyStore } from 'svelte-adapter-uws-extensions/redis/idempotency';
	 * const store = createIdempotencyStore(redis);
	 *
	 * export const charge = live.idempotent(
	 *   { store },
	 *   async (ctx, input) => stripe.charge(input)
	 * );
	 * ```
	 *
	 * @example
	 * ```js
	 * // Client: make the key once per payment, not per call. A second click or a
	 * // retry has to send the same key, otherwise the card is charged again.
	 * import { charge } from '$live/payments';
	 *
	 * const payment = { key: crypto.randomUUID(), input: { amount: 4200 } };
	 *
	 * export const pay = () => charge.with({ idempotencyKey: payment.key })(payment.input);
	 * ```
	 */
	function idempotent<T extends RegularHandler>(
		config: {
			/** Derive the idempotency key from the call. Returning a falsy value disables idempotency for that call. */
			keyFrom?(ctx: LiveContext, ...args: any[]): string | null | undefined;
			/**
			 * Keep the results under this name instead of the RPC path (1 to 128 printable
			 * ASCII characters without spaces). Wrappers with the same name share their
			 * results. Without one, a wrapper that your own functions call serves a single route.
			 */
			name?: string;
			/** Idempotency store. Defaults to a bounded map in each worker, which is refused with several workers. */
			store?: IdempotencyStore;
			/** Cache TTL in non-negative integer seconds. Defaults to 172800 (48 hours), and with a `store` to as long as the offline queue that sent the call can repeat it, up to 7 days. Use 0 to skip cache writes. */
			ttlSeconds?: number;
			/** Alias in seconds. If both are set, this must equal `ttlSeconds`. */
			ttl?: number;
		},
		fn: T
	): T;
	function idempotent<T extends UploadHandler>(
		config: {
			/** Derive the idempotency key from the call. Returning a falsy value disables idempotency for that call. */
			keyFrom?(ctx: UploadContext, ...args: any[]): string | null | undefined;
			/**
			 * Keep the results under this name instead of the RPC path (1 to 128 printable
			 * ASCII characters without spaces). Wrappers with the same name share their
			 * results. Without one, a wrapper that your own functions call serves a single route.
			 */
			name?: string;
			/** Idempotency store. Defaults to a bounded map in each worker, which is refused with several workers. */
			store?: IdempotencyStore;
			/** Cache TTL in non-negative integer seconds. Defaults to 172800 (48 hours), and with a `store` to as long as the offline queue that sent the call can repeat it, up to 7 days. Use 0 to skip cache writes. */
			ttlSeconds?: number;
			/** Alias in seconds. If both are set, this must equal `ttlSeconds`. */
			ttl?: number;
		},
		fn: T
	): T;

	/**
	 * Lock contract: any object exposing `withLock(key, fn, opts?)` matching
	 * the adapter's Lock plugin. The default in-process lock is created
	 * lazily; pass a custom one for distributed mutex via Redis
	 * (`SET NX PX`) or any other backing store.
	 *
	 * The `opts.maxWaitMs` field, when set, rejects a queued caller with a
	 * typed `LOCK_TIMEOUT` error if it does not acquire within that many
	 * milliseconds. Custom Lock implementations are expected to honor it
	 * (or ignore it for backends where bounded-wait does not apply).
	 */
	interface Lock {
		withLock<T>(
			key: string,
			fn: (signal?: AbortSignal) => T | Promise<T>,
			opts?: { maxWaitMs?: number }
		): Promise<T>;
	}

	/**
	 * Wrap an RPC handler with per-key serialization. The default lock serves
	 * callers on the same key in FIFO order. Calls on different keys run in
	 * parallel. Composes with `live()`,
	 * `live.validated()`, `live.idempotent()`, etc.
	 *
	 * The key is derived per-call: pass a string for a static lock, or a
	 * function `(ctx, ...args) => string | null | undefined` to derive it
	 * from the caller's context. A null / undefined key bypasses the lock
	 * (the handler runs unguarded for that call). A key containing NUL
	 * rejects with `VALIDATION` before the lock is acquired.
	 *
	 * Default lock is in-process and holds a key inside one worker thread.
	 * For several workers or servers, pass
	 * `lock: createDistributedLock(redis)` from
	 * `svelte-adapter-uws-extensions/redis/lock` (or any object exposing
	 * `withLock(key, fn)` matching the contract). With `CLUSTER_WORKERS`
	 * above 1 the option is required: without it, calls that need the lock
	 * reject with `UNAVAILABLE` and the handler does not run.
	 * `lock: createLock()` from `svelte-adapter-uws/plugins/lock` keeps one
	 * lock in each worker on purpose.
	 *
	 * Every acquisition provides `ctx.lockSignal`. It aborts if the lock
	 * reports lease loss or its execution deadline expires. Read it once at
	 * the start of the handler, pass it to cancellable work and check it
	 * before committing a write. A distributed lease is advisory. Where stale
	 * writes must be impossible, use a fenced operation whose destination
	 * rejects older tokens atomically.
	 *
	 * Use for cron-ish triggers, expensive recompute, single-flight cache
	 * fills, and atomic read-modify-write on shared records.
	 *
	 * Wrapping a completed stream, channel, derived, aggregate, flag, room,
	 * multiplayer, document, or smooth declaration throws `VALIDATION`
	 * (`REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`); wrap the stream's loader
	 * function inside the stream declaration instead.
	 *
	 * @example
	 * ```js
	 * // Per-org leaderboard recompute: only one in-flight recompute per org
	 * export const recomputeLeaderboard = live.lock(
	 *   (ctx) => `leaderboard:${ctx.user.organization_id}`,
	 *   async (ctx) => {
	 *     const rows = await db.expensive.recompute(ctx.user.organization_id);
	 *     ctx.publish(`org:${ctx.user.organization_id}:leaderboard`, 'set', rows);
	 *     return rows;
	 *   }
	 * );
	 * ```
	 *
	 * @example
	 * ```js
	 * // Static key (single global section)
	 * export const rebuildSearchIndex = live.lock(
	 *   'search-index-rebuild',
	 *   async (ctx) => searchIndex.rebuild()
	 * );
	 * ```
	 *
	 * @example
	 * ```js
	 * // Distributed lock (multi-instance) via the extensions package
	 * import { createDistributedLock } from 'svelte-adapter-uws-extensions/redis/lock';
	 * const distributedLock = createDistributedLock(redis);
	 *
	 * export const settleInvoice = live.lock(
	 *   { key: (ctx, id) => `invoice:${id}`, lock: distributedLock },
	 *   live.validated(InvoiceIdSchema, async (ctx, id) => settle(id))
	 * );
	 * ```
	 *
	 * @example
	 * ```js
	 * // Bounded wait: queued callers reject with LiveError('LOCK_TIMEOUT')
	 * // after 5s instead of waiting indefinitely behind a slow holder.
	 * export const recomputeReport = live.lock(
	 *   { key: (ctx, id) => `report:${id}`, maxWaitMs: 5000 },
	 *   async (ctx, id) => rebuild(id)
	 * );
	 * ```
	 */
	function lock<T extends RegularHandler>(
		keyOrConfig:
			| string
			| ((ctx: LiveContext, ...args: any[]) => string | null | undefined)
			| {
				key:
					| string
					| ((ctx: LiveContext, ...args: any[]) => string | null | undefined);
				lock?: Lock;
				/**
				 * When set, queued callers waiting for this lock are rejected
				 * with `LiveError('LOCK_TIMEOUT', ...)` after this many
				 * milliseconds. The current holder continues. A custom lock
				 * controls ordering and the wait limit when this is omitted.
				 * `createDistributedLock` retries with jitter and defaults to
				 * a five-second wait.
				 */
				maxWaitMs?: number;
				/** Maximum queued callers per key for the default lock (1000). Zero rejects contention. Configure custom lock capacity on that instance. */
				maxWaitersPerKey?: number;
				/** Abort ctx.lockSignal and reject with LOCK_EXECUTION_TIMEOUT after acquisition (0..2147483647 ms). Mutual exclusion continues until the handler settles. */
				maxExecutionMs?: number;
			},
		fn: T
	): T;
	function lock<T extends UploadHandler>(
		keyOrConfig:
			| string
			| ((ctx: UploadContext, ...args: any[]) => string | null | undefined)
			| {
				key:
					| string
					| ((ctx: UploadContext, ...args: any[]) => string | null | undefined);
				lock?: Lock;
				maxWaitMs?: number;
				maxWaitersPerKey?: number;
				maxExecutionMs?: number;
			},
		fn: T
	): T;

	/**
	 * String-key cluster registry for `live.push` and `live.notify`. The
	 * `ConnectionRegistry<string>` from `svelte-adapter-uws-extensions/redis/registry`
	 * conforms when created with `identify` and optional `sessionIdentify`.
	 * A registry created with `identifyIdentity` takes `{ tenantId, userId }`
	 * targets and is incompatible. Custom string-key registries may also implement
	 * this shape.
	 */
	interface PushRemoteRegistry {
		request<TReply = unknown>(
			target: string,
			event: string,
			data?: unknown,
			options?: { timeoutMs?: number }
		): Promise<TReply>;
		/**
		 * Optional cluster-routed request/reply keyed by an app session id.
		 * This method enables cluster session routing when the registry tracks
		 * session keys. In the extensions string-key registry, set
		 * `sessionIdentify` to register each session for `live.push({ sessionId })`
		 * and `live.notify({ sessionId })`.
		 */
		requestSession?<TReply = unknown>(
			target: string,
			event: string,
			data?: unknown,
			options?: { timeoutMs?: number }
		): Promise<TReply>;
	}

	/**
	 * Configure local push keys or a cluster-routing registry:
	 *
	 * - `identify` - override how `pushHooks.open` extracts the userId
	 *   from a connecting WebSocket. Defaults to reading
	 *   `ws.getUserData()?.user_id ?? ws.getUserData()?.userId`. May return
	 *   `null` / `undefined` for anonymous connections, in which case
	 *   `pushHooks.open` skips registration. A finite number, bigint or
	 *   binary id registers under its text, so the target of user 42 is
	 *   `'42'`. Pass `null` to clear an override and restore the default.
	 *
	 * - `sessionIdentify` - override how `pushHooks.open` extracts the
	 *   sessionId for `live.push({ sessionId })` / `live.notify({ sessionId })`
	 *   routing. Defaults to reading
	 *   `ws.getUserData()?.session_id ?? ws.getUserData()?.sessionId`.
	 *   Independent of `identify`: a connection may register under a userId,
	 *   a sessionId, both, or neither. Pass `null` to clear.
	 *
	 * - `remoteRegistry` - route user targets through `request(userId, ...)`
	 *   first. Use a string-key registry. With `requestSession(sessionId, ...)`,
	 *   `live.push({ sessionId })` and `live.notify({ sessionId })` also route
	 *   cluster-wide. Local entries provide a fallback when the remote registry
	 *   reports the target offline. Pass `null` to clear.
	 *
	 * At least one of `identify` / `sessionIdentify` / `remoteRegistry` must be
	 * provided per call; passing `{}` is a runtime error and rejected here at
	 * compile time. Pass `null` (in place of the whole config object) to clear
	 * all slots at once.
	 *
	 * **Multi-tenancy:** Push and session routes use the exact strings returned
	 * by `identify` / `sessionIdentify`. Use globally unique ids or tenant-encoded
	 * ids consistently for local and remote registration and Realtime targets.
	 * To erase encoded user routes, store the key as the upgrade user id or
	 * explicitly include the encoded user id in your erasure workflow.
	 *
	 * @example
	 * ```js
	 * import { live } from 'svelte-realtime/server';
	 *
	 * // Custom userData shape:
	 * live.configurePush({ identify: (ws) => ws.getUserData()?.account?.id });
	 *
	 * // Route by session for resume-aware push:
	 * live.configurePush({ sessionIdentify: (ws) => ws.getUserData()?.sid });
	 * ```
	 *
	 * @example Cluster routing. Other instances reach only connections passed to
	 * `registry.hooks.open`, and Realtime's own `open` and `close` must stay.
	 * ```js
	 * // hooks.ws.js
	 * import { live, realtime } from 'svelte-realtime/server';
	 * import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
	 * import { createConnectionRegistry } from 'svelte-adapter-uws-extensions/redis/registry';
	 *
	 * const redis = createRedisClient({ url: process.env.REDIS_URL });
	 * const registry = createConnectionRegistry(redis, { identify: (ws) => ws.getUserData()?.userId });
	 *
	 * const hooks = realtime();
	 * export const { message, unsubscribe, shutdown } = hooks;
	 * export function init(ctx) {
	 *   live.configurePush({ remoteRegistry: registry });
	 *   return hooks.init(ctx);
	 * }
	 * export async function open(ws, ctx) {
	 *   hooks.open(ws, ctx);
	 *   await registry.hooks.open(ws, ctx);
	 * }
	 * export async function close(ws, ctx) {
	 *   try { hooks.close(ws, ctx); } finally { await registry.hooks.close(ws, ctx); }
	 * }
	 * ```
	 */
	function configurePush(
		config:
			| { identify: ((ws: WebSocket<RegisteredUser>) => string | number | bigint | object | false | null | undefined) | null; sessionIdentify?: ((ws: WebSocket<RegisteredUser>) => string | number | bigint | object | false | null | undefined) | null; remoteRegistry?: PushRemoteRegistry | null }
			| { identify?: ((ws: WebSocket<RegisteredUser>) => string | number | bigint | object | false | null | undefined) | null; sessionIdentify: ((ws: WebSocket<RegisteredUser>) => string | number | bigint | object | false | null | undefined) | null; remoteRegistry?: PushRemoteRegistry | null }
			| { identify?: ((ws: WebSocket<RegisteredUser>) => string | number | bigint | object | false | null | undefined) | null; sessionIdentify?: ((ws: WebSocket<RegisteredUser>) => string | number | bigint | object | false | null | undefined) | null; remoteRegistry: PushRemoteRegistry | null }
			| null
	): void;

	/**
	 * Right-to-erasure (GDPR Article 17): purge every trace of a user across the
	 * framework's in-memory state and any wired durable store, scoped to one
	 * tenant. A connection-less SERVER action - it is not reachable from the
	 * wire, so the app owns the "should this user be erased" authorization at the
	 * call site. Erases data at rest; it does NOT disconnect the user (do that
	 * from `onForget` or your own socket handling if the session should end too).
	 *
	 * In-memory surfaces purged: the push registry, presence refs (grace timer
	 * cleared, cluster roster decremented when a platform is wired), rate-limit
	 * buckets, and idempotency cached results (via a per-user reverse index - the
	 * opaque cache key cannot be substring-matched). Durable cluster rows
	 * (Redis / Postgres) are erased through the `store.purgeUser` seam wired via
	 * `configureForget({ store })`; the promise resolves ONLY after the durable
	 * store confirms. A worker-scope durable failure
	 * rejects with `LiveError('FORGET_STORE_FAILED')` so the incomplete
	 * erasure can be retried. In-memory or named-document failures reject with
	 * FORGET_INCOMPLETE after attempting every independent surface and the
	 * durable store. An enabled dead-letter store must provide purgeUser.
	 * For a single worker or explicit `scope: 'worker'`, `configureForget({ jobs })`
	 * records the erasure as a resumable job. A failure to record its intent
	 * rejects with FORGET_JOB_FAILED before touching any surface.
	 * `resumeForgetJobs()` runs unfinished jobs again. A run whose job is
	 * abandoned while it works rejects with FORGET_CANCELLED. Each call is its own job;
	 * the result carries its reference as `job`, and a rejection as a
	 * non-enumerable `job` property that is never part of `details`.
	 * The forget.incomplete operator event names failed surfaces without user
	 * IDs or exception payloads; onForget runs only on complete success.
	 * A store reporting cluster-wide owner evictions
	 * (the `ownerSuccessions` envelope) has each successor published on the
	 * room's `:owner` topic through the replay buffer, so subscribers and
	 * resumers on every replica see the successor instead of the erased owner.
	 *
	 * `tenantId` is server-trusted: pass it from your own context (`ctx.tenantId`
	 * or your own logic), never straight off the wire. Defaults to `null`
	 * when neither a tenant resolver nor an erasure store is configured. With
	 * a resolver, configureForget store or enabled dead-letter store, the option
	 * is required: omission rejects with `INVALID_REQUEST`, and an explicit
	 * `null` selects the untenanted scope.
	 *
	 * On a detected cluster, start {@link startForgetCluster} on every worker.
	 * The default call waits for durable confirmation from the entire roster.
	 * A coordinated result includes a job ID and per-worker receipts. Missing
	 * coordination, failed steps and unconfirmed workers reject with
	 * `FORGET_INCOMPLETE`. Inspect the error's `job` and `workers` when available.
	 * Check `status(job)` on the cluster handle before retrying an uncertain call.
	 * Use `scope: 'worker'` only for application-managed delivery. It runs this
	 * worker's local and shared steps and bypasses cluster coordination.
	 *
	 * `cascade` defaults to `true` (the standard purge surface). The object
	 * form extends the cascade: `cascade: { crdt: ['doc-topic', ...] }` drops
	 * the named CRDT documents' loaded server replicas whole (a forgotten
	 * user's edits are merged with no per-user attribution, so the
	 * whole-document drop is the only true erasure; only the app knows which
	 * documents the user contributed to). Pass the original logical names.
	 * With a tenant, each whole name is qualified under that tenant. The
	 * untenanted scope rejects names starting with `@t/` with `INVALID_REQUEST`.
	 * The drop never persists. Delete the durable copy using the
	 * `@t/<tenantId>/<logicalName>` key used by `persist.load` and `persist.store`
	 * for tenant documents, or the logical name in the untenanted scope.
	 * The durable erasure store receives the original logical names.
	 *
	 * Push routing uses globally unique or tenant-encoded user keys. Erasure
	 * matches each user and session route's tenant captured at registration,
	 * even if socket data or the tenant resolver changed after registration.
	 *
	 * The result carries per-surface counts for the trusted server caller. If you
	 * re-expose forget to untrusted clients, map the result to a constant shape
	 * so a 0-vs-N `rowsAffected` does not become a user-existence oracle.
	 *
	 * @example
	 * ```js
	 * // In an admin RPC handler, after your own authz check:
	 * const res = await live.forget(targetUserId, {
	 *   tenantId: ctx.tenantId,
	 *   onForget: ({ userIdHash, tenantId, rowsAffected }) =>
	 *     auditLog.write({ action: 'erasure', userIdHash, tenantId, rowsAffected })
	 * });
	 * ```
	 */
	function forget(
		userId: string,
		opts?: {
			tenantId?: string | null;
			/** Bypass cluster coordination and run this worker's local and shared steps. */
			scope?: 'worker';
			cascade?: boolean | { crdt?: string[]; sharedCrdt?: string[] };
			/** Omit for coordinated erasure, which issues a fresh token automatically.
			 * Otherwise supply the same issued token on every worker and retry. */
			aggregateErasure?: AggregateErasureToken;
			/**
			 * Audit HMAC key: UTF-8 string or bytes, at least 32 bytes. Overrides
			 * configureForget for this call; null selects the legacy unkeyed hash.
			 * Omission inherits the configured key. Validated before any erasure.
			 */
			hashKey?: string | Uint8Array | null;
			onForget?: (record: {
				/** 32 hex characters: HMAC-SHA-256 with hashKey, otherwise unkeyed SHA-256. Stable per key, pseudonymous and linkable; unkeyed values are enumerable. */
				userIdHash: string;
				tenantId: string | null;
				cascade: boolean | { crdt?: string[]; sharedCrdt?: string[] };
				rowsAffected: number;
				surfaces: Record<string, number>;
				at: number;
			}) => void | Promise<void>;
		}
	): Promise<ForgetResult>;

	/**
	 * Send a server-initiated request to a connected user and await the reply.
	 * Routes through the push registry populated by `pushHooks.open` /
	 * `pushHooks.close`, so the user must have an active connection on this
	 * server instance.
	 *
	 * Returns whatever the client's `onPush(event, handler)` returns.
	 *
	 * **Error surface (all `LiveError` with discriminating `.code`):**
	 *
	 * - `VALIDATION` - bad target / event / options / timeoutMs at the call site.
	 * - `NOT_FOUND` - no connection is registered for the userId
	 *   (and no `remoteRegistry` is configured).
	 * - `TIMEOUT` - the client did not reply within `timeoutMs` (default 5000).
	 *   Message text preserves the underlying primitive's wording (`'request
	 *   timed out'`) so substring callers continue to match while migrating
	 *   to `err.code === 'TIMEOUT'`.
	 *
	 * Other rejection sources pass through unchanged: a recipient handler that
	 * throws (caller-defined error), `Error('connection closed')` from the
	 * adapter when the ws closes mid-flight, or any non-timeout error from a
	 * configured `remoteRegistry`.
	 *
	 * Multi-device users see most-recent-connection-wins routing. Cluster-wide
	 * push (any instance routing to any user's ws) requires the connection
	 * registry primitive in the extensions package.
	 *
	 * **Multi-tenancy:** `live.push` is connection-less and is NOT auto-scoped by
	 * `live.tenant`. Under a tenant resolver, `userId` and `sessionId` must be
	 * globally unique (or tenant-encoded via `live.configurePush({ identify, sessionIdentify })`
	 * and passed with the same prefix here); otherwise an equal id in another
	 * tenant replaces the active route. `{ topic }` targets are used verbatim.
	 *
	 * Target by `{ sessionId }` instead of `{ userId }` to route to a specific
	 * session's connection (resume-aware: a reconnecting session keeps its id and
	 * the push follows it to the live socket). Exactly one target key is required.
	 * sessionId routing is single-instance today (the cluster registry is
	 * userId-keyed).
	 *
	 * For fire-and-forget delivery (no reply expected), use `live.notify`
	 * instead. `live.push({ timeoutMs: 0 })` rejects with
	 * `LiveError('VALIDATION')` - `timeoutMs` must be a positive finite
	 * number on this primitive.
	 *
	 * Requires `platform.request` on the worker.
	 *
	 * @example
	 * ```js
	 * // Inside an admin RPC handler:
	 * const reply = await live.push(
	 *   { userId: 'u-123' },
	 *   'confirm-delete',
	 *   { itemId: 42 },
	 *   { timeoutMs: 30_000 }
	 * );
	 * if (reply.confirmed) await actuallyDelete(42);
	 * ```
	 *
	 * The hooks of `realtime()` register every connection for push. Only an app
	 * without `realtime()` wires `pushHooks`:
	 *
	 * @example
	 * ```js
	 * // hooks.ws.js without realtime()
	 * import { pushHooks } from 'svelte-realtime/server';
	 * export const open = pushHooks.open;
	 * export const close = pushHooks.close;
	 * ```
	 */
	function push<TReply = unknown>(
		target: { userId: string } | { sessionId: string },
		event: string,
		data?: unknown,
		options?: { timeoutMs?: number }
	): Promise<TReply>;
	/**
	 * Topic target: broadcast a request to EVERY subscriber of `topic` (this
	 * instance) and aggregate the replies. Partial success - a subscriber that
	 * times out / errors / closed lands in `errors`, never failing the whole
	 * call. Single-instance today (the cross-instance broadcast is a separate
	 * extensions primitive). Requires `platform.requestTopic` on the worker.
	 *
	 * **Multi-tenancy:** `topic` is matched verbatim and is NOT auto-scoped by
	 * `live.tenant`. Under a tenant resolver, pass an already-tenant-qualified
	 * wire topic.
	 */
	function push<TReply = unknown>(
		target: { topic: string },
		event: string,
		data?: unknown,
		options?: { timeoutMs?: number }
	): Promise<{ replies: TReply[]; errors: Array<{ message: string }>; count: number; delivered: number }>;

	/**
	 * Send a server-initiated event to a connected user without awaiting
	 * a reply. The fire-and-forget counterpart to `live.push`.
	 *
	 * **When to use which:**
	 * - `live.push(target, event, data, { timeoutMs })` - request/reply.
	 *   You await a value back from the client's `onPush(event, handler)`.
	 *   `timeoutMs` controls how long you wait. Throws on offline user,
	 *   timeout, client handler error.
	 * - `live.notify(target, event, data)` - fire-and-forget. The client's
	 *   `onPush(event, handler)` still fires (same wire path), but the
	 *   handler's return value is discarded and the call resolves without
	 *   waiting for it. Returns `Promise<void>` that resolves once the
	 *   envelope is dispatched. Never rejects in normal operation: an
	 *   offline user, a remote-registry failure, a client handler that
	 *   throws - all silent. The caller chose `notify` exactly because
	 *   they don't want to deal with delivery state.
	 *
	 * Wire shape is identical to `live.push` today; the difference is
	 * caller-side semantics. When the adapter ships a true no-reply
	 * primitive, the internals swap without changing this caller API.
	 *
	 * **Don't use `live.push({ timeoutMs: 0 })` for fire-and-forget.** It
	 * throws synchronously (timeoutMs must be positive). Wrapping the
	 * throw in `.catch(() => {})` silently swallows it - the push never
	 * fires, the recipient never sees anything, no diagnostic anywhere.
	 * Use `live.notify` instead.
	 *
	 * Validation throws SYNCHRONOUSLY for programming errors (bad target,
	 * empty event name) - those are bugs at the call site, not request-
	 * scoped failures, and you want them surfaced loud.
	 *
	 * **Multi-tenancy:** `live.notify` is connection-less and is NOT auto-scoped
	 * by `live.tenant`. Under a tenant resolver, `userId` and `sessionId` must be
	 * globally unique (or tenant-encoded via `live.configurePush({ identify, sessionIdentify })`
	 * and passed with the same prefix here), and `{ topic }` targets are used
	 * verbatim.
	 *
	 * @example
	 * ```js
	 * // Inside an upload completion handler:
	 * live.notify({ userId: upload.userId }, 'upload:complete', { id: upload.id });
	 * // Fire-and-forget. Returns immediately. If the user is offline,
	 * // silently drops - they'll see the result on next page load.
	 * ```
	 */
	function notify(
		target: { userId: string } | { sessionId: string } | { topic: string },
		event: string,
		data?: unknown
	): Promise<void>;

	/**
	 * Configure cross-instance revocation delivery. Same-process cluster workers
	 * (`CLUSTER_WORKERS > 1`) receive revocations after init or open over a
	 * `platform.processId`-scoped BroadcastChannel. Pass `{ transport }` to fan
	 * revocations out across multiple processes or pods (for example over Redis
	 * pub/sub or Postgres LISTEN/NOTIFY). Pass `null` (or `{ transport: null }`)
	 * to clear.
	 */
	function configureRevocation(config: RevocationConfig | null): void;

	/**
	 * Close tracked connections only. Invalidate credentials separately and check
	 * them on upgrade and open. A later open, including a pending handshake,
	 * can still connect. There is no stored ban.
	 *
	 * Revoke and immediately close every tracked WebSocket connection matching
	 * `target` with close code `4403` and a registered reason token
	 * (`session_revoked`, `user_banned`, `tenant_suspended`, `replaced`, or
	 * `policy`). Unlike `live.push`, which routes to one connection, revocation
	 * closes every matching tab and device on this worker, broadcasts to sibling
	 * workers in the same process, and publishes to any configured cross-process
	 * revocation transport.
	 *
	 * The bundled client treats `4403` as terminal, stops reconnecting, and
	 * exposes `{ code: 4403, reason }` on the `revoked` store. No free text or
	 * personal data travels on the close frame.
	 *
	 * Connections are indexed using the same `identify` and `sessionIdentify`
	 * extractors configured via `live.configurePush()` (defaulting to
	 * `ws.getUserData()?.user_id ?? userId` and `session_id ?? sessionId`).
	 * Under multi-tenancy, omitting `tenantId` on `{ userId }` or `{ sessionId }`
	 * revokes matching sockets across all tenants; pass `tenantId` alongside
	 * `userId` or `sessionId` to restrict eviction to one tenant.
	 */
	function revoke(
		target: RevocationTarget,
		options?: RevokeOptions
	): Promise<RevokeResult>;

	/**
	 * Mark a function as RPC-callable with schema validation.
	 * Validates args[0] against the schema before calling fn.
	 * With typed Standard Schema metadata the RPC accepts the schema's input
	 * and the handler receives its parsed output.
	 * Supports any [Standard Schema](https://standardschema.dev/)-compatible schema,
	 * including Zod, ArkType, Valibot v1+, and others.
	 *
	 * Wrapping a completed stream, channel, derived, aggregate, flag, room,
	 * multiplayer, document, or smooth declaration throws `VALIDATION`
	 * (`REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER`); validate stream arguments with
	 * `options.args` or wrap the stream's loader function instead.
	 *
	 * @param schema - Zod, ArkType, Valibot, or any Standard Schema-compatible schema
	 * @param fn - Handler function (ctx, validatedInput, ...rest)
	 *
	 * @example
	 * ```js
	 * import { z } from 'zod';
	 * const SendSchema = z.object({ text: z.string().min(1) });
	 * export const send = live.validated(SendSchema, async (ctx, input) => {
	 *   // input is validated and typed
	 * });
	 * ```
	 *
	 * @example
	 * ```js
	 * import { type } from 'arktype';
	 * const SendSchema = type({ text: 'string>0' });
	 * export const send = live.validated(SendSchema, async (ctx, input) => {
	 *   // works with any Standard Schema-compatible validator
	 * });
	 * ```
	 */
	function validated<S extends ValidationSchema, T extends RegularHandler<[input: ValidationOutput<S>, ...args: any[]]>>(
		schema: S,
		fn: T
	): ValidatedRpc<S, T>;
	function validated<S extends ValidationSchema, T extends UploadHandler<[input: ValidationOutput<S>, ...args: any[]]>>(
		schema: S,
		fn: T
	): ValidatedRpc<S, T>;

	/**
	 * Create a server-side scheduled function that publishes to a topic on a cron schedule.
	 *
	 * The function receives a `ctx` object with `publish`, `throttle`, `debounce`, and `signal`.
	 * If the function returns a value, it is published as a `set` event on the topic.
	 * If the function returns `undefined`, no automatic publish happens (use `ctx.publish` instead).
	 *
	 * @param schedule - Cron expression (5 fields: minute hour day month weekday)
	 * @param topic - Topic to publish results to
	 * @param fn - Async function to run on schedule
	 *
	 * @example
	 * ```js
	 * // Return a value - published as 'set' automatically
	 * export const refreshStats = live.cron('*\/5 * * * *', 'stats', async () => {
	 *   return db.stats();
	 * });
	 *
	 * // Use ctx.publish for fine-grained control (e.g. crud streams)
	 * export const cleanup = live.cron('0 * * * *', 'boards', async (ctx) => {
	 *   const stale = await listStaleBoards();
	 *   for (const board of stale) {
	 *     await deleteBoard(board.board_id);
	 *     ctx.publish('boards', 'deleted', { board_id: board.board_id });
	 *   }
	 * });
	 * ```
	 */
	function cron<T extends ((ctx: CronContext) => any) | (() => any)>(
		schedule: string,
		topic: string,
		fn: T,
		options?: { scope?: SurfaceScope }
	): T;

	/**
	 * Declare a server-side feature flag exposed as a readable stream.
	 *
	 * A flag is a thin wrapper over `live.stream`: it declares a
	 * `merge: 'set'` topic carrying the flag value, and any `.set(value)`
	 * pushes the new value to every subscriber. On the client,
	 * `$live/<module>` exposes the export as a readable store carrying the
	 * current value.
	 *
	 * Flags are cluster-consistent by default: a single-entry shared replay
	 * buffer is enabled, so `.set()` writes the cluster-shared buffer and a
	 * subscriber that connects fresh - to any replica, including one that
	 * never set the flag locally - is served the cluster-latest value.
	 * Already-subscribed clients stay in sync across the cluster as `.set()`
	 * relays the update. Pass a custom `replay` object to size the buffer, or
	 * `replay: false` to opt out (single-process apps lose nothing, since the
	 * locally cached value is authoritative in one process).
	 *
	 * `.set(value)` publishes through the framework-owned platform (the same
	 * path as the top-level `publish()` helper), so the new value reaches
	 * every local subscriber and relays across the cluster when a bus is
	 * wired. Call it from any server context after the platform has been
	 * captured. `.get()` reads the current value on the server synchronously.
	 * An internal watcher, installed when the registry module loads, takes in
	 * every `set` that arrives. One that did not arrive is read from the shared
	 * buffer in the background, at most every 10 seconds and only while `.get()`
	 * is called. `getLatest()` reads the shared buffer directly: use it for the
	 * first read after a start and wherever an old answer matters.
	 *
	 * @param topic - Topic carrying the flag value
	 * @param initialValue - Value served to subscribers before the first `.set`
	 * @param options - Optional `replay` to size the shared buffer, or `replay: false` to opt out
	 *
	 * @example
	 * ```js
	 * // src/live/flags.js
	 * // realtime-allow-public: every client may read the flag
	 * export const maintenance = live.flag('flag:maintenance', false);
	 * ```
	 *
	 * @example
	 * ```js
	 * // src/live/admin.js, since a guard in flags.js would also stop clients from reading the flag
	 * import { maintenance } from './flags.js';
	 *
	 * export const _guard = guard((ctx) => {
	 *   if (ctx.user?.role !== 'admin') throw new LiveError('FORBIDDEN');
	 * });
	 *
	 * export const setMaintenance = live(async (ctx, on) => {
	 *   maintenance.set(on);
	 * });
	 * ```
	 */
	function flag<V = any>(
		topic: string,
		initialValue?: V,
		options?: { replay?: boolean | { size?: number }; scope?: SurfaceScope }
	): ((ctx: LiveContext, ...args: any[]) => Promise<V>) & { set(value: V): any; get(): V; getLatest(): Promise<V> };

	/**
	 * Create a real-time incremental aggregation over a source topic.
	 *
	 * @param source - Topic to watch
	 * @param reducers - Field definitions with init/reduce/compute (and `combine` when using sliding windows)
	 * @param options - Output topic, optional snapshot, debounce, optional `windows`
	 *
	 * @example
	 * ```js
	 * // Single-state aggregate (no windows)
	 * export const orderStats = live.aggregate('orders', {
	 *   count: { init: () => 0, reduce: (acc, event) => event === 'created' ? acc + 1 : acc },
	 *   total: { init: () => 0, reduce: (acc, event, data) => event === 'created' ? acc + data.amount : acc },
	 *   avgValue: { compute: (state) => state.count > 0 ? state.total / state.count : 0 }
	 * }, { topic: 'order-stats' });
	 * ```
	 *
	 * @example
	 * ```js
	 * // Windowed aggregate - emits one output topic per window:
	 * //   events:view:topk:last10min, events:view:topk:today,
	 * //   events:view:topk:thisMonth, events:view:topk:lifetime
	 * import { combineCounts } from 'svelte-realtime/server';
	 *
	 * export const trending = live.aggregate('events:view', {
	 *   counts: {
	 *     init: () => ({}),
	 *     reduce: (acc, event, data) => event === 'viewed'
	 *       ? { ...acc, [data.itemId]: (acc[data.itemId] ?? 0) + 1 }
	 *       : acc,
	 *     combine: combineCounts // required for sliding windows
	 *   },
	 *   top: {
	 *     compute: (state) => Object.entries(state.counts)
	 *       .sort((a, b) => b[1] - a[1])
	 *       .slice(0, 10)
	 *       .map(([itemId, count]) => ({ itemId, count }))
	 *   }
	 * }, {
	 *   topic: 'events:view:topk',
	 *   windows: {
	 *     last10min: { type: 'sliding', durationMs: 600_000, slideMs: 30_000 },
	 *     today:     { type: 'tumbling', period: 'daily', tz: 'UTC' },
	 *     thisMonth: { type: 'tumbling', period: 'monthly', tz: 'UTC' },
	 *     lifetime:  { type: 'lifetime' }
	 *   }
	 * });
	 * ```
	 *
	 * @example
	 * ```js
	 * // Client: subscribe to the windows you need
	 * import { trending } from '$live/topk';
	 * const rows = $derived(trending.last10min.current?.top ?? []);
	 * ```
	 */
	function aggregate(
		source: string,
		reducers: Record<string, {
			init?(): any;
			reduce?(acc: any, event: string, data: any): any;
			compute?(state: Record<string, any>): any;
			combine?(...buckets: any[]): any;
		}>,
		options: {
			topic: string;
			/**
			 * Restore a single total or a window named `lifetime`. Return an empty
			 * object, null or nothing for no saved state. A failed read retries.
			 * Each success replaces the total and applies up to 10,000 events
			 * since that read began. One that the read already saw counts twice.
			 */
			snapshot?(): Promise<Record<string, any> | null | void>;
			/**
			 * Independent loaders for lifetime and tumbling windows. The same
			 * retry and empty-value rules as `snapshot` apply. After a failure
			 * readers get local values and broadcasts wait up to ten seconds.
			 * After 60 seconds a slow read stops blocking delivery. A tumbling
			 * boundary discards any pending result from the closed period.
			 */
			snapshots?: Record<string, () => Promise<Record<string, any> | null | void>>;
			/**
			 * Default debounce in milliseconds for output publishes.
			 * Per-window override available via `WindowSpec.debounce`.
			 */
			debounce?: number;
			/**
			 * Relay computed output through the configured bus or native worker relay
			 * (default true). Set false only if every serving worker folds the same
			 * complete source history and publishes its own local result.
			 */
			relayOutput?: boolean;
			/**
			 * Publish the output only on the worker elected by `realtime({ bus, leader })`.
			 * The others keep counting, so that one of them can take over. A worker that
			 * starts counts from `init()` unless `snapshot` gives it a start value.
			 * Cannot be combined with `relayOutput: false`.
			 * @default false
			 */
			leaderOnly?: boolean;
			/** Called after a client successfully attaches to an aggregate output. */
			onSubscribe?(ctx: LiveContext, topic: string): void | Promise<void>;
			/** Called when an observer unsubscribes or disconnects. Counts other local sockets. */
			onUnsubscribe?(ctx: LiveContext, topic: string, remainingSubscribers: number): void | Promise<void>;
			/**
			 * Optional time-windowing. When set, the aggregate maintains
			 * one state slice per declared window, emits one output topic
			 * per window at `${topic}:${windowName}`, and the client
			 * stub becomes a namespace object keyed by window name. Omit
			 * for the single-state form (existing behavior, unchanged).
			 */
			windows?: Record<string, WindowSpec>;
			/**
			 * Required for confirmed live.forget erasure of arbitrary reducer data.
			 * 'retain' declares all reducer state, snapshots and outputs non-personal:
			 * keep them and their timers while clearing the privacy contributor
			 * cohorts whole (a contributor id need not be the userId) for every tenant,
			 * whatever tenantId the erasure names; a thresholded output holds its last
			 * value until k contributors return.
			 * 'reset' resets the entire aggregate across all users, tenants, windows
			 * and buckets, cancels pending output/hydration and publishes a clean
			 * initial value. A reset advances the privacy noise generation. Clustered
			 * workers must share an aggregateGenerationStore and erasure token.
			 * init() must return non-personal serializable state (no functions or shared memory).
			 * Missing policy or failed reset reports FORGET_INCOMPLETE.
			 * Coordinated erasure resets the registered aggregates on each worker.
			 * With explicit worker scope, deliver the same token to every worker.
			 */
			forget?: 'reset' | 'retain';
			/**
			 * Privacy layer: cohort suppression and/or keyed statistical
			 * noise on the published aggregate. Default off. `strategy` 'suppress'
			 * withholds the aggregate until at least `k` distinct contributors
			 * (counted via `contributor(data)`) have fed the window - holding the
			 * last published value, never a null/marker. 'perturb' adds zero-mean
			 * Laplace / Gaussian noise to numeric fields. 'hybrid' (default) does
			 * both. Noise is keyed by the operator secret, topic and window (the
			 * tenant seed slot is reserved and empty) so every cluster replica
			 * emits identical noise. Not a differential privacy guarantee; see
			 * AggregatePrivacyConfig for the limits.
			 */
			privacy?: AggregatePrivacyConfig;
			/** Surface addressing scope (`'shared'` watches `@s/<source>` and emits `@s/<topic>`). @default 'tenant' */
			scope?: SurfaceScope;
			/**
			 * Enable replay buffering on aggregate output topic(s). Cannot be combined
			 * with `relayOutput: false` (local-only outputs bypass replay buffering) or
			 * `forget: 'reset'` (replay buffers retain pre-erasure values across resets).
			 * @default false
			 */
			replay?: boolean | { size?: number };
		}
	): (ctx: LiveContext, ...args: any[]) => Promise<any>;

	/**
	 * Create a server-side reactive side effect.
	 * Effects fire when source topics publish. Fire-and-forget - no data, no topic.
	 *
	 * Each effect runs at most `maxConcurrent` calls at once and queues at most
	 * `maxQueued` more in publish order; a publish past both limits follows
	 * `overflow`.
	 *
	 * Every worker that receives an event runs the effect, so two servers on a bus
	 * send two mails. With `leaderOnly` only the worker elected by
	 * `realtime({ bus, leader })` runs it.
	 *
	 * @param sources - Topic names to watch
	 * @param fn - Async function called on each matching publish
	 * @param options - Debounce and concurrency settings
	 *
	 * @example
	 * ```js
	 * export const orderNotifications = live.effect(['orders'], async (event, data, platform) => {
	 *   if (event === 'created') {
	 *     await email.send(data.userEmail, 'Order confirmed', templates.orderConfirm(data));
	 *   }
	 * }, { leaderOnly: true });
	 * ```
	 */
	function effect(
		sources: string[],
		fn: (event: string, data: any, platform: Platform) => void | Promise<void>,
		options?: EffectOptions
	): Function;

	/**
	 * Create a server-side computed stream that recomputes when any source topic publishes.
	 *
	 * Static form: pass an array of topic names to watch.
	 * Dynamic form: pass a synchronous function that receives runtime args and returns topic names.
	 * A source factory must return its array directly; use the compute function for asynchronous work.
	 * Supply the underlying compute function. A realtime declaration or lazy
	 * wrapper throws `REALTIME-ERR-NESTED-STREAM-LOADER` at declaration.
	 *
	 * @param sources - Topic names to watch, or a factory function that receives runtime args
	 * @param fn - Async function that computes the derived value
	 * @param options - Merge mode, debounce, and dynamic output scope settings
	 *
	 * @example
	 * ```js
	 * // Static sources
	 * export const summary = live.derived(['orders', 'inventory'], async () => {
	 *   return { totalOrders: await db.orders.count(), totalItems: await db.inventory.count() };
	 * });
	 *
	 * // Dynamic sources (parameterized)
	 * export const stats = live.derived(
	 *   (orgId) => [`memberships:${orgId}`, `emails:${orgId}`],
	 *   async (ctx, orgId) => {
	 *     return { members: await countMembers(orgId), emails: await countEmails(orgId) };
	 *   },
	 *   { debounce: 100 }
	 * );
	 * ```
	 */
	// Compare the exact argument tuple first so a generic wrapper can pass its
	// loader through. A source may also take extra arguments the loader ignores.
	function derived<T extends (ctx: LiveContext, ...args: any[]) => any = never>(
		sources: LoaderSources<NoInfer<T>>,
		fn: NoInfer<T> & ((ctx: LiveContext, ...args: Parameters<LoaderSources<NoInfer<T>>>) => any),
		options?: DynamicDerivedOptions<LoaderSources<NoInfer<T>>>
	): NoInfer<T> & (NoInfer<T> extends () => string[] ? ((ctx: LiveContext) => ReturnType<T>) : unknown)
		& { readonly __derivedSourceFactory: LoaderSources<T, any[]> };
	function derived<T extends (ctx: LiveContext, ...args: any[]) => any = never>(
		sources: LoaderSources<NoInfer<T>, any[]>,
		fn: NoInfer<T> & ((ctx: LiveContext, ...args: Parameters<LoaderSources<NoInfer<T>, any[]>>) => any),
		options?: DynamicDerivedOptions<LoaderSources<NoInfer<T>, any[]>>
	): NoInfer<T> & (NoInfer<T> extends () => string[] ? ((ctx: LiveContext) => ReturnType<T>) : unknown)
		& { readonly __derivedSourceFactory: LoaderSources<T, any[]> };
	function derived<
		Sources extends DerivedSources,
		T extends (ctx: LiveContext, ...args: Parameters<Sources>) => any = (ctx: LiveContext, ...args: Parameters<Sources>) => any,
		Leader extends boolean = false
	>(
		sources: Sources,
		fn: T,
		options?: DynamicDerivedOptions<Sources, Leader>
	): T & { readonly __derivedSourceFactory: Sources };
	function derived<T extends () => any>(sources: string[], fn: T, options?: DerivedOptions): T;

	/**
	 * Create a collaborative room that bundles data stream, presence, cursors, and scoped RPC.
	 * Supply the underlying loader as `init`. A realtime declaration or lazy
	 * wrapper throws `REALTIME-ERR-NESTED-STREAM-LOADER` at declaration.
	 *
	 * @param config - Room configuration
	 *
	 * @example
	 * ```js
	 * export const board = live.room({
	 *   topic: (ctx, boardId) => 'board:' + boardId,
	 *   topicArgs: 1,
	 *   init: async (ctx, boardId) => db.cards.forBoard(boardId),
	 *   presence: (ctx) => ({ name: ctx.user.name }),
	 *   cursors: true,
	 *   guard: async (ctx, boardId) => {
	 *     if (!await db.members.has(boardId, ctx.user?.id)) throw new LiveError('FORBIDDEN');
	 *   },
	 *   actions: {
	 *     addCard: async (ctx, boardId, title) => {
	 *       const card = await db.cards.insert({ boardId, title });
	 *       ctx.publish('created', card);
	 *       return card;
	 *     }
	 *   }
	 * });
	 * ```
	 */
	function room<Topic extends RoomConfig['topic'], Actions extends RoomActions>(
		config: RoomConfig & { topic: Topic; actions?: Actions }
	): RoomExport & RoomHandlers<Topic, Actions>;

	/**
	 * Bundle the collaborative surfaces (live cursors and presence) into one
	 * declaration whose codegen produces a connection-aware client object.
	 * Reuses the room sub-stream machinery for the `data` / `presence` /
	 * `cursors` streams, then adds the `status` connection store and the
	 * `move` / `reportViewport` cursor methods on the client. The cursor
	 * methods publish a keyed update to the room's cursor sub-topic, so the
	 * `cursors` stream reflects every connected client's position.
	 * Supply the underlying loader as `init`. A realtime declaration or lazy
	 * wrapper throws `REALTIME-ERR-NESTED-STREAM-LOADER` at declaration.
	 *
	 * @example
	 * ```js
	 * export const board = live.multiplayer({
	 *   topic: (ctx, id) => 'board:' + id,
	 *   presence: (ctx) => ({ id: ctx.user.id, name: ctx.user.name }),
	 *   cursors: true
	 * });
	 * ```
	 */
	function multiplayer<Topic extends MultiplayerConfig['topic'], Actions extends RoomActions>(
		config: MultiplayerConfig & { topic: Topic; actions?: Actions }
	): MultiplayerExport & RoomHandlers<Topic, Actions>;

	/**
	 * Declare a topic of smoothed (predicted / reconciled) entities. The app
	 * writes ONE pure `apply(state, command, ctx)` in a plain shared module;
	 * the server runs it on an authoritative tick and the component constructs
	 * the view with the same import, so prediction and authority can never
	 * drift. Each connected identity owns exactly one entity per topic; a
	 * client can only ever send commands, never state.
	 *
	 * @example
	 * ```js
	 * import { apply } from './board.shared.js';
	 *
	 * export const shape = live.smooth({
	 *   topic: (ctx, boardId) => 'shape:' + boardId,
	 *   apply,
	 *   initial: { x: 0, y: 0 }
	 * });
	 * ```
	 */
	function smooth(config: SmoothConfig): SmoothExport;

	/**
	 * Declare a conflict-free shared document with named containers. Every
	 * client holds a local replica: reads never await the network, writes
	 * apply immediately (no pending state), and concurrent edits from any
	 * number of peers merge to the same value on every replica. Reconnects
	 * and offline sessions reconcile through one idempotent state-vector
	 * exchange. The guard resolves to a per-document `{read, write, comment}`
	 * access record (a boolean return widens to all three rights).
	 *
	 * @example
	 * ```js
	 * export const board = live.doc({
	 *   topic: (ctx, boardId) => 'board:' + boardId,
	 *   guard: (ctx) => live.access.owner()(ctx) && { read: true, write: isEditor(ctx.user) },
	 *   persist: {
	 *     load: (topic) => db.loadSnapshot(topic),
	 *     store: (topic, bytes) => db.saveSnapshot(topic, bytes)
	 *   }
	 * });
	 * ```
	 */
	function doc(config: DocConfig): DocExport;

	/**
	 * Declare a conflict-free shared map: `live.doc` sugar whose
	 * component-side store IS the keyed container. Same options as
	 * {@link doc}.
	 */
	function map(config: DocConfig): DocExport;

	/**
	 * Declare a conflict-free shared list: `live.doc` sugar whose
	 * component-side store IS the ordered container. Same options as
	 * {@link doc}.
	 */
	function array(config: DocConfig): DocExport;

	/**
	 * Create a webhook-to-stream bridge.
	 * The returned handler can be used in a SvelteKit +server.js POST endpoint.
	 *
	 * @param topic - Topic to publish events to
	 * @param config - Verification and transformation functions
	 *
	 * @example
	 * ```js
	 * export const stripeEvents = live.webhook('payments', {
	 *   verify: ({ body, headers }) => stripe.webhooks.constructEvent(body, headers['stripe-signature'], secret),
	 *   transform: (event) => ({ event: event.type, data: event.data.object })
	 * });
	 * ```
	 */
	function webhook(topic: string, config: WebhookConfig): WebhookHandler;

	/**
	 * Webhook namespace. `live.webhooks.inbound` is `live.webhook` (bridge an
	 * external HTTP webhook into a topic). `live.webhooks.outbound` fires an
	 * outbound HTTP webhook when any source topic publishes - leader-gated,
	 * retried, optionally HMAC-signed, with an `idempotency-key` header and a
	 * built-in SSRF guard on the target URL. The flat `live.webhook` stays as a
	 * back-compat alias for the inbound form.
	 */
	const webhooks: {
		inbound(topic: string, config: WebhookConfig): WebhookHandler;
		outbound(sources: string[], config: OutboundWebhookConfig): OutboundWebhookHandler;
	};

	/**
	 * Opt-in Prometheus metrics integration. Instruments RPC calls, stream
	 * subscriptions, and background work. Disabled until called. RPC delivery
	 * outcomes are separate from execution: delivered, backpressure, closed,
	 * or exception. Delivery acceptance is not a client acknowledgement.
	 *
	 * Background work (cron, alarm, poll, derived, effect, outbound webhook and
	 * dead-letter replay) is reported through the `svelte_realtime_background_*`
	 * series described by {@link BACKGROUND_METRICS}. Their gauges are written
	 * with `set`, so a registry gauge without it leaves them empty.
	 *
	 * Call once at server start (e.g. the top of `src/hooks.ws.{js,ts}`).
	 * See docs/metrics.md for a working example that pairs this with `createMetrics()` from
	 * `svelte-adapter-uws-extensions/prometheus`.
	 *
	 * @param registry - Object matching the {@link MetricsRegistry} shape
	 *
	 * @example
	 * ```js
	 * import { createMetrics } from 'svelte-adapter-uws-extensions/prometheus';
	 *
	 * live.metrics(createMetrics(), { lifeline: true });
	 * ```
	 */
	function metrics(registry: MetricsRegistry, options?: MetricsOptions): void;
	function metrics(registry: MetricsRegistry | PrometheusRegistry, options?: MetricsOptions): void;
	interface MetricsOptions {
		/**
		 * Stratify RPC execution series by client cohort (device class, network
		 * class, region - whatever your upgrade hook stashed on the
		 * connection's user data). Classified ONCE per connection and cached;
		 * distinct labels are bounded at 16 (overflow folds into `'other'`;
		 * a missing socket or throwing classifier reads `'unknown'`). Never
		 * trust the aggregate: a healthy-looking p99 can hide a cohort that
		 * is entirely broken, because the fast majority drowns it.
		 */
		cohort?: (userData: RegisteredUser) => string;
		/**
		 * Pause-aware scrape path: pre-serialize the registry on a background
		 * interval (default 5000 ms, unref'd) into an in-memory snapshot and
		 * serve THAT from the admin route `GET <adminPath>/metrics` - a
		 * scrape costs O(1) at request time (snapshot age rides the
		 * `x-snapshot-age-ms` header), so it keeps answering while the
		 * process is melting instead of adding serialization work to the
		 * overloaded loop. Requires a registry with `serialize()` and the
		 * `realtime({ admin })` route for auth.
		 */
		lifeline?: boolean | { intervalMs?: number };
	}

	/**
	 * Per-subsystem performance budget with drift tracking: declare how long
	 * a subsystem is ALLOWED to take, measure what it ACTUALLY takes, and let
	 * dashboards render budget vs actual over time (the drift is the early
	 * warning; the exceeded counter is the alert). Requires `live.metrics()`
	 * first. Emits `svelte_realtime_perf_budget_seconds` (gauge),
	 * `svelte_realtime_perf_actual_seconds` (histogram), and
	 * `svelte_realtime_perf_budget_exceeded_total` (counter), labeled by
	 * `subsystem`.
	 *
	 * @example
	 * ```js
	 * const tickBudget = live.perfBudget('tick', 8);
	 * // per tick:
	 * tickBudget.measure(() => runTick());   // or tickBudget.track(elapsedMs)
	 * ```
	 */
	function perfBudget(subsystem: string, budgetMs: number): {
		/** Record one observed duration (ms). Over-budget observations count toward the exceeded total. */
		track(ms: number): void;
		/** Time a sync or async fn (rejections still tracked) and return its result. */
		measure<T>(fn: () => T): T;
	};

	/**
	 * Push, not poll. This helper IS a polling loop (`fn` every
	 * `intervalMs`; stop via the returned function) - but reaching for it
	 * earns a one-time dev nudge toward the push-shaped primitive that
	 * almost always fits better: `live.stream` with `invalidateOn`,
	 * `live.derived`, or a per-room alarm. Polling burns CPU/DB on unchanged
	 * data and adds up to a full interval of latency; a publish costs
	 * nothing until something actually changes.
	 */
	function poll(fn: () => void | Promise<void>, intervalMs: number): () => void;

	/**
	 * One of the pressure reasons emitted by the adapter, in fixed precedence
	 * order: `MEMORY > CAPACITY > CPU_QUOTA > PSI > PUBLISH_RATE > SUBSCRIBERS > NONE`.
	 */
	type PressureReason = (typeof PRESSURE_REASONS)[number];

	/**
	 * Snapshot shape returned by `platform.pressure`. Mirrors the
	 * `PressureSnapshot` interface from svelte-adapter-uws.
	 */
	interface PressureSnapshot {
		active: boolean;
		subscriberRatio: number;
		publishRate: number;
		memoryMB: number;
		reason: PressureReason;
	}

	/**
	 * Configure pressure-aware admission control. Each named class maps to
	 * either an array of pressure reasons (shed when `platform.pressure.reason`
	 * is in the array) or a `(snapshot) => boolean` predicate.
	 *
	 * Once configured, `ctx.shed(className)` evaluates the matching rule
	 * against the current `platform.pressure`, and any
	 * `live.stream({ classOfService })` auto-rejects new subscribes under
	 * matching pressure with the `OVERLOADED` code.
	 *
	 * Call it in `src/hooks.ws.js` or a file that this one imports, where it is
	 * in place before the first call. Pass `null` to clear (tests).
	 *
	 * Zero overhead when never called: `ctx.shed` returns `false` and
	 * `classOfService` is a no-op.
	 *
	 * @example
	 * ```js
	 * live.admission({
	 *   classes: {
	 *     critical:    [],                                          // never shed
	 *     interactive: ['MEMORY'],                                  // shed only on memory pressure
	 *     background:  ['MEMORY', 'CAPACITY', 'CPU_QUOTA', 'PSI', 'PUBLISH_RATE', 'SUBSCRIBERS'] // shed on any active pressure
	 *   }
	 * });
	 * ```
	 */
	function admission(config: {
		classes: Record<string, PressureReason[] | ((snapshot: PressureSnapshot) => boolean)>;
	} | null): void;

	/**
	 * Wrap a stream initFn or RPC handler with a circuit breaker.
	 * When the breaker is open, returns the fallback value or throws SERVICE_UNAVAILABLE.
	 *
	 * When `live.validated(schema, handler)` is passed directly to `live.breaker`,
	 * the schema runs before admission so invalid input rejects with `VALIDATION`
	 * and its issues (including when a fallback is configured) without spending a
	 * probe.
	 *
	 * A guard-based breaker counts unexpected throws, the RPC's own deadline
	 * and LiveError codes SERVICE_UNAVAILABLE, INTERNAL_ERROR, INTERNAL and
	 * LOCK_EXECUTION_TIMEOUT. Other typed replies, including TIMEOUT from
	 * a peer, are neutral. A disconnect before the deadline makes a later
	 * rejection or deadline neutral. So does an upload that ends before
	 * its handler: by a cancel, a limit or one of its deadlines.
	 * A returned release function returns the probe slot without a verdict.
	 * Without release, the breaker skips `failure()` if it reports
	 * `isHealthy === true` at admission or when the refusal settles. Otherwise
	 * it records a failure, as does a legacy `isOpen()` breaker.
	 *
	 * An authorization predicate goes outside the breaker:
	 * `live.scoped(predicate, live.breaker(options, fn))`, so a refused caller
	 * never reaches the breaker in any state and never gets the fallback.
	 * Wrappers run in the order they are declared, so this throws
	 * `REALTIME-ERR-BREAKER-AROUND-SCOPED` (code `VALIDATION`) at declaration
	 * when a `live.scoped` layer is anywhere in the wrapper chain of `fn`.
	 *
	 * @param options - Circuit breaker instance and optional fallback
	 * @param fn - The stream initFn or RPC handler to wrap
	 *
	 * @example
	 * ```js
	 * export const messages = live.breaker(
	 *   { breaker: cb, fallback: [] },
	 *   live.stream('messages', async (ctx) => db.messages.latest(50))
	 * );
	 * ```
	 */
	function breaker<T extends Function>(
		options: {
			breaker: ({ guard: () => void | (() => void); readonly isHealthy?: boolean } | { isOpen: () => boolean }) & {
				success?: () => void | Promise<void>;
				failure?: (error: any) => void | Promise<void>;
			};
			name?: string;
			fallback?: any;
		},
		fn: T
	): T;

	/**
	 * Declare a tenant and (optionally) its config, returning a server-side handle
	 * for use OUTSIDE a request handler (a background job, a scheduled task).
	 *
	 * Tenant isolation is automatic and opt-in via `realtime({ tenant })`; inside a
	 * handler `ctx.tenant(id).publish(...)` is the cross-tenant escape. This factory
	 * validates `id`, records application metadata without installing quota enforcement
	 * or automatically configuring an adapter or extension, and exposes
	 * a `publish` that targets the tenant's scope using the active server platform.
	 *
	 * @param id - tenant id ([a-zA-Z0-9_-], at most 64 chars)
	 * @param config - opt-in per-tenant config carrier (not enforced by the core)
	 *
	 * @example
	 * ```js
	 * const acme = live.tenant('acme', { metadata: { entitlement: 'pro' } });
	 * acme.publish('maintenance', 'scheduled', { at: '02:00' });
	 * ```
	 */
	function tenant(id: string, config?: TenantConfig): TenantHandle;

	/**
	 * Explicit publisher and wire-topic helper for `scope: 'shared'` surfaces
	 * (`@s/<logical>`) outside a request handler. Inside a handler prefer
	 * `ctx.shared`, which carries the connection's platform and participates in
	 * `ctx.batch(fn)`.
	 */
	const shared: SharedHandle;

	/**
	 * Declarative access control helpers for subscribe-time gating. A check
	 * runs once, when a client subscribes.
	 * After that every subscriber of a topic receives every event on it. Give rows
	 * that not everybody may see a topic of their own, per user or group, such as
	 * `(ctx) => 'tasks:' + ctx.user.id`, or check each delivery with
	 * `realtime({ authorizeDelivery })`. `pipe.filter()` filters the first load
	 * only, and `transform` gives every subscriber the same result.
	 */
	const access: {
		/**
		 * Only allow subscription if `ctx.user[field]` IDENTIFIES somebody. Default
		 * field: `'id'`. Stricter than a presence check on purpose: `''` is the usual
		 * no-session sentinel and is not `null`, so presence alone admitted anonymous
		 * connections. A boolean or plain object is rejected too; `0` and object ids
		 * (ObjectId, Buffer uuid, Decimal) are accepted.
		 */
		owner(field?: string): (ctx: AccessContext) => boolean;
		/** Role-based access: map role names to boolean or predicate. */
		role(map: Record<string, true>): (ctx: AccessContext) => boolean;
		role<C extends AccessContext = LiveContext>(map: Record<string, true | ((ctx: C) => boolean)>): (ctx: C) => boolean;
		/** Only allow subscription if `ctx.user.teamId` identifies a team (same rule as `owner`). */
		team(): (ctx: AccessContext) => boolean;
		/**
		 * Org-scoped access: an extracted value (default arg 0) must equal
		 * `ctx.user.organization_id` (default field). Returns false when
		 * `ctx.user` is null. Closes authorization-bypass holes around
		 * per-org streams and RPCs without per-handler boilerplate.
		 *
		 * @example
		 * ```js
		 * live.stream(
		 *   (ctx, orgId) => `audit:${orgId}`,
		 *   loader,
		 *   { access: live.access.org() }
		 * );
		 * ```
		 */
		org(opts?: { orgField?: string; from?: never }): (ctx: AccessContext, ...args: any[]) => boolean;
		org<C extends AccessContext = LiveContext>(opts?: {
			/** Extract the value to compare against synchronously. Default: arg 0. An async function is refused. */
			from?: (ctx: C, ...args: any[]) => SynchronousOptionValue;
			/** Field on `ctx.user` that holds the org id. Default: `'organization_id'`. */
			orgField?: string;
		}): (ctx: C, ...args: any[]) => boolean;
		/**
		 * User-scoped access: an extracted value (default arg 0) must equal
		 * `ctx.user.user_id` (default field, matching `[table]_id`
		 * convention). Returns false when `ctx.user` is null. Use for
		 * resources that MUST belong to the calling user (private inbox,
		 * personal settings).
		 *
		 * @example
		 * ```js
		 * live.stream(
		 *   (ctx, userId) => `inbox:${userId}`,
		 *   loader,
		 *   { access: live.access.user() }
		 * );
		 * ```
		 */
		user(opts?: { userField?: string; from?: never }): (ctx: AccessContext, ...args: any[]) => boolean;
		user<C extends AccessContext = LiveContext>(opts?: {
			/** Extract the value to compare against synchronously. Default: arg 0. An async function is refused. */
			from?: (ctx: C, ...args: any[]) => SynchronousOptionValue;
			/** Field on `ctx.user` to compare to. Default: `'user_id'`. */
			userField?: string;
		}): (ctx: C, ...args: any[]) => boolean;
		/**
		 * OR logic: any predicate returning true allows the subscription.
		 * Args are forwarded so `org` / `user` predicates compose. Sub-predicates
		 * may be sync OR async; each is awaited in order. Returns a Promise<boolean>
		 * (the runtime awaits the top-level predicate, so this composes with
		 * `live.stream({ access })` and `live.gate(...)`).
		 */
		any: CombineAccess;
		/**
		 * AND logic: all predicates must return true. Args are forwarded so
		 * `org` / `user` predicates compose. Sub-predicates may be sync OR async;
		 * each is awaited in order. Returns a Promise<boolean>.
		 */
		all: CombineAccess;
	};

	/**
	 * Wrap a live function with an authorization predicate. Throws when
	 * the predicate returns false: `UNAUTHENTICATED` when the connection
	 * has no authenticated identity, `FORBIDDEN` otherwise. Predicate may
	 * be sync or async.
	 *
	 * Around a stream, channel, flag, derived stream, or aggregate (single-state
	 * or windowed), or leading the loader of `live.stream`, `live.derived`,
	 * `live.room({ init })`, or `live.multiplayer({ init })`, the predicate is a
	 * subscribe-time access check, run after any stream `access` or room `guard`.
	 * On `live.room` / `live.multiplayer`, a scoped `init` gates the room's data
	 * stream. Use the room's `guard` option to check sub-streams (`:presence`,
	 * `:cursors`, `:owner`, `:reactions`, `:rooms`), actions and cursor sends.
	 * It runs once per subscribe with the stream args, before the socket joins
	 * the topic, so a refused subscribe gets no subscription, attach frame,
	 * derived activation, or data (no loader result, channel, replay, delta or
	 * `fromSeq` answer). A throwing predicate refuses too; a `LiveError` keeps
	 * its code. Nested layers check from the outermost in. A predicate called
	 * from inside a loader body only runs when the loader runs. Put it on the
	 * declaration or in `access` to cover channel, replay, delta and `fromSeq`.
	 * Loader-based refreshes check it under the refresh's context. Fixed-source
	 * derived recomputes share one value and skip scoped admission predicates.
	 * Dynamic derived recomputes check the selected subscriber's context, then
	 * publish the result to the topic. Use `authorizeDelivery` for current
	 * access checks on each recipient.
	 *
	 * Composes with `live.validated`, `live.rateLimit`, `live.idempotent`, and
	 * `live.lock` in declared order. On a plain RPC each layer runs in place;
	 * inside a stream loader only leading `live.scoped` layers are folded into
	 * the subscribe filter, and placing `live.scoped` below another wrapper
	 * throws `REALTIME-ERR-SCOPED-BELOW-WRAPPER` at declaration (move
	 * `live.scoped` outermost, or use `live.stream(..., { args: schema })` when
	 * the predicate needs validated input). Declare it outside `live.breaker`:
	 * `live.scoped(predicate, live.breaker(options, fn))`; `live.breaker`
	 * refuses a scoped function at declaration.
	 *
	 * @example
	 * ```js
	 * export const updateOrg = live.scoped(
	 *   live.access.org({ from: (ctx, input) => input?.orgId }),
	 *   live.validated(OrgSchema, async (ctx, { orgId, ...patch }) => db.orgs.update(orgId, patch))
	 * );
	 * ```
	 */
	function scoped<T extends RegularHandler>(
		predicate: (ctx: LiveContext, ...args: Parameters<T> extends [any, ...infer R] ? R : any[]) => boolean | Promise<boolean>,
		fn: T
	): T;
	function scoped<T extends UploadHandler>(
		predicate: (ctx: UploadContext, ...args: Parameters<T> extends [any, ...infer R] ? R : any[]) => boolean | Promise<boolean>,
		fn: T
	): T;
}

/** An action publishes directly to its room's data stream. */
export type RoomActionContext<UserData = RegisteredUser> = Omit<LiveContext<UserData>, 'publish'> & {
	publish(event: string, data?: unknown): ReturnType<LiveContext<UserData>['publish']>;
};

/**
 * Room configuration for `live.room()`.
 */
export interface RoomConfig {
	/**
	 * Arm a single durable alarm from inside this room - its data-stream loader,
	 * `onJoin`, or any room action - via `ctx.setAlarm(at)`. `onAlarm(ctx)` runs
	 * when it fires, and a restart-recovered fire re-resolves through the room.
	 */
	alarm?: StreamAlarmConfig;
	/** Function that computes the room topic from context and args. */
	topic: (ctx: LiveContext, ...args: any[]) => string | ResolvedTopicName;
	/** Function that returns initial data for the room. */
	init: (ctx: LiveContext, ...args: any[]) => any;
	/**
	 * Synchronous function that returns presence data for the connecting user. It runs for
	 * every connection that opens the room, and the members see the data of the
	 * newest one. The value needs a JSON form: without one, or when the function
	 * throws, the connection is not listed and `room.presence.failed` is reported.
	 */
	presence?: (ctx: LiveContext) => any;
	/** Enable cursor tracking. Pass `true` or `{ throttle: ms }`. */
	cursors?: boolean | { throttle?: number };
	/** Room-scoped RPC actions. */
	actions?: Record<string, (ctx: RoomActionContext, ...args: any[]) => any>;
	/** Run before data access and actions. Throwing or returning a falsy value other than `undefined` refuses. */
	guard?: (ctx: LiveContext, ...args: any[]) => void | boolean | Promise<void | boolean>;
	/** Called when a user joins the room. */
	onJoin?: (ctx: LiveContext, ...args: any[]) => void | Promise<void>;
	/** Called when a user leaves the room. */
	onLeave?: (ctx: LiveContext, topic: string) => void | Promise<void>;
	/** Merge strategy for the data stream. @default 'crud' */
	merge?: StreamOptions['merge'];
	/** Key field for the data stream. @default 'id' */
	key?: string;
	/** Room argument count, excluding ctx and action payloads. Required whenever actions is supplied. Use zero for a fixed room. */
	topicArgs?: number;
	/**
	 * Record a bounded history of app-captured state snapshots (one per
	 * successful action) and enable `ctx.compensate()` inside this room's
	 * actions. Requires `actions`.
	 */
	history?: RoomHistoryConfig;
	/**
	 * Per-room metadata for a lobby browser, resolved once when a room opens
	 * (its first subscriber arrives). Providing it opts the room into
	 * enumeration, so the generated `<export>.rooms()` lists the active rooms,
	 * each `{ args, count, meta }`. Receives the room-identifying args and must be synchronous. A throwing
	 * `meta` never blocks the room (the room still appears, with empty meta).
	 */
	meta?: (...args: any[]) => any;
	/**
	 * Opt into room enumeration. `true` lists this export's active rooms to
	 * every caller of the generated `<export>.rooms()` (a count-only lobby
	 * without `meta`; implied by `meta`). This is the supported read of a
	 * room's occupancy from outside the room: `count` is the number of
	 * connections subscribed to its data stream, and a room absent from the
	 * view has none. It is a browser read; the server render gets an empty
	 * view. The extensions `createPresence()` store is a separate registry and
	 * does not see `live.room` presence or membership.
	 *
	 * A predicate makes visibility per-caller: it runs with the requesting
	 * connection's ctx against each room - in the snapshot AND on every live
	 * delta, per subscriber - and a room it denies never reaches that caller's
	 * wire: not its existence, not its count, not its meta. Visibility is
	 * live: an answer that changes later grants ('created') or revokes
	 * ('deleted') the room on that subscriber's lobby in place. A throw or
	 * rejection denies (fail closed). An async predicate receives a deadline
	 * through its abortSignal and should pass it to cancellable work.
	 * Keep it cheap - it runs per room on each
	 * snapshot and per subscriber on each delta; per-caller filtering across
	 * multiple instances or workers additionally requires the cluster pub/sub
	 * bus (the standard cluster wiring). @default false
	 */
	enumerable?: boolean | ((ctx: LiveContext, room: EnumeratedRoom) => boolean | Promise<boolean>);
	/**
	 * Opt into room ownership. The first member to join a room holds the owner
	 * role; when the owner leaves (after the presence grace window) the role
	 * passes deterministically to the longest-joined remaining member, and an
	 * emptied room clears it. The generated `<export>.owner(...roomArgs)`
	 * stream carries the live `{ key, reason }` value; inside actions,
	 * `ctx.owner()` / `ctx.isOwner()` / `ctx.transferOwner(to)` read and hand
	 * off the role. Members are keyed by the same identity presence uses (the
	 * authenticated user id, or a per-connection guest id), so an authenticated
	 * owner survives a reconnect inside the grace window. @default false
	 */
	owner?: boolean;
	/**
	 * Action names only the room's current owner may call; any other caller is
	 * rejected with FORBIDDEN before the handler runs (a room with no owner
	 * rejects too - fail closed). Requires `owner: true` and every named
	 * action to exist.
	 */
	ownerOnly?: string[];
	/**
	 * Called on every ownership change, exactly once cluster-wide (on the
	 * instance that performed the change). `reason` is `'claimed'` (first
	 * member, or a stale owner healed), `'succeeded'` (the owner left and the
	 * longest-joined member inherited), `'transferred'` (explicit
	 * `ctx.transferOwner`), or `'vacated'` (the room emptied). Requires
	 * `owner: true`.
	 */
	onOwnerChange?: (change: OwnerChange) => void;
	/** Surface addressing scope (`'shared'` shares data, presence, cursors, owner, and enumeration under `@s/` with collision-free tenant-qualified participant keys). @default 'tenant' */
	scope?: SurfaceScope;
}

/**
 * One ownership change as `onOwnerChange` sees it.
 */
export interface OwnerChange {
	/** The room's data topic (logical, tenant prefix stripped). */
	topic: string;
	/** The identity key now holding the role, or `null` when the room vacated. */
	owner: string | null;
	/** The identity key that held the role before, or `null` on a first claim. */
	previous: string | null;
	/** What produced the change. */
	reason: 'claimed' | 'succeeded' | 'transferred' | 'vacated';
}

/**
 * One active room as the enumeration surface sees it: the entry shape of the
 * `rooms()` lobby snapshot and the `room` argument of an `enumerable`
 * predicate.
 */
export interface EnumeratedRoom {
	/** The room's data topic (the enumeration key). */
	topic: string;
	/** The room-identifying args the topic function received. */
	args: any[];
	/** The live subscriber count. */
	count: number;
	/** The `meta(args)` card captured when the room opened (undefined without `meta`). */
	meta: any;
}

type RoomActions = NonNullable<RoomConfig['actions']>;

/** Preserve the topic and async action wrappers for generated client types. */
type RoomHandlers<Topic, Actions extends RoomActions> = {
	__topicFn: Topic;
	__actions?: { [K in keyof Actions]: (...args: Parameters<Actions[K]>) => Promise<Awaited<ReturnType<Actions[K]>>> };
};

/** @internal The data loader and onJoin may accept extra arguments after the room identifiers. */
export type RoomClientArgs<R extends RoomExport, Data extends boolean = false> =
	R['__topicFn'] extends (ctx: any, ...args: infer Args) => unknown
		? Data extends true ? [...Args, ...any[]] : Args
		: any[];

// Consume one handler parameter per required room identifier, even when
// optional or defaulted. Keep a rest parameter for the remaining payload.
type RoomActionArgs<Ids extends unknown[], Args extends unknown[]> =
	Args extends [] ? Ids :
	Ids extends [infer Id, ...infer More]
		? '0' extends keyof Args
			? Args extends [(infer Arg)?, ...infer Rest]
				? [unknown extends Arg ? Id : Arg, ...RoomActionArgs<More, Rest>]
				: never
			: [Id, ...RoomActionArgs<More, Args>]
		: Args;

/** @internal Room actions already receive the room arguments before the payload. */
export type RoomClientAction<R extends RoomExport, Name extends string> =
	NonNullable<R['__actions']>[Name] extends (ctx: any, ...args: infer Args) => infer Result
		? (...args: RoomActionArgs<RoomClientArgs<R>, Args>) => Promise<RpcResult<Result>>
		: (...args: any[]) => Promise<any>;

/**
 * Return type of `live.room()`.
 */
export interface RoomExport {
	__isRoom: true;
	__dataStream: any;
	__topicFn: Function;
	__hasPresence: boolean;
	__hasCursors: boolean;
	__hasRooms: boolean;
	__hasOwner: boolean;
	__presenceStream?: any;
	/** The owner stream (the room's live `{ key, reason }` value) when the room opts into ownership. */
	__ownerStream?: any;
	__cursorStream?: any;
	/** The enumeration stream (active rooms) when the room opts into enumeration. */
	__roomsStream?: any;
	/** The one-shot enumeration snapshot RPC backing `rooms().list()`. */
	__roomsSync?: any;
	/**
	 * Bind the enumeration identity to the export's stable module path so cluster
	 * replicas of one export share a Redis roster and pub/sub topic. Called by the
	 * registration path; present only on an enumerable room.
	 */
	__setEnumId?: (id: string) => void;
	__actions?: Record<string, any>;
	/**
	 * The hook set `realtime()` returns with no options, for wiring
	 * `hooks.ws.js` from a room module:
	 * `export const { open, close, message, unsubscribe, init, shutdown } = board.hooks;`.
	 * `init` arms strict wire-subscribe authorization at startup, and `open`,
	 * `subscribe`, `subscribeBatch` and `message` arm it and fail closed with
	 * code 1011 without strict support, so a raw subscribe frame cannot reach a
	 * guarded room's topic. Use `realtime({ ... })` directly when the app needs
	 * options. Every room returns the same frozen object.
	 */
	readonly hooks: Readonly<RealtimeHooks>;
}

/**
 * Configuration for `live.multiplayer()`. Mirrors `RoomConfig` and adds the
 * reserved field-surface declarations.
 */
export interface MultiplayerConfig {
	/**
	 * Arm a single durable alarm from inside this room - its loader, `onJoin`,
	 * or any room action - via `ctx.setAlarm(at)`. `onAlarm(ctx)` runs when it
	 * fires, and a restart-recovered fire re-resolves through the room.
	 */
	alarm?: StreamAlarmConfig;
	/** Function that computes the room topic from context and args. */
	topic: (ctx: LiveContext, ...args: any[]) => string | ResolvedTopicName;
	/** Initial data for the room's data stream. Defaults to an empty list. */
	init?: (ctx: LiveContext, ...args: any[]) => any;
	/** Presence payload for the connecting user, returned synchronously. Drives the roster. */
	presence?: (ctx: LiveContext) => any;
	/** Enable cursor tracking. Pass `true` or `{ throttle: ms }`. */
	cursors?: boolean | { throttle?: number };
	/** Room-scoped RPC actions on the data stream. */
	actions?: Record<string, (ctx: RoomActionContext, ...args: any[]) => any>;
	/** Run before data access and actions. Throwing or returning a falsy value other than `undefined` refuses. */
	guard?: (ctx: LiveContext, ...args: any[]) => void | boolean | Promise<void | boolean>;
	/** Called when a user joins. */
	onJoin?: (ctx: LiveContext, ...args: any[]) => void | Promise<void>;
	/** Called when a user leaves. */
	onLeave?: (ctx: LiveContext, topic: string) => void | Promise<void>;
	/** Merge strategy for the data stream. @default 'crud' */
	merge?: StreamOptions['merge'];
	/** Key field for the data stream. @default 'id' */
	key?: string;
	/** Room argument count, excluding ctx and action payloads. Required whenever actions is supplied. Use zero for a fixed room. */
	topicArgs?: number;
	/**
	 * Record a bounded history of app-captured state snapshots (one per
	 * successful action) and enable `ctx.compensate()` inside this room's
	 * actions. Requires `actions`.
	 */
	history?: RoomHistoryConfig;
	/** Enable a typing-indicator surface published onto the room presence roster. */
	typing?: boolean;
	/**
	 * Enable advisory lock surfaces by key. These are collaborative awareness
	 * locks (a holder announces intent), published onto the presence roster, not
	 * distributed mutual exclusion.
	 *
	 * An ARRAY is an allowlist: only those keys may be locked. `true` enables the
	 * surface with NO allowlist, so any key is lockable - which the runtime has
	 * always accepted, while this type declared `string[]` alone and the README
	 * only showed the array form. Prefer the array: it is the form that bounds
	 * what clients can create. `true` stays bounded by the per-delta, per-value
	 * and 16 KB entry caps, so it is not an unbounded surface, just an unlisted one.
	 */
	locks?: string[] | true;
	/** Enable an ephemeral reactions surface on a dedicated reactions stream. */
	reactions?: boolean;
	/** Enable a remote-selection surface. Offset-mode ranges are published onto the presence roster. */
	selections?: 'offset' | 'crdt';
	/** Opt into room ownership with deterministic succession. See `RoomConfig.owner`. @default false */
	owner?: boolean;
	/** Action names only the room's current owner may call. See `RoomConfig.ownerOnly`. */
	ownerOnly?: string[];
	/** Called on every ownership change, exactly once cluster-wide. See `RoomConfig.onOwnerChange`. */
	onOwnerChange?: (change: OwnerChange) => void;
	/** Surface addressing scope (`'shared'` unites participants under `@s/` with collision-free tenant-qualified participant keys). @default 'tenant' */
	scope?: SurfaceScope;
}

/**
 * Return type of `live.multiplayer()`. A superset of `RoomExport`.
 */
export interface MultiplayerExport extends RoomExport {
	__isMultiplayer: true;
	/** Presence-field send handler: publishes a keyed field delta onto the room presence topic. */
	__presenceUpdate?: any;
	/** Reactions sub-stream: a bounded append ring on the room reactions topic. */
	__reactionStream?: any;
	/** Reaction send handler: publishes an ephemeral reaction onto the room reactions topic. */
	__reactionEmit?: any;
	/** Which presence fields persist on the roster; the presence snapshot serves exactly these beside the payload. Set when selections or locks are declared. */
	__isStickyKey?: (field: string) => boolean;
	__fields: {
		typing: boolean;
		locks: string[] | null;
		reactions: boolean;
		selections: 'offset' | 'crdt' | null;
	};
}

/** A positive canonical decimal string; compare by length, then lexically. */
export type SmoothOwnershipEpoch = string;

/** A live lease measured conservatively from the start of the coordinator call. */
export interface SmoothOwnershipLease {
	epoch: SmoothOwnershipEpoch;
	/** Positive safe integer milliseconds. Network and await time count against it. */
	leaseMs: number;
}

/** Inbound coordinator transport. Owner epochs are mandatory on authoritative replies. */
export interface SmoothClusterHandlers {
	onCommand(topic: string, identity: string, origin: string, commands: Array<{ id: number; cmd: any }>): void;
	onSync(topic: string, identity: string, origin: string, correlation: string): void;
	onSyncReply(topic: string, correlation: string, payload: { ack: number; states: Array<{ key: string; state: any }> }, epoch: SmoothOwnershipEpoch): void;
	onBroadcast(topic: string, event: string, data: any, excludeIdentity: string | undefined, sequence: number, ownerInstance: string, epoch: SmoothOwnershipEpoch): void;
	onAck(topic: string, identity: string, payload: { id: number; state: any; t: number }, epoch: SmoothOwnershipEpoch): void;
	/** `erased` is true for a leave that `live.forget` sent. */
	onLeave(topic: string, identity: string, origin: string, erased?: boolean): void;
	onShoot(topic: string, identity: string, origin: string, payload: any): void;
}

/**
 * Coordinator installed as platform.smooth. Lease mutation and authoritative
 * publishing must atomically check the live owner and epoch at the backend.
 * See docs/smooth-cluster.md for lifetime, durability, ordering, and cell rules.
 * A coordinator without `ownershipVersion` (boolean leases, no epochs) runs on
 * the pre-v1 path described there.
 */
export interface SmoothCluster {
	readonly ownershipVersion: 1;
	readonly instanceId: string;
	acquireOwner(topic: string, heldEpoch?: SmoothOwnershipEpoch | null): Promise<SmoothOwnershipLease | null>;
	renewOwner(topic: string, epoch: SmoothOwnershipEpoch): Promise<SmoothOwnershipLease | null>;
	releaseOwner(topic: string, epoch: SmoothOwnershipEpoch): void | Promise<unknown>;
	onMessage(handlers: SmoothClusterHandlers): void;
	relayCommand(topic: string, identity: string, origin: string, commands: Array<{ id: number; cmd: any }>): void;
	requestSync(topic: string, identity: string, origin: string, correlation: string): void;
	sendSyncReply(topic: string, correlation: string, origin: string, payload: { ack: number; states: Array<{ key: string; state: any }> }, epoch: SmoothOwnershipEpoch): void;
	relayBroadcast(topic: string, event: string, data: any, excludeIdentity: string | undefined, sequence: number, epoch: SmoothOwnershipEpoch): void;
	relayAck(topic: string, identity: string, origin: string, payload: { id: number; state: any; t: number }, epoch: SmoothOwnershipEpoch): void;
	/** `erased` marks a leave that `live.forget` sends. Pass it on to `onLeave`. */
	relayLeave(topic: string, identity: string, origin: string, erased?: boolean): void;
	relayShoot?(topic: string, identity: string, origin: string, payload: any): void;
	readSnapshot?(topic: string): Promise<Array<{ key: string; state: any }> | null>;
	writeSnapshot?(topic: string, states: Array<{ key: string; state: any }>, epoch: SmoothOwnershipEpoch): Promise<unknown>;
}

/** Configuration for `live.smooth()`. */
export interface SmoothConfig {
	/** Handle a volatile application action from a synced member on its
	 * connected server. This is separate from predictive command replay. */
	onAction?: (ctx: LiveContext, data: unknown, ...roomArgs: any[]) => void | Promise<void>;
	/**
	 * Encode an update or acknowledgement after optional wire.state.pack.
	 * Return null for the standard codec. A thrown error is reported and
	 * uses that same fallback. Sync and JSON still use the packed value.
	 */
	encodeBinary?: (packed: any) => Uint8Array | null;
	/** Surface addressing scope (`'shared'` shares the world under `__smooth:@s/<logical>` with collision-free tenant-qualified entity keys). @default 'tenant' */
	scope?: SurfaceScope;
	/** Topic name, or a function computing it from context and room args. */
	topic: string | ((ctx: LiveContext, ...args: any[]) => string | ResolvedTopicName);
	/**
	 * The shared simulation step: pure `(state, command, ctx) -> state`.
	 * Reconciliation replays commands, so one-shot side effects must guard on
	 * `ctx.firstTime`, and randomness must come from `ctx.rng` (reseeded per
	 * command id - identical on prediction, replay, and the server). The page
	 * knows these numbers before it sends a command, and a changed page can pick
	 * them. Draw what has value on the server in `onTick`, `onHit` or a
	 * `live()` function.
	 * `ctx.key` names the entity whose command is being applied - the
	 * attribution handle for authoritative side effects (who fired the shot);
	 * the same value on the authority and on the owner's own prediction (null
	 * client-side until the first sync reply announces the identity). `ctx.emitEvent` fires a discrete
	 * one-shot event (a shot, a hit) outside the reconciled state: emitted once
	 * per command (replay-suppressed on the client, author-excluded on the
	 * broadcast), delivered to `view.onEvent` with a shared
	 * `<commandId>:<ordinal>` correlation key. When `interest.cells` is enabled,
	 * non-global events publish to the spatial cell topic resolved from
	 * `opts.pos`, `opts.entity`, or the emitting entity's current cell (falling
	 * back to the always-visible cell when unpositioned); pass `{ global: true }`
	 * for a room-wide base-topic broadcast.
	 *
	 * This callback must return synchronously on both server and client. A
	 * promise returned on the server is handled as a failed command.
	 * `command` is whatever the client sent: return `state` unchanged for a
	 * command you cannot use. A throw on the server is contained by the tick:
	 * output committed before it is delivered once, the entity's queued
	 * commands are all discarded and its new commands are discarded for a
	 * backoff (one tick, doubling up to 30 s), and the error goes to `onError`
	 * (topic name, SmoothDrainError). A throwing `applyTo` command is dropped
	 * while the entity's other pending and new `applyTo` commands wait out the
	 * same backoff and then apply, without holding client commands or coasting.
	 */
	apply: (
		state: any,
		command: any,
		ctx: {
			firstTime: boolean;
			rng: { reseed(seed: number): void; float(): number; u32(): number };
			key: string | null;
			emitEvent(
				type: string,
				payload?: any,
				opts?: { key?: string | number; toAuthor?: boolean; global?: boolean; pos?: SmoothPoint | null; entity?: string }
			): string | undefined;
		}
	) => any;
	/** Starting state for a new entity: a value, or a synchronous `(key) => state`. A promise refuses sync. */
	initial: any | ((key: string) => any);
	/** Run before sync and commands. Throwing or returning a falsy value other than `undefined` refuses, as in a room. */
	guard?: (ctx: LiveContext, ...args: any[]) => void | boolean | Promise<void | boolean>;
	/**
	 * Per-tick continuation for entities with no queued commands - the hook
	 * for genuinely simulated entities that keep moving between inputs.
	 * Omitted, an idle entity holds position and costs nothing. `lastCommand`
	 * is the client's last applied command, so validate its shape like
	 * `apply`'s `command`. If `onMissing` throws, the error is contained like a
	 * throwing `apply` and the entity does not coast for a backoff (one tick,
	 * doubling up to 30 s) while its commands still apply; after that, its next
	 * command or `world.set` wakes it. Return synchronously; a promise is handled
	 * as a failed continuation.
	 */
	onMissing?: (state: any, lastCommand: any) => any;
	/** Authoritative tick interval in milliseconds. @default 50 */
	tickMs?: number;
	/**
	 * Wire broadcast rate in Hz: entity updates are sent every Nth tick (N
	 * derived from `tickMs`) instead of every tick, with the motion of skipped
	 * ticks coalesced into the next frame (each entity's CURRENT state, never a
	 * stale one) and the client interpolation covering the widened gap - the
	 * simulation keeps ticking at `tickMs`, only the on-wire cadence drops.
	 * Discrete events and removals stay per-tick. By default every tick
	 * broadcasts. Acknowledgements have a separate cadence.
	 */
	broadcastHz?: number;
	/**
	 * Spread reduced-rate entity updates across ticks in broadcast and
	 * cells rooms. Cell arrivals and crossings publish immediately.
	 * Off by default. Per-viewer interest stays aligned.
	 * Set the client's interpolationMs to twice the per-entity interval
	 * (100 ms at 20 Hz) because auto observes the faster stream of frames.
	 */
	stagger?: boolean;
	/**
	 * Target acknowledgement rate for continuous inputs, at least 1 Hz.
	 * Rounded to a whole number of simulation ticks. By default every
	 * on-time tick acknowledges its commands. A catch-up callback sends
	 * the last acknowledgement per player. Discrete events and world.set
	 * corrections flush that player's pending acknowledgement immediately.
	 * When the room goes idle, it flushes all remaining acknowledgements.
	 */
	ackHz?: number;
	/**
	 * Suppress echoing an owner's own commanded updates in broadcasts - the
	 * acknowledgement carries the owner's copy. `onMissing` motion has no
	 * acknowledgement and always broadcasts to the owner too. @default true
	 */
	noEcho?: boolean;
	/**
	 * Per-entity command queue bound (an integer of at least 1). Also caps
	 * the waiting server injections during `applyTo` backoff. At capacity, a
	 * new entry evicts the oldest waiting entry. @default 1024
	 */
	queueCap?: number;
	/**
	 * Optional positive integer limit on client commands applied per entity per
	 * tick. Ordered tails stay queued and acknowledgements cover only applied
	 * commands. Omitted drains all; trusted server injections remain unpaced.
	 * Requires an adapter with command drain limits; unsupported adapters reject
	 * an explicit budget instead of silently ignoring it.
	 */
	maxCommandsPerTick?: number;
	/**
	 * Persist entity state for cluster owner handoff. Requires
	 * svelte-adapter-uws-extensions >= 0.6.0-next.20. @default false
	 */
	snapshot?: boolean;
	/** Minimum interval between snapshot writes in milliseconds. Must be positive. @default 1000 */
	snapshotDebounceMs?: number;
	/** Number of room-identifying args the topic function expects (excluding ctx). @default topicFn.length - 1 */
	topicArgs?: number;
	/**
	 * Opt-in area-of-interest culling for an uncapped lobby: each subscriber is
	 * delivered only the entities inside its area of interest (near entities every
	 * tick, fringe entities at a throttled cadence) instead of the whole board.
	 * Off by default - the broadcast-all path is byte-identical without it.
	 */
	interest?: SmoothInterestConfig;
	/**
	 * Opt-in server-rewind lag compensation: the server resolves `view.shoot(cmd)`
	 * against the world as the shooter saw it, rewinding each candidate to the
	 * instant the shooter rendered it. Requires `interest` - the shooter's
	 * replicated set (per-client relevancy membership, or its cell subscription
	 * under `interest.cells`) is the candidate-security gate: you cannot hit what
	 * was never replicated to the shooter. Off by default.
	 */
	hitTest?: SmoothHitTestConfig | SmoothCustomShotConfig;
	/**
	 * Opt-in server logic hook, run on the ticking instance (the topic owner on a
	 * cluster) once per authoritative tick, after the command drain and before the
	 * broadcast - so reads see the tick's settled states and every write
	 * broadcasts atomically with it. `world` is the scoped authority view
	 * (forces, deaths, respawns, scripted movers, server entities); `t` is the
	 * tick's wall stamp (the same stamp acknowledgements carry). Return `true` to
	 * request the next tick even with no entity motion - the heartbeat for
	 * time-based logic like respawn timers (ticking is otherwise demand-armed and
	 * stops when everything rests). Return a number to rest for that many
	 * milliseconds: the room ticks again after them, or earlier when a command, a
	 * join, a shot or a camera starts a tick, and asks again on every tick. Up to
	 * `tickMs`, also 0 and less, is the next tick; `Infinity` and `NaN` name no
	 * time, like `false`. With `platform.smooth` the owner keeps its lease by
	 * ticking while a numeric delay pauses this hook in a quiet room.
	 * A throwing hook never kills the tick. Off by default.
	 */
	onTick?: (world: SmoothWorld, t: number) => void | boolean | number;
	/**
	 * Called once when this instance discards the room record after its last
	 * entity or local subscriber leaves. Use it to release state keyed by the
	 * resolved topic. It does not fire for an ownership handoff that keeps local
	 * subscribers. Best-effort: a throwing hook does not stop cleanup, nothing
	 * waits for an async one, and a later join creates a fresh room record. A
	 * throw or a rejection is reported as `smooth.empty.failed`.
	 */
	onEmpty?: (topic: string) => void | Promise<void>;
	/**
	 * The topic's wire views: app-owned codec pairs applied at the CLIENT wire
	 * boundary and nowhere else. `state` packs every state the clients receive
	 * (tick updates, acknowledgements, the sync roster) into a compact
	 * JSON-serializable form, invoked at most once per distinct state reference
	 * per tick and reused across updates, culled deliveries and acknowledgements -
	 * a rich simulation state stops paying verbose-JSON prices per entity per
	 * tick; `command` is the inverse for inbound commands and shots, unpacked at
	 * the RPC entry (a malformed packed command is dropped, never applied). Everything internal - the
	 * authority, lag compensation, interest culling, the cluster relay, the
	 * warm-handoff snapshot - runs on the full state; each instance packs
	 * independently at its own client edge. The client channel must declare
	 * the SAME pairs (share the module, like `apply`). Off by
	 * default - the wire carries the raw values, byte-identical. If `state.pack`
	 * throws while publishing a tick update or acknowledgement, only that frame
	 * is dropped, other entities keep publishing, and the failure is reported
	 * through `onError` (or the rate-limited `REALTIME-ERR-SMOOTH-DRAIN` line).
	 * Sync reports and omits peers whose state fails to pack. Failure packing
	 * the joiner's own state refuses its sync. `state.pack` must return
	 * synchronously; a promise follows the same failure path as a throw.
	 */
	wire?: {
		/** Return stable packed values. A paced acknowledgement may reuse one on a later tick. */
		state?: { pack: (state: any) => any; unpack: (packed: any) => any };
		command?: { pack: (cmd: any) => any; unpack: (packed: any) => any };
	};
}

/**
 * The scoped authority view handed to `onTick` - the server-side world surface
 * for game logic. It is a hook, not a game runtime: reads and writes on the
 * topic's entities, nothing else. Server entities share the key space with
 * client identities - give them their own namespace (e.g. an `npc:` prefix), or
 * a client whose identity matches a server key would take the entity over at
 * sync.
 */
export interface SmoothWorld {
	/**
	 * The resolved topic name this world belongs to. One `onTick` serves every
	 * room of its topic family; this is the key that keeps each room's
	 * server-side state (a bullet world, a match clock) apart.
	 */
	readonly topic: string;
	/** Read the local authority's tick health snapshot while this room runs. */
	tickHealth(): SmoothTickHealth;
	/** The entity's authoritative state, or undefined. Treat as read-only - use `set` to change it. */
	get(key: string): any;
	/** Every entity's `{ key, state }` - the post-drain snapshot of this tick. */
	catalog(): Array<{ key: string; state: any }>;
	/**
	 * REPLACE an entity's state (a teleport, a respawn, a scripted placement):
	 * broadcasts this tick, wakes `onMissing` so simulation continues from the
	 * new state. The discontinuous counterpart of `applyTo`. False for an
	 * unknown key.
	 */
	set(key: string, state: any): boolean;
	/**
	 * Run a command through the shared `apply` (a knockback impulse, damage) -
	 * the same semantics as the shoot context's `applyTo`: no acknowledgement, a
	 * non-commanded update the owner receives. Applies on the NEXT tick
	 * (commands land on drains). False for an unknown key.
	 */
	applyTo(key: string, command: any): boolean;
	/**
	 * Create a SERVER entity - no connection owns it; it starts active so
	 * `onMissing` drives it from its first tick, and it lives until `remove`.
	 * Omitting `initialState` seeds it like a client entity (a warm-handoff
	 * snapshot state when one is pending, else the declared `initial(key)`).
	 * For an existing key this is a read (it never rebinds). Returns the state.
	 */
	ensure(key: string, initialState?: any): any;
	/** Remove an entity with the full departure broadcast. False for an unknown key. */
	remove(key: string): boolean;
}

/** Local tick observations for the lifetime of an authoritative smooth room record. */
export interface SmoothTickHealth {
	/** Monotonic time past the deadline when the current tick started. */
	readonly lagMs: number;
	/** Largest lag sampled before running a tick or discarding debt. */
	readonly peakLagMs: number;
	/** Authoritative ticks that started at least one period late. */
	readonly lateTicks: number;
	/** Whole tick deadlines discarded by the debt cap or overrun backoff, capped at Number.MAX_SAFE_INTEGER. Partial-tick debt overshoots below one period do not increment this count. */
	readonly droppedTicks: number;
	/** Number of times the scheduler skipped ahead and waited a full period. */
	readonly overrunBackoffs: number;
	/** Ticks per second in the latest completed active sample, or null until one second has been observed. */
	readonly achievedHz: number | null;
}

/** A 2D point in the topic's own position units. */
export interface SmoothPoint {
	x: number;
	y: number;
}

/**
 * Area-of-interest culling config for `live.smooth({ interest })`.
 */
export interface SmoothInterestConfig {
	/** Cull radius, in the topic's position units (required, positive). */
	radius: number;
	/**
	 * Where an entity is, for culling. Return `null` to make it always-visible
	 * (a flag, an objective). Required. In cells mode, a throwing `position`
	 * is caught and reported through `onError` (or `REALTIME-ERR-SMOOTH-DRAIN`),
	 * treating the entity as unpositioned (`all` cell) while other entities keep
	 * publishing. Return synchronously; a promise is treated as an unavailable
	 * position.
	 */
	position: (state: any) => SmoothPoint | null;
	/**
	 * Ascending level-of-detail bands: within `within` units, send every `rate`
	 * ticks (the outer band's edge is the cull radius). `rate` is an integer >= 1.
	 * Shared cell delivery ignores these bands. With cells, set perViewer
	 * to true to use the bands.
	 */
	lod?: Array<{ within: number; rate: number }>;
	/**
	 * With cells enabled, use the spatial index and per-viewer sends.
	 * This gives up shared cell fan-out and enables lod, hotspot and budget.
	 * Off by default. Without cells, delivery is already per viewer.
	 */
	perViewer?: boolean;
	/**
	 * Keep the nearest positioned peers at their normal band cadence.
	 * Spread other moving peers across at least rate delivery passes.
	 * First sight and transitions can exceed this target. With cells,
	 * requires perViewer. Both numbers are integers, nearest >= 1, rate >= 2.
	 */
	hotspot?: { nearest: number; rate: number };
	/**
	 * Return a stable string or finite number for equivalent sleeping states,
	 * or null when awake. Change the key whenever the wire state changes.
	 * Simulation and acknowledgements continue while updates are suppressed.
	 */
	sleepKey?: (state: any) => string | number | null | undefined;
	/**
	 * Spatial-grid cell size, in position units (positive). Per-client mode: a
	 * tuning knob for the internal cull index. Cells mode: the side length of the
	 * cell topics the world is gridded into. @default 256 in cells mode
	 */
	cell?: number;
	/**
	 * Population-scale mode: area-of-interest becomes SUBSCRIPTION to grid-cell
	 * topics instead of a per-subscriber server-side cull. Each changed entity is
	 * published once to its cell's topic and fans out natively (egress is
	 * O(cells), not O(subscribers)); the server subscribes each socket to the
	 * cell block covering its view. The configured `radius` and `cell` must fit a
	 * finite block of at most 4,096 cells including hysteresis (exceeding this
	 * throws at declaration). Requires svelte-adapter-uws >= 0.6.0-next.46.
	 * @default false
	 */
	cells?: boolean;
	/**
	 * Cells mode only. A server-owned room role, evaluated with the same identity
	 * as getIdentityKey(ctx) and the resolved wire topic (including @t/<tenant>/).
	 * Return true to receive the camera's cells without creating a player entity.
	 * The predicate must be synchronous and consistent across workers. Update
	 * the role, then resync or reconnect to promote or demote a participant.
	 * Throwing or returning a non-boolean rejects sync with UNAVAILABLE.
	 */
	observer?: (identity: string, topic: string) => boolean;
	/**
	 * Server-side gate on reported area-of-interest centers (`view.reportCenter`).
	 * On a server-authoritative game topic an ungated report is a radar cheat: a
	 * modified client can center replication anywhere on the map. `'any'`
	 * (default) keeps reports ungated - the right default for self-selecting
	 * surfaces (cursors, canvases, dashboards). `'own-entity'` clamps any
	 * connection that owns a POSITIONED entity to that entity: its reports are
	 * rejected, a previously-accepted override turns inert the moment the entity
	 * exists, and only a connection with no positioned entity (a spectator /
	 * free-cam, e.g. a state whose `position` resolves null) may report. A
	 * callback decides per report - return `false` to reject, `true` to accept,
	 * or a point to substitute (clamp instead of reject); it must be synchronous,
	 * and a throw or malformed verdict rejects (a broken policy never widens
	 * replication). A rejected report behaves like no report: the own-entity
	 * center applies and any stale override is dropped. Clearing a center (a
	 * null report) is always allowed. Applies identically in per-client and
	 * cells mode, evaluated on the instance that receives the report.
	 * @default 'any'
	 */
	centerPolicy?:
		| 'any'
		| 'own-entity'
		| ((ctx: LiveContext, center: SmoothPoint, ownPos: SmoothPoint | null) => boolean | SmoothPoint);
	/**
	 * Per-subscriber delivery ceiling (an integer of at least 1): at most this
	 * many entities are delivered to one subscriber per tick. Past the ceiling
	 * the due set trims farthest-first (band, then distance - the fringe demotes
	 * before the action around the player); a trimmed entity stays due and
	 * delivers as soon as the budget frees, so motion is throttled, never lost.
	 * The ceiling scales down automatically for a subscriber whose socket is
	 * backpressured (read from the connection's outbound queue each tick), so
	 * congestion sheds the fringe smoothly instead of letting the transport
	 * drop arbitrary frames at its limit. Always-visible entities (a null
	 * `position`) bypass the ceiling. With cells this requires perViewer.
	 * Off by default (uncapped).
	 */
	budget?: number;
}

/**
 * The per-shot context passed to `hitTest.onHit` and `hitTest.resolve`. Built
 * once per shot (not per target); its primitives are authoritative.
 */
export interface SmoothShotCtx {
	/** The shooter's identity key. */
	identity: string;
	/** The composed platform. */
	platform: any;
	/**
	 * Apply a server-initiated command to any entity authoritatively (a hit
	 * dropping a victim's health). The victim still receives the change through the
	 * normal broadcast, so its own prediction is undisturbed. Returns whether the
	 * entity existed.
	 */
	applyTo(victimKey: string, command: any): boolean;
	/**
	 * Signal a discrete one-shot event on the `view.onEvent` channel, broadcast
	 * after the shot resolves. `opts.key` overrides the event key (default: the
	 * shooter's key). When `interest.cells` is enabled, non-global events route
	 * to the cell for `opts.pos`, `opts.entity`, or the shooter's current cell;
	 * pass `{ global: true }` for a room-wide base-topic broadcast.
	 */
	emitEvent(
		type: string,
		data?: any,
		opts?: { key?: string; toAuthor?: boolean; global?: boolean; pos?: SmoothPoint | null; entity?: string }
	): void;
}

/** A target as handed to `hitTest.onHit` / `hitTest.resolve`, rewound to the shot instant. */
export interface SmoothHitTarget {
	/** The target entity's key. */
	key: string;
	/** The target's rewound position. */
	pos: SmoothPoint;
	/** The target's rewound state (the time-correct stance). */
	state: any;
}

/**
 * Server-rewind lag-compensation config for `live.smooth({ hitTest })`. Requires
 * `interest` in either mode - the shooter's replicated set (per-client relevancy
 * membership, or its cell subscription under `interest.cells`) is the candidate
 * security gate. Provide exactly one narrowphase (`hitbox` or `resolve`).
 */
export interface SmoothHitTestConfig {
	/** Full-shot custom resolution is a separate, mutually exclusive mode. */
	resolveShot?: never;
	/** The shot ray, resolved from the shooter's command and current state. */
	shot: {
		type: 'ray';
		/** Ray origin in position units. Return synchronously; a promise drops the shot. */
		origin: (command: any, state: any) => SmoothPoint;
		/** Ray direction: an angle in radians, or a (non-unit) `{ x, y }` vector. Return synchronously; a promise drops the shot. */
		dir: (command: any, state: any) => number | SmoothPoint;
		/** Maximum ray distance (positive). */
		maxDist: number;
	};
	/**
	 * Declarative narrowphase: a circle or an axis-aligned box per target.
	 * Provide this or `resolve`.
	 */
	hitbox?: { shape: 'circle'; radius: number } | { shape: 'aabb'; w: number; h: number };
	/**
	 * Custom narrowphase escape hatch (provide this or `hitbox`). The `shot.dir`
	 * here is a unit vector. Return a hit `{ dist, point }` (finite `dist`) or
	 * `null`/`undefined` for a miss; `target.state` is the time-correct rewound stance.
	 */
	resolve?: (
		shot: { origin: SmoothPoint; dir: SmoothPoint; maxDist: number },
		target: SmoothHitTarget,
		ctx: SmoothShotCtx
	) => { dist: number; point: SmoothPoint } | null | undefined;
	/**
	 * The consequence, run nearest-first for each entity the ray passes through.
	 * Return `{ stop: true }` to stop at the nearest (no penetration). May be async.
	 */
	onHit: (
		ctx: SmoothShotCtx,
		target: SmoothHitTarget,
		info: {
			dist: number;
			point: SmoothPoint;
			fraction: number;
			/** Requested, bounded instant on the room's monotonic clock. */
			rewindAt: number;
			/** Applied rewind duration in milliseconds; zero for current-state fallback. */
			rewindMs: number;
			fallback: boolean;
		}
	) => { stop?: boolean } | void | Promise<{ stop?: boolean } | void>;
	/** Broadphase cull tuning. `cone` is a cosine in `[-1, 1]`. */
	broadphase?: { maxDist?: number; cone?: number };
	/**
	 * Position the rewind and candidate gate read; defaults to `interest.position`.
	 * A custom function in a different coordinate space disables the rewind-instant
	 * candidate gate (it falls back to receipt-time membership). Return
	 * synchronously; a promise leaves the entity out of the rewind history.
	 */
	position?: (state: any) => SmoothPoint | null;
	/**
	 * The furthest back any shot may rewind, in milliseconds - the security-critical
	 * defender-protection cap (a latency-faker can at most look like a real player at
	 * this latency). Keep it above the delay with which views draw the others:
	 * `2 x tickMs`, or `2000 / broadcastHz` with `broadcastHz`. Below it,
	 * development warns at the declaration.
	 * @default 100
	 */
	maxRewindMs?: number;
	/**
	 * Distance guard (position units): abort the rewind for a candidate whose path
	 * jumps more than this across the rewind bracket. Off by default - the always-on
	 * gap guard already covers death/respawn.
	 */
	teleportThreshold?: number;
	/**
	 * Optional latency observations when a render timestamp is available.
	 * Missing echoes use only the capped interpolation delay and a throwing or rejecting hook never affects the shot. Off by default.
	 */
	detectionHook?: (info: {
		identity: string;
		minUplink: number | null;
		maxUplink: number | null;
		reach: number;
		interpDelay: number;
		divergence: number;
		/** No usable server timestamp was echoed for this sample. */
		ackMissing: boolean;
	}) => void | Promise<void>;
	/**
	 * Opt-in, off by default. A graded benefit-of-the-doubt for a defender that broke
	 * line of sight to the shooter in flight: a candidate visible to the shooter at the
	 * rewind instant but occluded by `min(now, rewindAt + allowanceMs)` (it reached cover
	 * within the window) is dropped from the shot - it cannot be hit. The app owns
	 * occlusion via `exposure(shooterState, targetState)` (the framework has positions, not
	 * visibility). Strictly subtractive: it can only ever turn a hit into a miss, never the
	 * reverse, so it never helps a shooter. A throwing hook fails safe to no grace. Bounded
	 * by `allowanceMs`, so it only relaxes `maxRewindMs` toward the present, never past it.
	 */
	defenderAllowance?: {
		exposure: (shooterState: any, targetState: any) => boolean;
		allowanceMs: number;
	};
}

/** Durations admitted for one shot; never raw client timestamps. All values are milliseconds. */
export interface SmoothShotTiming {
	/** Requested view age clamped to reach and maxRewindMs; zero for missing/future/cold timing. */
	readonly rewindMs: number;
	/** Server-measured recent half-RTT plus interpolation, capped by maxRewindMs. */
	readonly reach: number;
	/** The configured defender-protection cap. */
	readonly maxRewindMs: number;
	/** Recent minimum half-round-trip sample, or null before measurement. */
	readonly minUplink: number | null;
	/** Recent maximum half-round-trip sample, or null before measurement. */
	readonly maxUplink: number | null;
	/** Server-observed interpolation allowance, or null when timing is unavailable. */
	readonly interpDelay: number | null;
}

/** Custom resolver context. Read state; write through applyTo instead of mutating it. */
export interface SmoothCustomShotCtx extends SmoothShotCtx {
	readonly state: any;
}

/** Application-owned projectile resolution instead of the built-in ray/hit path. */
export interface SmoothCustomShotConfig extends Pick<SmoothHitTestConfig, 'position' | 'maxRewindMs' | 'teleportThreshold' | 'detectionHook'> {
	/**
	 * Called once per admitted shoot(), including when there are no ray targets.
	 * Own projectile travel, history and contact geometry here. applyTo/emitEvent
	 * work only until this callback settles and while its entity/owner is current.
	 * Timing is a frozen snapshot; normal apply/onMissing and injected commands do
	 * not inherit it. May be async. Interest remains required for observed cadence.
	 */
	resolveShot: (ctx: SmoothCustomShotCtx, command: any, timing: SmoothShotTiming) => void | Promise<void>;
	shot?: never;
	hitbox?: never;
	resolve?: never;
	onHit?: never;
	broadphase?: never;
	defenderAllowance?: never;
}

/**
 * Return type of `live.smooth()`.
 */
export interface SmoothExport {
	__isSmooth: true;
	/** Ask the existing room's owner to run onTick on the next tick.
	 * Uses the caller's context, the room arguments and the declaration's guard.
	 * Resolves after requesting a tick. Cluster delivery is best effort. */
	wake(ctx: LiveContext, ...roomArgs: any[]): Promise<void>;
	/** Sync handler: subscribes the socket, ensures the entity, returns the catalog basis. */
	__smoothSync: any;
	/** Command handler: enqueues an owner's command batch for the authoritative tick. */
	__smoothCommand: any;
	/** Volatile application action handler. */
	__smoothAction: any;
}

/** Update and Yjs state-vector representations accepted by the document coordinator. */
export type CrdtClusterBytes = Uint8Array | number[];

/** Realtime installs these handlers once on the coordinator at platform.crdt. */
export interface CrdtClusterHandlers {
	onUpdate(declKey: string, topic: string, bytes: CrdtClusterBytes): void;
	/** A typed vector requests a synchronous typed reply, even for an empty vector. */
	onSyncRequest(declKey: string, topic: string, stateVector: CrdtClusterBytes, fromInstance: string): void;
	onSyncReply(declKey: string, topic: string, bytes: CrdtClusterBytes): void;
	/** Check whether a local replica is loaded without encoding its state. */
	hasTopic(declKey: string, topic: string): boolean;
}

type CrdtLoadResult = CrdtClusterBytes | null | undefined;

interface CrdtPersistInfo {
	/** Compare strictly against the stored fence and check the revision read under this lease. */
	readonly fence: number;
	/** Shared with the merge load. Aborted on lease loss, erasure, teardown or after 60 seconds. */
	readonly signal: AbortSignal;
}

interface CrdtClusterTransport<Bytes extends CrdtClusterBytes> {
	onMessage(handlers: CrdtClusterHandlers): void;
	relayUpdate: (declKey: string, topic: string, bytes: Bytes) => void;
	requestSync: (declKey: string, topic: string, stateVector: Bytes) => void;
	sendSyncReply: (declKey: string, topic: string, bytes: Bytes, toInstance: string) => void;
	acquirePersist?(topic: string): Promise<boolean>;
	acquirePersistDetailed?(topic: string): Promise<{ acquired: boolean; fresh: boolean }>;
	/** Renew the lease through load, merge and store and release it when the write settles. */
	persistWithLease?(
		topic: string,
		persist: {
			load?(topic: string, info: { signal: AbortSignal }): Promise<CrdtLoadResult> | CrdtLoadResult;
			store(topic: string, state: Uint8Array, info: CrdtPersistInfo): unknown;
		},
		hooks: { getState(): Uint8Array | null; merge(loaded: CrdtClusterBytes): void; alwaysLoad: boolean }
	): Promise<{ acquired: boolean; fresh: boolean; stored: boolean; fence: number | null; aborted: boolean }>;
}

/**
 * Document coordinator installed as platform.crdt. See docs/crdt-cluster.md.
 * With binaryBytes enabled, all three outgoing paths receive Uint8Array.
 * An array-only coordinator must also submit array vectors for sync replies.
 * Treat bytes as read-only.
 */
export type CrdtCluster =
	| (CrdtClusterTransport<number[]> & { readonly binaryBytes?: false })
	| (CrdtClusterTransport<Uint8Array> & { readonly binaryBytes: true })
	| (CrdtClusterTransport<CrdtClusterBytes> & { readonly binaryBytes: boolean });

/** A stored document, or what was stored after a known revision. */
export interface DocStoreState {
	/** The revision of the last commit, exactly as it was passed to `commit`. */
	revision: string;
	/** Yjs updates in commit order. Treat them as read-only. */
	updates: Uint8Array[];
	/** True when `updates` hold the whole document, false when they only follow `since`. */
	complete: boolean;
}

/** One change to a stored document. */
export interface DocStoreChange {
	/** The revision the stored document must still have. Null when it must not exist. */
	expected: string | null;
	/** The revision to store together with the change. An opaque string. */
	revision: string;
	/** What the change adds to the stored document, as a Yjs update. */
	update: Uint8Array;
	/** The whole document after the change. Takes time in proportion to its size. Call it before `commit` settles. */
	snapshot(): Uint8Array;
}

/**
 * Storage with one atomic commit per change. A store keeps either the updates
 * in order or the latest snapshot. All workers must use the same store and
 * the same document policy, and reads and commits must be linearizable.
 */
export interface DocAdmissionStore {
	/**
	 * Read a document, or null when it does not exist. `since` is the revision
	 * this worker already has. Return the updates after it when the store still
	 * has them, and the whole document otherwise.
	 */
	load(topic: string, info: { since: string | null; signal: AbortSignal }): DocStoreState | null | Promise<DocStoreState | null>;
	/**
	 * Store a change if the stored revision still equals `expected`. Return
	 * true once it is stored and false when another commit was first. Throw when
	 * the outcome is unknown.
	 */
	commit(topic: string, change: DocStoreChange, info: { signal: AbortSignal }): boolean | Promise<boolean>;
}

/** The commands the Redis document store sends. An ioredis client has them. */
export interface DocRedisClient {
	eval(script: string, keyCount: number, ...args: string[]): Promise<unknown>;
	/** Used when present, so that a commit does not resend its script. */
	evalsha?(sha: string, keyCount: number, ...args: string[]): Promise<unknown>;
}

/**
 * Document storage in Redis, one hash per document. Keys have no TTL. Pass an
 * ioredis client or the object `createRedisClient` from the extensions
 * package returns, whose key prefix then applies.
 */
export function createRedisDocAdmissionStore(redis: DocRedisClient | { readonly redis: DocRedisClient; key(name: string): string }, options: { namespace: string }): {
	load(topic: string, info?: { since?: string | null; signal?: AbortSignal }): Promise<DocStoreState | null>;
	commit(topic: string, change: DocStoreChange, info?: { signal?: AbortSignal }): Promise<boolean>;
	/** The Redis key of a tenant-qualified topic. Deleting it deletes the document. */
	key(topic: string): string;
	/** Store an existing full snapshot as a new document. Returns false, and changes nothing, when the document exists. */
	seed(topic: string, snapshot: Uint8Array): Promise<boolean>;
};

/**
 * Configuration for `live.doc()` / `live.map()` / `live.array()`.
 * One connection holds at most 128 distinct mounts per document and 1,024
 * document mounts in total. Existing-mount syncs do not consume capacity;
 * pending distinct mount IDs count until their sync settles.
 * Excess mounts fail with RATE_LIMITED until unused stores close.
 */
export interface DocConfig {
	/** Topic name, or a function computing it from context and room args. */
	topic: string | ((ctx: LiveContext, ...args: any[]) => string | ResolvedTopicName);
	/** Max bytes in one client update. A larger edit goes up in several, so this does not keep a paste small. Positive safe integer. Defaults to min(256 KiB, maxDocumentBytes). Overrides require an adapter with features.documentBudget. */
	maxUpdateBytes?: number;
	/** Max retained and pending document bytes. Safe integer >= 2. Defaults to 1 MiB on an adapter with features.documentBudget.
	 * Enforced per worker. Use admissionStore for an atomic cluster-wide decision. */
	maxDocumentBytes?: number;
	/** How many inserts at one place Yjs compares a new one with; raise it when a stored document is refused with
	 * `UPDATE_TOO_COMPLEX` because it takes too long to build. Above the default of 256 a document may take the server
	 * that much longer to open. Positive safe integer or `Infinity`. Requires an adapter with features.samePositionInsertLimit. */
	maxSamePositionInserts?: number;
	/** Decide synchronously on an isolated candidate before commit. Return false or throw a LiveError to refuse.
	 * Edits of one mount that wait together are checked once, as one change. A refused change can be checked again in parts
	 * to keep the valid edits before it, and a commit conflict repeats the check. Read the candidate, never change it.
	 * Ordinary persistence loads use null context. Content read from an admissionStore is already approved. */
	validate?: (ctx: LiveContext | null, candidate: import('yjs').Doc, info: { topic: string; source: 'client' | 'load' }) => boolean | void;
	/** Atomic persistence instead of persist. Required with platform.crdt for validation. */
	admissionStore?: DocAdmissionStore;
	/**
	 * Per-connection per-document access. Return a boolean (widened to all
	 * three rights) or a `{read, write, comment}` record; a missing right is
	 * `false`, so `{read: true}` means read-only. Throwing denies like any
	 * guard. Re-evaluated on every sync and before each inbound write, so
	 * revoking write access does not depend on the client requesting a sync.
	 * Asynchronous checks cannot write after their mount, declaration or
	 * permission was superseded. The client's displayed access refreshes on sync.
	 * Pending writes repeat their own policy after an intervening sync refusal.
	 * `comment` is carried for the rich-text marks layer and grants nothing
	 * extra yet.
	 */
	guard?: (ctx: LiveContext, ...args: any[]) => any;
	/**
	 * Durable persistence hooks - the app owns the I/O, the framework owns
	 * the schedule. `load` returns the stored full-state bytes for a cold
	 * topic (or null for a brand-new document); `store` persists the
	 * compacted full-state bytes. Omit for a purely in-memory document.
	 * `info.signal` aborts when the document is erased or torn down while
	 * the load runs. In a cluster, a new persist lease holder also calls
	 * `load` to merge the stored snapshot before its first write.
	 */
	persist?: {
		load?: (topic: string, info: { signal: AbortSignal }) => Promise<CrdtLoadResult> | CrdtLoadResult;
		/** A coordinator with persistWithLease supplies info. Throw on a failed or conflicting write.
		 * Return false only if the edits are safe elsewhere and the replica can unload. */
		store?: (topic: string, bytes: Uint8Array, info?: CrdtPersistInfo) => Promise<void | boolean> | void | boolean;
	};
	/** Persist this long after the last edit (ms). @default 2000 */
	debounceWait?: number;
	/** Force a persist at least this often during sustained editing (ms). @default 10000 */
	debounceMaxWait?: number;
	/** Compact (full-state store) every N updates. @default 200 */
	snapshotEvery?: number;
	/** Run a final store when the last subscriber leaves. @default true */
	persistOnEmpty?: boolean;
	/** CRDT garbage collection on the server replica. @default true */
	gc?: boolean;
	/** Observe persistence and document admission hook failures. Nobody waits for it, and its own failure is ignored. */
	onError?: (err: unknown, info: { topic: string; op: 'load' | 'store' | 'validate' }) => void | Promise<void>;
	/** Number of room-identifying args the topic function expects (excluding ctx). @default topicFn.length - 1 */
	topicArgs?: number;
	/** Surface addressing scope (`'shared'` shares the document under `__crdt:@s/<logical>` and persists under `@s/<logical>`). @default 'tenant' */
	scope?: SurfaceScope;
}

/**
 * Return type of `live.doc()` / `live.map()` / `live.array()`.
 */
export interface DocExport {
	__isDoc: true;
	/** Which factory the component-side namespace exposes. */
	__docKind: 'doc' | 'map' | 'array';
	/** Sync handler: runs the guard, loads + subscribes, returns the state-vector exchange. */
	__docSync: any;
	/** Update handler: merges an authorized update and fans it out. */
	__docUpdate: any;
	/** Close handler: releases one mount's replica reference before socket close. */
	__docClose: any;
}

/**
 * Webhook configuration for `live.webhook()`.
 */
export interface WebhookConfig {
	/** Surface addressing scope (`'shared'` publishes to `@s/<topic>`). @default 'tenant' */
	scope?: SurfaceScope;
	/**
	 * Verify the incoming request and return the verified event, or `true` when
	 * `transform` does not need it. Throw, or return an `Error`, `false`, `null` or
	 * `undefined`, to reject with 400 without running `transform`. An empty
	 * string rejects even when the request has no body.
	 */
	verify(req: { body: string; headers: Record<string, string> }): any;
	/** Transform the verified event. Return null to ignore. */
	transform(event: any): { event: string; data: any } | null;
}

/**
 * Return type of `live.webhook()`.
 */
export interface WebhookHandler {
	__isWebhook: true;
	/** Handle an incoming webhook request. */
	handle(req: { body: string; headers: Record<string, string>; platform: Platform }): Promise<{ status: number; body?: string }>;
}

/**
 * Options for `live.effect()`.
 */
export interface EffectOptions {
	/** Surface addressing scope (`'shared'` watches `@s/<source>`). @default 'tenant' */
	scope?: SurfaceScope;
	/** Wait this many milliseconds after the last publish and run once with that publish. */
	debounce?: number;
	/**
	 * Run the effect only on the worker elected by `realtime({ bus, leader })`
	 * instead of on every worker that receives the event. While `leader()` throws,
	 * this worker skips the effect. During a leader change an event can be skipped
	 * by all workers or run on two.
	 * @default false
	 */
	leaderOnly?: boolean;
	/**
	 * Handler calls running at once. An integer >= 1, or `Infinity`.
	 * @default 32
	 */
	maxConcurrent?: number;
	/**
	 * Calls waiting for a slot, started in publish order. An integer >= 0, or
	 * `Infinity`.
	 * @default 10000
	 */
	maxQueued?: number;
	/**
	 * What happens to a publish that finds the effect at both limits.
	 * - `'reject'`: the call is skipped and counted in
	 *   `svelte_realtime_background_total{kind="effect",result="rejected"}`. The
	 *   first skip of an overflow episode reaches `onError('effect', err)` as a
	 *   `LiveError` with code `OVERLOADED` and emits `reactive.effect.overflow`.
	 *   The episode ends once the queue is back to half of `maxQueued`, when
	 *   `reactive.effect.overflow.ended` reports its count; the next skip
	 *   starts a new episode.
	 * - `'coalesce'`: the call replaces the newest waiting call, so the effect
	 *   still sees the latest event. Needs `maxQueued >= 1`.
	 * @default 'reject'
	 */
	overflow?: 'reject' | 'coalesce';
	/**
	 * Milliseconds a call may stay pending before its slot is given back, so a
	 * handler that never settles cannot hold the effect's slots for good. The
	 * slot is released between `timeoutMs` and 1.25 x `timeoutMs` after the
	 * call started; the handler is not stopped and its late result is ignored,
	 * though a late rejection still reaches `onError`.
	 * The next call then runs alongside the released one, so past its deadline
	 * `maxConcurrent: 1` is no longer a mutex: use `Infinity` for an effect
	 * whose calls must never overlap. Released calls count against a total of
	 * twice `maxConcurrent` calls alive: an effect whose calls never settle
	 * stops starting calls until one settles, which shows as rising queued and
	 * oldest-age gauges and as `OVERLOADED` once `maxQueued` calls wait.
	 * Released calls count in
	 * `svelte_realtime_background_total{kind="effect",result="timeout"}` and
	 * stay in `svelte_realtime_background_inflight` until they settle; every
	 * deadline check that releases calls reaches `onError('effect', err)` as a
	 * `LiveError` with code `TIMEOUT` and emits `reactive.effect.timeout` with
	 * their count. An integer from 100 to 2147483647, or `Infinity`.
	 * @default 30000
	 */
	timeoutMs?: number;
}

/**
 * Configuration for `live.webhooks.outbound()`.
 */
export interface OutboundWebhookConfig {
	/** Surface addressing scope (`'shared'` watches `@s/<source>`). @default 'tenant' */
	scope?: SurfaceScope;
	/**
	 * Destination URL, or a function computing it per event. SSRF-checked
	 * (strict by default): a static url is validated at definition time, a
	 * dynamic url at fire time.
	 */
	url: string | ((event: string, data: any) => string | Promise<string>);
	/**
	 * Build the POST body from the event. Return `null`/`undefined` to skip
	 * sending. Default: `{ event, data }`.
	 */
	transform?: (event: string, data: any) => any;
	/**
	 * HMAC-SHA256 secret. When set, each request carries
	 * `x-webhook-signature: sha256=<hex>` over `<unix-seconds>.<body>` with the
	 * timestamp alongside as `x-webhook-timestamp`, so the receiver can
	 * authenticate the payload AND reject stale (replayed) deliveries - the
	 * documented receiver contract tolerates 5 minutes of skew.
	 */
	secret?: string;
	/**
	 * The retiring secret during a key rotation. While set, every request
	 * carries TWO comma-separated signature entries (current key first), so
	 * receivers still verifying against the old key keep accepting deliveries
	 * while the fleet converges - the rotation stops being an availability
	 * cliff. Receiver contract: split the header on commas and accept when
	 * any entry matches. Drop this option once every receiver holds the new
	 * key. Requires `secret`.
	 */
	previousSecret?: string;
	/**
	 * Override the `idempotency-key` header. Default: a content hash of
	 * `(topic, event, body)`, stable across retries and a leader-transition
	 * double-fire so receivers can dedup to effectively-once.
	 */
	idempotencyKey?: (event: string, data: any) => string;
	/** Retry policy. Default: 3 attempts, 100ms initial backoff, x2, 5s cap. */
	retry?: {
		attempts?: number;
		initialDelayMs?: number;
		maxDelayMs?: number;
		backoffMultiplier?: number;
	};
	/**
	 * Absolute per-attempt timeout in milliseconds, covering DNS, connect, TTFB
	 * and body. @default 10000
	 */
	timeoutMs?: number;
	/**
	 * Maximum number of redirect hops to follow. Every hop is re-run through the
	 * full SSRF gate (scheme + range + DNS-pin), so a redirect to a private host,
	 * a non-http(s) scheme, an https->http downgrade, a loop, or hop-cap overflow
	 * ends delivery with a reported failure. Set `0` to refuse all redirects.
	 * @default 5
	 */
	maxRedirects?: number;
	/**
	 * Per-callback timeout in milliseconds for `transform` / the dynamic `url` /
	 * `validateUrl` / `resolve` / `idempotencyKey`, so a hung callback cannot
	 * pile up pending deliveries. @default 10000
	 */
	callbackTimeoutMs?: number;
	/**
	 * SSRF posture for the built-in guard.
	 * - `'strict'` (default): block private/loopback/metadata literals, resolve
	 *   every DNS name and block if any address is private, and pin the
	 *   connection to the validated address (closing DNS rebinding).
	 * - `'allowlist'`: as strict, plus the hostname must be in `allow`.
	 * - `'off'`: skip the range checks and the DNS pin (the http(s) scheme gate
	 *   still applies) - the explicit, reviewable opt-out for a trusted endpoint.
	 * @default 'strict'
	 */
	urlMode?: 'strict' | 'allowlist' | 'off';
	/** Allowlisted hostnames when `urlMode: 'allowlist'`. */
	allow?: string[];
	/** Optional NAT64 prefix (e.g. `'64:ff9b::/96'`) forwarded to the adapter SSRF URL guard. A value it cannot read throws at the declaration. */
	nat64Prefix?: string;
	/**
	 * Additional URL restriction, applied as a logical AND on top of the
	 * built-in guard on the initial URL and on every redirect hop. It can only
	 * NARROW the allowed set, never widen it: returning `true` does not re-open a
	 * host the range check blocked. May be async (it is awaited). To reach a
	 * specific private endpoint, pair `urlMode: 'off'` (which relaxes the ranges)
	 * with a `validateUrl` that allows exactly that host.
	 */
	validateUrl?: (url: string) => boolean | Promise<boolean>;
	/**
	 * Custom DNS resolver for the SSRF pin (strict/allowlist mode), receiving the
	 * hostname and returning one address or an array of addresses. Defaults to
	 * `node:dns` lookup of all addresses. Every resolved address is range-checked
	 * and the connection is pinned to it, so supplying a hardened resolver (or
	 * one that returns a private address) is how DNS rebinding is defended and
	 * tested.
	 */
	resolve?: (hostname: string) => string | string[] | Promise<string | string[]>;
	/**
	 * TTL in milliseconds for cached, validated DNS pins per host. Defaults to
	 * 30000 with the built-in resolver, or 0 with a custom `resolve`.
	 * Set 0 to disable caching. Range checks and connection pinning still apply.
	 */
	pinCacheMs?: number;
	/**
	 * Called when delivery fails (after retries are exhausted, or on a blocked
	 * URL / bad payload / blocked redirect). `attempts` is how many HTTP attempts
	 * were made. The error never contains the secret, the signature, or URL
	 * credentials. May return a promise (it is detached, not awaited).
	 */
	onFailure?: (err: Error, event: string, data: any, attempts: number) => void | Promise<void>;
	/**
	 * Deliveries of this webhook in flight at once. A delivery holds its slot
	 * through its retries, their backoff and every per-attempt timeout, so the
	 * webhook carries at most `maxConcurrent` events per delivery time: 128
	 * events/s at the default to an endpoint that answers in 500 ms, about 2
	 * events/s to one that times out on all 3 default attempts of 10 s. With a
	 * leader configured only the leader delivers, so this is the ceiling of the
	 * whole cluster. An integer >= 1, or `Infinity`.
	 * @default 64
	 */
	maxConcurrent?: number;
	/**
	 * Events waiting for a delivery slot. An event past both limits is not
	 * sent: `onFailure` receives a `LiveError` with code `OVERLOADED` and
	 * `attempts` 0, and it counts in
	 * `svelte_realtime_background_total{kind="webhook",result="rejected"}`. It
	 * is not written to the dead-letter store, which keeps the events whose
	 * delivery failed, so an overflow burst cannot evict them; keep rejected
	 * events from `onFailure` when they must be replayed. Without `onFailure`, the
	 * first rejection of an overflow episode reaches `onError('webhook', err)`.
	 * An integer >= 0, or `Infinity`.
	 * @default 10000
	 */
	maxQueued?: number;
}

/**
 * Return type of `live.webhooks.outbound()` (an opaque server-only marker;
 * nothing is generated for the client).
 */
export interface OutboundWebhookHandler {
	__isWebhookOut: true;
}

/**
 * A stream transform step created by `pipe.filter`, `pipe.sort`, etc.
 * Each step contributes a `transformInit(data, ctx)` function that runs
 * once per subscription against the loader's initial data. For per-event
 * projection, use the `transform` option on `live.stream({ transform })`.
 */
export interface PipeTransform {
	transformInit?(data: any[], ctx: LiveContext): any[] | Promise<any[]>;
}

/**
 * Compose stream transforms that apply to the initial data load. For
 * per-event projection on live publishes, use the `transform` option on
 * `live.stream({ transform })` instead.
 *
 * @param stream - The stream function to wrap
 * @param transforms - Transform steps
 *
 * @example
 * ```js
 * export const notifications = pipe(
 *   live.stream(
 *     (ctx) => `notifications:${ctx.user.id}`,
 *     async (ctx) => db.notifications.forUser(ctx.user.id),
 *     { access: live.access.owner() }
 *   ),
 *   pipe.filter((ctx, item) => !item.dismissed),
 *   pipe.sort('createdAt', 'desc'),
 *   pipe.limit(20)
 * );
 * ```
 */
export function pipe<T extends Function, Steps extends PipeTransform[] = PipeTransform[]>(
	stream: T, ...transforms: Steps
): T & (T extends { readonly __streamSteps: unknown } ? { readonly __streamRepiped: true } : { readonly __streamSteps: Steps });
/** A step that keeps the row type. The marker exists in the types only. */
type PipeRowStep = PipeTransform & { readonly __streamStep?: 'rows' };
type PipeJoinStep<As, V> = PipeTransform & { readonly __streamStep?: { as: As; value: V } };
export namespace pipe {
	/**
	 * Filter items from initial data. Does NOT apply to live events.
	 * An async predicate runs for all items at once and the load waits for it.
	 * If it throws or rejects, the load fails.
	 * Cannot be combined with `staleAfterMs` or `invalidateOn` (refused with
	 * `VALIDATION` at declaration), because background reloads broadcast one
	 * `refreshed` event to every subscriber of the topic.
	 */
	function filter(predicate: (ctx: LiveContext, item: any) => boolean | Promise<boolean>): PipeRowStep;
	/** Sort initial data by a field. */
	function sort(field: string, direction?: 'asc' | 'desc'): PipeRowStep;
	/** Cap initial data to N items. */
	function limit(n: number): PipeRowStep;
	/** Enrich each item by resolving a field via an async function. */
	function join<V, As extends string>(field: string, resolver: (value: any) => Promise<V>, as: As): PipeJoinStep<As, V>;
}

/**
 * Create a per-module guard that runs before every `live()` in the same module.
 *
 * Accepts middleware functions (variadic) and/or a single declarative
 * options object as the first argument:
 *
 * - `{ authenticated: true }` - throws `UNAUTHENTICATED` unless the
 *   connection carries an authenticated identity, i.e. `ctx.user` has an
 *   `id` (or `user_id` / `userId`) that identifies somebody: `0` does, `''`
 *   does not. A non-null `ctx.user` is NOT
 *   enough: the adapter always upgrades with a userData object, so an
 *   anonymous socket has `ctx.user = { remoteAddress }` and is rejected.
 *   Cheaper to write than the equivalent function and harder to forget.
 *
 * Function-style middleware composes: `guard({ authenticated: true }, customCheck)`
 * runs the auth check first, then `customCheck(ctx)`. If any refuses,
 * the chain stops.
 *
 * A function refuses when it throws or returns `false`, `null`, `0`, `''` or
 * `NaN`. Everything else admits, `undefined` included, so a lookup that gives
 * `undefined` for "not found" needs `return row != null`.
 *
 * Bare `Error`s thrown from a guard are auto-classified to a typed
 * `LiveError`: `UNAUTHENTICATED` when the connection has no authenticated
 * identity, `FORBIDDEN` otherwise. Throw `new LiveError('FORBIDDEN', '...')`
 * directly when you want a specific code or message.
 *
 * @example
 * ```js
 * // Declarative
 * export const _guard = guard({ authenticated: true });
 * ```
 *
 * @example
 * ```js
 * // Imperative
 * export const _guard = guard((ctx) => {
 *   if (ctx.user?.role !== 'admin') throw new Error('admins only'); // anonymous -> UNAUTHENTICATED, signed in -> FORBIDDEN
 * });
 * ```
 *
 * @example
 * ```js
 * // Predicate
 * export const _guard = guard({ authenticated: true }, (ctx) => ctx.user.role === 'admin');
 * ```
 *
 * @example
 * ```js
 * // Composed
 * export const _guard = guard(
 *   { authenticated: true },
 *   (ctx) => { if (ctx.user.role !== 'admin') throw new LiveError('FORBIDDEN'); }
 * );
 * ```
 */
export function guard(
	...parts: Array<((ctx: LiveContext) => void | boolean | Promise<void | boolean>) | { authenticated?: boolean }>
): (ctx: LiveContext) => void | boolean | Promise<void | boolean>;

/**
 * Typed error that propagates `code` and `message` to the client.
 * Use this for expected errors (auth failures, validation, etc.).
 * Raw `Error` throws are caught and replaced with a generic `INTERNAL_ERROR`,
 * EXCEPT when thrown from a guard - those are auto-classified
 * (see `guard()`).
 *
 * The framework recognises and emits these standard codes:
 *
 * - `UNAUTHENTICATED` - `ctx.user` has no `id`, `user_id` or `userId`.
 *   From guards or access predicates refusing an anonymous caller.
 * - `FORBIDDEN` - caller is identified but lacks permission. From guards
 *   or access predicates refusing a signed-in caller.
 * - `RATE_LIMITED` - request rejected by `live.rateLimit({...})`.
 * - `VALIDATION` - input rejected by `live.validated(schema, ...)`.
 * - `OVERLOADED` - subscribe rejected by `live.stream({ classOfService })`
 *   under pressure.
 * - `CONFLICT` - a request with the same idempotency key is already
 *   in flight (multi-instance store only).
 * - `SERVICE_UNAVAILABLE` - circuit breaker open.
 * - `NOT_FOUND` - live function not registered (`maskNotFound: false`),
 *   or `live.push({ userId })` cannot find an active connection.
 * - `TIMEOUT` - `live.push` did not receive a reply within `timeoutMs`.
 * - `INVALID_REQUEST` - malformed envelope or args.
 * - `INVALID_TOPIC` - `ctx.publish()` called with a `__`-prefixed topic
 *   (those are reserved for framework-internal channels; use
 *   `ctx.platform.publish` directly if you genuinely need to broadcast
 *   on one), or with a topic no frame can carry (not a string, or with a
 *   quote, backslash, control character or unpaired surrogate in it).
 * - `INVALID_EVENT` - a publish called with an event name no frame can
 *   carry (not a string, or with a quote, backslash, control character or
 *   unpaired surrogate in it).
 * - `INTERNAL_ERROR` - non-LiveError throw from a handler (NOT a guard).
 *
 * Code strings are user-extensible - throw your own (e.g. `INSUFFICIENT_FUNDS`)
 * and the client receives them as-is via `RpcError.code`.
 */
export class LiveError extends Error {
	/** Source-English fallback. Resolve code and params for localized display. */
	message: string;
	readonly params?: ErrorMetadata['params'];
	readonly details?: ErrorJsonValue;
	/** Milliseconds the caller should wait before retrying the failed operation. */
	readonly retryAfter?: number;
	/** Server-side erasure job reference, when available. */
	readonly job?: string;
	/** Last known worker outcomes for an incomplete coordinated erasure. */
	readonly workers?: ForgetClusterWorkers;
	code: string;
	constructor(code: string, message?: string, metadata?: ErrorMetadata);
}

/**
 * Check whether a raw WebSocket message is an RPC request and handle it.
 *
 * Returns `true` if the message was an RPC request (handled), `false` otherwise
 * (pass through to your own logic).
 *
 * It also arms the adapter's strict wire-subscribe authorization, as realtime's
 * `open`, `subscribe`, `subscribeBatch` and `message` hooks do, on each call
 * until the platform or the socket has confirmed it: a client's raw subscribe
 * frame is then honored only for a topic a stream RPC granted it. When the
 * platform cannot confirm strict support and the socket was not already armed
 * through realtime's hook set, the connection is closed with code 1011 and
 * `wire-subscribe.unavailable` is reported once per platform owner or socket.
 * A hybrid app that relies on raw client subscribes opts out with
 * `realtime({ authorizeWireSubscribe: false })`.
 *
 * @param ws - The WebSocket connection
 * @param data - Raw message data from the adapter's message hook
 * @param platform - The platform API
 * @param options - Optional hooks (beforeExecute)
 *
 * @example
 * ```js
 * import { handleRpc, realtime } from 'svelte-realtime/server';
 * export const { init, open, close, unsubscribe, shutdown } = realtime();
 * export function message(ws, { data, platform }) {
 *   if (handleRpc(ws, data, platform)) return;
 *   // custom non-RPC handling here
 * }
 * ```
 */
export function handleRpc(
	ws: WebSocket<RegisteredUser>,
	data: ArrayBuffer,
	platform: Platform,
	options?: HandleRpcOptions
): boolean;

// The adapter's test server has no pressure sampler. Worker initialization
// also runs without a connection request ID. Keep the production signatures
// last for callers that derive their hook contexts with Parameters.
type ConnectionHookPlatform = Omit<Platform, 'onPressure' | 'onPublishRate'>;
type WorkerHookPlatform = Omit<ConnectionHookPlatform, 'requestId'>;

/**
 * Ready-made message hook for zero-config RPC routing.
 *
 * Signature matches the adapter's `message` hook exactly.
 * Wire it with `init` so strict subscribe authorization starts before connections open.
 *
 * @example
 * ```js
 * import { realtime } from 'svelte-realtime/server';
 * export const { init, open, message, close, unsubscribe, shutdown } = realtime();
 * ```
 */
export function message(
	ws: WebSocket<RegisteredUser>,
	ctx: { data: ArrayBuffer; isBinary?: boolean; platform: ConnectionHookPlatform }
): void;
export function message(
	ws: WebSocket<RegisteredUser>,
	ctx: { data: ArrayBuffer; isBinary?: boolean; platform: Platform }
): void;

/**
 * Create a custom message hook with options baked in.
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { createMessage, LiveError, realtime } from 'svelte-realtime/server';
 * import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
 * import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
 * import { createRateLimit } from 'svelte-adapter-uws-extensions/redis/ratelimit';
 *
 * const redis = createRedisClient();
 * const limiter = createRateLimit(redis, { points: 30, interval: 10_000 });
 *
 * export const { init, open, message, close, unsubscribe, shutdown } = realtime({
 *   bus: createPubSubBus(redis),
 *   message: createMessage({
 *     async beforeExecute(ws) {
 *       const { allowed } = await limiter.consume(ws);
 *       if (!allowed) throw new LiveError('RATE_LIMITED', 'Too many requests');
 *     }
 *   })
 * });
 * ```
 */
export function createMessage(
	options?: CreateMessageOptions
): (ws: WebSocket<RegisteredUser>, ctx: { data: ArrayBuffer; isBinary?: boolean; platform: Platform }) => void | Promise<void>;

/**
 * Execute a live function directly (in-process), without WebSocket.
 * Used by SSR load functions to call live functions server-side.
 *
 * Opt-in `fallback` / `onError` for partial-degradation:
 * - When `fallback` is set in `options`, ANY error thrown during
 *   execution (loader, validation, guard, filter) is caught,
 *   `onError` is invoked with the error if provided, and the
 *   `fallback` value is returned in place of the loader's result.
 * - When `fallback` is NOT in `options`, errors propagate as before
 *   (back-compat). The presence of the key opts in - the value
 *   itself can be anything (empty array, sentinel object, even
 *   `null` or `undefined`).
 *
 * Apps wire `fallback` per-stream so a single failed loader on a
 * multi-stream page renders an empty placeholder rather than taking
 * down the entire `+page.server.js` `load()`.
 *
 * @example
 * ```js
 * // +page.server.js
 * import { auditFeed, presence, reactions } from '$live/dashboard';
 *
 * export async function load({ locals, platform }) {
 *   const [audit, presenceData, reacts] = await Promise.all([
 *     auditFeed.load(platform, {
 *       user: locals.user,
 *       args: [locals.user.organization_id],
 *       fallback: [],
 *       onError: (err) => locals.log.error({ err }, 'audit feed SSR failed')
 *     }),
 *     presence.load(platform, { user: locals.user, fallback: {} }),
 *     reactions.load(platform, { user: locals.user, fallback: [] })
 *   ]);
 *   return { audit, presenceData, reacts };
 * }
 * ```
 *
 * @param path - RPC path (e.g. 'chat/messages')
 * @param args - Arguments to pass (excluding ctx)
 * @param platform - The platform API
 * @param options - Optional config: user, fallback, onError
 *
 * @internal
 */
export function __directCall(
	path: string,
	args: any[],
	platform: Platform,
	options?: {
		user?: RegisteredUser;
		args?: any[];
		/**
		 * Value to return if the loader throws. Presence of the key opts
		 * into fallback behavior (the value itself can be anything,
		 * including null / undefined / arrays / objects).
		 */
		fallback?: any;
		/**
		 * Called with the caught error before the fallback is returned.
		 * Nobody waits for it, and a throw or a rejection is ignored, so
		 * an observer hook never breaks SSR.
		 */
		onError?: (err: any) => void | Promise<void>;
	}
): Promise<any>;

/**
 * Capture a platform reference for cron jobs.
 *
 * **Recommended call site:** the
 * `init({ platform })` hook in `hooks.ws.js`. The adapter fires `init`
 * exactly once per worker after the listen socket is bound and before
 * any `upgrade` / `open` / `message` hook runs, so the cron tick has a
 * platform from the very first scheduled fire.
 *
 * **Fallback call site:** the `open(ws, platform)` hook. Works
 * but the platform is only captured on the first WebSocket connection,
 * so cron ticks during the boot-to-first-connect window are no-ops and
 * surface a single (deduped) warning.
 *
 * In clustered deployments, every worker captures its own platform
 * independently. To get single-fire-across-the-cluster semantics for
 * cron jobs, also wire a leader gate via
 * `configureCron({ leader })`.
 *
 * Return or await the result. Modules that declare `transform`, `piiRedact` or
 * `replay` load once `init` has ended, and publishes wait for them. Called
 * elsewhere, it starts loading them and answers a promise until they are there.
 *
 * @example
 * ```js
 * // src/hooks.ws.js
 * import { realtime } from 'svelte-realtime/server';
 * export const { init, open, close, message, unsubscribe, shutdown } = realtime();
 * export function upgrade() { return {}; }
 * ```
 */
export function setCronPlatform(platform: Platform): Promise<void> | void;

/**
 * Configure cron behavior across the cluster.
 *
 * The `leader` field is the cluster-mode opt-in. Without it, every
 * worker fires every registered cron job on every matching tick (the
 * single-process default; correct for dev and non-clustered apps). With
 * it, only the worker whose `leader()` returns `true` for a given tick
 * proceeds to evaluate per-job schedules and fire jobs.
 *
 * `leader` is called synchronously at the top of every cron tick and
 * must be cheap (a cached boolean read). The canonical implementation
 * lives in `svelte-adapter-uws-extensions/redis/leader`, which
 * maintains a Redis SETNX lease in the background and exposes the
 * cached state as `leader.isLeader`. svelte-realtime intentionally does
 * not bundle the leader implementation; the cluster transport (Redis
 * or otherwise) is the extensions package's domain. Pass `leader.isLeader`
 * itself and not a wrapper around it: it also tells which jobs another
 * worker has started, so a job runs once when the leader changes.
 *
 * Pass `null` (in place of the whole config object) to clear the
 * leader and revert to "every worker fires" behavior.
 *
 * Failure modes:
 * - `leader()` throwing is treated as fail-closed: this worker skips
 *   the tick and a metric `cron{status:'leader-error'}` increments,
 *   plus a `console.error` line in dev. Better to miss a tick than to
 *   double-fire because the leader-election machinery is broken.
 * - `leader()` returning a non-boolean falsy value (e.g. `undefined`)
 *   is treated as "not leader" - skip the tick.
 *
 * **Cluster fan-out (`bus`).** With a leader configured, only the
 * elected worker fires. By default that publish reaches uWS subscribers
 * on the leader's worker only - subscribers on other instances see
 * nothing because no other worker independently produced the publish.
 * The `bus` option plugs in the extensions-package pubsub bus
 * (`svelte-adapter-uws-extensions/redis/pubsub` or
 * `redis/sharded-pubsub`) so the leader's cron publishes relay to
 * every cluster instance. Each cron fire wraps the captured platform
 * with `bus.wrap(platform)` for both the auto-publish path AND the
 * cron handler's `ctx.publish`. Mirror of
 * `live.configurePush({ remoteRegistry })`. svelte-realtime stays
 * cluster-transport-agnostic; the bus type is structural
 * (`{ wrap(platform): wrapped }`) - any pubsub primitive that exposes
 * a wrap method works.
 *
 * Setting `leader` without `bus` emits a single dev warning at
 * `configureCron` time pointing at this trap: cluster intent
 * declared, cluster fan-out missing.
 *
 * @example
 * ```js
 * // src/hooks.ws.js (clustered deployment)
 * import { setCronPlatform, configureCron } from 'svelte-realtime/server';
 * import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
 * import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
 *
 * const leader = createLeader(redis);
 * const bus = createPubSubBus(redis);
 *
 * export async function init({ platform }) {
 *     await bus.activate(platform);
 *     await setCronPlatform(platform);
 *     configureCron({ leader: leader.isLeader, bus });
 * }
 *
 * export async function shutdown() {
 *     await leader.stop();
 *     await bus.deactivate();
 * }
 * ```
 */
export function configureCron(
	config:
		| {
			leader?: (() => boolean) | null;
			bus?: { wrap(platform: any): any } | null;
		}
		| null
): void;

/**
 * Opaque-to-the-store resolver metadata persisted with an alarm so a cross-restart
 * recovery poll can re-find its handler (`path` is the stream's RPC registry key;
 * the in-memory `onAlarm` closure is gone after a restart). The store treats it as
 * an opaque blob.
 */
export interface AlarmMeta {
	/** Stable resolver identity. When present, recovery never falls back to `path`. */
	alarmId?: string;
	path?: string;
	tenantId?: string | null;
}

/** A due alarm returned by `AlarmStore.due(nowMs)` for the recovery poll. */
export interface AlarmDue {
	/** Positive decimal-string generation, allocated by this store. */
	generation: string;
	topic: string;
	at: number;
	meta?: AlarmMeta | null;
}

/** Exact retained execution identity, also used as the ordered inspection cursor. */
export interface AlarmExecutionRef { topic: string; generation: string }

/** A claimed execution remains durable until successful completion or explicit disposition. */
export interface AlarmExecution extends AlarmDue {
	attempt: number;
	status: 'claimed' | 'failed';
	claimedAt: number;
	failedAt: number | null;
	/** Stable failure classification; never the handler's raw error or payload. */
	errorClass: 'handler' | null;
}

/**
 * A durable alarm store backing per-room alarms across restarts + a cluster. The
 * in-memory default uses live process timers (an alarm survives the room going
 * idle within the process, but not a restart); a durable store persists
 * `{topic, at, meta, generation}` so an alarm survives a restart and each
 * scheduled attempt can be claimed by only one worker. The Postgres / Redis implementations live in
 * `svelte-adapter-uws-extensions` (`createAlarmStore`).
 */
export interface AlarmStore {
	/**
	 * Atomically reserve a strictly increasing positive decimal-string generation
	 * for this topic. Never reuse generations, including after delete or restart.
	 * Reservation leaves the current scheduled row unchanged.
	 */
	nextGeneration(topic: string): string | Promise<string>;
	/** Read the current scheduled row, or null. Must observe this store's acknowledged writes; used before every cancellation. */
	get(topic: string): AlarmDue | null | Promise<AlarmDue | null>;
	/**
	 * Commit only the latest reserved generation, strictly newer than the retained
	 * committed/deleted watermark. Return false for a stale generation without
	 * modifying the row. Resolve true only after durable commit; reject on failure.
	 */
	set(topic: string, at: number, meta: AlarmMeta | null, generation: string): boolean | Promise<boolean>;
	/**
	 * Atomically delete only the row with the expected generation. Return true iff
	 * this call removed it. Preserve allocation and committed watermarks so a late
	 * write cannot resurrect a consumed generation. Resolve after durable commit.
	 */
	delete(topic: string, generation: string): boolean | Promise<boolean>;
	/**
	 * Atomically move a matching scheduled generation into retained execution
	 * storage before returning its positive safe-integer attempt, or null if absent.
	 * Never evict unresolved executions: reject capacity pressure without claiming.
	 */
	claim(topic: string, generation: string): { attempt: number } | null | Promise<{ attempt: number } | null>;
	/** Delete only the retained execution at this exact generation and attempt after success. */
	complete(topic: string, generation: string, attempt: number): boolean | Promise<boolean>;
	/** Mark the exact retained attempt failed without removing it or changing a newer schedule. */
	fail(topic: string, generation: string, attempt: number, failure: { errorClass: 'handler'; failedAt: number }): boolean | Promise<boolean>;
	/** Read one retained execution; scheduled rows remain available through get(). */
	getExecution(topic: string, generation: string): AlarmExecution | null | Promise<AlarmExecution | null>;
	/**
	 * Bounded inspection, ordered lexically by (topic, generation), after the given
	 * exclusive cursor. Default limit 100; maximum 1000. No raw handler errors.
	 */
	executions(options?: { limit?: number; after?: AlarmExecutionRef | null }):
		{ items: AlarmExecution[]; next: AlarmExecutionRef | null } |
		Promise<{ items: AlarmExecution[]; next: AlarmExecutionRef | null }>;
	/**
	 * Atomically requeue a retained exact attempt at the requested epoch-ms time.
	 * Preserve its generation and increment attempt on the next claim. Return false
	 * if any newer generation was reserved or a schedule already exists. A claimed
	 * execution requires allowAbandoned and operator confirmation its worker stopped;
	 * failed executions do not. Never discard the record when refusing requeue.
	 * Requeue only writes the schedule; it does not arm a local timer. Execution
	 * requires due() and a subsequent eligible recovery poll (leader-gated when
	 * configured, at pollMs cadence, subject to delays/misfire policy). Without
	 * due(), a successful requeue remains stored and does not execute.
	 */
	requeue(topic: string, generation: string, attempt: number, options: { at: number; allowAbandoned?: boolean }): boolean | Promise<boolean>;
	/**
	 * Return due rows with their exact generations for conditional recovery claims.
	 * Paged stores order by (at, topic) and return rows strictly after the cursor,
	 * where fireAt is the last row's at. Return an empty array at the end.
	 */
	due?(nowMs: number, options?: { after?: { fireAt: number; topic: string } | null }): AlarmDue[] | Promise<AlarmDue[]>;
}

/**
 * Configure per-room alarms. `store` plugs a durable cluster store into the seam so
 * alarms survive a restart; `leader` gates recovery polling while atomic store
 * claims arbitrate execution, mirroring `configureCron({ leader })`; `pollMs`
 * (default 15000) sets the recovery-poll cadence. All optional. Pass `null` to
 * clear store + leader and reset the cadence. With neither store nor leader,
 * the alarm scheduler runs in memory on a single instance - correct for dev and a single box.
 */
export function configureAlarm(
	config:
		| {
			store?: AlarmStore | null;
			leader?: (() => boolean) | null;
			pollMs?: number;
		}
		| null
): void;

/**
 * The resolved result of a `live.forget` cascade.
 */
export interface ForgetResult {
	/**
	 * Always `true` on a completed cascade. A constant-shape field so the result
	 * cannot be turned into a user-existence oracle by a caller who re-exposes it.
	 */
	ok: true;
	/** Wall-clock ms the cascade resolved (routed through the runtime seam). */
	at: number;
	/**
	 * Total entries/rows removed across every in-memory surface plus the durable
	 * store. Zero when the user had no data. Returned to the trusted server
	 * caller; map to a constant shape before exposing to untrusted clients.
	 */
	rowsAffected: number;
	/**
	 * Per-surface removal counts (in-memory descriptors plus `durable`, plus
	 * `crdtDocs` when the cascade named documents - counting loaded in-memory
	 * replicas dropped on this worker, `0` when no matching replica is loaded -
	 * and `ownerSuccessions` when the durable store reported cluster-wide owner
	 * evictions).
	 */
	surfaces: Record<string, number>;
	/** Job reference for a coordinated erasure or a configured worker job store. */
	job?: string;
	/** Durable worker confirmations for a completed coordinated erasure. */
	workers?: Record<string, ForgetClusterReceipt & { status: 'completed'; incarnation: string }>;
}

/** A worker reports only counts and status. Keep identifying data in the open intent. */
export interface ForgetClusterReceipt {
	status: 'completed' | 'failed';
	rowsAffected: number;
	surfaces: Record<string, number>;
}

/** Outcomes keyed by the stable worker names in the roster. */
export type ForgetClusterWorkers = Record<string,
	| { status: 'pending' }
	| (ForgetClusterReceipt & { incarnation: string })
>;

/** Safe to inspect from trusted server code without retrieving the erasure payload. */
export interface ForgetClusterStatus {
	id: string;
	origin: string;
	workers: ForgetClusterWorkers;
}

/** Sensitive input retained durably while any worker still owes erasure. */
export interface ForgetClusterIntent {
	id: string;
	origin: string;
	shared: string[];
	run: {
		userId: string;
		tenantId: string | null;
		cascade: boolean | { crdt?: string[]; sharedCrdt?: string[] };
		aggregateErasure?: AggregateErasureToken;
		/** When the erasure was requested, in epoch milliseconds. */
		at?: number;
	};
}

/** Two epoch times in milliseconds. `at` names the erasure of a document. Pages that synced before `until` may hold its old content. */
export interface ForgetClusterDocErasure {
	at: number;
	until: number;
}

/**
 * Durable inbox shared by every worker in a fixed roster. Check the current
 * incarnation atomically with each worker operation. Reject storage failures
 * and stale owners. Keep pending work through restarts and lost replies.
 */
export interface ForgetClusterStore {
	readonly workers: readonly string[];
	/** Current owner UUID, or null for a vacant worker slot. */
	owner?(worker: string): Promise<string | null>;
	/** Claim a vacant slot or explicitly replace its known previous incarnation. */
	join(worker: string, incarnation: string, replace?: string | null): Promise<boolean>;
	/** Release only a matching incarnation. */
	leave(worker: string, incarnation: string): Promise<boolean>;
	/** Atomically persist a unique intent and enqueue it for every worker. */
	begin(worker: string, incarnation: string, intent: ForgetClusterIntent): Promise<boolean>;
	/** Atomically join a matching open intent or enqueue this one. Return the admitted job UUID. */
	beginOrJoin?(worker: string, incarnation: string, intent: ForgetClusterIntent): Promise<string>;
	/** Retire an open job without confirming it. Requires every worker slot to be vacant. */
	abandon?(id: string): Promise<boolean>;
	/** Return outstanding work in admission order without consuming it. */
	pending(worker: string, incarnation: string, limit: number): Promise<ForgetClusterIntent[]>;
	/** A completed receipt is final. Failed work remains pending for retry. */
	record(worker: string, incarnation: string, id: string, receipt: ForgetClusterReceipt): Promise<boolean>;
	/** Return null for an unknown request or an expired receipt. */
	get(id: string): Promise<ForgetClusterStatus | null>;
	/**
	 * Keep an erasure for each document digest, durably and without expiry. Of
	 * the stored and the new times keep the later ones, atomically.
	 * Resolve `true` when all are stored. Without this method and `erasure`, a worker that starts after
	 * an erasure does not refuse pages from before it.
	 */
	markErased?(digests: string[], erasure: ForgetClusterDocErasure): Promise<boolean>;
	/** The erasure of a document, or null. */
	erasure?(digest: string): Promise<ForgetClusterDocErasure | null>;
}

/** Redis exposes the current owner for explicit worker replacement. */
export interface RedisForgetClusterStore extends ForgetClusterStore {
	abandon(id: string): Promise<boolean>;
	beginOrJoin(worker: string, incarnation: string, intent: ForgetClusterIntent): Promise<string>;
	owner(worker: string): Promise<string | null>;
}

/** The current worker's participation in coordinated erasure. */
export interface ForgetCluster {
	readonly worker: string;
	readonly incarnation: string;
	/** Process outstanding requests for this worker or await the current pass. */
	drain(): Promise<void>;
	/** Look up a coordinated job, including any workers that still owe a confirmation. */
	status(id: string): Promise<ForgetClusterStatus | null>;
	/**
	 * Stop polling and release the slot after any active pass settles. The
	 * `shutdown` hook of `realtime()` does this before your `onShutdown` handlers run.
	 * During a shutdown it rejects and keeps the slot while a document cannot be saved.
	 */
	close(): Promise<void>;
}

/**
 * Join a fixed worker slot in a roster of at least two workers. Await startup
 * and catch-up before serving requests.
 * Replace a previous incarnation only after confirming that it has stopped.
 */
export function startForgetCluster(options: {
	store: ForgetClusterStore;
	worker: string;
	/** UUID of the stopped process that previously held this slot, as `store.owner(worker)` gives it. `null` for a free slot. */
	replace?: string | null;
	/** Interval between inbox polls in milliseconds. Defaults to 250. */
	pollIntervalMs?: number;
	/** Wait limit for startup, drain, status and coordinated erasure in milliseconds. Defaults to 10000. */
	timeoutMs?: number;
}): Promise<ForgetCluster>;

/**
 * Use a Redis client with the ioredis EVAL calling convention. Enable persistence
 * and disable eviction. Completed receipts expire, while request IDs stay reserved.
 */
export function createRedisForgetClusterStore(
	redis: { eval(script: string, keyCount: number, ...args: (string | number)[]): Promise<unknown> },
	options: {
		/** A stable namespace of 1 to 64 ASCII letters, digits, underscores or hyphens. */
		namespace: string;
		/** 1 to 128 distinct stable names, each following the namespace character and length rules. */
		workers: readonly string[];
		/** Maximum open intents. Defaults to 1000. */
		maxPending?: number;
		/** Completed receipt retention in seconds. Defaults to 86400. */
		receiptTtlSeconds?: number;
	}
): RedisForgetClusterStore;

/** Lifecycle state of an erasure job. */
export type ForgetJobStatus = 'pending' | 'failed' | 'exhausted' | 'completed' | 'abandoned';

/**
 * A recorded erasure job as `listForgetJobs` returns it. It never carries the
 * user id: `id` is random and `userIdHash` pseudonymous (keyed with the
 * configured `hashKey` when one is set, enumerable without it).
 */
export interface ForgetJob {
	/**
	 * Job reference: a random UUID drawn for each `live.forget` call, so it
	 * reveals nothing about the user and a repeated erasure is a new job.
	 */
	id: string;
	/**
	 * The audit identifier `onForget` receives for this user, while the job is
	 * open; null once it is completed or abandoned.
	 */
	userIdHash: string | null;
	tenantId: string | null;
	/**
	 * The state of the job's shared steps (the durable store, a shared
	 * dead-letter store). `pending`: a run holds or held the job and recorded
	 * no outcome yet. `failed`: steps are open; it runs again at `retryAt`.
	 * `exhausted`: it failed on 24 runs and no longer runs by itself;
	 * `resumeForgetJobs({ id })` or `resumeForgetJobs({ exhausted: true })`
	 * runs it, or `abandonForgetJob` gives it up. `completed`: every shared
	 * step confirmed. `abandoned`: given up on request. The last two keep
	 * nothing user-derived. In-memory steps are reported in `local`. Null for
	 * a job this process owes in-memory steps for that the store does not
	 * list.
	 */
	status: ForgetJobStatus | null;
	/** Runs started, including the current one. */
	attempts: number;
	/** Store-clock ms the job was first recorded. */
	createdAt: number;
	/** Store-clock ms of the last change. */
	updatedAt: number;
	completedAt: number | null;
	/** Store-clock ms a failed job is due again; null unless `failed`. */
	retryAt: number | null;
	/** Rows removed by all of the job's runs together. */
	rowsAffected: number;
	/** The last failure of a shared step, cleared on completion. Surface names only, never store errors. */
	error: { code: string; failedSurfaces: string[] } | null;
	/**
	 * In-memory steps this process still owes for the job; null when it owes
	 * none. Other processes report their own. `open` steps are retried by
	 * this process; `blocked` ones only hold holders that cannot succeed as
	 * configured (an aggregate without an erasure policy, a document
	 * declaration without `drop`). A holder that succeeded is never run again.
	 * `exhausted`: no longer retried by themselves (24 failed tries, or only
	 * blocked steps left); dropped after a day.
	 */
	local: { open: string[]; blocked: string[]; attempts: number; retryAt: number | null; exhausted: boolean } | null;
}

/** What `ForgetJobStore.begin` receives. */
export interface ForgetJobIntent {
	/** A new random job reference. */
	id: string;
	/** The run that holds the lease from the start. */
	runId: string;
	/** How long the lease lasts from now, by the store's clock. */
	leaseMs: number;
	userIdHash: string;
	tenantId: string | null;
	/** Raw user id, kept only until the job finishes. */
	userId: string;
	/** JSON-serializable cascade option to run again on resume. */
	cascade: boolean | { crdt?: string[]; sharedCrdt?: string[] };
	/** The shared steps to finish: `durable`, and `webhookDeadLetter` for a dead-letter store other than the built-in one. */
	shared: string[];
}

/** What a successful `ForgetJobStore.claim` resolves: the input of the new run. */
export interface ForgetJobClaim {
	userId: string;
	userIdHash: string;
	tenantId: string | null;
	cascade: boolean | { crdt?: string[]; sharedCrdt?: string[] };
	/** `attempts` after the claim, counting the new run. */
	attempts: number;
	/** Shared steps still open. */
	shared: string[];
}

/**
 * Storage for erasure jobs, which track an erasure's shared steps.
 * `createForgetJobStore()` is the in-memory implementation; a store that must
 * survive a process restart persists the same records (docs/erasure-jobs.md
 * has the full contract). Every method may return a promise and must be atomic
 * per job `id`. Times come from the store's own clock (Redis `TIME`,
 * PostgreSQL `now()`), never from the caller. A run's lease lasts until the
 * store-clock time `leaseMs` after it was granted or last renewed, and the
 * run renews it for as long as it goes on; `renew`, `complete` and `fail`
 * change nothing unless their `runId` holds the lease. The shared steps
 * themselves (`purgeUser`, a shared dead-letter `purgeUser`) must tolerate
 * concurrent calls for the same user: each worker's job runs them.
 */
export interface ForgetJobStore {
	/**
	 * Create a new `pending` job with `attempts: 1` and `rowsAffected: 0`,
	 * with open steps `shared`, whose run `runId` holds the lease for
	 * `leaseMs` - durably, before resolving. Rejects when `id` exists.
	 */
	begin(intent: ForgetJobIntent): void | Promise<void>;
	/**
	 * Extend the lease of `runId` to `leaseMs` from now and resolve true.
	 * Resolve `'cancelled'`, changing nothing, when `runId` holds the lease
	 * and the job's cancellation was asked for: the run stops and abandons the
	 * job. Resolve false, changing nothing, when `runId` does not hold the
	 * lease (another run claimed the job, or it is finished or unknown): the
	 * run stops its shared steps and records nothing.
	 */
	renew(req: { id: string; runId: string; leaseMs: number }): boolean | 'cancelled' | Promise<boolean | 'cancelled'>;
	/**
	 * When the job is `pending` or `failed` (or `exhausted` and `exhausted` is
	 * true) and no unexpired lease holds it: give the lease to `runId` for
	 * `leaseMs`, set `pending`, increment `attempts`, set `updatedAt` and
	 * resolve the run's input. Otherwise resolve null and change nothing. A
	 * failed job is claimable before its `retryAt`. A job whose cancellation
	 * was asked for and that no unexpired lease holds is abandoned and
	 * resolves null.
	 */
	claim(req: { id: string; runId: string; leaseMs: number; exhausted?: boolean }): ForgetJobClaim | null | Promise<ForgetJobClaim | null>;
	/**
	 * When `runId` holds the lease: mark the job `completed` (sets
	 * `completedAt` and `updatedAt`, adds `rowsAffected`, clears `error`),
	 * release the lease, delete `userId`, `userIdHash`, `cascade` and the step
	 * list, and resolve true. Resolve `'cancelled'` when a cancellation
	 * abandoned the job while `runId` held it, otherwise false.
	 */
	complete(outcome: { id: string; runId: string; rowsAffected: number }): boolean | 'cancelled' | Promise<boolean | 'cancelled'>;
	/**
	 * When `runId` holds the lease: remove `sharedDone` from the open steps,
	 * add `rowsAffected`, set `error: { code, failedSurfaces }` and
	 * `updatedAt`, release the lease, keep `userId` and `cascade`, and resolve
	 * true. The job becomes `failed`, due again `retryAfterMs` from now - or,
	 * with `exhausted`, `exhausted`: never due again, still claimable on
	 * request. A job whose cancellation was asked for is abandoned instead
	 * and resolves `'cancelled'`, as does one a cancellation abandoned while
	 * `runId` held it. Otherwise resolve false.
	 */
	fail(outcome: { id: string; runId: string; code: string; failedSurfaces: string[]; sharedDone: string[]; rowsAffected: number; retryAfterMs: number; exhausted: boolean }): boolean | 'cancelled' | Promise<boolean | 'cancelled'>;
	/**
	 * When the job is pending, failed or exhausted and no run holds its lease
	 * (it was released, or `runId` holds it): mark it `abandoned`, release the
	 * lease, delete `userId`, `userIdHash`, `cascade` and the step list, and
	 * resolve true. When another run holds the lease, expired or not: record a
	 * cancellation and resolve `'cancelled'`; that run's next `renew` resolves
	 * `'cancelled'`, the run stops and abandons the job, and a cancelled job
	 * whose lease runs out is abandoned by the next `claim` or `due` instead
	 * of being claimed or listed as due. Resolve
	 * false for an unknown or finished job. An abandoned job is never claimed.
	 */
	abandon(req: { id: string; runId?: string }): boolean | 'cancelled' | Promise<boolean | 'cancelled'>;
	/** One job as `list` shows it, or null when the store holds no record of it. */
	get(req: { id: string }): Omit<ForgetJob, 'local'> | null | Promise<Omit<ForgetJob, 'local'> | null>;
	/** Jobs oldest `createdAt` first, optionally one status, at most `limit` (default 100). */
	list(filter?: { status?: ForgetJobStatus; limit?: number }): Array<Omit<ForgetJob, 'local'>> | Promise<Array<Omit<ForgetJob, 'local'>>>;
	/**
	 * Jobs a resume may claim now, at most `limit`: pending ones whose lease
	 * expired and failed ones past `retryAt`, earliest due first, then
	 * `createdAt`; with `exhausted`, the exhausted ones with no unexpired lease
	 * instead, oldest first. A cancelled job with no unexpired lease is
	 * abandoned, not returned.
	 */
	due(req: { limit: number; exhausted?: boolean }): Array<Omit<ForgetJob, 'local'>> | Promise<Array<Omit<ForgetJob, 'local'>>>;
}

/** The in-memory job store; every method is synchronous. */
export interface MemoryForgetJobStore extends ForgetJobStore {
	begin(intent: ForgetJobIntent): void;
	renew(req: { id: string; runId: string; leaseMs: number }): boolean | 'cancelled';
	claim(req: { id: string; runId: string; leaseMs: number; exhausted?: boolean }): ForgetJobClaim | null;
	complete(outcome: { id: string; runId: string; rowsAffected: number }): boolean | 'cancelled';
	fail(outcome: { id: string; runId: string; code: string; failedSurfaces: string[]; sharedDone: string[]; rowsAffected: number; retryAfterMs: number; exhausted: boolean }): boolean | 'cancelled';
	abandon(req: { id: string; runId?: string }): boolean | 'cancelled';
	get(req: { id: string }): Omit<ForgetJob, 'local'> | null;
	list(filter?: { status?: ForgetJobStatus; limit?: number }): Array<Omit<ForgetJob, 'local'>>;
	due(req: { limit: number; exhausted?: boolean }): Array<Omit<ForgetJob, 'local'>>;
	clear(): void;
}

/**
 * Create the in-memory erasure job store, holding at most `max` jobs (default
 * 10000) and timing leases by the process clock. A new job makes room by
 * dropping the oldest job that will not run by itself again - completed or
 * abandoned first, then exhausted, each exhausted one reported as
 * `forget.job-evicted`. A pending or failed job is never dropped, so when
 * every held job is one `begin` throws and `live.forget` rejects with
 * FORGET_JOB_FAILED before erasing anything. It does not survive a restart,
 * so deployments that must resume after a crash wire a durable store instead.
 */
export function createForgetJobStore(options?: { max?: number }): MemoryForgetJobStore;

/**
 * Give up an open erasure job: the store marks it `abandoned` and drops its
 * user id, and this process drops the in-memory steps it still owes for it. A
 * run of this process working on the job is cancelled at once; a run in
 * another process is asked to stop through the store and stops at its next
 * lease renewal (within 20 seconds). A cancelled run rejects with
 * FORGET_CANCELLED and the job ends abandoned - or completed, had the run
 * already finished every step, whichever process asked. A cancelled job's
 * user id is dropped at once; one whose run died stays `pending` until the
 * next `resumeForgetJobs` on any process marks it abandoned. Resolves whether
 * anything was given up or cancelled. Rejects with INVALID_REQUEST on a bad
 * id and FORGET_JOB_FAILED when the store cannot be written.
 */
export function abandonForgetJob(id: string): Promise<boolean>;

/**
 * List recorded erasure jobs, oldest first (`limit` 1 to 1000, default 100),
 * each with the in-memory steps this process still owes for it. Without a
 * status filter, jobs this process owes in-memory steps for of which the store
 * holds no record (checked with `get`) come first with `status: null`, in
 * the order this process recorded them, within `limit`; also after the job
 * store is cleared. Their times come from the process clock, so they are not
 * sorted among the store's rows. Rejects with INVALID_REQUEST on a bad filter and
 * FORGET_JOB_FAILED when the store cannot be read.
 */
export function listForgetJobs(filter?: { status?: ForgetJobStatus; limit?: number }): Promise<ForgetJob[]>;

/**
 * Run open erasure work again. First the in-memory steps this process still
 * owes whose retry time has come (results with `steps: 'local'`; only this
 * process can do them, it retries them by itself, and keeps doing so after the
 * job store is cleared; an explicit `id` or `exhausted` also gives blocked
 * holders another try), then jobs whose
 * shared steps are due (`steps: 'shared'`): failed ones past their `retryAt`
 * and pending ones whose run let its lease expire, earliest due first, at most
 * `limit` (1 to 1000, default 100). With `id`, only that job, regardless of
 * retry time; with `exhausted: true`, every exhausted job and this process's
 * exhausted in-memory steps. A failed run makes a job due again after a delay
 * that doubles per attempt from one second up to an hour; after 24 runs it is
 * exhausted and reported. A shared run claims the job's lease first, so a job
 * another live run holds reports `skipped`, as does an unknown or finished
 * one. `onForget` fires for each job whose shared steps complete. Resolves
 * zero counts without a job store.
 */
export function resumeForgetJobs(opts?: {
	id?: string;
	limit?: number;
	exhausted?: boolean;
	onForget?: (record: {
		userIdHash: string;
		tenantId: string | null;
		cascade: boolean | { crdt?: string[]; sharedCrdt?: string[] };
		rowsAffected: number;
		surfaces: Record<string, number>;
		at: number;
	}) => void | Promise<void>;
}): Promise<{
	total: number;
	completed: number;
	failed: number;
	results: Array<{ id: string; steps: 'shared' | 'local'; status: 'completed' | 'failed' | 'skipped'; code?: string }>;
}>;

/**
 * A cluster-wide room-owner change the durable forget store produced while
 * evicting the erased user as owner: `topic` is the room's wire data topic,
 * `owner` the successor identity (or null when the room emptied), `reason`
 * `'succeeded'` or `'vacated'`. `live.forget` publishes each on the room's
 * `:owner` topic through the replay buffer.
 */
export interface ForgetOwnerSuccession {
	topic: string;
	owner: string | null;
	reason: string;
}

/**
 * Durable right-to-erasure store: erases a user's durable cluster rows. The
 * extensions `createForgetStore(...)` builds one; the realtime layer never
 * imports it - it only duck-types `purgeUser`. The return may be a total
 * (number), a per-store count breakdown, or the owner-succession envelope
 * `{ rowsAffected?, ownerSuccessions? }` carrying the `:owner` changes the
 * store's cluster-wide owner eviction produced for rooms the forgetting
 * instance could not resolve locally. With a job store, a fourth argument
 * carries an `AbortSignal` that fires when the erasure job is abandoned or
 * the run loses its lease to another run; a store may stop early on it. It must tolerate concurrent calls for the same
 * user. When the platform supplies Redis, use `roomStore.redis` and
 * `roomStore.key(name)` together for room presence and ownership only.
 */
export interface ForgetStore {
	purgeUser(tenantId: string | null, userId: string, cascade: any, options?: { signal: AbortSignal, roomStore?: { redis: unknown, key(name: string): string } }): Promise<number | Record<string, number> | { rowsAffected?: number | Record<string, number>, ownerSuccessions?: ForgetOwnerSuccession[] }>;
}

/**
 * Configure `live.forget`. `store` plugs a durable cluster store into the
 * erasure cascade (its `purgeUser` runs after the in-memory surfaces and the
 * promise waits for it); `platform` supplies the Redis handle the presence purge
 * needs to decrement the cluster roster. `hashKey` selects HMAC-SHA-256 audit
 * identifiers. Omitted settings are retained; null clears all settings. Without
 * a store or platform, erasure stays in-memory, including when a key is set.
 * Keys need at least 32 bytes of random secret material. Keep them outside audit
 * logs; rotation changes future identifiers, so record your key version separately.
 * Keys are copied at configuration; active erasures retain their starting key.
 * `jobs` records single-worker and explicit worker-scope erasures as resumable
 * jobs. Coordinated requests use the store supplied to {@link startForgetCluster}.
 * Pass `true` for the in-memory store (or to keep the store already configured),
 * a `ForgetJobStore` that
 * survives restarts, or `null`/`false` for none (the default). With a job
 * store, `live.forget` requires `tenantId`, and a `hashKey` is strongly
 * recommended: an open job stores the audit hash, which without a key is an
 * unkeyed SHA-256 that anyone can match against candidate user ids. The store
 * tracks the shared steps; each process keeps and retries its own in-memory
 * steps. `resumeIntervalMs` (1000 to 86400000, default null) runs
 * `resumeForgetJobs()` on that interval while a job store is configured.
 * `timeoutMs` (1 to 600000; unset or null waits as long as the store takes,
 * the default) bounds each store call an erasure waits on - the job record,
 * each in-memory surface, the durable store and the outcome write - so a
 * store that never answers fails that surface instead of holding
 * `live.forget` forever. Owner changes reported by a durable purge that
 * commits after its timeout are still announced.
 */
export function configureForget(
	config:
		| {
			store?: ForgetStore | null;
			platform?: any;
			/** UTF-8 string or bytes, at least 32 bytes; null restores unkeyed audit identifiers. */
			hashKey?: string | Uint8Array | null;
			jobs?: boolean | ForgetJobStore | null;
			/** Longest wait on one store call, in ms (1 to 600000); null or unset waits without a bound. */
			timeoutMs?: number | null;
			/** Run `resumeForgetJobs()` every this many ms (1000 to 86400000); null or unset never does. */
			resumeIntervalMs?: number | null;
		}
		| null
): void;

/** Application close code sent for server-initiated connection revocation. */
export const REVOCATION_CLOSE_CODE: 4403;

/** Registered revocation reason tokens (PROTOCOL.md section 3.7). */
export const REVOCATION_REASONS: readonly [
	'session_revoked',
	'user_banned',
	'tenant_suspended',
	'replaced',
	'policy'
];

/** Registered revocation close reason token. */
export type RevocationReason = (typeof REVOCATION_REASONS)[number];

/** Target selector for `live.revoke()`. */
export type RevocationTarget =
	| { userId: string; sessionId?: never; tenantId?: string }
	| { sessionId: string; userId?: never; tenantId?: string }
	| { tenantId: string; userId?: never; sessionId?: never };

/** Options for `live.revoke()`. */
export interface RevokeOptions {
	/**
	 * Registered revocation close reason token sent with close code `4403`.
	 * Defaults to `'tenant_suspended'` for `{ tenantId }` targets and
	 * `'session_revoked'` for `{ userId }` / `{ sessionId }` targets.
	 */
	reason?: RevocationReason;
	/**
	 * Optional session id to keep open while revoking all other connections for
	 * the target (for example signing out other devices or replacing a session).
	 */
	excludeSessionId?: string;
}

/** Result returned by `live.revoke()`. */
export interface RevokeResult {
	/** Number of live matching sockets closed on the calling worker. */
	closed: number;
	/** Whether the revocation command was published to a configured cross-process transport. */
	relayed: boolean;
	/** Validated reason token sent on the `4403` close frame. */
	reason: RevocationReason;
}

/** Wire envelope exchanged over a pluggable cross-instance revocation transport. */
export interface RevocationCommand {
	readonly v: 1;
	readonly id: string;
	readonly originProcessId: string;
	readonly target: Readonly<RevocationTarget>;
	readonly reason: RevocationReason;
	readonly excludeSessionId?: string;
}

/**
 * Pluggable transport for cross-process / cross-pod connection revocation
 * (for example backed by Redis pub/sub or Postgres LISTEN/NOTIFY).
 */
export interface RevocationTransport {
	/** Broadcast a revocation command to peer processes. */
	publish(command: RevocationCommand): void | Promise<void>;
	/**
	 * Subscribe to revocation commands from peer processes. May return an
	 * unsubscribe function (synchronously or via Promise) called on shutdown or
	 * reconfiguration.
	 */
	subscribe(
		onCommand: (command: RevocationCommand) => void
	): void | (() => void) | Promise<void | (() => void)>;
}

/** Configuration accepted by `configureRevocation()` and `realtime({ revocation })`. */
export interface RevocationConfig {
	/** Cross-process revocation transport, or `null` to clear. */
	transport: RevocationTransport | null;
}

/**
 * Configure cross-instance revocation delivery. Equivalent to
 * `live.configureRevocation(config)`.
 */
export function configureRevocation(config: RevocationConfig | null): void;

/**
 * Register a live function. Called by the Vite-generated registry module.
 * @internal
 */
export function __register(path: string, fn: Function, modulePath?: string): void;

/**
 * Register a module guard. Called by the Vite-generated registry module.
 * A value that is not a function refuses every call to the module.
 * @internal
 */
export function __registerGuard(modulePath: string, fn: unknown): void;

/**
 * Register a cron job. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerCron(path: string, fn: Function): void;

/**
 * Register a derived stream. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerDerived(path: string, fn: Function): void;

/**
 * Register an effect. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerEffect(path: string, fn: Function): void;

/**
 * Register an aggregate. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerAggregate(path: string, fn: Function): void;

/** Resolve a declared handler to the export its declaration made. @internal */
export function _declaredExport(fn: any): any;

/** Remove a single registry entry during test cleanup. @internal */
export function _unregisterForTest(path: string, kind: 'live' | 'guard' | 'derived' | 'effect' | 'aggregate' | 'cron', previousAggregate?: unknown): void;

/**
 * Install a flag's refresh watcher eagerly at registry-module load, keyed by
 * topic, so a server-side `.get()` reflects cluster-latest sets from boot
 * without waiting for the flag module's first local import. Called by the
 * Vite-generated registry module.
 * @internal
 */
export function __registerFlag(topic: string, initialValue?: any, options?: { scope?: SurfaceScope }): void;

/**
 * Register room actions lazily. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerRoomActions(basePath: string, loader: Function): void;

/**
 * Load a live module before the first call, because it sets something up for
 * every call. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerSetup(path: string, loader: Function, middleware: boolean): void;

/**
 * Wrap the exported `init` hook, or an object that has it, so that live modules
 * which load before the first call wait for its end. Called by the
 * Vite-transformed `src/hooks.ws` file.
 * @internal
 */
export function __holdForInit<T>(hook: T, development?: boolean): T;

/**
 * Let live modules wait for SvelteKit's own `init` in development, where it runs
 * with the first request. Called by the Vite-transformed `src/hooks.server` file.
 * @internal
 */
export function __holdForServerInit<T>(hook: T): T;

/**
 * Say that `src/hooks.server` has an `init`. Called by the Vite-transformed
 * `src/hooks.ws` file in development.
 * @internal
 */
export function __expectServerInit(): void;

/** Wait for the app's init before a dynamic server import of a live module. @internal */
export function __importLive<T>(load: () => Promise<T>): Promise<T>;

/**
 * Load a live module at startup because it declares stream policies. Called by the Vite-generated registry module.
 * @internal
 */
export function __registerStreamPolicy(loader: () => unknown, required: boolean, file?: string, modulePath?: string): void;

/**
 * Activate derived stream listeners after platform is available.
 * Wraps `platform.publish` to detect source topic events and trigger recomputation.
 */
export function _activateDerived(platform: WorkerHookPlatform): void;
export function _activateDerived(platform: Platform): void;

/**
 * Clear all cron timers and registry entries.
 * Called during HMR to prevent orphan intervals.
 */
export function _clearCron(options?: { preserveSlots?: boolean }): void;

/**
 * Run all matching cron jobs for the current minute. Exported for testing.
 */
export function _tickCron(): Promise<void>;

/**
 * For derived recomputations, effects and aggregates, source.path is the registered export path shared by all instances.
 * The handler may be async: nobody waits for it, and its own failure is ignored.
 */
export type ServerErrorHandler = (
	path: string, error: unknown,
	source?: { readonly kind: 'derived' | 'effect' | 'aggregate'; readonly path: string }
) => void | Promise<void>;

/**
 * Set a global error handler for server-side errors (cron, effects, derived,
 * aggregates, and `live.smooth()` callbacks that throw inside the tick,
 * which pass the topic name and the adapter's SmoothDrainError, whose `cause` is
 * the thrown value; the tick has already delivered its `partial` output). Without
 * this, errors are logged in dev and silently swallowed in production, except a
 * smooth callback failure, which prints a line at most once a minute per
 * declaration.
 *
 * @param handler - Receives the path and the thrown error
 *
 * @example
 * ```js
 * onError((path, error, source) => {
 *   // For an effect, a derived stream or an aggregate, path is only the kind.
 *   sentry.captureException(error, { tags: { live: source?.path ?? path } });
 * });
 * ```
 */
export function onError(handler: ServerErrorHandler): void;

export interface OperationalEventRecord {
	readonly schemaVersion: 1;
	readonly occurredAt: string | null;
	readonly source: string;
	readonly component: string;
	readonly event: string;
	readonly severity: 'debug' | 'info' | 'warn' | 'error' | 'fatal';
	readonly level: 'debug' | 'info' | 'warn' | 'error' | 'fatal';
	readonly dataClass: 'operational' | 'pseudonymous' | 'application' | 'secret';
	readonly message: string;
	readonly attributes: unknown;
}

/**
 * Coordinated client/server protocol range. Use `notify` while expanding and
 * observing the compatible fleet, then `reject` at the cutover. Rejection is
 * typed as `PROTOCOL_MISMATCH` and runs before application dispatch.
 */
export interface ProtocolVersionPolicy {
	/** Protocol version emitted by this server release. */
	current: number;
	/** Oldest client version this server can execute safely. */
	minimum: number;
	/** Whether an incompatible or missing advertisement is observed or denied. */
	onMismatch: 'notify' | 'reject';
}

export type OperationalEventSink = (record: OperationalEventRecord) => void | Promise<void>;
export function setOperationalEventSink(sink: OperationalEventSink | null): () => void;
export function emitOperationalEvent(input: {
	source: string;
	component: string;
	event: string;
	severity: OperationalEventRecord['severity'];
	message: string;
	occurredAt?: string | null;
	dataClass?: OperationalEventRecord['dataClass'];
	attributes?: unknown;
}): OperationalEventRecord;

/** @deprecated Use `onError()` instead. */
export function onCronError(handler: ServerErrorHandler): void;

/**
 * Subscribe a WebSocket to its user's signal topic.
 * Call it in your `open` hook, after the one of `realtime()`, to enable signal
 * delivery.
 *
 * @example
 * ```js
 * import { enableSignals, realtime } from 'svelte-realtime/server';
 *
 * const hooks = realtime();
 * export const { close, message, unsubscribe, init, shutdown } = hooks;
 * export function open(ws, ctx) {
 *   hooks.open(ws, ctx);
 *   enableSignals(ws);
 * }
 * ```
 */
export function enableSignals(ws: WebSocket<RegisteredUser>, options?: { idField?: string }): void;

/**
 * Read the same string key that `live.smooth()` and `live.room()` use for this
 * connection. Pass `{ scope: 'shared' }` to compute the collision-free
 * tenant-qualified participant key used on `scope: 'shared'` surfaces.
 * A signed-in user shares a key across connections with the same upgrade ID.
 * A guest receives an opaque key scoped to the lifetime of its socket.
 * Socketless anonymous calls share a key. Upgrade IDs in the framework's
 * reserved key namespaces are escaped. Treat the returned key as opaque.
 * Pass the socket synchronously in a WebSocket close hook.
 */
export function getIdentityKey(
	connection:
		| (Pick<LiveContext<unknown>, 'user' | 'ws'> & { tenantId?: string | null })
		| { user: unknown; ws: null; tenantId?: string | null }
		| Pick<WebSocket<unknown>, 'getUserData'>,
	options?: { scope?: SurfaceScope }
): string;

/**
 * Handle a real-time topic unsubscribe event. Fires onUnsubscribe lifecycle
 * hooks for the stream function that owns the topic.
 *
 * Re-export from your `hooks.ws.js`:
 * ```js
 * export { unsubscribe } from 'svelte-realtime/server';
 * ```
 */
export function unsubscribe(
	ws: WebSocket<RegisteredUser>,
	topic: string,
	ctx: { platform: ConnectionHookPlatform }
): void;
export function unsubscribe(
	ws: WebSocket<RegisteredUser>,
	topic: string,
	ctx: { platform: Platform }
): void;

/**
 * Handle a WebSocket close event. Drains stream-subscription bookkeeping
 * (per-topic ws-counts, silent-topic watchdogs), fires `onUnsubscribe`
 * lifecycle hooks for stream functions that define them, AND drains the
 * per-userId push registry. A single re-export from `hooks.ws.js` covers
 * both stream and push cleanup; no separate `pushHooks.close` wiring is
 * needed.
 *
 * Re-export from your `hooks.ws.js`:
 * ```js
 * export { close } from 'svelte-realtime/server';
 * ```
 *
 * Or, if you already wire `pushHooks.close` (which now routes through
 * this same function under the hood), keep that - both shapes work
 * and produce identical cleanup.
 */
export function close(
	ws: WebSocket<RegisteredUser>,
	ctx: { platform: ConnectionHookPlatform; subscriptions?: Set<string> | string[]; code?: number; leave?: boolean }
): void;
export function close(
	ws: WebSocket<RegisteredUser>,
	ctx: { platform: Platform; subscriptions?: Set<string> | string[]; code?: number; leave?: boolean }
): void;

// ---------------------------------------------------------------------------
// Cluster wiring + realtime() convenience factory
// ---------------------------------------------------------------------------

type DeferredClusterMethod<F> = F extends (...args: infer A) => infer R
	? (...args: A) => R | PromiseLike<Awaited<R>>
	: never;

type WrappedClusterPlatform<P extends Platform> = P extends Platform
	? Omit<P, 'publish' | 'publishBatched' | 'batch'> & {
		publish: DeferredClusterMethod<P['publish']>;
	} & { [K in Extract<'publishBatched' | 'batch', keyof P>]?: DeferredClusterMethod<P[K]> }
	: never;

/**
 * Cluster bus contract. Any object exposing `wrap(platform)` matches.
 * The canonical implementation is `createPubSubBus(redis)` from
 * `svelte-adapter-uws-extensions/redis/pubsub`; sharded-pubsub and
 * test buses conform to the same shape.
 */
export interface ClusterBus {
	/**
	 * The platform whose publish methods also relay. Events of a batch go
	 * through `publish` one by one when the result has no `publishBatched` of
	 * its own, so do not hand on one that relays nothing. Streams with
	 * `coalesceBy` need `relayCoalesced` on it to reach other servers.
	 * A custom bus may return a promise from any of the three publish methods.
	 * Keep the adapter's admission result; rejected promises from queued and list publishes are reported.
	 */
	wrap(platform: Platform): WrappedClusterPlatform<Platform>;
	/** Recover a logical value for local observers. Return other values unchanged. */
	resolvePublishData?(data: unknown): unknown;
	/** Start the inbound subscriber. A rejection fails adapter startup. */
	activate?(platform: Platform): void | Promise<void>;
	/** Sharded buses hold one reference per topic: for the sources of watchers and for each topic a page has open. */
	followBatch?(topics: string[]): void | Promise<void>;
	/** Release one reference when the last watcher or page leaves a topic. */
	unfollow?(topic: string): void | Promise<void>;
	/** Stop the subscriber and cancel any pending activation. */
	deactivate?(): void | Promise<void>;
}

/**
 * Configure the process-wide cluster bus. One declaration of cluster
 * intent reaches every framework publish surface in lockstep: RPC
 * `ctx.publish` (auto-wrapped by `message` / `createMessage`), cron
 * tick publishes, the reactive watcher publish wrap (`live.effect`,
 * `live.derived`, `live.aggregate`, `live.webhook`), and the top-level
 * `publish()` helper.
 *
 * Pass `null` to clear and revert to single-replica behaviour.
 *
 * `configureCron({ bus })` is equivalent for the bus field - they
 * write the same backing state. Most apps reach for
 * `realtime({ bus, leader })` instead and never call this directly.
 * With manual wiring, call `setBus(bus)` before each activation on every
 * worker so sharded buses can route signals. Await `bus.activate?.(platform)`
 * in `init`. Call `setBus(null)` before `await bus.deactivate?.()` at shutdown.
 */
export function setBus(bus: ClusterBus | null): void;

/** Read the process-wide bus, or `null` when none is configured. */
export function getBus(): ClusterBus | null;

/**
 * Read the framework-owned composed platform - the same reference
 * handed to every reactive handler. Returns `null` before the adapter's
 * `init({ platform })` hook has captured it on this worker.
 */
export function getPlatform(): Platform | null;

/**
 * Publish from outside a framework handler (e.g. a `+server.js` HTTP
 * handler). Routes through the composed platform so the publish reaches
 * every local subscriber, fires every reactive watcher, and relays to
 * other cluster instances when a bus is wired. An accepted publication also
 * triggers matching local `invalidateOn` loaders, including when the published
 * topic has no subscribers. Throws before the platform has been captured.
 * Uses the supplied wire topic.
 * In a handler it leaves at once, after the earlier `ctx.publish` calls.
 */
export function publish(topic: string, event: string, data?: unknown, options?: unknown): void;

/**
 * One outbound message as `realtime({ authorizeDelivery })` sees it. The
 * object is frozen (its `data` is not). Branch on `kind` first.
 */
export interface RealtimeDelivery {
	/**
	 * `message` for publishes and sends, `replay` for replayed frames
	 * (including a stream's replay response), `snapshot` for a stream's
	 * initial data inside its RPC response, `request` for a
	 * `platform.request` frame.
	 */
	kind: 'message' | 'replay' | 'snapshot' | 'request';
	/**
	 * Wire topic, including any tenant prefix; replay is shown under the
	 * topic it replays. `null` for a request, which is addressed to one
	 * socket: decide it on `event` and `data`.
	 */
	topic: string | null;
	/** Event name, or null for a binary frame, a snapshot, or an envelope that names none. */
	event: string | null;
	/** Parsed payload; undefined for a binary frame. */
	data: unknown;
	binary: boolean;
	/**
	 * RPC path of the stream that first admitted `topic` on this connection
	 * (kept for frames still held after it left), or null for raw
	 * subscriptions and requests.
	 */
	rpc: string | null;
	/**
	 * Copy of that stream's validated arguments, or null: arrays and plain
	 * objects frozen, Map, Set, Date and binary values copied per call,
	 * functions and class instances by reference.
	 */
	args: readonly unknown[] | null;
}

/** Per-worker bounds for delivery authorization, validated by the adapter. */
export interface RealtimeDeliveryAuthorizationOptions {
	/**
	 * Bytes a connection may hold while decisions are pending, counted with
	 * the transport's unflushed bytes. Past the bound a frame is dropped, or
	 * the connection closed with `closeOnBackpressureLimit`.
	 * @default websocket.maxBackpressure (1 MiB)
	 */
	maxPendingBytes?: number;
	/**
	 * Longest a pending decision may take, in milliseconds (1 to 2147483647).
	 * A slower decision closes the connection with 1011.
	 * @default 5000
	 */
	timeoutMs?: number;
}

/**
 * Configuration accepted by `realtime()`.
 */
export interface TopicMetadataOptions {
	/** Exact names in each replay or redaction registry per worker. Default 10,000. */
	maxTopics?: number;
	/** Exact names per tenant, including the unscoped group when a resolver is enabled. Default one tenth of `maxTopics`, with a minimum of 2. */
	maxTopicsPerTenant?: number;
	/** Exact names per authenticated ID within a tenant. Anonymous callers share one principal. Default one tenth of `maxTopicsPerTenant`, with a minimum of 1. */
	maxTopicsPerPrincipal?: number;
	/** Exclusive dynamic namespaces installed on every publisher. Keep policy callbacks stable across reloads. */
	families?: readonly {
		prefix: string;
		replay?: boolean;
		piiRedact?: (data: any) => any;
		onError?: (err: unknown, ctx: LiveContext | null, topic?: string) => void | Promise<void>;
	}[];
}

export interface RealtimeConfig {
	/**
	 * Fixed message hook for the returned hooks. Use `createMessage(options)`
	 * here to share those options and the platform transform with binary smooth
	 * commands. Export `open` and `message` from this same call. Hand-written
	 * message hooks support JSON RPC only for smooth commands.
	 */
	message?: RealtimeHooks['message'];
	/**
	 * Per-recipient delivery policy, re-run for every outbound message on
	 * every worker: stream frames, derived output, stream snapshots, replay,
	 * relayed and queued frames, signals and server requests. Read current
	 * authoritative state here; only a literal `true` admits. A synchronous
	 * answer delivers inline, a promise holds that connection's later frames
	 * in order. A refusal closes the connection with 1013; a throw, a
	 * non-boolean answer or a timeout closes it with 1011. RPC, upload and
	 * protocol responses are not shown; their guards already ran.
	 *
	 * Requires svelte-adapter-uws 0.6.0-next.99 or newer: `init` throws when
	 * the adapter has no `platform.authorizeDelivery`. Export `init` or `open`
	 * from the same call; a connection the policy cannot be installed for is closed with
	 * 1011. One policy per worker: the hooks the adapter runs decide. Another
	 * call's hooks take over once and retire the replaced call, whose hooks
	 * are then refused. Different options after install throw in `init` and
	 * close connections with 1011 in the other hooks.
	 * Without this option nothing changes. See docs/delivery-authorization.md.
	 */
	authorizeDelivery?: (ctx: LiveContext<any>, delivery: RealtimeDelivery) => boolean | PromiseLike<boolean>;
	/** Bounds passed to the adapter's delivery policy. Requires `authorizeDelivery`. */
	deliveryAuthorizationOptions?: RealtimeDeliveryAuthorizationOptions;
	/**
	 * RPC admission limits for this worker, validated at startup. Admission is
	 * on with finite defaults whether or not this is set; see
	 * {@link RpcAdmissionOptions}.
	 */
	rpc?: RpcAdmissionOptions;
	/**
	 * Admission limits for exact dynamic replay and redaction metadata. Limits are
	 * independent per registry and must increase from principal to tenant to worker.
	 * A full share refuses subscriptions requiring a new exact name with `OVERLOADED`.
	 * Admitted metadata stays available between disconnect and reconnect.
	 */
	topicMetadata?: TopicMetadataOptions;
	/**
	 * Cluster bus. Pass `createPubSubBus(redis)` or any object exposing
	 * `wrap(platform)` to enable cluster fan-out. The factory starts an
	 * activatable bus in `init` and stops it after the shutdown drain.
	 * Wire connection-level health separately. A sharded bus follows the topics
	 * of open streams by itself.
	 * Omit (or pass `null`) for single-replica.
	 */
	bus?: ClusterBus | null;
	/**
	 * Cluster leader gate for cron's "exactly once across the cluster"
	 * semantics. Pass `createLeader(redis).isLeader` (or any function returning
	 * the current leader status). Omit for single-replica or for the
	 * "every worker fires" default.
	 */
	leader?: (() => boolean) | null;
	/**
	 * Optional `upgrade` hook handed straight back out as part of the
	 * returned hook set. Lets you write a single one-import-one-
	 * destructure `hooks.ws.js`. Omit and export your own `upgrade`
	 * separately if you prefer.
	 */
	upgrade?: (...args: any[]) => any;
	/**
	 * Optional error handler for cron / effect / derived failures and
	 * `live.smooth()` callbacks that throw inside the tick.
	 * Equivalent to calling `onError(handler)`.
	 */
	onError?: ServerErrorHandler;
	/**
	 * Opt-in multi-tenancy resolver. Maps the authenticated user
	 * (`ws.getUserData()`) to a server-trusted tenant id, or `null`/`undefined`
	 * for an unscoped connection. When set, the framework derives `ctx.tenantId`
	 * and auto-scopes every topic and key so two tenants can never share a stream,
	 * roster, room, document, idempotency slot, lock, rate-limit bucket, or signal.
	 * The id is validated to `[a-zA-Z0-9_-]` (<= 64 chars) and is NEVER read off the
	 * wire. Omit for the single-tenant, zero-cost default.
	 */
	tenant?: ((user: RegisteredUser) => string | null | undefined) | null;
	/**
	 * Your subscribe gate, run by the `subscribe` hook `realtime()` returns.
	 * It receives the logical topic, without the connection's tenant or shared prefix
	 * (including inside `__crdt:`, `__smooth:`, and `__smoothcell:` wire
	 * topics), with `ctx.scope`, `ctx.tenantId` and the subscribed `ctx.wireTopic`; a topic
	 * of another tenant never reaches it. Bare unprefixed wire topics on a tenanted
	 * socket fail closed (`FORBIDDEN`) unless `allowUnscopedTopics: true` is set, in
	 * which case they arrive with `ctx.scope === 'unscoped'`. A plugin hook it calls
	 * that keys state by topic, such as presence or cursors, gets `ctx.wireTopic`.
	 * Return `false` or a reason string to refuse, and `true`, `null` or nothing
	 * to allow. Any other answer refuses with `INTERNAL_ERROR`.
	 */
	subscribe?: (ws: WebSocket<RegisteredUser>, topic: string, ctx: { platform: Platform; tenantId: string | null; wireTopic: string; scope: SurfaceScope | 'unscoped' }) => boolean | string | null | void | Promise<boolean | string | null | void>;
	/**
	 * Batch form of `subscribe`, answered by logical topic (or by `ctx.wireTopics[i]`
	 * when distinguishing an unprefixed and tenant-prefixed topic with the same
	 * logical name in one batch); `ctx.wireTopics[i]` is the wire topic of
	 * `topics[i]`. When given, `realtime()` also returns a `subscribeBatch`
	 * hook, which the adapter then uses for single subscribes too.
	 * Mixed tenant, shared, and unscoped batches are partitioned by `ctx.scope`.
	 * A topic the answer leaves out is allowed, and so is every topic when the
	 * hook returns nothing. Anything but a plain object, `null` or `undefined`
	 * refuses them all with `INTERNAL_ERROR`, `false` included.
	 */
	subscribeBatch?: (ws: WebSocket<RegisteredUser>, topics: string[], ctx: { platform: Platform; tenantId: string | null; wireTopics: string[]; scope: SurfaceScope | 'unscoped' }) => Record<string, boolean | string | null | undefined> | null | void | Promise<Record<string, boolean | string | null | undefined> | null | void>;
	/**
	 * Opt-in escape hatch allowing tenanted connections to reach application
	 * `subscribe` / `subscribeBatch` hooks for unscoped wire topics (topics
	 * lacking `@t/<tenant>/` or `@s/`, including unscoped `__`-prefixed topics).
	 * By default (`false`), unscoped wire topics on tenanted sockets fail closed
	 * with `FORBIDDEN`. When enabled, they are delivered with `ctx.scope === 'unscoped'`.
	 * @default false
	 */
	allowUnscopedTopics?: boolean;
	/**
	 * Opt-in admin / observability plane. When set, `realtime()` returns an
	 * `admin(request)` handler (a Web `Request` -> `Response` router) for the
	 * reserved `/__realtime/*` path - today `GET /__realtime/introspect` serves the
	 * {@link introspect} snapshot (with `?handlers=true` / `?topics=true` opt-ins).
	 *
	 * The route is **fail-closed**: with no `admin` configured there is no handler
	 * at all, and when configured EVERY request runs `requires(request)` before any
	 * data is gathered - only a strict `true` admits (a non-true return or a thrown
	 * error denies with 403). Mount the handler yourself (a SvelteKit `+server.js`
	 * re-exporting it) or let the adapter wire the reserved path to it.
	 */
	admin?: { requires: (request: Request) => boolean | Promise<boolean> } | null;

	/**
	 * Outbound-webhook plane. `webhooks.deadLetter` enables the dead-letter store
	 * that retains UNDELIVERABLE outbound-webhook events (retry-exhausted,
	 * SSRF-blocked, etc.) for admin inspection and replay, instead of reporting
	 * then dropping them. Off by default (a DLQ retains attacker-influenced event
	 * data). `webhooks.budget` rations retry amplification and `webhooks.breaker`
	 * ejects a persistently-failing endpoint (fast-fail to the DLQ, healing after
	 * a probe succeeds), both keyed by the webhook's registration id. Each takes
	 * `true` for the built-in single-instance default, an instance for a cluster
	 * (a shared store / budget / breaker), or `false`/`null` to disable.
	 * `webhooks.admission` gates first attempts per pinned destination address.
	 * Equivalent to `configureWebhooks({ deadLetter, admission, budget, breaker })`.
	 */
	webhooks?: {
		deadLetter?: boolean | DeadLetterStore | null;
		admission?: boolean | WebhookAdmission | null;
		budget?: boolean | RetryBudget | null;
		breaker?: boolean | WebhookBreaker | null;
	} | null;
	/**
	 * Cross-instance connection revocation configuration for `live.revoke()`.
	 * Same-process workers receive revocations after init or open via
	 * `platform.processId`; pass `{ transport }` to fan revocations out across
	 * multiple processes or pods. Equivalent to `configureRevocation(revocation)`.
	 */
	revocation?: RevocationConfig | null;
	/**
	 * Protocol compatibility. A number retains the legacy one-way, notice-only
	 * behavior. A range policy contains both deployment directions: clients below
	 * `minimum`, clients above `current` after rollback, and clients that omit or
	 * corrupt their advertisement. With `onMismatch: 'reject'`, every RPC/batch/
	 * binary/custom dispatch is stopped before application code and normal calls
	 * receive `PROTOCOL_MISMATCH`; `notify` stages the same signal without denial.
	 * The browser still declares its baked integer in `configure({ protocolVersion
	 * })`. Unset leaves compatibility handling off.
	 */
	protocolVersion?: number | ProtocolVersionPolicy;
	/**
	 * Mask unknown text, batch, binary, and upload paths as a generic guard denial
	 * by default: UNAUTHENTICATED without an authenticated identity, FORBIDDEN
	 * otherwise. Handler type and payload limits are checked after authorization.
	 * Explicit false restores NOT_FOUND replies for apps that require them;
	 * it permits callers to distinguish missing paths from guarded endpoints.
	 * Custom guard errors and middleware responses remain application-controlled.
	 * Masking covers response contents, not guard timing. Four uploads per socket
	 * may await authorization; excess starts return TOO_MANY_UPLOADS independently
	 * of private handler limits. Cancellation releases bytes immediately, but an
	 * unfinished guard retains its admission slot until it settles.
	 * Server metrics still record NOT_FOUND and dev warnings remain visible.
	 * @default true
	 */
	maskNotFound?: boolean;
	/**
	 * Operator secret keying the keyed statistical noise seed for
	 * `live.aggregate({ privacy })` with a `perturb` / `hybrid` strategy. The
	 * per-window noise is seeded by HMAC-SHA256 of this secret over
	 * topic, windowStart and reset generation (the reserved tenant slot is empty), so replicas draw
	 * identical noise with the same secret. Public inputs alone cannot reproduce
	 * the draws; a known true value can expose a reused offset. REQUIRED: without it a
	 * `perturb` / `hybrid` aggregate throws at publish time rather than emit
	 * attacker-removable noise. k-anonymity-only (`suppress`) aggregates do not
	 * need it. @default undefined
	 */
	privacySecret?: string;
	/**
	 * Persist reset generations for aggregates with forget: 'reset'. Required with multiple
	 * adapter workers, an explicit cluster bus, a leader gate or a cluster coordinator.
	 * With unknown topology, production warns once when using worker-local generations. Configure before the first aggregate load,
	 * source fold, snapshot settlement or timer publication; imports may register
	 * aggregates first. Failed bootstrap/reset blocks aggregate loads and output.
	 */
	aggregateGenerationStore?: AggregateGenerationStore | null;
	/**
	 * Wire-subscribe authorization (default `true`). realtime requires the
	 * adapter's strict policy, so a client's raw WebSocket `subscribe` frame is
	 * honored only when the server already authorized that topic for the
	 * connection through a stream RPC AND an application subscribe hook allows it
	 * (which runs the guard / access filter / tenant scoping, then subscribes
	 * the socket). This closes the bypass where a client subscribes directly to
	 * a topic it was never granted - a private room, another tenant's channel -
	 * and receives its fan-out. realtime's streams never send such raw
	 * frames (they attach server-managed topics without a wire subscribe). The
	 * client export that does is `onDerived`. Startup (`init`) fails closed
	 * when the adapter cannot confirm strict support, and `open`, `subscribe`,
	 * `subscribeBatch`, `message`, `createMessage` and `handleRpc` close an
	 * unarmed connection with code 1011. Set `false` only for a hybrid app
	 * that deliberately uses raw client-initiated adapter subscriptions and
	 * accepts responsibility for authorizing them another way. Behind an
	 * `upgrade` hook without a subscribe hook of the app, the adapter may
	 * require a grant by itself: set `websocket.authorizeWireSubscribe: false`
	 * in its options as well. @default true
	 */
	authorizeWireSubscribe?: boolean;
	/**
	 * Explicit worker platform capability contract validated once inside
	 * `realtime().init({ platform })` via `svelte-adapter-uws/platform-contract`.
	 * When omitted or `null`, `init` validates every worker member
	 * `svelte-realtime` consumes from its declared `svelte-adapter-uws` peer
	 * floor (satisfied by production uWS, Vite dev, and `createTestServer`).
	 * Pass `PLATFORM_CONTRACT` to require the complete production uWS surface,
	 * `TEST_PLATFORM_CONTRACT` for `createTestServer`, or an alternate adapter's
	 * declared `PlatformContract`. Every contract must declare `publish` and
	 * `send` as worker functions, plus `authorizeWireSubscribe` unless disabled
	 * and `authorizeDelivery` when configured. An invalid declaration throws
	 * `INVALID_PLATFORM_CONTRACT` at construction. An incomplete worker throws
	 * `PLATFORM_ACTIVATION_FAILED` at `init` before installing hooks.
	 */
	platformContract?: PlatformContract | null;
}

/** A retained, undeliverable outbound-webhook event. */
export interface DeadLetterRecord {
	/** Monotonic per-store record id. */
	id: string;
	/** The outbound-webhook registration path (used to replay it). */
	webhookId: string;
	/** The source topic whose publish triggered the webhook. */
	topic: string;
	/** The event name. */
	event: string;
	/** The original event payload (needed to replay). */
	data: unknown;
	/** Delivery attempts made (0 = a config / gate failure, never sent). */
	attempts: number;
	/** The redacted terminal error message. */
	error: string;
	/** Wall-clock ms when the delivery gave up. */
	failedAt: number;
	/** W3C context captured for a later replay. */
	traceContext?: OperationTraceContext | null;
	/**
	 * The capture key the record was added under, or null for an unkeyed add.
	 * The webhook capture uses the failed delivery's `idempotency-key` header
	 * value, so the queue keeps one record per delivery a receiver would accept
	 * once. A key is held only while its record is retained. The built-in store
	 * always sets it; a store that predates keys omits it.
	 */
	key?: string | null;
}

/** What a dead-letter capture hands to `DeadLetterStore.add`. */
export type DeadLetterCapture = Omit<DeadLetterRecord, 'id' | 'key'> & {
	/**
	 * Capture key, 1 to 256 characters, scoped to `webhookId` and the tenant
	 * scope of `topic`. While a record with this webhook, tenant scope and key
	 * is retained, an add returns that record's id without writing anything;
	 * the content of the repeat is not compared.
	 * Passed only to a store that declares `keyedAdd`. Omit or pass null for an
	 * unkeyed add.
	 */
	key?: string | null;
	/** Monotonic delivery start, read by the erasure tombstone and never stored. */
	startedAt?: number;
};

/** A bounded keyset read over retained dead-letter records. */
export interface DeadLetterPageOptions {
	/** Match this exact topic; omitted means all topics. */
	topic?: string;
	/** Candidate records to examine, 1 to 1000. Default 100. */
	limit?: number;
	/**
	 * Combined payload size one page may return, 1 to 67108864 bytes, charged
	 * as the UTF-8 length of each payload's JSON text. Default 1048576. The
	 * first record of a page is exempt, so a record larger than the budget is
	 * returned alone.
	 */
	maxBytes?: number;
	/** Opaque continuation from this store and topic. Omit or pass null to start. */
	after?: string | null;
}

export interface DeadLetterPage {
	/** Retained candidates in descending (failedAt, id) order. */
	records: DeadLetterRecord[];
	/** Continue even when records is empty; null means this traversal has ended. */
	next: string | null;
}

/** Storage interface for dead-lettered outbound-webhook events. */
export interface DeadLetterStore {
	/** Stores and purges shared webhook records by tenant-qualified participant key. */
	readonly sharedParticipantKeys?: boolean;
	/**
	 * True when `add` honors `key` as described on `DeadLetterCapture`. Only
	 * then does a capture pass a key and repeat a write whose outcome is
	 * unknown; any other store gets one unkeyed `add` per capture.
	 */
	readonly keyedAdd?: boolean;
	/**
	 * Retain an event. Resolves the record id, which is also the receipt for
	 * every repeat of a keyed add while the record is retained, or null when an
	 * erasure tombstone suppresses the capture. An asynchronous `add` must
	 * time out on its own: a write that never settles keeps its place among
	 * the 1000 dead-letter writes a process allows in flight until the process
	 * restarts.
	 */
	add(rec: DeadLetterCapture): string | null | Promise<string | null>;
	get(id: string): DeadLetterRecord | null | Promise<DeadLetterRecord | null>;
	remove(id: string): boolean | Promise<boolean>;
	count(filter?: { topic?: string }): number | Promise<number>;
	list(filter?: { topic?: string; limit?: number }): DeadLetterRecord[] | Promise<DeadLetterRecord[]>;
	/**
	 * Optional, idempotent preparation for indexed continuation and topic
	 * counts. The admin handler awaits preparation before its first page,
	 * sharing the work across requests for that store instance.
	 * An application may also await it at startup to prepare legacy data.
	 * Store read or preparation failures let the next valid admin read retry.
	 */
	ready?(): void | Promise<void>;
	/**
	 * Optional indexed continuation. Examines at most `limit` candidate records
	 * and returns at most `maxBytes` of payload (or one larger record), including
	 * when filtering by topic. Missing or expired candidates count against
	 * `limit`; an empty result may carry `next`. A cursor keeps the
	 * last examined key, so removal of that record does not lose older records.
	 * This is not a snapshot: inserts above the boundary appear on a fresh traversal.
	 * Malformed or wrong-store/topic cursors and invalid limits or byte budgets
	 * reject with a TypeError that carries `code: 'INVALID_REQUEST'`: the admin
	 * route answers that as a bad request with its message. Any other failure,
	 * a TypeError without the code included, fails the request. See
	 * docs/dead-letter-store.md.
	 * Stores without this method keep `list`; callers must not emulate continuation
	 * with offsets or an increasing list limit.
	 */
	page?(filter?: DeadLetterPageOptions): DeadLetterPage | Promise<DeadLetterPage>;
	summary(): DeadLetterSummary | Promise<DeadLetterSummary>;
	/**
	 * Right-to-erasure purge: drop every record whose capture-time userId
	 * stamp (the `forgetUserId` extractor) matches and whose topic lies in the
	 * tenant scope (`@t/<tenantId>/...` for a tenant, an untenanted topic for
	 * `null`), so an equal userId in another tenant survives. Records captured
	 * without an extractor carry no stamp and are not user-attributable. Optional so
	 * a minimal custom store still satisfies the interface; `live.forget`
	 * rejects FORGET_INCOMPLETE for an enabled store without it.
	 */
	purgeUser?(tenantId: string | null, userId: string): number | Promise<number>;
	clear(): void | Promise<void>;
}

export interface DeadLetterSummary {
	total: number;
	byTopic: Record<string, number>;
	oldest: number | null;
	newest: number | null;
}

/** The built-in store performs every operation synchronously. */
export interface MemoryDeadLetterStore extends DeadLetterStore {
	readonly keyedAdd: true;
	add(rec: DeadLetterCapture): string | null;
	get(id: string): DeadLetterRecord | null;
	remove(id: string): boolean;
	count(filter?: { topic?: string }): number;
	list(filter?: { topic?: string; limit?: number }): DeadLetterRecord[];
	page(filter?: DeadLetterPageOptions): DeadLetterPage;
	summary(): DeadLetterSummary;
	purgeUser(tenantId: string | null, userId: string): number;
	clear(): void;
}

/**
 * Create the default in-memory dead-letter store: a bounded, insertion-ordered
 * ring with an optional TTL. A cluster deployment substitutes a durable store
 * (Redis / Postgres) exposing the same interface.
 */
export function createDeadLetterStore(options?: {
	/** Events to keep; the oldest goes first. A positive integer, else it throws. Default 1000. */
	max?: number;
	/** Lifetime of an event in whole milliseconds, else it throws. 0 (the default) and `Infinity` set no limit. */
	ttlMs?: number;
	/**
	 * Right-to-erasure attribution: extracts the authoring userId from an
	 * event at capture time so `live.forget` can purge the forgotten user's
	 * dead-lettered events via `purgeUser`. The retained payload is
	 * app-defined, so without this the store cannot tell whose event a record
	 * holds and records are not user-purgeable. A finite number or bigint
	 * counts as its text, so `live.forget('42')` finds `42`. Null, undefined
	 * and an empty string mean no user. Any other value is reported once.
	 */
	forgetUserId?: (event: { topic: string; event: string; data: unknown }) => string | number | bigint | null | undefined;
	/** Required with forgetUserId for shared outbound events. Read the subject's
	 * server-stamped tenant from the event. Return null only for unscoped users. */
	forgetTenantId?: (event: { topic: string; event: string; data: unknown }) => string | null;
}): MemoryDeadLetterStore;

/**
 * Configure the outbound-webhook plane. `admission` gates first attempts per pinned
 * address and may be asynchronous. False (including a Redis integer zero) refuses. A throwing gate admits.
 * `deadLetter` retains refused and undeliverable events for replay.
 * `budget` rations retry amplification; `breaker` ejects a
 * persistently-failing endpoint (fast-fail to the DLQ, healing after a probe
 * succeeds), keyed by the webhook's registration id. Each takes `true` for the
 * built-in single-instance default, an instance for a cluster (a shared store /
 * budget / breaker), or `false`/`null` to disable (the default). Also wired from
 * `realtime({ webhooks })`.
 */
export function configureWebhooks(config?: {
	deadLetter?: boolean | DeadLetterStore | null;
	admission?: boolean | WebhookAdmission | null;
	budget?: boolean | RetryBudget | null;
	breaker?: boolean | WebhookBreaker | null;
}): void;

/** The configured dead-letter store, or `null` when capture is off. */
export function getDeadLetter(): DeadLetterStore | null;

/**
 * Replay dead-lettered outbound-webhook events. Re-attempts delivery for each
 * matching record via its original webhook (by id); a successful re-fire removes
 * the record. `dryRun` reports what would replay (and whether each webhook is
 * still registered) without sending or removing.
 *
 * One call handles the first `limit` records (default 100, at most 1000) in
 * the store's list order (the in-memory store lists newest first). Replayed
 * records leave the queue. Records with `failed`, `admission-denied` or
 * `webhook-unregistered` status stay in place. Stop when a call replays
 * nothing. Reach records behind them by passing their `ids`
 * (read them with `getDeadLetter().list({ topic, limit })`) or by raising
 * `limit`. `ids` names records explicitly (at most 1000); `limit` is
 * validated but not applied to an `ids` call. An out-of-range limit, a malformed or oversized id list, a bad
 * initiator, a `dryRun` that is not a boolean, a `topic` that is not a string,
 * an unknown option or an argument that is no plain object rejects with
 * `INVALID_REQUEST` and sends nothing. Each call emits a
 * `webhook.dead-letter.replayed` operational event carrying `initiator`
 * (default `'api'`) and its counts. When admission refuses a replay, the
 * event includes the `admissionDenied` count.
 */
export function replayDeadLetter(opts?: {
	topic?: string;
	/** Records to replay by id, at most 1000. An empty list replays nothing. */
	ids?: string[];
	dryRun?: boolean;
	/** Records to handle in this call, 1 to 1000. Default 100. Not applied when `ids` is given. */
	limit?: number;
	/** Who started the replay, for the operational event (a label such as a job name, at most 128 characters). Default 'api'. */
	initiator?: string;
}): Promise<{
	dryRun: boolean;
	total: number;
	replayed: number;
	removed: number;
	results: Array<{ id: string; ok: boolean; status: string; error?: string }>;
}>;

/** Immutable outcome captured after waiting for tracked work and before teardown. */
export interface ShutdownDrainResult {
	readonly drained: boolean;
	readonly timedOut: boolean;
	/** Handlers, effect calls, webhook deliveries and recomputes that had not finished. */
	readonly remaining: number;
	/** Time spent waiting for tracked work, excluding teardown handlers. */
	readonly elapsedMs: number;
}

/**
 * Shape returned by `realtime()`. Spread into `hooks.ws.js` exports.
 * `upgrade` is present only when the caller passed one in the config.
 */
export interface RealtimeHooks {
	/** Pass the adapter's original context through wrappers so binary commands can verify the mounted hook. */
	open(ws: WebSocket<RegisteredUser>, ctx: { platform: Platform; readonly message?: unknown }): void;
	close(ws: WebSocket<RegisteredUser>, ctx: { platform: Platform; subscriptions?: Set<string> | string[]; code?: number; leave?: boolean }): void;
	message(ws: WebSocket<RegisteredUser>, ctx: { data: ArrayBuffer; platform: Platform }): void | Promise<void>;
	/**
	 * Subscribe hook to export from `hooks.ws`. Refuses a topic of another
	 * tenant, and any tenant-scoped topic of an untenanted connection, with
	 * `'FORBIDDEN'`, then runs the `subscribe` / `subscribeBatch` gate from the
	 * config with the logical topic and `ctx.tenantId`. Required when configuring an application
	 * policy here or using an adapter without native prefix gates. Export init
	 * to install the native gate. Unverified scoped membership fails with
	 * `TENANT_GUARD_REQUIRED`.
	 */
	subscribe(ws: WebSocket<RegisteredUser>, topic: string, ctx: { platform: Platform }): Promise<boolean | string | void>;
	/**
	 * Batch form of `subscribe`, answering by wire topic. Present only when the
	 * config passes `subscribeBatch`, so an exported `subscribe` of your own is
	 * never shadowed by a batch hook you did not write.
	 */
	subscribeBatch?: (ws: WebSocket<RegisteredUser>, topics: string[], ctx: { platform: Platform }) => Promise<Record<string, boolean | string>>;
	unsubscribe: (ws: WebSocket<RegisteredUser>, topic: string, ctx: { platform: Platform }) => void;
	/** Await or return this hook when wrapping it. Bus activation can reject startup. */
	init(ctx: { platform: RoomPlatform }): void | Promise<void>;
	/**
	 * Graceful shutdown. The adapter calls this once on SIGTERM, before it
	 * closes the listen socket and flushes the open WebSockets. Drains
	 * in-flight RPC / SSR / cron work (rejecting new calls with `UNAVAILABLE`)
	 * up to the `onShutdown` drain budget, then runs registered `onShutdown`
	 * handlers in order. Returns the immutable pre-teardown drain outcome.
	 * Idempotent; zero-config (drains even with no handler).
	 */
	shutdown(ctx: { platform: Platform; deferDispose?: boolean }): Promise<ShutdownDrainResult>;
	/**
	 * Post-drain teardown for two-phase adapter shutdown. When
	 * `shutdown({ platform, deferDispose: true })` ran the drain only, call
	 * `dispose({ platform })` after WebSocket `1001` close hooks and HTTP
	 * drain finish to run platform teardowns and `onShutdown` handlers.
	 * Idempotent when standalone `shutdown(ctx)` already completed teardown.
	 */
	dispose(ctx: { platform: Platform }): Promise<ShutdownDrainResult>;
	upgrade?: (...args: any[]) => any;
	/**
	 * Admin / observability request handler (a Web `Request` -> `Response` router
	 * for `/__realtime/*`). Present only when the caller passed `admin` in the
	 * config. Fail-closed: every request runs the configured `requires` auth check
	 * before any data is gathered.
	 */
	admin?: (request: Request) => Promise<Response>;
}

/**
 * One-call setup that wires every framework seam from a single
 * declaration of cluster intent. Returns the standard adapter hook
 * set so `hooks.ws.js` is a one-import-one-destructure file.
 *
 * Single-replica:
 * ```js
 * import { realtime } from 'svelte-realtime/server';
 * export const { open, close, message, unsubscribe, init, shutdown } = realtime();
 * export async function upgrade({ cookies }) {
 *   const session = await validateSession(cookies.session_id);
 *   return session ? { id: session.userId } : false;
 * }
 * ```
 *
 * Cluster:
 * ```js
 * import { realtime } from 'svelte-realtime/server';
 * import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
 * import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
 * import { createLeader } from 'svelte-adapter-uws-extensions/redis/leader';
 * const redis = createRedisClient();
 * export const { open, close, message, unsubscribe, init, shutdown } = realtime({
 *   bus: createPubSubBus(redis),
 *   leader: createLeader(redis).isLeader,
 * });
 * export async function upgrade({ cookies }) {
 *   const session = await validateSession(cookies.session_id);
 *   return session ? { id: session.userId } : false;
 * }
 * ```
 *
 * The same handlers work in either mode. Return or await `init(ctx)` in
 * any wrapper so the adapter sees activation failures. The `shutdown`
 * hook deactivates the subscriber after the drain.
 */
export function realtime(config?: RealtimeConfig): RealtimeHooks;

/**
 * Register a teardown handler run during graceful shutdown, after in-flight
 * work has drained or exhausted its budget. Handlers run in registration order
 * and receive `{ platform, drain }`, with the immutable pre-teardown outcome. A throwing handler is
 * logged and ignored so one failure cannot abort the rest. Use this for
 * app-level teardown such as releasing a leader lease or flushing a buffer.
 * The factory handles the bus it activated.
 *
 * ```js
 * // src/hooks.ws.js
 * import { realtime, onShutdown } from 'svelte-realtime/server';
 * export const { open, close, message, unsubscribe, init, shutdown } = realtime({ bus, leader: leader.isLeader });
 * onShutdown(() => leader.stop(), { drainMs: 3000 });
 * ```
 *
 * `drainMs` is the budget for in-flight work before handlers run, including the
 * effect calls and webhook deliveries that it has started (the largest across
 * all registrations wins; default 5000ms). Keep it well under the
 * adapter's `SHUTDOWN_TIMEOUT` (default 30s), which is the hard cap.
 *
 * @returns an unregister function.
 */
export function onShutdown(
	handler: (ctx: { platform: Platform; drain: ShutdownDrainResult }) => void | Promise<void>,
	options?: { drainMs?: number }
): () => void;

/**
 * A structured, PII-free snapshot of the server's live dispatch state - counts
 * and code structure only (no user identifiers, no presence rosters). Returned
 * by {@link introspect}. The admin route (`/__realtime`) serves this behind a
 * mandatory auth gate; the primitive itself is usable standalone.
 */
export interface RealtimeIntrospection {
	/** True once a graceful shutdown drain has started. */
	shuttingDown: boolean;
	/** Server handlers currently settling (RPC / cron in flight). */
	inFlight: number;
	handlers: {
		/** Total registered live.X handlers. */
		total: number;
		/** Base-kind counts (mutually exclusive; `lazy` = not yet resolved). */
		byKind: { rpc: number; stream: number; channel: number; upload: number; binary: number; lazy: number } | null;
		/** Overlay-flag counts (a handler can carry several). */
		modifiers: { deprecated: number; rateLimited: number; idempotent: number; volatile: number } | null;
		/** Registered handler paths - only present when called with `{ handlers: true }`. */
		paths?: string[];
	};
	topics: {
		/** Topics with at least one subscriber. */
		active: number;
		/** Total subscriber count across all topics. */
		subscribers: number;
		/** Top 20 topics by subscriber count - only present when called with `{ topics: true }`. */
		top?: Array<{ topic: string; subscribers: number }>;
	};
	/**
	 * Transport-layer snapshot from the adapter platform (connection count,
	 * backpressure posture, protection level, payload cap, invariant counters).
	 * PII-free, always included when the adapter provides `platform.introspect`;
	 * `null` on older adapters or before `init({ platform })` ran.
	 */
	transport: {
		/** Installed package identities reported by the adapter; absent on older adapters. */
		versions?: {
			adapter: string | null;
			protocolRevision: number | null;
			/** Resolved package version; null when absent, 'unresolvable' when resolution or metadata fails. */
			realtime: string | null;
			/** Resolved package version; null when absent, 'unresolvable' when resolution or metadata fails. */
			extensions: string | null;
		};
		connections: number;
		closedWsAborts: number;
		protection: 'normal' | 'elevated' | 'siege';
		maxPayloadLength: number;
		pressure: {
			active: boolean;
			reason: string;
			value: number;
			subscriberRatio: number;
			publishRate: number;
			memoryMB: number;
		};
		assertions: Record<string, number>;
		diagnostics?: {
			retained: number;
			recent: Array<{
				diagnosticId: string;
				kind: 'state-divergence';
				observedAt: number;
				complete: boolean;
				affectedStreamCount: number;
				evidenceTruncated: boolean;
			}>;
		};
	} | null;
	/** Push registry sizes (unique users / sessions with a live connection). */
	push: { users: number; sessions: number };
	cron: { jobs: number; running?: number; schedulerActive?: boolean; secondResolution?: boolean };
	reactive: { derived: number; effect: number; aggregate: number; watchedTopics: number };
	capacity: { rateLimitBuckets: number; throttles: number; debounces: number; presenceRefs: number; lazyQueue: number };
	/** Configured tenants. */
	tenants: number;
	/** Whether Prometheus metrics are wired (`live.metrics(...)`). */
	metrics: boolean;
	/** Whether admission control is configured (`live.admission(...)`). */
	admission: boolean;
}

/**
 * Snapshot the server's live dispatch state for admin / observability - a pure,
 * PII-free read over the in-memory registries (counts + code structure, never
 * user identifiers). By default paths and topic names are omitted (counts only);
 * opt into them with `{ handlers: true }` (registered paths) and `{ topics: true }`
 * (the top 20 topics by subscriber count). Useful standalone; the `/__realtime`
 * admin route serves it behind a mandatory auth gate.
 */
export function introspect(options?: { handlers?: boolean; topics?: boolean }): RealtimeIntrospection;

/** Current assertion counts keyed by stable assertion category. */
export function getAssertionCounters(): Map<string, number>;

/**
 * Marks a platform wrapper whose own `publish` stores replay events. Realtime
 * then stores nothing itself and sends every event of `ctx.publish`,
 * `ctx.batch` and `ctx.publishBatched` through that `publish`, one by one.
 */
export const WRAPPED_FOR_REPLAY: unique symbol;
