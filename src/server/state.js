// @ts-check

// Cross-section mutable server state, kept in one module instance so the modules
// server.js is split into all read and write the same values.
//
// Two mechanisms, chosen by binding kind:
//   - Maps / Sets / Arrays are exported as live `const` bindings. They are only
//     ever mutated in place (.set / .delete / .push / .length = 0), never
//     reassigned, so every importing module observes the same mutations through
//     the shared binding.
//   - Reassignable scalars live as properties on the exported `state` holder. An
//     ESM import binding is read-only at the consumer, but a property of an
//     imported const object can be read AND written from any module, so
//     `state.x = v` works across the split where a bare `export let` would not.

/* -------------------------------------------------------------------------- *
 * Shared collections (mutated in place; never reassigned)                     *
 * -------------------------------------------------------------------------- */

/** @type {Map<string, Function>} */
export const registry = new Map();

/** @type {Map<string, Function>} */
export const guards = new Map();

/** @typedef {{ topic: string, complete: (() => void) | null, promise: Promise<void> | null, next: PendingSubscribeHook | null }} PendingSubscribeHook */
/** @type {WeakMap<object, PendingSubscribeHook>} */
export const _pendingSubscribeHooks = new WeakMap();

/**
 * Sockets whose close path has already run (excluding `_cleanupTestConnection`).
 * Shared across stream subscribe, push open, smooth sync/command, and document
 * sync so an in-flight handler awoken after close bails out instead of
 * registering state no future close can ever release.
 * @type {WeakSet<object>}
 */
export const _closedWs = new WeakSet();

/**
 * Per-topic set of WebSockets currently holding at least one realtime
 * stream subscription. Maintained as the source of truth for the
 * `remainingSubscribers` argument the realtime layer passes to
 * `__onUnsubscribe(ctx, topic, remainingSubscribers)` - apps use this
 * to decide "should I tear down the upstream feed?" once the count
 * hits zero. Distinct from the adapter's own ws.isSubscribed bookkeeping
 * because it tracks realtime-stream subscriptions specifically (not
 * arbitrary `on(topic)` topic listeners).
 * @type {Map<string, Set<object>>}
 */
export const _topicWsCounts = new Map();

/**
 * Per-topic staleness watchdog. When a stream is configured with
 * `staleAfterMs`, the realtime layer arms a timer on first subscribe
 * for the topic. Every publish to the topic resets the timer (a
 * publish proves the topic is live). When the timer fires, the
 * realtime layer re-runs the stream's loader and broadcasts the new
 * data as a `refreshed` event; the client merges it as a full-state
 * replacement across every merge strategy.
 *
 * Captured ctx, args, fn, and platform reference are taken from the
 * FIRST subscriber for the topic. Subsequent subscribers do not
 * replace these (any subscriber's ctx works for a shared loader call
 * since the topic identifies the data scope). When the topic's
 * subscriber count drops to zero the watchdog clears; a new subscriber
 * after that captures a fresh ctx.
 *
 * @type {Map<string, {
 *   timerId: ReturnType<typeof setTimeout>,
 *   staleAfterMs: number,
 *   fn: Function,
 *   ctx: any,
 *   args: any[],
 *   platform: any,
 *   onError: Function | null,
 *   reloading: boolean
 * }>}
 */
export const _topicStaleWatch = new Map();

/** @type {Map<string, { timerId: ReturnType<typeof setTimeout>, sawEvent: boolean }>} */
export const _silentTopicWatch = new Map();

/**
 * Per-topic coalesce registry. When a stream registered with `coalesceBy`
 * is subscribed, its topic is recorded here along with the live set of
 * subscriber sockets. The publish helper uses this to decide between
 * `platform.publish` (default broadcast) and per-socket
 * `platform.sendCoalesced` fan-out.
 *
 * Hot-path cost on the default (no-coalesce) branch: one Map.get on an
 * almost-always-empty map. See bench/publish.mjs for numbers.
 *
 * @type {Map<string, { coalesceBy: Function, onError: Function | null, ws: Set<any> }>}
 */
