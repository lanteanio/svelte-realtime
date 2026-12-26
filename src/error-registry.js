// @ts-check

/**
 * @typedef {object} RealtimeErrorDefinition
 * @property {string} id Stable, searchable documentation identifier.
 * @property {string | null} code Runtime error code, or null for build diagnostics.
 * @property {string} event Stable name for the runtime event.
 * @property {string} messagePrefix Exact prefix emitted by the runtime.
 * @property {string} cause
 * @property {string} consequence
 * @property {string} automaticRecovery
 * @property {string} nextAction
 * @property {ReadonlyArray<string>} sources Repository-relative owning source files.
 * @property {string} anchor Documentation anchor.
 * @property {string} help Package-local help route.
 * @property {string} [link] Direct link to more specific guidance.
 */

export const ALARM_STORE_MIN_EXTENSIONS_VERSION = '0.6.0-next.65';

export const REALTIME_ERROR_IDS = Object.freeze({
	REACTIVE_CHAIN_STOPPED: 'REALTIME-ERR-REACTIVE-CHAIN-STOPPED',
	AGGREGATE_GENERATION_STORE: 'REALTIME-ERR-AGGREGATE-GENERATION-STORE',
	ALARM_STORE_CONTRACT: 'REALTIME-ERR-ALARM-STORE-CONTRACT',
	BREAKER_AROUND_SCOPED: 'REALTIME-ERR-BREAKER-AROUND-SCOPED',
	INVALID_USER_ID: 'REALTIME-ERR-INVALID-USER-ID',
	LIVE_RESOLVE: 'REALTIME-ERR-LIVE-RESOLVE',
	UPLOAD_START_LIMIT: 'REALTIME-ERR-UPLOAD-START-LIMIT',
	UPLOAD_MAX_SIZE: 'REALTIME-ERR-UPLOAD-MAX-SIZE',
	ROOM_HISTORY_CAPTURE: 'REALTIME-ERR-ROOM-HISTORY-CAPTURE',
	DOC_PERSIST: 'REALTIME-ERR-DOC-PERSIST',
	LAZY_REGISTRATION: 'REALTIME-ERR-LAZY-REGISTRATION',
	ADAPTER_VERSION_SKEW: 'REALTIME-ERR-ADAPTER-VERSION-SKEW',
	SMOOTH_CUSTOM_SHOT_CONFIG: 'REALTIME-ERR-SMOOTH-CUSTOM-SHOT-CONFIG',
	DEPLOYMENT_CAPABILITY: 'REALTIME-ERR-DEPLOYMENT-CAPABILITY',
	SMOOTH_LEASE_ANSWER: 'REALTIME-ERR-SMOOTH-LEASE-ANSWER',
	SMOOTH_DRAIN: 'REALTIME-ERR-SMOOTH-DRAIN',
	TOPIC_FACTORY_CTX: 'REALTIME-ERR-TOPIC-FACTORY-CTX',
	STORE_CALLED: 'REALTIME-ERR-STORE-CALLED',
	NESTED_STREAM_LOADER: 'REALTIME-ERR-NESTED-STREAM-LOADER',
	GATE_REQUIRES_STREAM: 'REALTIME-ERR-GATE-REQUIRES-STREAM',
	SCOPED_BELOW_WRAPPER: 'REALTIME-ERR-SCOPED-BELOW-WRAPPER',
	STREAM_RPC_WRAPPER_ORDER: 'REALTIME-ERR-STREAM-RPC-WRAPPER-ORDER'
});

