// @ts-check
//
// Server-initiated connection revocation (`live.revoke`).
//
// Tracks every live WebSocket connection by userId, sessionId, and tenantId.
// Shared by `live.revoke` (which evicts every active tab and device matching
// the target) and `live.push` / `live.notify` (which target the newest open
// connection in O(1) and fall back to the next newest open connection on close).
//
// Wire contract (svelte-adapter-uws PROTOCOL.md section 3.7, appendix C.7):
// - Revocation is a WebSocket close with application code 4403 and a single
//   registered reason token (`session_revoked`, `user_banned`,
//   `tenant_suspended`, `replaced`, or `policy`).
// - No free text or personal data travels on the close frame.
// - The bundled client treats 4403 as terminal, stops reconnecting, and
//   surfaces `{ code: 4403, reason }` on the `revoked` store.
//
// Cross-worker and cross-instance delivery:
// - Same-process workers (`CLUSTER_WORKERS=N`) share `platform.processId` and
//   receive revocations over a `node:worker_threads` BroadcastChannel scoped to
//   that processId, with `.unref()` so the channel never holds process exit.
// - Multi-process / multi-pod deployments wire a pluggable `transport` via
//   `live.configureRevocation({ transport })` or
//   `realtime({ revocation: { transport } })`. Outbound commands carry
//   `originProcessId` so the originating process suppresses its own echo, and
//   each worker deduplicates command ids in a bounded set so fan-out across
//   transport and intra-process BroadcastChannel runs at most once per worker.

import { BroadcastChannel } from 'node:worker_threads';
import { randomUuid } from '../shared/runtime.js';
import { emitOperationalEvent, diagnosticErrorMessage } from '../shared/diagnostic.js';
import { LiveError } from './live-error.js';
import { state } from './state.js';
import { _validIdReason, _MAX_USER_ID_LENGTH } from './validate.js';
import { _validTenantId } from './tenant.js';

/** Application close code for server-initiated connection revocation. */
export const REVOCATION_CLOSE_CODE = 4403;

/** Registered revocation close reason tokens (PROTOCOL.md section 3.7). */
export const REVOCATION_REASONS = Object.freeze([
	'session_revoked',
	'user_banned',
	'tenant_suspended',
	'replaced',
	'policy'
]);

const _REGISTERED_REASONS = new Set(REVOCATION_REASONS);
const _MAX_SEEN_COMMANDS = 4096;
const _MAX_COMMAND_ID_LENGTH = 128;

/**
 * @typedef {'session_revoked' | 'user_banned' | 'tenant_suspended' | 'replaced' | 'policy'} RevocationReason
 * @typedef {{ userId?: string, sessionId?: string, tenantId?: string }} RevocationTarget
 * @typedef {{ ws: any, platform: any, userId: string | null, sessionId: string | null, tenantId: string | null, uPrev: RevocationRecord | null, uNext: RevocationRecord | null, sPrev: RevocationRecord | null, sNext: RevocationRecord | null }} RevocationRecord
 * @typedef {{ v: 1, id: string, originProcessId: string, target: RevocationTarget, reason: RevocationReason, excludeSessionId?: string }} RevocationCommand
 * @typedef {{ publish: (command: RevocationCommand) => void | Promise<void>, subscribe: (onCommand: (command: RevocationCommand) => void) => void | (() => void) | Promise<void | (() => void)> }} RevocationTransport
 */

/**
 * Per-userId index of active connections for revocation and push routing.
 * Stores a single `RevocationRecord` directly for the common 1-connection case,
 * or a `Set<RevocationRecord>` with an intrusive doubly-linked tail pointer
 * (`tail`) for O(1) newest-open lookup and O(1) removal in any close order.
 * @type {Map<string, RevocationRecord | Set<RevocationRecord>>}
 */
export const _revocationByUserId = new Map();

/**
 * Per-sessionId index of active connections for revocation and push routing.
 * Multiple tabs sharing one session id are tracked in open order with O(1)
 * newest-open lookup and evicted together when the session is revoked.
 * @type {Map<string, RevocationRecord | Set<RevocationRecord>>}
 */
export const _revocationBySessionId = new Map();

/**
 * Per-tenantId set of active connections for revocation. Populated whenever a
 * connection resolves a tenant id (authenticated or anonymous).
 * @type {Map<string, RevocationRecord | Set<RevocationRecord>>}
 */
export const _revocationByTenantId = new Map();