export const _topicCoalesce = new Map();

/** Declaration metadata survives the last local subscriber. */
export const _declaredCoalesce = new Map();
/** Literal-prefix factory patterns used when a wire topic has no local owner. */
export const _declaredCoalescePattern = new Map();

/**
 * Per-topic transform registry. When a stream registered with `transform`
 * is subscribed, its topic is recorded here. The publish helper applies
 * the transform once per publish, BEFORE platform.publish (or the
 * sendCoalesced fan-out), so subscribers see the projected wire shape.
 *
 * Refcounted by ws-topic contributions - evicted when the last
 * subscriber leaves so HMR-changed stream definitions can re-register.
 *
 * The active topic points to the declaring route so an opaque family can
 * resolve the current transform and observer across a development reload.
 *
 * @type {Map<string, { route: string, refcount: number }>}
 */
export const _topicTransform = new Map();

// Publication must resolve the projection on every worker, before relay and
// replay. Active wire topics still cover locally resolved opaque factories.
export const _declaredTransform = new Map();
export const _declaredTransformPatterns = new Set();
export const _otherTransformOwners = new Set();
export const _transformMatches = new Map();

/**
 * Per-topic PII redaction registry. When a stream registered with `piiRedact`
 * (or `guard({ piiRedact })`) is subscribed, its topic is recorded here. The
 * publish helper applies the redactor to the wire data immediately AFTER
 * `transform`, before the replay buffer and the fan-out, so redaction is
 * uniform across every subscriber and PII never rests in the replay store.
 *
 * Refcounted by ws-topic contributions, mirroring the transform registry. The
 * `onError` observer (first subscriber-for-topic wins, same rule as transform)
 * receives a throwing redactor; the publish is dropped fail-closed so raw data
 * is never broadcast.
 *
 * @type {Map<string, { redact: Function, onError: Function | null, refcount: number }>}
 */
export const _topicRedact = new Map();

/**
 * Persistent exact-topic PII redaction registry. Static string topics are
 * recorded at declaration and bounded dynamic fallback topics at admission.
 * A `replay: true` + `piiRedact` topic can be
 * published to (cron tick, top-level `publish()`, reactive recompute, an RPC
 * write) while NO client is subscribed on this instance, and the buffer write
 * must still be redacted or raw PII rests in the replay store and relays across
 * the cluster. The subscriber-refcounted `_topicRedact` cannot cover that
 * window; this map does (the redactor is built once at declaration). Every
 * publish chokepoint resolves `_topicRedact.get(topic) || _declaredRedact.get(topic)`.
 *
 * @type {Map<string, { redact: Function, onError: Function | null }>}
 */
export const _declaredRedact = new Map();

/**
 * Declaration-scoped PII redaction registry for DYNAMIC (factory) topics,
 * keyed by the derived topic PATTERN. Mirrors `_declaredRedact` but matches a
 * resolved wire topic by pattern rather than by exact string, and is populated
 * at declaration time from the factory's derived pattern (`chat/{arg0}`) - never
 * refcount-evicted.
 *
 * This closes the cluster-transient dynamic-topic residual: an instance
 * publishing to a resolved dynamic topic it never locally subscribed to has no
 * exact `_topicRedact`/`_declaredRedact` entry, so a raw frame would reach the
 * buffer and relay across the cluster. The redactor is UNIFORM per stream, so
 * matching the resolved topic against the declaration pattern recovers it on the
 * publishing instance - redaction stays send-side, before the wire, needing no
 * cross-instance relay protocol. Only patterns with a leading literal PREFIX
 * register (a variable-first topic like `{arg0}:{arg1}` is skipped, since its
 * `^.+:.+$` matcher would redact unrelated streams app-wide), and each
 * placeholder matches ONE `/`- or `:`-delimited segment (`[^/:]+`).
 *
 * An explicitly declared static stream/channel topic takes precedence over a
 * factory pattern. Other matching topics enforce the factory redactor, including
 * fail-closed errors. Distinct dynamic streams need distinct topic shapes;
 * singleton siblings declare string topics to establish their ownership.
 *
 * @type {Map<string, { regex: RegExp, prefix: string, redact: Function, onError: Function | null, shared?: boolean }>}
 */
