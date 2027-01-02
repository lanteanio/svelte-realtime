// @ts-check
import { now as runtimeNow, monotonicNow, randomFloat, randomUuid, setTimer, clearTimer } from '../shared/runtime.js';
import { assert } from '../shared/assert.js';
import { state as serverState } from './state.js';
import { LiveError } from './live-error.js';
import { _assertWrapperName, _checkResultOwner, _resultPath, _wrapperState } from './registration.js';
import { _RPC_DISCONNECTED, _RPC_DEADLINE } from './rpc-admission.js';
import { _assertRpcWrapperTarget, _copyUploadMeta, _markLayer, _nthName, _setRouteWrapper, ROUTE_WRAPPER } from './stream-declaration.js';
import { _tenantKey, _isTenancyEnabled } from './tenant.js';
import { _getAuthenticatedId } from './identity.js';
import { _workOrigin } from './ctx.js';
import { _callTracked, _canFallBack, _onlyFallback, _passOn, _passOnShared } from './breaker.js';
import { _currentLock, _runLocked } from './lock-signal.js';
import { _assertPlainOption, _plainValue } from './plain-value.js';
import * as crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { AsyncLocalStorage } from 'node:async_hooks';
import { reportDeploymentFault } from './deployment-error.js';
import { _multiWorker, _severalIoWorkers } from './worker-sequence.js';

// Reserved keys for the cached-value envelope that carries the request
// fingerprint. Every committed entry is wrapped with `_ENV: 1` so user results
// that happen to carry these keys are wrapped rather than mistaken for the
// envelope. Legacy two-key entries without `_ENV` are still recognized on read.
const _ENV = '__srk_idem_env';
const _FP = '__srk_idem_fp';
const _VAL = '__srk_idem_v';
// The work is done, but the store could not keep its answer. A version that
// does not know this mark reads it as a stored value and does not run the
// handler again either.
const _DONE = 2;

const _FINGERPRINT_MAX_NODES = 100000;
const _FINGERPRINT_MAX_BYTES = 16 * 1024 * 1024;
const _PLAIN_MAX_NODES = 1000;
const _PLAIN_MAX_DEPTH = 32;

/**
 * SHA-256 as hexadecimal. In one step where the runtime has it, which takes a
 * third of the time of a hash object for a short text.
 * @type {(data: string | Uint8Array) => string}
 */
const _sha256 = typeof crypto.hash === 'function'
	? (data) => crypto.hash('sha256', data, 'hex')
	: (data) => crypto.createHash('sha256').update(data).digest('hex');

/** `JSON.stringify` of a string, without the call for a short one that needs no escaping. @param {string} s */
function _quoted(s) {
	if (s.length > 40) return JSON.stringify(s);
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c < 0x20 || c > 0x7e || c === 0x22 || c === 0x5c) return JSON.stringify(s);
	}
	return '"' + s + '"';
}

/** The order of `Array.prototype.sort`, which costs more than the rest for the few keys of most objects. @param {string[]} keys */
function _sortKeys(keys) {
	if (keys.length > 16) return keys.sort();
	for (let i = 1; i < keys.length; i++) {
		const key = keys[i];
		let at = i;
		while (at > 0 && keys[at - 1] > key) { keys[at] = keys[at - 1]; at--; }
		keys[at] = key;
	}
	return keys;
}

let _plainNodes = 0;

/**
 * The text `_hashStable` hashes, for what most calls send: plain objects, lists
 * and values, not many and not deep. Undefined for everything else, also for a
 * circular reference: `_hashStable` decides about those.
 * @param {any} v @param {number} depth
 * @returns {string | undefined}
 */
function _plainText(v, depth) {
	if (--_plainNodes < 0) return undefined;
	if (typeof v === 'string') return _quoted(v);
	if (v === null || typeof v !== 'object') {
		return typeof v === 'symbol' || typeof v === 'function' ? undefined : JSON.stringify(v) ?? 'null';
	}
	if (depth === 0) return undefined;
	if (Array.isArray(v)) {
		let text = '[';
		for (let i = 0; i < v.length; i++) {
			const part = _plainText(v[i], depth - 1);
			if (part === undefined) return undefined;
			text += i === 0 ? part : ',' + part;
		}
		return text + ']';
	}
	const proto = Object.getPrototypeOf(v);
	if (proto !== Object.prototype && proto !== null) return undefined;
	const keys = _sortKeys(Object.keys(v));
	let text = '{';
	for (let i = 0; i < keys.length; i++) {
		const part = _plainText(v[keys[i]], depth - 1);
		if (part === undefined) return undefined;
		text += (i === 0 ? '' : ',') + _quoted(keys[i]) + ':' + part;
	}
	return text + '}';
}

// Forget-tombstone grace window (ms). A commit is dropped when its slot was
// acquired at-or-before the user's last purge PLUS this window - not merely
// at-or-before it. Acquire and purge times are sub-ms MONOTONIC stamps, so
// without an explicit grace a duplicate re-acquiring microseconds after the
// purge would slip past and re-cache the erased user. 1000ms reproduces the
// coarse ~1s over-drop the old 1Hz cached-wall clock produced implicitly (a
// duplicate re-acquiring within the same wall tick as the purge was dropped).
const _IDEMPOTENCY_FORGET_GRACE_MS = 1000;

const _OWN_SHARE = 1;
const _SHARED_LIMIT = 2;

const _DEFAULT_TTL_SECONDS = 48 * 3600;
// How long a browser keeps a stored offline edit by default. A queue that keeps
// its edits for longer is not remembered for longer.
const _MAX_QUEUED_TTL_SECONDS = 7 * 24 * 3600;
// Two servers, or a server and its store, can disagree about the time by what
// an ordinary correction of a clock moves it. Within this much of the limit a
// repeat counts as past it; for a short limit within a tenth of it.
const _MAX_CLOCK_SLACK_MS = 3600 * 1000;

// The results in memory begin with this process, or with a reload of the module.
let _startedAt = monotonicNow();
/**
 * What a mark says of them: a name, and a clock that nobody sets. Its zero is
 * random, so that a mark does not tell how long the server has been running.
 * @type {{ id: string, zero: number } | null}
 */
let _ownMemory = null;
const _memoryMark = () => _ownMemory ??= { id: randomUuid().replaceAll('-', '').slice(0, 12), zero: randomFloat() * 2 ** 40 - monotonicNow() };

/**
 * How long to remember a call, in seconds: the default TTL, or as long as the
 * offline queue that sent it can repeat it.
 * @param {any} keep milliseconds, from the client
 */
function _queuedTtl(keep) {
	if (typeof keep !== 'number' || !(keep > _DEFAULT_TTL_SECONDS * 1000)) return _DEFAULT_TTL_SECONDS;
	return Math.min(Math.ceil(keep / 1000), _MAX_QUEUED_TTL_SECONDS);
}

/**
 * Whether it is a guest, and too few bits to say who it is but enough to notice
 * that it is somebody else.
 * @param {string | null | undefined} tenant @param {string | null} user
 */
function _callerHint(tenant, user) {
	return (user === null ? 'a' : 'u') + parseInt(_sha256(JSON.stringify([tenant ?? null, user])).slice(0, 4), 16).toString(36);
}

/**
 * What the offline queue stores with a call before it sends it: the time here,
 * which process that is with the time of its own clock, and whose call it will
 * be. Opaque to the client, which returns it if it has to repeat the call.
 * @param {{ tenantId?: string | null, user?: any }} ctx
 */
export function _retryMark(ctx) {
	const { id, zero } = _memoryMark();
	return [Math.floor(runtimeNow()).toString(36), id, Math.floor(zero + monotonicNow()).toString(36), _callerHint(ctx.tenantId, _getAuthenticatedId(ctx))].join('.');
}

/** @param {number} age @param {number} kept for how long the result was kept, in ms */
function _isRemembered(age, kept) {
	const slack = Math.min(_MAX_CLOCK_SLACK_MS, kept / 10);
	return age > -slack && age + slack < kept;
}

/**
 * Whether a call that the client sent before can have run although the store has
 * nothing under its key. With a mark (`since`) this needs no clock but the
 * server's own. Without one the page measured how long ago it was (`age`), or
 * does not know it, and then nobody does.
 * @param {{ since?: unknown, age?: unknown }} retry from the client
 * @param {number} ttl for how long a result is kept, in ms
 * @param {any} memory the store of this process, if the call uses that
 * @param {any} meta the caller as that store knows it
 * @param {string} caller its `_callerHint`
 * @returns {LiveError | null} what to answer then
 */
function _mayHaveRun({ since, age }, ttl, memory, meta, caller) {
	if (ttl === 0) return null;
	const tick = monotonicNow();
	let remembered;
	if (since !== undefined) {
		const [time, id, ticks, who] = typeof since === 'string' ? since.split('.') : [];
		// Results are kept apart by caller: as somebody else it would not find its
		// own. A guest can sign in again, and the queue waits for that.
		if (who !== caller && who?.[0] === 'u' && caller[0] === 'a') {
			return new LiveError('UNAUTHENTICATED', 'this call was sent before by a signed-in user; sign in to send it again');
		}
		const age = runtimeNow() - parseInt(time, 36);
		if (!memory) remembered = _isRemembered(age, ttl);
		else {
			const own = _memoryMark();
			const sentTick = parseInt(ticks, 36) - own.zero;
			remembered = id === own.id && sentTick > memory.lostUntil(meta) && _isRemembered(Math.max(age, tick - sentTick), ttl);
		}
		remembered &&= who === caller;
	} else {
		if (age === undefined) return null;
		remembered = typeof age === 'number' && _isRemembered(age, memory ? Math.min(ttl, tick - _startedAt, tick - memory.lostUntil(meta)) : ttl);
	}
	return remembered ? null : new LiveError('IDEMPOTENCY_KEY_EXPIRED', 'this call was sent before and its answer was lost; the server no longer knows whether it ran, so the handler was not run again');
}

