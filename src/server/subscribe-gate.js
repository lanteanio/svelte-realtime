// @ts-check
import { _IS_DEV } from './env.js';
import { microtask } from '../shared/runtime.js';
import { _isTenancyEnabled, _resolveTenant, _TENANT_TOPIC_NS } from './tenant.js';
import { _armWireSubscribeStatus } from './reactive.js';
import { hasPlatformCapability } from './platform-contract.js';

/**
 * The adapter's marker for a hook that never takes the topic decision away from
 * the adapter's own wire-subscribe gate. A registry symbol, shared with the
 * adapter's plugins.
 */
const SIDE_EFFECT_ONLY = Symbol.for('adapter-uws.hook.side-effect-only');

/** The code a tenant-scoped server subscribe fails with when the hooks are not in the subscribe path. */
export const TENANT_GUARD_REQUIRED = 'TENANT_GUARD_REQUIRED';

/**
 * Server-side subscribes of tenant-scoped connections that are waiting for the
 * adapter's subscribe hook chain: socket -> wire topic -> Set<token>. One fresh
 * token per `_beginGuardedSubscribe` call keeps concurrent subscribes to the
 * same `(ws, topic)` isolated when one fails or cancels before another settles.
 * @type {WeakMap<object, Map<string, Set<{ ran: boolean }>>>}
 */
const _pendingGuards = new WeakMap();

/**
 * Topics whose current membership on a socket was admitted through the
 * subscribe hooks from `realtime()` (or `_scopeSubscribe` in test harnesses):
 * socket -> Map<wire topic, true | { entry: { epoch: number, inflight: number, granted: boolean }, epoch: number }>.
 * Existing adapter membership without a verified entry here has no guard
 * provenance and is never trusted by `_beginGuardedSubscribe`.
 * @type {WeakMap<object, Map<string, true | { entry: { epoch: number, inflight: number, granted: boolean }, epoch: number }>>}
 */
const _guardedTopics = new WeakMap();

let _warnedGuardMissing = false;

/** The adapter's per-connection subscription registry, a registered slot. */
const WS_SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');

/** The adapter's per-connection pending-subscribe registry, a registered slot. */
const WS_PENDING_SUBSCRIBES = Symbol.for('adapter-uws.ws.pending-subscribes');

/**
 * Whether the socket already holds `topic`.
 * @param {any} ws
 * @param {string} topic
 */
function _holdsTopic(ws, topic) {
	try {
		const subs = ws.getUserData()?.[WS_SUBSCRIPTIONS];
		if (subs instanceof Set) return subs.has(topic);
		return typeof ws.isSubscribed === 'function' && ws.isSubscribed(topic) === true;
	} catch {
		return false;
	}
}

/**
 * Capture the adapter's current ungranted pending-subscribe record for
 * `(ws, topic)` before an async hook runs, so only a subscribe attempt that
 * actually settles as granted at the same epoch can establish provenance.
 * Returns null for preflight checks (`platform.checkSubscribe`), non-adapter
 * mocks, or topics already held before this attempt enrolled.
 * @param {any} ws
 * @param {string} topic
 * @returns {{ entry: { epoch: number, inflight: number, granted: boolean }, epoch: number } | null}
 */
function _capturePendingAdapterSubscribe(ws, topic) {
	if (!_isTenancyEnabled() || !ws || typeof ws !== 'object') return null;
	let ud;
	try { ud = ws.getUserData?.(); } catch { return null; }
	if (!(ud?.[WS_SUBSCRIPTIONS] instanceof Set)) return null;
	const pending = ud[WS_PENDING_SUBSCRIBES];
	if (!(pending instanceof Map)) return null;
	const entry = pending.get(topic);
	if (!entry || typeof entry !== 'object' || typeof entry.epoch !== 'number' || typeof entry.inflight !== 'number' || entry.granted === true) return null;
	return { entry, epoch: entry.epoch };
}

/** @param {any} ws @param {string} topic */
function _hasGuardedTopic(ws, topic) {
	const topics = _guardedTopics.get(ws);
	const record = topics?.get(topic);
	if (record === undefined) return false;
	if (record === true) return true;
	if (record.entry.granted === true && record.entry.epoch === record.epoch) {
		topics.set(topic, true);
		return true;
	}
	if (record.entry.inflight <= 0 || record.entry.epoch !== record.epoch) {
		topics.delete(topic);
		if (topics.size === 0) _guardedTopics.delete(ws);
	}
	return false;
}