export const _declaredRedactPattern = new Map();

/**
 * Ownership index for the dynamic-topic redactor scan: the set of every STATIC
 * (string) topic any `live.stream` / `live.channel` declared, regardless of
 * whether it has piiRedact. `_matchRedactPattern` consults it so a factory
 * pattern (`chat/{arg0}` -> `^chat/[^/:]+$`) never claims a topic another stream
 * declared explicitly as a string - a co-located static `chat/typing` typing
 * indicator keeps its own redaction contract (or none) instead of being
 * field-stripped or fail-closed-dropped by the neighbouring factory's redactor.
 * Populated at declaration; cleared with the redact registry and on full reset,
 * so its lifecycle mirrors the stream registry it indexes.
 *
 * Only STRING topics are indexed: a topic factory is deliberately never invoked
 * at declaration (the framework calls it only at subscribe, with validated args),
 * so a co-located sibling written as a rare constant-returning factory
 * (`(ctx) => 'chat/typing'`) is subject to a matching factory redactor. Declare a
 * co-located singleton topic as a string to establish ownership.
 *
 * @type {Set<string>}
 */
export const _declaredStreamTopic = new Set();

/**
 * Per-topic volatile registry. When a stream registered with `volatile: true`
 * is subscribed, its topic is recorded here. The publish helper translates
 * `volatile` topics + per-call `options.volatile === true` into the adapter's
 * `seq: false` per-event option, so seq stamping is skipped for these
 * messages - a reconnect carrying `lastSeenSeq` won't try to backfill them.
 *
 * Wire-level "drop on backpressure" behavior is the adapter's job:
 * platform.publish / platform.publishBatched / platform.send all skip a
 * subscriber whose outbound buffer is over the configured maxBackpressure
 * threshold (default 64 KB). This registry only governs seq stamping and
 * intent declaration on the realtime side.
 *
 * Refcounted by ws-topic contributions, mirroring the transform registry.
 * @type {Map<string, { refcount: number }>}
 */
export const _topicVolatile = new Map();

/**
 * Invalidation registry keyed by tenant scope and pattern. All patterns
 * for a stream and resolved topic share one watcher, its current subscriber
 * bindings and at most one pending reload.
 *
 * @typedef {{
 *   topic: string,
 *   fn: any,
 *   bindings: Map<any, Map<any, { ctx: any, args: any[], platform: any, fn: any }>>,
 *   token: symbol,
 *   reloading: boolean,
 *   pending: symbol[] | null,
 *   retryTimer: any,
 *   retries: number
 * }} InvalidationWatcher
 */
/** @type {Map<string, { match: (topic: string) => boolean, prefix: string, prefixOnly: boolean, watchers: InvalidationWatcher[] }>} */
export const _topicInvalidationWatch = new Map();

/** @type {WeakMap<any, { publish: Function, publishThrottled: Function, publishDebounced: Function, throttle: Function, debounce: Function, signal: Function, batch: Function, shed: Function, skip: Function }>} */
export const _ctxHelpersCache = new WeakMap();

/** @typedef {{ prev: number, curr: number, windowStart: number, windowMs: number, points?: number, guest: boolean, tenant: string | null, connectionKeys?: Set<string>, key?: string, slot?: number }} RateLimitBucket */
/** @type {Map<string, RateLimitBucket>} */
export const _rateLimits = new Map();

/** @type {Map<string, { schedule: any[], fn: Function, topic: string, lastSlot: number, recentWallKeys?: Map<string, number> }>} */
export const cronRegistry = new Map();

