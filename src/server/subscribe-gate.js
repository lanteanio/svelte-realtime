// @ts-check
import * as adapterSubscriptions from 'svelte-adapter-uws/subscriptions';
import { _IS_DEV } from './env.js';
import { microtask } from '../shared/runtime.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { _isTenancyEnabled, _resolveTenant, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS } from './tenant.js';
import { _armWireSubscribeStatus } from './reactive.js';
import { hasPlatformCapability } from './platform-contract.js';
import { _isReadableBatchAnswer, _readSubscribeAnswer } from './subscribe-answer.js';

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

/** @typedef {{ entry: { epoch: number, inflight: number, granted: boolean }, epoch: number, policyRequired?: boolean, policyRan?: boolean }} GuardCandidate */
/** @typedef {{ pending: Map<string, GuardCandidate>, admitted: Set<string>, sweepAt: number }} NativeMembership */
/** @typedef {{ lane: string, prefix: string }} NativeGateContext */
/** @typedef {(ws: any, topic: string, context: NativeGateContext) => string | boolean} NativeGate */
/** @typedef {{ guard: NativeGate, decide: NativeGate, requiresWrapper?: boolean, memberships: WeakMap<object, NativeMembership> }} NativeGateState */

// The adapter registry outlives hooks reloads and compares guard identity.
const NATIVE_TENANT_GATE = Symbol.for('svelte-realtime.tenant-prefix-subscribe-gate');
const globals = /** @type {typeof globalThis & { [NATIVE_TENANT_GATE]?: NativeGateState }} */ (globalThis);
const registerPrefixGate = Reflect.get(adapterSubscriptions, 'registerPrefixSubscribeGate');
const hasPrefixGate = Reflect.get(adapterSubscriptions, 'hasPrefixSubscribeGate');
const observeRemovals = Reflect.get(adapterSubscriptions, 'observeSubscriptionRemovals');

let _warnedGuardMissing = false;
let _warnedUnscoped = false;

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

/**
 * Keep candidates only while the adapter still owns the pending attempt.
 * A denied or revoked attempt never establishes reusable membership.
 * @param {any} ws
 * @param {NativeMembership} memberships
 * @param {string} topic
 * @param {GuardCandidate} candidate
 */
function _settleNativeGuard(ws, memberships, topic, { entry, epoch, policyRequired, policyRan }) {
	if (entry.epoch === epoch) {
		if (entry.granted && (!policyRequired || policyRan) && _holdsTopic(ws, topic)) memberships.admitted.add(topic);
		if (entry.inflight > 0) return;
	}
	memberships.pending.delete(topic);
}

/** @param {any} ws @param {string} topic */
function _hasNativeGuardedTopic(ws, topic) {
	// Native admission proves namespace ownership only. An application
	// policy passed to realtime() must also have run for this membership.
	const native = globals[NATIVE_TENANT_GATE];
	const memberships = native?.memberships.get(ws);
	if (!memberships) return false;
	const candidate = memberships.pending.get(topic);
	if (candidate) _settleNativeGuard(ws, memberships, topic, candidate);
	return memberships.admitted.has(topic);
}

