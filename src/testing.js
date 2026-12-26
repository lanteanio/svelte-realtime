// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { now as runtimeNow, monotonicNow } from './shared/runtime.js';
import { _makeBatch, _snapshotCollectorEntries, _alarmUnavailable, _alarmGetUnavailable, _unwrapBatchPublish } from './server/ctx.js';
import { _runtimeRandom, _localHlc } from './server/runtime-fallbacks.js';
import { _compensateUnavailable } from './server/history-compensation.js';
import { _makeTenantScope } from './server/tenant.js';
import { __register as registerLive, __registerGuard as registerGuard, __registerCron as registerCron, __registerDerived as registerDerived, __registerEffect as registerEffect, __registerAggregate as registerAggregate, __registerWebhookOut as registerWebhookOut, handleRpc, LiveError, _unregisterForTest, _declaredExport, _nameRoutes, _activateDerived, close, _cleanupTestConnection, unsubscribe } from './server.js';
import { registry, guards, derivedRegistry, effectRegistry, webhookOutRegistry, aggregateRegistry, cronRegistry, state as serverState, _closedWs } from './server/state.js';
import { _reopenCursorSocket } from './server/presence.js';
import { _unretireEnumSocket } from './server/rooms-gate.js';
import { _rpcClosedSockets } from './server/metrics.js';
import { _restoreCronEntry, _cronTimerActive, _ensureCronInterval } from './server/cron-engine.js';
import { isPage, isStaleRow, prepareRows } from './shared/merge.js';
import { sanitizeRowData } from './shared/safe-assign.js';
import { _noteTopicPublish } from './server/publish-helpers.js';
import { _assertAdapterWireName } from './server/publish-guard.js';
import { _scopeSubscribe } from './server/subscribe-gate.js';
import { _isReadableBatchAnswer, _readSubscribeAnswer } from './server/subscribe-answer.js';
import { trackedUnsubscribe } from './server/membership.js';
import { emitOperationalEvent } from './shared/diagnostic.js';
import { NEVER_ABORTED, _openRpcConnection } from './server/rpc-admission.js';

const WS_SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
const WS_PENDING_SUBSCRIBES = Symbol.for('adapter-uws.ws.pending-subscribes');
const WS_PENDING_SUBSCRIBES_TOTAL = Symbol.for('adapter-uws.ws.pending-subscribes-total');
const WS_PLATFORM = Symbol.for('adapter-uws.ws.platform');
const WS_RELEASE_MEMBERSHIP = Symbol.for('adapter-uws.platform.release-membership');
const REGISTRY_STATES = Symbol.for('adapter-uws.subscription-registry-states');
const REGISTRY_UNACCOUNTED = 1;
const REGISTRY_SETTLED = 2;
const MAX_TEST_TOPIC_UNITS = 256;
const MAX_TEST_SUBSCRIPTIONS_PER_CONNECTION = 65_536;
const MAX_TEST_PENDING_SUBSCRIBES_PER_CONNECTION = 4096;

/**
 * Registries are shared by all environments. Keep a stack of owners
 * per slot so removing the latest one can restore a still-active predecessor.
 * Two tests importing the same callback still own separate registrations. A
 * registration the process made without an environment stays at the bottom.
 * @typedef {'live' | 'guard' | 'derived' | 'effect' | 'webhookOut' | 'aggregate' | 'cron'} TestKind
 * @typedef {{ key: string, kind: TestKind, path: string, map: Map<string, any>, fn: any, modulePath?: string, install: () => void, value?: any, aggregate?: any, process?: boolean }} TestRegistration
 */
/** @type {Map<string, TestRegistration[]>} */
const _activeRegistrations = new Map();
// Hooks receive the public test platform. An async hook can still hold it
// after cleanup and must not resume the environment by publishing.
const _hookPlatform = new AsyncLocalStorage();

/**
 * Changing which environment owns a slot is not a development reload: calls
 * that already run, in any environment, finish with the handler they started.
 * @param {() => void} change
 */
function _withoutReload(change) {
	const revision = serverState.registrationRevision;
	try { change(); } finally { serverState.registrationRevision = revision; }
}

/** @param {TestRegistration} record @returns {TestRegistration[] | undefined} */
function _currentOwners({ key, path, map }) {
	const owners = _activeRegistrations.get(key);
	// A registry reload or a direct registration replaced the test binding.
	return owners && owners.at(-1)?.value === map.get(path) ? owners : undefined;
}

/**
 * The registration already in a slot when the first environment claims it.
 * @param {TestRegistration} record
 * @returns {TestRegistration[]}
 */
function _processOwner({ key, kind, path, map }) {
	const value = map.get(path);
	if (value === undefined) return [];
	const owner = { key, kind, path, map, value, process: true };
	if (kind === 'cron') {
		const active = _cronTimerActive();
		return [{ ...owner, fn: value.fn, install: () => { _restoreCronEntry(path, value); if (active) _ensureCronInterval(); } }];
	}
	if (kind === 'live') {
		const modulePath = value.__lazy ? value.__modulePathHint : value.__modulePath;
		return [{ ...owner, fn: value, modulePath, install: () => registerLive(path, value, modulePath) }];
	}
	if (kind === 'guard') return [{ ...owner, fn: value, install: () => registerGuard(path, value) }];
	const fn = value._declaration;
	const add = kind === 'derived' ? registerDerived : kind === 'effect' ? registerEffect : kind === 'webhookOut' ? registerWebhookOut : registerAggregate;
	return fn ? [{ ...owner, fn, install: () => add(path, fn) }] : [];
}

/** @param {TestRegistration} record @param {() => void} [install] */
function _installRegistration(record, install = record.install) {
	const { key, path, map } = record;
	const owners = _currentOwners(record) ?? _processOwner(record);
	install();
	record.value = map.get(path);
	_activeRegistrations.set(key, owners);
	const index = owners.indexOf(record);
	if (index !== -1) owners.splice(index, 1);
	owners.push(record);
}

/**
 * Bring back a registration of a cleaned environment. Another environment
 * that claimed the slot in the meantime keeps answering it.
 * @param {TestRegistration} record
 */
function _resumeRegistration(record) {
	const owners = _currentOwners(record);
	const { aggregate, kind, path } = record;
	if (owners) owners.splice(owners[0].process ? 1 : 0, 0, record);
	// An aggregate continues from the state it had before the cleanup.
	else _installRegistration(record, aggregate && (() => _unregisterForTest(path, kind, aggregate)));
}

/** @param {TestRegistration} record */
function _releaseRegistration(record) {
	const { key, path, map, kind } = record;
	const owners = _activeRegistrations.get(key);
	const index = owners ? owners.indexOf(record) : -1;
	if (!owners || index === -1) return;
	owners.splice(index, 1);
	const previous = owners.at(-1);
	const installed = index === owners.length && map.get(path) === record.value;
	// The process registration needs no stack once it answers for itself.
	if (!owners.some(owner => !owner.process)) _activeRegistrations.delete(key);
	if (!installed) return;
	if (previous && previous.fn === record.fn && previous.modulePath === record.modulePath) {
		// Both registered the same function. Its streams and timers carry on.
		previous.value = record.value;
		if (kind === 'aggregate') previous.aggregate = undefined;
		return;
	}
	const restore = kind === 'aggregate' ? (previous?.value ?? previous?.aggregate) : undefined;
	_unregisterForTest(path, kind, restore);
	if (previous) {
		if (!restore) previous.install();
		previous.value = map.get(path);
		if (restore) previous.aggregate = undefined;
	}
}

/**
 * Mirror svelte-adapter-uws `isValidWireTopic(topic, true)` for server-named
 * platform subscribe / checkSubscribe / unsubscribe paths.
 * @param {unknown} topic
 * @returns {topic is string}
 */
function _isValidTestWireTopic(topic) {
	if (typeof topic !== 'string' || topic.length === 0 || topic.length > MAX_TEST_TOPIC_UNITS) return false;
	for (let i = 0; i < topic.length; i++) {
		const c = topic.charCodeAt(i);
		if (c < 32 || c === 34 || c === 92) return false;
		if (c <= 126) continue;
		if ((c & 0xf800) !== 0xd800) continue;
		if (c > 0xdbff || i + 1 >= topic.length) return false;
		const next = topic.charCodeAt(i + 1);
		if (next < 0xdc00 || next > 0xdfff) return false;
		i++;
	}
	return true;
}

function _registryStates() {
	let states = /** @type {any} */ (globalThis)[REGISTRY_STATES];
	if (!states) {
		states = new WeakMap();
		Object.defineProperty(globalThis, REGISTRY_STATES, {
			value: states, writable: true, enumerable: true, configurable: true
		});
	}
	return states;
}

function _defineSlot(target, key, value) {
	Object.defineProperty(target, key, {
		value, writable: true, enumerable: false, configurable: true
	});
}

/**
 * Build a `ctx`-shaped object suitable for direct unit tests of guards,
 * predicates, or any function that takes `ctx` and synchronously
 * returns a value. The shape mirrors the production `_buildCtx` (user,
 * ws, platform, publish, cursor, throttle, debounce, signal, batch,
 * shed, connectionId, requestId, rerun). Publishing defaults to a no-op.
 * Batches validate lists and run collectors as in a production context.
 *
 * For full publish/subscribe round-trips, prefer `createTestEnv()` --
 * this helper is for direct invocation patterns like
 * `expect(myGuard(ctx)).toBe(false)`.
 *
 * @param {{ user?: any, ws?: any, platform?: any, tenantId?: string | null, connectionId?: string, requestId?: string, cursor?: any, traceContext?: any, abortSignal?: AbortSignal, rerun?: 'invalidateOn' | 'staleAfterMs' | 'derived' | null }} [options]
 * @returns {any}
 *
 * @example
 * ```js
 * import { createTestContext } from 'svelte-realtime/testing';
 *
 * const myGuard = (ctx) => ctx.user?.role === 'admin';
 * expect(myGuard(createTestContext({ user: { role: 'admin' } }))).toBe(true);
 * expect(myGuard(createTestContext({ user: { role: 'viewer' } }))).toBe(false);
 * expect(myGuard(createTestContext())).toBe(false);
 * ```
 */