/**
 * Reverse index for close. The forward indexes hold strong references until
 * close, revocation or erasure, so applications must wire the close hook.
 * @type {Map<object, RevocationRecord>}
 */
const _wsToRevocationRecord = new Map();

// Forget removes every indexed identity without disconnecting the socket.
// Retain only weak handles and a shared reader, never a copy of the old IDs.
/** @typedef {(ws: any, field: 'userId' | 'sessionId' | 'tenantId') => string | null} ReadIdentity */
/** @type {Map<WeakRef<object>, ReadIdentity>} */
const _erased = new Map();
/** @type {WeakMap<object, WeakRef<object>>} */
let _erasedHandles = new WeakMap();
let _warnedLocalOnly = false;

let _revocationCapWarnFired = false;

/** @type {Set<string>} Bounded FIFO set of recently applied command ids. */
const _seenCommandIds = new Set();

/** @type {string | null} */
let _boundProcessId = null;
/** @type {string | null} */
let _fallbackProcessId = null;
/** @type {BroadcastChannel | null} */
let _workerChannel = null;

/** @type {RevocationTransport | null} */
let _transport = null;
/** @type {(() => void) | null} */
let _transportUnsubscribe = null;
let _transportGeneration = 0;
let _transportActive = false;
/** @type {Promise<void> | null} */
let _transportReady = null;

/**
 * Return the process id used for echo suppression and intra-process fan-out.
 * Prefers the adapter's `platform.processId` once captured, falling back to a
 * per-process id minted through the injectable runtime.
 * @returns {string}
 */
function _currentProcessId() {
	if (_boundProcessId !== null) return _boundProcessId;
	if (_fallbackProcessId === null) _fallbackProcessId = randomUuid();
	return _fallbackProcessId;
}

/**
 * Record a command id in the bounded dedupe set. Returns false if already seen.
 * @param {string} id
 * @returns {boolean}
 */
function _rememberCommandId(id) {
	if (_seenCommandIds.has(id)) return false;
	if (_seenCommandIds.size >= _MAX_SEEN_COMMANDS) {
		const oldest = _seenCommandIds.values().next().value;
		if (oldest !== undefined) _seenCommandIds.delete(oldest);
	}
	_seenCommandIds.add(id);
	return true;
}

/**
 * Add a record to a multi-value Map<string, RevocationRecord | Set<RevocationRecord>>.
 * @param {Map<string, RevocationRecord | Set<RevocationRecord>>} index
 * @param {string} key
 * @param {RevocationRecord} rec
 */
function _indexAdd(index, key, rec) {
	// A single connection is the common case for user and session keys.
	const value = index.get(key);
	if (!value) index.set(key, rec);
	else if (value instanceof Set) value.add(rec);
	else index.set(key, new Set([value, rec]));
}

/**
 * Remove a record from a multi-value Map<string, RevocationRecord | Set<RevocationRecord>>.
 * @param {Map<string, RevocationRecord | Set<RevocationRecord>>} index
 * @param {string} key
 * @param {RevocationRecord} rec
 */
function _indexRemove(index, key, rec) {
	const value = index.get(key);
	if (value === rec) index.delete(key);
	else if (value instanceof Set) {
		value.delete(rec);
		if (!value.size) index.delete(key);
	}
}

/**
 * Add a record to an ordered multi-value Map<string, RevocationRecord | Set<RevocationRecord>>,
 * maintaining O(1) newest-record (`tail`) access across arbitrary close orders.
 * @param {Map<string, RevocationRecord | Set<RevocationRecord>>} index
 * @param {string} key
 * @param {RevocationRecord} rec
 * @param {'uPrev' | 'sPrev'} prevKey
 * @param {'uNext' | 'sNext'} nextKey
 */
function _indexAddOrdered(index, key, rec, prevKey, nextKey) {
	const value = index.get(key);
	if (!value) {
		index.set(key, rec);
	} else if (value instanceof Set) {
		const tail = /** @type {any} */ (value).tail;
		rec[prevKey] = tail;
		if (tail) tail[nextKey] = rec;
		/** @type {any} */ (value).tail = rec;
		value.add(rec);
	} else {
		value[nextKey] = rec;
		rec[prevKey] = value;
		const set = new Set([value, rec]);
		/** @type {any} */ (set).tail = rec;
		index.set(key, set);
	}
}

/**
 * Remove a record from an ordered multi-value Map<string, RevocationRecord | Set<RevocationRecord>>,
 * updating `tail` in O(1) and unwrapping back to a bare record when one remains.
 * @param {Map<string, RevocationRecord | Set<RevocationRecord>>} index
 * @param {string} key
 * @param {RevocationRecord} rec
 * @param {'uPrev' | 'sPrev'} prevKey
 * @param {'uNext' | 'sNext'} nextKey
 */
