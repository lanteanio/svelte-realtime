// @ts-check
//
// `live.forget(userId, opts)`: right-to-erasure. A connection-less server
// action (a sibling of `live.cron` / `live.push`) that purges every trace of a
// user across the framework's in-memory state AND any wired durable store,
// scoped to one tenant. It is NOT reachable from the wire - the app calls it
// from trusted server code, so the app owns the "should this user be erased"
// authorization at the call site. It erases data at rest; it does not forcibly
// disconnect the user (do that from the `onForget` hook or your own socket
// handling if you want the session to end too).
//
// The cascade is a DESCRIPTOR TABLE: one auditable list of `{ name, run }`
// entries, so the purge surface is reviewable in one place and a test fails if
// a known user-keyed in-memory store has no descriptor (forget-completeness -
// a missed store is residual PII). Durable cluster stores (Redis / Postgres)
// ride the pluggable `store` seam, exactly like `configureAlarm({ store })` /
// `live.idempotent({ store })`; the realtime layer never imports the durable
// store, it only duck-types `store.purgeUser`.

import { _IS_DEV } from './env.js';
import { wallEpoch, monotonicNow, randomUuid, setTimer, clearTimer, setIntervalTimer, clearIntervalTimer } from '../shared/runtime.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { _enterInFlight, _exitInFlight } from './lifecycle.js';
import { _validTenantId, _tenantKey, _resolveTenantTopic, _sharedTopic, _TENANT_TOPIC_NS, _SHARED_TOPIC_NS, _isTenancyEnabled } from './tenant.js';
import { _validIdReason, _MAX_USER_ID_LENGTH } from './validate.js';
import { LiveError } from './live-error.js';
import { createHash, createHmac, createSecretKey } from 'node:crypto';
import { _purgePushUser } from './push.js';
import { _purgePresenceUser, _ownerReplayPublisher } from './presence.js';
import { _purgeRateLimitUser } from './rate-limit.js';
import { _purgeIdempotencyUser } from './idempotency.js';
import { _purgeSmoothUser } from './smooth.js';
import { _purgeAggregateCohorts } from './reactive.js';
import { _coordinateForget, _startCluster } from './forget-cluster.js';
import { _isForgetCluster, _readAggregateErasure } from './aggregate-generation.js';
import { _authenticatedIdentityKey } from './identity.js';
import { _purgeCrdtDocs } from './crdt.js';
import { closeDuringErasure } from './doc-erasure.js';
import { _roomRedis } from './room-redis.js';
import { _ownerEmit } from './room-owner.js';
import { state } from './state.js';
import { createForgetJobStore } from './forget-jobs.js';
import { _isMemoryDeadLetterStore } from './dead-letter.js';

/**
 * Optional durable forget store (default null = in-memory state only). A wired
 * store erases the user's durable cluster rows (Redis registry / presence /
 * cursor / session / idempotency, Postgres idempotency, ...). Duck-typed:
 * `purgeUser(tenantId, userId, cascade)` returns rows removed as a number, a
 * per-store breakdown object, OR the richer owner-succession envelope
 * `{ rowsAffected?, ownerSuccessions? }`. The envelope (detected by an
 * `ownerSuccessions` array) carries the `:owner` changes the store's cluster-wide
 * owner eviction produced for rooms this instance could not resolve locally (a
 * remote-only room, or an identity still connected elsewhere whose local
 * connection-count never reached zero here); realtime publishes each so live
 * subscribers and resumers see the successor rather than the erased owner. Each
 * entry is `{ topic, owner, reason }` (owner null + reason 'vacated' when the room
 * emptied). The extensions `createForgetStore(...)` builds one; the realtime layer
 * never imports it. Set via `configureForget({ store })`. With a job store,
 * a fourth argument `{ signal }` carries an AbortSignal that fires when the
 * job is abandoned or the run loses its lease to another run.
 * @type {{ purgeUser: (tenantId: string | null, userId: string, cascade: any, options?: { signal?: AbortSignal, roomStore?: { redis: any, key: (name: string) => string } }) => Promise<number | Record<string, number> | { rowsAffected?: number | Record<string, number>, ownerSuccessions?: Array<{ topic: string, owner: string | null, reason: string }> }> } | null}
 */
let _forgetStore = null;

/**
 * Optional platform (default null). Supplies the cluster presence Redis handle
 * and aggregate reset publication; local refs can use their captured platform.
 * Single-instance deployments leave it null. Set via `configureForget({ platform })`.
 * @type {any}
 */
let _forgetPlatform = null;

/** @type {import('node:crypto').KeyObject | null} */
let _forgetHashKey = null;

/**
 * Optional erasure job store (default null = no job records). Duck-typed:
 * `begin`, `renew`, `claim`, `complete`, `fail`, `abandon`, `get`, `list` and `due`,
 * each sync or async. `createForgetJobStore()` is the in-memory reference;
 * durable stores implement the same methods. Set via `configureForget({ jobs })`.
 * @type {any}
 */
let _forgetJobs = null;

const _JOB_METHODS = ['begin', 'renew', 'claim', 'complete', 'fail', 'abandon', 'get', 'list', 'due'];

// After this many runs a job (or a process's in-memory retry of it) that still
// fails stops running by itself and is reported, so work that cannot finish
// does not retry forever.
const _MAX_ATTEMPTS = 24;

const _MAX_TIMEOUT_MS = 600_000;
const _MIN_RESUME_INTERVAL_MS = 1000;
const _MAX_RESUME_INTERVAL_MS = 24 * 60 * 60_000;

// A run's lease on a job lasts `_LEASE_MS` and is renewed every `_RENEW_MS`
// for as long as the run goes on; a run older than `_OVERDUE_MS` is reported,
// again every `_OVERDUE_MS`.
const _LEASE_MS = 60_000;
const _RENEW_MS = 20_000;
const _OVERDUE_MS = 15 * 60_000;

// In-memory erasure this process still owes: at most this many jobs, and an
// exhausted one (with its raw user id) for at most a day.
const _MAX_LOCAL_JOBS = 10_000;
const _LOCAL_EXHAUSTED_TTL_MS = 24 * 60 * 60_000;
// Longer waits are re-armed in steps, below the platform timer limit.
const _MAX_TIMER_MS = 2_147_000_000;

/**
 * Why a run was cancelled: its job was abandoned while it ran.
 * @returns {LiveError}
 */
function _cancelledError() {
	return new LiveError('FORGET_CANCELLED', 'live.forget: the erasure job was abandoned while it ran; the erasure is incomplete');
}

/**
 * Why a run stopped its shared steps: another run holds its job now and
 * finishes them.
 * @returns {LiveError}
 */
function _leaseLostError() {
	return new LiveError('FORGET_INCOMPLETE', 'live.forget: another run took over the erasure job and finishes its shared steps; this run stopped');
}

/**
 * Jobs a run of this process is working on, with the controller that cancels
 * the run and the run id that holds the job's lease (null for an in-memory
 * retry, which holds no lease).
 * @type {Map<string, { controller: AbortController, runId: string | null }>}
 */
const _running = new Map();

/**
 * Jobs whose `begin` failed, so their caller was told nothing was erased, but
 * whose record may have landed anyway (a lost reply, a timeout). Each is
 * abandoned when the record shows up, so it never runs later; after a few
 * tries a record that never landed is forgotten.
 * @type {Map<string, { runId: string, tries: number }>}
 */
const _refused = new Map();
const _MAX_REFUSED = 1000;
const _REFUSED_TRIES = 3;

/**
 * In-memory erasure this process still owes, by job id: the steps left, what
 * running them needs, per-holder progress, and when to try again. Only this
 * process can finish them, and a holder it finished is never run again here;
 * a process that exits takes this state, and the data it describes, with it.
 * @type {Map<string, { userId: string, userIdHash: string | null, tenantId: string | null, cascade: any, aggregateErasure?: any, open: Set<string>, blocked: Set<string>, holders: Map<string, { done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }>, attempts: number, createdAt: number, updatedAt: number, retryAt: number, exhausted: boolean, exhaustedAt: number }>}
 */
const _localJobs = new Map();

/** @type {any} */
let _localTimer = null;
/** @type {any} */
let _resumeTimer = null;

/**
 * Steps of an erasure any process can finish: the durable store and a
 * dead-letter store other than the built-in in-memory one.
 * @returns {string[]}
 */
function _sharedSteps() {
	/** @type {string[]} */
	const steps = [];
	const dl = state.webhookDeadLetter;
	if (dl && !_isMemoryDeadLetterStore(dl)) steps.push('webhookDeadLetter');
	if (_forgetStore) steps.push('durable');
	return steps;
}

/**
 * In-memory steps of an erasure, which only the calling process can finish.
 * @param {any} cascade @param {string[]} shared
 * @returns {string[]}
 */
function _localSteps(cascade, shared) {
	const steps = _descriptors.map((d) => d.name).filter((name) => !shared.includes(name));
	if (_namesDocuments(cascade)) steps.push('crdtDocs');
	return steps;
}

/** @param {any} cascade */
const _namesDocuments = (cascade) => cascade !== null && typeof cascade === 'object' && (Array.isArray(cascade.crdt) || Array.isArray(cascade.sharedCrdt));

/** @param {string | null} tenantId @param {any} cascade @returns {string[]} */
function _documentNames(tenantId, cascade) {
	if (!_namesDocuments(cascade)) return [];
	return [...new Set([
		...(cascade.crdt ?? []).map((/** @type {string} */ name) => _resolveTenantTopic(tenantId, name)),
		...(cascade.sharedCrdt ?? []).map((/** @type {string} */ name) => _sharedTopic(name))
	])];
}

/** @param {string} step */
function _sharedStoreMissing(step) {
	if (step === 'durable') return _forgetStore === null;
	if (step === 'webhookDeadLetter') return !state.webhookDeadLetter;
	return false;
}

/**
 * The longest an erasure waits on any one store call (the job record, each
 * surface, the durable store, the outcome) before treating it as failed, or
 * null (the default) to wait as long as the store takes. Set via
 * `configureForget({ timeoutMs })`.
 * @type {number | null}
 */
let _forgetTimeoutMs = null;

const _RETRY_BASE_MS = 1000;
const _RETRY_MAX_MS = 60 * 60_000;
const _JOB_STATUSES = ['pending', 'failed', 'exhausted', 'completed', 'abandoned'];
const _MAX_JOB_LIMIT = 1000;

// An erasure waits this long for a running save of a document it dropped, unless
// `timeoutMs` is set. A stuck save must not hold up the caller forever.
const _DOC_WRITE_LIMIT_MS = 60_000;

/** @param {unknown} key @returns {import('node:crypto').KeyObject | null} */
function _readHashKey(key) {
	if (key === null) return null;
	if ((typeof key !== 'string' && !(key instanceof Uint8Array)) ||
		(typeof key === 'string' ? Buffer.byteLength(key, 'utf8') : key.byteLength) < 32) {
		throw new Error('hashKey must be a string or Uint8Array containing at least 32 bytes, or null');
	}
	// KeyObject owns its bytes, so caller mutation cannot rotate a configured key.
	return createSecretKey(key);
}