export function createTestContext(options) {
	const opts = options || {};
	const requestId = opts.requestId ?? 'test-req';
	const connectionId = opts.connectionId ?? opts.platform?.connectionId ?? (opts.ws ? opts.platform?.requestId ?? 'test-connection' : undefined);
	const hasTraceContext = Object.prototype.hasOwnProperty.call(opts, 'traceContext');
	let contextPlatform = opts.platform ?? null;
	if (contextPlatform) {
		contextPlatform = { __proto__: contextPlatform, requestId, connectionId };
		if (hasTraceContext) Object.defineProperty(contextPlatform, 'traceContext', { value: opts.traceContext ?? null, enumerable: true });
	}
	const traceContext = hasTraceContext ? (opts.traceContext ?? null) : (contextPlatform?.traceContext ?? null);
	const _sharedTestTopic = (topic, surface) => {
		if (typeof topic !== 'string' || !topic || /^(?:__|@t\/|@s\/)/.test(topic)) {
			throw new LiveError('INVALID_TOPIC', surface + '() requires a non-empty, non-reserved topic.');
		}
		return '@s/' + topic;
	};
	const _mapSharedBatch = (messages, surface) => {
		const snap = _snapshotCollectorEntries(messages, surface);
		for (const item of snap) item.topic = _sharedTestTopic(item.topic, surface);
		return snap;
	};
	const noopThrottle = () => {};
	const noopDebounce = () => {};
	const ctx = {
		user: opts.user ?? null,
		ws: opts.ws ?? null,
		platform: contextPlatform,
		tenantId: opts.tenantId ?? null,
		publish: /** @type {(topic: string, event: string, data: any, opts?: any) => boolean} */ (() => true),
		get _publishWire() { return _unwrapBatchPublish(this.publish); },
		cursor: opts.cursor ?? null,
		publishThrottled: noopThrottle,
		publishDebounced: noopDebounce,
		throttle: noopThrottle,
		debounce: noopDebounce,
		signal: () => true,
		batch: /** @type {any} */ (() => {}),
		publishBatched: (/** @type {Iterable<any>} */ messages, /** @type {any} */ options) => {
			const snap = _snapshotCollectorEntries(messages, 'ctx.publishBatched');
			if (typeof contextPlatform?.publishBatched === 'function') contextPlatform.publishBatched(snap, options);
			else ctx.batch(snap);
		},
		tenant: (/** @type {string} */ id) => _makeTenantScope((t, e, d, o) => _unwrapBatchPublish(ctx.publish)(t, e, d, o), id),
		shared: /** @type {any} */ (null),
		shed: () => false,
		skip: () => false,
		now: (contextPlatform && contextPlatform.now) || runtimeNow,
		random: (contextPlatform && contextPlatform.random) || _runtimeRandom,
		hlc: (contextPlatform && contextPlatform.hlc) || _localHlc,
		compensate: _compensateUnavailable,
		setAlarm: _alarmUnavailable,
		getAlarm: _alarmGetUnavailable,
		deleteAlarm: _alarmUnavailable,
		connectionId,
		requestId,
		traceContext,
		trace: contextPlatform?.trace ?? null,
		rerun: opts.rerun ?? null,
		abortSignal: opts.abortSignal ?? NEVER_ABORTED
	};
	ctx.shared = {
		publish: (topic, event, data, o) => ctx.publish(_sharedTestTopic(topic, 'ctx.shared.publish'), event, data, o),
		batch: (messages) => {
			if (typeof messages === 'function') {
				throw new TypeError('ctx.shared.batch() expects an array or iterable of message objects');
			}
			const snap = _mapSharedBatch(messages, 'ctx.shared.batch');
			for (let i = 0; i < snap.length; i++) {
				const m = snap[i];
				ctx.publish(m.topic, m.event, m.data, m.options);
			}
		},
		publishBatched: (messages, options) => {
			const snap = _mapSharedBatch(messages, 'ctx.shared.publishBatched');
			if (typeof contextPlatform?.publishBatched === 'function') contextPlatform.publishBatched(snap, options);
			else ctx.batch(snap);
		},
		publishThrottled: (topic, event, data, ms, o) => {
			ctx.publishThrottled(_sharedTestTopic(topic, 'ctx.shared.publishThrottled'), event, data, ms, o);
		},
		publishDebounced: (topic, event, data, ms, o) => {
			ctx.publishDebounced(_sharedTestTopic(topic, 'ctx.shared.publishDebounced'), event, data, ms, o);
		}
	};
	// Mirror the production ctx.batch semantics so handler code under test
	// behaves like it will in production: the list form publishes each message
	// through ctx.publish (observable when a test overrides it); the collector
	// form runs the fn with ctx.publish / ctx.batch / ctx.publishBatched
	// shadowed into a buffer, flushing on return/resolve and dropping everything
	// on throw/reject.
	ctx.batch = _makeBatch(ctx, arg => {
		const snap = _snapshotCollectorEntries(arg, 'ctx.batch');
		for (const m of snap) {
			ctx.publish(m.topic, m.event, m.data, m.options);
		}
	});
	return ctx;
}

/**
 * Assert that a promise rejects with a `LiveError` of the expected code.
 * Default expected code is `'FORBIDDEN'`, the code thrown by failing guards.
 * Returns the rejected error so further assertions can be made on it.
 *
 * @example
 * await expectGuardRejects(client.call('admin/destroyAll'));
 * await expectGuardRejects(client.call('admin/destroyAll'), 'UNAUTHENTICATED');
 * const err = await expectGuardRejects(client.call('foo'));
 * expect(err.message).toBe('Custom denial');
 *
 * @param {Promise<any>} promise
 * @param {string} [expectedCode]
 * @returns {Promise<LiveError>}
 */
/**
 * Recorded-response fixtures: capture a real handler/service response ONCE
 * (from a live run, an integration test, or by hand) and replay it
 * deterministically in unit tests - the pattern for testing code against
 * responses that are expensive or flaky to produce live. Refs are plain
 * strings; the replay returns a deep copy so one test mutating the value can
 * never contaminate another.
 * @type {Map<string, string>} ref -> JSON snapshot
 */
const _recordedResponses = new Map();

/**
 * Record a response under a ref for later replay. The response must be
 * JSON-serializable (wire responses always are).
 * @param {string} ref
 * @param {any} response
 */
export function recordResponse(ref, response) {
	if (typeof ref !== 'string' || ref.length === 0) {
		throw new Error('[svelte-realtime] recordResponse: ref must be a non-empty string');
	}
	let snapshot;
	try {
		snapshot = JSON.stringify(response === undefined ? null : response);
	} catch (err) {
		throw new Error('[svelte-realtime] recordResponse: response must be JSON-serializable: ' + (err && /** @type {any} */ (err).message));
	}
	_recordedResponses.set(ref, snapshot);
}

/**
 * Replay a recorded response (a fresh deep copy per call). Throws on an
 * unknown ref - a typo'd fixture name must fail loudly, not return undefined.
 * @param {string} ref
 * @returns {any}
 */
export function replayResponse(ref) {
	const snapshot = _recordedResponses.get(ref);
	if (snapshot === undefined) {
		throw new Error('[svelte-realtime] replayResponse: no recorded response for ref "' + ref + '" (recorded: ' + (_recordedResponses.size ? [..._recordedResponses.keys()].join(', ') : 'none') + ')');
	}
	return JSON.parse(snapshot);
}

/**
 * Drop recorded responses (all of them, or one ref). Call from afterEach when
 * fixtures should not leak across tests.
 * @param {string} [ref]
 */
export function clearRecordedResponses(ref) {
	if (ref === undefined) _recordedResponses.clear();
	else _recordedResponses.delete(ref);
}

export async function expectGuardRejects(promise, expectedCode = 'FORBIDDEN') {
	let err = /** @type {any} */ (null);
	let resolved = false;
	try {
		await promise;
		resolved = true;
	} catch (e) {
		err = e;
	}
	if (resolved) {
		throw new Error(`[svelte-realtime] expectGuardRejects: promise resolved (expected LiveError "${expectedCode}")`);
	}
	if (!(err instanceof LiveError)) {
		const got = err && err.constructor ? err.constructor.name : typeof err;
		const detail = err && err.message ? `: ${err.message}` : '';
		throw new Error(`[svelte-realtime] expectGuardRejects: expected LiveError "${expectedCode}", got ${got}${detail}`);
	}
	if (err.code !== expectedCode) {
		throw new Error(`[svelte-realtime] expectGuardRejects: expected code "${expectedCode}", got "${err.code}": ${err.message}`);
	}
	return err;
}

const textEncoder = new TextEncoder();

/**
 * Presence entries a field update created before the key's join arrived (the
 * client keeps the same mark per stream).
 * @type {WeakSet<object>}
 */
const _seededEntries = new WeakSet();

/**
 * Apply a single merge event to a value (mirrors client.js _applyMerge).
 * @param {any} current
 * @param {{ event: string, data: any }} envelope
 * @param {string} merge
 * @param {string} key
 * @returns {any}
 */