/** @type {Map<string, { id: string, sources: string[], fn: Function, topic: string, debounce: number, timer: ReturnType<typeof setTimeout> | null }>} */
export const derivedRegistry = new Map();

/** @type {Map<string, { id: string, sources: string[], fn: Function, debounce: number, timer: ReturnType<typeof setTimeout> | null }>} */
export const effectRegistry = new Map();

/** @type {Map<string, { id: string, sources: string[], config: any, _declaration?: any }>} path -> outbound webhook entry */
export const webhookOutRegistry = new Map();

/** @type {Map<string, { source: string, reducers: any, topic: string, state: any, snapshot: Function | null, debounce: number, timer: ReturnType<typeof setTimeout> | null }>} */
export const aggregateRegistry = new Map();

/** @type {Map<string, any>} Topic-keyed lookup for aggregates */
export const _aggregateByTopic = new Map();

/**
 * Queue of deferred registrations for cron/derived/effect/aggregate/room-actions.
 * Populated when lazy loaders are passed to __registerCron, __registerDerived, etc.
 * Resolved via _resolveAllLazy() on the first RPC call, cron tick or, with an
 * effect, webhook, aggregate or derived stream among them, published event.
 * @type {Array<{ type: string, path: string, loader: Function, middleware?: boolean }>}
 */
export const _lazyQueue = [];

/**
 * The queued or loading registrations that watch topics. While there are any,
 * a publish cannot know whether somebody watches its topic.
 * @type {Set<{ type: string, path: string, loader: Function }>}
 */
export const _lazyWatchers = new Set();

/** Topic-local roster order mirrors the global eviction map. Refs share in-place changes.
 * @type {Map<string, Map<string, { data: any }>>} */
export const _presenceByTopic = new Map();

/**
 * Per topic+userId presence tracking.
 *  - `count`: number of active subscriptions for this user in this room.
 *  - `timer`: pending grace-period leave (or null).
 *  - `data`: the user-supplied presence payload (`presenceFn(ctx)` result),
 *    held so the presence stream's init can reconstruct the roster from
 *    in-memory state when `platform.redis` isn't set. Memory: bounded by `MAX_PRESENCE_REF`; entries
 *    are dropped on the grace-timer expiry or under cap eviction.
 *  - `platform`: the room's storage and publication handle for later erasure.
 *  - `cursors`: whether departure also removes the identity's cursor sample.
 *  - `joining`: while the member's join is being published, a promise that
 *    settles once it is out; null after.
 *  - `gone`: set when the entry leaves the map, by whichever path removes it,
 *    so a cached membership answer (room.js) knows it is stale without a
 *    lookup. Re-inserting the same entry clears it.
 *  - `leaving` / `erasure`: departed refs retain only cleanup ownership until
 *    release settles or strict erasure confirms; their data is scrubbed.
 * @type {Map<string, { count: number, timer: ReturnType<typeof setTimeout> | null, data: any, platform?: any, cursors?: boolean, cursorKey?: string | null, cursorTopic?: string | null, cursorPublisher?: boolean, joining?: Promise<void> | null, gone?: boolean, leaving?: Promise<void>, retire?: (() => Promise<void>) | null, erasure?: { presenceDone: boolean, ownerDone: boolean, ownerUnconfirmed: boolean | 'delivery', pending: Promise<void> | null } }> & { cursorPublisherCount: number }}
 */