/**
 * Wait for a store call, at most `_forgetTimeoutMs` when one is configured. A
 * plain value passes through; a call that does not settle in time rejects,
 * while the call itself keeps running, so every erasure surface is idempotent
 * under a late finish. `late` receives the outcome of a call that settles
 * after its timeout, for side effects the caller must not lose. With a
 * `signal`, the wait also ends when the run is cancelled.
 * @template T
 * @param {T | Promise<T>} value
 * @param {{ resolved?: (v: T) => void, rejected?: (e: unknown) => void }} [late]
 * @param {AbortSignal} [signal]
 * @param {number | null} [ms]
 * @returns {T | Promise<T>}
 */
function _bounded(value, late, signal, ms = _forgetTimeoutMs) {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function') || typeof (/** @type {any} */ (value)).then !== 'function') return value;
	if (ms === null && signal === undefined) return value;
	return new Promise((resolve, reject) => {
		let gaveUp = false;
		/** @type {any} */
		let timer = null;
		const onAbort = () => giveUp(new Error('erasure run cancelled'));
		/** @param {Error} err */
		function giveUp(err) {
			if (gaveUp) return;
			gaveUp = true;
			if (timer !== null) clearTimer(timer);
			signal?.removeEventListener('abort', onAbort);
			reject(err);
		}
		if (ms !== null) timer = setTimer(() => giveUp(new Error('store call timed out')), ms);
		if (signal !== undefined) {
			if (signal.aborted) { onAbort(); }
			else signal.addEventListener('abort', onAbort, { once: true });
		}
		/** @type {Promise<T>} */ (value).then(
			(v) => {
				if (!gaveUp) { gaveUp = true; if (timer !== null) clearTimer(timer); signal?.removeEventListener('abort', onAbort); resolve(v); }
				else if (late?.resolved) { try { late.resolved(v); } catch { /* late side effects are best-effort */ } }
			},
			(e) => {
				if (!gaveUp) { gaveUp = true; if (timer !== null) clearTimer(timer); signal?.removeEventListener('abort', onAbort); reject(e); }
				else if (late?.rejected) { try { late.rejected(e); } catch { /* late side effects are best-effort */ } }
			}
		);
	});
}

/**
 * Configure the forget subsystem. `store` plugs in durable erasure; `platform`
 * supplies the cluster Redis handle. `hashKey` opts audit records into HMAC.
 * `jobs` records each erasure as a resumable job (`true` = in-memory store).
 * `timeoutMs` bounds each store call an erasure waits on. `resumeIntervalMs`
 * runs `resumeForgetJobs()` on that interval while a job store is configured.
 * Omitted settings are retained; `null` clears all of them.
 *
 * @param {{ store?: { purgeUser: Function } | null, platform?: any, hashKey?: string | Uint8Array | null, jobs?: boolean | object | null, timeoutMs?: number | null, resumeIntervalMs?: number | null } | null} config
 */
export function configureForget(config) {
	if (config === null) { _clearForgetConfig(); return; }
	if (typeof config !== 'object') {
		throw new Error('[svelte-realtime] configureForget: config must be an object or null');
	}
	const { store, platform, hashKey, jobs, timeoutMs, resumeIntervalMs } = config;
	if (store === undefined && platform === undefined && hashKey === undefined && jobs === undefined && timeoutMs === undefined && resumeIntervalMs === undefined) {
		throw new Error('[svelte-realtime] configureForget: config must include at least one of store, platform, hashKey, jobs, timeoutMs or resumeIntervalMs');
	}
	if (timeoutMs !== undefined && timeoutMs !== null && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > _MAX_TIMEOUT_MS)) {
		throw new Error('[svelte-realtime] configureForget: timeoutMs must be an integer from 1 to ' + _MAX_TIMEOUT_MS + ', or null');
	}
	if (resumeIntervalMs !== undefined && resumeIntervalMs !== null &&
		(!Number.isInteger(resumeIntervalMs) || resumeIntervalMs < _MIN_RESUME_INTERVAL_MS || resumeIntervalMs > _MAX_RESUME_INTERVAL_MS)) {
		throw new Error('[svelte-realtime] configureForget: resumeIntervalMs must be an integer from ' + _MIN_RESUME_INTERVAL_MS + ' to ' + _MAX_RESUME_INTERVAL_MS + ', or null');
	}
	if (jobs !== undefined && jobs !== null && typeof jobs !== 'boolean' &&
		(typeof jobs !== 'object' || _JOB_METHODS.some((m) => typeof (/** @type {any} */ (jobs))[m] !== 'function'))) {
		throw new Error('[svelte-realtime] configureForget: jobs must be true, null or a store implementing ' + _JOB_METHODS.join(', '));
	}
	if (store !== undefined && store !== null && (typeof store !== 'object' || typeof store.purgeUser !== 'function')) {
		throw new Error('[svelte-realtime] configureForget: store must implement purgeUser(tenantId, userId, cascade)');
	}
	// Validate everything before applying any configuration change.
	const nextHashKey = hashKey === undefined ? _forgetHashKey : _readHashKey(hashKey);
	if (store !== undefined) _forgetStore = store;
	if (platform !== undefined) _forgetPlatform = platform;
	_forgetHashKey = nextHashKey;
	if (jobs !== undefined) {
		// `true` keeps a configured store, so a repeated call never discards
		// the open jobs it holds.
		_forgetJobs = jobs === true ? (_forgetJobs ?? createForgetJobStore()) : (jobs || null);
	}
	if (timeoutMs !== undefined) _forgetTimeoutMs = timeoutMs;
	if (resumeIntervalMs !== undefined) _resumeIntervalMs = resumeIntervalMs;
	_armResumeTimer();
}

/**
 * By job, what opens the documents again that it erases. They stay closed on
 * this worker until the job is over: pages sync again as soon as a document is
 * dropped, and would load a stored copy that a failed `purgeUser` left behind.
 * @type {Map<string, Map<string, () => void>>}
 */
const _closedDocuments = new Map();
/** @type {any} */
let _closedTimer = null;
/** Another process can finish the job, and tells nobody. */
const _CLOSED_CHECK_MS = 30_000;

/** @param {string} id @param {Iterable<string>} [names] those of them whose stored copy is gone, or all */
function _openDocuments(id, names) {
	const closed = _closedDocuments.get(id);
	for (const name of names ?? closed?.keys() ?? []) {
		closed?.get(name)?.();
		closed?.delete(name);
	}
	if (closed?.size === 0) _closedDocuments.delete(id);
	if (_closedDocuments.size > 0) return;
	if (_closedTimer !== null) clearIntervalTimer(_closedTimer);
	_closedTimer = null;
}

function _armClosedTimer() {
	if (_closedTimer !== null || _closedDocuments.size === 0) return;
	_closedTimer = setIntervalTimer(() => { for (const id of _closedDocuments.keys()) void _openIfOver(id); }, _CLOSED_CHECK_MS);
	_closedTimer?.unref?.();
}

/** @param {string} id */
async function _openIfOver(id) {
	const closed = _closedDocuments.get(id);
	const local = _localJobs.get(id);
	if (!closed || _running.has(id) || ['crdtDocs', 'durable'].some((step) => local?.open.has(step) || local?.blocked.has(step))) return;
	try {
		const job = await _bounded(_forgetJobs?.get({ id }) ?? null);
		if (job && job.status !== 'completed' && job.status !== 'abandoned') return;
	} catch { return; }
	if (_closedDocuments.get(id) === closed && !_running.has(id)) _openDocuments(id);
}

/**
 * How often to run `resumeForgetJobs()` by itself, or null (the default).
 * @type {number | null}
 */
let _resumeIntervalMs = null;

/** Run `resumeForgetJobs()` on the configured interval while a job store is set. */
function _armResumeTimer() {
	if (_resumeTimer !== null) clearIntervalTimer(_resumeTimer);
	_resumeTimer = null;
	if (_resumeIntervalMs === null || _forgetJobs === null) return;
	_resumeTimer = setIntervalTimer(() => {
		resumeForgetJobs().catch(() => { /* A store outage is retried on the next tick. */ });
	}, _resumeIntervalMs);
	if (_resumeTimer && typeof _resumeTimer.unref === 'function') _resumeTimer.unref();
}

/**
 * Stop the timers this module runs (in-memory retries, the resume interval).
 * Called on shutdown.
 * @internal
 */
export function _stopForgetTimers() {
	if (_localTimer !== null) clearTimer(_localTimer);
	_localTimer = null;
	if (_resumeTimer !== null) clearIntervalTimer(_resumeTimer);
	_resumeTimer = null;
	if (_closedTimer !== null) clearIntervalTimer(_closedTimer);
	_closedTimer = null;
}

/**
 * Stop and arm the timers again from the current state. Called on module
 * reloads, so retries and the resume interval go on with fresh timers.
 * @internal
 */
export function _restartForgetTimers() {
	_stopForgetTimers();
	_armLocalTimer();
	_armResumeTimer();
	_armClosedTimer();
}

/**
 * Stable pseudonymous audit fingerprint. Without a key this keeps the original
 * enumerable idempotency fingerprint; HMAC prevents candidate matching without
 * the key. Either mode remains linkable and uses the same 32-hex record shape.
 * @param {string} userId
 * @param {import('node:crypto').KeyObject | null} key
 * @returns {string}
 */
function _hashUserId(userId, key) {
	return (key === null ? createHash('sha256') : createHmac('sha256', key))
		.update(userId).digest('hex').slice(0, 32);
}

/**
 * The in-memory purge surface: one auditable descriptor per user-keyed store the
 * framework holds in process. Each `run(tenantId, userId, cascade)` returns the
 * count it removed (sync or async). Adding a new user-keyed in-memory store
 * without a descriptor here trips the completeness test. Durable stores are NOT
 * listed here - they ride the `store.purgeUser` seam.
 * @type {Array<{ name: string, run: (tenantId: string | null, userId: string, cascade: any, holders?: { done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }, aggregateErasure?: any, wait?: (value: any) => any) => number | Promise<number> }>}
 */