function _applyTestMerge(current, envelope, merge, key, opts) {
	const { event } = envelope;
	const prepend = opts?.prepend || false;
	const max = opts?.max || 50;

	// Mirror the client's defense-in-depth: strip prototype-pollution
	// keys at envelope ingress for keyed merges so test fixtures match
	// the wire-shape clients actually observe.
	const data = (merge === 'crud' || merge === 'presence' || merge === 'cursor')
		? sanitizeRowData(envelope.data)
		: envelope.data;

	if (event === 'refreshed') {
		return prepareRows(data, merge, key, opts?.rowVersion, opts?.max ?? (merge === 'latest' ? 50 : 0), prepend, true);
	}
	if (merge === 'set') return data;

	if (merge === 'latest') {
		const arr = Array.isArray(current) ? [...current] : [];
		arr.push(data);
		if (arr.length > max) return arr.slice(-max);
		return arr;
	}

	if (merge === 'crud') {
		const arr = Array.isArray(current) ? [...current] : [];
		const held = arr.findIndex(item => item[key] === data[key]);
		if (held >= 0 && isStaleRow(opts?.rowVersion, data, arr[held], event === 'deleted')) return current;
		if (event === 'created') {
			const idx = arr.findIndex(item => item[key] === data[key]);
			if (idx >= 0) arr[idx] = data;
			else if (prepend) arr.unshift(data);
			else arr.push(data);
		} else if (event === 'updated') {
			const idx = arr.findIndex(item => item[key] === data[key]);
			if (idx >= 0) arr[idx] = data;
		} else if (event === 'deleted') {
			const idx = arr.findIndex(item => item[key] === data[key]);
			if (idx >= 0) arr.splice(idx, 1);
		}
		return arr;
	}

	if (merge === 'presence') {
		const arr = Array.isArray(current) ? [...current] : [];
		if (event === 'join') {
			const idx = arr.findIndex(item => item.key === data.key);
			// A join lands on an entry field updates seeded ahead of it, and
			// replaces any other.
			if (idx >= 0) arr[idx] = _seededEntries.has(arr[idx]) ? { ...data, ...arr[idx] } : data;
			else arr.push(data);
		} else if (event === 'leave') {
			const idx = arr.findIndex(item => item.key === data.key);
			if (idx >= 0) arr.splice(idx, 1);
		} else if (event === 'update') {
			// A field delta: the changed fields onto the key's entry, the
			// ordering token left out, or a new entry when the key has none.
			/** @type {Record<string, any>} */
			const fields = {};
			for (const k in data) if (k !== '_p' && k !== '_n') fields[k] = data[k];
			const idx = arr.findIndex(item => item.key === data.key);
			if (idx >= 0) {
				const next = { ...arr[idx], ...fields };
				if (_seededEntries.has(arr[idx])) _seededEntries.add(next);
				arr[idx] = next;
			} else {
				_seededEntries.add(fields);
				arr.push(fields);
			}
		} else if (event === 'set') return data;
		return arr;
	}

	if (merge === 'cursor') {
		const arr = Array.isArray(current) ? [...current] : [];
		if (event === 'update') {
			const idx = arr.findIndex(item => item.key === data.key);
			if (idx >= 0) arr[idx] = data; else arr.push(data);
		} else if (event === 'remove') {
			const idx = arr.findIndex(item => item.key === data.key);
			if (idx >= 0) arr.splice(idx, 1);
		} else if (event === 'set') return data;
		return arr;
	}

	return data;
}

/**
 * Seeded pseudo-random number generator (mulberry32 variant). Returns a
 * function that produces deterministic [0, 1) sequences from a string seed.
 * Used by the chaos harness so a `seed: 'bug-1234'` config replays the same
 * drop pattern every test run.
 * @param {string} seed
 * @returns {() => number}
 */