/** @param {any} ws @param {string} topic */
function _hasGuardedTopic(ws, topic) {
	if (_hasNativeGuardedTopic(ws, topic)) return true;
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
 * Read what `platform.subscribe()` answered: null when the socket was
 * subscribed, the reason when the application's subscribe hook refused. A hook
 * may refuse with an empty string. That refusal gets a code here, so that no
 * reader takes it for a grant.
 * @template T
 * @param {T} answer
 * @returns {T | 'FORBIDDEN'}
 */
export const _subscribeAnswer = (answer) => (/** @type {any} */ (answer) === '' ? 'FORBIDDEN' : answer);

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
	if (token.ran || _hasNativeGuardedTopic(ws, topic)) {
		if (token.ran && _holdsTopic(ws, topic)) _recordGuardedTopic(ws, topic, true);
		return null;
	}
	_forgetGuardedTopic(ws, topic);
	if (!_warnedGuardMissing) {
		_warnedGuardMissing = true;
		console.warn(
			'[svelte-realtime] Tenant-scoped subscribe refused: no verified tenant admission for this membership. ' +
			'Export init from realtime() in src/hooks.ws.js to install the native tenant gate. ' +
			'Export subscribe and subscribeBatch from the realtime() result on older adapters and pass your app gate as realtime({ subscribe }).'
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

/**
 * The code a client gets for a refused document or smooth subscribe. A hook
 * that threw decided nothing about access, so the client may ask again.
 * @param {string} denial
 */
export function _denialCode(denial) {
	if (denial === 'UNAUTHENTICATED') return denial;
	return denial === 'INTERNAL_ERROR' ? 'UNAVAILABLE' : 'FORBIDDEN';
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
	// With the native gate, only adapter settlement can finish this record.
	const pending = globals[NATIVE_TENANT_GATE]?.memberships.get(ws)?.pending.get(topic);
	if (pending) {
		if (capturedPending?.entry === pending.entry && capturedPending.epoch === pending.epoch) pending.policyRan = true;
		return;
	}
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
const NATIVE_TENANT_PREFIXES = [_TENANT_TOPIC_NS, _SHARED_TOPIC_NS, ..._scopedFrameworkPrefixes];

/**
 * Scope a requested wire topic to the connection. A tenant-scoped topic of the
 * connection's own tenant yields its logical topic; one of another tenant, or
 * any tenant-scoped topic of an untenanted connection, is refused. Shared
 * surfaces keep the caller's tenant and expose a separate scope. Any wire
 * topic on a tenanted connection lacking `@t/<ownTenant>/` or `@s/` (optionally
 * after a scoped framework prefix) fails closed unless `allowUnscoped` is
 * explicitly enabled, in which case it is tagged with `scope: 'unscoped'`.
 * @param {string} topic
 * @param {string | null | undefined} tenantId - the resolved connection tenant
 * @param {boolean} [allowUnscoped]
 * @returns {{ denial: string } | { denial: null, logical: string, tenantId: string | null, scope: 'tenant' | 'shared' | 'unscoped' }}
 */
function _scopeTopic(topic, tenantId, allowUnscoped = false) {
	if (tenantId === undefined) return { denial: 'FORBIDDEN' };
	const prefix = typeof topic === 'string' && topic.startsWith('__')
		? _scopedFrameworkPrefixes.find(prefix => topic.startsWith(prefix)) ?? ''
		: '';
	if (typeof topic === 'string' && topic.startsWith(_TENANT_TOPIC_NS, prefix.length)) {
		if (tenantId === null) return { denial: 'FORBIDDEN' };
		const own = _TENANT_TOPIC_NS + tenantId + '/';
		if (!topic.startsWith(own, prefix.length)) return { denial: 'FORBIDDEN' };
		const logical = topic.slice(prefix.length + own.length);
		if (!logical || logical.startsWith(_SHARED_TOPIC_NS)) return { denial: 'FORBIDDEN' };
		return { denial: null, logical: prefix + logical, tenantId, scope: 'tenant' };
	}
	if (typeof topic === 'string' && topic.startsWith(_SHARED_TOPIC_NS, prefix.length)) {
		const logical = topic.slice(prefix.length + _SHARED_TOPIC_NS.length);
		if (!logical || logical.startsWith(_TENANT_TOPIC_NS) || logical.startsWith(_SHARED_TOPIC_NS) || logical.startsWith('__')) {
			return { denial: 'FORBIDDEN' };
		}
		return { denial: null, logical: prefix + logical, tenantId, scope: 'shared' };
	}
	if (tenantId !== null) {
		if (!allowUnscoped) {
			// Keep the wire reason stable. Migration advice belongs on the server.
			if (!_warnedUnscoped) {
				_warnedUnscoped = true;
				emitOperationalEvent({
					source: 'svelte-realtime', component: 'server.subscribe', event: 'subscribe.tenant.unscoped', severity: 'warn',
					message: "FORBIDDEN. A tenant connection requested a bare topic. Use scope: 'shared' (@s/) for shared data or realtime({ allowUnscopedTopics: true }) with a gate for legacy topics."
				});
			}
			return { denial: 'FORBIDDEN' };
		}
		return { denial: null, logical: topic, tenantId, scope: 'unscoped' };
	}
	return { denial: null, logical: topic, tenantId, scope: 'tenant' };
}

/** @type {NativeGate} */
function _decideNativeTenantGate(ws, topic, { lane, prefix }) {
	if (prefix !== _TENANT_TOPIC_NS && prefix !== _SHARED_TOPIC_NS &&
		!topic.startsWith(_TENANT_TOPIC_NS, prefix.length) && !topic.startsWith(_SHARED_TOPIC_NS, prefix.length)) return true;
	const scoped = _scopeTopic(topic, _connectionTenant(ws));
	if (scoped.denial !== null) return false;
	// Shared names keep @s/ on direct adapter hooks so a mixed batch can
	// decide separately for the shared and tenant forms of the same name.
	/** @type {true | string} */
	let rewritten = true;
	if (prefix === _TENANT_TOPIC_NS) {
		const logical = scoped.logical;
		// The adapter forbids rewriting into system or already claimed namespaces.
		// Keep the admitted wire name so a Realtime hook can still translate it.
		const slash = logical.startsWith('@') ? logical.indexOf('/') : -1;
		const reserved = logical.startsWith('__') || (slash > 0 && hasPrefixGate(logical.slice(0, slash + 1)));
		if (!reserved) rewritten = logical;
	}
	if (lane === 'check' || lane === 'observer') return rewritten;

	const candidate = _capturePendingAdapterSubscribe(ws, topic);
	const state = globals[NATIVE_TENANT_GATE];
	if (!candidate || !state) return rewritten;
	let memberships = state.memberships.get(ws);
	if (!memberships) {
		/** @type {NativeMembership} */
		const observed = { pending: new Map(), admitted: new Set(), sweepAt: 16 };
		const stop = observeRemovals(ws, (/** @type {string | null} */ removed) => {
			if (removed === null) {
				state.memberships.delete(ws);
			} else {
				// Loader rollback removes membership without revoking a sibling's
				// independent pending authorization.
				const pending = observed.pending.get(removed);
				if (pending && (pending.entry.inflight <= 0 || pending.entry.epoch !== pending.epoch)) {
					observed.pending.delete(removed);
				}
				observed.admitted.delete(removed);
			}
		});
		if (!stop) return false;
		state.memberships.set(ws, observed);
		memberships = observed;
	}
	// Most server requests settle on lookup. Reap denied or unused wire
	// attempts periodically, without rescanning a whole batch per topic.
	if (memberships.pending.size >= memberships.sweepAt) {
		for (const [wireTopic, pending] of memberships.pending) {
			_settleNativeGuard(ws, memberships, wireTopic, pending);
		}
		memberships.sweepAt = Math.max(16, 2 * memberships.pending.size);
	}
	candidate.policyRequired = state.requiresWrapper;
	memberships.pending.set(topic, candidate);
	return rewritten;
}

/** Install the native gate before accepting tenant subscriptions. */
export function _installTenantSubscribeGate(requiresWrapper = false) {
	const installed = globals[NATIVE_TENANT_GATE];
	if (!_isTenancyEnabled()) {
		if (installed) installed.decide = _decideNativeTenantGate;
		return;
	}
	if (typeof registerPrefixGate !== 'function' || typeof hasPrefixGate !== 'function' ||
		typeof observeRemovals !== 'function') {
		throw new Error('[svelte-realtime] The adapter does not provide the complete tenant subscribe gate contract.');
	}
	const state = installed ?? {
		guard: (/** @type {any} */ ws, /** @type {string} */ topic, /** @type {NativeGateContext} */ ctx) =>
			globals[NATIVE_TENANT_GATE]?.decide(ws, topic, ctx) ?? false,
		decide: _decideNativeTenantGate,
		memberships: new WeakMap()
	};
	for (const prefix of NATIVE_TENANT_PREFIXES) {
		registerPrefixGate(prefix, state.guard);
		if (!hasPrefixGate(prefix, state.guard)) {
			throw new Error('[svelte-realtime] The adapter did not confirm the tenant subscribe gate for ' + prefix);
		}
	}
	state.decide = _decideNativeTenantGate;
	state.requiresWrapper = requiresWrapper;
	globals[NATIVE_TENANT_GATE] = state;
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
 * @param {boolean} [allowUnscopedTopics]
 */
export function _createSubscribeHooks(appSubscribe, appSubscribeBatch, allowUnscopedTopics = false) {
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

	/** @param {any} result @param {boolean} readable @param {string} wire @param {string} logical */
	function batchVerdict(result, readable, wire, logical) {
		if (!readable) return 'INTERNAL_ERROR';
		if (result === undefined || result === null) return;
		const key = Object.hasOwn(result, wire) ? wire : logical;
		if (Object.hasOwn(result, key)) return _readSubscribeAnswer(result[key], 'subscribeBatch', /** @type {Function} */ (appSubscribeBatch));
	}

	/**
	 * @param {any} ws
	 * @param {string} topic
	 * @param {any} ctx
	 */
	async function subscribe(ws, topic, ctx) {
		const armStatus = _armWireSubscribeStatus(ctx?.platform, ws, true, true);
		if (armStatus === 0) return 'FORBIDDEN';
		_noteSubscribeArm(ws, armStatus);
		const wire = typeof ctx?.wireTopic === 'string' ? ctx.wireTopic : topic;
		if (_isUngrantedPreArmSubscribe(ws, wire)) return 'FORBIDDEN';
		const scoped = _scopeTopic(wire, _connectionTenant(ws), allowUnscopedTopics);
		if (scoped.denial !== null) return scoped.denial;
		// Preserve a rewrite performed by another adapter prefix gate.
		const logical = scoped.logical === wire ? topic : scoped.logical;
		const captured = _capturePendingAdapterSubscribe(ws, wire);
		if (appSubscribe) {
			const raw = appSubscribe(ws, logical, gateCtx(ctx, scoped.tenantId, { wireTopic: wire, scope: scoped.scope }));
			const answer = _readSubscribeAnswer(raw && typeof raw.then === 'function' ? await raw : raw, 'subscribe', appSubscribe);
			if (answer !== false && typeof answer !== 'string') _markGuarded(ws, wire, captured);
			return answer;
		}
		if (appSubscribeBatch) {
			const raw = appSubscribeBatch(ws, [logical], gateCtx(ctx, scoped.tenantId, { wireTopics: [wire], scope: scoped.scope }));
			const result = raw && typeof raw.then === 'function' ? await raw : raw;
			const value = batchVerdict(result, _isReadableBatchAnswer(result, appSubscribeBatch), wire, logical);
			if (value === false || typeof value === 'string') return value;
			_markGuarded(ws, wire, captured);
			return undefined;
		}
		_markGuarded(ws, wire, captured);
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
		const armStatus = _armWireSubscribeStatus(ctx?.platform, ws, true, true);
		if (armStatus === 0) {
			for (const topic of topics) result[topic] = 'FORBIDDEN';
			return result;
		}
		_noteSubscribeArm(ws, armStatus);
		// An application may decide differently for a shared and a tenant
		// surface with the same logical name. Give it one batch per scope.
		/** @type {Map<'tenant' | 'shared' | 'unscoped', Array<{ topic: string, wire: string, logical: string, captured: GuardCandidate | null }>>} */
		const batches = new Map();
		const connectionTenant = _connectionTenant(ws);
		for (let i = 0; i < topics.length; i++) {
			const topic = topics[i];
			const original = ctx?.wireTopics?.[i];
			const wire = typeof original === 'string' ? original : topic;
			if (_isUngrantedPreArmSubscribe(ws, wire)) { result[topic] = 'FORBIDDEN'; continue; }
			const scoped = _scopeTopic(wire, connectionTenant, allowUnscopedTopics);
			if (scoped.denial !== null) { result[topic] = scoped.denial; continue; }
			let batch = batches.get(scoped.scope);
			if (!batch) { batch = []; batches.set(scoped.scope, batch); }
			batch.push({ topic, wire, logical: scoped.logical === wire ? topic : scoped.logical,
				captured: _capturePendingAdapterSubscribe(ws, wire) });
		}
		for (const [scope, batch] of batches) {
			const raw = /** @type {Function} */ (appSubscribeBatch)(ws, batch.map(item => item.logical),
				gateCtx(ctx, connectionTenant ?? null, { wireTopics: batch.map(item => item.wire), scope }));
			const answer = raw && typeof raw.then === 'function' ? await raw : raw;
			const readable = _isReadableBatchAnswer(answer, /** @type {Function} */ (appSubscribeBatch));
			for (const { topic, wire, logical } of batch) {
				const value = batchVerdict(answer, readable, wire, logical);
				// The adapter keys denials by the rewritten name. When several
				// wires share it an allowance must not undo an earlier denial.
				if (value === false || typeof value === 'string') result[topic] = value;
			}
		}
		for (const batch of batches.values()) {
			for (const { topic, wire, captured } of batch) {
				if (result[topic] === undefined) _markGuarded(ws, wire, captured);
			}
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