const _descriptors = [
	{ name: 'push', run: (t, u) => _purgePushUser(t, u) },
	{ name: 'presence', run: (t, u) => _purgePresenceUser(_forgetPlatform, t, _authenticatedIdentityKey(u), null) },
	{ name: 'rateLimit', run: (t, u) => _purgeRateLimitUser(t, _authenticatedIdentityKey(u)) },
	{ name: 'idempotency', run: (t, u) => _purgeIdempotencyUser(_tenantKey(t, u)) },
	// Smooth/game state: the subscriber registry (identity -> ws, whose RTT
	// tracker - a measured-latency fingerprint - rides the same entry),
	// cross-instance surrogates with their entities, interest state (reported center = a literal
	// user location, LOD memory, send cadence), and the lag-comp movement
	// ring when the entity key is the identity.
	{ name: 'smooth', run: (t, u) => _purgeSmoothUser(t, _authenticatedIdentityKey(u)) },
	// The webhook dead-letter queue retains full event payloads on delivery
	// exhaustion. Purge rides the store's own purgeUser (the in-memory store
	// stamps a capture-time userId via its forgetUserId extractor; the durable
	// stores implement the same contract). An enabled store must provide its
	// erasure method; records without attribution remain the app's responsibility.
	{ name: 'webhookDeadLetter', run: (t, u) => {
		const dl = state.webhookDeadLetter;
		if (!dl) return 0;
		if (typeof dl.purgeUser !== 'function') throw new Error('Dead-letter store has no purgeUser method');
		return dl.purgeUser(t, u);
	} },
	// Aggregate reducer state is arbitrary: an explicit reset policy must
	// discard every holder, or this surface reports incomplete erasure.
	{ name: 'aggregateCohorts', run: (_t, u, _c, holders, erasure, wait) => _purgeAggregateCohorts(u, _forgetPlatform || undefined, holders, erasure, wait) }
];

/**
 * The descriptor names, for the completeness test (a known user-keyed store
 * must appear here).
 * @internal
 * @returns {string[]}
 */
export function _forgetSurfaceNames() {
	return _descriptors.map((d) => d.name);
}

/**
 * @typedef {Object} ForgetResult
 * @property {true} ok - Always true on a completed cascade (a constant-shape
 *   field so the result cannot be turned into an existence oracle by callers who
 *   re-expose it to clients).
 * @property {number} at - Wall-clock ms the cascade resolved.
 * @property {number} rowsAffected - Total entries/rows removed across every
 *   surface + the durable store. Zero when the user had no data. Returned to the
 *   trusted server caller; if you re-expose forget to untrusted clients, map the
 *   result to a constant shape so 0-vs-N does not reveal user existence.
 * @property {Record<string, number>} surfaces - Per-surface removal counts
 *   (in-memory descriptors + `durable`).
 * @property {string} [job] - The erasure job reference, with a job store only.
 */

/**
 * Publish the `:owner` successions a durable store reported from its cluster-wide
 * owner eviction. Each is a wire `:owner` `set` for the room's successor (or a
 * `vacated` null), routed through the same replay path a room succession uses so
 * live subscribers update and a resuming client gap-fills the successor. Runs on
 * the forgetting instance; a malformed entry is skipped. Without a configured
 * erasure platform it publishes through the platform the server captured at
 * startup (`realtime().init`, `setCronPlatform`, `_activateDerived`), the same
 * fallback the aggregate leg uses. The store has already committed, so a retry
 * cannot re-announce: when no platform exists at all, the unannounced count is
 * reported as an operational event instead of being dropped silently.
 * The `onOwnerChange` SERVER hook is deliberately NOT fired here. The store names
 * a wire topic, and the forgetting instance need not have loaded the room that
 * declares the hook (a remote-only room, a dedicated erasure runner). So only
 * the cluster-safe wire announcement is emitted; the hook still fires for a
 * locally-resolved succession on the instance that holds the room.
 * @param {string | null} tenantId
 * @param {any[]} successions
 * @returns {number} well-formed entries announced (each publish is best-effort:
 *   a throwing platform swallows inside `_ownerEmit` and still counts)
 */
function _publishOwnerSuccessions(tenantId, successions) {
	const platform = _forgetPlatform || state.cronPlatform || state.derivedPlatform;
	const publish = _ownerReplayPublisher(platform);
	if (!publish) {
		if (successions.length) _reportUnannounced(successions.length);
		return 0;
	}
	let n = 0;
	for (const s of successions) {
		if (!s || typeof s.topic !== 'string' || s.topic.length === 0) continue;
		const owner = typeof s.owner === 'string' ? s.owner : null;
		const reason = typeof s.reason === 'string' ? s.reason : 'succeeded';
		_ownerEmit(s.topic, tenantId, { owner, previous: null, reason, _hook: null }, publish, platform);
		n++;
	}
	return n;
}

/** @param {number} count */
function _reportUnannounced(count) {
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.forget', event: 'forget.owner-succession-unannounced',
			severity: 'warn', dataClass: 'operational',
			message: 'The erasure store reported room owner changes but no platform is available to publish them; configure configureForget({ platform }) or initialize the server before erasing.',
			attributes: { count }
		});
	} catch { /* Diagnostic failures must not interrupt the erasure. */ }
}

/** @param {string[]} failedSurfaces @param {number} rowsAffected @param {string | null} job */
function _reportIncomplete(failedSurfaces, rowsAffected, job) {
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.forget', event: 'forget.incomplete',
			severity: 'error', dataClass: 'operational',
			message: 'Erasure could not be confirmed for every configured surface; resolve the failed cleanup and retry.',
			attributes: job === null
				? { failedSurfaces: [...failedSurfaces], rowsAffected }
				: { failedSurfaces: [...failedSurfaces], rowsAffected, job }
		});
	} catch { /* Diagnostic failures must not interrupt the remaining cleanup. */ }
}

/** @param {string} job @param {string} code @param {number} attempts */
function _reportJobExhausted(job, code, attempts) {
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.forget', event: 'forget.job-exhausted',
			severity: 'error', dataClass: 'operational',
			message: 'An erasure job failed on every attempt and no longer runs by itself; fix the cause and resume it by id, or abandon it.',
			attributes: { job, code, attempts }
		});
	} catch { /* Diagnostic failures must not change the erasure outcome. */ }
}

/** @param {string} job @param {'completed' | 'failed'} outcome */
function _reportJobUnrecorded(job, outcome) {
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.forget', event: 'forget.job-unrecorded',
			severity: 'warn', dataClass: 'operational',
			message: 'The erasure job store could not record an erasure outcome; the job stays unfinished until resumeForgetJobs runs it again.',
			attributes: { job, outcome }
		});
	} catch { /* Diagnostic failures must not change the erasure outcome. */ }
}

/**
 * Validate and snapshot a cascade option: a boolean, or a plain object whose
 * optional `crdt` / `sharedCrdt` are dense arrays of non-empty logical document
 * names. The `@s/` prefix is reserved on `crdt` (use `sharedCrdt`), `@t/` is
 * reserved in the untenanted scope on `crdt`, and `__`, `@t/`, `@s/` are
 * reserved on `sharedCrdt`. Snapshotting once prevents post-call mutation or
 * repeated getter evaluation during retries.
 * @param {unknown} cascade
 * @param {string | null} tenantId
 * @returns {{ problem: 'crdt' | 'crdt-prefix' | 'crdt-shared-prefix' | 'shared-crdt' | 'shared-crdt-prefix' | 'shape' | null, value: boolean | { crdt?: string[], sharedCrdt?: string[], [k: string]: any } }}
 */
function _validateCascade(cascade, tenantId) {
	if (typeof cascade === 'boolean') return { problem: null, value: cascade };
	if (cascade === null || typeof cascade !== 'object' || Array.isArray(cascade)) {
		return { problem: 'shape', value: false };
	}
	// Read crdt before copying the remaining fields so class accessors and
	// non-enumerable properties are included in the snapshot.
	const { crdt, ...copy } = /** @type {Record<string, any>} */ (cascade);
	if (crdt !== undefined) {
		if (!Array.isArray(crdt)) return { problem: 'crdt', value: false };
		/** @type {string[]} */
		const names = [];
		let hasTenantPrefix = false;
		let hasSharedPrefix = false;
		for (let i = 0; i < crdt.length; i++) {
			if (!(i in crdt)) return { problem: 'crdt', value: false };
			const name = crdt[i];
			if (typeof name !== 'string' || name.length === 0) return { problem: 'crdt', value: false };
			if (name.startsWith(_SHARED_TOPIC_NS)) hasSharedPrefix = true;
			else if (tenantId === null && name.startsWith(_TENANT_TOPIC_NS)) hasTenantPrefix = true;
			names.push(name);
		}
		if (hasSharedPrefix) return { problem: 'crdt-shared-prefix', value: false };
		if (hasTenantPrefix) return { problem: 'crdt-prefix', value: false };
		copy.crdt = names;
	}
	const sharedCrdt = copy.sharedCrdt;
	if (sharedCrdt !== undefined) {
		if (!Array.isArray(sharedCrdt)) return { problem: 'shared-crdt', value: false };
		/** @type {string[]} */
		const sharedNames = [];
		let hasReservedPrefix = false;
		for (let i = 0; i < sharedCrdt.length; i++) {
			if (!(i in sharedCrdt)) return { problem: 'shared-crdt', value: false };
			const name = sharedCrdt[i];
			if (typeof name !== 'string' || name.length === 0) return { problem: 'shared-crdt', value: false };
			if (name.startsWith('__') || name.startsWith(_TENANT_TOPIC_NS) || name.startsWith(_SHARED_TOPIC_NS)) {
				hasReservedPrefix = true;
			}
			sharedNames.push(name);
		}
		if (hasReservedPrefix) return { problem: 'shared-crdt-prefix', value: false };
		copy.sharedCrdt = sharedNames;
	}
	return { problem: null, value: copy };
}

/**
 * Attach the job reference to an erasure error for the server caller. It is
 * not enumerable and not in `details`, so an error rethrown to a client or
 * serialized into a response does not carry it.
 * @param {any} err @param {string | null} jobId
 */
function _withJob(err, jobId) {
	if (jobId !== null && err !== null && typeof err === 'object' && !Object.prototype.hasOwnProperty.call(err, 'job')) {
		Object.defineProperty(err, 'job', { value: jobId, enumerable: false, configurable: true });
	}
	return err;
}

/** Await after configuring the local stores, before accepting traffic.
 * @param {any} options */
export function startForgetCluster(options) {
	return _startCluster(options, _applyClusterIntent);
}

/**
 * The steps of a run that need no repeat. While a document is not gone, a save
 * can bring its stored copy back after the durable store deleted it.
 * @param {Set<string>} open @param {string[]} done
 */
function _confirmed(open, done) {
	return open.has('crdtDocs') && !done.includes('crdtDocs') ? done.filter(step => step !== 'durable') : done;
}

