// @ts-check
import { writable } from 'svelte/store';
import { _withCurrent, _localValue } from './snapshots.js';
import { _ensureProtocolNotices, _observeSystemHealth, _readSystemHealth, _resetProtocolNotices } from './protocol-notices.js';

const _healthStore = /* @__PURE__ */ writable(/** @type {'healthy' | 'degraded' | 'outdated' | 'incompatible'} */ ('healthy'));
let _observing = false;

/** Smooth views currently in prediction-killed recovery. Counted because
 * several entities can overflow and recover independently. */
let _healthSmoothDegraded = 0;
/** Document replicas whose last sync exchange failed and is retrying. */
let _healthCrdtDegraded = 0;

/**
 * Richer companion to `health`: the server-pushed degradation detail. `active`
 * mirrors the server `degraded` / `recovered` events; `mitigation` carries the
 * precomputed client action (`messageKey`, `messageParams`, `retryAfterMs`, `streams` / `rpcs` to
 * treat as unavailable) while degraded; `recovery` carries any recovered-event hint
 * (`refetch` / `clearCache`). `health` stays a plain string, so this is additive.
 * @type {import('svelte/store').Writable<{ active: boolean, mitigation: any, recovery: any }>}
 */
const _degradationStore = /* @__PURE__ */ writable({ active: false, mitigation: null, recovery: null });
const _noticeEncoder = /* @__PURE__ */ new TextEncoder();

function _noticeKey(value) {
	return typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value) && _noticeEncoder.encode(value).byteLength <= 128;
}

function _noticeParams(value) {
	if (value === undefined) return undefined;
	if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return undefined;
	const result = Object.create(null);
	for (const [key, item] of Object.entries(value)) {
		if (Object.keys(result).length >= 64) return undefined;
		if (!_noticeKey(key)) return undefined;
		if (item !== null && typeof item !== 'string' && typeof item !== 'boolean' && !(typeof item === 'number' && Number.isFinite(item))) return undefined;
		if (typeof item === 'string' && _noticeEncoder.encode(item).byteLength > 1024) return undefined;
		result[key] = item;
	}
	if (_noticeEncoder.encode(JSON.stringify(result)).byteLength > 4096) return undefined;
	return result;
}

function _notice(value) {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	// Only the shared machine fields cross into the application store.
	const result = {};
	if (_noticeKey(value.messageKey)) result.messageKey = value.messageKey;
	const params = _noticeParams(value.messageParams);
	if (params !== undefined) result.messageParams = params;
	if (Number.isFinite(value.retryAfterMs) && value.retryAfterMs >= 0) result.retryAfterMs = value.retryAfterMs;
	if (typeof value.refetch === 'boolean') result.refetch = value.refetch;
	if (typeof value.clearCache === 'boolean') result.clearCache = value.clearCache;
	for (const field of ['streams', 'rpcs']) {
		const items = value[field];
		if (Array.isArray(items) && items.length <= 256 && items.every(item => typeof item === 'string' && item.length <= 256)) {
			result[field] = items.slice();
		}
	}
	return result;
}

/** @type {ReturnType<typeof _readSystemHealth>['degradationNotice']} */
let _appliedNotice = null;

/** @param {ReturnType<typeof _readSystemHealth>['degradationNotice']} notice */
function _applyDegradation(notice) {
	if (notice === _appliedNotice || !notice) return;
	_appliedNotice = notice;
	const { active } = notice;
	const value = _notice(notice.value) || null;
	_degradationStore.set({ active, mitigation: active ? value : null, recovery: active ? null : value });
}

function _healthValue(system = _readSystemHealth()) {
	if (system.protocolState) return system.protocolState;
	return system.degradationNotice?.active || system.flowDegraded || _healthSmoothDegraded > 0 || _healthCrdtDegraded > 0
		? 'degraded' : 'healthy';
}

function _recomputeHealth() {
	_healthStore.set(_healthValue());
}

/**
 * Fold one smooth view's prediction-loss transition into the health state.
 * A boolean is the only thing that crosses this accessor, mirroring the
 * flow-control input above.
 * @param {boolean} degraded
 * @internal
 */