export const _presenceRef = new (class PresenceRefs extends Map {
	cursorPublisherCount = 0;
	set(key, ref) {
		const prev = super.get(key);
		if (prev && prev !== ref) {
			prev.gone = true;
			if (prev.cursorPublisher) this.cursorPublisherCount--;
		}
		if (ref && ref !== prev && ref.cursorPublisher) this.cursorPublisherCount++;
		if (ref) ref.gone = false;
		// The first NUL separates the room from an opaque identity. A
		// leading NUL is reserved for cursor-only control entries.
		const sep = key.indexOf('\0');
		if (sep > 0) {
			const topic = key.slice(0, sep);
			let roster = _presenceByTopic.get(topic);
			if (!roster) _presenceByTopic.set(topic, roster = new Map());
			roster.set(key.slice(sep + 1), ref);
		}
		return super.set(key, ref);
	}
	delete(key) {
		const ref = super.get(key);
		if (ref) {
			ref.gone = true;
			if (ref.cursorPublisher) this.cursorPublisherCount--;
			const sep = key.indexOf('\0');
			if (sep > 0) {
				const topic = key.slice(0, sep);
				const roster = _presenceByTopic.get(topic);
				if (roster && roster.delete(key.slice(sep + 1)) && !roster.size) _presenceByTopic.delete(topic);
			}
		}
		return super.delete(key);
	}
	clear() {
		for (const ref of super.values()) if (ref) ref.gone = true;
		this.cursorPublisherCount = 0;
		_presenceByTopic.clear();
		super.clear();
	}
})();

/** @type {Map<Function, object>} O(1) lookup from fn reference to dynamic derived registry entry */
export const _dynamicDerivedByFn = new Map();

/**
 * Derived streams with dynamic sources that had open views at the last
 * development reload, by path. Their next registration takes the views over.
 * @type {Map<string, any>}
 */
export const _openDerived = new Map();

/** @type {Map<string, Set<any>>} Source topic -> derived entries that watch it */
export const _derivedBySource = new Map();

/** @type {Map<string, Set<any>>} Source topic -> effect entries that watch it */
export const _effectBySource = new Map();

/** @type {Map<string, Set<any>>} Source topic -> outbound-webhook entries that watch it */
export const _webhookOutBySource = new Map();

/** @type {Map<string, any>} Webhook registration path (id) -> the same entry object, for dead-letter replay lookup */
export const _webhookOutById = new Map();

/** @type {Map<string, Set<any>>} Source topic -> aggregate entries that watch it */
export const _aggregateBySource = new Map();

/** @type {Set<string>} All source topics watched by derived/effect/aggregate for fast bail-out */
export const _watchedTopics = new Set();

/* -------------------------------------------------------------------------- *
 * Reassignable cross-section scalars (holder properties)                      *
 * -------------------------------------------------------------------------- */