function _indexRemoveOrdered(index, key, rec, prevKey, nextKey) {
	const value = index.get(key);
	if (value === rec) {
		index.delete(key);
		rec[prevKey] = null;
		rec[nextKey] = null;
	} else if (value instanceof Set) {
		const prev = rec[prevKey];
		const next = rec[nextKey];
		if (prev) prev[nextKey] = next;
		if (next) next[prevKey] = prev;
		else if (/** @type {any} */ (value).tail === rec) /** @type {any} */ (value).tail = prev;
		rec[prevKey] = null;
		rec[nextKey] = null;
		value.delete(rec);
		if (value.size === 0) {
			index.delete(key);
		} else if (value.size === 1) {
			const remaining = /** @type {any} */ (value).tail ?? value.values().next().value;
			if (remaining) {
				remaining[prevKey] = null;
				remaining[nextKey] = null;
				index.set(key, remaining);
			} else {
				index.delete(key);
			}
		}
	}
}

/**
 * Return the most recently opened active connection record for `userId`, or
 * `undefined` when no connection is tracked. O(1) for both 1 and N connections.
 * @param {string} userId
 * @returns {RevocationRecord | undefined}
 */
export function _latestPushUser(userId) {
	const value = _revocationByUserId.get(userId);
	if (!value) return undefined;
	return value instanceof Set ? /** @type {any} */ (value).tail : value;
}

/**
 * Return the most recently opened active connection record for `sessionId`, or
 * `undefined` when no connection is tracked. O(1) for both 1 and N connections.
 * @param {string} sessionId
 * @returns {RevocationRecord | undefined}
 */
export function _latestPushSession(sessionId) {
	const value = _revocationBySessionId.get(sessionId);
	if (!value) return undefined;
	return value instanceof Set ? /** @type {any} */ (value).tail : value;
}

/**
 * Remove a tracked record from every local revocation index.
 * @param {RevocationRecord} rec
 */
function _removeRecord(rec) {
	_wsToRevocationRecord.delete(rec.ws);
	if (rec.userId !== null) _indexRemoveOrdered(_revocationByUserId, rec.userId, rec, 'uPrev', 'uNext');
	if (rec.sessionId !== null) _indexRemoveOrdered(_revocationBySessionId, rec.sessionId, rec, 'sPrev', 'sNext');
	if (rec.tenantId !== null) _indexRemove(_revocationByTenantId, rec.tenantId, rec);
}

/**
 * Bind the intra-process BroadcastChannel for the captured platform's processId.
 * Safe to call repeatedly from `init` and `open`; rotates the channel only when
 * `platform.processId` actually changes (e.g. across test servers or dev reloads).
 * @param {any} platform
 */
export function _bindRevocationPlatform(platform) {
	if (!platform || typeof platform !== 'object') return;
	const pid = platform.processId;
	if (typeof pid !== 'string' || pid.length === 0) return;
	if (_boundProcessId === pid && _workerChannel !== null) return;
	_closeWorkerChannel();
	_boundProcessId = pid;
	try {
		const channel = new BroadcastChannel('svelte-realtime:revoke:' + pid);
		channel.unref?.();
		channel.onmessage = (event) => {
			_handleInboundCommand(event?.data, false);
		};
		_workerChannel = channel;
	} catch {
		_workerChannel = null;
	}
}

function _closeWorkerChannel() {
	if (_workerChannel !== null) {
		try { _workerChannel.close(); } catch {}
		_workerChannel = null;
	}
}

/** @param {() => void} cleanup */
function _disposeSubscription(cleanup) {
	try { Promise.resolve(cleanup()).catch(() => {}); } catch {}
}

function _unsubscribeTransport() {
	const generation = ++_transportGeneration;
	_transportActive = false;
	_transportReady = null;
	const unsub = _transportUnsubscribe;
	_transportUnsubscribe = null;
	if (typeof unsub === 'function') {
		_disposeSubscription(unsub);
	}
	return generation;
}

/**
 * Start listening on the configured cross-process transport.
 * @param {RevocationTransport} transport
 */