export function _setSmoothDegraded(degraded) {
	_healthSmoothDegraded += degraded ? 1 : -1;
	if (_healthSmoothDegraded < 0) _healthSmoothDegraded = 0;
	_recomputeHealth();
}

/**
 * Fold one document replica's sync-failure transition into the health state.
 * Same boolean-transition contract as the smooth input.
 * @param {boolean} degraded
 * @internal
 */
export function _setCrdtDegraded(degraded) {
	_healthCrdtDegraded += degraded ? 1 : -1;
	if (_healthCrdtDegraded < 0) _healthCrdtDegraded = 0;
	_recomputeHealth();
}

export function _ensureHealthSubscription() {
	if (_observing) return;
	_ensureProtocolNotices();
	_observing = true;
	_observeSystemHealth(() => {
		const snapshot = _readSystemHealth();
		_applyDegradation(snapshot.degradationNotice);
		_healthStore.set(_healthValue(snapshot));
	});
}

/**
 * Reactive store reflecting the realtime system health, sourced from
 * `degraded` / `recovered` events published on the `__realtime`
 * topic by the extensions pub/sub bus's circuit breaker. Initial
 * value is `'healthy'`; flips to `'degraded'` on a `degraded` event,
 * back to `'healthy'` on `recovered`.
 *
 * Also emits the sticky `'outdated'` state when the legacy server policy sends a
 * `protocol-stale` notice (the client bundle is older than the server's
 * declared `protocolVersion`). `'outdated'` is permanent for the session and
 * takes precedence over the transient `'degraded'`/`'healthy'` axis - the app
 * must reload to pick up a compatible client. A strict range-policy mismatch
 * emits sticky `'incompatible'`, including a newer client rejected by a
 * rolled-back server or a missing/invalid advertisement. Off unless `configure({
 * protocolVersion })` opted in.
 *
 * Subscription is lazy: the realtime client subscribes to `__realtime`
 * the first time any consumer subscribes to this store. Apps that
 * never read `health` pay no cost for the subscription.
 *
 * The store deliberately exposes only the state, not the underlying
 * payload. Apps that need richer detail (reason strings, timestamps,
 * etc.) can listen to the topic directly via
 * `import { on } from 'svelte-adapter-uws/client'; on('__realtime')`.
 *
 * @type {import('svelte/store').Readable<'healthy' | 'degraded' | 'outdated' | 'incompatible'>}
 */
export const health = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		_ensureHealthSubscription();
		return _healthStore.subscribe(fn);
	}
}, _healthValue);

/**
 * Richer companion to `health`: the server-pushed degradation detail, from the same
 * `degraded` / `recovered` system events. `{ active, mitigation, recovery }` - `active`
 * tracks the SERVER breaker state (not the local flow / smooth / crdt inputs that also
 * move `health`); `mitigation` is the precomputed client action a degradation policy
 * attached (banner copy, retry-after, unavailable streams / rpcs) while degraded;
 * `recovery` is the recovered-event hint. Lazy + additive - apps that only need the
 * on/off state keep using `health`. When the degraded event was pushed with a jitter
 * window, this store updates after this client's local de-herd delay.
 *
 * @type {import('svelte/store').Readable<{ active: boolean, mitigation: any, recovery: any }>}
 */
export const degradation = /* @__PURE__ */ _withCurrent({
	subscribe(fn) {
		_ensureHealthSubscription();
		return _degradationStore.subscribe(fn);
	}
}, () => {
	_applyDegradation(_readSystemHealth().degradationNotice);
	return _localValue(_degradationStore);
});

/** Reset the health store and detach the system-topic subscription. Tests only.
 * @internal
 */
export function _resetHealth() {
	_resetProtocolNotices();
	_observing = false;
	_healthSmoothDegraded = 0;
	_healthCrdtDegraded = 0;
	_appliedNotice = null;
	_healthStore.set('healthy');
	_degradationStore.set({ active: false, mitigation: null, recovery: null });
}