export const state = {
	/** Revision of the handler and guard registrations used by in-flight calls. */
	registrationRevision: 0,
	/**
	 * Global handler for server-side errors (cron, effects, derived, webhook
	 * delivery, dispatch). Set via onError(); null until configured.
	 * @type {import('../server.d.ts').ServerErrorHandler | null}
	 */
	serverErrorHandler: null,

	/**
	 * The server's protocol/contract version, an opaque integer the app bumps
	 * only on a BREAKING wire/contract change. Set via `realtime({ protocolVersion })`;
	 * `undefined` (default) leaves the protocol-compat signal off entirely. When set,
	 * a connecting client that advertises a lower version (an older, incompatible
	 * bundle running against a newer server) is sent a one-shot `protocol-stale`
	 * notice so it can prompt a reload. See `_protocolGate` in dispatch.js.
	 * @type {number | undefined}
	 */
	serverProtocolVersion: undefined,

	/**
	 * Range policy for coordinated rollout/rollback containment. Undefined keeps
	 * the legacy one-way notice semantics of numeric `protocolVersion`.
	 * @type {{ current: number, minimum: number, onMismatch: 'notify' | 'reject' } | undefined}
	 */
	serverProtocolPolicy: undefined,

	/**
	 * `realtime({ maskNotFound: true })`: answer a wire RPC to an unknown path
	 * exactly as a guard denial would answer the same caller, so probing
	 * cannot separate "exists but forbidden" from "does not exist". Enabled by
	 * default; apps may explicitly opt out for NOT_FOUND. The RPC metric keeps
	 * recording NOT_FOUND either way - only the wire reply masks.
	 * @type {boolean}
	 */
	maskNotFound: true,

	/**
	 * Wire-subscribe authorization. When true (the default), realtime arms the
	 * adapter's `platform.authorizeWireSubscribe()` at platform capture, so a
	 * client's raw WebSocket `subscribe` frame is honored only for a topic the
	 * server already authorized for that connection through a stream RPC (which
	 * runs the guard / access filter / tenant scoping and then
	 * `platform.subscribe`). This closes the bypass where a client subscribes
	 * directly to a topic it was never granted - a private room, another
	 * tenant's channel - and receives its fan-out. realtime's streams
	 * never send such raw frames (they attach server-managed topics without a
	 * wire subscribe). The client export that does is `onDerived`. Set
	 * `realtime({ authorizeWireSubscribe: false })` only for a hybrid app that
	 * deliberately uses raw client-initiated adapter subscriptions and gates
	 * them another way. The adapter's own `websocket.authorizeWireSubscribe`
	 * is a second switch. @type {boolean}
	 */
	authorizeWireSubscribe: true,

	/**
	 * Operator secret keying the keyed statistical noise seed
	 * (`live.aggregate({ privacy })` with a `perturb` / `hybrid` strategy). Set via
	 * `realtime({ privacySecret })`; shared by every cluster replica so all of
	 * them draw identical noise for the same window. `null` (default) leaves
	 * noise strategies refusing to publish (a keyless seed would be
	 * attacker-recomputable - the "noise" could simply be subtracted).
	 * k-anonymity-only (`suppress`) aggregates do not need it.
	 * @type {string | null}
	 */
	privacySecret: null,

	/**
	 * Process-wide cluster bus. Single source of truth consulted by every
	 * publish surface in the framework (RPC `ctx.publish`, cron tick,
	 * reactive watchers' publish wrap, top-level `publish()` helper). When
	 * set, outbound publishes relay to other cluster instances via
	 * `bus.wrap(platform).publish`; inbound relays from other instances
	 * arrive through the bus's own subscriber and are broadcast on this
	 * instance via the wrapped surrogate's `publish`.
	 *
	 * Written by `setBus(bus)`, `configureCron({ bus })`, and the
	 * `realtime({ bus })` factory. Read via `getBus()` and consulted at
	 * publish-time by every framework seam so a single declaration of
	 * deployment intent covers all of them. Without a bus, every seam
	 * publishes locally (the single-replica default).
	 *
	 * Composition discipline: `bus.wrap(...)` is applied at publish time
	 * over a snapshot of the raw adapter publish (the "surrogate"). The
	 * reactive seam mutates `platform.publish` to a `derivedPublish` that
	 * routes through the wrapped surrogate when a bus is configured, so
	 * the same publish call fires reactive watchers AND relays to the
	 * cluster in one step. Inbound relays from other instances arrive via
	 * the wrapped surrogate's publish (which runs the local broadcast + the
	 * watcher fan-out without re-relaying), so derived / effect /
	 * aggregate handlers on receiving instances see the cross-cluster
	 * stream the same way they see local publishes.
	 *
	 * @type {{ wrap: (platform: any) => any, resolvePublishData?: (data: unknown) => unknown } | null}
	 */
	bus: null,

	/**
	 * Process-wide cron election gate. A configured gate runs each tick only on
	 * the elected worker. The default lets each worker run its own schedule.
	 * @type {(() => boolean) | null}
	 */
	cronLeader: null,
	/** Alarm recovery and firing consult this optional election gate. @type {(() => boolean) | null} */
	alarmLeader: null,

	/**
	 * Mirror of `state.bus` for the cron tick: the bus setter writes both in
	 * lockstep so the cron path reads the canonical bus directly. Always equal
	 * to `state.bus`. Treat as read-only.
	 * @type {{ wrap: (platform: any) => any } | null}
	 */
	cronBus: null,

	/**
	 * Monotonic counter bumped on every bus swap. Used by per-platform
	 * `bus.wrap(...)` caches to detect "the bus changed under me, re-wrap"
	 * without holding a strong reference to the old bus.
	 * @type {number}
	 */
	busEpoch: 0,

	/** @type {import('svelte-adapter-uws').Platform | null} */
	cronPlatform: null,

	/** @type {any} Dead-letter store for undeliverable outbound webhooks (null = capture off). */
	webhookDeadLetter: null,

	/** @type {import('svelte-adapter-uws/plugins/webhooks').WebhookAdmission | null} First-attempt webhook admission. */
	webhookAdmission: null,

	/** @type {any} Retry budget for outbound webhooks (null = unrationed). */
	webhookBudget: null,

	/** @type {any} Endpoint-ejection breaker for outbound webhooks (null = no ejection). */
	webhookBreaker: null,

	/** @type {import('svelte-adapter-uws').Platform | null} Captured platform for dynamic derived recomputation */
	derivedPlatform: null,

	/** @type {boolean} Whether _activateDerived has been called at least once. */
	activateDerivedCalled: false,

	/** @type {boolean} Whether the missing-_activateDerived warning has already fired (one-shot). */
	warnedActivateDerived: false,

	/** @type {boolean} One-shot dedup for the "createMessage({ platform: callback }) is redundant" dev-warn. */
	manualPlatformCallbackWarnFired: false,

	/** @type {{ rpcCount?: any, rpcDuration?: any, rpcErrors?: any, rpcOverloaded?: any, rpcInflight?: any, rpcQueued?: any, streamGauge?: any, cronCount?: any, cronErrors?: any, assertions?: any, lockWaiters?: any, lockEvents?: any, idempotencyCapacity?: any, docPeerRefusals?: any, docRefusals?: any, uploadLimits?: any } | null} */
	metricsInstruments: null,
	lockWaiterCount: 0,

	/** @type {{ classes: Record<string, string[] | ((snapshot: any) => boolean)> } | null} */
	admissionConfig: null,

	/** @type {((ws: any) => string | null | undefined) | null} */
	pushIdentify: null,

	/** @type {((ws: any) => string | null | undefined) | null} */
	pushSessionIdentify: null,

	/**
	 * One-shot flag for the MAX_PRESENCE_REF saturation warning. Reset by
	 * `_resetCapsForTest`.
	 * @type {boolean}
	 */
	presenceRefWarnFired: false,

	/**
	 * Aggregate cap (bytes) across all in-flight upload buffers before the
	 * handler resolves. Mutable so `_setCapsForTest` can lower it; restored by
	 * `_resetCapsForTest`.
	 * @type {number}
	 */
	UPLOAD_PENDING_MAX_AGGREGATE: 64 * 1024 * 1024,

	/**
	 * Running total of bytes buffered across all pre-resolution uploads. Reset
	 * to 0 by `_resetCapsForTest`.
	 * @type {number}
	 */
	pendingUploadBytes: 0,

	/**
	 * Set once any live.upload() endpoint is declared. Until then RPC
	 * responses skip the upload frame-cap announcement entirely.
	 * @type {boolean}
	 */
	uploadEndpoints: false,

	// The five cap shadows below are placeholders: server.js seeds them at
	// module-init from the public cap constants (MAX_PUSH_REGISTRY etc.) so the
	// canonical default lives in exactly one place. Tests lower them via
	// `_setCapsForTest` and restore via `_resetCapsForTest`.

	/** @type {number} */
	maxPushRegistry: 10_000_000,

	/** @type {number} */
	topicWsCountsWarnThreshold: 1_000_000,

	/** @type {number} */
	silentTopicWarnDedupMax: 1_000_000,

	/** @type {number} */
	publishRateWarnDedupMax: 1_000_000,

	/** @type {number} */
	maxPresenceRef: 1_000_000
};