function _startTransportSubscription(transport) {
	const gen = _unsubscribeTransport();
	// A user-provided unsubscribe can synchronously replace this transport.
	if (gen !== _transportGeneration) return;
	_transportActive = true;
	let result;
	try {
		result = transport.subscribe((command) => {
			if (gen !== _transportGeneration) return;
			_handleInboundCommand(command, true);
		});
	} catch (err) {
		if (gen === _transportGeneration) {
			_transportActive = false;
			_transportGeneration++;
			_transport = null;
		}
		throw err;
	}
	if (typeof result === 'function') {
		if (gen !== _transportGeneration) {
			_disposeSubscription(result);
			return;
		}
		_transportUnsubscribe = result;
	} else if (result && typeof (/** @type {any} */ (result).then) === 'function') {
		const ready = Promise.resolve(result).then(
			(unsub) => {
				if (gen !== _transportGeneration) {
					if (typeof unsub === 'function') {
						_disposeSubscription(unsub);
					}
					return;
				}
				if (typeof unsub === 'function') _transportUnsubscribe = unsub;
			},
			(err) => {
				if (gen !== _transportGeneration) return;
				_transportGeneration++;
				_transportActive = false;
				if (_transportReady === ready) _transportReady = null;
				try {
					emitOperationalEvent({
						source: 'svelte-realtime',
						component: 'server.revoke',
						event: 'revocation.transport.subscribe-failed',
						severity: 'error',
						dataClass: 'operational',
						message: 'Failed to subscribe to the cross-instance revocation transport; remote revocations will not reach this worker.',
						attributes: { error: diagnosticErrorMessage(err) }
					});
				} catch {}
				throw err;
			}
		);
		// configureRevocation can run before init or without lifecycle hooks.
		// Report a rejection once and still propagate it to init when wired.
		ready.catch(() => {});
		if (gen === _transportGeneration) _transportReady = ready;
	}
}

/**
 * Stop background revocation channels during graceful shutdown. Keeps the
 * configured transport reference so a Vite dev reload can resume it.
 */
export function _stopRevocationChannels() {
	_closeWorkerChannel();
	_unsubscribeTransport();
}

/**
 * Resume revocation channels after a Vite dev reload activates a new platform.
 * @param {any} platform
 */
export function _resumeRevocationChannels(platform) {
	_bindRevocationPlatform(platform);
	if (_transport && !_transportActive && !_transportReady) _startTransportSubscription(_transport);
	return _transportReady;
}

/**
 * Track an opened WebSocket in the multi-socket revocation registry.
 * Called from `pushHooks.open` (which `realtime().open` invokes).
 * @param {any} ws
 * @param {any} platform
 * @param {string | null} userId
 * @param {string | null} sessionId
 * @param {string | null} tenantId
 */
export function _registerRevocationConnection(ws, platform, userId, sessionId, tenantId) {
	_bindRevocationPlatform(platform);
	if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return true;
	const uid = typeof userId === 'string' && userId.length > 0 ? userId : null;
	const sid = typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : null;
	const tid = typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null;

	// If this socket was previously registered (e.g. manual re-open), replace cleanly.
	_deregisterRevocationConnection(ws);

	if (uid === null && sid === null && tid === null) return true;

	if (_wsToRevocationRecord.size + _erased.size >= state.maxPushRegistry) {
		if (!_revocationCapWarnFired) {
			_revocationCapWarnFired = true;
			console.warn(
				'[svelte-realtime] revocation registry reached MAX_PUSH_REGISTRY=' + state.maxPushRegistry +
				'; rejecting new connections until existing connections close so untrackable sockets are not admitted.\n' +
				'  Check that hooks.ws.js wires `close` (or `pushHooks.close`).'
			);
		}
		try {
			if (typeof ws.end === 'function') ws.end(1013, 'revocation_registry_full');
			else if (typeof ws.close === 'function') ws.close(1013, 'revocation_registry_full');
		} catch {}
		return false;
	}

	/** @type {RevocationRecord} */
	const rec = { ws, platform, userId: uid, sessionId: sid, tenantId: tid, uPrev: null, uNext: null, sPrev: null, sNext: null };
	_wsToRevocationRecord.set(ws, rec);
	if (uid !== null) _indexAddOrdered(_revocationByUserId, uid, rec, 'uPrev', 'uNext');
	if (sid !== null) _indexAddOrdered(_revocationBySessionId, sid, rec, 'sPrev', 'sNext');
	if (tid !== null) _indexAdd(_revocationByTenantId, tid, rec);
	return true;
}

/**
 * Remove a WebSocket from the revocation registry on close. Idempotent.
 * @param {any} ws
 */