/** @type {ReadonlyArray<Readonly<RealtimeErrorDefinition>>} */
export const REALTIME_ERROR_REGISTRY = Object.freeze([
	Object.freeze({
		id: REALTIME_ERROR_IDS.REACTIVE_CHAIN_STOPPED,
		code: null,
		event: 'reactive.chain.stopped',
		messagePrefix: '[svelte-realtime] A chain of reactive handlers exceeded nine hops.',
		cause: 'An effect, derived stream or aggregate triggered a tenth round of handlers in one process. A cycle or a long pipeline can reach this limit.',
		consequence: 'The publish went through. Its watchers did not run.',
		automaticRecovery: 'An independent publish starts a new chain.',
		nextAction: 'Check the source topics for a cycle. Shorten long chains or use a separate job to continue work after the handler has settled. See [effects](effects.md#chained-publishes).',
		sources: Object.freeze(['src/server/reactive.js']),
		anchor: 'realtime-err-reactive-chain-stopped',
		help: 'docs/errors.md#realtime-err-reactive-chain-stopped'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.DEPLOYMENT_CAPABILITY,
		code: null,
		event: 'deployment.capability.missing',
		messagePrefix: '[svelte-realtime] Required server capability is unavailable.',
		cause: 'A framework operation needs an adapter plugin, authority or coordinator method, an active server platform, or a store that several workers share. The message names the missing capability and the reason field identifies the configuration.',
		consequence: 'The operation fails with its existing typed response (INTERNAL_ERROR, UNAVAILABLE for clustered document validation without admissionStore, or VALIDATION for live.push({ topic }) without requestTopic; fire-and-forget live.notify({ topic }) resolves without delivering). A room with owner: true on several I/O workers without platform.redis has no host, and its ownerOnly actions answer FORBIDDEN. A live.lock without the lock option on several workers answers UNAVAILABLE. The server reports each configuration reason once per loaded runtime.',
		automaticRecovery: 'The operation can succeed after the required capability is installed or initialized. Restart the server to load a replacement dependency or authority factory.',
		nextAction: 'Clustered document validation requires admissionStore instead of persist. For a room host on several workers, set platform.redis. For live.lock on several workers, pass the lock option. For other capabilities, follow the message to install the supported adapter or coordinator, or to initialize the server platform before publishing or pushing.',
		sources: Object.freeze(['src/server/deployment-error.js']),
		anchor: 'realtime-err-deployment-capability',
		help: 'docs/errors.md#realtime-err-deployment-capability'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.AGGREGATE_GENERATION_STORE,
		code: null,
		event: 'aggregate.generation.store-required',
		messagePrefix: '[svelte-realtime] Clustered reset aggregates require a shared aggregateGenerationStore.',
		cause: 'A reset aggregate was registered with multiple adapter workers, an explicit cluster bus, a leader gate or a cluster coordinator.',
		consequence: 'The reset aggregate cannot serve or publish using a worker-local generation in this deployment.',
		automaticRecovery: 'Configure the shared store before aggregate use and retry startup.',
		nextAction: 'Configure realtime({ aggregateGenerationStore: store }) on every worker and share the store namespace and backing data. Follow the [aggregate generation guide](aggregate-generations.md).',
		sources: Object.freeze(['src/server/aggregate-generation.js']),
		anchor: 'realtime-err-aggregate-generation-store',
		help: 'docs/errors.md#realtime-err-aggregate-generation-store'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.ALARM_STORE_CONTRACT,
		code: null,
		event: 'alarm.store.incompatible',
		messagePrefix: '[svelte-realtime] configureAlarm: incompatible alarm store',
		cause: 'configureAlarm({ store }) received a non-object value (such as an uncalled store factory) or a store object missing required scheduling/execution or operator-contract methods.',
		consequence: 'configureAlarm emits alarm.store.incompatible and throws before installing the supplied store.',
		automaticRecovery: 'Configuration must be retried with a compatible store.',
		nextAction: `Pass a store object implementing every missing method named in the error (call a store factory first if a function was passed). If using a legacy Redis or PostgreSQL store from svelte-adapter-uws-extensions, upgrade to ${ALARM_STORE_MIN_EXTENSIONS_VERSION} or later and follow the [durable alarm migration](durable-alarms.md#migration).`,
		sources: Object.freeze(['src/server/alarm.js']),
		anchor: 'realtime-err-alarm-store-contract',
		help: 'docs/errors.md#realtime-err-alarm-store-contract'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.SMOOTH_CUSTOM_SHOT_CONFIG,
		code: null,
		event: 'smooth.custom-shot.invalid-config',
		messagePrefix: '[svelte-realtime] live.smooth() hitTest.resolveShot',
		cause: 'The custom shot resolver is not a function, or its declaration also contains built-in ray geometry or onHit.',
		consequence: 'The smooth declaration throws during registration; no malformed resolver is installed.',
		automaticRecovery: 'None; changing or retrying incoming shots cannot repair a declaration.',
		nextAction: 'Provide resolveShot(ctx, command, timing) for application-owned projectiles, or use shot, hitbox/resolve and onHit for built-in ray resolution. Do not combine both modes.',
		sources: Object.freeze(['src/server/smooth.js']),
		anchor: 'realtime-err-smooth-custom-shot-config',
		help: 'docs/errors.md#realtime-err-smooth-custom-shot-config'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.SMOOTH_LEASE_ANSWER,
		code: 'INTERNAL_ERROR',
		event: 'smooth.cluster.lease-answer-invalid',
		messagePrefix: '[svelte-realtime] live.smooth() cluster coordinator without ownershipVersion answered a lease call with neither true nor false',
		cause: 'A `platform.smooth` coordinator that does not declare `ownershipVersion` resolved `acquireOwner` or `renewOwner` with a value other than `true` or `false`. The line names the method and the type of the answer. An object or `null` usually comes from a coordinator that implements the SmoothCluster contract but does not declare `ownershipVersion: 1`.',
		consequence: 'The answer is not taken as ownership and ends a tenure as `false` does: a sync whose acquisition got it fails with INTERNAL_ERROR, and an owner whose acquisition or renewal got it stops ticking the topic. The line is printed once per coordinator and lease method; later such answers fail the same way without printing.',
		automaticRecovery: 'The next answer that is `true` or `false` is used as usual; until then every other answer fails the same way.',
		nextAction: 'Declare `ownershipVersion: 1` on a coordinator that implements the SmoothCluster contract, or make a coordinator without it resolve exactly `true` or `false` from both lease calls.',
		sources: Object.freeze(['src/server/smooth.js']),
		anchor: 'realtime-err-smooth-lease-answer',
		help: 'docs/errors.md#realtime-err-smooth-lease-answer'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.SMOOTH_DRAIN,
		code: null,
		event: 'smooth.tick.callback-failed',
		messagePrefix: '[svelte-realtime] live.smooth() callback threw during the authoritative tick',
		cause: 'An application callback of a `live.smooth` declaration threw during the authoritative tick or publish step: `apply` on a client command (`apply` receives whatever a client sends, so a malformed command is the usual trigger), the entity\'s `onMissing` step (which also receives the client\'s `lastCommand`), a command queued with `applyTo`, `interest.position` in cells mode, or `wire.state.pack`. The `phase` attribute identifies the callback as `command`, `onMissing`, `injection`, `position` or `pack` when known. The phase `publish` means that the platform refused the output of the tick, for example a state with no JSON form.',
		consequence: 'The tick continues and the process keeps running. On a drain failure, output committed before the failure is delivered once: other entities\' updates, acknowledgements and events, and the failing entity\'s own commands applied before a failing `applyTo` command; the failed work is discarded. After a failing client command, all of the entity\'s queued commands are discarded, valid ones included, and its new commands are discarded for one tick, doubling with each further failure of the same entity within a minute, up to 30 seconds. After a failing `onMissing`, the entity does not coast for the same backoff while its commands still apply. After a failing `applyTo` command, the failing command is dropped while the entity\'s other pending and new `applyTo` commands wait out the same backoff and then apply, without holding client commands or coasting. On a publish failure, a throwing `interest.position` treats the entity as unpositioned (routing it to the always-visible cell) and a throwing `wire.state.pack` drops only that frame while other entities keep publishing on the same tick. In the phase `publish`, what the tick had not sent yet is lost and the next tick runs. Without an `onError` handler the sink receives at most one event per minute per declaration. The `suppressed` attribute counts intervening failures.',
		automaticRecovery: 'The owner of the failing entity reconciles to the authoritative state through the acknowledgement of its next applied command; a client whose unacknowledged commands overflow its window resyncs. An entity whose `onMissing` threw coasts again after its next command or `world.set` once its backoff ends. Pending `applyTo` commands for the entity apply once its injection backoff ends. Entities the failed drain had not reached apply on the next tick, and other entities continue publishing on the same tick when `interest.position` or `wire.state.pack` throws.',
		nextAction: 'In `apply` and `onMissing` (which receives the client\'s `lastCommand`), validate the command shape and return the state unchanged for values you cannot use instead of throwing, since clients can send any value; keep `interest.position` and `wire.state.pack` total over any state `apply` can produce. Install `onError` to receive every failure with the topic name and the error (`SmoothDrainError` for drain failures, or the thrown value directly for publish callbacks).',
		sources: Object.freeze(['src/server/smooth.js']),
		anchor: 'realtime-err-smooth-drain',
		help: 'docs/errors.md#realtime-err-smooth-drain'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.INVALID_USER_ID,
		code: 'INVALID_USER_ID',
		event: 'ctx.signal.invalid-user-id',
		messagePrefix: 'ctx.signal:',
		cause: 'ctx.signal(userId, ...) received a value that is not a non-empty string of at most 256 characters, or it contains a control character, double quote, or backslash.',
		consequence: 'The signal is not published and the caller receives an INVALID_USER_ID LiveError.',
		automaticRecovery: 'None; malformed identity input is not retried.',
		nextAction: 'Pass the canonical validated user ID used by enableSignals(). Do not retry the same malformed value.',
		sources: Object.freeze(['src/server/ctx.js']),
		anchor: 'realtime-err-invalid-user-id',
		help: 'docs/errors.md#realtime-err-invalid-user-id'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.BREAKER_AROUND_SCOPED,
		code: 'VALIDATION',
		event: 'breaker.declaration.scoped-inside',
		messagePrefix: '[svelte-realtime] live.breaker() cannot wrap a live.scoped function',
		cause: 'The function passed to `live.breaker(options, fn)` has a `live.scoped` layer in its wrapper chain: `fn` is a `live.scoped` function, a stream whose loader is one, or another wrapper such as `live.rateLimit`, `live.validated`, `live.lock`, `live.gate` or `pipe` around one. Wrappers run in the order they are declared, so the predicate would run only after the breaker admitted the call.',
		consequence: 'The declaration throws when the module loads and no breaker is installed. Declared that way, a refused caller would count as a breaker failure, spend the probe of a probing breaker, and get the fallback once the breaker opened.',
		automaticRecovery: 'None; the declaration has to change.',
		nextAction: 'Declare the predicate outside the breaker, `live.scoped(predicate, live.breaker(options, fn))`, and for a stream `live.stream(topic, live.scoped(predicate, live.breaker(options, loader)))`. A caller the predicate refuses then never reaches the breaker.',
		sources: Object.freeze(['src/server/breaker.js']),
		anchor: 'realtime-err-breaker-around-scoped',
		help: 'docs/errors.md#realtime-err-breaker-around-scoped'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.NESTED_STREAM_LOADER,
		code: 'VALIDATION',
		event: 'stream.declaration.nested-stream',
		messagePrefix: '[svelte-realtime] A realtime declaration cannot be used as a loader',
		cause: 'The loader passed to `live.stream(topic, initFn, options)` (or another stream-registering primitive such as `live.derived()` or `live.room()`) is itself a stream or wraps one in its wrapper chain (for example `live.stream`, `live.channel`, `live.derived`, `live.flag`, or `live.aggregate`). Nesting one stream as another stream\'s loader would discard or conflict with the inner stream\'s topic, access filter, replay buffer, and lifecycle hooks.',
		consequence: 'The declaration throws when the module loads and no stream is registered.',
		automaticRecovery: 'None; the declaration has to change.',
		nextAction: 'Pass the underlying loader function directly and compose subscribe-time access checks with `live.scoped()` or the stream\'s `access` option.',
		sources: Object.freeze(['src/server.js', 'src/server/reactive-families.js', 'src/server/room.js']),
		anchor: 'realtime-err-nested-stream-loader',
		help: 'docs/errors.md#realtime-err-nested-stream-loader'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.GATE_REQUIRES_STREAM,
		code: 'VALIDATION',
		event: 'stream.declaration.gate-without-stream',
		messagePrefix: '[svelte-realtime] live.gate() requires a stream entry point',
		cause: 'A conditional gate wraps a non-function declaration, or a registered handler contains a live.gate layer but has no stream metadata.',
		consequence: 'The declaration or registration throws instead of exposing a handler without its gate.',
		automaticRecovery: 'Correct the declaration and reload the module.',
		nextAction: 'Wrap a stream or channel, or use the gated loader in live.stream(), live.derived(), or a room or multiplayer init. Use live.scoped() for RPC authorization and the room guard for room-wide authorization.',
		sources: Object.freeze(['src/server.js']),
		anchor: 'realtime-err-gate-requires-stream',
		help: 'docs/errors.md#realtime-err-gate-requires-stream'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.SCOPED_BELOW_WRAPPER,
		code: 'VALIDATION',
		event: 'stream.declaration.scoped-below-wrapper',
		messagePrefix: '[svelte-realtime] live.scoped() cannot sit below another wrapper in a stream loader',
		cause: 'The loader passed to `live.stream()` (or another stream-registering primitive such as `live.derived()` or `live.room()`) has a `live.scoped()` layer below a non-scoped wrapper such as `live.validated`, `live.rateLimit`, `live.idempotent`, or `live.lock`. Wrappers run in declared order, so the stream cannot evaluate a scoped predicate ahead of a wrapper declared outside it.',
		consequence: 'The declaration throws when the module loads and no stream is registered.',
		automaticRecovery: 'None; the declaration has to change.',
		nextAction: 'Move `live.scoped()` outermost so it leads the loader chain (for example `live.stream(topic, live.scoped(predicate, wrapper(loader)))`), or when the predicate needs validated input, validate with the stream `args` schema option (`live.stream(topic, live.scoped(predicate, loader), { args: schema })`), which runs before the subscribe filter.',
		sources: Object.freeze(['src/server.js', 'src/server/reactive-families.js', 'src/server/room.js']),
		anchor: 'realtime-err-scoped-below-wrapper',
		help: 'docs/errors.md#realtime-err-scoped-below-wrapper'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.STREAM_RPC_WRAPPER_ORDER,
		code: 'VALIDATION',
		event: 'stream.declaration.rpc-wrapper-order',
		messagePrefix: '[svelte-realtime] Stream declarations and RPC handlers have incompatible wrapper order',
		cause: 'A completed realtime declaration was passed to an RPC body wrapper or room action, or a binary or upload endpoint was passed as a stream loader. Each endpoint owns its transport and authorization checks.',
		consequence: 'The declaration or build stops before the wrapped export can be registered.',
		automaticRecovery: 'Correct the wrapper order and reload the module.',
		nextAction: 'Declare the binary or upload endpoint separately and share an ordinary function with the stream loader. Use the stream args option for subscribe-time validation, live.scoped() or live.gate() for subscribe checks, and the room guard for room-wide authorization.',
		sources: Object.freeze(['src/server/stream-declaration.js', 'src/vite/extract-options.js']),
		anchor: 'realtime-err-stream-rpc-wrapper-order',
		help: 'docs/errors.md#realtime-err-stream-rpc-wrapper-order'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.LIVE_RESOLVE,
		code: null,
		event: 'vite.live.resolve-failed',
		messagePrefix: '[svelte-realtime] Could not resolve $live/',
		cause: 'A $live/<module> virtual import has no matching JavaScript or TypeScript file under the configured live directory, or it names a test (*.test or *.spec).',
		consequence: 'The requested virtual module cannot load, so development or the build stops at that import.',
		automaticRecovery: 'Vite resolves the import again after the module graph changes or the command is rerun.',
		nextAction: 'Correct the import path, add the matching live module, or configure the live directory.',
		sources: Object.freeze(['src/vite/plugin.js']),
		anchor: 'realtime-err-live-resolve',
		help: 'docs/errors.md#realtime-err-live-resolve'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.UPLOAD_START_LIMIT,
		code: 'PAYLOAD_TOO_LARGE',
		event: 'upload.pending-size.exceeded',
		messagePrefix: 'upload exceeds limit during start',
		cause: 'Upload bytes crossed the protected pending-phase cap before the endpoint handler and its options finished resolving.',
		consequence: 'The upload is aborted before its endpoint handler begins and returns PAYLOAD_TOO_LARGE.',
		automaticRecovery: 'None; the aborted stream cannot be resumed.',
		nextAction: 'Reduce the initial or pending upload volume and retry with a new stream.',
		sources: Object.freeze(['src/server/upload.js']),
		anchor: 'realtime-err-upload-start-limit',
		help: 'docs/errors.md#realtime-err-upload-start-limit'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.UPLOAD_MAX_SIZE,
		code: 'PAYLOAD_TOO_LARGE',
		event: 'upload.max-size.exceeded',
		messagePrefix: 'upload exceeds maxSize',
		cause: 'The received upload bytes exceeded the maxSize configured by the resolved upload handler.',
		consequence: 'The upload is aborted and returns PAYLOAD_TOO_LARGE without invoking or completing the handler.',
		automaticRecovery: 'None; the aborted stream cannot be resumed.',
		nextAction: 'Reduce the upload or deliberately raise maxSize, then start a new upload.',
		sources: Object.freeze(['src/server/upload.js']),
		anchor: 'realtime-err-upload-max-size',
		help: 'docs/errors.md#realtime-err-upload-max-size'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.ROOM_HISTORY_CAPTURE,
		code: null,
		event: 'room.history.capture-failed',
		messagePrefix: '[svelte-realtime] history capture failed; suppressing further capture errors for this live.room declaration',
		cause: 'Recording the history entry after a successful `live.room` action threw: the `history.capture` function itself, freezing the snapshot it returned (for example a value that cannot be frozen), or writing it to the history store.',
		consequence: 'The action still succeeds and its result is returned, but no history entry is recorded for it, so a later `ctx.compensate` that rewinds to that moment evaluates against the previous entry. Only the first capture failure per `live.room` declaration emits this event.',
		automaticRecovery: 'None for the missed entry. The next action records again, and a capture that stops throwing records normally.',
		nextAction: 'Check that the capture function synchronously returns a snapshot that can be frozen. Verify that the history store accepts the snapshot.',
		sources: Object.freeze(['src/server/room.js']),
		anchor: 'realtime-err-room-history-capture',
		help: 'docs/errors.md#realtime-err-room-history-capture'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.DOC_PERSIST,
		code: null,
		event: 'doc.persist.failed',
		messagePrefix: '[svelte-realtime] document persistence failed:',
		cause: 'A document persistence hook threw or rejected. The `op` attribute identifies `load` or `store`. The topic and error use private references scoped to this worker.',
		consequence: 'A failed store leaves the document dirty in memory: it is not durable until a store succeeds, and the replica is not unloaded meanwhile, unless documents that nobody has open take too much memory. The error then says that the edits were dropped. A failed load opens nothing: the replica forgets the topic, and every waiting sync receives INTERNAL_ERROR with the generic message `Internal server error`. Backend details stay in server-side error observers.',
		automaticRecovery: 'A failed store is retried on the `debounceMaxWait` cadence, emitting an event on every failed attempt. A failed load is retried by the next sync call for that topic. A stored document that is refused is logged once, with the declaration and what to change, and pages ask for it again only after a reconnect or `resync()`.',
		nextAction: 'Check the storage backend and the failing hook. Use the document `onError` callback to inspect the original failure privately.',
		sources: Object.freeze(['src/server/crdt.js']),
		anchor: 'realtime-err-doc-persist',
		help: 'docs/errors.md#realtime-err-doc-persist'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.STORE_CALLED,
		code: null,
		event: 'vite.store.called',
		messagePrefix: '[svelte-realtime] Cannot call a store.',
		cause: 'A caller invoked a stream or channel whose topic factory takes only the server context. Since 0.6 the first parameter receives `ctx` regardless of its name.',
		consequence: 'Calling the imported store throws a TypeError in the browser or during server rendering.',
		automaticRecovery: 'None. The call throws each time it runs.',
		nextAction: 'Read the store directly with `inbox.current` or `$inbox`. To accept client arguments, declare the topic factory with `ctx` first, for example `(ctx, id) => "feed:" + id`.',
		sources: Object.freeze(['src/vite/store-calls.js']),
		anchor: 'realtime-err-store-called',
		link: 'https://github.com/lanteanio/svelte-realtime/blob/main/docs/0.6-upgrade.md#topic-factories',
		help: 'docs/errors.md#realtime-err-store-called'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.TOPIC_FACTORY_CTX,
		code: 'INTERNAL_ERROR',
		event: 'rpc.execution.non-live-error',
		messagePrefix: '[svelte-realtime] A topic factory resolved an invalid topic',
		cause: 'A topic factory (`live.stream`, `live.channel`, `live.room`, `live.multiplayer`, `live.doc`/`live.map`/`live.array`, or `live.smooth`) returned `ctx` directly or resolved a topic containing `"[object Object]"`, a standalone `"undefined"` segment, or a standalone `"NaN"` segment without an identifiable literal source. A null context field or an invalid live.topic substitution can also prevent topic resolution. Topic factories are always called as `(ctx, ...args)`, so a factory written for client arguments alone (such as `(id) => "feed:" + id`, `(id) => id`, `({ roomId }) => "room:" + roomId`, or `(id) => "b:" + Number(id)`) receives `ctx` in its first parameter instead of a client argument.',
		consequence: 'The request is refused in both development and production: the client gets `INTERNAL_ERROR`, the socket is not subscribed, and no data is sent. The server reports this error once per topic factory declaration through `rpc.execution.non-live-error` with the RPC path; subsequent refusals on the same declaration still return `INTERNAL_ERROR` without repeating the log.',
		automaticRecovery: 'None. Every subscribe or call that resolves the invalid topic is refused until the factory is fixed.',
		nextAction: 'Write the factory with `ctx` first and client arguments after it, for example `(ctx, id) => "feed:" + id`, and ensure any `ctx` property used in a topic is defined. For computed expressions, return a `live.topic` tagged template with string, boolean or finite number substitutions.',
		sources: Object.freeze(['src/server.js']),
		anchor: 'realtime-err-topic-factory-ctx',
		help: 'docs/errors.md#realtime-err-topic-factory-ctx'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.LAZY_REGISTRATION,
		code: null,
		event: 'lazy.registration.failed',
		messagePrefix: '[svelte-realtime] Failed to resolve lazy registration for',
		cause: 'Loading a lazily registered live module threw while the server resolved its deferred cron, derived, effect, webhook, aggregate or room-action registrations, or loaded a module that calls `live.middleware()`, `live.rateLimits()` or `live.admission()`.',
		consequence: 'That path stays unregistered or only partly registered for the life of the process: when the failure comes after some registration steps (a derived stream registered as a function but not as derived, some room actions but not the rest), those steps stay. A missing cron never runs, a missing derived stream or effect never reacts, and calls to missing room actions answer NOT_FOUND. Other lazy registrations still resolve. When the module calls `live.middleware()`, its check is missing, so every call answers UNAVAILABLE. Missing rate limits and admission rules do not apply.',
		automaticRecovery: 'The queue continues with later registrations. It does not retry the failed entry.',
		nextAction: 'Check that your lazy modules load and register in the deployed environment. The `path` attribute names the export. When every call is refused, the event names the file and the error message in plain text. Otherwise the error text is not logged in production, and the error reference only correlates repeat failures within one worker. In development the stack of the error follows. `onError` is not called. Fix the module and restart the server. Call `live.middleware()` in `src/hooks.ws.js`, where a failure stops the start.',
		sources: Object.freeze(['src/server/lazy.js']),
		anchor: 'realtime-err-lazy-registration',
		help: 'docs/errors.md#realtime-err-lazy-registration'
	}),
	Object.freeze({
		id: REALTIME_ERROR_IDS.ADAPTER_VERSION_SKEW,
		code: null,
		event: 'vite.optimize.adapter-version-skew',
		messagePrefix: '[svelte-realtime] The linked svelte-realtime and the app resolve different svelte-adapter-uws versions',
		cause: 'svelte-realtime is linked from outside node_modules, and the svelte-adapter-uws it resolves from its own location is a different version than the one the app resolves.',
		consequence: "The dev server pre-bundles the app's adapter client and serves it to the app and to the linked svelte-realtime alike, while a build resolves the adapter svelte-realtime imports from its own location, so development and the build can run different adapter versions.",
		automaticRecovery: "None; the warning is printed once per process and version pair, and development keeps serving the app's copy.",
		nextAction: 'Install the same svelte-adapter-uws version in the app and in the linked svelte-realtime checkout, or install svelte-realtime from the registry instead of linking it.',
		sources: Object.freeze(['src/vite/optimize-deps.js']),
		anchor: 'realtime-err-adapter-version-skew',
		help: 'docs/errors.md#realtime-err-adapter-version-skew'
	})
]);