/**
 * Whether an in-flight guarded server subscribe for `(ws, topic)` already
 * passed the `realtime()` hooks (covers the microtask between adapter
 * membership installation and `_endGuardedSubscribe`).
 * @param {any} ws
 * @param {string} topic
 */
function _hasCompletedPendingGuard(ws, topic) {
	const tokens = _pendingGuards.get(ws)?.get(topic);
	if (!tokens) return false;
	for (const token of tokens) {
		if (token.ran) return true;
	}
	return false;
}

/**
 * @param {any} ws
 * @param {string} topic
 * @param {true | { entry: { epoch: number, inflight: number, granted: boolean }, epoch: number }} record
 */
function _recordGuardedTopic(ws, topic, record = true) {
	if (!_isTenancyEnabled() || !ws || typeof ws !== 'object') return;
	let topics = _guardedTopics.get(ws);
	if (!topics) { topics = new Map(); _guardedTopics.set(ws, topics); }
	topics.set(topic, record);
}

/**
 * Drop recorded tenant-guard provenance for one topic on a socket, or for the
 * whole socket when `topic` is omitted (socket close).
 * @param {any} ws
 * @param {string} [topic]
 */
export function _forgetGuardedTopic(ws, topic) {
	if (!ws || typeof ws !== 'object') return;
	if (topic === undefined) {
		_guardedTopics.delete(ws);
		return;
	}
	const topics = _guardedTopics.get(ws);
	if (!topics) return;
	topics.delete(topic);
	if (topics.size === 0) _guardedTopics.delete(ws);
}

/**
 * Start a server-side subscribe of `topic` for a tenant-scoped connection.
 * Returns null only when the socket already holds the topic AND its membership
 * has verified provenance from the `realtime()` subscribe hooks. A pre-existing
 * membership without that provenance still gets a fresh pending token so
 * `_endGuardedSubscribe` refuses it when the adapter skips hooks for a held topic.
 * @param {object} ws
 * @param {string} topic
 * @returns {{ ran: boolean } | null}
 */
export function _beginGuardedSubscribe(ws, topic) {
	if (_holdsTopic(ws, topic)) {
		if (_hasGuardedTopic(ws, topic) || _hasCompletedPendingGuard(ws, topic)) return null;
	} else {
		_forgetGuardedTopic(ws, topic);
	}
	let byTopic = _pendingGuards.get(ws);
	if (!byTopic) { byTopic = new Map(); _pendingGuards.set(ws, byTopic); }
	let tokens = byTopic.get(topic);
	if (!tokens) { tokens = new Set(); byTopic.set(topic, tokens); }
	const token = { ran: false };
	tokens.add(token);
	return token;
}

/**
 * End a server-side subscribe started with `_beginGuardedSubscribe`. Returns
 * the refusal code when the subscribe was admitted (`denial` is empty) but the
 * hooks from `realtime()` never allowed the topic; a subscribe the adapter
 * refused on its own is not judged.
 * @param {object} ws
 * @param {string} topic
 * @param {{ ran: boolean }} token
 * @param {unknown} denial - what the adapter's subscribe returned
 * @returns {string | null}
 */
export function _endGuardedSubscribe(ws, topic, token, denial) {
	_cancelGuardedSubscribe(ws, topic, token);
	if (denial) {
		if (!_holdsTopic(ws, topic)) _forgetGuardedTopic(ws, topic);
		return null;
	}
	if (token.ran) {
		if (_holdsTopic(ws, topic)) _recordGuardedTopic(ws, topic, true);
		return null;
	}
	_forgetGuardedTopic(ws, topic);
	if (!_warnedGuardMissing) {
		_warnedGuardMissing = true;
		console.warn(
			'[svelte-realtime] Tenant-scoped subscribe refused: the subscribe hooks from realtime() are not in the subscribe path. ' +
			'Export subscribe and subscribeBatch from the realtime() result in src/hooks.ws.js and pass your own ' +
			'gate as realtime({ subscribe }), which then receives the logical topic and ctx.tenantId.'
		);
	}
	return TENANT_GUARD_REQUIRED;
}