export function _deregisterRevocationConnection(ws) {
	if (!ws || (typeof ws !== 'object' && typeof ws !== 'function')) return;
	const rec = _wsToRevocationRecord.get(ws);
	if (rec) _removeRecord(rec);
	else if (_erased.size) {
		const handle = _erasedHandles.get(ws);
		if (handle) {
			_erasedHandles.delete(ws);
			_erased.delete(handle);
		}
	}
}

/**
 * Right-to-erasure (`live.forget`): scrub in-memory user identity references
 * from the revocation registry for `(tenantId, userId)` without closing live
 * sockets (matching `live.forget`'s erase-data-at-rest contract). Callers that
 * also want to disconnect active sessions can still call `live.revoke`.
 * @param {string | null} tenantId
 * @param {string} userId
 * @param {ReadIdentity} readIdentity
 * @returns {number}
 */
export function _purgeRevocationUser(tenantId, userId, readIdentity) {
	const source = _revocationByUserId.get(userId);
	if (!source) return 0;
	const touchedSessions = new Set();
	let removedRecords = 0;
	for (const rec of source instanceof Set ? [...source] : [source]) {
		if (rec.tenantId !== tenantId) continue;
		if (rec.sessionId !== null) touchedSessions.add(rec.sessionId);
		_removeRecord(rec);
		const ref = new WeakRef(rec.ws);
		_erased.set(ref, readIdentity);
		_erasedHandles.set(rec.ws, ref);
		removedRecords++;
	}
	if (removedRecords === 0) return 0;
	// Count distinct routing keys removed in this tenant (userId plus distinct
	// sessionIds), matching the `surfaces.push` erasure contract without
	// depending on whether another tenant holds a colliding id.
	return 1 + touchedSessions.size;
}

/**
 * Validate and normalize a revocation target.
 * Accepts `{ userId, tenantId? }`, `{ sessionId, tenantId? }`, or `{ tenantId }`.
 * @param {unknown} target
 * @param {string} caller
 * @returns {{ kind: 'userId' | 'sessionId' | 'tenantId', userId?: string, sessionId?: string, tenantId?: string }}
 */
function _normalizeTarget(target, caller) {
	if (!target || typeof target !== 'object' || Array.isArray(target)) {
		throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': target must be an object like { userId }, { sessionId }, or { tenantId }');
	}
	const keys = Object.keys(target);
	const unknown = keys.filter((k) => k !== 'userId' && k !== 'sessionId' && k !== 'tenantId');
	if (unknown.length > 0) {
		throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': unsupported target keys: ' + unknown.join(', '));
	}
	const t = /** @type {Record<string, unknown>} */ (target);
	const userId = Object.hasOwn(t, 'userId') ? t.userId : undefined;
	const sessionId = Object.hasOwn(t, 'sessionId') ? t.sessionId : undefined;
	const tenantId = Object.hasOwn(t, 'tenantId') ? t.tenantId : undefined;
	const hasUser = userId !== undefined;
	const hasSession = sessionId !== undefined;
	const hasTenant = tenantId !== undefined;
	if (hasUser && hasSession) {
		throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': target cannot specify both userId and sessionId');
	}
	if (!hasUser && !hasSession && !hasTenant) {
		throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': target must specify userId, sessionId, or tenantId');
	}

	/** @type {{ kind: 'userId' | 'sessionId' | 'tenantId', userId?: string, sessionId?: string, tenantId?: string }} */
	const normalized = { kind: hasUser ? 'userId' : hasSession ? 'sessionId' : 'tenantId' };

	if (hasUser) {
		const reason = _validIdReason(userId, 'userId');
		if (reason !== null) {
			throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': ' + reason + ' (max ' + _MAX_USER_ID_LENGTH + ' chars)');
		}
		normalized.userId = /** @type {string} */ (userId);
	}
	if (hasSession) {
		const reason = _validIdReason(sessionId, 'sessionId');
		if (reason !== null) {
			throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': ' + reason + ' (max ' + _MAX_USER_ID_LENGTH + ' chars)');
		}
		normalized.sessionId = /** @type {string} */ (sessionId);
	}
	if (hasTenant) {
		if (typeof tenantId !== 'string') {
			throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': target.tenantId must be a non-empty string');
		}
		normalized.tenantId = _validTenantId(tenantId);
	}
	return normalized;
}

/**
 * Validate and normalize revocation options.
 * @param {unknown} options
 * @param {'userId' | 'sessionId' | 'tenantId'} targetKind
 * @param {string} caller
 * @returns {{ reason: RevocationReason, excludeSessionId: string | undefined }}
 */