/** @param {any} intent @param {string} worker @param {any} progress */
async function _applyClusterIntent(intent, worker, progress) {
	const { shared, run, origin, id } = intent;
	const { userId, tenantId } = run;
	const expected = _sharedSteps();
	if (typeof userId !== 'string' || !userId || _validIdReason(userId, 'userId') !== null ||
		(tenantId !== null && _validTenantId(tenantId) !== tenantId) ||
		(_forgetStore && _authenticatedIdentityKey(userId) !== userId) ||
		!Array.isArray(shared) || shared.length !== expected.length ||
		expected.some((name, i) => shared[i] !== name)) throw new Error('Invalid cluster erasure intent or store configuration');
	const { problem, value: cascade } = _validateCascade(run.cascade, tenantId);
	if (problem) throw new Error('Invalid cluster erasure cascade');
	const token = _readAggregateErasure(run.aggregateErasure);
	if (run.at !== undefined && !(Number.isSafeInteger(run.at) && run.at >= 0)) throw new Error('Invalid cluster erasure time');
	if (!progress.steps) {
		progress.steps = new Set(_localSteps(cascade, shared));
		if (origin === worker) for (const step of shared) progress.steps.add(step);
		// Another worker can save a document after the origin deleted the copy.
		// Each deletes it again once its own replica is gone.
		else if (progress.steps.has('crdtDocs') && shared.includes('durable')) progress.steps.add('durable');
		progress.holders = _newHolders();
		progress.stores = { durable: _forgetStore, webhook: state.webhookDeadLetter };
		progress.open = closeDuringErasure(_documentNames(tenantId, cascade));
	}
	const failure = { failedSurfaces: [], doneSurfaces: [], rowsAffected: 0, surfaces: {} };
	_enterInFlight();
	try {
		await _erase(userId, tenantId, cascade, id, failure, progress.steps, progress.holders, undefined, undefined, token, progress.stores, run.at);
	} finally {
		_exitInFlight();
		for (const step of _confirmed(progress.steps, failure.doneSurfaces)) progress.steps.delete(step);
		progress.rowsAffected += failure.rowsAffected;
		Object.assign(progress.surfaces, failure.surfaces);
		// Pages sync again at once. Until the stored copy is deleted they would load it.
		if (!progress.steps.has('crdtDocs') && !progress.steps.has('durable')) progress.open();
	}
	if (progress.steps.size) throw new Error('Unconfirmed erasure steps');
}

const _liveForget = async function forget(userId, opts) {
	if (typeof userId !== 'string' || userId.length === 0) {
		throw new LiveError('INVALID_REQUEST', 'live.forget(userId) requires a non-empty userId string');
	}
	const reason = _validIdReason(userId, 'userId');
	if (reason !== null) {
		throw new LiveError('INVALID_REQUEST', 'live.forget: ' + reason + ' (max ' + _MAX_USER_ID_LENGTH + ' chars)');
	}
	const o = opts || {};
	if (typeof o !== 'object') {
		throw new LiveError('INVALID_REQUEST', 'live.forget(userId, opts): opts must be an object');
	}
	const scope = o.scope;
	if (scope !== undefined && scope !== 'worker') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: scope must be "worker" when supplied');
	}
	// tenantId is server-trusted: the app passes it from its own context
	// (ctx.tenantId or its own logic), NEVER straight off the wire. Validated to
	// the delimiter-safe charset so it cannot smuggle a `\0` into a scan match.
	// With a tenant resolver or qualified erasure store, every call names its scope: a
	// missing tenantId would otherwise fold into the untenanted scope and erase
	// nothing of the tenant's data while reporting success. An explicit null
	// still selects the untenanted scope. Both configured erasure stores take
	// tenantId as their first purgeUser argument, even without a local resolver.
	// With neither a store nor a resolver the legacy option stays optional.
	if (o.tenantId === undefined && (_isTenancyEnabled() || _forgetStore !== null || _forgetJobs !== null || state.webhookDeadLetter !== null)) {
		throw new LiveError('INVALID_REQUEST', 'live.forget: opts.tenantId is required when a tenant resolver or erasure store is configured (pass null for the untenanted scope)');
	}
	const tenantId = o.tenantId == null ? null : _validTenantId(o.tenantId);
	// cascade: `true` (default) runs the standard purge surface; the object
	// form extends it - `{ crdt: [...] }` names whole documents to drop (a
	// forgotten user's CRDT edits are merged with no per-user attribution, so
	// the whole-document drop is the only true erasure; only the app knows
	// which documents the user contributed to). The value is also threaded to
	// every descriptor and the durable store unchanged.
	const { cascade: requestedCascade = true } = o;
	const checkedCascade = _validateCascade(requestedCascade, tenantId);
	if (checkedCascade.problem === 'crdt') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cascade.crdt must be an array of non-empty document topic names');
	}
	if (checkedCascade.problem === 'crdt-prefix') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cascade.crdt names cannot start with @t/ in the untenanted scope');
	}
	if (checkedCascade.problem === 'crdt-shared-prefix') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cascade.crdt names cannot start with @s/; pass logical shared document names in cascade.sharedCrdt instead');
	}
	if (checkedCascade.problem === 'shared-crdt') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cascade.sharedCrdt must be an array of non-empty logical document topic names');
	}
	if (checkedCascade.problem === 'shared-crdt-prefix') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cascade.sharedCrdt names cannot start with __, @t/, or @s/');
	}
	if (checkedCascade.problem === 'shape') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cascade must be a boolean or an object ({ crdt?: string[], sharedCrdt?: string[] })');
	}
	const cascade = checkedCascade.value;
	const onForget = o.onForget;
	if (onForget !== undefined && typeof onForget !== 'function') {
		throw new LiveError('INVALID_REQUEST', 'live.forget: onForget must be a function');
	}
	let hashKey = _forgetHashKey;
	if (o.hashKey !== undefined) {
		try { hashKey = _readHashKey(o.hashKey); }
		catch { throw new LiveError('INVALID_REQUEST', 'live.forget: hashKey must be a string or Uint8Array containing at least 32 bytes, or null'); }
	}
	if (_forgetStore && _authenticatedIdentityKey(userId) !== userId) {
		throw new LiveError('FORGET_INCOMPLETE', 'live.forget: the durable store cannot erase a reserved identity key');
	}
	const coordinate = scope !== 'worker' && _isForgetCluster(_forgetPlatform);
	const supplied = o.aggregateErasure;
	if (coordinate && supplied !== undefined) {
		throw new LiveError('INVALID_REQUEST', 'live.forget: cluster requests issue their own aggregateErasure. Use scope "worker" for application-managed tokens.');
	}
	const aggregateErasure = coordinate ? undefined : _readAggregateErasure(supplied);
	// Capture before any purge or await; a concurrent key rotation cannot change
	// the audit identifier of an erasure that has already started.
	const jobs = _forgetJobs;
	const userIdHash = onForget || jobs !== null ? _hashUserId(userId, hashKey) : null;
	// Cluster requests use one durable intent. Worker jobs keep their own
	// independent retry and abandonment semantics for explicit local calls.
	if (coordinate) {
		_enterInFlight();
		try {
			const result = await _coordinateForget({ userId, tenantId, cascade }, _sharedSteps(), _documentNames(tenantId, cascade));
			const at = wallEpoch();
			_notifyForget(onForget, userIdHash, tenantId, cascade, result, at);
			return { ok: true, at, ...result };
		} finally { _exitInFlight(); }
	}
	// Every call is its own job under a random reference: two workers erasing
	// the same user each record their own outcome, and the reference reveals
	// nothing about the user.
	const shared = jobs === null ? [] : _sharedSteps();
	const job = jobs === null ? null : {
		id: randomUuid(), runId: randomUuid(), attempts: 1, claimed: false, shared, local: _localSteps(cascade, shared)
	};
	return _runErasure(jobs, job, { userId, userIdHash, tenantId, cascade, aggregateErasure }, onForget);
};

/**
 * One erasure run with its job bookkeeping. With a job store, a new call
 * records the job before any surface is touched (a failure to record it erases
 * nothing); a resumed run has already claimed it. The run keeps its lease
 * alive while it works, does the job's open shared steps and, for a new call,
 * this process's in-memory steps, and records the shared outcome in the store.
 * In-memory steps left open stay with this process, which retries them itself.
 * @param {any} jobs
 * @param {{ id: string, runId: string, attempts: number, claimed: boolean, shared: string[], local: string[] } | null} job
 * @param {{ userId: string, userIdHash: string | null, tenantId: string | null, cascade: any, aggregateErasure?: any }} run
 * @param {Function | undefined} onForget
 * @returns {Promise<ForgetResult>}
 */