/**
 * Drop a pending server-side subscribe whose call failed, without judging it.
 * @param {object} ws
 * @param {string} topic
 * @param {{ ran: boolean }} token
 */
export function _cancelGuardedSubscribe(ws, topic, token) {
	const byTopic = _pendingGuards.get(ws);
	const tokens = byTopic?.get(topic);
	if (tokens && tokens.delete(token)) {
		if (tokens.size === 0) {
			byTopic.delete(topic);
			if (byTopic.size === 0) _pendingGuards.delete(ws);
		}
	}
}

/**
 * Refuse a server-side subscribe the hooks never saw: undo the membership the
 * adapter already granted. Synchronous, so it runs before the caller ends the
 * delivery admission and no frame on the topic is released to the socket.
 * @param {any} platform
 * @param {any} ws
 * @param {string} topic
 */
export function _undoUnguardedSubscribe(platform, ws, topic) {
	_forgetGuardedTopic(ws, topic);
	try {
		if (platform && hasPlatformCapability(platform, 'unsubscribe')) {
			platform.unsubscribe(ws, topic);
			if (ws && typeof ws.isSubscribed === 'function' && ws.isSubscribed(topic) === true && typeof ws.unsubscribe === 'function') {
				ws.unsubscribe(topic);
			}
		} else if (ws && typeof ws.unsubscribe === 'function') {
			ws.unsubscribe(topic);
		}
	} catch { /* a closed socket holds no membership */ }
}

/** The client-facing message of a `TENANT_GUARD_REQUIRED` refusal; the server-side warning names the fix. */
export const TENANT_GUARD_CLIENT_MESSAGE = 'Subscribe refused: the server does not route subscribes through its tenant hooks';

/**
 * Record that the `realtime()` hooks allowed `topic` on `ws`.
 * For guarded server subscribes (`_beginGuardedSubscribe`), marks all pending
 * tokens; provenance is committed in `_endGuardedSubscribe` only if the
 * subscribe lands without denial. For unguarded entry points (`open()`
 * `platform.subscribe` or wire subscribe), binds provenance to the adapter's
 * pending-subscribe record captured before the hook ran so only a settled,
 * non-revoked grant counts.
 * @param {object} ws
 * @param {string} topic
 * @param {{ entry: { epoch: number, inflight: number, granted: boolean }, epoch: number } | null} [capturedPending]
 */
function _markGuarded(ws, topic, capturedPending = null) {
	const tokens = _pendingGuards.get(ws)?.get(topic);
	if (tokens && tokens.size > 0) {
		for (const token of tokens) token.ran = true;
	}
	if (capturedPending && capturedPending.entry.epoch === capturedPending.epoch && capturedPending.entry.granted !== true) {
		if (_guardedTopics.get(ws)?.get(topic) !== true) {
			_recordGuardedTopic(ws, topic, capturedPending);
		}
	}
}

/**
 * The connection's tenant: an id, null when untenanted, or undefined when the
 * resolver failed (every topic is then refused).
 * @param {any} ws
 * @returns {string | null | undefined}
 */
function _connectionTenant(ws) {
	if (!_isTenancyEnabled()) return null;
	try { return _resolveTenant(ws.getUserData()); }
	catch { return undefined; }
}

// These protocols put their type prefix before the tenant-scoped name.
/** @internal Protocol prefixes that precede the tenant segment. */
export const _scopedFrameworkPrefixes = Object.freeze(['__crdt:', '__smooth:', '__smoothcell:']);

/**
 * Scope a requested wire topic to the connection. A tenant-scoped topic of the
 * connection's own tenant yields its logical topic; one of another tenant, or
 * any tenant-scoped topic of an untenanted connection, is refused. Any other
 * topic is returned as is.
 * @param {string} topic
 * @param {string | null | undefined} tenantId - the resolved connection tenant
 * @returns {{ denial: string } | { denial: null, logical: string, tenantId: string | null }}
 */