function _normalizeOptions(options, targetKind, caller) {
	const defaultReason = /** @type {RevocationReason} */ (targetKind === 'tenantId' ? 'tenant_suspended' : 'session_revoked');
	if (options === undefined || options === null) {
		return { reason: defaultReason, excludeSessionId: undefined };
	}
	if (typeof options !== 'object' || Array.isArray(options)) {
		throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': options must be an object');
	}
	const keys = Object.keys(options);
	const unknown = keys.filter((k) => k !== 'reason' && k !== 'excludeSessionId');
	if (unknown.length > 0) {
		throw new LiveError(
			'VALIDATION',
			'[svelte-realtime] ' + caller + ': unsupported option keys: ' + unknown.join(', ') +
			'. Close frames carry only a registered reason token; serve any user-facing detail over HTTP after close.'
		);
	}
	const o = /** @type {Record<string, unknown>} */ (options);
	const rawReason = Object.hasOwn(o, 'reason') ? o.reason : undefined;
	const rawExcludeSessionId = Object.hasOwn(o, 'excludeSessionId') ? o.excludeSessionId : undefined;
	let reason = defaultReason;
	if (rawReason !== undefined) {
		if (typeof rawReason !== 'string' || !_REGISTERED_REASONS.has(/** @type {RevocationReason} */ (rawReason))) {
			throw new LiveError(
				'VALIDATION',
				'[svelte-realtime] ' + caller + ': options.reason must be one of ' + REVOCATION_REASONS.join(', ')
			);
		}
		reason = /** @type {RevocationReason} */ (rawReason);
	}
	/** @type {string | undefined} */
	let excludeSessionId;
	if (rawExcludeSessionId !== undefined) {
		const idErr = _validIdReason(rawExcludeSessionId, 'excludeSessionId');
		if (idErr !== null) {
			throw new LiveError('VALIDATION', '[svelte-realtime] ' + caller + ': ' + idErr + ' (max ' + _MAX_USER_ID_LENGTH + ' chars)');
		}
		excludeSessionId = /** @type {string} */ (rawExcludeSessionId);
	}
	return { reason, excludeSessionId };
}

/**
 * Close all matching sockets on this worker with close code 4403 and the
 * validated revocation reason token.
 * @param {{ kind: 'userId' | 'sessionId' | 'tenantId', userId?: string, sessionId?: string, tenantId?: string }} target
 * @param {RevocationReason} reason
 * @param {string | undefined} excludeSessionId
 * @returns {number} Number of live sockets closed on this worker
 */
function _applyLocalRevoke(target, reason, excludeSessionId) {
	/** @type {RevocationRecord | Set<RevocationRecord> | undefined} */
	let source;
	if (target.kind === 'userId') source = _revocationByUserId.get(/** @type {string} */ (target.userId));
	else if (target.kind === 'sessionId') source = _revocationBySessionId.get(/** @type {string} */ (target.sessionId));
	else source = _revocationByTenantId.get(/** @type {string} */ (target.tenantId));

	if (!source && !_erased.size) return 0;

	// Snapshot before closing: ws.end() can synchronously invoke hooks.close
	// and mutate the Sets while iterating.
	const candidates = source instanceof Set ? [...source] : source ? [source] : [];
	for (const [handle, readIdentity] of _erased) {
		const ws = handle.deref();
		if (!ws) {
			_erased.delete(handle);
			continue;
		}
		try {
			if (readIdentity(ws, target.kind) !== target[target.kind]) continue;
			if (target.kind !== 'tenantId' && target.tenantId !== undefined && readIdentity(ws, 'tenantId') !== target.tenantId) continue;
			const sessionId = target.sessionId ?? (excludeSessionId === undefined ? null : readIdentity(ws, 'sessionId'));
			candidates.push({ ws, platform: null, userId: null, sessionId, tenantId: target.tenantId ?? null, uPrev: null, uNext: null, sPrev: null, sNext: null });
		} catch { /* No match without a live, resolved identity. */ }
	}
	let closed = 0;
	for (const rec of candidates) {
		if (target.tenantId !== undefined && rec.tenantId !== target.tenantId) continue;
		if (excludeSessionId !== undefined && rec.sessionId === excludeSessionId) continue;
		// Remove before invoking ws.end so re-entrant close or concurrent revoke
		// calls cannot double-close or double-count this socket.
		if (_wsToRevocationRecord.get(rec.ws) !== rec && !_erasedHandles.has(rec.ws)) continue;
		_deregisterRevocationConnection(rec.ws);
		let didClose = false;
		let live = true;
		// Ending a socket that is already closed can be a no-op. Reading its
		// buffer throws on every adapter, so that tells the two apart.
		try { rec.ws.getBufferedAmount?.(); } catch { live = false; }
		try {
			if (typeof rec.ws.end === 'function') {
				rec.ws.end(REVOCATION_CLOSE_CODE, reason);
				didClose = true;
			} else if (typeof rec.ws.close === 'function') {
				rec.ws.close(REVOCATION_CLOSE_CODE, reason);
				didClose = true;
			}
		} catch {
			// Native socket already gone; count only live closes.
		}
		if (didClose && live) closed++;
	}
	return closed;
}