async function _runErasure(jobs, job, run, onForget) {
	const { userId, userIdHash, tenantId, cascade, aggregateErasure } = run;
	const jobId = job === null ? null : job.id;
	// Participate in graceful drain so a shutdown waits for an in-progress
	// erasure rather than tearing it down half-applied (same contract as a cron
	// tick / an alarm fire). The `finally` drains exactly once on every exit.
	_enterInFlight();
	// `controller` cancels the whole run (the job was abandoned); `lease` stops
	// only its shared steps, which another run finishes once this one lost
	// the lease. A cancellation stops both.
	const controller = new AbortController();
	const lease = new AbortController();
	controller.signal.addEventListener('abort', () => lease.abort(controller.signal.reason), { once: true });
	if (jobId !== null && job !== null) _running.set(jobId, { controller, runId: job.runId });
	/** @type {(() => void) | null} */
	let stopRenewing = null;
	try {
		if (job !== null && !job.claimed) {
			try {
				await _bounded(jobs.begin({
					id: job.id, runId: job.runId, leaseMs: _LEASE_MS,
					userIdHash, tenantId, userId, cascade, shared: job.shared
				}), {
					// The caller is told nothing was erased; a record that lands
					// after that is abandoned, not run later.
					resolved: () => { void _abandonRefused(jobs, job.id); },
					rejected: () => { void _abandonRefused(jobs, job.id); }
				});
			} catch {
				// A rejection can still hide a committed record (a lost reply).
				_refuse(jobs, job.id, job.runId);
				throw _withJob(new LiveError('FORGET_JOB_FAILED', 'live.forget: the erasure job could not be recorded; nothing was erased'), jobId);
			}
		}
		if (job !== null) stopRenewing = _keepLease(jobs, job.id, job.runId, controller, lease);
		/** @type {{ failedSurfaces: string[], doneSurfaces: string[], blockedSurfaces: string[], rowsAffected: number }} */
		const failure = { failedSurfaces: [], doneSurfaces: [], blockedSurfaces: [], rowsAffected: 0 };
		const holders = job !== null && job.local.length > 0 ? _newHolders() : null;
		/** @type {Set<string> | null} */
		let plan = null;
		if (job !== null) {
			plan = new Set(job.local);
			for (const step of job.shared) {
				// A shared step whose store is no longer configured cannot be done here.
				if (_sharedStoreMissing(step)) failure.failedSurfaces.push(step);
				else plan.add(step);
			}
		}
		/** @type {{ surfaces: Record<string, number>, rowsAffected: number } | null} */
		let erased = null;
		/** @type {any} */
		let error = null;
		if (job?.local.includes('crdtDocs') && job.shared.includes('durable')) {
			_closedDocuments.set(job.id, new Map(_documentNames(tenantId, cascade).map((name) => [name, closeDuringErasure([name])])));
			_armClosedTimer();
		}
		try {
			erased = await _erase(userId, tenantId, cascade, jobId, failure, plan, holders,
				job === null ? undefined : controller.signal, job === null ? undefined : lease.signal, aggregateErasure);
		} catch (err) {
			error = err;
		}
		if (job !== null && error !== null && controller.signal.aborted) {
			// Cancelled: the job was abandoned while this run worked on it. Stop
			// here and leave the job abandoned, without recording an outcome or
			// keeping in-memory work for it. A run that finished every step
			// completes instead, below, whichever process asked.
			stopRenewing?.();
			stopRenewing = null;
			try { await _bounded(jobs.abandon({ id: job.id, runId: job.runId })); } catch {
				// The store may hold no cancellation (one asked for while the
				// record was being written), so keep abandoning it like a refused
				// job, which this process also never resumes.
				_refuse(jobs, job.id, job.runId);
			}
			const reason = controller.signal.reason;
			throw _withJob(reason instanceof LiveError ? reason : error, jobId);
		}
		// Lost the lease: another run took the job over after this process
		// stalled. That run owns the shared steps and the outcome, so this one
		// records nothing; its in-memory steps are still this process's own.
		const leaseLost = job !== null && lease.signal.aborted && !controller.signal.aborted;
		if (job !== null) {
			stopRenewing?.();
			stopRenewing = null;
			const done = new Set(failure.doneSurfaces);
			// In-memory steps this run left open stay with this process, with
			// their per-holder progress.
			const blocked = new Set(failure.blockedSurfaces);
			const localOpen = job.local.filter((step) => !done.has(step) && !blocked.has(step));
			const localBlocked = job.local.filter((step) => blocked.has(step));
			// Dropping a document later goes with deleting its stored copy again.
			if (localOpen.includes('crdtDocs') && job.shared.includes('durable')) localOpen.push('durable');
			if (localOpen.length + localBlocked.length > 0 && holders !== null) {
				_keepLocal(job.id, { userId, userIdHash, tenantId, cascade, aggregateErasure }, localOpen, localBlocked, holders);
			}
			const sharedOpen = job.shared.filter((step) => !done.has(step));
			/** @type {'recorded' | 'unrecorded' | 'cancelled' | null} */
			let recorded = null;
			if (!leaseLost && sharedOpen.length > 0) {
				const code = sharedOpen.includes('durable') ? 'FORGET_STORE_FAILED' : 'FORGET_INCOMPLETE';
				const exhausted = job.attempts >= _MAX_ATTEMPTS;
				recorded = await _recordOutcome(jobs, 'fail', {
					id: job.id, runId: job.runId, code, failedSurfaces: sharedOpen,
					sharedDone: job.shared.filter((step) => done.has(step)),
					rowsAffected: failure.rowsAffected, retryAfterMs: _retryDelay(job.attempts), exhausted
				});
				if (recorded === 'recorded' && exhausted) _reportJobExhausted(job.id, code, job.attempts);
			} else if (!leaseLost) {
				recorded = await _recordOutcome(jobs, 'complete', { id: job.id, runId: job.runId, rowsAffected: failure.rowsAffected });
			}
			if (recorded === 'cancelled') {
				// The job was given up while this run held it: the run ends
				// cancelled, and the in-memory work it kept is dropped with it.
				if (_localJobs.delete(job.id)) _armLocalTimer();
				throw _withJob(_cancelledError(), jobId);
			}
		}
		// The copies are gone, also those that an earlier job could not delete.
		if (['crdtDocs', 'durable'].every((step) => failure.doneSurfaces.includes(step))) {
			for (const id of _closedDocuments.keys()) _openDocuments(id, _documentNames(tenantId, cascade));
		}
		if (error !== null) throw _withJob(error, jobId);
		const { surfaces, rowsAffected } = /** @type {{ surfaces: Record<string, number>, rowsAffected: number }} */ (erased);
		const at = wallEpoch();

		_notifyForget(onForget, userIdHash, tenantId, cascade, { rowsAffected, surfaces }, at);

		return jobId === null ? { ok: true, at, rowsAffected, surfaces } : { ok: true, at, rowsAffected, surfaces, job: jobId };
	} finally {
		stopRenewing?.();
		if (jobId !== null && _running.get(jobId)?.controller === controller) _running.delete(jobId);
		if (jobId !== null) void _openIfOver(jobId);
		_exitInFlight();
	}
}

/** @param {Function | undefined} callback @param {string | null} userIdHash
 * @param {string | null} tenantId @param {any} cascade
 * @param {{rowsAffected: number, surfaces: Record<string,number>}} result @param {number} at */
function _notifyForget(callback, userIdHash, tenantId, cascade, result, at) {
	if (!callback) return;
	const failed = (/** @type {unknown} */ err) => {
		if (_IS_DEV) console.error('[svelte-realtime] live.forget onForget hook threw (erasure already completed):', err);
	};
	try {
		// An audit hook usually writes somewhere and returns that promise.
		// Nobody waits for it, and its rejection counts like a throw.
		const pending = callback({ userIdHash, tenantId, cascade, rowsAffected: result.rowsAffected, surfaces: { ...result.surfaces }, at });
		if (typeof pending?.then === 'function') Promise.resolve(pending).catch(failed);
	} catch (err) {
		failed(err);
	}
}

/**
 * Renew a run's lease every `_RENEW_MS` for as long as the run goes on, so the
 * lease only runs out when this process dies or its renewals stall; no other
 * run takes over a job its holder still works on. One renewal is in flight at
 * a time. A run past `_OVERDUE_MS` (by the monotonic clock) is reported, and
 * again every `_OVERDUE_MS` after; an operator can abandon it. Returns the stop
 * function.
 * A renewal answered `'cancelled'` (the job was abandoned) cancels the run
 * through `controller`. One answered false (another run took the job over
 * after this process stalled, or the job is gone) stops only the shared
 * steps, through `lease`: the job is no longer this run's to finish or
 * abandon.
 * @param {any} jobs @param {string} id @param {string} runId
 * @param {AbortController} controller @param {AbortController} lease
 * @returns {() => void}
 */
function _keepLease(jobs, id, runId, controller, lease) {
	const started = monotonicNow();
	let nextOverdue = started + _OVERDUE_MS;
	let stopped = false;
	let inFlight = false;
	const timer = setIntervalTimer(() => {
		if (stopped) return;
		const now = monotonicNow();
		if (now >= nextOverdue) {
			nextOverdue = now + _OVERDUE_MS;
			_reportRunOverdue(id, Math.round(now - started));
		}
		if (inFlight) return;
		inFlight = true;
		Promise.resolve()
			.then(() => _bounded(jobs.renew({ id, runId, leaseMs: _LEASE_MS })))
			.then((held) => {
				if (held === 'cancelled') {
					stop();
					controller.abort(_cancelledError());
				} else if (held === false) {
					stop();
					lease.abort(_leaseLostError());
				}
			})
			.catch(() => { /* The next tick tries again. */ })
			.finally(() => { inFlight = false; });
	}, _RENEW_MS);
	if (timer && typeof timer.unref === 'function') timer.unref();
	function stop() {
		stopped = true;
		clearIntervalTimer(timer);
	}
	return stop;
}

/**
 * Record a run's outcome. A store that throws, or answers false because the
 * run no longer holds the lease, leaves the job open; that is reported, never
 * thrown, so the caller still gets the erasure's own result. A store that
 * answers `'cancelled'` abandoned the job because it was cancelled while
 * this run held it.
 * @param {any} jobs @param {'complete' | 'fail'} method @param {any} outcome
 * @returns {Promise<'recorded' | 'unrecorded' | 'cancelled'>}
 */
async function _recordOutcome(jobs, method, outcome) {
	let recorded;
	try {
		recorded = await _bounded(jobs[method](outcome));
	} catch {
		recorded = false;
	}
	if (recorded === 'cancelled') return 'cancelled';
	if (recorded === false) {
		_reportJobUnrecorded(outcome.id, method === 'complete' ? 'completed' : 'failed');
		return 'unrecorded';
	}
	return 'recorded';
}

/**
 * Remember a refused job whose record may have landed, and try to abandon it.
 * @param {any} jobs @param {string} id @param {string} runId
 */
function _refuse(jobs, id, runId) {
	if (!_refused.has(id) && _refused.size >= _MAX_REFUSED) {
		const oldest = _refused.keys().next().value;
		if (oldest !== undefined) _refused.delete(oldest);
	}
	if (!_refused.has(id)) _refused.set(id, { runId, tries: 0 });
	void _abandonRefused(jobs, id);
}

/**
 * Abandon a refused job's record, if it exists. Gives up after a few tries:
 * a record that never landed has nothing to abandon.
 * @param {any} jobs @param {string} id
 */
async function _abandonRefused(jobs, id) {
	const entry = _refused.get(id);
	if (entry === undefined) return;
	entry.tries++;
	try {
		if ((await _bounded(jobs.abandon({ id, runId: entry.runId }))) === true) { _refused.delete(id); return; }
	} catch { /* Counted as a try. */ }
	if (entry.tries >= _REFUSED_TRIES) _refused.delete(id);
}

/**
 * How long a failed job waits before it is due again: doubling from one second
 * per attempt, at most an hour, so a job that keeps failing yields to others.
 * @param {number} attempts
 */
function _retryDelay(attempts) {
	const n = Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 1;
	return Math.min(_RETRY_BASE_MS * 2 ** Math.min(n - 1, 30), _RETRY_MAX_MS);
}

/**
 * Progress of one step's holders, each set holding holder keys: an
 * aggregate's output topic (each window's own), or a document's declaration
 * key and name joined by NUL. The first run records the holders it finds in
 * `known` and sets `scoped`; retries touch only those.
 * @returns {{ done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }}
 */
function _holderProgress() {
	return { done: new Set(), failed: new Set(), never: new Set(), known: new Set(), scoped: false };
}

/**
 * Per-holder progress for the in-memory steps that reach other users' data
 * (each aggregate holder, each document of each declaration), so a retry runs
 * only the holders that failed.
 * @returns {Map<string, { done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }>}
 */
function _newHolders() {
	return new Map([['aggregateCohorts', _holderProgress()], ['crdtDocs', _holderProgress()]]);
}

/**
 * Keep in-memory steps this process still owes for a job, and arm the retry.
 * `open` are retried by themselves; `blocked` only hold holders that cannot
 * succeed as configured (no erasure policy, no `drop`) and wait for an
 * explicit resume. A job with only blocked steps is exhausted at once.
 * @param {string} id
 * @param {{ userId: string, userIdHash: string | null, tenantId: string | null, cascade: any }} run
 * @param {string[]} open @param {string[]} blocked
 * @param {Map<string, { done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }>} holders
 */