function _scopeTopic(topic, tenantId) {
	if (tenantId === undefined) return { denial: 'FORBIDDEN' };
	const prefix = typeof topic === 'string' && topic.startsWith('__')
		? _scopedFrameworkPrefixes.find(prefix => topic.startsWith(prefix)) ?? ''
		: '';
	if (typeof topic === 'string' && topic.startsWith(_TENANT_TOPIC_NS, prefix.length)) {
		if (tenantId === null) return { denial: 'FORBIDDEN' };
		const own = _TENANT_TOPIC_NS + tenantId + '/';
		if (!topic.startsWith(own, prefix.length)) return { denial: 'FORBIDDEN' };
		return { denial: null, logical: prefix + topic.slice(prefix.length + own.length), tenantId };
	}
	return { denial: null, logical: topic, tenantId };
}

/**
 * The decision the `subscribe` hook from `realtime()` takes before any
 * application gate, synchronously: a refusal reason, or null after recording
 * that the topic passed the hooks. For harnesses that stand in for the adapter.
 * @param {any} ws
 * @param {string} topic
 * @returns {string | null}
 */
export function _scopeSubscribe(ws, topic) {
	const scoped = _scopeTopic(topic, _connectionTenant(ws));
	if (scoped.denial !== null) return scoped.denial;
	_markGuarded(ws, topic);
	return null;
}

/**
 * Sockets whose very first raw subscribe frame is what armed strict mode on an
 * adapter worker that omitted `init` and `open`. Scoped to the current turn so
 * every topic in a `subscribe-batch` fan-out is refused before `appSubscribe`
 * or `appSubscribeBatch` can run side effects (such as a presence plugin join).
 * @type {WeakSet<object>}
 */
const _armedInSubscribeTurn = new WeakSet();

/** @param {any} ws @param {0 | 1 | 2} status */
function _noteSubscribeArm(ws, status) {
	if (status !== 2 || !ws || typeof ws !== 'object') return;
	try {
		if (!(ws.getUserData?.()?.[WS_SUBSCRIPTIONS] instanceof Set)) return;
	} catch { return; }
	if (!_armedInSubscribeTurn.has(ws)) {
		_armedInSubscribeTurn.add(ws);
		microtask(() => { _armedInSubscribeTurn.delete(ws); });
	}
}

/** @param {any} ws @param {string} topic */
function _isUngrantedPreArmSubscribe(ws, topic) {
	if (!ws || typeof ws !== 'object' || !_armedInSubscribeTurn.has(ws)) return false;
	if (_holdsTopic(ws, topic)) return false;
	const pending = _pendingGuards.get(ws)?.get(topic);
	if (pending && pending.size > 0) return false;
	return true;
}

/**
 * Build the `subscribe` hook `realtime()` returns, and a `subscribeBatch` hook
 * when the application passes a batch gate. Each refuses a tenant-scoped topic
 * outside the connection's own tenant before any application gate runs, then
 * hands the application's gate the logical topic in the same argument
 * position, with the tenant on `ctx.tenantId`. Without an application gate the
 * hook is marked as a side effect, so the adapter's own wire-subscribe gate
 * keeps deciding.
 * @param {((ws: any, topic: string, ctx: any) => any) | undefined} appSubscribe
 * @param {((ws: any, topics: string[], ctx: any) => any) | undefined} appSubscribeBatch
 */