/**
 * Validate and apply an inbound revocation command from a sibling worker or
 * remote cluster transport. Malformed or untrusted payloads are dropped safely.
 * @param {unknown} raw
 * @param {boolean} fromExternalTransport
 */
function _handleInboundCommand(raw, fromExternalTransport) {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
	const cmd = /** @type {Record<string, unknown>} */ (raw);
	const v = Object.hasOwn(cmd, 'v') ? cmd.v : undefined;
	const id = Object.hasOwn(cmd, 'id') ? cmd.id : undefined;
	const originProcessId = Object.hasOwn(cmd, 'originProcessId') ? cmd.originProcessId : undefined;
	const rawTarget = Object.hasOwn(cmd, 'target') ? cmd.target : undefined;
	const rawReason = Object.hasOwn(cmd, 'reason') ? cmd.reason : undefined;
	const rawExcludeSessionId = Object.hasOwn(cmd, 'excludeSessionId') ? cmd.excludeSessionId : undefined;

	if (v !== 1) return;
	if (typeof id !== 'string' || id.length === 0 || id.length > _MAX_COMMAND_ID_LENGTH) return;
	if (typeof originProcessId !== 'string' || originProcessId.length === 0 || originProcessId.length > _MAX_COMMAND_ID_LENGTH) return;
	// Require explicit registered reason on the wire (never silently default).
	if (typeof rawReason !== 'string' || !_REGISTERED_REASONS.has(/** @type {RevocationReason} */ (rawReason))) return;

	// Echo suppression: a remote transport message stamped with our own processId
	// was already applied locally and broadcast to our sibling workers.
	if (fromExternalTransport && originProcessId === _currentProcessId()) return;

	let target;
	let opts;
	try {
		target = _normalizeTarget(rawTarget, 'revocation.inbound');
		opts = _normalizeOptions(
			rawExcludeSessionId !== undefined
				? { reason: rawReason, excludeSessionId: rawExcludeSessionId }
				: { reason: rawReason },
			target.kind,
			'revocation.inbound'
		);
	} catch {
		return;
	}

	if (!_rememberCommandId(id)) return;

	_applyLocalRevoke(target, opts.reason, opts.excludeSessionId);

	// When an external transport delivers a remote command to a multi-worker pod,
	// forward it to sibling workers on this process via BroadcastChannel. Workers
	// that also received it directly from the transport skip it via `_seenCommandIds`.
	if (fromExternalTransport && _workerChannel !== null) {
		/** @type {RevocationTarget} */
		const wireTarget = {};
		if (target.userId !== undefined) wireTarget.userId = target.userId;
		if (target.sessionId !== undefined) wireTarget.sessionId = target.sessionId;
		if (target.tenantId !== undefined) wireTarget.tenantId = target.tenantId;
		/** @type {RevocationCommand} */
		const relay = opts.excludeSessionId !== undefined
			? { v: 1, id, originProcessId, target: wireTarget, reason: opts.reason, excludeSessionId: opts.excludeSessionId }
			: { v: 1, id, originProcessId, target: wireTarget, reason: opts.reason };
		try { _workerChannel.postMessage(relay); } catch {}
	}
}

/**
 * Configure cross-instance revocation delivery.
 *
 * Pass `{ transport }` with `{ publish(command), subscribe(onCommand) }` to
 * fan revocations out across multiple server processes or pods (for example
 * over Redis pub/sub or Postgres LISTEN/NOTIFY). Same-process cluster workers
 * share a channel after init or open with the same platform.processId.
 * Pass `null` (or `{ transport: null }`) to clear.
 *
 * @param {{ transport: RevocationTransport | null } | null} config
 */