function _keepLocal(id, run, open, blocked, holders) {
	_expireLocal();
	if (!_localJobs.has(id) && _localJobs.size >= _MAX_LOCAL_JOBS) {
		// Make room by dropping the oldest exhausted job; a job still being
		// retried is never dropped, so with none to drop the new one is not
		// kept, and that is reported.
		let drop;
		for (const [key, entry] of _localJobs) if (entry.exhausted) { drop = key; break; }
		if (drop === undefined) {
			_reportLocal('forget.local-dropped', id, 0, 'full');
			return;
		}
		_localJobs.delete(drop);
		_reportLocal('forget.local-dropped', drop, 0, 'evicted');
	}
	const now = wallEpoch();
	const exhausted = open.length === 0;
	_localJobs.set(id, {
		userId: run.userId, userIdHash: run.userIdHash, tenantId: run.tenantId, cascade: run.cascade, aggregateErasure: run.aggregateErasure,
		open: new Set(open), blocked: new Set(blocked), holders, attempts: 1,
		createdAt: now, updatedAt: now, retryAt: now + _retryDelay(1), exhausted, exhaustedAt: exhausted ? monotonicNow() : 0
	});
	if (exhausted) _reportLocal('forget.local-exhausted', id, 1, 'blocked');
	_armLocalTimer();
}

/**
 * Drop exhausted entries older than `_LOCAL_EXHAUSTED_TTL_MS`: they were
 * reported when they stopped, and the raw user id they hold is not kept for
 * longer than that.
 */
function _expireLocal() {
	const now = monotonicNow();
	for (const [key, entry] of _localJobs) {
		if (entry.exhausted && now - entry.exhaustedAt >= _LOCAL_EXHAUSTED_TTL_MS) {
			_localJobs.delete(key);
			_reportLocal('forget.local-dropped', key, entry.attempts, 'expired');
		}
	}
}

/**
 * Arm one timer for the earliest in-memory retry this process owes, or for
 * the expiry of the oldest exhausted entry.
 */
function _armLocalTimer() {
	if (_localTimer !== null) clearTimer(_localTimer);
	_localTimer = null;
	let wait = Infinity;
	const wall = wallEpoch();
	const mono = monotonicNow();
	for (const entry of _localJobs.values()) {
		const ms = entry.exhausted ? entry.exhaustedAt + _LOCAL_EXHAUSTED_TTL_MS - mono : entry.retryAt - wall;
		if (ms < wait) wait = ms;
	}
	if (wait === Infinity) return;
	_localTimer = setTimer(() => {
		_localTimer = null;
		_expireLocal();
		_retryLocalDue().catch(() => { /* Each retry reports its own failure. */ });
	}, Math.max(0, Math.min(wait, _MAX_TIMER_MS)));
	if (_localTimer && typeof _localTimer.unref === 'function') _localTimer.unref();
}

/**
 * Retry the in-memory steps this process owes whose time has come, or only
 * job `id` whatever its time. An explicit retry (`id`, or `includeExhausted`)
 * also gives blocked holders another try, for after the cause was fixed.
 * Resolves one result per job tried.
 * @param {string} [id]
 * @param {boolean} [includeExhausted]
 * @returns {Promise<Array<{ id: string, status: 'completed' | 'failed' | 'skipped', code?: string }>>}
 */
async function _retryLocalDue(id, includeExhausted = false) {
	/** @type {Array<{ id: string, status: 'completed' | 'failed' | 'skipped', code?: string }>} */
	const results = [];
	const now = wallEpoch();
	const ids = id !== undefined
		? (_localJobs.has(id) ? [id] : [])
		: [..._localJobs].filter(([, e]) => (includeExhausted && e.exhausted) || (!e.exhausted && e.retryAt <= now)).map(([k]) => k);
	for (const jobId of ids) {
		const entry = _localJobs.get(jobId);
		if (entry === undefined || _running.has(jobId)) {
			results.push({ id: jobId, status: 'skipped' });
			continue;
		}
		const controller = new AbortController();
		if (id !== undefined || includeExhausted) {
			// Asked for explicitly: blocked holders get another try.
			for (const step of entry.blocked) {
				entry.open.add(step);
				entry.holders.get(step)?.never.clear();
			}
			entry.blocked.clear();
			entry.exhausted = false;
		}
		_running.set(jobId, { controller, runId: null });
		_enterInFlight();
		try {
			/** @type {{ failedSurfaces: string[], doneSurfaces: string[], blockedSurfaces: string[], rowsAffected: number }} */
			const failure = { failedSurfaces: [], doneSurfaces: [], blockedSurfaces: [], rowsAffected: 0 };
			let code = null;
			try {
				await _erase(entry.userId, entry.tenantId, entry.cascade, jobId, failure, new Set(entry.open), entry.holders, controller.signal, controller.signal, entry.aggregateErasure);
			} catch (err) {
				code = String(/** @type {any} */ (err)?.code || 'INTERNAL_ERROR');
			}
			if (controller.signal.aborted) {
				// Abandoned while it ran: the work is given up.
				results.push({ id: jobId, status: 'skipped' });
				continue;
			}
			for (const step of _confirmed(entry.open, failure.doneSurfaces)) entry.open.delete(step);
			for (const step of failure.blockedSurfaces) {
				entry.open.delete(step);
				entry.blocked.add(step);
			}
			entry.updatedAt = wallEpoch();
			if (entry.open.size === 0 && entry.blocked.size === 0) {
				_localJobs.delete(jobId);
				results.push({ id: jobId, status: 'completed' });
				continue;
			}
			entry.attempts++;
			entry.retryAt = wallEpoch() + _retryDelay(entry.attempts);
			if (!entry.exhausted && (entry.open.size === 0 || entry.attempts >= _MAX_ATTEMPTS)) {
				entry.exhausted = true;
				entry.exhaustedAt = monotonicNow();
				_reportLocal('forget.local-exhausted', jobId, entry.attempts, entry.open.size === 0 ? 'blocked' : 'attempts');
			}
			results.push({ id: jobId, status: 'failed', code: code ?? 'FORGET_INCOMPLETE' });
		} finally {
			if (_running.get(jobId)?.controller === controller) _running.delete(jobId);
			void _openIfOver(jobId);
			_exitInFlight();
		}
	}
	_armLocalTimer();
	return results;
}

/**
 * @param {'forget.local-exhausted' | 'forget.local-dropped'} event
 * @param {string} job @param {number} attempts
 * @param {'attempts' | 'blocked' | 'full' | 'evicted' | 'expired' | 'reset'} reason
 */
function _reportLocal(event, job, attempts, reason) {
	try {
		emitOperationalEvent(event === 'forget.local-exhausted'
			? {
				source: 'svelte-realtime', component: 'server.forget', event: 'forget.local-exhausted',
				severity: 'error', dataClass: 'operational',
				message: 'In-memory erasure steps of a job cannot finish in this process as configured and are no longer retried by themselves.',
				attributes: { job, attempts, reason }
			}
			: {
				source: 'svelte-realtime', component: 'server.forget', event: 'forget.local-dropped',
				severity: 'error', dataClass: 'operational',
				message: 'This process no longer keeps the open in-memory erasure steps of a job.',
				attributes: { job, reason }
			});
	} catch { /* Diagnostic failures must not change the erasure outcome. */ }
}

/**
 * Report a run that has held its job for longer than `_OVERDUE_MS`.
 * @param {string} job @param {number} runningMs
 */
function _reportRunOverdue(job, runningMs) {
	try {
		emitOperationalEvent({
			source: 'svelte-realtime', component: 'server.forget', event: 'forget.run-overdue',
			severity: 'warn', dataClass: 'operational',
			message: 'An erasure run has been going for a long time; it keeps its job while it runs. Abandon the job if the run is stuck.',
			attributes: { job, runningMs }
		});
	} catch { /* Diagnostic failures must not change the erasure outcome. */ }
}

/**
 * A failed step whose holders all either finished or cannot succeed as
 * configured is blocked: retrying it could only repeat finished holders.
 * @param {{ blockedSurfaces?: string[] }} failure @param {string} step
 * @param {Map<string, { done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }> | null} holders
 */
function _noteBlocked(failure, step, holders) {
	const progress = holders?.get(step);
	if (progress && progress.failed.size === 0 && progress.never.size > 0) failure.blockedSurfaces?.push(step);
}

/**
 * The cascade itself: every in-memory surface, named documents, then the
 * durable store; with a `plan`, only the steps it names. Resolves the counts
 * or throws the erasure's LiveError; either way `failure` holds the names of
 * the surfaces that failed and of those that finished, and the rows removed.
 * @param {string} userId @param {string | null} tenantId @param {any} cascade
 * @param {string | null} jobId
 * @param {{ failedSurfaces: string[], doneSurfaces: string[], blockedSurfaces?: string[], rowsAffected: number, surfaces?: Record<string, number> }} failure
 * @param {ReadonlySet<string> | null} plan
 * @param {Map<string, { done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }> | null} [holders]
 *   per-holder progress of the steps that reach other users' data; holders
 *   done or never possible are skipped
 * @param {AbortSignal} [signal] fires when the run is cancelled: no further
 *   step starts, and the waits on store calls end
 * @param {AbortSignal} [sharedSignal] fires when the run is cancelled or loses
 *   its lease: no further shared step starts, and their waits end
 * @param {any} [aggregateErasure]
 * @param {{durable: any, webhook: any}} [clusterStores]
 * @param {number} [at] time of the request in a cluster
 * @returns {Promise<{ surfaces: Record<string, number>, rowsAffected: number }>}
 */
async function _erase(userId, tenantId, cascade, jobId, failure, plan, holders, signal, sharedSignal, aggregateErasure, clusterStores, at) {
	// Pages sync again as soon as their document is dropped. Nobody may load
	// the stored copy before the durable store deleted it.
	const open = closeDuringErasure(_documentNames(tenantId, cascade));
	try { return await _eraseSteps(userId, tenantId, cascade, jobId, failure, plan, holders, signal, sharedSignal, aggregateErasure, clusterStores, at); }
	finally { open(); }
}