/**
 * Stream a deterministic canonical representation of `root` directly into a
 * SHA-256 hash: object keys are sorted so payloads differing only in key order
 * fingerprint identically. Uses an explicit heap stack with bounded node and
 * byte budgets (no JS call-stack recursion), and rejects circular references
 * and detached binary buffers.
 * @param {any} root
 * @returns {string}
 */
function _hashStable(root) {
	_plainNodes = _PLAIN_MAX_NODES;
	const plain = _plainText(root, _PLAIN_MAX_DEPTH);
	if (plain !== undefined && plain.length <= _FINGERPRINT_MAX_BYTES) return _sha256(plain).slice(0, 32);
	let nodes = 0;
	let bytes = 0;
	const hash = crypto.createHash('sha256');
	/** @type {Set<object>} */
	const active = new Set();
	/** @type {Array<{ kind: 0, obj: any[], index: number } | { kind: 1, obj: Record<string, any>, keys: string[], index: number }>} */
	const stack = [];

	/** @param {string} chunk */
	const writeStr = (chunk) => {
		bytes += chunk.length;
		if (bytes > _FINGERPRINT_MAX_BYTES) throw new Error('maximum byte budget exceeded');
		hash.update(chunk);
	};

	/**
	 * @param {string} tag
	 * @param {Uint8Array} view
	 */
	const writeBytes = (tag, view) => {
		bytes += tag.length + view.byteLength + 16;
		if (bytes > _FINGERPRINT_MAX_BYTES) throw new Error('maximum byte budget exceeded');
		hash.update(tag);
		hash.update(String(view.byteLength));
		hash.update(':');
		hash.update(view);
		hash.update(';');
	};

	/** @param {any} v */
	const emit = (v) => {
		if (++nodes > _FINGERPRINT_MAX_NODES) throw new Error('maximum node count exceeded');
		if (v === null || typeof v !== 'object') {
			if (typeof v === 'symbol' || typeof v === 'function') throw new Error('unsupported value type');
			const s = JSON.stringify(v);
			writeStr(s === undefined ? 'null' : s);
			return;
		}
		if (v instanceof ArrayBuffer) {
			if (v.detached) throw new Error('detached ArrayBuffer');
			writeBytes('#ab:', new Uint8Array(v));
			return;
		}
		if (ArrayBuffer.isView(v)) {
			if (v.buffer instanceof ArrayBuffer && v.buffer.detached) throw new Error('detached buffer view');
			const tag = v instanceof Uint8Array ? '#u8:' : '#view:' + (v.constructor?.name || 'View') + ':';
			writeBytes(tag, new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
			return;
		}
		if (v instanceof Date) {
			writeStr('#date:' + (Number.isNaN(v.getTime()) ? 'NaN' : v.toISOString()) + ';');
			return;
		}
		if (v instanceof Map || v instanceof Set || v instanceof RegExp) {
			throw new Error('unsupported object type');
		}
		if (active.has(v)) throw new Error('circular reference');
		if (Array.isArray(v)) {
			if (nodes + v.length > _FINGERPRINT_MAX_NODES) throw new Error('maximum node count exceeded');
			active.add(v);
			writeStr('[');
			stack.push({ kind: 0, obj: v, index: 0 });
			return;
		}
		const keys = Object.keys(v);
		if (nodes + keys.length > _FINGERPRINT_MAX_NODES) throw new Error('maximum node count exceeded');
		keys.sort();
		active.add(v);
		writeStr('{');
		stack.push({ kind: 1, obj: v, keys, index: 0 });
	};

	emit(root);
	while (stack.length > 0) {
		const frame = stack[stack.length - 1];
		if (frame.kind === 0) {
			if (frame.index >= frame.obj.length) {
				writeStr(']');
				active.delete(frame.obj);
				stack.pop();
				continue;
			}
			if (frame.index > 0) writeStr(',');
			emit(frame.obj[frame.index++]);
		} else {
			if (frame.index >= frame.keys.length) {
				writeStr('}');
				active.delete(frame.obj);
				stack.pop();
				continue;
			}
			if (frame.index > 0) writeStr(',');
			const key = frame.keys[frame.index++];
			writeStr(JSON.stringify(key) + ':');
			emit(frame.obj[key]);
		}
	}
	return hash.digest('hex').slice(0, 32);
}

/**
 * Detect the mark of work that is done and whose answer the store could not
 * keep: strictly `{ _ENV: 2, _FP }`. A handler's own return value is always
 * stored inside an envelope, so it cannot look like this mark.
 * @param {any} cached
 * @returns {boolean}
 */
function _isDoneMark(cached) {
	if (cached === null || typeof cached !== 'object' || Array.isArray(cached)) return false;
	return cached[_ENV] === _DONE && typeof cached[_FP] === 'string' && Object.keys(cached).length === 2;
}

/**
 * Whether a store refused an answer before it wrote anything: it says so with
 * its error code, or the answer has no JSON form at all. Such a commit is not
 * ambiguous: nothing was recorded.
 * @param {any} err @param {unknown} data
 */
function _answerRefused(err, data) {
	if (err?.code === 'IDEMPOTENCY_RESULT_TOO_LARGE') return true;
	if (!(err instanceof TypeError)) return false;
	try { return data !== undefined && typeof JSON.stringify(data) !== 'string'; } catch { return true; }
}

/**
 * Detect whether a cached store value is an internal fingerprint envelope.
 * New entries carry strictly `{ _ENV: 1, _FP, _VAL? }`; legacy pre-tag entries
 * carry strictly `{ _FP, _VAL? }`. Validating against `Object.keys(cached)`
 * ensures only own enumerable keys are accepted and extra/non-enumerable keys
 * cannot forge or collide with an envelope.
 * @param {any} cached
 * @returns {boolean}
 */
function _isIdempotencyEnvelope(cached) {
	if (cached === null || typeof cached !== 'object' || Array.isArray(cached)) return false;
	const keys = Object.keys(cached);
	if (!keys.includes(_FP) || typeof cached[_FP] !== 'string') return false;
	if (keys.includes(_ENV)) {
		return cached[_ENV] === 1 && (keys.length === 2 || (keys.length === 3 && keys.includes(_VAL)));
	}
	return keys.length === 1 || (keys.length === 2 && keys.includes(_VAL));
}

/**
 * Fingerprint the request args so a replayed idempotency key carrying a
 * DIFFERENT payload is caught (a typed error) instead of silently returning the
 * first request's cached result. Fails closed with `INVALID_REQUEST` when args
 * cannot be canonically serialized (for example, exceeding the node/byte
 * budget, circular references, or unsupported values).
 * @param {any[]} args
 * @returns {string}
 */
function _fingerprintArgs(args) {
	try {
		return _hashStable(args);
	} catch {
		throw new LiveError('INVALID_REQUEST', 'idempotency request arguments could not be fingerprinted');
	}
}

/**
 * Non-privileged, stable fingerprint of a caller's authenticated identity, folded
 * into the cache key so a client-supplied idempotency key cannot become an
 * authz-bypass. Hashed (not the raw id) so the user id never lands in a Redis /
 * Postgres key or a slow-log; fixed length so the key budget is bounded. A string
 * input cannot make `createHash` throw, so this always returns a segment for an
 * authenticated user (fail-closed: identity scoping is never silently skipped).
 * @param {string} id
 * @returns {string}
 */
function _fingerprintIdentity(id) {
	return _sha256(Buffer.from(String(id), 'utf16le')).slice(0, 32);
}

/**
 * The fingerprint of each connected user who sent a key, and the id it was made
 * from. It goes with the user data of the connection.
 * @type {WeakMap<object, { id: string, print: string }>}
 */
const _identityPrints = new WeakMap();

/** @param {string} id @param {any} holder The user data the id comes from */
function _identityPrint(id, holder) {
	if (holder === null || typeof holder !== 'object') return _fingerprintIdentity(id);
	let known = _identityPrints.get(holder);
	if (known === undefined || known.id !== id) _identityPrints.set(holder, known = { id, print: _fingerprintIdentity(id) });
	return known.print;
}

// Keep ordinary components readable. The reserved marker distinguishes an
// encoded component even from literal text spelling its Base64 representation.
// UTF-16 preserves every JS code unit, including an unpaired surrogate.
/** @param {string} value */
function keyPart(value) {
	return value.startsWith('~') || /[:\0\ud800-\udfff]/.test(value)
		? '~' + Buffer.from(value, 'utf16le').toString('base64url') : value;
}

/**
 * Tenant ids are validated non-empty ASCII labels, or absent. Application
 * keys can be deliberately shared across callers. Envelope keys never are.
 * @internal
 * @param {string | null | undefined} tenant
 * @param {string | undefined} path
 * @param {string | null} user
 * @param {boolean} application
 * @param {string} key
 * @param {any} [holder] The user data `user` comes from
 */
export function _rpcIdempotencyKey(tenant, path, user, application, key, holder) {
	const owner = application ? 'k' : user === null ? 'a' : 'u' + _identityPrint(user, holder);
	const prefix = 'rpc2:' + (tenant ?? '') + ':';
	const suffix = ':' + owner + ':' + keyPart(key);
	const encoded = prefix + keyPart(path || '') + suffix;
	// Bound long route names for both store limits (1024 characters and the
	// PostgreSQL index byte limit). A leading '~~' cannot occur in keyPart.
	// A character has at most three bytes, so a short key needs no counting.
	if (encoded.length > 1024 || (encoded.length > 897 && Buffer.byteLength(encoded) > 2692)) {
		return prefix + '~~' + _sha256(Buffer.from(path || '', 'utf16le')) + suffix;
	}
	return encoded;
}

/** @type {{ acquire: (key: string, ttlSec: number) => Promise<any> } | null} */
let _defaultIdempotencyStore = null;

/**
 * Entries in the order they came. Each can leave without a search, and the
 * oldest is found without one. An entry is in one line at most.
 */
class Line {
	/** @type {Entry | null} */ first = null;
	/** @type {Entry | null} */ last = null;

	/** @param {Entry} entry */
	add(entry) {
		entry.line = this;
		entry.before = this.last;
		if (this.last === null) this.first = entry;
		else this.last.after = entry;
		this.last = entry;
	}

	/** @param {Entry} entry */
	remove(entry) {
		if (entry.before === null) this.first = entry.after;
		else entry.before.after = entry.after;
		if (entry.after === null) this.last = entry.before;
		else entry.after.before = entry.before;
		entry.line = entry.before = entry.after = null;
	}
}

/**
 * A key, from the call that takes it until its result is given up. While the
 * call runs `line` is null, and the promise is made for the first caller that
 * waits for it: most keys are used once. `tick` is when the result was stored,
 * in monotonic time.
 * @typedef {{
 *   key: string, owner: Principal, user: UserRecord | null,
 *   value: any, tick: number, expiresAt: number, line: Line | null, before: Entry | null, after: Entry | null,
 *   promise: Promise<Settled> | null, resolve: ((settled: Settled) => void) | null, reject: ((error: Error) => void) | null
 * }} Entry
 * @typedef {{ value: any, fallback: boolean }} Settled
 */

/**
 * Who a slot is charged to. `slots` are those of its tenant, or of the pool for
 * work the server scheduled. `results`: what it may give up. `shared`: its other
 * results by TTL, so in the order they expire. `running`: how many of its calls
 * on keys it cannot give up still run, by TTL; `runningOwn`: on keys it can.
 * @typedef {{
 *   pkey: string, slots: Slots, guest: boolean, count: number,
 *   results: Line, shared: Map<number, Line>, running: Map<number, number>, runningOwn: number
 * }} Principal
 * @typedef {{ tenant: string | null, pool: boolean, limit: number, count: number }} Slots
 */

/**
 * A signed-in user with calls or results here. `active` counts the calls that
 * hold a slot or wait for one, `kept` the results, which all belong to `owner`.
 * @typedef {{ name: string, active: number, kept: number, owner: Principal | null, purgedAt: number | undefined }} UserRecord
 */

/**
 * Lazy in-process idempotency store. Three-state acquire matching the contract
 * of `createIdempotencyStore` from svelte-adapter-uws-extensions, so swapping
 * the default for a multi-instance backend is a one-line change.
 * Bounds cached results plus running keys by maxEntries; lazy-sweeps expired
 * records every 30s or when needed for admission.
 *
 * Capacity is charged to the caller that created a slot: its tenant, and within
 * the tenant its principal (the authenticated identity, the connection for an
 * anonymous caller, or one bucket for server-side calls with neither). A tenant
 * may hold a tenth of the store and a principal a tenth of its tenant's share,
 * and the last tenth of each level is kept for holders below a hundredth of it.
 * Anonymous connections share the space before both reserves. A reconnect
 * keeps access to existing results but cannot claim a new reserved slot.
 * Cron jobs and alarms are charged to pools of their own beside the store, so
 * callers cannot crowd them out. The alarm pool is divided between tenants the
 * same way, since rooms (and so alarms) follow visitor activity.
 *
 * Only a principal at its own share gives up a result, and only one whose key
 * is its own (from the client envelope). A key from `keyFrom` may be shared by
 * design, so another caller may still retry it; it is never given up. Every other
 * limit refuses the new key, so no caller's traffic can evict a result another
 * caller may retry.
 */
export function _createInMemoryIdempotencyStore({ maxEntries = 10000 } = {}) {
	const tenantLimit = Math.min(1000, maxEntries);
	const reserve = Math.min(1000, Math.floor(maxEntries / 10));
	const reserveLimit = Math.min(100, reserve);
	// Pools beside the store for work the server scheduled itself.
	/** @type {{ cron: Slots, alarm: Slots }} */
	const pools = {
		cron: { tenant: null, pool: true, limit: Math.max(1, reserve), count: 0 },
		alarm: { tenant: null, pool: true, limit: Math.max(1, reserve), count: 0 }
	};
	/** @type {Map<string | null, Slots>} Tenants that hold slots outside of these pools */
	const tenants = new Map();
	/** @type {Map<string, Principal>} */
	const principals = new Map();
	/** @type {Map<string, Entry>} Running calls and kept results by cache key */
	const entries = new Map();
	/** @param {Entry} entry */
	const settlementOf = (entry) => entry.promise ??= new Promise((resolve, reject) => { entry.resolve = resolve; entry.reject = reject; });
	/**
	 * Results that were given up before their time, by who can ask for them
	 * again: when the newest of them had been stored (monotonic), and when the
	 * last of them would have expired (wall). All anonymous callers of a tenant
	 * are one, since a visitor comes back on another connection.
	 * @type {Map<string, { tick: number, until: number }>}
	 */
	const givenUp = new Map();
	// The same for results that were erased. One time for everybody, so that
	// nothing here says whose they were.
	let erasedTick = -Infinity;
	// Right-to-erasure reverse index. Idempotency cache keys are opaque
	// (RPC path + tenant + a sha256 identity fingerprint), so `live.forget`
	// cannot find a user's keys by substring without risking a collision miss
	// or an over-delete - a security hole. Instead the store knows, for each
	// tenant-scoped user key (supplied by the caller via `acquire`'s
	// `meta.user`), the principal its slots are charged to, whose results are
	// exactly that user's. The record also pins the latest erasure stamp while
	// any acquired slot or duplicate waiter is active, so it must survive
	// without results until its last active arrival settles.
	/** @type {Map<string, UserRecord>} */
	const users = new Map();
	// Forget tombstones: the most recent purge time per tenant-scoped user key,
	// stamped in MONOTONIC time (step-immune, sub-ms). A slot acquired at-or-before
	// its user's last purge (plus the grace window) must NOT cache on commit
	// - otherwise an idempotent RPC that was already in flight when `live.forget`
	// ran would re-cache the forgotten user's freshly-computed result for the
	// full TTL (a residual-PII window invisible to a purge that scans only
	// already-committed keys). Monotonic time closes an NTP-backward-step hole a
	// wall stamp carried: a backward wall step could drag the purge time below the
	// in-flight acquire time and let the commit through. The explicit grace window
	// reproduces the coarse ~1s over-drop the old cached-wall clock gave implicitly
	// (a duplicate re-acquiring in the same wall tick as the purge was dropped),
	// now that both stamps are sub-ms. Recent tombstones are swept after 30s;
	// active arrivals retain their shared purge stamp until they settle, even when
	// a handler or a duplicate waiter outlives that sweep.
	/** @type {Map<string, number>} tenant-scoped user key -> last purge monotonic ms */
	const purgedAt = new Map();
	let lastSweep = runtimeNow();
	let nextExpiry = Infinity;

	/** Forget a key, whether its call still runs or its result is kept. @param {Entry} entry */
	function _drop(entry) {
		entries.delete(entry.key);
		const { owner, user } = entry;
		if (entry.line !== null) {
			entry.line.remove(entry);
			if (user !== null && --user.kept === 0 && user.active === 0) users.delete(user.name);
		}
		if (--owner.count === 0 && principals.get(owner.pkey) === owner) principals.delete(owner.pkey);
		if (--owner.slots.count === 0 && !owner.slots.pool) tenants.delete(owner.slots.tenant);
	}

	// Admission pressure: 0 admits, _OWN_SHARE means the principal holds its whole
	// share, _SHARED_LIMIT means a store, tenant or reserve limit applies.
	/** @param {string | null} tenant @param {number} held What the principal holds @param {Slots | null} pool @param {boolean} guest */
	function _pressure(tenant, held, pool, guest) {
		// Without a tenant resolver there is no tenant boundary to divide the
		// store by, so an app that never configures one keeps all of it. With a
		// resolver, callers it leaves unscoped stay one capped bucket so they
		// cannot crowd out resolved tenants.
		const whole = tenant === null && !_isTenancyEnabled();
		// Cron is bounded by its pool only. The alarm pool is divided between
		// tenants like the store: a tenth each, and its last tenth kept for
		// tenants holding below a hundredth.
		if (pool === pools.cron) return pool.count >= pool.limit ? _SHARED_LIMIT : 0;
		if (pool === pools.alarm) {
			if (pool.count >= pool.limit) return _SHARED_LIMIT;
			if (whole) return 0;
			const tenth = Math.max(1, Math.floor(pool.limit / 10));
			if (held >= tenth) return _OWN_SHARE;
			return pool.count >= pool.limit - tenth && held >= Math.max(1, Math.floor(pool.limit / 100)) ? _SHARED_LIMIT : 0;
		}
		const share = whole ? maxEntries : tenantLimit;
		if (held >= Math.max(1, Math.floor(share / 10))) return _OWN_SHARE;
		const used = entries.size - pools.cron.count - pools.alarm.count;
		// A connection can replace one of its own results above without
		// growing the store. A new guest slot must stay out of both reserves.
		if (used >= maxEntries || (used >= maxEntries - reserve && guest)) return _SHARED_LIMIT;
		const count = tenants.get(tenant)?.count ?? 0;
		const inReserve = used >= maxEntries - reserve && count >= reserveLimit;
		if (whole ? inReserve && tenants.size > (count > 0 ? 1 : 0) : count >= tenantLimit || inReserve) return _SHARED_LIMIT;
		// The same reserve one level down: principals inside the tenant's share.
		if (count >= share - Math.floor(share / 10) && (guest || held >= Math.max(1, Math.floor(share / 100)))) return _SHARED_LIMIT;
		return 0;
	}

	function _recordCapacity(outcome) {
		serverState.metricsInstruments?.idempotencyCapacity?.inc({ outcome });
	}

	// Milliseconds until the earliest of a principal's results can expire: a
	// cached one, or the result of a running call committed now. That is the
	// soonest its share can admit a key it cannot replace, unless a running call
	// fails first. None while a call on a key of its own runs: once committed it
	// can be replaced, so a retry soon may be admitted. Each TTL's keys sit in
	// commit order, which is expiry order while the wall clock does not step
	// back, so this reads one key per distinct TTL; a backward step only makes
	// the hint approximate.
	/** @param {Principal | undefined} owner @param {number} now */
	function _retryAfter(owner, now) {
		if (!owner || owner.runningOwn > 0) return undefined;
		let first = Infinity;
		for (const line of owner.shared.values()) if (line.first !== null && line.first.expiresAt < first) first = line.first.expiresAt;
		for (const ttl of owner.running.keys()) if (now + ttl < first) first = now + ttl;
		return first === Infinity ? undefined : Math.max(0, Math.ceil(first - now));
	}

	/** @param {string | null} name @returns {UserRecord | null} */
	function _retainUser(name) {
		if (name === null) return null;
		let user = users.get(name);
		if (!user) users.set(name, user = { name, active: 0, kept: 0, owner: null, purgedAt: purgedAt.get(name) });
		user.active++;
		return user;
	}
	/** @param {UserRecord | null} user */
	function _releaseUser(user) {
		if (user && --user.active === 0 && user.kept === 0) users.delete(user.name);
	}

	/** @param {number} now */
	function _sweepResults(now) {
		nextExpiry = Infinity;
		for (const entry of entries.values()) {
			if (entry.line === null) continue;
			if (entry.expiresAt <= now) _drop(entry);
			else if (entry.expiresAt < nextExpiry) nextExpiry = entry.expiresAt;
		}
		for (const [who, { until }] of givenUp) if (until <= now) givenUp.delete(who);
	}

	/** @param {string | null | undefined} tenant @param {string} principal */
	function _askerOf(tenant, principal) {
		return (tenant ?? '') + '\0' + (principal[0] === 'c' ? 'c' : principal);
	}

	/**
	 * @param {string} key @param {number} ttlSec @param {UserRecord | null} user @param {number} acquiredAt
	 * @param {string | null} tenant @param {string} principal @param {Slots | null} pool @param {boolean} ownKey
	 */
	function _acquireSlot(key, ttlSec, user, acquiredAt, tenant, principal, pool, ownKey) {
		// A result that expired while this caller waited on its running sibling
		// still holds its slot; drop it so the key is not charged twice.
		const expired = entries.get(key);
		if (expired !== undefined) _drop(expired);
		// A validated tenant id has no NUL, so the first NUL ends it.
		const pkey = (tenant ?? '') + '\0' + principal;
		const guest = principal[0] === 'c';
		let owner = principals.get(pkey);
		if (_pressure(tenant, owner === undefined ? 0 : owner.count, pool, guest)) {
			const now = runtimeNow();
			// Reclaim expired results on pressure, even before the periodic sweep.
			// A full cache of live results rejects between expiries without walking
			// it: a refusal reads at most one key per distinct TTL of the caller.
			if (now >= nextExpiry) _sweepResults(now);
			const pressure = _pressure(tenant, owner === undefined ? 0 : owner.count, pool, guest);
			if (pressure) {
				// A caller at its own share swaps its own oldest result for the new
				// key, which leaves every level exactly as full as before. Any other
				// limit is pressure from other callers, and giving up a result there
				// would let their traffic re-run this caller's effect on retry.
				const oldest = pressure === _OWN_SHARE && owner !== undefined ? owner.results.first : null;
				if (oldest === null) {
					_releaseUser(user);
					_recordCapacity('rejected');
					if (pressure === _OWN_SHARE) {
						const retryAfter = _retryAfter(owner, now);
						if (retryAfter === undefined) throw new LiveError('IDEMPOTENCY_CAPACITY', 'This caller holds its whole share of the idempotency store; the handler has not run. Retry shortly: a call of its own that is still running can be replaced once it finishes.');
						throw new LiveError('IDEMPOTENCY_CAPACITY', 'This caller holds its whole share of the idempotency store and none of it can be replaced; the handler has not run. Retry after retryAfter milliseconds, when the first of its results can expire.', { retryAfter });
					}
					throw new LiveError('IDEMPOTENCY_CAPACITY', 'The idempotency store is full; the handler has not run. Retry after capacity becomes available.');
				}
				const asker = _askerOf(tenant, principal);
				const before = givenUp.get(asker);
				givenUp.set(asker, { tick: Math.max(oldest.tick, before?.tick ?? oldest.tick), until: Math.max(oldest.expiresAt, before?.until ?? oldest.expiresAt) });
				_drop(oldest);
				_recordCapacity('replaced');
			}
			// Losing its last key takes a principal off the list.
			owner = principals.get(pkey);
		}
		if (owner === undefined) {
			let slots = pool ?? tenants.get(tenant);
			if (slots === undefined) tenants.set(tenant, slots = { tenant, pool: false, limit: 0, count: 0 });
			owner = { pkey, slots, guest, count: 0, results: new Line(), shared: new Map(), running: new Map(), runningOwn: 0 };
			principals.set(pkey, owner);
		}
		owner.count++;
		owner.slots.count++;
		const charged = owner;
		/** @type {Entry} */
		const entry = { key, owner, user, value: undefined, tick: 0, expiresAt: 0, line: null, before: null, after: null, promise: null, resolve: null, reject: null };
		entries.set(key, entry);

		let settled = false;
		const ttlMs = ttlSec * 1000;
		if (ownKey) charged.runningOwn++;
		else charged.running.set(ttlMs, (charged.running.get(ttlMs) || 0) + 1);
		const stopRunning = () => {
			if (ownKey) { charged.runningOwn--; return; }
			const left = /** @type {number} */ (charged.running.get(ttlMs)) - 1;
			if (left > 0) charged.running.set(ttlMs, left);
			else charged.running.delete(ttlMs);
		};
		return {
			acquired: true,
			/**
			 * Keep `value` and give it to the callers that wait for it, or
			 * only give it to them when it is a fallback.
			 * @param {any} value @param {boolean} [fallback]
			 */
			async commit(value, fallback = false) {
				if (settled) return;
				settled = true;
				stopRunning();
				// Drop the cache write if this user was purged at-or-after this
				// slot was acquired (within the grace window): the request was in
				// flight when live.forget ran, so caching its result would
				// resurrect the forgotten user. Both stamps are MONOTONIC so a
				// backward wall step cannot let the commit through; the grace
				// window also drops a duplicate that re-acquires just after the
				// purge, matching the old cached-wall over-drop.
				const tomb = user?.purgedAt;
				const forgotten = tomb !== undefined && tomb + _IDEMPOTENCY_FORGET_GRACE_MS >= acquiredAt;
				if (forgotten) erasedTick = monotonicNow();
				if (ttlMs > 0 && !forgotten && !fallback) {
					entry.value = value;
					entry.tick = monotonicNow();
					entry.expiresAt = runtimeNow() + ttlMs;
					if (entry.expiresAt < nextExpiry) nextExpiry = entry.expiresAt;
					let line = charged.results;
					if (!ownKey) {
						line = /** @type {Line} */ (charged.shared.get(ttlMs));
						if (line === undefined) charged.shared.set(ttlMs, line = new Line());
					}
					line.add(entry);
					if (user !== null) { user.kept++; user.owner = charged; }
				} else {
					_drop(entry);
				}
				_releaseUser(user);
				entry.resolve?.({ value, fallback });
			},
			async abort() {
				if (settled) return;
				settled = true;
				stopRunning();
				_drop(entry);
				_releaseUser(user);
				entry.reject?.(new Error('ABORTED'));
			}
		};
	}

	// The principal capacity is charged to: the authenticated identity, else
	// the anonymous caller's connection, else cron or the tenant's alarms,
	// else one bucket for the remaining calls (server-side loads, actions).
	function _principalOf(meta) {
		const connection = meta?.connection;
		const origin = meta?.origin;
		return meta?.user != null ? 'u:' + String(meta.user) : connection != null ? 'c:' + connection
			: origin === 'cron' ? 's' : origin === 'alarm' ? 'a' : 'd';
	}

	return {
		/**
		 * The monotonic time up to which a result of this caller can be gone before
		 * its time.
		 * @param {any} meta @returns {number}
		 */
		lostUntil(meta) {
			return Math.max(erasedTick, givenUp.get(_askerOf(meta?.tenant, _principalOf(meta)))?.tick ?? -Infinity);
		},
		/**
		 * Whether a call with this key gets an answer without running.
		 * @param {string} key
		 */
		holds(key) {
			const entry = entries.get(key);
			return entry !== undefined && (entry.line === null || entry.expiresAt > runtimeNow());
		},
		async acquire(key, ttlSec, meta) {
			const now = runtimeNow();
			// Snapshot the acquire time at ARRIVAL (MONOTONIC), before the inflight
			// wait loop below. A duplicate that parks waiting for an in-flight sibling
			// must keep its true arrival time as `acquiredAt`: if it re-stamped after
			// the wait, a duplicate that arrived BEFORE a concurrent live.forget but
			// re-ran after it (once the racing sibling was dropped) would slip past the
			// tombstone drop and re-cache the erased user. Reading it here, next to the
			// wall `now`, mirrors how the dead-letter store threads its true start time.
			const acquiredAt = monotonicNow();
			if (now - lastSweep >= 30000) {
				lastSweep = now;
				_sweepResults(now);
				// Drop old recent-arrival tombstones. Active arrivals hold a
				// separate shared stamp through their handler or duplicate wait,
				// so this sweep cannot permit a late erased result to be cached.
				// Tombstone times are MONOTONIC, so age them against monotonicNow()
				// (never the wall `now` above - mixing domains would mis-drop a
				// tombstone across an NTP step).
				const monoCutoff = monotonicNow() - 30000;
				for (const [u, t] of purgedAt) {
					if (t < monoCutoff) purgedAt.delete(u);
				}
			}
			const known = entries.get(key);
			if (known !== undefined && known.line !== null) {
				if (known.expiresAt > now) return { result: known.value };
				_drop(known);
			}
			// Pin before waiting: duplicates keep the purge stamp belonging to their
			// arrival even when the original handler finishes after the lazy sweep.
			// The tenant-scoped user key this committed result belongs to, if the
			// caller is authenticated (forget reverse index). Anonymous calls pass
			// no user and stay unindexed. `meta` carries the raw { user, tenant } so
			// a durable backend can denormalize them into separate columns; the
			// in-memory index folds them into one key matching live.forget.
			const idemUser = meta && typeof meta.user === 'string' ? _tenantKey(meta.tenant, meta.user) : null;
			const user = _retainUser(idemUser);
			for (let entry = entries.get(key); entry !== undefined && entry.line === null; entry = entries.get(key)) {
				let settled;
				try { settled = await settlementOf(entry); } catch { settled = undefined; }
				if (settled !== undefined) {
					_releaseUser(user);
					return { result: settled.value, fallback: settled.fallback };
				}
				const again = entries.get(key);
				if (again !== undefined && again.line !== null && again.expiresAt > runtimeNow()) {
					_releaseUser(user);
					return { result: again.value };
				}
			}
			const principal = _principalOf(meta);
			// Only an envelope key from an identified caller or a connection is
			// that caller's own; the other buckets hold callers that cannot be told
			// apart, and a keyFrom key may be shared on purpose.
			const ownKey = meta?.shared === false && (principal[0] === 'u' || principal[0] === 'c');
			// Cron work spans tenants; alarms keep their room's tenant.
			const pool = principal === 's' ? pools.cron : principal === 'a' ? pools.alarm : null;
			return _acquireSlot(key, ttlSec, user, acquiredAt, pool === pools.cron ? null : meta?.tenant ?? null, principal, pool, ownKey);
		},
		/**
		 * Right-to-erasure: drop every cached + in-flight entry recorded under a
		 * tenant-scoped user key. Returns the number of cached results removed.
		 * @param {string} idemUser tenant-scoped user key (`_tenantKey(tenantId, userId)`)
		 * @returns {number}
		 */
		purgeUser(idemUser) {
			// Tombstone first: any commit for this user that races this purge (a
			// request already in flight when forget ran) is dropped on commit, so
			// it cannot re-cache the erased user. Recorded even when the user has
			// no committed keys yet - the in-flight request may commit moments later.
			// MONOTONIC (step-immune, sub-ms): a backward wall step could otherwise
			// stamp the purge below an in-flight acquire and let the commit through,
			// re-caching the erased user's PII for the full TTL.
			const stamp = monotonicNow();
			erasedTick = stamp;
			purgedAt.set(idemUser, stamp);
			const user = users.get(idemUser);
			if (!user) return 0;
			user.purgedAt = stamp;
			let n = 0;
			if (user.kept > 0) {
				const { results, shared } = /** @type {Principal} */ (user.owner);
				for (const line of [results, ...shared.values()]) {
					for (let entry = line.first, next; entry !== null; entry = next) {
						next = entry.after;
						// A store's own caller can name a user that is no string, which is not recorded.
						if (entry.user === user) { _drop(entry); n++; }
					}
				}
			}
			return n;
		}
	};
}

// Only a caller that actually runs the handler keeps the slot alive. An
// acquire that finishes after the pending wait timed out must still expire.
function _renewIdempotencyClaim(slot, started) {
	const delay = slot.renewAfterMs;
	if (!Number.isSafeInteger(delay) || delay < 1 || typeof slot.renew !== 'function') return;
	let timer;
	function schedule() {
		// The store starts the clock before the reply reaches us. Count
		// that time too, but never send overlapping renewal requests.
		const left = delay - (monotonicNow() - started);
		timer = setTimer(renew, Math.max(1, Math.min(left, 0x7fffffff)));
		timer?.unref?.();
	}
	async function renew() {
		started = monotonicNow();
		try {
			if (!await slot.renew()) return;
		} catch {
			// A lost acknowledgement leaves ownership uncertain. Only the
			// conditional commit can confirm the result. Never acquire again.
		}
		if (timer !== null) schedule();
	}
	schedule();
	return () => {
		if (timer !== null) clearTimer(timer);
		timer = null;
	};
}

// Durable stores report a held slot rather than parking the caller. Bound the
// entire follow-up wait, including a slow store read, without touching its owner.
function _waitPendingIdempotency(store, key, ttlSec, meta) {
	return new Promise((resolve, reject) => {
		let settled = false, pollTimer = null, delay = 10;
		const timeout = setTimer(() => finish(undefined, new LiveError('IDEMPOTENCY_IN_PROGRESS', 'The original request is still in progress; retry with the same idempotency key.')), 5000);
		function finish(slot, error) {
			if (settled) return;
			settled = true;
			clearTimer(timeout);
			if (pollTimer !== null) clearTimer(pollTimer);
			if (arguments.length > 1) reject(error); else resolve(slot);
		}
		async function poll() {
			pollTimer = null;
			try {
				const slot = await store.acquire(key, ttlSec, meta);
				if (settled) {
					// A timed-out read may have won an unused slot after its former
					// owner aborted. No handler ran here, so release only that slot.
					if (slot?.acquired) { try { await slot.abort(); } catch {} }
					return;
				}
				if (!slot?.pending) { finish(slot); return; }
				pollTimer = setTimer(poll, delay);
				delay = Math.min(delay * 2, 250);
			} catch (error) { finish(undefined, error); }
		}
		pollTimer = setTimer(poll, delay);
		delay *= 2;
	});
}

// Anonymous callers are charged per connection: a stable small number per socket.
/** @type {WeakMap<object, number>} */
const _connectionIds = new WeakMap();
let _nextConnectionId = 0;
function _connectionId(ws) {
	if (ws === null || typeof ws !== 'object') return null;
	let id = _connectionIds.get(ws);
	if (id === undefined) { id = ++_nextConnectionId; _connectionIds.set(ws, id); }
	return id;
}

function _getDefaultIdempotencyStore() {
	if (_defaultIdempotencyStore) return _defaultIdempotencyStore;
	_defaultIdempotencyStore = _createInMemoryIdempotencyStore();
	return _defaultIdempotencyStore;
}

/**
 * The store that `live.idempotent` uses without its `store` option, by name.
 * Passing it says that one store in each worker is enough.
 * @type {{ acquire: (key: string, ttlSec: number, meta?: any) => Promise<any> }}
 */
export const workerIdempotencyStore = Object.freeze({
	acquire: (/** @type {string} */ key, /** @type {number} */ ttlSec, /** @type {any} */ meta) => _getDefaultIdempotencyStore().acquire(key, ttlSec, meta)
});

// The default store knows only the calls of this thread. With several workers
// a retry can reach one that has not seen the first call, so a call with a key
// is refused instead of running its handler a second time.
function _idempotencyFault() {
	reportDeploymentFault('idempotency-workers', new LiveError('UNAVAILABLE',
		'live.idempotent() without a store option refuses calls with a key when the server runs several I/O workers (CLUSTER_WORKERS). ' +
		'Pass store: createIdempotencyStore(redis) from svelte-adapter-uws-extensions/redis/idempotency, or store: workerIdempotencyStore to keep one store in each worker on purpose.'));
	return new LiveError('UNAVAILABLE', 'No idempotency store is configured for several workers; the server log names the options');
}

/**
 * Reset the default in-process idempotency store. Tests only.
 * @internal
 */
export function _resetIdempotencyStore() {
	_defaultIdempotencyStore = null;
	_ownMemory = null;
	_startedAt = monotonicNow();
}

/**
 * Right-to-erasure for the default in-process idempotency store: drop every
 * cached + in-flight entry recorded under a tenant-scoped user key. No-op when
 * no default store has been created yet, or when the active store predates the
 * reverse index (a custom/durable store handles its own erasure through the
 * `live.forget` store seam). Called by the forget descriptor table.
 * @param {string} idemUser tenant-scoped user key (`_tenantKey(tenantId, userId)`)
 * @returns {number} cached results removed
 * @internal
 */
export function _purgeIdempotencyUser(idemUser) {
	const store = /** @type {any} */ (_defaultIdempotencyStore);
	if (!store || typeof store.purgeUser !== 'function') return 0;
	return store.purgeUser(idemUser);
}

function _recordLockEvent(status) {
	serverState.metricsInstruments?.lockEvents?.inc({ status });
}
function _countLockWaiters(delta) {
	serverState.lockWaiterCount += delta;
	serverState.metricsInstruments?.lockWaiters?.set?.(serverState.lockWaiterCount);
}

/** Bounded per-key FIFO; expiration removes a waiting node in constant time. */
function _createInMemoryLock() {
	/** @type {Map<string, any>} */
	const states = new Map();

	function unlink(state, waiter) {
		if (!waiter.queued) return;
		if (waiter.previous) waiter.previous.next = waiter.next;
		else state.head = waiter.next;
		if (waiter.next) waiter.next.previous = waiter.previous;
		else state.tail = waiter.previous;
		waiter.previous = waiter.next = null;
		waiter.queued = false;
		state.count--;
		if (waiter.timer !== null) { clearTimer(waiter.timer); waiter.timer = null; }
		_countLockWaiters(-1);
	}

	function advance(key, state) {
		const waiter = state.head;
		if (waiter) {
			assert(typeof waiter.resolve === 'function' && typeof waiter.reject === 'function', 'realtime/lock.waiter.shape', { hasResolve: typeof waiter.resolve === 'function', hasReject: typeof waiter.reject === 'function' });
			unlink(state, waiter);
			_recordLockEvent('acquired');
			waiter.runInContext(() => runHead(key, state, waiter.fn).then(waiter.resolve, waiter.reject));
			return;
		}
		state.running = false;
		if (states.get(key) === state) states.delete(key);
	}

	async function runHead(key, state, fn) {
		try { return await fn(); }
		finally { advance(key, state); }
	}

	return {
		withLock(key, fn, opts) {
			if (typeof key !== 'string' || key.length === 0) return Promise.reject(new Error('lock: key must be a non-empty string'));
			if (typeof fn !== 'function') return Promise.reject(new Error('lock: fn must be a function'));
			const maxWaitMs = opts?.maxWaitMs;
			const maxWaiters = opts?.maxWaitersPerKey ?? 1000;
			let state = states.get(key);
			if (!state) {
				state = { running: true, head: null, tail: null, count: 0 };
				states.set(key, state);
				return runHead(key, state, fn);
			}
			if (state.count >= maxWaiters) {
				_recordLockEvent('queue_full');
				return Promise.reject(new LiveError('LOCK_QUEUE_FULL', 'The lock waiter queue is full; the handler has not run. Retry after capacity becomes available.'));
			}
			return new Promise((resolve, reject) => {
				const runInContext = AsyncLocalStorage.snapshot();
				const waiter = { fn, runInContext, resolve, reject, timer: null, queued: true, previous: state.tail, next: null };
				if (state.tail) state.tail.next = waiter;
				else state.head = waiter;
				state.tail = waiter;
				state.count++;
				_countLockWaiters(1);
				_recordLockEvent('queued');
				if (maxWaitMs != null) {
					waiter.timer = setTimer(() => {
						if (!waiter.queued) return;
						waiter.timer = null;
						unlink(state, waiter);
						_recordLockEvent('wait_timeout');
						const err = new LiveError('LOCK_TIMEOUT', 'lock: timed out after ' + maxWaitMs + 'ms waiting for the lock', { params: { key, maxWaitMs } });
						/** @type {any} */ (err).key = key;
						/** @type {any} */ (err).maxWaitMs = maxWaitMs;
						reject(err);
					}, maxWaitMs);
				}
			});
		},
		held(key) { return states.has(key); },
		size() { return states.size; },
		clear() {
			for (const state of states.values()) while (state.head) {
				const waiter = state.head;
				unlink(state, waiter);
				waiter.reject(new LiveError('LOCK_CLEARED', 'lock: cleared'));
			}
			states.clear();
		}
	};
}

// Rejecting a caller cannot release mutual exclusion around work that is still
// running. The lock callback settles only with the handler, even after abort.
function _withLockDeadline(lock, key, invoke, ctx, opts, maxExecutionMs) {
	const outer = _currentLock();
	return new Promise((resolve, reject) => {
		const held = lock.withLock(key, lease => {
			const controller = new AbortController();
			return _runLocked(ctx, outer, lease, controller.signal, async ({ signal }) => {
				signal.throwIfAborted();
				const timer = setTimer(() => {
					const error = new LiveError('LOCK_EXECUTION_TIMEOUT', 'The lock execution deadline elapsed; the handler must stop through ctx.lockSignal.');
					_recordLockEvent('execution_timeout');
					reject(error);
					controller.abort(error);
				}, maxExecutionMs);
				try { return await invoke(); }
				finally { clearTimer(timer); }
			});
		}, opts);
		Promise.resolve(held).then(resolve, reject);
	});
}
/** @type {ReturnType<typeof _createInMemoryLock> | null} */
let _defaultLock = null;

// The default lock queues its callers in the memory of this thread. With
// several workers one caller in each of them would hold the same key at once,
// so a call that needs the lock is refused instead of running without it.
function _lockFault() {
	reportDeploymentFault('lock-workers', new LiveError('UNAVAILABLE',
		'live.lock() without a lock option refuses calls with a key when the server runs several workers (CLUSTER_WORKERS). ' +
		'Pass lock: createDistributedLock(redis) from svelte-adapter-uws-extensions/redis/lock, or lock: createLock() from svelte-adapter-uws/plugins/lock to keep one lock in each worker on purpose.'));
	return new LiveError('UNAVAILABLE', 'No lock is configured for several workers; the server log names the options');
}

function _getDefaultLock() {
	if (_defaultLock) return _defaultLock;
	_defaultLock = _createInMemoryLock();
	return _defaultLock;
}

/**
 * Reset the default in-process lock. Tests only.
 * @internal
 */
export function _resetLock() {
	if (_defaultLock) _defaultLock.clear();
	_defaultLock = null;
}

/**
 * Allowed config-object fields per wrapper. Kept in sync with the JSDoc of
 * each wrapper's config parameter; any unknown field at the call site
 * throws with a "did you mean..." hint mapped from `_*_CONFIG_HINTS`.
 *
 * Why this matters: `live.idempotent` uses `keyFrom` while `live.lock` uses
 * `key`; without unknown-field validation, a caller mirroring the other
 * helper's shape would silently fall through to the default code path
 * (idempotent: no key -> bypass cache; lock: no key -> different error).
 * Either way the caller's intended one-per-key guarantee silently breaks.
 * The hint table converts a 20-min debug into a 2-second eye-scan.
 */
const _IDEMPOTENT_CONFIG_FIELDS = ['keyFrom', 'name', 'store', 'ttlSeconds', 'ttl'];
const _IDEMPOTENT_CONFIG_HINTS = {
	key: "live.lock uses 'key' but live.idempotent uses 'keyFrom' (the names diverged historically)"
};
const _LOCK_CONFIG_FIELDS = ['key', 'lock', 'maxWaitMs', 'maxWaitersPerKey', 'maxExecutionMs'];
const _LOCK_CONFIG_HINTS = {
	keyFrom: "live.idempotent uses 'keyFrom' but live.lock uses 'key' (which accepts a string OR a function)"
};

/**
 * Throw on any field in `cfg` not in `allowed`. Suggestions from `hints`
 * (when present) include a one-line cross-helper note for the common
 * "I mirrored the wrong helper's shape" case.
 *
 * @param {string} helperName e.g. 'live.idempotent'
 * @param {Record<string, any>} cfg The user's config object.
 * @param {string[]} allowed
 * @param {Record<string, string>} hints
 */
function _assertConfigShape(helperName, cfg, allowed, hints) {
	for (const k of Object.keys(cfg)) {
		if (allowed.includes(k)) continue;
		const hint = hints[k];
		const suffix = hint ? ' Hint: ' + hint + '.' : '';
		throw new Error(
			'[svelte-realtime] ' + helperName + ": unknown config field '" + k +
			"'. Allowed: " + allowed.join(', ') + '.' + suffix
		);
	}
}

/**
 * The slots of running wrappers that have another one inside. `inside` holds
 * those inner ones. A copy that an application made does not show which wrapper
 * it calls, so what that one calls stands in for it.
 * @typedef {{ inside: Set<Function>, store: any, key: string, outer?: HeldSlot, over: boolean }} HeldSlot
 * @type {AsyncLocalStorage<HeldSlot>}
 */
const _held = new AsyncLocalStorage();
let _nesting = false;

/** The idempotent wrappers in `fn`. @param {any} fn @returns {Set<Function> | undefined} */
function _idempotentInside(fn) {
	/** @type {Set<Function>} */
	const inside = new Set();
	for (let layer = fn, depth = 0; layer && depth < 16; layer = layer.__wrappedFn, depth++) {
		if (layer.__isIdempotent) inside.add(layer[ROUTE_WRAPPER] ?? layer.__wrappedFn);
	}
	if (inside.size === 0) return undefined;
	_nesting = true;
	return inside;
}

/** The nearest one that still runs. Work can go on after its wrapper, and must not keep it. */
function _heldAround() {
	let slot = _held.getStore();
	while (slot?.over) slot = slot.outer;
	return slot;
}

/**
 * Whether a wrapper around this one, which calls `target`, holds the slot `key`
 * names. It would wait for this one, and this one for the slot, so this one
 * needs another key. A helper that a handler calls is not inside: it may run
 * beside the handler, and waits to share the result.
 * @param {HeldSlot | undefined} slot @param {Function} wrapper @param {Function} target @param {any} store @param {string} key
 */
function _isHeldAround(slot, wrapper, target, store, key) {
	for (; slot; slot = slot.outer) {
		if (slot.key === key && slot.store === store && (slot.inside.has(wrapper) || slot.inside.has(target))) return true;
	}
	return false;
}

/**
 * Wrap an RPC handler with idempotency: identical calls (by key) return the
 * cached result without re-running the handler. Composes with live(),
 * live.validated(), live.rateLimit(), etc.
 *
 * The key is derived from `config.keyFrom(ctx, ...args)` if provided, otherwise
 * from the client envelope's `idempotencyKey` (set via the client's
 * `rpc.with({ idempotencyKey })` helper). When neither is present, the call
 * runs as if the wrapper were absent.
 *
 * The cache slot is automatically isolated by RPC path and by the connection's
 * tenant, so the same key across different RPCs or tenants never collides. When
 * the key comes from the client ENVELOPE (no `keyFrom`), it is ALSO isolated by
 * the caller's authenticated identity, so one user can never receive another
 * user's cached result by sending the same key - a client-controlled key is not
 * an authz bypass. The `keyFrom` path is app-owned: encode `ctx.user` into the
 * returned key yourself for per-user idempotency, or omit it for a deliberately
 * shared slot. Anonymous envelope keys are isolated into a separate segment
 * from authenticated callers (while still shared among anonymous callers), and
 * envelope keys containing ASCII control characters are rejected with
 * `INVALID_REQUEST`.
 *
 * Only successful results are cached. A throwing handler aborts the slot so
 * the next caller re-runs. Reusing the same key with a DIFFERENT request
 * payload throws `LiveError('IDEMPOTENCY_KEY_REUSED')` rather than silently
 * returning the first call's result (a true idempotent retry must carry the
 * same body); the framework fingerprints the request args to detect this.
 *
 * The default in-process store holds up to 10,000 running keys and cached
 * results, divided between tenants and, inside a tenant, between identities
 * (anonymous callers per connection), with separate pools for cron and alarms.
 * New guest slots cannot use the last tenth of the store or a tenant's share.
 * A caller holding its whole identity share replaces its own oldest result for
 * a client envelope key; a `keyFrom` key may be shared and is never replaced.
 * At any other limit, or with nothing of its own to give up, a new key gets
 * `LiveError('IDEMPOTENCY_CAPACITY')` before the handler runs. Another caller's
 * traffic never evicts a cached result.
 * Pending durable slots are polled for up to five seconds, then return
 * retryable `IDEMPOTENCY_IN_PROGRESS`; retry the same key and payload.
 * Waiting never cancels the original owner.
 * A client that sends a call again because its answer was lost says when it
 * sent it first. If the result may have been forgotten since, the call
 * gets `LiveError('IDEMPOTENCY_KEY_EXPIRED')` and the handler does not run. A
 * call from the browser's offline queue is remembered for as long as the
 * queue can repeat it, up to seven days, unless `ttlSeconds` is set or the
 * default store is used.
 * The default store belongs to one worker thread. For several workers or
 * servers, pass `store: createIdempotencyStore(redis)` from
 * svelte-adapter-uws-extensions. With several workers and no `store`, a call
 * with a key rejects with `UNAVAILABLE` and the handler does not run.
 *
 * @param {{ keyFrom?: (ctx: any, ...args: any[]) => string | null | undefined, store?: { acquire: (key: string, ttlSec: number) => Promise<any> }, ttlSeconds?: number, ttl?: number, name?: string }} config
 * @param {Function} fn Handler function (ctx, ...args)
 * @returns {Function}
 */
const _liveIdempotent = function idempotent(config, fn) {
	_assertRpcWrapperTarget('live.idempotent()', fn);
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.idempotent(config, fn) requires a handler function');
	}
	const cfg = config || {};
	_assertConfigShape('live.idempotent', cfg, _IDEMPOTENT_CONFIG_FIELDS, _IDEMPOTENT_CONFIG_HINTS);
	if (cfg.keyFrom !== undefined && typeof cfg.keyFrom !== 'function') {
		throw new Error('[svelte-realtime] live.idempotent: keyFrom must be a function');
	}
	_assertPlainOption(cfg.keyFrom, 'live.idempotent: keyFrom', 'Take the key from the arguments or from ctx.user.');
	if (cfg.store !== undefined && (cfg.store === null || typeof cfg.store.acquire !== 'function')) {
		throw new Error('[svelte-realtime] live.idempotent: store must implement acquire(key, ttlSec)');
	}
	const { ttlSeconds, ttl, name } = cfg;
	_assertWrapperName('live.idempotent', name);
	if (ttlSeconds !== undefined && (!Number.isInteger(ttlSeconds) || ttlSeconds < 0)) {
		throw new Error('[svelte-realtime] live.idempotent: ttlSeconds must be a non-negative integer number of seconds');
	}
	if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 0)) {
		throw new Error('[svelte-realtime] live.idempotent: ttl must be a non-negative integer number of seconds');
	}
	if (ttlSeconds !== undefined && ttl !== undefined && ttlSeconds !== ttl) {
		throw new Error('[svelte-realtime] live.idempotent: ttlSeconds and ttl must agree when both are set');
	}
	const ttlSec = ttlSeconds ?? ttl ?? _DEFAULT_TTL_SECONDS;
	const keyFrom = cfg.keyFrom || null;
	// The worker's own store is the default one, with its shares and its erasure.
	const customStore = cfg.store && cfg.store !== workerIdempotencyStore ? cfg.store : null;
	// The store in memory has few slots and loses them with the process anyway.
	const followsQueue = customStore !== null && ttlSeconds === undefined && ttl === undefined;
	const refused = !cfg.store && _severalIoWorkers;
	// Tell the operator when the file loads, not only when somebody calls.
	if (refused) _idempotencyFault();

	const bind = (/** @type {Function} */ target, own = _wrapperState(), falls = _canFallBack(target, true), breaker = _onlyFallback(target), inside = _idempotentInside(target)) => async function idempotentWrapper(ctx, ...args) {
		const userKey = keyFrom ? _plainValue(keyFrom(ctx, ...args), 'live.idempotent: keyFrom') : ctx._idempotencyKey;
		if (!userKey) return target(ctx, ...args);
		// Cap key length at 256 UTF-16 code units. This
		// keeps the cache key from growing into a per-attacker memory
		// pressure or a Redis/Postgres B-tree depth amplifier.
		if (typeof userKey !== 'string' || userKey.length > 256) {
			throw new LiveError(
				'INVALID_REQUEST',
				'idempotencyKey must be a string no longer than 256 characters'
			);
		}
		if (!keyFrom) {
			for (let i = 0; i < userKey.length; i++) {
				const c = userKey.charCodeAt(i);
				if (c < 0x20 || c === 0x7F) {
					throw new LiveError(
						'INVALID_REQUEST',
						'idempotencyKey must not contain control characters'
					);
				}
			}
		}
		if (refused) throw _idempotencyFault();
		const uid = _getAuthenticatedId(ctx);
		const path = name !== undefined ? name + '//' : _resultPath(ctx, idempotentWrapper, /** @type {any} */ (idempotentWrapper).__idempotencyPath, own);
		let key = _rpcIdempotencyKey(ctx.tenantId, path, uid, !!keyFrom, userKey, ctx.user);
		// Fingerprint the request payload so a replayed key carrying a DIFFERENT
		// body is rejected, not silently answered with the first call's result.
		const fp = _fingerprintArgs(args);
		const store = customStore || _getDefaultIdempotencyStore();
		const around = _nesting ? _heldAround() : undefined;
		for (let nth = 2; around && _isHeldAround(around, idempotentWrapper, target, store, key); nth++) {
			key = _rpcIdempotencyKey(ctx.tenantId, _nthName(path, nth), uid, !!keyFrom, userKey, ctx.user);
		}
		_checkResultOwner(ctx, key, own, store);
		// Pass the raw (user, tenant) so the store can record this entry under the
		// user for live.forget right-to-erasure - the in-memory store folds them
		// into a key matching `_tenantKey(tenantId, userId)`, a durable backend
		// denormalizes them into columns. The default store also needs anonymous tenant scope for admission.
		// It also charges the anonymous caller's connection, keeps cron and alarms
		// apart, and gives up only results whose key the caller owns.
		const acquireMeta = store === _defaultIdempotencyStore
			? { user: uid ?? undefined, tenant: ctx.tenantId ?? null, connection: uid === null ? _connectionId(ctx.ws) : null, origin: _workOrigin(ctx), shared: !!keyFrom }
			: uid !== null ? { user: uid, tenant: ctx.tenantId } : undefined;
		const retry = ctx._retry;
		const keepSec = followsQueue && retry ? _queuedTtl(retry.keep) : ttlSec;
		const memory = customStore ? null : store;
		// A server that gave no mark is older, and did not remember it for longer.
		const judgedSec = followsQueue && retry && retry.since === undefined ? _DEFAULT_TTL_SECONDS : keepSec;
		const mayHaveRun = retry && _mayHaveRun(retry, judgedSec * 1000, memory, acquireMeta, _callerHint(ctx.tenantId, uid));
		// The store in memory would give up another result for a call that does not run.
		if (mayHaveRun && memory && !memory.holds(key)) throw mayHaveRun;
		const started = customStore ? monotonicNow() : 0;
		let slot = await store.acquire(key, keepSec, acquireMeta);
		for (;;) {
			if (slot && slot.acquired) {
				if (mayHaveRun) {
					try { await slot.abort(); } catch {}
					throw mayHaveRun;
				}
				const stopRenewing = customStore && _renewIdempotencyClaim(slot, started);
				try {
					let data, run;
					const held = inside && { inside, store, key, outer: around, over: false };
					try {
						if (held) {
							data = await _held.run(held, () => {
								if (falls) run = _callTracked(target, ctx, args, breaker);
								return run ? run.answer : target(ctx, ...args);
							});
						} else {
							if (falls) run = _callTracked(target, ctx, args, breaker);
							data = await (run ? run.answer : target(ctx, ...args));
						}
					} catch (err) {
						// PRE-COMMIT handler failure: nothing was recorded, so release the
						// slot and let a legitimate retry run the handler again.
						stopRenewing?.();
						try { await slot.abort(); } catch {}
						throw err;
					} finally {
						if (held) held.over = true;
					}
					// A breaker answered and the handler did not run, so a retry has to.
					if (run?.fallback) {
						_passOn(run);
						stopRenewing?.();
						try { await (store === _defaultIdempotencyStore ? slot.commit({ [_ENV]: 1, [_FP]: fp, [_VAL]: data }, true) : slot.abort()); } catch {}
						return data;
					}
					// Handler succeeded; its effect has run. A commit failure now is
					// AMBIGUOUS - the store may have durably applied the record and only
					// lost the acknowledgement, or it may have rejected before writing.
					// Aborting here would delete a possibly-committed record and let a
					// retry re-run the handler and DOUBLE-APPLY the effect, so the commit
					// is deliberately OUTSIDE the abort scope. The slot is left intact for
					// the store to reconcile, and the caller gets a typed
					// IDEMPOTENCY_COMMIT_UNKNOWN so it reconciles rather than blindly retrying.
					try {
						// Always wrap the result in a tagged internal envelope carrying its
						// request fingerprint so user-controlled return objects can never
						// masquerade as the envelope on replay.
						await slot.commit({ [_ENV]: 1, [_FP]: fp, [_VAL]: data });
					} catch (err) {
						// A store that refused the answer has recorded nothing, and its
						// claim runs out after the store's claim time: the next call with
						// this key would run the handler again. Record under the same claim
						// that the work is done. This caller still gets its answer.
						if (_answerRefused(err, data)) {
							try {
								await slot.commit({ [_ENV]: _DONE, [_FP]: fp });
								return data;
							} catch { /* The claim is gone or the store is down: unknown, as below. */ }
						}
						const unknown = new LiveError(
							'IDEMPOTENCY_COMMIT_UNKNOWN',
							'the idempotency record could not be confirmed committed after the handler ran; the effect may have applied - reconcile before retrying rather than re-running'
						);
						/** @type {any} */ (unknown).cause = err;
						throw unknown;
					}
					return data;
				} finally {
					stopRenewing?.();
				}
			}
			if (slot && slot.pending) {
				slot = await _waitPendingIdempotency(store, key, keepSec, acquireMeta);
				continue;
			}
			const cached = slot.result;
			const done = _isDoneMark(cached);
			if (done || _isIdempotencyEnvelope(cached)) {
				if (/** @type {any} */ (cached)[_FP] !== fp) {
					throw new LiveError(
						'IDEMPOTENCY_KEY_REUSED',
						'idempotency key reused with a different request payload; the same key must always carry the same request'
					);
				}
				if (done) {
					throw new LiveError(
						'IDEMPOTENCY_RESULT_NOT_KEPT',
						'the work for this idempotency key is done, but its answer could not be stored; the handler was not run again'
					);
				}
				if (slot.fallback && falls) _passOnShared(target);
				return Object.hasOwn(cached, _VAL) ? (/** @type {any} */ (cached))[_VAL] : undefined;
			}
			// Legacy/raw cached value (a pre-upgrade entry or a store that does not
			// round-trip the envelope): return as-is.
			return cached;
		}
	};

	const wrapper = bind(fn);
	_setRouteWrapper(wrapper, bind, fn);
	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isIdempotent = true;
	_markLayer(wrapper);
	/** @type {any} */ (wrapper).__idempotency = { keyFrom, store: customStore, ttl: ttlSec };
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	return wrapper;
};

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
 * Default lock is in-process, with at most 1000 queued callers per key.
 * For multi-instance deployments, pass `lock: createDistributedLock(...)`
 * from `svelte-adapter-uws-extensions/redis/lock`. Any object that
 * exposes `withLock(key, fn, opts?)` matching the adapter's Lock contract
 * works.
 *
 * A held lock exposes `ctx.lockSignal`. It aborts on reported lease loss
 * or execution timeout. Read it once at the start, pass it to cancellable
 * work and check it before writing. A lease is advisory. For strict
 * exclusion the destination must reject writes carrying an older fencing
 * token.
 *
 * Pass `maxWaitMs` (in the config-object form) to bound how long a queued
 * caller will wait before giving up. On timeout, the wrapper rejects with
 * `LiveError('LOCK_TIMEOUT', ...)` so the client receives a typed error
 * with `.code === 'LOCK_TIMEOUT'`. The current holder's handler is not
 * interrupted. A custom lock controls ordering and the wait limit when
 * `maxWaitMs` is omitted. `createDistributedLock` retries with jitter
 * and defaults to a five-second wait.
 *
 * Use for cron-ish triggers, expensive recompute, single-flight cache
 * fills, and atomic read-modify-write on shared records.
 *
 * @example
 * ```js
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
 * // Bounded wait: clients calling while the lock is busy give up after 5s
 * // with LiveError('LOCK_TIMEOUT') instead of waiting indefinitely.
 * export const settleInvoice = live.lock(
 *   { key: (ctx, id) => `invoice:${id}`, maxWaitMs: 5000 },
 *   async (ctx, id) => settle(id)
 * );
 * ```
 *
 * @param {string | ((ctx: any, ...args: any[]) => string | null | undefined) | { key: string | ((ctx: any, ...args: any[]) => string | null | undefined), lock?: { withLock: (key: string, fn: (signal?: AbortSignal) => any, opts?: { maxWaitMs?: number }) => Promise<any> }, maxWaitMs?: number, maxWaitersPerKey?: number, maxExecutionMs?: number }} keyOrConfig
 * @param {Function} fn Handler function (ctx, ...args)
 * @returns {Function}
 */