export function configureRevocation(config) {
	if (config === null) {
		_transport = null;
		_unsubscribeTransport();
		return;
	}
	if (!config || typeof config !== 'object' || Array.isArray(config)) {
		throw new Error('[svelte-realtime] live.configureRevocation: config must be an object or null');
	}
	const keys = Object.keys(config);
	const unknown = keys.filter((k) => k !== 'transport');
	if (unknown.length > 0) {
		throw new Error('[svelte-realtime] live.configureRevocation: unsupported config keys: ' + unknown.join(', '));
	}
	if (config.transport === undefined) {
		throw new Error('[svelte-realtime] live.configureRevocation: config must include transport (or pass null to clear)');
	}
	if (config.transport === null) {
		_transport = null;
		_unsubscribeTransport();
		return;
	}
	if (
		typeof config.transport !== 'object' ||
		typeof config.transport.publish !== 'function' ||
		typeof config.transport.subscribe !== 'function'
	) {
		throw new Error('[svelte-realtime] live.configureRevocation: transport must expose .publish(command) and .subscribe(onCommand) methods');
	}
	const next = config.transport;
	_transport = next;
	_startTransportSubscription(next);
}

/**
 * Revoke and immediately close every active WebSocket connection matching
 * `target` with close code `4403` and a registered reason token.
 *
 * Local sockets on this worker close immediately, sibling workers in the same
 * clustered process close via the process-scoped BroadcastChannel, and peer
 * processes receive the command through the configured revocation transport.
 *
 * @param {RevocationTarget} target
 * @param {{ reason?: RevocationReason, excludeSessionId?: string }} [options]
 * @returns {Promise<{ closed: number, relayed: boolean, reason: RevocationReason }>}
 */
async function _liveRevoke(target, options) {
	const normalizedTarget = _normalizeTarget(target, 'live.revoke');
	const { reason, excludeSessionId } = _normalizeOptions(options, normalizedTarget.kind, 'live.revoke');

	const id = randomUuid();
	_rememberCommandId(id);

	// 1. Close every matching live socket on this worker immediately.
	const closed = _applyLocalRevoke(normalizedTarget, reason, excludeSessionId);

	/** @type {RevocationTarget} */
	const wireTarget = {};
	if (normalizedTarget.userId !== undefined) wireTarget.userId = normalizedTarget.userId;
	if (normalizedTarget.sessionId !== undefined) wireTarget.sessionId = normalizedTarget.sessionId;
	if (normalizedTarget.tenantId !== undefined) wireTarget.tenantId = normalizedTarget.tenantId;

	/** @type {RevocationCommand} */
	const command = excludeSessionId !== undefined
		? Object.freeze({ v: 1, id, originProcessId: _currentProcessId(), target: Object.freeze(wireTarget), reason, excludeSessionId })
		: Object.freeze({ v: 1, id, originProcessId: _currentProcessId(), target: Object.freeze(wireTarget), reason });

	// 2. Fan out to sibling workers in this process (CLUSTER_WORKERS > 1).
	if (_workerChannel !== null) {
		try { _workerChannel.postMessage(command); } catch {}
	}

	// 3. Fan out to peer processes / pods if a cross-instance transport is wired.
	let relayed = false;
	if (_transport !== null) {
		await _transport.publish(command);
		relayed = true;
	} else if (state.bus && !_warnedLocalOnly) {
		_warnedLocalOnly = true;
		console.warn('[svelte-realtime] live.revoke() only reaches this process. Configure a private revocation transport in each process for cross-instance delivery.');
	}

	return { closed, relayed, reason };
}

/**
 * Clear tracked revocation socket maps without tearing down transport config.
 * Called by `_resetPushRegistry` so legacy push tests stay isolated.
 * @internal
 */
export function _resetRevocationSockets() {
	_wsToRevocationRecord.clear();
	_erased.clear();
	_erasedHandles = new WeakMap();
	_warnedLocalOnly = false;
	_revocationByUserId.clear();
	_revocationBySessionId.clear();
	_revocationByTenantId.clear();
	_revocationCapWarnFired = false;
}

/**
 * Full reset of revocation registry, channels, transport, and dedupe state.
 * Tests only.
 * @internal
 */
export function _resetRevocationRegistry() {
	_resetRevocationSockets();
	_closeWorkerChannel();
	_unsubscribeTransport();
	_transport = null;
	_boundProcessId = null;
	_fallbackProcessId = null;
	_seenCommandIds.clear();
}

/** @param {any} live */
export function installRevoke(live) {
	live.revoke = _liveRevoke;
	live.configureRevocation = configureRevocation;
}