/** @type {typeof _erase} */
async function _eraseSteps(userId, tenantId, cascade, jobId, failure, plan, holders = null, signal = undefined, sharedSignal = signal, aggregateErasure = undefined, clusterStores = undefined, at = undefined) {
	/** @type {Record<string, number>} */
	const surfaces = failure.surfaces ?? {};
	const { failedSurfaces, doneSurfaces } = failure;
	let rowsAffected = 0;
	const shared = sharedSignal === undefined ? null : new Set(_sharedSteps());
	// A shared step skipped or cut short because the run stopped.
	let sharedStopped = false;
	// The error a stopped run ends with. A run that lost its lease still
	// reports the in-memory surfaces that failed, which stay with this process.
	const stopReason = () => {
		failure.rowsAffected = rowsAffected;
		if (signal?.aborted) return signal.reason instanceof LiveError ? signal.reason : _cancelledError();
		if (failedSurfaces.length) _reportIncomplete(failedSurfaces, rowsAffected, jobId);
		return sharedSignal?.reason instanceof LiveError ? sharedSignal.reason : _leaseLostError();
	};
	// No step starts once the run is cancelled.
	const stopIfCancelled = () => { if (signal?.aborted) throw stopReason(); };

	// In-memory descriptors run sequentially: the surface is small, the work
	// is local, and a deterministic order keeps the cascade auditable.
	for (const d of _descriptors) {
		if (plan !== null && !plan.has(d.name)) continue;
		stopIfCancelled();
		const isShared = shared !== null && shared.has(d.name);
		if (isShared && sharedSignal?.aborted) { sharedStopped = true; continue; }
		let count = 0;
		try {
			if (clusterStores && d.name === 'webhookDeadLetter' && clusterStores.webhook !== state.webhookDeadLetter) throw new Error('Webhook store changed');
			const purged = d.run(tenantId, userId, cascade, holders?.get(d.name), aggregateErasure, value => clusterStores ? value : _bounded(value, undefined, isShared ? sharedSignal : signal));
			// Aggregate advances fence their own store waits. A competing outer
			// timer could report failure before that fence closes publication.
			count = clusterStores || d.name === 'aggregateCohorts' ? await purged : await _bounded(purged, undefined, isShared ? sharedSignal : signal);
			if (!Number.isSafeInteger(count) || count < 0) throw new Error('Purge method did not confirm a valid removal count');
			doneSurfaces.push(d.name);
		} catch {
			if (isShared && sharedSignal?.aborted) { sharedStopped = true; continue; }
			// Attempt every independent surface before reporting incomplete work.
			failedSurfaces.push(d.name);
			_noteBlocked(failure, d.name, holders);
			count = 0;
		}
		const n = typeof count === 'number' && count > 0 ? count : 0;
		surfaces[d.name] = n;
		rowsAffected += n;
	}

	// Whole-document CRDT drops (cascade.crdt / cascade.sharedCrdt): erase the
	// named documents' loaded replicas. Deleting the durably persisted copies is
	// the app's half, in its own persist store.
	if (_namesDocuments(cascade) && (plan === null || plan.has('crdtDocs'))) {
		stopIfCancelled();
		let dropped = 0;
		try {
			dropped = await _purgeCrdtDocs(_documentNames(tenantId, cascade), holders?.get('crdtDocs'),
				writes => clusterStores ? writes : _bounded(writes, undefined, signal, _forgetTimeoutMs ?? _DOC_WRITE_LIMIT_MS), at);
			doneSurfaces.push('crdtDocs');
		} catch {
			failedSurfaces.push('crdtDocs');
			_noteBlocked(failure, 'crdtDocs', holders);
		}
		surfaces.crdtDocs = dropped;
		rowsAffected += dropped;
	}

	// Durable store: erase the user's cluster rows and WAIT for confirmation -
	// resolving before the durable delete confirms would be a compliance lie
	// (GDPR must wait for durable confirmation). The return shapes are handled
	// below (count, breakdown, or the owner-succession envelope).
	if (_forgetStore && (plan === null || plan.has('durable'))) {
		stopIfCancelled();
		if (sharedSignal?.aborted) throw stopReason();
		let successions = null;
		try {
			if (clusterStores && clusterStores.durable !== _forgetStore) throw new Error('Durable store changed');
			// An older job can also resume after this identity mapping changed.
			if (_authenticatedIdentityKey(userId) !== userId) throw new Error('The durable store cannot erase a reserved identity key');
			// A purge that commits after its timeout still announces the owner
			// changes it made: a retry finds those rooms already handed over and
			// reports nothing for them, so this is their only announcement.
			// Resolve the room writer for this run. A client and its key
			// builder belong together and must never enter a persisted job.
			const roomStore = _roomRedis(_forgetPlatform) ?? _roomRedis(state.cronPlatform) ?? _roomRedis(state.derivedPlatform);
			const purge = roomStore
				? _forgetStore.purgeUser(tenantId, userId, cascade, {
					signal: sharedSignal ?? new AbortController().signal, roomStore
				})
				: sharedSignal === undefined
					? _forgetStore.purgeUser(tenantId, userId, cascade)
					: _forgetStore.purgeUser(tenantId, userId, cascade, { signal: sharedSignal });
			// A cluster waiter has its own deadline. Keep the actual operation
			// in flight until settlement so a poll never starts a second purge.
			const durable = clusterStores ? await purge : await _bounded(purge, {
				resolved: (v) => {
					if (v && typeof v === 'object' && Array.isArray(/** @type {any} */ (v).ownerSuccessions)) _publishOwnerSuccessions(tenantId, /** @type {any} */ (v).ownerSuccessions);
				},
				rejected: (e) => {
					if (e && Array.isArray(/** @type {any} */ (e).ownerSuccessions)) _publishOwnerSuccessions(tenantId, /** @type {any} */ (e).ownerSuccessions);
				}
			}, sharedSignal);
			// The store may return a total (number), a per-store count
			// breakdown (object), or the owner-succession envelope
			// `{ rowsAffected?, ownerSuccessions? }` - detected by an
			// `ownerSuccessions` array (a plain count breakdown never carries
			// one). Split the counts from the successions; the counts fold as
			// before, the successions publish `:owner` for the rooms the store
			// evicted the user from as owner cluster-wide.
			let counts = durable;
			if (durable && typeof durable === 'object' && Array.isArray(/** @type {any} */ (durable).ownerSuccessions)) {
				successions = /** @type {any} */ (durable).ownerSuccessions;
				counts = /** @type {any} */ (durable).rowsAffected;
			}
			if (typeof counts === 'number') {
				surfaces.durable = counts > 0 ? counts : 0;
				rowsAffected += surfaces.durable;
			} else if (counts && typeof counts === 'object') {
				let sum = 0;
				for (const v of Object.values(counts)) {
					const n = typeof v === 'number' && v > 0 ? v : 0;
					sum += n;
				}
				surfaces.durable = sum;
				rowsAffected += sum;
			} else {
				surfaces.durable = 0;
			}
		} catch (err) {
			// Cut short because the run stopped: not a store failure.
			if (sharedSignal?.aborted) throw stopReason();
			// Keep failure metadata bounded and omit store exceptions, which can
			// include erased or successor identities and payloads.
			failedSurfaces.push('durable');
			_reportIncomplete(failedSurfaces, rowsAffected, jobId);
			// The store may have COMMITTED some owner successions before a
			// sibling room's transient failure aborted the leg: those evictions
			// are durable and authoritative, so announce them now even though the
			// overall erasure is incomplete and will be retried. The retry
			// re-drives only the failed rooms (a committed room reads o != userId
			// and reports nothing), so each committed succession reaches the
			// `:owner` wire exactly once. Best-effort and fully guarded: a throw
			// here must never mask FORGET_STORE_FAILED (which would tell the caller
			// the partially-failed erasure need not be retried).
			const committed = err && Array.isArray(/** @type {any} */ (err).ownerSuccessions)
				? /** @type {any} */ (err).ownerSuccessions
				: null;
			if (committed && committed.length) {
				try {
					_publishOwnerSuccessions(tenantId, committed);
				} catch (pubErr) {
					if (_IS_DEV) console.error('[svelte-realtime] live.forget announce-on-failure threw:', pubErr);
				}
			}
			failure.rowsAffected = rowsAffected;
			throw new LiveError('FORGET_STORE_FAILED', 'live.forget: durable store.purgeUser failed; the erasure is incomplete and must be retried');
		}
		// Publish the store's owner successions AFTER the durable try/catch:
		// the authoritative eviction already committed in the store, so the
		// wire announcement is best-effort by construction and an exotic throw
		// out of it must never misreport as FORGET_STORE_FAILED (which would
		// tell the caller to retry an erasure that succeeded).
		doneSurfaces.push('durable');
		if (successions !== null) {
			surfaces.ownerSuccessions = _publishOwnerSuccessions(tenantId, successions);
		}
	}

	failure.rowsAffected = rowsAffected;
	// A cancelled run whose last step was cut short is given up; a run that
	// lost its lease leaves the shared steps to the run that holds it.
	if ((signal?.aborted && failedSurfaces.length > 0) || sharedStopped) throw stopReason();
	if (failedSurfaces.length) {
		_reportIncomplete(failedSurfaces, rowsAffected, jobId);
		throw new LiveError('FORGET_INCOMPLETE', 'Erasure is incomplete; resolve failed cleanup surfaces and retry');
	}

	return { surfaces, rowsAffected };
}

/**
 * Attach `live.forget` onto the live object. Mirrors `installPush(live)`.
 * @param {any} live
 */
export function installForget(live) {
	live.forget = _liveForget;
}

/**
 * Reset forget configuration, including the audit key.
 * @internal
 */
export function _resetForget() {
	_clearForgetConfig();
	// Tests use this to stand for a new process: no memory of earlier runs.
	_localJobs.clear();
	for (const id of _closedDocuments.keys()) _openDocuments(id);
	_refused.clear();
	_stopForgetTimers();
}

/**
 * Clear every forget setting. Exhausted in-memory work and the raw user ids it
 * holds are dropped; work still being retried goes on, since it needs no
 * store.
 */
function _clearForgetConfig() {
	_forgetStore = null;
	_forgetPlatform = null;
	_forgetHashKey = null;
	_forgetJobs = null;
	_forgetTimeoutMs = null;
	_resumeIntervalMs = null;
	for (const [key, entry] of _localJobs) {
		if (!entry.exhausted) continue;
		_localJobs.delete(key);
		_reportLocal('forget.local-dropped', key, entry.attempts, 'reset');
	}
	for (const id of _closedDocuments.keys()) _openDocuments(id);
	_restartForgetTimers();
}

/** @param {string} message */
function _invalidJobRequest(message) {
	return new LiveError('INVALID_REQUEST', message);
}

/** @param {unknown} limit @param {string} name */
function _jobLimit(limit, name) {
	if (limit === undefined) return 100;
	if (!Number.isInteger(limit) || /** @type {number} */ (limit) < 1 || /** @type {number} */ (limit) > _MAX_JOB_LIMIT) {
		throw _invalidJobRequest(name + ': limit must be an integer from 1 to ' + _MAX_JOB_LIMIT);
	}
	return /** @type {number} */ (limit);
}

/** @param {unknown} id @param {string} name */
function _jobId(id, name) {
	if (typeof id !== 'string' || id.length === 0 || id.length > 256) {
		throw _invalidJobRequest(name + ': id must be a non-empty string of at most 256 characters');
	}
	return id;
}

/**
 * This process's open in-memory steps for a job, as listings show them.
 * @param {string} id
 * @param {any} [entry] the entry to show, by default the current one
 */
function _localView(id, entry = _localJobs.get(id)) {
	if (entry === undefined) return null;
	return { open: [...entry.open], blocked: [...entry.blocked], attempts: entry.attempts, retryAt: entry.exhausted ? null : entry.retryAt, exhausted: entry.exhausted };
}

/**
 * A listing row for in-memory work this process owes for a job the store
 * does not list (an evicted, deleted or never-stored record).
 * @param {string} id @param {any} entry
 */