function _seedRng(seed) {
	let h = 0;
	for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
	let t = h | 0;
	return function next() {
		t = (t + 0x6D2B79F5) | 0;
		let r = Math.imul(t ^ (t >>> 15), 1 | t);
		r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
		return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * Create a test environment for testing live functions.
 * Provides mock WebSockets, platform, and helper methods for calling live functions
 * and subscribing to streams without a real WebSocket connection.
 *
 * @param {{ dev?: boolean, hooks?: { subscribe?: Function, subscribeBatch?: Function, unsubscribe?: Function }, chaos?: { dropRate?: number, seed?: string } | null }} [options]
 * @returns {TestEnv}
 */
export function createTestEnv(options) {
	const isDev = options?.dev ?? false;
	const hooks = options?.hooks;
	/** @type {Function | undefined} */
	let subscribeHook;
	/** @type {Function | undefined} */
	let subscribeBatchHook;
	/** @type {Function | undefined} */
	let unsubscribeHook;
	if (hooks !== undefined) {
		if (hooks === null || typeof hooks !== 'object' || Array.isArray(hooks)) {
			throw new Error('[svelte-realtime] createTestEnv: hooks must be an object when provided');
		}
		const rawSubscribe = hooks.subscribe;
		if (rawSubscribe !== undefined && typeof rawSubscribe !== 'function') {
			throw new Error('[svelte-realtime] createTestEnv: hooks.subscribe must be a function when provided');
		}
		subscribeHook = rawSubscribe;
		const rawBatch = hooks.subscribeBatch;
		if (rawBatch !== undefined && typeof rawBatch !== 'function') {
			throw new Error('[svelte-realtime] createTestEnv: hooks.subscribeBatch must be a function when provided');
		}
		subscribeBatchHook = rawBatch;
		const rawUnsubscribe = hooks.unsubscribe;
		if (rawUnsubscribe !== undefined && typeof rawUnsubscribe !== 'function') {
			throw new Error('[svelte-realtime] createTestEnv: hooks.unsubscribe must be a function when provided');
		}
		unsubscribeHook = rawUnsubscribe;
	}

	/** @type {WeakMap<object, any>} Per-socket carrier with normalized user data. */
	const wsSlots = new WeakMap();
	/** @type {Map<string, Set<any>>} Subscribed sockets, independent of local stream listeners. */
	const topicSubscribers = new Map();
	/** @type {Map<string, Set<(envelope: any) => void>>} Active callbacks, flattened outside the delivery path. */
	const topicListeners = new Map();

	/** @type {any[]} */
	const allConnections = [];

	/** @type {Map<string, TestRegistration>} */
	const registrations = new Map();
	/** @type {Map<string, { own: any[], names: string[] }>} The guard, when there is one, and the functions of each module name */
	const modules = new Map();
	let suspended = false;
	/** @param {TestKind} kind @param {Map<string, any>} map @param {Function} add */
	function track(kind, map, add) {
		return (/** @type {string} */ path, /** @type {Function} */ fn, /** @type {string | undefined} */ modulePath = undefined) => {
			const key = kind + ':' + path;
			const install = () => add(path, fn, modulePath);
			const record = registrations.get(key) || { key, kind, path, map, fn, modulePath, install };
			_installRegistration(record, install);
			Object.assign(record, { fn, modulePath, install, aggregate: undefined });
			registrations.set(key, record);
		};
	}
	const __register = track('live', registry, registerLive);
	const __registerGuard = track('guard', guards, registerGuard);
	const __registerCron = track('cron', cronRegistry, registerCron);
	const __registerDerived = track('derived', derivedRegistry, registerDerived);
	const __registerEffect = track('effect', effectRegistry, registerEffect);
	const __registerWebhookOut = track('webhookOut', webhookOutRegistry, registerWebhookOut);
	const __registerAggregate = track('aggregate', aggregateRegistry, registerAggregate);

	// Only an explicit test operation resumes the environment. The internal
	// platform may still receive a publish from a call finishing after cleanup.
	function resume() {
		if (!suspended) return;
		suspended = false;
		_withoutReload(() => {
			for (const record of registrations.values()) _resumeRegistration(record);
		});
		_activateDerived(platform);
	}

	/** @type {{ dropRate: number, seed: string | null } | null} Active chaos config; null disables. */
	let chaosConfig = null;
	/** @type {(() => number) | null} Seeded PRNG when seed is set; falls back to Math.random when null. */
	let chaosRng = null;
	/** @type {number} Running count of chaos-dropped publishes since last reset. */
	let chaosDropped = 0;

	function _applyChaos(config) {
		if (config == null) {
			chaosConfig = null;
			chaosRng = null;
			return;
		}
		if (typeof config !== 'object') {
			throw new Error('[svelte-realtime] chaos config must be an object or null');
		}
		const dropRate = config.dropRate ?? 0;
		if (typeof dropRate !== 'number' || !Number.isFinite(dropRate) || dropRate < 0 || dropRate > 1) {
			throw new Error('[svelte-realtime] chaos.dropRate must be a finite number in [0, 1]');
		}
		const seed = config.seed != null ? String(config.seed) : null;
		chaosConfig = { dropRate, seed };
		chaosRng = seed ? _seedRng(seed) : null;
	}

	function _shouldChaosDropPublish() {
		if (!chaosConfig || chaosConfig.dropRate === 0) return false;
		// Chaos drop check: simulated network loss for test scenarios. chaosRng
		// is a seeded PRNG when the caller configured `chaos: { seed }`; without
		// a seed we fall back to Math.random for the unseeded shape. Test-only
		// code path. Not security-relevant.
		const r = chaosRng ? chaosRng() : Math.random();
		if (r < chaosConfig.dropRate) {
			chaosDropped++;
			return true;
		}
		return false;
	}

	if (options?.chaos != null) _applyChaos(options.chaos);

	/** @param {any} ws @param {string} topic */
	async function checkSubscribe(ws, topic) {
		if (!_isValidTestWireTopic(topic)) return 'INVALID_TOPIC';
		if (ws?._connected === false) return 'CONNECTION_CLOSED';
		if (hooks === undefined) return _scopeSubscribe(ws, topic);
		let hookName = 'subscribe';
		let phase = 'invoke';
		try {
			let decision;
			if (subscribeBatchHook) {
				hookName = 'subscribeBatch';
				const result = await _hookPlatform.run(platform, () => subscribeBatchHook.call(hooks, ws, [topic], { platform: testPlatform }));
				// The adapter normalizes all enumerable own entries and rejects
				// the batch if reading any decision throws.
				phase = 'read-result';
				if (!_isReadableBatchAnswer(result, subscribeBatchHook)) return 'INTERNAL_ERROR';
				for (const [wire, value] of Object.entries(result ?? {})) {
					const verdict = _readSubscribeAnswer(value, 'subscribeBatch', subscribeBatchHook);
					if (wire === topic) decision = verdict;
				}
			} else if (subscribeHook) {
				const answer = await _hookPlatform.run(platform, () => subscribeHook.call(hooks, ws, topic, { platform: testPlatform }));
				decision = _readSubscribeAnswer(answer, 'subscribe', subscribeHook);
			}
			return decision === false ? 'FORBIDDEN' : typeof decision === 'string' ? decision : null;
		} catch (err) {
			let errorName = 'Error';
			try { errorName = err instanceof Error ? String(err.name) : typeof err; } catch { /* keep fallback */ }
			try {
				emitOperationalEvent({
					source: 'svelte-realtime',
					component: 'testing.subscribe',
					event: 'testing.subscribe.hook-failed',
					severity: 'error',
					dataClass: 'operational',
					message: 'A test subscribe hook failed; the subscribe was denied INTERNAL_ERROR.',
					attributes: {
						hook: hookName,
						phase,
						errorName
					}
				});
			} catch { /* Preserve the fail-closed INTERNAL_ERROR denial if the diagnostic sink fails. */ }
			return 'INTERNAL_ERROR';
		}
	}

	/** @param {any} ws @param {string} topic */
	function runUnsubscribeCleanup(ws, topic) {
		const reportCleanupError = () => console.error('[svelte-realtime] The test environment reported an unsubscribe hook failure during subscription cleanup.');
		try {
			const cleanup = _hookPlatform.run(platform, () => unsubscribeHook?.call(hooks, ws, topic, { platform: testPlatform }));
			if (cleanup) Promise.resolve(cleanup).catch(reportCleanupError);
		} catch { reportCleanupError(); }
	}

	/** @param {any} carrier @param {string} topic */
	function membershipUnconfirmed(carrier, topic) {
		if (!carrier || carrier[WS_PENDING_SUBSCRIBES_TOTAL] === 0) return false;
		const entry = carrier[WS_PENDING_SUBSCRIBES]?.get(topic);
		return entry !== undefined && !entry.granted;
	}

	/** @param {any} ws @param {string} topic @param {Set<string>} subs */
	function unwindTrackedMembership(ws, topic, subs) {
		if (!trackedUnsubscribe(ws, topic)) {
			try { ws.unsubscribe(topic); } catch { /* already closed */ }
			subs.delete(topic);
		}
		runUnsubscribeCleanup(ws, topic);
	}

	/** @param {any} ws @param {string} topic */
	async function subscribeWithHooks(ws, topic) {
		if (!_isValidTestWireTopic(topic)) return 'INVALID_TOPIC';
		if (ws?._connected === false) return 'CONNECTION_CLOSED';
		let ud;
		try { ud = ws.getUserData?.(); } catch { return 'CONNECTION_CLOSED'; }
		const carrier = (ud !== null && typeof ud === 'object') ? ud : wsSlots.get(ws);
		const subs = carrier?.[WS_SUBSCRIPTIONS];
		if (!(subs instanceof Set) || _registryStates().get(subs) === REGISTRY_SETTLED) return 'CONNECTION_CLOSED';
		const held = subs.has(topic);
		if (held && !membershipUnconfirmed(carrier, topic)) return null;
		if (!held && subs.size >= MAX_TEST_SUBSCRIPTIONS_PER_CONNECTION) return 'RATE_LIMITED';
		if ((carrier[WS_PENDING_SUBSCRIBES_TOTAL] ?? 0) >= MAX_TEST_PENDING_SUBSCRIBES_PER_CONNECTION) return 'RATE_LIMITED';
		let pending = carrier[WS_PENDING_SUBSCRIBES];
		if (!pending) pending = carrier[WS_PENDING_SUBSCRIBES] = new Map();
		let entry = pending.get(topic);
		if (!entry) {
			entry = { epoch: 0, inflight: 0, granted: held === true, unwind: false };
			pending.set(topic, entry);
		}
		entry.inflight++;
		carrier[WS_PENDING_SUBSCRIBES_TOTAL] = (carrier[WS_PENDING_SUBSCRIBES_TOTAL] ?? 0) + 1;
		const token = entry.epoch;
		const denial = await checkSubscribe(ws, topic);
		// The harness reuses its socket object on reconnect. A completion
		// must never change the next connection's membership.
		const liveCarrier = wsSlots.get(ws) ?? carrier;
		if (liveCarrier[WS_SUBSCRIPTIONS] !== subs || _registryStates().get(subs) === REGISTRY_SETTLED) return 'CONNECTION_CLOSED';
		const cur = carrier[WS_PENDING_SUBSCRIBES]?.get(topic);
		const heldAfter = subs.has(topic);
		if (!cur) return denial ?? (heldAfter ? null : 'FORBIDDEN');
		const survived = cur.epoch === token;
		const full = !heldAfter && subs.size >= MAX_TEST_SUBSCRIPTIONS_PER_CONNECTION;
		if (denial === null && survived && !full) cur.granted = true;
		// The hook may have joined a plugin before its answer was dropped.
		else if (!survived || denial === null) cur.unwind = true;
		const last = --cur.inflight <= 0;
		if (last) carrier[WS_PENDING_SUBSCRIBES].delete(topic);
		carrier[WS_PENDING_SUBSCRIBES_TOTAL] = Math.max(0, (carrier[WS_PENDING_SUBSCRIBES_TOTAL] ?? 1) - 1);
		if (last && !cur.granted) {
			if (heldAfter) unwindTrackedMembership(ws, topic, subs);
			else if (cur.unwind) runUnsubscribeCleanup(ws, topic);
		}
		if (denial !== null) return denial;
		if (heldAfter) return cur.granted ? null : 'FORBIDDEN';
		if (!survived) return 'FORBIDDEN';
		if (full) return 'RATE_LIMITED';
		try { ws.subscribe(topic); } catch { return 'CONNECTION_CLOSED'; }
		subs.add(topic);
		return null;
	}

	/** @type {'legacy' | 'strict'} */
	let wireSubscribeMode = 'legacy';
	const platform = {
		connections: 0,
		now: runtimeNow,
		monotonic: monotonicNow,
		[WS_RELEASE_MEMBERSHIP](ws, ud, topic) {
			try { ws.unsubscribe(topic); } catch { return null; }
			const carrier = (ud !== null && typeof ud === 'object') ? ud : wsSlots.get(ws);
			const subs = carrier?.[WS_SUBSCRIPTIONS];
			return subs instanceof Set ? subs.delete(topic) : false;
		},
		/**
		 * @param {string} topic
		 * @param {string} event
		 * @param {any} data
		 * @param {any} [opts]
		 */
		publish(topic, event, data, opts) {
			_assertAdapterWireName(topic);
			_assertAdapterWireName(event);
			// The harness platform is its own choke point: every publish a test
			// drives (env.emit, env.topic(...), simulatePublish, sim recover)
			// lands here, so the silent-topic dev watchdog sees it like the
			// production platform's.
			_noteTopicPublish(topic);
			if (_shouldChaosDropPublish()) return false;
			const listeners = topicListeners.get(topic);
			if (listeners) for (const cb of listeners) cb({ event, data });
			return true;
		},
		/**
		 * @param {any} ws
		 * @param {string} topic
		 * @param {string} event
		 * @param {any} data
		 */
		send(ws, topic, event, data) {
			if (!ws || ws._connected === false) return 0;
			const raw = ws._rawListeners;
			if (raw && raw.size > 0) for (const listener of [...raw]) listener({ topic, event, data });
			if (topic === '__upload' && ws._uploadHandlers) {
				const uploadHandler = ws._uploadHandlers.get(event);
				if (uploadHandler) uploadHandler(data);
			}
			if (ws._onSend) ws._onSend(topic, event, data);
			return 1;
		},
		sendTo() { return 0; },
		batch(messages) {
			for (const msg of messages) {
				platform.publish(msg.topic, msg.event, msg.data, msg.options);
			}
		},
		subscribers(topic) {
			return topicSubscribers.get(topic)?.size || 0;
		},
		// Answers like the adapter, strict latching once asked. The harness
		// routes every subscribe through platform.subscribe, so there is no raw
		// wire to gate.
		authorizeWireSubscribe(mode = 'legacy') {
			if (mode !== 'legacy' && mode !== 'strict') {
				throw new TypeError("authorizeWireSubscribe: mode must be 'legacy' or 'strict'");
			}
			if (mode === 'strict') wireSubscribeMode = 'strict';
			return wireSubscribeMode;
		},
		async subscribe(ws, topic) {
			if (!_isValidTestWireTopic(topic)) return 'INVALID_TOPIC';
			if (hooks !== undefined) return subscribeWithHooks(ws, topic);
			if (ws?._connected === false) return 'CONNECTION_CLOSED';
			let ud;
			try { ud = ws.getUserData?.(); } catch { return 'CONNECTION_CLOSED'; }
			const carrier = (ud !== null && typeof ud === 'object') ? ud : wsSlots.get(ws);
			const subs = carrier?.[WS_SUBSCRIPTIONS];
			if (subs instanceof Set && _registryStates().get(subs) === REGISTRY_SETTLED) return 'CONNECTION_CLOSED';
			const held = subs instanceof Set ? subs.has(topic) : Boolean(ws.isSubscribed?.(topic));
			if (!held && subs instanceof Set && subs.size >= MAX_TEST_SUBSCRIPTIONS_PER_CONNECTION) return 'RATE_LIMITED';
			const denial = held ? null : _scopeSubscribe(ws, topic);
			if (denial !== null) return denial;
			try { ws.subscribe(topic); } catch { return 'CONNECTION_CLOSED'; }
			if (subs instanceof Set && _registryStates().get(subs) !== REGISTRY_SETTLED) subs.add(topic);
			return null;
		},
		unsubscribe(ws, topic) {
			if (!_isValidTestWireTopic(topic)) return false;
			if (ws?._connected === false) return false;
			let ud;
			try { ud = ws.getUserData?.(); } catch { ud = undefined; }
			const carrier = (ud !== null && typeof ud === 'object') ? ud : wsSlots.get(ws);
			const subs = carrier?.[WS_SUBSCRIPTIONS];
			if (!(subs instanceof Set) || _registryStates().get(subs) === REGISTRY_SETTLED) return false;
			const pending = carrier[WS_PENDING_SUBSCRIBES]?.get(topic);
			let cancelledPending = false;
			if (pending && pending.inflight > 0) {
				pending.epoch++;
				pending.granted = false;
				cancelledPending = true;
			}
			if (!subs.has(topic)) return cancelledPending;
			try { ws.unsubscribe(topic); } catch { return false; }
			subs.delete(topic);
			runUnsubscribeCleanup(ws, topic);
			return true;
		},
		checkSubscribe,
		topic(t) {
			return {
				publish: (event, data) => platform.publish(t, event, data),
				created: (data) => platform.publish(t, 'created', data),
				updated: (data) => platform.publish(t, 'updated', data),
				deleted: (data) => platform.publish(t, 'deleted', data),
				set: (value) => platform.publish(t, 'set', value),
				increment: (amount) => platform.publish(t, 'increment', amount),
				decrement: (amount) => platform.publish(t, 'decrement', amount)
			};
		}
	};

	/**
	 * Register a module's exports into the live function registry.
	 * @param {string} moduleName - e.g. 'chat'
	 * @param {Record<string, any>} moduleExports - The module's exports
	 */
	function register(moduleName, moduleExports) {
		if (typeof moduleName !== 'string') throw new TypeError('[svelte-realtime] env.register(moduleName, moduleExports) expects a module name string');
		if (moduleExports === null || typeof moduleExports !== 'object') {
			throw new TypeError('[svelte-realtime] env.register(moduleName, moduleExports) expects an object containing the module exports');
		}
		// A build refuses two files with one name. Here the later guard would
		// replace the one that protects the functions of the first module.
		const names = Object.keys(moduleExports).filter((name) => name !== '_guard' && /^(?:function|object)$/.test(typeof moduleExports[name]));
		const own = '_guard' in moduleExports ? [moduleExports._guard] : [];
		const known = modules.get(moduleName);
		if (known && (known.own.length !== own.length || known.own[0] !== own[0]) && known.names.some((name) => !names.includes(name))) {
			throw new Error(`[svelte-realtime] env.register() got two modules with the name '${moduleName}' and different guards. A build refuses two live files with one name: merge them, or register them under different names`);
		}
		modules.set(moduleName, { own: own.length ? own : known?.own ?? own, names: [...new Set([...(known?.names ?? []), ...names])] });
		resume();
		const exported = new Set();
		for (const value of Object.values(moduleExports)) {
			for (let cur = value; typeof cur === 'function' && !exported.has(cur); cur = cur.__wrappedFn) {
				exported.add(cur);
			}
		}
		/** @type {Record<string, any>} */
		const routes = {};
		for (const [name, value] of Object.entries(moduleExports)) {
			const declared = _declaredExport(value);
			const fn = exported.has(declared) ? value : declared;
			if (fn?.__isRoom || (fn?.__isLive && !fn.__isCron && !fn.__isEffect) || fn?.__isDerived) routes[name] = fn;
			if (name === '_guard') {
				__registerGuard(moduleName, value);
			} else if (fn?.__isRoom) {
				// Room export: register data stream + presence + cursors + actions
				const path = moduleName + '/' + name;
				if (fn.__dataStream) __register(path + '/__data', fn.__dataStream, moduleName);
				if (fn.__presenceStream) __register(path + '/__presence', fn.__presenceStream, moduleName);
				if (fn.__ownerStream) __register(path + '/__owner', fn.__ownerStream, moduleName);
				if (fn.__cursorStream) __register(path + '/__cursors', fn.__cursorStream, moduleName);
				if (fn.__reactionStream) __register(path + '/__reactions', fn.__reactionStream, moduleName);
				// A multiplayer export's send paths, at the paths the generated
				// registry gives them.
				if (fn.__cursorMove) __register(path + '/__cursor/move', fn.__cursorMove, moduleName);
				if (fn.__cursorReportViewport) __register(path + '/__cursor/reportViewport', fn.__cursorReportViewport, moduleName);
				if (fn.__presenceUpdate) __register(path + '/__presence/update', fn.__presenceUpdate, moduleName);
				if (fn.__reactionEmit) __register(path + '/__reaction/emit', fn.__reactionEmit, moduleName);
				if (fn.__roomsStream) __register(path + '/__rooms', fn.__roomsStream, moduleName);
				if (fn.__roomsSync) __register(path + '/__roomsSync', fn.__roomsSync, moduleName);
				if (typeof fn.__setEnumId === 'function') fn.__setEnumId(path);
				if (fn.__actions) {
					for (const [k, v] of Object.entries(fn.__actions)) {
						__register(path + '/__action/' + k, v, moduleName);
					}
				}
			} else if (fn?.__isSmooth) {
				const path = moduleName + '/' + name;
				if (fn.__smoothCommand) __register(path + '/__smooth/command', fn.__smoothCommand, moduleName);
				if (fn.__smoothSync) __register(path + '/__smooth/sync', fn.__smoothSync, moduleName);
				if (fn.__smoothCenter) __register(path + '/__smooth/center', fn.__smoothCenter, moduleName);
				if (fn.__smoothAction) __register(path + '/__smooth/action', fn.__smoothAction, moduleName);
				if (fn.__smoothShoot) __register(path + '/__smooth/shoot', fn.__smoothShoot, moduleName);
				if (fn.__smoothLeave) __register(path + '/__smooth/leave', fn.__smoothLeave, moduleName);
			} else if (fn?.__isDoc) {
				const path = moduleName + '/' + name;
				if (fn.__docSync) __register(path + '/__doc/sync', fn.__docSync, moduleName);
				if (fn.__docUpdate) __register(path + '/__doc/update', fn.__docUpdate, moduleName);
				if (fn.__docClose) __register(path + '/__doc/close', fn.__docClose, moduleName);
			} else if (fn?.__isWebhookOut) {
				__registerWebhookOut(moduleName + '/' + name, fn);
			} else if (fn?.__isDerived) {
				__register(moduleName + '/' + name, fn);
				__registerDerived(moduleName + '/' + name, fn);
			} else if (fn?.__isEffect) {
				__registerEffect(moduleName + '/' + name, fn);
			} else if (fn?.__isAggregate) {
				if (fn.__windowStreams) {
					__registerAggregate(moduleName + '/' + name, fn);
					for (const [wn, winFn] of Object.entries(fn.__windowStreams)) {
						__register(moduleName + '/' + name + '/__window/' + wn, winFn, moduleName);
					}
				} else {
					__register(moduleName + '/' + name, fn);
					__registerAggregate(moduleName + '/' + name, fn);
				}
			} else if (fn?.__isCron) {
				__registerCron(moduleName + '/' + name, fn);
			} else if (fn?.__isLive) {
				__register(moduleName + '/' + name, fn);
			}
		}
		// The plugin does this for a live module when it has run. Here the module may be a plain object.
		_nameRoutes(moduleName, routes);
		// Activate derived/effect/aggregate reactive publish interception
		_activateDerived(platform);
	}

	/**
	 * Create a fake connected user. The connection is open already, so nothing
	 * here decides what an answer of `upgrade()` means: without data it is a
	 * guest, as after an `upgrade()` that returned `{}`.
	 * @param {any} upgradeData - User data (the object that upgrade() returns)
	 * @returns {TestClient}
	 */
	function connect(upgradeData) {
		resume();
		// Every socket gets its own user data, copied from what upgrade
		// returned, as uWS and the adapter do. A test changes the connection's
		// identity in place through `client.userData`.
		const userData = _copyUpgradeData(upgradeData);
		const subscribedTopics = new Set();
		/** @type {Map<string, { resolve: Function, reject: Function }>} */
		const pendingCalls = new Map();
		/** @type {Map<string, { values: any[], events: any[], topic: string | null, error: any }>} */
		const activeStreams = new Map();

		let connected = true;
		let idCounter = 0;
		let uploadStreamCounter = 1;

		/** @type {Map<string, (topic: string, event: string, data: any) => void>} Keyed by request ID */
		const _sendHandlers = new Map();
		/** @type {Map<string, (data: any) => void>} Keyed by 8-char hex upload streamId */
		const _uploadHandlers = new Map();

		const activateListeners = (topic) => {
			const listeners = ws._topicListeners.get(topic);
			if (!listeners) return;
			if (!topicListeners.has(topic)) topicListeners.set(topic, new Set());
			const active = topicListeners.get(topic);
			for (const cb of listeners) active.add(cb);
		};
		const deactivateListeners = (topic) => {
			const active = topicListeners.get(topic);
			if (!active) return;
			const listeners = ws._topicListeners.get(topic);
			if (listeners) for (const cb of listeners) active.delete(cb);
			if (active.size === 0) topicListeners.delete(topic);
		};

		const ws = {
			getUserData: () => userData,
			subscribe: (topic) => {
				if (!connected) throw new Error('Disconnected');
				if (subscribedTopics.has(topic)) return true;
				subscribedTopics.add(topic);
				if (!topicSubscribers.has(topic)) topicSubscribers.set(topic, new Set());
				topicSubscribers.get(topic).add(ws);
				activateListeners(topic);
				return true;
			},
			unsubscribe: (topic) => {
				subscribedTopics.delete(topic);
				const sockets = topicSubscribers.get(topic);
				sockets?.delete(ws);
				if (sockets?.size === 0) topicSubscribers.delete(topic);
				deactivateListeners(topic);
				return true;
			},
			isSubscribed: (topic) => subscribedTopics.has(topic),
			getTopics: () => [...subscribedTopics],
			_topics: subscribedTopics,
			/** @type {Map<string, Set<(envelope: any) => void>>} Local listeners receive each socket delivery once. */
			_topicListeners: new Map(),
			/** @type {Set<(message: { topic: string, event: string, data: any }) => void>} onMessage listeners */
			_rawListeners: new Set(),
			_connected: true,
			_counted: true,
			_onSend: null,
			_sendHandlers,
			_uploadHandlers
		};
		const initConnectionSlots = () => {
			const subs = new Set();
			_registryStates().set(subs, REGISTRY_UNACCOUNTED);
			_defineSlot(userData, WS_SUBSCRIPTIONS, subs);
			_defineSlot(userData, WS_PENDING_SUBSCRIBES, undefined);
			_defineSlot(userData, WS_PENDING_SUBSCRIBES_TOTAL, 0);
			_defineSlot(userData, WS_PLATFORM, platform);
			wsSlots.set(ws, userData);
		};
		initConnectionSlots();
		// A new socket starts with its own admission state, also when the test
		// hands it an object an earlier, closed connection used.
		_openRpcConnection(userData, ws, true);

		platform.connections++;
		allConnections.push(ws);

		/**
		 * Call a live() function.
		 * @param {string} path - e.g. 'chat/sendMessage'
		 * @param {...any} args
		 * @returns {Promise<any>}
		 */
		function call(path, ...args) {
			if (!connected) return Promise.reject(new Error('Disconnected'));
			resume();
			if (!allConnections.includes(ws)) allConnections.push(ws);

			return new Promise((resolve, reject) => {
				const id = 'test-' + (idCounter++).toString(36);
				pendingCalls.set(id, { resolve, reject });

				_sendHandlers.set(id, (topic, event, data) => {
					if (topic !== '__rpc' || event !== id) return;
					_sendHandlers.delete(id);
					const entry = pendingCalls.get(id);
					if (!entry) return;
					pendingCalls.delete(id);

					if (data && data.ok) {
						entry.resolve(data.data);
					} else if (data) {
						const err = new LiveError(data.code || 'UNKNOWN', data.error || 'Unknown error', data);
						if (data.issues) /** @type {any} */ (err).issues = data.issues;
						entry.reject(err);
					}
				});

				// Legacy single-slot for backward compat with tests that read ws._onSend
				ws._onSend = (topic, event, data) => {
					const handler = _sendHandlers.get(event);
					if (handler) handler(topic, event, data);
				};

				const msg = { rpc: path, id, args };
				const buf = textEncoder.encode(JSON.stringify(msg)).buffer;
				handleRpc(ws, buf, platform);
			});
		}

		/**
		 * Subscribe to a live.stream().
		 * @param {string} path - e.g. 'chat/messages'
		 * @param {...any} args
		 * @returns {TestStream}
		 */
		function subscribe(path, ...args) {
			if (!connected) throw new Error('Disconnected');
			resume();
			if (!allConnections.includes(ws)) allConnections.push(ws);

			/** @type {{ values: any[], events: any[], topic: string | null, error: any, hasMore: boolean, cursor: any }} */
			const state = { values: [], events: [], topic: null, error: null, hasMore: false, cursor: null };
			const streamId = 'test-' + (idCounter++).toString(36);

			/** Frames the subscription delivered between the attach frame and the snapshot. @type {any[]} */
			let attachBuffer = [];
			let attached = false;
			const applyEnvelope = (envelope) => {
				state.events.push(envelope);
				if (envelope.event === 'refreshed') {
					const page = isPage(envelope.data) ? envelope.data : null;
					state.hasMore = page?.hasMore ?? false;
					state.cursor = page?.cursor ?? null;
					if (page) envelope = { event: 'refreshed', data: page.data };
				}
				const current = state.values.length > 0 ? state.values[state.values.length - 1] : undefined;
				const merged = _applyTestMerge(current, envelope, state._merge, state._key, state._mergeOpts);
				state.values.push(merged);
			};
			// Match browser topic fan-out: local listeners belong to streams,
			// independently of which subscribe acquired a socket topic ref.
			let listenerTopic = null;
			const cb = (envelope) => {
				if (!attached) { attachBuffer.push(envelope); return; }
				applyEnvelope(envelope);
			};
			const releaseTopic = () => {
				if (!listenerTopic) return;
				const active = topicListeners.get(listenerTopic);
				active?.delete(cb);
				if (active?.size === 0) topicListeners.delete(listenerTopic);
				const listeners = ws._topicListeners.get(listenerTopic);
				listeners?.delete(cb);
				if (listeners?.size === 0) ws._topicListeners.delete(listenerTopic);
				listenerTopic = null;
			};
			const listenTopic = (topic) => {
				if (listenerTopic === topic) return;
				releaseTopic();
				listenerTopic = topic;
				if (!ws._topicListeners.has(topic)) ws._topicListeners.set(topic, new Set());
				ws._topicListeners.get(topic).add(cb);
				if (subscribedTopics.has(topic)) {
					if (!topicListeners.has(topic)) topicListeners.set(topic, new Set());
					topicListeners.get(topic).add(cb);
				}
			};

			_sendHandlers.set(streamId, (topic, event, data) => {
				if (topic !== '__rpc' || event !== streamId) return;
				// Early attach: the server names the wire topic before it subscribes
				// the socket; listen now so frames delivered ahead of
				// the snapshot buffer instead of being lost. The handler stays for
				// the real response.
				if (data && data.attach === true) {
					state.topic = data.topic || null;
					if (state.topic) listenTopic(state.topic);
					return;
				}
				_sendHandlers.delete(streamId);

				if (data && data.ok) {
					state.topic = data.topic || null;
					const merge = data.merge || 'crud';
					state._merge = merge;
					state._key = data.key || 'id';
					state._mergeOpts = { prepend: data.prepend, max: data.max, rowVersion: data.rowVersion };
					const initial = (merge === 'crud' || merge === 'presence' || merge === 'cursor')
						? sanitizeRowData(data.data)
						: data.data;
					state.values.push(initial);
					if (data.hasMore !== undefined) state.hasMore = data.hasMore;
					if (data.cursor !== undefined) state.cursor = data.cursor;

					// An attach frame already issued this stream's listener; a
					// client that did not get one (or a server that sent none)
					// listens here instead.
					if (state.topic) listenTopic(state.topic);
					attached = true;
					for (const envelope of attachBuffer) applyEnvelope(envelope);
					attachBuffer = [];
				} else if (data) {
					releaseTopic();
					attachBuffer = [];
					state.error = new LiveError(data.code || 'UNKNOWN', data.error || 'Unknown error', data);
				}
			});

			ws._onSend = (topic, event, data) => {
				const handler = _sendHandlers.get(event);
				if (handler) handler(topic, event, data);
			};

			const msg = { rpc: path, id: streamId, args, stream: true, attach: true };
			const buf = textEncoder.encode(JSON.stringify(msg)).buffer;
			handleRpc(ws, buf, platform);

			return {
				get value() { return state.values.length > 0 ? state.values[state.values.length - 1] : undefined; },
				get error() { return state.error; },
				get topic() { return state.topic; },
				get events() { return state.events; },
				get hasMore() { return state.hasMore; },
				/**
				 * Wait for a value matching a predicate.
				 * @param {(value: any) => boolean} predicate
				 * @param {number} [timeout]
				 * @returns {Promise<any>}
				 */
				async waitFor(predicate, timeout = 5000) {
					const start = Date.now();
					while (Date.now() - start < timeout) {
						const val = state.values.length > 0 ? state.values[state.values.length - 1] : undefined;
						if (val !== undefined && predicate(val)) return val;
						await new Promise(r => setTimeout(r, 10));
					}
					throw new Error(`waitFor timed out after ${timeout}ms`);
				},
				/**
				 * Simulate a server-side publish on this stream's topic. Resolves
				 * the stream's `topic` (set after the server's initial reply) and
				 * forwards the event to `env.platform.publish(topic, event, data)`.
				 * Throws if the stream's topic is not yet known.
				 * @param {string} event
				 * @param {any} data
				 */
				simulatePublish(event, data) {
					if (!state.topic) {
						throw new Error('[svelte-realtime] simulatePublish: stream has no topic yet - await the initial subscribe before publishing');
					}
					platform.publish(state.topic, event, data);
				}
			};
		}

		/**
		 * Call a live.binary() function.
		 * @param {string} path
		 * @param {ArrayBuffer | ArrayBufferView} buffer
		 * @param {...any} args
		 * @returns {Promise<any>}
		 */
		function binary(path, buffer, ...args) {
			if (!connected) return Promise.reject(new Error('Disconnected'));
			resume();
			if (!allConnections.includes(ws)) allConnections.push(ws);

			return new Promise((resolve, reject) => {
				const id = 'test-' + (idCounter++).toString(36);
				pendingCalls.set(id, { resolve, reject });

				_sendHandlers.set(id, (topic, event, data) => {
					if (topic !== '__rpc' || event !== id) return;
					_sendHandlers.delete(id);
					const entry = pendingCalls.get(id);
					if (!entry) return;
					pendingCalls.delete(id);

					if (data && data.ok) {
						entry.resolve(data.data);
					} else if (data) {
						entry.reject(new LiveError(data.code || 'UNKNOWN', data.error || 'Unknown error', data));
					}
				});

				ws._onSend = (topic, event, data) => {
					const handler = _sendHandlers.get(event);
					if (handler) handler(topic, event, data);
				};

				const header = JSON.stringify({ rpc: path, id, args: args.length > 0 ? args : undefined });
				const headerBytes = textEncoder.encode(header);
				if (headerBytes.length > 0xFFFF) {
					pendingCalls.delete(id);
					_sendHandlers.delete(id);
					reject(new LiveError('PAYLOAD_TOO_LARGE', 'Binary RPC header exceeds 65535 bytes'));
					return;
				}
				const bufBytes = ArrayBuffer.isView(buffer)
					? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
					: new Uint8Array(buffer);
				const frame = new Uint8Array(3 + headerBytes.length + bufBytes.length);
				frame[0] = 0x00;
				frame[1] = (headerBytes.length >> 8) & 0xFF;
				frame[2] = headerBytes.length & 0xFF;
				frame.set(headerBytes, 3);
				frame.set(bufBytes, 3 + headerBytes.length);

				handleRpc(ws, frame.buffer, platform);
			});
		}

		/**
		 * Call a `live.upload()` endpoint using the real credit-mode upload wire
		 * protocol (`0x01` chunk frames + `{ flow: 1, creditEnd }` backpressure).
		 * @param {string} path - Upload endpoint path (e.g. 'files/avatar')
		 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | string} source
		 * @param {...any} args
		 * @returns {Promise<any>}
		 */
		function upload(path, source, ...args) {
			if (!connected) return Promise.reject(new Error('Disconnected'));
			resume();
			if (!allConnections.includes(ws)) allConnections.push(ws);

			let headerBytes;
			try {
				headerBytes = textEncoder.encode(JSON.stringify({ path, args }));
			} catch (err) {
				return Promise.reject(err);
			}
			if (headerBytes.byteLength > 0xFFFF) {
				return Promise.reject(new LiveError('PAYLOAD_TOO_LARGE', 'Upload header exceeds 65535 bytes'));
			}

			const maxPayload = platform.maxPayloadLength > 0 ? platform.maxPayloadLength : 64 * 1024;
			if (platform.maxPayloadLength > 0 && 12 + headerBytes.byteLength > maxPayload) {
				return Promise.reject(new LiveError('PAYLOAD_TOO_LARGE', 'Upload header exceeds platform.maxPayloadLength'));
			}
			const firstChunkMax = platform.maxPayloadLength > 0
				? Math.min(64 * 1024, maxPayload - 12 - headerBytes.byteLength)
				: 64 * 1024;
			const nextChunkMax = platform.maxPayloadLength > 0
				? Math.min(64 * 1024, maxPayload - 10)
				: 64 * 1024;
			if (nextChunkMax < 1) {
				return Promise.reject(new LiveError('PAYLOAD_TOO_LARGE', 'platform.maxPayloadLength is too small for upload frames'));
			}

			const toBytes = (chunk) => {
				if (chunk instanceof Uint8Array) return chunk;
				if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
				if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
				if (typeof chunk === 'string') return textEncoder.encode(chunk);
				throw new TypeError('[svelte-realtime] client.upload() stream chunks must be Uint8Array, ArrayBuffer, ArrayBufferView, or string');
			};

			const streamId = (uploadStreamCounter++) >>> 0;
			const streamIdHex = streamId.toString(16).padStart(8, '0');

			return new Promise((resolve, reject) => {
				let settled = false;
				let started = false;
				let creditEnd = 1;
				/** @type {(() => void) | null} */
				let wakeCredit = null;
				/** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
				let activeReader = null;
				/** @type {AsyncIterator<any> | null} */
				let activeIterator = null;

				const releaseSource = () => {
					if (activeReader) {
						const reader = activeReader;
						activeReader = null;
						reader.cancel().catch(() => {}).finally(() => {
							try { reader.releaseLock(); } catch {}
						});
					}
					if (activeIterator) {
						const iter = activeIterator;
						activeIterator = null;
						if (typeof iter.return === 'function') {
							Promise.resolve().then(() => iter.return()).catch(() => {});
						}
					}
				};

				const settle = (ok, value) => {
					if (settled) return;
					settled = true;
					_uploadHandlers.delete(streamIdHex);
					if (wakeCredit) { const fn = wakeCredit; wakeCredit = null; fn(); }
					releaseSource();
					if (ok) resolve(value);
					else reject(value);
				};

				const sendCancel = () => {
					if (!started || !connected) return;
					const ctrl = new Uint8Array(6);
					const view = new DataView(ctrl.buffer);
					ctrl[0] = 0x02;
					ctrl[1] = 0x10;
					view.setUint32(2, streamId);
					handleRpc(ws, ctrl.buffer, platform);
				};

				_uploadHandlers.set(streamIdHex, (data) => {
					if (!data || typeof data !== 'object') return;
					if (data.flow === 1 && typeof data.creditEnd === 'number') {
						if (data.creditEnd > creditEnd) creditEnd = data.creditEnd;
						if (wakeCredit) { const fn = wakeCredit; wakeCredit = null; fn(); }
						return;
					}
					if (data.ok) {
						settle(true, data.data);
					} else {
						const err = new LiveError(data.code || 'UNKNOWN', data.error || 'Unknown error', data);
						if (data.issues !== undefined) /** @type {any} */ (err).issues = data.issues;
						if (data.retryAfter !== undefined) /** @type {any} */ (err).retryAfter = data.retryAfter;
						settle(false, err);
					}
				});

				const sendChunk = (seq, payload, isLast) => {
					const hasArgs = seq === 0;
					const headerLen = hasArgs ? 2 + headerBytes.byteLength : 0;
					const frame = new Uint8Array(10 + headerLen + payload.byteLength);
					const view = new DataView(frame.buffer);
					frame[0] = 0x01;
					frame[1] = (hasArgs ? 0x01 : 0) | (isLast ? 0x02 : 0);
					view.setUint32(2, streamId);
					view.setUint32(6, seq);
					let offset = 10;
					if (hasArgs) {
						view.setUint16(10, headerBytes.byteLength);
						frame.set(headerBytes, 12);
						offset = 12 + headerBytes.byteLength;
						started = true;
					}
					if (payload.byteLength > 0) frame.set(payload, offset);
					handleRpc(ws, frame.buffer, platform);
				};

				const waitForCredit = async (seq) => {
					while (!settled && seq >= creditEnd) {
						await new Promise((r) => { wakeCredit = r; });
					}
				};

				/** @returns {AsyncGenerator<Uint8Array>} */
				async function* iterateSource() {
					if (typeof source === 'string' || source instanceof Uint8Array || ArrayBuffer.isView(source) || source instanceof ArrayBuffer) {
						yield toBytes(source);
						return;
					}
					if (typeof Blob !== 'undefined' && source instanceof Blob) {
						yield new Uint8Array(await source.arrayBuffer());
						return;
					}
					if (source && typeof /** @type {any} */ (source).getReader === 'function') {
						const reader = /** @type {ReadableStream<Uint8Array>} */ (source).getReader();
						activeReader = reader;
						try {
							for (;;) {
								const { value, done } = await reader.read();
								if (done || settled) break;
								if (value != null) yield toBytes(value);
							}
						} finally {
							if (activeReader === reader) activeReader = null;
							try { reader.releaseLock(); } catch {}
						}
						return;
					}
					if (source && typeof /** @type {any} */ (source)[Symbol.asyncIterator] === 'function') {
						const iter = /** @type {AsyncIterable<any>} */ (source)[Symbol.asyncIterator]();
						activeIterator = iter;
						try {
							for (;;) {
								const step = await iter.next();
								if (step.done || settled) break;
								if (step.value != null) yield toBytes(step.value);
							}
						} finally {
							if (activeIterator === iter) activeIterator = null;
						}
						return;
					}
					throw new TypeError('[svelte-realtime] client.upload() expects a Uint8Array, ArrayBuffer, ArrayBufferView, Blob, ReadableStream, AsyncIterable, or string');
				}

				(async () => {
					let seq = 0;
					const isBuffered = typeof source === 'string' || source instanceof Uint8Array || ArrayBuffer.isView(source) || source instanceof ArrayBuffer || (typeof Blob !== 'undefined' && source instanceof Blob);
					const chunkCapFor = (chunkSeq) => chunkSeq === 0 ? firstChunkMax : nextChunkMax;
					if (isBuffered) {
						/** @type {Uint8Array} */
						let full = new Uint8Array(0);
						for await (const piece of iterateSource()) {
							if (settled) return;
							full = piece;
						}
						if (settled) return;
						if (full.byteLength === 0) {
							await waitForCredit(0);
							if (settled) return;
							sendChunk(0, full, true);
							return;
						}
						let pos = 0;
						while (pos < full.byteLength) {
							const cap = chunkCapFor(seq);
							const end = cap === 0 ? pos : Math.min(full.byteLength, pos + cap);
							const isLast = end >= full.byteLength;
							await waitForCredit(seq);
							if (settled) return;
							sendChunk(seq++, full.subarray(pos, end), isLast);
							pos = end;
						}
					} else {
						if (firstChunkMax === 0) {
							await waitForCredit(0);
							if (settled) return;
							sendChunk(seq++, new Uint8Array(0), false);
						}
						for await (const piece of iterateSource()) {
							if (settled) return;
							if (piece.byteLength === 0) continue;
							let pos = 0;
							while (pos < piece.byteLength) {
								const cap = chunkCapFor(seq);
								const end = Math.min(piece.byteLength, pos + cap);
								await waitForCredit(seq);
								if (settled) return;
								sendChunk(seq++, piece.subarray(pos, end), false);
								pos = end;
							}
						}
						if (settled) return;
						await waitForCredit(seq);
						if (settled) return;
						sendChunk(seq, new Uint8Array(0), true);
					}
				})().catch((err) => {
					const shouldCancel = !settled;
					settle(false, err);
					if (shouldCancel) sendCancel();
				});
			});
		}

		function disconnect() {
			connected = false;
			ws._connected = false;
			const carrier = wsSlots.get(ws);
			const subs = carrier?.[WS_SUBSCRIPTIONS];
			if (subs instanceof Set) _registryStates().set(subs, REGISTRY_SETTLED);
			if (carrier) {
				carrier[WS_PENDING_SUBSCRIBES] = undefined;
				carrier[WS_PENDING_SUBSCRIBES_TOTAL] = 0;
			}
			if (ws._counted) {
				ws._counted = false;
				platform.connections = Math.max(0, platform.connections - 1);
			}
			for (const [id, entry] of pendingCalls) {
				entry.reject(new LiveError('DISCONNECTED', 'WebSocket connection lost'));
			}
			pendingCalls.clear();
			// Set error on any in-flight stream opens still waiting for a response
			for (const [streamId, handler] of _sendHandlers) {
				// Trigger the handler with an error response so stream state gets set
				handler('__rpc', streamId, { ok: false, code: 'DISCONNECTED', error: 'WebSocket connection lost' });
			}
			_sendHandlers.clear();
			for (const [, handler] of [..._uploadHandlers]) {
				handler({ ok: false, code: 'DISCONNECTED', error: 'WebSocket connection lost' });
			}
			_uploadHandlers.clear();
			ws._onSend = null;
			ws._rawListeners.clear();
			close(ws, { platform, code: 1000, subscriptions: new Set(subs instanceof Set ? subs : subscribedTopics) });
			for (const topic of new Set([...subscribedTopics, ...ws._topicListeners.keys()])) {
				deactivateListeners(topic);
				const sockets = topicSubscribers.get(topic);
				sockets?.delete(ws);
				if (sockets?.size === 0) topicSubscribers.delete(topic);
			}
			ws._topicListeners.clear();
			subscribedTopics.clear();
		}

		function reconnect() {
			resume();
			connected = true;
			ws._connected = true;
			initConnectionSlots();
			if (!allConnections.includes(ws)) allConnections.push(ws);
			if (!ws._counted) {
				ws._counted = true;
				platform.connections++;
			}
			// A reconnect reuses the harness socket object: clear closed-socket
			// marks and install fresh admission state.
			_closedWs.delete(ws);
			_unretireEnumSocket(ws);
			_reopenCursorSocket(ws);
			_rpcClosedSockets.delete(ws);
			_openRpcConnection(userData, ws, true);
		}

		/**
		 * Deliver an encoded client frame (JSON text bytes, binary RPC, upload
		 * chunk or control frame) through the real server dispatcher.
		 * @param {ArrayBuffer} data
		 */
		function sendRaw(data) {
			if (!connected) throw new Error('Disconnected');
			resume();
			if (!allConnections.includes(ws)) allConnections.push(ws);
			handleRpc(ws, data, platform);
		}

		/**
		 * Observe every message the server sends to this connection directly.
		 * @param {(message: { topic: string, event: string, data: any }) => void} listener
		 * @returns {() => void}
		 */
		function onMessage(listener) {
			ws._rawListeners.add(listener);
			return () => { ws._rawListeners.delete(listener); };
		}

		return { call, subscribe, binary, upload, sendRaw, onMessage, disconnect, reconnect, userData };
	}

	/**
	 * @deprecated This method does nothing. Use your test runner's fake timers.
	 * @param {number} [_ms]
	 */
	function tick(_ms) {
		// Retained for callers of the original testing API.
	}

	function cleanup() {
		if (!suspended) {
			_withoutReload(() => {
				for (const record of registrations.values()) {
					_releaseRegistration(record);
					if (record.kind === 'aggregate') record.aggregate = record.value ?? record.aggregate;
					record.value = undefined;
					// Scheduled jobs end here. The rest can be brought back.
					if (record.kind === 'cron') registrations.delete(record.key);
				}
			});
			suspended = registrations.size > 0;
		}
		for (const conn of allConnections) {
			if (conn._connected) {
				const subs = new Set(conn._topics);
				_hookPlatform.run(platform, () => {
					_cleanupTestConnection(conn, { platform, subscriptions: subs });
				});
			}
			if (conn._uploadHandlers?.size) {
				for (const [, handler] of [...conn._uploadHandlers]) {
					handler({ ok: false, code: 'DISCONNECTED', error: 'Test environment cleaned up' });
				}
				conn._uploadHandlers.clear();
			}
			conn._topics?.clear();
			const carrier = wsSlots.get(conn);
			if (carrier) {
				const subs = carrier[WS_SUBSCRIPTIONS];
				if (subs instanceof Set) subs.clear();
				carrier[WS_PENDING_SUBSCRIBES] = undefined;
				carrier[WS_PENDING_SUBSCRIBES_TOTAL] = 0;
			}
			conn._counted = false;
			conn._rawListeners?.clear();
			conn._topicListeners?.clear();
		}
		topicSubscribers.clear();
		topicListeners.clear();
		allConnections.length = 0;
		platform.connections = 0;
	}

	const chaos = {
		set(config) { _applyChaos(config); },
		disable() { _applyChaos(null); },
		get config() { return chaosConfig; },
		get dropped() { return chaosDropped; },
		resetCounter() { chaosDropped = 0; }
	};

	// Give tests a stable view over the runtime platform. Even a saved view
	// can publish after cleanup, while inspecting connections stays inert.
	// Keep the base platform as the prototype for reactive publish wrapping.
	const testPlatform = new Proxy(platform, {
		getPrototypeOf: () => platform,
		get(target, key) {
			const value = Reflect.get(target, key);
			if (!suspended || (key !== 'publish' && key !== 'batch' && key !== 'topic') || typeof value !== 'function' || _hookPlatform.getStore() === platform) return value;
			// A proxy keeps the properties of a spy installed on the platform.
			return new Proxy(value, {
				apply(publish, _receiver, args) {
					resume();
					return Reflect.apply(publish, platform, args);
				}
			});
		}
	});
	return { register, connect, tick, cleanup, platform: testPlatform, chaos };
}

/**
 * @typedef {object} TestEnv
 * @property {(moduleName: string, moduleExports: Record<string, any>) => void} register
 * @property {(userData: any) => TestClient} connect
 * @property {(ms?: number) => void} tick
 * @property {() => void} cleanup
 * @property {any} platform
 * @property {TestChaos} chaos
 */

/**
 * @typedef {object} TestChaos
 * @property {(config: { dropRate?: number, seed?: string } | null) => void} set
 * @property {() => void} disable
 * @property {{ dropRate: number, seed: string | null } | null} config
 * @property {number} dropped
 * @property {() => void} resetCounter
 */

/**
 * @typedef {object} TestClient
 * @property {(path: string, ...args: any[]) => Promise<any>} call
 * @property {(path: string, ...args: any[]) => TestStream} subscribe
 * @property {(path: string, buffer: ArrayBuffer | ArrayBufferView, ...args: any[]) => Promise<any>} binary
 * @property {(path: string, source: Uint8Array | ArrayBuffer | ArrayBufferView | Blob | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array> | string, ...args: any[]) => Promise<any>} upload
 * @property {(data: ArrayBuffer) => void} sendRaw
 * @property {(listener: (message: { topic: string, event: string, data: any }) => void) => () => void} onMessage
 * @property {() => void} disconnect
 * @property {any} userData - this socket's own user data; change it to change the connection's identity
 * @property {() => void} reconnect
 */

/**
 * @typedef {object} TestStream
 * @property {any} value
 * @property {any} error
 * @property {string | null} topic
 * @property {Array<{ event: string, data: any }>} events
 * @property {boolean} hasMore
 * @property {(predicate: (value: any) => boolean, timeout?: number) => Promise<any>} waitFor
 * @property {(event: string, data: any) => void} simulatePublish
 */

/**
 * Give each accepted test connection its own adapter-shaped user data.
 * @param {any} source
 */
function _copyUpgradeData(source) {
	const copy = source !== null && typeof source === 'object' ? { ...source } : {};
	if (!copy.remoteAddress) copy.remoteAddress = '127.0.0.1';
	return copy;
}