const _liveLock = function lock(keyOrConfig, fn) {
	_assertRpcWrapperTarget('live.lock()', fn);
	if (typeof fn !== 'function') {
		throw new Error('[svelte-realtime] live.lock(keyOrConfig, fn) requires a handler function');
	}
	let keyFrom;
	let customLock = null;
	let maxWaitMs;
	let maxWaitersPerKey;
	let maxExecutionMs;
	if (typeof keyOrConfig === 'string') {
		const staticKey = keyOrConfig;
		if (staticKey.length === 0) {
			throw new Error('[svelte-realtime] live.lock: key string must be non-empty');
		}
		keyFrom = () => staticKey;
	} else if (typeof keyOrConfig === 'function') {
		keyFrom = keyOrConfig;
	} else if (keyOrConfig && typeof keyOrConfig === 'object') {
		const cfg = keyOrConfig;
		_assertConfigShape('live.lock', cfg, _LOCK_CONFIG_FIELDS, _LOCK_CONFIG_HINTS);
		if (typeof cfg.key === 'string') {
			const staticKey = cfg.key;
			if (staticKey.length === 0) {
				throw new Error('[svelte-realtime] live.lock: key string must be non-empty');
			}
			keyFrom = () => staticKey;
		} else if (typeof cfg.key === 'function') {
			keyFrom = cfg.key;
		} else {
			throw new Error('[svelte-realtime] live.lock: config.key must be a string or function');
		}
		if (cfg.lock !== undefined) {
			if (!cfg.lock || typeof cfg.lock.withLock !== 'function') {
				throw new Error('[svelte-realtime] live.lock: lock must implement withLock(key, fn)');
			}
			customLock = cfg.lock;
		}
		if (cfg.maxWaitersPerKey !== undefined) {
			if (!Number.isSafeInteger(cfg.maxWaitersPerKey) || cfg.maxWaitersPerKey < 0) throw new Error('[svelte-realtime] live.lock: maxWaitersPerKey must be a non-negative safe integer');
			if (customLock) throw new Error('[svelte-realtime] live.lock: configure waiter capacity on the custom lock instance');
			maxWaitersPerKey = cfg.maxWaitersPerKey;
		}
		if (cfg.maxExecutionMs !== undefined) {
			if (typeof cfg.maxExecutionMs !== 'number' || !Number.isFinite(cfg.maxExecutionMs) || cfg.maxExecutionMs < 0 || cfg.maxExecutionMs > 2147483647) throw new Error('[svelte-realtime] live.lock: maxExecutionMs must be a non-negative finite number at most 2147483647');
			maxExecutionMs = cfg.maxExecutionMs;
		}
		if (cfg.maxWaitMs !== undefined) {
			if (typeof cfg.maxWaitMs !== 'number' || !Number.isFinite(cfg.maxWaitMs) || cfg.maxWaitMs < 0 || cfg.maxWaitMs > 2147483647) {
				throw new Error('[svelte-realtime] live.lock: maxWaitMs must be a non-negative finite number at most 2147483647');
			}
			maxWaitMs = cfg.maxWaitMs;
		}
	} else {
		throw new Error('[svelte-realtime] live.lock: first argument must be a key string, key function, or config object');
	}

	_assertPlainOption(keyFrom, 'live.lock: key', 'Take the key from the arguments or from ctx.user.');

	// Compute workers count too: a cron job there can take the key of a call.
	const refused = !customLock && _multiWorker;
	// Tell the operator when the file loads, not only when somebody calls.
	if (refused) _lockFault();

	const lockOpts = maxWaitMs != null || maxWaitersPerKey != null ? { ...(maxWaitMs != null ? { maxWaitMs } : {}), ...(maxWaitersPerKey != null ? { maxWaitersPerKey } : {}) } : undefined;

	const wrapper = async function lockedWrapper(ctx, ...args) {
		const rawKey = _plainValue(keyFrom(ctx, ...args), 'live.lock: key');
		if (rawKey == null || rawKey === '') return fn(ctx, ...args);
		if (typeof rawKey !== 'string') {
			throw new Error('[svelte-realtime] live.lock: key resolver must return a string (or null/undefined to bypass)');
		}
		if (rawKey.includes('\0')) {
			throw new LiveError('VALIDATION', '[svelte-realtime] live.lock: key must not contain NUL');
		}
		if (refused) throw _lockFault();
		// Tenant-scope the lock key so two tenants whose resolvers return the same
		// string (e.g. 'leaderboard') hold INDEPENDENT locks - the framework owns
		// the isolation, not app discipline. Null tenant -> unchanged. A derived
		// stream with fixed sources recomputes without a context.
		const key = _tenantKey(ctx?.tenantId, rawKey);
		const lockInst = customLock || _getDefaultLock();
		// Once the handler starts, a timeout from a nested operation belongs
		// to that operation, not to this lock's acquisition.
		let entered = false;
		const invoke = () => {
			entered = true;
			return fn(ctx, ...args);
		};
		try {
			if (maxExecutionMs !== undefined) return await _withLockDeadline(lockInst, key, invoke, ctx, lockOpts, maxExecutionMs);
			const outer = _currentLock();
			return await lockInst.withLock(key, lease => _runLocked(ctx, outer, lease, undefined, invoke), lockOpts);
		} catch (err) {
			if (err instanceof LiveError) throw err;
			const source = /** @type {any} */ (err);
			const code = source?.code;
			if (!entered && code === 'LOCK_ACQUIRE_TIMEOUT') {
				// The distributed lock includes the tenant-scoped key in its message.
				// Only the elapsed time is known when its own wait policy applies.
				const waited = source.waitedMs;
				const ms = maxWaitMs ?? (Number.isFinite(waited) && waited >= 0 ? Math.round(waited) : undefined);
				const message = ms === undefined ? 'lock: timed out waiting for the lock' : 'lock: timed out after ' + ms + 'ms waiting for the lock';
				const wrapped = new LiveError('LOCK_TIMEOUT', message, maxWaitMs === undefined ? undefined : { params: { maxWaitMs } });
				/** @type {any} */ (wrapped).key = key;
				if (maxWaitMs !== undefined) /** @type {any} */ (wrapped).maxWaitMs = maxWaitMs;
				throw wrapped;
			}
			if (code === 'LOCK_TIMEOUT') {
				const wrapped = new LiveError('LOCK_TIMEOUT', source.message, { params: { key: source.key, maxWaitMs: source.maxWaitMs } });
				/** @type {any} */ (wrapped).key = source.key;
				/** @type {any} */ (wrapped).maxWaitMs = source.maxWaitMs;
				throw wrapped;
			}
			throw err;
		}
	};

	/** @type {any} */ (wrapper).__isLive = true;
	/** @type {any} */ (wrapper).__isLocked = true;
	_markLayer(wrapper);
	Object.defineProperty(wrapper, '__computeRewrap', { value: (/** @type {Function} */ inner) => lock(keyOrConfig, inner) });
	/** @type {any} */ (wrapper).__lockConfig = { keyFrom, lock: customLock, maxWaitMs, maxWaitersPerKey, maxExecutionMs };
	/** @type {any} */ (wrapper).__wrappedFn = fn;
	_copyUploadMeta(wrapper, fn);
	return wrapper;
};

export function installIdempotency(live) {
	live.idempotent = _liveIdempotent;
	live.lock = _liveLock;
}