function _localOnlyJob(id, entry) {
	return {
		id, userIdHash: entry.userIdHash, tenantId: entry.tenantId, status: null, attempts: entry.attempts,
		createdAt: entry.createdAt, updatedAt: entry.updatedAt, completedAt: null, retryAt: null,
		rowsAffected: 0, error: null, local: _localView(id, entry)
	};
}

// How many owed jobs a listing asks the job store about at once.
const _LIST_LOOKUPS = 32;

/**
 * The public view of a stored job: a fixed set of fields, so a store that
 * keeps more (the raw user id of an open job) never leaks it here, plus this
 * process's open in-memory steps for it.
 * @param {any} j
 */
function _publicJob(j) {
	const error = j && j.error && typeof j.error === 'object'
		? { code: String(j.error.code), failedSurfaces: Array.isArray(j.error.failedSurfaces) ? j.error.failedSurfaces.map(String) : [] }
		: null;
	const id = String(j.id);
	return {
		id,
		userIdHash: typeof j.userIdHash === 'string' ? j.userIdHash : null,
		tenantId: typeof j.tenantId === 'string' ? j.tenantId : null,
		status: j.status,
		attempts: Number(j.attempts) || 0,
		createdAt: Number(j.createdAt),
		updatedAt: Number(j.updatedAt),
		completedAt: typeof j.completedAt === 'number' ? j.completedAt : null,
		retryAt: j.status === 'failed' && typeof j.retryAt === 'number' ? j.retryAt : null,
		rowsAffected: typeof j.rowsAffected === 'number' ? j.rowsAffected : 0,
		error,
		local: _localView(id)
	};
}

/**
 * List recorded erasure jobs, oldest first. Each carries the random job
 * reference and, while open, the audit hash - never the user id - and the
 * in-memory steps this process still owes for it. Without a status filter,
 * jobs this process owes in-memory steps for of which the store has no record
 * come first, with `status: null`, in the order this process recorded them,
 * so owed work is never hidden. Their times come from this process's clock
 * and the store's rows from the store's, so the two are not sorted together.
 * @param {{ status?: 'pending' | 'failed' | 'exhausted' | 'completed' | 'abandoned', limit?: number }} [filter]
 */
export async function listForgetJobs(filter = {}) {
	if (filter === null || typeof filter !== 'object') throw _invalidJobRequest('listForgetJobs: filter must be an object');
	const { status } = filter;
	if (status !== undefined && !_JOB_STATUSES.includes(status)) {
		throw _invalidJobRequest('listForgetJobs: status must be one of ' + _JOB_STATUSES.join(', '));
	}
	const limit = _jobLimit(filter.limit, 'listForgetJobs');
	const jobs = _forgetJobs;
	let rows = [];
	if (jobs !== null) {
		try {
			rows = await _bounded(jobs.list(status === undefined ? { limit } : { status, limit }));
		} catch {
			throw new LiveError('FORGET_JOB_FAILED', 'listForgetJobs: the erasure job store could not be read');
		}
	}
	const out = (Array.isArray(rows) ? rows : []).slice(0, limit).map(_publicJob);
	if (status === undefined) {
		_expireLocal();
		const listed = new Set(out.map((j) => j.id));
		// A snapshot: entries can finish or be dropped while the store answers.
		const owed = [..._localJobs].filter(([key]) => !listed.has(key));
		/** @type {any[]} */
		const unknown = [];
		for (let i = 0; i < owed.length && unknown.length < limit; i += _LIST_LOOKUPS) {
			const chunk = owed.slice(i, i + _LIST_LOOKUPS);
			// Listed with `status: null` only when the store has no record of
			// the job; a job on a later page of the store is not repeated here.
			/** @type {unknown[]} */
			let known = chunk.map(() => null);
			if (jobs !== null) {
				try {
					known = await Promise.all(chunk.map(async ([key]) => _bounded(jobs.get({ id: key }))));
				} catch {
					throw new LiveError('FORGET_JOB_FAILED', 'listForgetJobs: the erasure job store could not be read');
				}
			}
			for (let k = 0; k < chunk.length; k++) {
				const [key, entry] = chunk[k];
				// Still owed: work that finished during the lookup is not listed.
				if (known[k] == null && _localJobs.get(key) === entry) unknown.push(_localOnlyJob(key, entry));
			}
		}
		return [...unknown, ...out].slice(0, limit);
	}
	return out;
}

/**
 * Run open erasure work again. First the in-memory steps this process still
 * owes whose retry time has come (results with `steps: 'local'`), then the
 * jobs whose shared steps are due: failed ones past their `retryAt` and
 * pending ones whose run let its lease expire, earliest due first, at most
 * `limit` (default 100). With `id`, just that job - its in-memory steps here
 * and its shared steps - regardless of retry time; with `exhausted: true`,
 * the exhausted jobs and this process's exhausted in-memory steps. Each shared
 * run claims the job's lease first, so a job another live run holds is
 * skipped.
 * @param {{ id?: string, limit?: number, exhausted?: boolean, onForget?: Function }} [opts]
 */
export async function resumeForgetJobs(opts = {}) {
	if (opts === null || typeof opts !== 'object') throw _invalidJobRequest('resumeForgetJobs: options must be an object');
	const { id, onForget } = opts;
	if (id !== undefined) _jobId(id, 'resumeForgetJobs');
	const limit = _jobLimit(opts.limit, 'resumeForgetJobs');
	if (onForget !== undefined && typeof onForget !== 'function') {
		throw _invalidJobRequest('resumeForgetJobs: onForget must be a function');
	}
	if (opts.exhausted !== undefined && typeof opts.exhausted !== 'boolean') {
		throw _invalidJobRequest('resumeForgetJobs: exhausted must be a boolean');
	}
	const exhausted = opts.exhausted === true;
	/** @type {{ total: number, completed: number, failed: number, results: Array<{ id: string, steps: 'shared' | 'local', status: 'completed' | 'failed' | 'skipped', code?: string }> }} */
	const out = { total: 0, completed: 0, failed: 0, results: [] };

	// In-memory steps first: only this process can do them, with or without
	// a job store.
	_expireLocal();
	const local = await _retryLocalDue(id, exhausted);
	for (const r of local) {
		out.total++;
		if (r.status === 'completed') out.completed++;
		else if (r.status === 'failed') out.failed++;
		out.results.push({ ...r, steps: 'local' });
	}
	const jobs = _forgetJobs;
	if (jobs === null) return out;

	/** @type {string[]} */
	let ids;
	if (id !== undefined) {
		ids = [id];
	} else {
		try {
			const due = await _bounded(jobs.due(exhausted ? { limit, exhausted: true } : { limit }));
			ids = (Array.isArray(due) ? due : []).slice(0, limit).map((j) => String(j.id));
		} catch {
			throw new LiveError('FORGET_JOB_FAILED', 'resumeForgetJobs: the erasure job store could not be read');
		}
	}
	for (const jobId of ids) {
		// A job whose caller was refused is abandoned, never run, and a job a
		// run of this process is still working on is not started twice.
		if (_refused.has(jobId)) {
			await _abandonRefused(jobs, jobId);
			if (id === undefined) continue;
		}
		out.total++;
		if (_running.has(jobId) || _refused.has(jobId)) {
			out.results.push({ id: jobId, steps: 'shared', status: 'skipped' });
			continue;
		}
		const runId = randomUuid();
		let claim;
		try {
			claim = await _bounded(jobs.claim({ id: jobId, runId, leaseMs: _LEASE_MS, exhausted: exhausted || id !== undefined }));
		} catch {
			out.failed++;
			out.results.push({ id: jobId, steps: 'shared', status: 'failed', code: 'FORGET_JOB_FAILED' });
			continue;
		}
		if (!claim) {
			out.results.push({ id: jobId, steps: 'shared', status: 'skipped' });
			continue;
		}
		const shared = Array.isArray(claim.shared) ? claim.shared.filter((/** @type {unknown} */ n) => typeof n === 'string') : [];
		const job = { id: jobId, runId, attempts: Number(claim.attempts) || 1, claimed: true, shared, local: [] };
		let started = false;
		try {
			const { userId, tenantId, cascade } = claim;
			if (typeof userId !== 'string' || userId.length === 0 || _validIdReason(userId, 'userId') !== null) {
				throw _invalidJobRequest('resumeForgetJobs: the stored job has no valid user id');
			}
			const scope = tenantId == null ? null : _validTenantId(tenantId);
			// Apply the same scope rules to old jobs as to new erasures.
			const checkedStored = _validateCascade(cascade ?? true, scope);
			if (checkedStored.problem !== null) {
				throw _invalidJobRequest('resumeForgetJobs: the stored job has an invalid cascade');
			}
			const stored = checkedStored.value;
			const userIdHash = typeof claim.userIdHash === 'string' ? claim.userIdHash : _hashUserId(userId, _forgetHashKey);
			started = true;
			await _runErasure(jobs, job, { userId, userIdHash, tenantId: scope, cascade: stored }, onForget);
			out.completed++;
			out.results.push({ id: jobId, steps: 'shared', status: 'completed' });
		} catch (err) {
			const code = String(/** @type {any} */ (err)?.code || 'INTERNAL_ERROR');
			// A stored job this run cannot even start still releases its lease
			// with a failure, so it stays listed and backs off like any other.
			if (!started) {
				const isExhausted = job.attempts >= _MAX_ATTEMPTS;
				const recorded = await _recordOutcome(jobs, 'fail', {
					id: jobId, runId, code, failedSurfaces: [], sharedDone: [], rowsAffected: 0,
					retryAfterMs: _retryDelay(job.attempts), exhausted: isExhausted
				});
				if (recorded === 'recorded' && isExhausted) _reportJobExhausted(jobId, code, job.attempts);
			}
			out.failed++;
			out.results.push({ id: jobId, steps: 'shared', status: 'failed', code });
		}
	}
	return out;
}

/**
 * Give up an open erasure job: the store marks it `abandoned` and drops its
 * user id, and this process drops the in-memory steps it still owes for it.
 * A run of this process working on the job is cancelled at once. A run in
 * another process is asked to stop: its next lease renewal answers that it
 * was cancelled, and it stops. Either way the job ends abandoned, or
 * completed had the run already finished every step. Resolves whether
 * anything was given up or cancelled.
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function abandonForgetJob(id) {
	_jobId(id, 'abandonForgetJob');
	const running = _running.get(id);
	if (running !== undefined) running.controller.abort(_cancelledError());
	const local = _localJobs.delete(id);
	if (local) _armLocalTimer();
	const jobs = _forgetJobs;
	if (jobs === null) {
		void _openIfOver(id);
		return local || running !== undefined;
	}
	try {
		// Without the run id, so a job a run of this process holds is
		// cancelled in the store like one held elsewhere: the run abandons it,
		// or completes it had it finished every step.
		const result = await _bounded(jobs.abandon({ id }));
		void _openIfOver(id);
		return result === true || result === 'cancelled' || local || running !== undefined;
	} catch {
		throw new LiveError('FORGET_JOB_FAILED', 'abandonForgetJob: the erasure job store could not be written');
	}
}