export function _createSubscribeHooks(appSubscribe, appSubscribeBatch) {
	if (appSubscribe !== undefined && typeof appSubscribe !== 'function') {
		throw new Error('[svelte-realtime] realtime({ subscribe }): must be a function (ws, topic, ctx) => boolean | string | void');
	}
	if (appSubscribeBatch !== undefined && typeof appSubscribeBatch !== 'function') {
		throw new Error('[svelte-realtime] realtime({ subscribeBatch }): must be a function (ws, topics, ctx) => Record<string, boolean | string>');
	}

	// The gate also gets the wire topic: a plugin hook it calls, such as a
	// presence or cursor hook that keys its state by topic, needs the
	// tenant-scoped one.
	/** @param {any} ctx @param {string | null} tenantId @param {object} wire */
	const gateCtx = (ctx, tenantId, wire) => Object.assign({}, ctx, { tenantId }, wire);

	/**
	 * @param {any} ws
	 * @param {string} topic
	 * @param {any} ctx
	 */
	async function subscribe(ws, topic, ctx) {
		const armStatus = _armWireSubscribeStatus(ctx?.platform, ws, true);
		if (armStatus === 0) return 'FORBIDDEN';
		_noteSubscribeArm(ws, armStatus);
		if (_isUngrantedPreArmSubscribe(ws, topic)) return 'FORBIDDEN';
		const scoped = _scopeTopic(topic, _connectionTenant(ws));
		if (scoped.denial !== null) return scoped.denial;
		const captured = _capturePendingAdapterSubscribe(ws, topic);
		if (appSubscribe) {
			const raw = appSubscribe(ws, scoped.logical, gateCtx(ctx, scoped.tenantId, { wireTopic: topic }));
			const answer = raw && typeof raw.then === 'function' ? await raw : raw;
			if (answer !== false && typeof answer !== 'string') _markGuarded(ws, topic, captured);
			return answer;
		}
		if (appSubscribeBatch) {
			const raw = appSubscribeBatch(ws, [scoped.logical], gateCtx(ctx, scoped.tenantId, { wireTopics: [topic] }));
			const result = raw && typeof raw.then === 'function' ? await raw : raw;
			const value = result && typeof result === 'object'
				? (Object.prototype.hasOwnProperty.call(result, topic)
					? result[topic]
					: Object.prototype.hasOwnProperty.call(result, scoped.logical)
						? result[scoped.logical]
						: undefined)
				: undefined;
			if (value === false || typeof value === 'string') return value;
			_markGuarded(ws, topic, captured);
			return undefined;
		}
		_markGuarded(ws, topic, captured);
		return undefined;
	}

	/**
	 * @param {any} ws
	 * @param {string[]} topics
	 * @param {any} ctx
	 */
	async function subscribeBatch(ws, topics, ctx) {
		/** @type {Record<string, string | boolean>} */
		const result = Object.create(null);
		const armStatus = _armWireSubscribeStatus(ctx?.platform, ws, true);
		if (armStatus === 0) {
			for (const topic of topics) result[topic] = 'FORBIDDEN';
			return result;
		}
		_noteSubscribeArm(ws, armStatus);
		/** @type {string[]} */
		const logicals = [];
		/** @type {string[]} */
		const wires = [];
		/** @type {Array<{ entry: { epoch: number, inflight: number, granted: boolean }, epoch: number } | null>} */
		const captured = [];
		const connectionTenant = _connectionTenant(ws);
		let tenantId = null;
		for (const topic of topics) {
			if (_isUngrantedPreArmSubscribe(ws, topic)) { result[topic] = 'FORBIDDEN'; continue; }
			const scoped = _scopeTopic(topic, connectionTenant);
			if (scoped.denial !== null) { result[topic] = scoped.denial; continue; }
			tenantId = scoped.tenantId;
			logicals.push(scoped.logical);
			wires.push(topic);
			captured.push(_capturePendingAdapterSubscribe(ws, topic));
		}
		if (logicals.length === 0) return result;
		const raw = /** @type {(ws: any, topics: string[], ctx: any) => any} */ (appSubscribeBatch)(ws, logicals, gateCtx(ctx, tenantId, { wireTopics: wires }));
		const answer = raw && typeof raw.then === 'function' ? await raw : raw;
		if (!answer || typeof answer !== 'object') {
			for (let i = 0; i < wires.length; i++) _markGuarded(ws, wires[i], captured[i]);
			return result;
		}
		/** @type {number[]} */
		const allowed = [];
		for (let i = 0; i < logicals.length; i++) {
			const wire = wires[i];
			const value = Object.prototype.hasOwnProperty.call(answer, wire)
				? answer[wire]
				: Object.prototype.hasOwnProperty.call(answer, logicals[i])
					? answer[logicals[i]]
					: undefined;
			if (value === false || typeof value === 'string') result[wire] = value;
			else allowed.push(i);
		}
		for (let i = 0; i < allowed.length; i++) {
			const idx = allowed[i];
			_markGuarded(ws, wires[idx], captured[idx]);
		}
		return result;
	}

	if (!appSubscribe && !appSubscribeBatch) /** @type {any} */ (subscribe)[SIDE_EFFECT_ONLY] = true;
	// The adapter routes every subscribe through an exported batch hook. Only
	// an application batch gate gets one, so an application `subscribe` placed
	// beside the realtime() hooks is never shadowed by a batch hook it did not
	// write.
	return { subscribe, subscribeBatch: appSubscribeBatch ? subscribeBatch : undefined };
}