const errorById = new Map(REALTIME_ERROR_REGISTRY.map((entry) => [entry.id, entry]));

/**
 * Resolve one owned runtime error definition.
 * @param {string} id
 * @returns {Readonly<RealtimeErrorDefinition>}
 */
export function realtimeErrorDefinition(id) {
	const definition = errorById.get(id);
	if (!definition) throw new TypeError('Unknown svelte-realtime error id: ' + id);
	return definition;
}

/**
 * Resolve the runtime code for an error that has one.
 * @param {string} id
 */
export function realtimeErrorCode(id) {
	const definition = realtimeErrorDefinition(id);
	if (definition.code === null) {
		throw new TypeError('svelte-realtime error id has no runtime code: ' + id);
	}
	return definition.code;
}

/**
 * A terminal or RPC client cannot resolve a package-relative path.
 * @param {RealtimeErrorDefinition} definition
 */
export function realtimeErrorLink(definition) {
	return definition.link ?? 'https://github.com/lanteanio/svelte-realtime/blob/main/' + definition.help;
}

/**
 * Build an emitted message from its registry-owned exact prefix.
 * The caller owns any separator at the start of `detail`.
 * @param {string} id
 * @param {string} [detail]
 */
export function realtimeErrorMessage(id, detail = '') {
	const definition = realtimeErrorDefinition(id);
	return definition.messagePrefix + detail + ' [' + definition.id + '] See: ' + realtimeErrorLink(definition);
}
