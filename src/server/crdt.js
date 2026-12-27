// @ts-check
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { live } from '../server.js';
import { _acceptsIngressRpcBinding, _executeIngressRpc, _runDocGuard } from './dispatch.js';
import { registry, state, _closedWs as _crdtClosedWs } from './state.js';
import { _validPathRe } from './validate.js';
import { monotonicNow, wallEpoch, randomBytes as runtimeRandomBytes, setTimer, clearTimer } from '../shared/runtime.js';
import { cameTooEarly, closeDocAdmissions, decideDocEdit, issueDocWrite, loadYjs, queueDocEdit, RefusedContent, refreshDoc, renewDocAdmissions, reportDocFailure, validateLoadedDoc } from './doc-admission.js';
import { erasureDone, isBeforeErasure, isErasing, lastErasure, learnDocErasure, markDocsErased, sharesDocErasures, syncTime, _resetDocErasures, distrustFor } from './doc-erasure.js';
import { docMustWait, docTurn, docTurnsFull, docWorkWaits, expectDocWork, noteDocWork, queueDocWork, _resetDocTurns } from './doc-turns.js';
import { CALL_ONE_WAY, ON_CALL_REFUSED } from './registration.js';
import { LiveError } from './live-error.js';
import { reportDeploymentFault } from './deployment-error.js';
import { _severalIoWorkers } from './worker-sequence.js';
import { _beginGuardedSubscribe, _endGuardedSubscribe, _cancelGuardedSubscribe, _undoUnguardedSubscribe, _forgetGuardedTopic, _subscribeAnswer, _denialCode } from './subscribe-gate.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _subscribeTracked, trackedUnsubscribe } from './membership.js';
import { _resolveSurfaceTopic, _stripTenantTopic, _validateScope, _isTenancyEnabled, _assertLogicalSharedTopic, _SHARED_TOPIC_NS, _TENANT_TOPIC_NS } from './tenant.js';
import { _getAuthenticatedId } from './identity.js';
import { _IS_DEV } from './env.js';
import { _isShuttingDown } from './lifecycle.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import { _platformSource } from './ctx.js';
import { adapterPackage, getPlatformCapabilities, hasPlatformCapability } from './platform-contract.js';
import { DEFAULT_DOC_FRAME_BYTES, DEFAULT_DOC_UPDATE_BYTES, DOC_REFUSAL_EVENT, DOC_REFUSAL_TOPIC, DOC_RESYNC_EVENT } from '../shared/doc-refusal.js';
import { _checkOptionNames } from './option-names.js';
import { _report } from './reporter.js';

// Seam: the shared topic-fn resolver (_callTopicFn) stays in server.js (used by
// several live.* families); crdt registration reaches it through this, set at init.
let _callTopicFn;
export function installCrdt(seams) {
	_callTopicFn = seams.callTopicFn;
}

/** @type {{ createCrdtAuthority: Function, normalizeCrdtAccess: Function, createCrdtWireCodec: Function, applySyncAnswer?: Function, CRDT_TOPIC_PREFIX: string, documentBudget?: boolean, samePositionInsertLimit?: boolean, CrdtAuthorityError?: typeof Error } | null} */
let _crdtRuntime = null;
/** @type {Promise<any> | null} */
let _crdtRuntimePromise = null;

// Runtime-assembled specifiers with @vite-ignore, for the same reason as the
// smooth loader: a bundler must not pre-resolve them, and node resolves the
// subpaths natively server-side.
const _CRDT_REPLICA_SPECIFIER = adapterPackage + '/plugins/crdt/replica';
const _CRDT_CODEC_SPECIFIER = adapterPackage + '/plugins/crdt';
const _CRDT_SYNC_SPECIFIER = adapterPackage + '/plugins/crdt/sync';

// Only generated document update handlers can receive this ingress kind.
const _docUpdateArity = new WeakMap();
const _docSyncArity = new WeakMap();
const _ingressCodecs = new WeakSet();
const _emptyBytes = new Uint8Array(0);
const _emptyUpdate = new Uint8Array(2);

function _acceptDocUpdate(fn, args) {
	return _docUpdateArity.get(fn) === args.length - 2;
}

function _registerDocIngress(codec) {
	if (!codec?.features?.ingressBind || typeof codec.registerIngress !== 'function' ||
		typeof codec.decodeCrdtIngressUpdate !== 'function' || typeof codec.CRDT_INGRESS_KIND !== 'string' ||
		_ingressCodecs.has(codec)) return;
	codec.registerIngress(codec.CRDT_INGRESS_KIND, {
		bind(ws, target, platform) {
			if (typeof target?.path !== 'string' || !_validPathRe.test(target.path) || !Array.isArray(target.room)) return false;
			const entry = registry.get(target.path);
			// Generated routes load independently. A successful sync resolves
			// only the sibling sync handler, so use its room arity for the first
			// bind. Dispatch still checks the resolved update on every call.
			const arity = /** @type {any} */ (entry)?.__lazy && target.path.endsWith('/__doc/update')
				? _docSyncArity.get(registry.get(target.path.slice(0, -'update'.length) + 'sync'))
				: _docUpdateArity.get(entry);
			return arity === target.room.length &&
				_acceptsIngressRpcBinding(ws, platform, [...target.room, _emptyBytes, 0]);
		},
		decode: (payload, version) => codec.decodeCrdtIngressUpdate(payload, version),
		route(ws, target, update, platform) {
			// A uWS input buffer expires after its callback. Own the bytes before
			// middleware, guards or admission can suspend the document write.
			const args = [...target.room, new Uint8Array(update.bytes), update.mountId];
			_executeIngressRpc(ws, platform, target.path, args, _acceptDocUpdate);
		}
	});
	_ingressCodecs.add(codec);
}

function _loadCrdtRuntime() {
	if (_crdtRuntime) return Promise.resolve(_crdtRuntime);
	if (!_crdtRuntimePromise) {
		// Capture the promise locally: if `_setCrdtRuntime` swaps the runtime
		// while these imports are in flight, the late settlement must not
		// clobber the injected module.
		const p = Promise.all([
			import(/* @vite-ignore */ _CRDT_REPLICA_SPECIFIER),
			import(/* @vite-ignore */ _CRDT_CODEC_SPECIFIER),
			// An adapter without this entry point has no answers in pieces either.
			import(/* @vite-ignore */ _CRDT_SYNC_SPECIFIER).catch(() => null)
		]).then(
			([replica, codec, sync]) => {
				const mod = {
					createCrdtAuthority: replica.createCrdtAuthority,
					normalizeCrdtAccess: replica.normalizeCrdtAccess,
					createCrdtWireCodec: codec.createCrdtWireCodec,
					applySyncAnswer: sync?.applySyncAnswer,
					CRDT_TOPIC_PREFIX: codec.CRDT_TOPIC_PREFIX,
					documentBudget: replica.features?.documentBudget === true,
					samePositionInsertLimit: replica.features?.samePositionInsertLimit === true,
					CrdtAuthorityError: replica.CrdtAuthorityError
				};
				if (_crdtRuntimePromise !== p) {
					return _crdtRuntime !== null ? _crdtRuntime : mod;
				}
				_crdtRuntime = mod;
				_registerDocIngress(codec);
				return mod;
			},
			(err) => {
				if (_crdtRuntimePromise !== p) {
					if (_crdtRuntime !== null) return _crdtRuntime;
				} else {
					_crdtRuntimePromise = null;
				}
				throw _crdtLoadError(err);
			}
		);
		_crdtRuntimePromise = p;
	}
	return _crdtRuntimePromise;
}

/**
 * Missing plugin imports report an installation fault. Keep other failures
 * and their causes on the server.
 * @param {any} err
 * @returns {Error}
 * @internal exported for tests
 */
export function _crdtLoadError(err) {
	let code;
	try { code = err?.code; } catch {}
	if (code === 'ERR_MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
		return reportDeploymentFault('crdt-plugin', new LiveError(
			'INTERNAL_ERROR',
			'live.doc() could not load the CRDT replica plugin. Check the svelte-adapter-uws installation.'
		));
	}
	return new Error('live.doc() failed to load the adapter CRDT plugin', { cause: err });
}

/**
 * Test seam: inject a CRDT runtime module (or null to restore the lazy
 * loader). Lets the orchestration be exercised against a scripted authority
 * without resolving the adapter subpaths.
 * @param {any} mod
 */
export function _setCrdtRuntime(mod) {
	_crdtRuntime = mod;
	_crdtRuntimePromise = null;
	_registerDocIngress(mod);
}

/** @typedef {Map<string, { permissionVersion: number, generation: object }> & { observationVersion?: number }} CrdtAccessMap */

/**
 * Per-declaration document records, keyed by the declaration's topic (a
 * string topic, or the topic function's source text). DELIBERATELY not
 * cleared by `_prepareHmr`: a document replica holds edits that exist
 * nowhere else until the persistence schedule runs, so the records survive a
 * hot reload the way flag value cells do, and a re-imported declaration
 * re-attaches by key. The mutable `current` config is swapped on re-attach so
 * edited persist hooks and knobs take effect against the LIVE replicas (the
 * authority reads its hooks through a facade over `current`).
 * @type {Map<string, { key: string, authority: any, codec: any, prefix: string, platform: any, current: any, generations: Map<string, { refs: number, erasure: import('./doc-erasure.js').DocErasure, slots: Set<{ ws: any, mounts: Set<number> }>, asks?: boolean, saved?: string }>, lost?: Map<string, Set<any>>, admissions: Map<string, any>, writes: Map<string, Set<Promise<any>>>, waiting: Set<string>, accessByWs: WeakMap<any, CrdtAccessMap> }>}
 */
export const _crdtDecls = new Map();

/**
 * Per-socket acquired documents, for the close drain: ws -> Map of
 * `declKey\u0000topicName` -> { rec, name }. WeakMap so a vanished socket
 * never anchors the bookkeeping.
 * `mounts` is the set of live mount ids (several client stores on one
 * connection can resolve to one document); the slot holds exactly one
 * authority reference and one subscription until the LAST mount closes.
 * `deciding` holds the decision on the last edit that each mount has queued,
 * `guarding` the edits outside the queue that wait for their guard, `closing`
 * settles when the mounts that close have let go.
 * @type {WeakMap<any, Map<string, { rec: any, name: string, generation: { refs: number }, mounts: Set<number>, resyncing?: Set<number>, refused?: Map<number, LiveError>, early?: Map<number, number>, deciding?: Map<number, Promise<void>>, guarding?: Map<number, Set<Promise<void>>>, closing?: Promise<unknown> }>>}
 */
const _crdtWsDocs = new WeakMap();
/** @typedef {{ count: number, current: number, version: number, config: any }} CrdtSyncReservation */
/** @type {WeakMap<any, Map<string, Map<number, CrdtSyncReservation>>>} */
let _crdtPendingSyncs = new WeakMap();
/**
 * In-flight chunked sync snapshots per socket:
 * ws -> Map<`${wsKey}\0${mountId}`, { ws: any, holder: any, at: number, slotKey: string, rec: any, name: string, generation: object, token: string, bytes: Uint8Array, firstPartSize: number, partSize: number, parts: number, part: number, timer: any }>
 * @type {WeakMap<any, Map<string, any>>}
 */
let _crdtSyncSnapshots = new WeakMap();

const DOC_SYNC_PART_BYTES = 524288;
const DOC_SYNC_ENVELOPE_RESERVE = 4096;
const DOC_SYNC_FRAME_LIMIT = DEFAULT_DOC_FRAME_BYTES - DOC_SYNC_ENVELOPE_RESERVE;
const DOC_SYNC_MIN_PART_B64 = 5464;
const DOC_SYNC_MAX_PARTS = 16;
/**
 * How often in a row a mount is asked to sync for edits that came before their
 * predecessor. While the first answer is on its way the user may type on, so
 * once is not enough.
 */
const MAX_EARLY_EDITS = 2;
/** Renewed for each further part. A client waits this long for one answer. */
const DOC_SYNC_SNAPSHOT_TTL_MS = 30000;
const MAX_CONNECTION_SYNC_SNAPSHOT_BYTES = 16 * 1024 * 1024;
/** For all connections, so that clients which stop reading cannot fill the server's memory. */
const MAX_SYNC_SNAPSHOT_BYTES = 256 * 1024 * 1024;
let _syncSnapshotBytes = 0;

/**
 * Who a copy is counted for: the signed-in user across its connections, or the
 * connection.
 * @param {any} ctx
 */
function _syncSnapshotHolder(ctx) {
	const id = _getAuthenticatedId(ctx);
	return id === null ? ctx.ws : (ctx.tenantId ?? '') + '\u0000' + id;
}

/** @param {any} entry */
function _renewSyncSnapshot(entry) {
	clearTimer(entry.timer);
	entry.timer = setTimer(() => _clearSyncSnapshot(entry), DOC_SYNC_SNAPSHOT_TTL_MS);
	if (typeof entry.timer?.unref === 'function') entry.timer.unref();
}

/** @param {any} entry */
function _clearSyncSnapshot(entry) {
	if (!entry || entry.cleared) return;
	entry.cleared = true;
	_syncSnapshotBytes -= entry.bytes.byteLength;
	clearTimer(entry.timer);
	const bySlot = _crdtSyncSnapshots.get(entry.ws);
	if (bySlot && bySlot.get(entry.slotKey) === entry) {
		bySlot.delete(entry.slotKey);
		if (bySlot.size === 0) _crdtSyncSnapshots.delete(entry.ws);
	}
	entry.rec?.syncSnapshots?.delete(entry);
}

/**
 * Make room among the copies of all connections. A holder is a signed-in user,
 * or a connection without one. Whoever holds more copies than the newcomer
 * would then hold gives way, the largest number first, so that nobody can keep
 * the room by asking first, whether the copies are fetched or not.
 * Holders with equal numbers leave each other alone. Otherwise people who open
 * two documents each would take copies from one another without an end. So a
 * single copy is safe too: its client is in the middle of opening a document.
 * A holder gives up the copy of which it has fetched the fewest parts, and of
 * those the newest, so the one that is furthest along gets finished.
 * @param {number} need bytes to free
 * @param {unknown} holder of the copy to come
 * @param {any} replaced the copy it replaces, which is not counted
 * @returns {boolean} false if that is not enough. All copies stay then.
 */
function _makeSyncSnapshotRoom(need, holder, replaced) {
	const taken = new Set();
	while (need > 0) {
		const own = { bytes: 0, copies: 1, last: null };
		/** @type {Map<unknown, { bytes: number, copies: number, last: any }>} */
		const held = new Map([[holder, own]]);
		for (const rec of _crdtDecls.values()) {
			for (const entry of rec.syncSnapshots ?? []) {
				if (entry === replaced || taken.has(entry)) continue;
				let sum = held.get(entry.holder);
				if (!sum) held.set(entry.holder, sum = { bytes: 0, copies: 0, last: null });
				sum.bytes += entry.bytes.byteLength;
				sum.copies++;
				if (sum.last === null || entry.part < sum.last.part || (entry.part === sum.last.part && entry.at >= sum.last.at)) sum.last = entry;
			}
		}
		/** @type {any} */
		let most = null;
		for (const sum of held.values()) {
			if (sum.copies <= own.copies) continue;
			if (most === null || sum.copies > most.copies || (sum.copies === most.copies && sum.bytes > most.bytes)) most = sum;
		}
		if (most === null) return false;
		need -= most.last.bytes.byteLength;
		taken.add(most.last);
	}
	for (const entry of taken) _clearSyncSnapshot(entry);
	return true;
}

/** @param {any} ws @param {string} wsKey @param {number} mountId */
function _clearMountSyncSnapshot(ws, wsKey, mountId) {
	if (!ws) return;
	const entry = _crdtSyncSnapshots.get(ws)?.get(wsKey + '\u0000' + mountId);
	if (entry) _clearSyncSnapshot(entry);
}

/** @param {any} rec @param {string} name */
function _clearDocSyncSnapshots(rec, name) {
	if (!rec?.syncSnapshots || rec.syncSnapshots.size === 0) return;
	for (const entry of [...rec.syncSnapshots]) {
		if (entry.name === name) _clearSyncSnapshot(entry);
	}
}

/** @param {any} ws @param {string} declKey @param {number} mountId */
function _clearDeclMountSyncSnapshot(ws, declKey, mountId) {
	const bySlot = ws && _crdtSyncSnapshots.get(ws);
	if (!bySlot || bySlot.size === 0) return;
	for (const entry of [...bySlot.values()]) {
		if (entry.rec?.key === declKey && entry.mountId === mountId) _clearSyncSnapshot(entry);
	}
}

/** @param {any} ws */
function _clearWsSyncSnapshots(ws) {
	const bySlot = _crdtSyncSnapshots.get(ws);
	if (!bySlot || bySlot.size === 0) return;
	for (const entry of [...bySlot.values()]) _clearSyncSnapshot(entry);
}

/**
 * Keep a pending store's membership claim until its sync commits or fails.
 * @param {any} ws @param {string} key @param {number} mountId @param {any} config
 */
function _claimCrdtSync(ws, key, mountId, config) {
	const owner = _crdtPendingSyncs;
	let docs = owner.get(ws);
	if (!docs) { docs = new Map(); owner.set(ws, docs); }
	let mounts = docs.get(key);
	if (!mounts) { mounts = new Map(); docs.set(key, mounts); }
	let entry = mounts.get(mountId);
	if (!entry) { entry = { count: 0, current: 0, version: 0, config }; mounts.set(mountId, entry); }
	if (entry.config !== config) { entry.version++; entry.current = 0; entry.config = config; }
	entry.count++;
	entry.current++;
	const version = entry.version;
	let released = false;
	return {
		valid() {
			return !released && _crdtPendingSyncs === owner && owner.get(ws) === docs
				&& docs.get(key) === mounts && mounts.get(mountId) === entry && entry.version === version;
		},
		release() {
			if (released) return;
			released = true;
			entry.count--;
			if (entry.version === version) entry.current--;
			if (entry.count === 0 && mounts.get(mountId) === entry) mounts.delete(mountId);
			if (mounts.size === 0 && docs.get(key) === mounts) docs.delete(key);
			if (docs.size === 0 && owner.get(ws) === docs) owner.delete(ws);
		}
	};
}

/** @param {any} ws @param {string} key @param {any} config */
function _hasCrdtSyncOwner(ws, key, config) {
	const mounts = _crdtPendingSyncs.get(ws)?.get(key);
	if (mounts) for (const entry of mounts.values()) if (entry.current > 0 && entry.config === config) return true;
	return false;
}

/** @param {any} ctx @param {any} rec @param {string} name */
function _unsubscribeCrdtTopic(ctx, rec, name) {
	const topic = rec.prefix + name;
	_forgetGuardedTopic(ctx.ws, topic);
	if (ctx.platform && hasPlatformCapability(ctx.platform, 'unsubscribe')) {
		try { ctx.platform.unsubscribe(ctx.ws, topic); } catch { /* freed handle */ }
	} else if (typeof ctx.ws.unsubscribe === 'function') {
		try { trackedUnsubscribe(ctx.ws, topic); } catch { /* freed handle */ }
	}
}
const MAX_DOC_MOUNTS = 128;
const MAX_CONNECTION_DOC_MOUNTS = 1024;

// Until the guard admits a sync we cannot run the topic factory. Match the
// generated client's original room arguments on this connection instead.
// Only sync calls allocate entries. A close never reserves a future mount ID.
/** @type {WeakMap<any, Set<{ config: any, tenantId: string | null, mountId: number, args: any[], closed: boolean }>>} */
let _crdtAdmissions = new WeakMap();

/**
 * Count distinct mounted stores, including every document on the socket.
 * @param {Map<string, { mounts: Set<number> }> | undefined} docs
 * @param {Map<string, Map<number, CrdtSyncReservation>> | undefined} pending
 * @param {string} key
 * @param {number} mountId
 */
function _hasCrdtMountRoom(docs, pending, key, mountId) {
	const held = docs?.get(key);
	const waiting = pending?.get(key);
	if (held?.mounts.has(mountId) || waiting?.has(mountId)) return true;
	let perDocument = held?.mounts.size || 0;
	if (waiting) for (const id of waiting.keys()) if (!held?.mounts.has(id)) perDocument++;
	if (perDocument >= MAX_DOC_MOUNTS) return false;
	let total = 0;
	if (docs) for (const entry of docs.values()) total += entry.mounts.size;
	if (pending) for (const [name, mounts] of pending) {
		const active = docs?.get(name);
		for (const id of mounts.keys()) if (!active?.mounts.has(id)) total++;
	}
	return total < MAX_CONNECTION_DOC_MOUNTS;
}

/** Current declarations by replica key, snapshotted with HMR registration state. */
export const _crdtCurrentConfigs = new Map();

/**
 * Each worker counts document size and root-type limits on its own replica, so
 * two edits that both fit separately can exceed a limit together. The replicas
 * then differ, which is never silent.
 * @param {string} topic @param {'update' | 'sync-reply'} source @param {string} code
 */
function _reportPeerRefusal(topic, source, code) {
	if (code !== 'DOCUMENT_TOO_LARGE' && code !== 'UPDATE_TOO_LARGE' && code !== 'ROOT_TYPES_LIMIT_EXCEEDED') return;
	try { state.metricsInstruments?.docPeerRefusals?.inc({ source }); } catch { /* telemetry is optional */ }
	emitRuntimeFailure({
		component: 'server.crdt', event: 'doc.cluster.peer-refused', severity: 'warn',
		message: 'An edit accepted by another worker exceeds this worker\'s document size or root-type limit. This worker kept its own state, so the replicas of this document differ.',
		attributes: { source, code }
	}, { topic });
}

/** @param {any} cfg */
function _localAdmissionOnly(cfg) {
	return cfg.validate && !cfg.admissionStore;
}

/** @param {any} cfg @param {any} platform @param {string} name */
function _assertClusterMount(cfg, platform, name) {
	let error;
	if (!platform?.crdt) {
		if (!_severalIoWorkers) return;
		// Each worker would load and save a copy of its own, and the last save
		// would drop what the pages of the other workers wrote.
		reportDeploymentFault('crdt-workers', new LiveError('UNAVAILABLE',
			'live.doc(), live.map() and live.array() need platform.crdt when the server runs several I/O workers (CLUSTER_WORKERS), or each would save a copy of its own. ' +
			'Set platform.crdt = createCrdtCluster(redis) from svelte-adapter-uws-extensions/redis/crdt, or run one I/O worker. Until then no document opens.'));
		error = new LiveError('UNAVAILABLE', cfg.label + ': No document coordinator is configured for several workers; the server log names the options');
	} else {
		if (!_localAdmissionOnly(cfg)) return;
		error = reportDeploymentFault('crdt-admission-store', new LiveError('UNAVAILABLE', cfg.label + ': Clustered document validation requires admissionStore'));
	}
	if (!cfg.reported) {
		cfg.reported = true;
		_report(cfg, 'onError', error, { topic: name, op: 'load' });
	}
	throw error;
}

/** The relay is shared across declarations. A coordinator registered by a
 * different document must leave local-only replicas alone.
 * @param {string} key @param {string} topic */
function _clusterRecord(relayKey, topic) {
	if (_writesEnded()) return;
	const [key, there] = _readRelayKey(relayKey);
	const rec = _crdtDecls.get(key);
	if (!rec?.authority?.has(topic) || _localAdmissionOnly(rec.current)) return;
	const current = _crdtCurrentConfigs.get(key);
	if (current && _localAdmissionOnly(current)) return;
	// With a shared store peers only send hints, never content.
	const generation = rec.generations.get(topic);
	if (generation && generation.erasure.at !== there && !rec.current.admissionStore) {
		const wait = distrustFor(generation.erasure, there);
		if (wait > 0) return void _askPeersIn(rec, topic, generation, wait);
	}
	return rec;
}

/** Ask for what a peer sent while it was not believed. @param {any} rec @param {string} topic @param {any} generation @param {number} wait */
function _askPeersIn(rec, topic, generation, wait) {
	if (wait === Infinity || generation.asks) return;
	generation.asks = true;
	setTimer(() => {
		const crdt = rec.platform?.crdt;
		if (rec.generations.get(topic) !== generation || typeof crdt?.requestSync !== 'function' || _writesEnded()) return;
		// The coordinator reports a failed send by itself.
		try { crdt.requestSync(_relayKey(rec, topic), topic, _clusterBytes(crdt, rec.authority.stateVector(topic) ?? _emptyBytes)); } catch {}
	}, wait)?.unref?.();
}

/**
 * The key under which a document is relayed. That of an erased one names the
 * time, so that a worker which still has the old content is not believed.
 * @param {any} rec @param {string} name
 */
function _relayKey(rec, name) {
	const at = rec.generations.get(name)?.erasure.at ?? 0;
	return at === 0 ? rec.key : '\u0000' + at + '\u0000' + rec.key;
}

/** @param {string} relayKey @returns {[string, number]} */
function _readRelayKey(relayKey) {
	if (relayKey.charCodeAt(0) !== 0) return [relayKey, 0];
	const end = relayKey.indexOf('\u0000', 1);
	return [relayKey.slice(end + 1), Number(relayKey.slice(1, end))];
}

/** `loadedAt` is when the stored bytes were there. @type {Map<string, { key: string, count: number, loadedAt: number }>} */
const _crdtLoadingTopics = new Map();

/** @param {string} declarationKey @param {string} name @param {string | null} tenantId */
function _assertCrdtLiteralTopic(declarationKey, name, tenantId) {
	if (declarationKey.startsWith('fn:') && _crdtCurrentConfigs.has('topic:' + _stripTenantTopic(tenantId, name))) {
		throw new LiveError('FORBIDDEN', 'Document topic belongs to another declaration');
	}
}

/** @param {string} declarationKey @param {string} name */
function _assertCrdtTopicOwner(declarationKey, name) {
	const loading = _crdtLoadingTopics.get(name);
	if (loading && loading.key !== declarationKey) {
		if (!_crdtCurrentConfigs.has(loading.key)) throw new LiveError('UNAVAILABLE', 'Document declaration changed; retry sync');
		throw new LiveError('FORBIDDEN', 'Document topic belongs to another declaration');
	}
	for (const [key, record] of _crdtDecls) {
		if (key !== declarationKey && record.authority?.has?.(name)) {
			// A retired resolver can still have mounted or persisting replicas.
			// Never hand those bytes to a different resolver or discard edits.
			if (!_crdtCurrentConfigs.has(key)) throw new LiveError('UNAVAILABLE', 'Document declaration changed; retry sync');
			throw new LiveError('FORBIDDEN', 'Document topic belongs to another declaration');
		}
	}
}

/** Test seam: destroy every document record (replicas included). */
export function _resetCrdt() {
	for (const rec of _crdtDecls.values()) {
		if (rec.syncSnapshots) {
			for (const entry of [...rec.syncSnapshots]) _clearSyncSnapshot(entry);
		}
		for (const name of rec.admissions?.keys() ?? []) closeDocAdmissions(rec, name);
		if (rec.authority) {
			try { rec.authority.destroy(); } catch { /* test teardown */ }
		}
	}
	_crdtDecls.clear();
	_crdtLoadingTopics.clear();
	_crdtCurrentConfigs.clear();
	_crdtPendingSyncs = new WeakMap();
	_crdtSyncSnapshots = new WeakMap();
	_crdtAdmissions = new WeakMap();
	_resetDocErasures();
	_resetDocTurns();
}

function releaseGeneration(rec, name, generation) {
	if (--generation.refs !== 0 || rec.generations.get(name) !== generation) return;
	rec.generations.delete(name);
	closeDocAdmissions(rec, name);
}

/** Drop a replica whose content was erased. Its mounts cannot write it back. */
function _retireDoc(rec, name, erased = false) {
	_clearDocSyncSnapshots(rec, name);
	closeDocAdmissions(rec, name);
	const generation = rec.generations?.get(name);
	rec.generations?.delete(name);
	const dropped = rec.authority.drop(name);
	const slots = rec.lost?.get(name) ?? new Set();
	if (generation) for (const slot of generation.slots) { slots.add(slot); slot.generation.slots = slots; }
	// Pages that have an erased document open discard their copy and sync again,
	// also when the store has lost it before.
	if (erased) {
		rec.lost?.delete(name);
		for (const { ws, mounts } of slots) for (const mountId of mounts) _sendErased(rec, ws, name, mountId);
	} else if (slots.size > 0) (rec.lost ??= new Map()).set(name, slots);
	return dropped;
}

/** @param {any} held */
function _dropSlot(held) {
	const { rec, name, generation } = held;
	generation.slots.delete(held);
	if (generation.slots.size === 0 && rec.lost?.get(name) === generation.slots) rec.lost.delete(name);
}

const ERASED = 'Reopen the document after erasure';

/** Make a mount discard its copy of an erased document, as after a refused edit. @param {any} rec @param {any} ws @param {string} name @param {number} mountId */
function _sendErased(rec, ws, name, mountId) {
	try {
		rec.platform.send(ws, DOC_REFUSAL_TOPIC, DOC_REFUSAL_EVENT, { topic: name, mountId, code: 'UNAVAILABLE', message: ERASED });
	} catch { /* The next sync of the page is refused. */ }
}

/** Release one socket's reference on one document and forget its access record. */
function _crdtRelease(rec, ws, name) {
	const docs = _crdtWsDocs.get(ws);
	const held = docs?.get(rec.key + '\u0000' + name);
	if (docs) docs.delete(rec.key + '\u0000' + name);
	const acc = rec.accessByWs.get(ws);
	if (acc) acc.delete(name);
	if (held) _dropSlot(held);
	if (held && rec.generations.get(name) === held.generation) {
		releaseGeneration(rec, name, held.generation);
		rec.authority.release(name);
	}
}


/**
 * Right-to-erasure whole-document drop: erase the named documents' loaded
 * server replicas across every declaration. A forgotten user's edits are
 * merged into CRDT document state with no per-user attribution, so surgical
 * removal is impossible by construction - dropping the WHOLE document is the
 * only true erasure the framework can perform, and the app names which
 * documents via `live.forget(userId, { cascade: { crdt: [...] } })` (only the
 * app knows which documents the user contributed to). The drop destroys the
 * replica WITHOUT persisting (an erasure never writes back the state it
 * erases); deleting the durably persisted copy is the app's half, in its own
 * `persist` store. Pages that have the document open are told to discard their
 * copy, and pages from before it are refused from then on, also when nothing
 * is loaded here.
 *
 * Returns the number of replicas dropped. Missing or failed drop methods
 * reject after all named replicas are attempted, so an incomplete cascade
 * cannot be reported as a completed erasure. A save that is running when the
 * replica goes can still land, so the erasure waits for it with `wait`.
 *
 * With `holders`, each document of each declaration is one holder, keyed
 * `declaration NUL name`: one dropped before is in `done` and never dropped
 * again (a re-opened document holds other users' edits by then), one whose
 * declaration has no `drop` goes to `never` and is not tried again, and one
 * whose drop threw goes to `failed`, the only kind a later call retries.
 * The first call records the holders it finds in `known`; later calls touch
 * no other holder, since one that appeared since (a declaration whose
 * authority loaded later) holds only data written after the erasure. A
 * failed holder whose declaration is gone moves to `never`.
 * Returns the count of loaded in-memory replicas actually dropped on this
 * worker (`0` when no matching replica is currently loaded in memory).
 * @param {string[]} names document topic keys (tenant-qualified when scoped)
 * @param {{ done: Set<string>, failed: Set<string>, never: Set<string>, known: Set<string>, scoped: boolean }} [holders]
 * @param {(writes: Promise<any>) => any} [wait]
 * @param {number} [at] when the erasure was requested, if every worker does it
 * @returns {Promise<number>}
 */
export async function _purgeCrdtDocs(names, holders, wait = writes => writes, at = undefined) {
	const retry = holders?.scoped === true;
	/** Every holder this run may drop. A declaration can get its first document during a wait. */
	function* open() {
		for (const [declKey, rec] of _crdtDecls) {
			if (!rec.authority) continue;
			for (const name of names) {
				const key = declKey + '\0' + name;
				if (retry && !holders.known.has(key)) continue;
				if (holders?.done.has(key) || holders?.never.has(key)) continue;
				yield { key, rec, name };
			}
		}
	}
	let count = 0;
	/** @type {Set<string>} */
	const failed = new Set();
	// A retry leaves the documents alone that were opened since they were dropped.
	const marked = markDocsErased(retry ? [...new Set([...open()].map(({ name }) => name))] : names, at);
	marked.catch(() => {});
	for (const { key, rec, name } of open()) {
		holders?.known.add(key);
		if (typeof rec.authority.drop !== 'function') {
			failed.add(key);
			holders?.never.add(key);
			continue;
		}
		// A document joined again after erasure starts from what the
		// durable store holds then, with no merge left over from before.
		if (rec.mergePending) rec.mergePending.delete(name);
		try {
			if (_retireDoc(rec, name, true)) count++;
		} catch { failed.add(key); }
	}
	await wait(marked);
	const left = () => [...open()].filter(({ key }) => !failed.has(key));
	for (;;) {
		const running = left().filter(({ rec, name }) => rec.writes?.has(name));
		if (running.length === 0) break;
		await Promise.all(running.map(async ({ key, rec, name }) => {
			try { await wait(Promise.allSettled([...rec.writes.get(name)])); }
			catch { failed.add(key); }
		}));
		// Whoever opened one of the documents during the wait loaded its old
		// copy. Drop them all again, and let nothing come before the caller
		// goes on to the stored copies.
		for (const { rec, name } of left()) rec.retire(rec, name);
	}
	if (holders) {
		for (const { key } of left()) {
			holders.done.add(key);
			holders.failed.delete(key);
		}
		for (const key of failed) if (!holders.never.has(key)) holders.failed.add(key);
		for (const key of holders.failed) {
			if (_crdtDecls.get(key.slice(0, key.indexOf('\0')))?.authority) continue;
			holders.failed.delete(key);
			holders.never.add(key);
		}
		holders.scoped = true;
	}
	if (failed.size > 0 || (holders && (holders.never.size > 0 || holders.failed.size > 0))) throw new Error('Some loaded document replicas could not be erased');
	return count;
}

/**
 * Close-path drain: release every document reference a closing socket holds.
 * The adapter clears the socket's topic subscriptions itself; this returns
 * the replica references so empty documents persist-on-empty and unload.
 * An edit that waits for its guard is still decided, because somebody who types
 * and closes the tab has seen it on the page. After a close that takes the
 * access away nothing is written any more.
 * @param {any} ws @param {number} [code] of the close
 */
export function _drainCrdtOnClose(ws, code) {
	_clearWsSyncSnapshots(ws);
	_crdtAdmissions.delete(ws);
	_crdtPendingSyncs.delete(ws);
	const docs = _crdtWsDocs.get(ws);
	if (!docs || docs.size === 0) return;
	const entries = [...docs.values()];
	docs.clear();
	for (const held of entries) {
		const { rec, name, generation } = held;
		const loseAccess = () => { rec.accessByWs.get(ws)?.delete(name); };
		const release = () => {
			loseAccess();
			_dropSlot(held);
			if (rec.generations.get(name) === generation) {
				releaseGeneration(rec, name, generation);
				rec.authority.release(name);
			}
		};
		const ended = ACCESS_CLOSE_CODES.has(code);
		// Not only at the turn: a guard could still answer until then.
		if (ended) loseAccess();
		const deciding = ended ? [] : [...held.mounts].map((mountId) => _docEditsDecided({ ws, platform: rec.platform }, rec, name, held, mountId)).filter(Boolean);
		if (deciding.length === 0 && !docWorkWaits(ws)) release();
		else void (async () => {
			await Promise.allSettled(deciding);
			// What waits for its turn was allowed before the connection closed.
			const endTurn = docWorkWaits(ws) ? await docTurn(ws) : null;
			try { release(); } finally { endTurn?.(); }
		})();
	}
}

/** @param {Uint8Array | number[]} bytes */
function _jsonBytes(bytes) {
	if (Array.isArray(bytes)) return bytes;
	// Copy into the final array directly. Large document updates otherwise
	// grow the array repeatedly while iterating the typed-array values.
	const numbers = new Array(bytes.length);
	for (let i = 0; i < bytes.length; i++) numbers[i] = bytes[i];
	return numbers;
}

/** @param {Uint8Array | number[] | null | undefined} bytes */
function _base64Bytes(bytes) {
	if (!bytes || bytes.length === 0) return '';
	if (bytes instanceof Uint8Array) return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
	return Buffer.from(bytes).toString('base64');
}

/**
 * Fan one document update out to a record's local subscribers over the
 * reserved wire topic (excluding the originating socket when given). Pure over
 * its arguments - the record carries the platform, codec, and prefix - so both
 * the per-connection update path and the cluster relay loop call it.
 * @param {any} rec @param {string} name @param {Uint8Array | number[]} bytes @param {any} [excludeWs]
 */
function _publishUpdate(rec, name, bytes, excludeWs) {
	const platform = rec.platform;
	const wireTopic = rec.prefix + name;
	if (rec.codec && platform && rec.caps.publishWire) {
		// JSON and worker structured-clone both read enumerable fields. Only
		// those fallbacks materialize the number array; the local codec gets raw bytes.
		let numbers;
		const data = {
			op: 'update',
			get bytes() {
				return numbers ??= _jsonBytes(bytes);
			}
		};
		_rawUpdates.set(data, { op: 'update', bytes });
		platform.publishWire(wireTopic, 'crdt', data, rec.codec, excludeWs !== undefined ? { excludeWs, seq: false } : UNSEQUENCED);
	} else if (platform) {
		// Platform without binary wire fan-out: JSON envelope for everyone;
		// the channel's JSON tap applies it identically. No exclusion walk -
		// the idempotent merge makes the echoed frame a no-op for its sender.
		_platformPublish(platform, wireTopic, 'crdt', { op: 'update', bytes: _jsonBytes(bytes) }, { compress: false, seq: false });
	}
}

const _rawUpdates = new WeakMap();
function _docWireCodec(codec) {
	if (!codec || typeof codec.encode !== 'function') return codec;
	return {
		...codec,
		encode(event, data, state) {
			return codec.encode(event, _rawUpdates.get(data) ?? data, state);
		}
	};
}

/** @param {Uint8Array | number[]} a @param {Uint8Array | number[]} b */
function _sameBytes(a, b) {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

// Existing coordinators receive plain arrays unless they opt in. A typed
// vector asks for a typed reply to just that request, including the local
// synchronous snapshot reads used by the Redis coordinator.
/** @param {any} coordinator @param {Uint8Array} bytes @param {boolean} [typedRequest] */
function _clusterBytes(coordinator, bytes, typedRequest = false) {
	return typedRequest || coordinator.binaryBytes === true ? bytes : _jsonBytes(bytes);
}

/**
 * Cluster coordinators (`platform.crdt`) whose inbound relay handlers have
 * been wired. One registration per coordinator for the process lifetime: the
 * handlers dispatch by declKey to the live record and apply + fan out, so the
 * relay loop is shared across every declaration. WeakSet: a replaced
 * coordinator is collectable.
 */
const _crdtClustersWired = new WeakSet();

/**
 * Register the inbound relay handlers on a cluster coordinator, once. A peer's
 * update or sync reply is applied to THIS instance's replica and fanned out to
 * THIS instance's local subscribers (no exclude - the originator is on another
 * instance, and no relay-back happens because only client-originated updates
 * relay). A peer's sync request is answered from this instance's replica when
 * it holds the topic. Every handler resolves the record by declKey and acts
 * only when this instance currently holds the topic (a relayed frame for a
 * document no local client mounts is correctly ignored - it will cold-sync
 * when one arrives).
 * @param {any} crdt
 */
function _ensureCrdtCluster(crdt) {
	if (!crdt || typeof crdt.onMessage !== 'function' || _crdtClustersWired.has(crdt)) return;
	_crdtClustersWired.add(crdt);
	crdt.onMessage({
		// The coordinator sends the content under the key it asks with, so an
		// erasure this replica does not come after must not get any.
		hasTopic: (declKey, topic) => {
			const rec = _clusterRecord(declKey, topic);
			return !!rec && _readRelayKey(declKey)[1] <= (rec.generations.get(topic)?.erasure.at ?? 0);
		},
		onUpdate: (declKey, topic, bytes) => {
			const rec = _clusterRecord(declKey, topic);
			if (!rec) return;
			if (rec.current.admissionStore) return void refreshDoc(rec, topic);
			const admitted = rec.authority.admitUpdate(topic, bytes, { source: 'cluster' });
			if (admitted.applied) _publishUpdate(rec, topic, admitted.bytes, undefined);
			else if (!admitted.ok) _reportPeerRefusal(topic, 'update', admitted.code);
		},
		onSyncRequest: (declKey, topic, sv, fromInstance) => {
			const rec = _clusterRecord(declKey, topic);
			if (!rec) return;
			const typed = sv instanceof Uint8Array;
			const diff = rec.authority.diff(topic, typed || Array.isArray(sv) ? sv : null);
			if (diff && diff.length > 0 && typeof crdt.sendSyncReply === 'function') {
				crdt.sendSyncReply(_relayKey(rec, topic), topic, _clusterBytes(crdt, diff, typed), fromInstance);
			}
		},
		onSyncReply: (declKey, topic, bytes) => {
			const rec = _clusterRecord(declKey, topic);
			if (!rec) return;
			// A reply answers the state vector sent at cold load, so it often
			// repeats what relayed updates or an earlier reply already brought.
			if (rec.current.admissionStore) return void refreshDoc(rec, topic);
			_mergeAndFanOut(rec, topic, bytes);
		}
	});
}

/**
 * Merge state that may overlap the replica and fan out only what it added to
 * the local subscribers; an encoding since the prior state vector that did not
 * change means the merge was a no-op.
 * @param {any} rec @param {string} topic @param {Uint8Array | number[]} bytes
 * @param {boolean} [persisting] Reject a refused persisted snapshot instead of replacing it.
 * @returns {Uint8Array | null} the added update, or null when nothing was added
 */
function _mergeAndFanOut(rec, topic, bytes, persisting = false) {
	const sv = rec.authority.stateVector(topic);
	const before = rec.authority.diff(topic, sv);
	const admitted = rec.authority.admitUpdate(topic, bytes, { source: 'cluster' });
	if (!admitted.ok) {
		if (persisting) throw _docRefusalError(admitted.code, admitted.limit, admitted.actual);
		_reportPeerRefusal(topic, 'sync-reply', admitted.code);
		return null;
	}
	if (!admitted.applied) return null;
	const after = rec.authority.diff(topic, sv);
	if (after === null || (before !== null && _sameBytes(before, after))) return null;
	_publishUpdate(rec, topic, after, undefined);
	return after;
}

/**
 * Tell the other workers that the store holds something new. They read it from
 * the store and never take an edit from the relay, so an empty update is enough.
 * @param {any} rec @param {string} name
 */
function _announceCommit(rec, name) {
	const crdt = rec.platform?.crdt;
	if (typeof crdt?.relayUpdate !== 'function') return;
	// A lost hint is repaired by the next sync.
	try { crdt.relayUpdate(_relayKey(rec, name), name, _clusterBytes(crdt, _emptyUpdate)); } catch {}
}

const NEVER_ABORTED = new AbortController().signal;
const DEFAULT_MAX_DOCUMENT_BYTES = 1048576;

// Only rejection keeps an empty replica for retry. The current lease holder
// may never have seen the last edit, even if the relay accepted it.
// Once nobody has the document open, the adapter asks again after `retryAfterMs`
// instead of `debounceMaxWait`. A stopping server has a faster loop of its own.
const LEASE_BUSY = Object.defineProperty(new Error('Document persist lease unavailable'), 'retryAfterMs', {
	get: () => _isShuttingDown() ? undefined : 1000
});

// A renewed lease does not run out while storage is silent. Give it back after
// this long, so that one stuck call cannot keep every other worker from saving.
const LEASED_IO_LIMIT_MS = 60_000;

/** @param {Uint8Array | number[]} bytes */
function _digest(bytes) {
	return createHash('sha256').update(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)).digest('base64');
}

// How long a stopping server tries to save its documents.
const SHUTDOWN_SAVE_MS = 10_000;
/** What is kept of it for the last save, however many edits still wait. */
const LAST_SAVE_MS = 1000;
// How long the return of an erasure slot waits for storage.
const END_WRITES_MS = 5_000;
/** Set when a stopping server gave its erasure slot back. An erasure no longer reaches its documents. */
let _docsEnded = false;
const _writesEnded = () => _docsEnded && _isShuttingDown();

/** @param {any} rec @param {string} topic @param {() => any} write */
function _save(rec, topic, write) {
	return _writesEnded() ? false : issueDocWrite(rec, topic, write);
}

/**
 * Save what the loaded documents hold, once. A storage hook that answers
 * `false` says that the edits are safe elsewhere, and so are edits that
 * another worker relays meanwhile.
 * @param {number} timeout
 */
async function _saveDocs(timeout) {
	let waiting = 0, unsaved = 0;
	await Promise.all([..._crdtDecls.values()].map(async (rec) => {
		if (typeof rec.authority?.persistNow !== 'function') return;
		const { failed, timedOut } = await rec.authority.persistNow({ timeout });
		for (const name of [...failed, ...timedOut]) {
			if (rec.waiting.has(name)) waiting++;
			else unsaved++;
		}
	}));
	return { waiting, unsaved };
}

const _hasQueuedEdits = () => docWorkWaits() || [..._crdtDecls.values()].some(rec => [...rec.admissions.values()].some(state => state.running || state.edits.length > 0));
/** @param {number} ms */
const _pause = (ms) => new Promise(resolve => { setTimer(resolve, ms); });

/**
 * Save every document of a stopping server while its storage is still open.
 * The authors may be gone when the next server starts. New edits are refused
 * by now, the ones already accepted are decided first.
 * @param {AbortSignal | null} [signal]
 */
export async function _saveDocsOnShutdown(signal) {
	_docsEnded = false;
	const deadline = monotonicNow() + SHUTDOWN_SAVE_MS;
	const left = () => signal?.aborted ? 0 : Math.max(0, deadline - monotonicNow());
	/** @param {number} rest */
	const decided = async (rest) => { while (_hasQueuedEdits() && left() > rest) await _pause(Math.min(10, left() - rest)); };
	// One edit that is not decided must not take the time to save everything else.
	await decided(SHUTDOWN_SAVE_MS / 2);
	for (;;) {
		const { waiting, unsaved } = await _saveDocs(left());
		if (waiting + unsaved === 0) {
			if (!_hasQueuedEdits() || left() <= LAST_SAVE_MS) return;
			await decided(LAST_SAVE_MS);
			continue;
		}
		// A lease is free again after one write, with older coordinators after a few seconds.
		const wait = unsaved ? 1000 : 200;
		if (left() <= wait) {
			emitRuntimeFailure({
				component: 'server.crdt', event: 'doc.shutdown.unsaved', severity: unsaved ? 'error' : 'warn',
				message: 'The server stops with document edits it could not save.',
				attributes: { documents: waiting + unsaved, waiting }
			}, {});
			return;
		}
		await _pause(wait);
	}
}

/**
 * End every document write of a stopping server for good, so that an erasure
 * that no longer reaches it cannot be undone by it. Rejects when a write may
 * still land or a document is not saved. Its writes then go on.
 */
export async function _endDocWrites() {
	const deadline = monotonicNow() + END_WRITES_MS;
	const { unsaved } = await _saveDocs(END_WRITES_MS);
	// Edits that wait for the lease of another worker reached it over the relay.
	if (unsaved) throw new Error('Documents could not be saved');
	_docsEnded = true;
	const running = [];
	for (const rec of _crdtDecls.values()) {
		for (const name of [...rec.admissions.keys()]) closeDocAdmissions(rec, name);
		for (const writes of rec.writes.values()) running.push(...writes);
	}
	let timer;
	const late = new Promise((_, reject) => { timer = setTimer(() => reject(new Error('A document write is still running')), Math.max(0, deadline - monotonicNow())); });
	try { await Promise.race([Promise.allSettled(running), late]); }
	catch (error) {
		_docsEnded = false;
		throw error;
	} finally { clearTimer(timer); }
}

async function _storeClusterSnapshot(rec, crdt, topic, p, attemptSignal) {
	// Use the same signal for both calls so storage can associate a revision
	// read by load with this write, even if another attempt starts meanwhile.
	let signal = attemptSignal;
	const generation = rec.generations.get(topic);
	let timer;
	const limit = new AbortController();
	const timeUp = new Promise((_, reject) => limit.signal.addEventListener('abort', () => reject(limit.signal.reason)));
	timeUp.catch(() => {});
	function bindLease(lease) {
		if (signal === attemptSignal) {
			signal = AbortSignal.any([attemptSignal, lease.signal, limit.signal]);
			timer = setTimer(() => limit.abort(new Error('Storage did not answer within ' + LEASED_IO_LIMIT_MS / 1000 + ' seconds')), LEASED_IO_LIMIT_MS);
			timer?.unref?.();
		}
		signal.throwIfAborted();
	}

	async function load() {
		try {
			return await p.load(topic, { signal });
		} catch (err) {
			throw new Error('Could not load the stored snapshot of "' + topic + '" to merge it before the first write of a new persist lease', { cause: err });
		}
	}

	// Recover edits the previous writer stored but this replica never saw.
	function merge(stored) {
		signal.throwIfAborted();
		if (!stored?.length || !rec.authority.has(topic)) return;
		// Skip the merge of what this replica wrote itself. Going through a large
		// snapshot again on every write would block the event loop.
		if (generation?.saved === _digest(stored)) return;
		const added = _mergeAndFanOut(rec, topic, stored, true);
		if (added && typeof crdt.relayUpdate === 'function') crdt.relayUpdate(_relayKey(rec, topic), topic, _clusterBytes(crdt, added));
	}

	function getState() {
		signal.throwIfAborted();
		// Include edits received while waiting for the lease and the merge.
		return rec.authority.diff(topic, null);
	}

	let result;
	if (typeof crdt.persistWithLease === 'function') {
		const outcome = await crdt.persistWithLease(topic, {
			load: typeof p.load === 'function' ? (_, lease) => {
				bindLease(lease);
				return Promise.race([timeUp, load()]);
			} : undefined,
			async store(_, current, lease) {
				bindLease(lease);
				// The coordinator only reports whether the callback completed.
				result = await Promise.race([timeUp, _save(rec, topic, () => p.store(topic, current, { fence: lease.fence, signal }))]);
				if (generation && result !== false) generation.saved = _digest(current);
			}
		}, { merge, getState, alwaysLoad: true }).finally(() => clearTimer(timer));
		if (!outcome.acquired) throw LEASE_BUSY;
		signal.throwIfAborted();
		if (outcome.aborted || !outcome.stored) throw new Error('Document persist lease ended without a confirmed write');
	} else {
		const lease = typeof crdt.acquirePersistDetailed === 'function'
			? await crdt.acquirePersistDetailed(topic)
			: { acquired: await crdt.acquirePersist(topic) };
		if (!lease?.acquired) throw LEASE_BUSY;
		// Older coordinators report a fresh lease once, even when the flush
		// timed out while waiting for it. The next attempt must still merge.
		if (lease.fresh && rec.authority.has(topic)) rec.mergePending.add(topic);
		if (signal.aborted) return false;
		if (rec.mergePending.has(topic) && typeof p.load === 'function') merge(await load());
		const current = getState();
		if (current === null) return false;
		result = await _save(rec, topic, () => p.store(topic, current));
	}
	if (result !== false && !signal.aborted) rec.mergePending.delete(topic);
	return result;
}

/** @param {string} code @param {number} [limit] @param {number} [actual] */
function _docRefusalError(code, limit, actual) {
	const metadata = limit !== undefined || actual !== undefined ? {
		params: {
			...(limit === undefined ? {} : { limit }),
			...(actual === undefined ? {} : { actual })
		}
	} : undefined;
	if (code === 'UPDATE_TOO_LARGE') {
		return new LiveError('UPDATE_TOO_LARGE', 'Document update exceeds its byte limit', metadata);
	}
	if (code === 'DOCUMENT_TOO_LARGE') {
		return new LiveError('DOCUMENT_TOO_LARGE', 'Document exceeds its retained byte limit', metadata);
	}
	if (code === 'ROOT_TYPES_LIMIT_EXCEEDED') {
		return new LiveError('ROOT_TYPES_LIMIT_EXCEEDED', 'Document exceeds its root type limit', metadata);
	}
	if (code === 'UPDATE_TOO_COMPLEX') {
		return new LiveError('UPDATE_TOO_COMPLEX', 'Document update exceeds its complexity limit', metadata);
	}
	if (code === 'MALFORMED_UPDATE') return new LiveError('MALFORMED_UPDATE', 'Document update is malformed');
	return new LiveError('UNAVAILABLE', 'Document is unavailable', metadata);
}

/** What the operator can do about a stored document that is refused. @type {Record<string, string>} */
const STORED_CURES = {
	UPDATE_TOO_COMPLEX: 'It takes too long to build. Raise maxSamePositionInserts of this declaration.',
	DOCUMENT_TOO_LARGE: 'Raise maxDocumentBytes of this declaration.',
	ROOT_TYPES_LIMIT_EXCEEDED: 'It has too many root types. Store rows in one root map.',
	MALFORMED_UPDATE: 'Its bytes are damaged, or persist.load returned something else than bytes. Restore a valid copy.',
	VALIDATION: 'The validate callback refused its content.'
};
const MAX_REPORTED_REFUSALS = 256;

/**
 * Whether the content of a stored document was refused, which the next load
 * does again. Any other failure of a load can be over a moment later.
 * @param {any} rec @param {unknown} error
 */
function _isStoredRefusal(rec, error) {
	if (error instanceof LiveError ? !(rec.current.validate || rec.current.admissionStore) : !(rec.AuthorityError && error instanceof rec.AuthorityError)) return false;
	return Object.hasOwn(STORED_CURES, /** @type {any} */ (error).code);
}

/**
 * The answer for a stored document that is refused. The log names the
 * declaration and the cure once for each document.
 * @param {any} rec @param {string} name @param {any} error
 */
function _storedRefusal(rec, name, error) {
	const { code } = error;
	const limit = error.limit ?? error.params?.limit;
	const actual = error.actual ?? error.params?.actual;
	const key = code + '\u0000' + name;
	if (!rec.reportedRefusals.has(key)) {
		if (rec.reportedRefusals.size >= MAX_REPORTED_REFUSALS) rec.reportedRefusals.clear();
		rec.reportedRefusals.add(key);
		// The function has no name of its own. Its source holds no room or tenant.
		const source = rec.key.startsWith('fn:') ? ' ' + JSON.stringify(rec.key.slice(3, 123)) : '';
		emitRuntimeFailure({
			component: 'server.crdt', event: 'doc.persist.failed', severity: 'error',
			message: realtimeErrorMessage(REALTIME_ERROR_IDS.DOC_PERSIST, ' ' + rec.current.label + source + ' refused a stored document with ' + code + '. ' + STORED_CURES[code]),
			attributes: { op: 'load', code, ...(limit === undefined ? {} : { limit }), ...(actual === undefined ? {} : { actual }) }
		}, { topic: name });
	}
	if (code === 'VALIDATION') return error;
	const refusal = _docRefusalError(code, limit, actual);
	if (code === 'UPDATE_TOO_COMPLEX') return new LiveError('UPDATE_TOO_COMPLEX', 'Stored document takes too long to build', refusal.params && { params: refusal.params });
	if (code === 'MALFORMED_UPDATE') return new LiveError('MALFORMED_UPDATE', 'Stored document is malformed');
	return refusal;
}

/**
 * Reliable one-way updates have no RPC reply. Notify the originating mount
 * out of band. A refusal makes it discard the refused replica. With `again`
 * the edit was not judged: the mount keeps it, syncs and uploads what the
 * server lacks. RPC callers still receive the same typed error.
 * @param {any} ws @param {any} platform @param {any} rec @param {string} name
 * @param {unknown} mountId @param {LiveError} error @param {boolean} [again]
 */
function _notifyDocRefusal(ws, platform, rec, name, mountId, error, again = false) {
	try { state.metricsInstruments?.docRefusals?.inc({ code: error.code }); } catch { /* telemetry is optional */ }
	if (typeof mountId !== 'number' || (mountId >>> 0) !== mountId) return;
	const held = _crdtWsDocs.get(ws)?.get(rec.key + '\u0000' + name);
	if (!held?.mounts.has(mountId)) return;
	if (again) {
		// One notice brings every missing edit back. The page asks for one sync at a
		// time and would miss another one, so the answer to that sync re-arms it.
		if (held.resyncing?.has(mountId)) return;
		(held.resyncing ??= new Set()).add(mountId);
	}
	try {
		platform.send(ws, DOC_REFUSAL_TOPIC, again ? DOC_RESYNC_EVENT : DOC_REFUSAL_EVENT, {
			topic: name, mountId, code: error.code, message: error.message, params: /** @type {any} */ (error).params
		});
	} catch { /* an unavailable connection still gets the typed RPC refusal */ }
}

/** @param {any} ctx @param {any} rec @param {string} name @param {unknown} mountId @param {LiveError} error */
function _refuseDocUpdate(ctx, rec, name, mountId, error) {
	const held = _crdtWsDocs.get(ctx.ws)?.get(rec.key + '\u0000' + name);
	if (held?.mounts.has(/** @type {number} */ (mountId))) (held.refused ??= new Map()).set(/** @type {number} */ (mountId), error);
	_notifyDocRefusal(ctx.ws, ctx.platform, rec, name, mountId, error);
	throw error;
}

/**
 * Queue an edit that a validator or a shared store decides on. Nobody reads
 * the result of a one-way call, so its handler returns as soon as the edit is
 * queued and a burst never waits for call permits.
 * @param {any} ctx @param {any} rec @param {string} name
 * @param {Uint8Array | number[]} bytes @param {unknown} mountId @param {object} owner
 * @param {{ deciding?: Map<number, Promise<void>> } | null | undefined} held what this connection holds of the document
 */
function _queueDocUpdate(ctx, rec, name, bytes, mountId, owner, held) {
	const { ws, platform } = ctx;
	const waiter = ctx[CALL_ONE_WAY] ? null : Promise.withResolvers();
	const { promise, resolve } = Promise.withResolvers();
	const edit = {
		bytes, ctx, owner, mountId, allowed: null, decision: waiter?.promise, decided: resolve,
		/** @param {any} error @param {boolean} again */
		settle(error, again) {
			if (error !== null) _notifyDocRefusal(ws, platform, rec, name, mountId, error, again);
			if (waiter) error === null ? waiter.resolve(undefined) : waiter.reject(error);
			resolve();
		}
	};
	// The caller awaits the decision only after its guard allowed the edit.
	waiter?.promise.catch(() => {});
	try {
		if (_writesEnded()) throw new LiveError('UNAVAILABLE', 'Server is shutting down');
		queueDocEdit(rec, name, edit);
	} catch (error) {
		_notifyDocRefusal(ws, platform, rec, name, mountId, /** @type {LiveError} */ (error), true);
		throw error;
	}
	if (held && typeof mountId === 'number') (held.deciding ??= new Map()).set(mountId, promise);
	return edit;
}

/** Close codes for somebody who may not be here, or no longer: a policy violation, 401, 403. */
const ACCESS_CLOSE_CODES = new Set([1008, 4401, 4403]);
/**
 * Apply an edit to the document and send it to everybody else. That is one
 * synchronous unit: an update that arrives later sees this one's state.
 * @param {any} ctx @param {any} rec @param {string} name @param {any} mountId
 * @param {any} held what the connection holds of the document
 * @param {Uint8Array | number[]} bytes
 * @param {boolean} alone whether this is a single edit. Of several together a refusal names none.
 * @returns {boolean} false when edits were refused together
 */
function _applyDocEdit(ctx, rec, name, mountId, held, bytes, alone) {
	// A mount replaces its replica after a refusal. What it sent before it
	// heard of that builds on the refused edit: its inserts could never be
	// applied, but its deletes would.
	const refused = held?.refused?.get(mountId);
	if (refused) _refuseDocUpdate(ctx, rec, name, mountId, refused);
	const started = monotonicNow();
	try {
		const admitted = rec.authority.admitUpdate(name, bytes, { source: 'client' });
		if (!admitted.ok) {
			const error = _docRefusalError(admitted.code, admitted.limit, admitted.actual);
			if (admitted.code === 'UNLOADED' || admitted.code === 'DESTROYED') {
				_notifyDocRefusal(ctx.ws, ctx.platform, rec, name, mountId, error, true);
				throw error;
			}
			if (!alone) return false;
			// A document has only so much room for edits that wait for an earlier
			// one. The editor keeps its replica, syncs and sends all of it in
			// order. What it still sends before that is looked at as well, because
			// the upload is not marked as such.
			if (admitted.code === 'UPDATE_TOO_COMPLEX' && held?.mounts.has(mountId) && cameTooEarly(rec, name, bytes)) {
				const told = held.resyncing?.has(mountId);
				const asked = held.early?.get(mountId) ?? 0;
				if (told || asked < MAX_EARLY_EDITS) {
					if (!told) (held.early ??= new Map()).set(mountId, asked + 1);
					_notifyDocRefusal(ctx.ws, ctx.platform, rec, name, mountId, error, true);
					throw error;
				}
			}
			_refuseDocUpdate(ctx, rec, name, mountId, error);
		}
		held?.early?.delete(mountId);
		if (!admitted.applied) return true;
		const out = admitted.bytes;
		if (rec.platform !== ctx.platform) {
			rec.platform = ctx.platform;
			rec.caps = getPlatformCapabilities(_platformSource(ctx));
		}
		// The authority can change an update, for example to include edits that
		// waited for it. The sender does not have those either.
		_publishUpdate(rec, name, out, _sameBytes(out, bytes) ? ctx.ws : undefined);
		// Clustered: relay the applied bytes so every other instance's replica
		// converges and its local subscribers see the edit. Only client-
		// originated updates relay (the inbound relay handler never re-relays),
		// so there is no loop; peers echo-suppress our own instance id.
		const crdt = ctx.platform && ctx.platform.crdt;
		if (crdt && typeof crdt.relayUpdate === 'function') {
			crdt.relayUpdate(_relayKey(rec, name), name, _clusterBytes(crdt, out));
		}
		return true;
	} finally { noteDocWork(ctx.ws, started); }
}

/** Wait for the turn of a sync. The client repeats one that is refused. @param {any} ws */
function _syncTurn(ws) {
	if (docTurnsFull(ws)) throw new LiveError('OVERLOADED', 'Document admission queue is full');
	return docTurn(ws);
}

/** How long a sync or a close waits for the guard of an edit before it. */
const GUARD_WAIT_MS = 10_000;

/**
 * Note an edit that waits for its guard until it is decided.
 * @param {{ guarding?: Map<number, Set<Promise<void>>> }} held @param {number} mountId @param {Promise<void>} edit
 */
function _holdDocEdit(held, mountId, edit) {
	const guarding = held.guarding ??= new Map(), edits = guarding.get(mountId) ?? new Set();
	guarding.set(mountId, edits.add(edit));
	const decided = () => { edits.delete(edit); };
	edit.then(decided, decided);
}

/**
 * Settles once every edit that a mount has sent so far is decided. A guard that
 * does not answer holds this up only for a while. Its edit then leaves the queue,
 * where the later ones of the mount stand behind it, and the client sends it
 * again when a sync answer lacks it.
 * @param {any} ctx @param {any} rec @param {string} name
 * @param {{ deciding?: Map<number, Promise<void>>, guarding?: Map<number, Set<Promise<void>>> } | undefined} held
 * @param {number} mountId
 * @returns {Promise<unknown> | undefined} undefined when none waits
 */
function _docEditsDecided(ctx, rec, name, held, mountId) {
	const guarding = held?.guarding, edits = guarding?.get(mountId), queued = held?.deciding?.get(mountId);
	if (!edits?.size && !queued) return;
	/** @type {any} */
	let timer;
	const timeUp = new Promise((resolve) => {
		timer = setTimer(() => {
			// The next sync does not wait for these again.
			if (edits && guarding?.get(mountId) === edits) guarding.delete(mountId);
			const stuck = rec.admissions.get(name)?.edits.filter((/** @type {any} */ edit) => edit.allowed === null && edit.mountId === mountId && edit.ctx.ws === ctx.ws) ?? [];
			for (const edit of stuck) _dropDocEdit(edit.ctx, rec, name, edit, new LiveError('UNAVAILABLE', 'Document guard did not answer'), true);
			resolve(undefined);
		}, GUARD_WAIT_MS);
		timer?.unref?.();
	});
	return Promise.race([Promise.allSettled(edits ?? []), timeUp]).then(() => queued).finally(() => clearTimer(timer));
}

/** @param {any} ctx @param {any} rec @param {string} name @param {any} edit @param {LiveError} error @param {boolean} again */
function _dropDocEdit(ctx, rec, name, edit, error, again) {
	decideDocEdit(rec, name, edit, false);
	edit.decided();
	_notifyDocRefusal(ctx.ws, ctx.platform, rec, name, edit.mountId, error, again);
}

/**
 * Normalize a client mount identifier to the unsigned 32-bit integer domain
 * (`0..0xFFFFFFFF`) emitted by the CRDT client. Absent or out-of-domain values
 * collapse to the shared mount id `0`.
 * @param {unknown} rawMount
 * @returns {number}
 */
function _normalizeCrdtMountId(rawMount) {
	return typeof rawMount === 'number' && (rawMount >>> 0) === rawMount ? (rawMount >>> 0) : 0;
}

/**
 * Re-attach a live record to the declaration a hot reload registered. Guards,
 * hooks, validator and store are read through `current`, so their new versions
 * apply at once. The limits, `gc` and the persistence schedule were captured
 * with the replicas and keep their values until restart, which is far cheaper
 * than migrating replicas that hold edits stored nowhere else.
 * @param {any} rec @param {any} cfg
 */
function _adoptConfig(rec, cfg) {
	if (rec.current === cfg) return;
	if (_IS_DEV && (rec.limits.maxDocumentBytes !== cfg.maxDocumentBytes || rec.maxUpdateBytes !== cfg.maxUpdateBytes || rec.limits.gc !== cfg.gc || rec.limits.maxSamePositionInserts !== cfg.maxSamePositionInserts)) {
		console.warn('[svelte-realtime] ' + cfg.label + ' keeps its previous limits and gc until the server restarts.');
	}
	rec.current = cfg;
	rec.reportedRefusals.clear();
	renewDocAdmissions(rec);
}

export function _crdtRegister(kind, config) {
	const label = 'live.' + kind + '()';
	_checkOptionNames('live.' + kind, config);
	if (!config || typeof config !== 'object') {
		throw new Error('[svelte-realtime] ' + label + ' requires a config object\n  See: https://svti.me/doc');
	}
	const topicFn = config.topic;
	if (typeof topicFn !== 'function' && typeof topicFn !== 'string') {
		throw new Error('[svelte-realtime] ' + label + ' requires a topic (string or (ctx, ...args) => string)\n  See: https://svti.me/doc');
	}
	const scope = _validateScope(config.scope);
	const isShared = scope === 'shared';
	if (typeof topicFn === 'string') {
		if (isShared) {
			_assertLogicalSharedTopic(topicFn);
		} else if (topicFn.startsWith(_SHARED_TOPIC_NS)) {
			throw new LiveError('INVALID_REQUEST', 'Reserved topic prefix');
		}
	}
	if (config.guard !== undefined && typeof config.guard !== 'function') {
		throw new Error('[svelte-realtime] ' + label + ' guard must be a function returning a boolean or a {read, write, comment} record');
	}
	if (config.persist !== undefined && (config.persist === null || typeof config.persist !== 'object')) {
		throw new Error('[svelte-realtime] ' + label + ' persist must be an object with load/store hooks');
	}
	for (const knob of ['debounceWait', 'debounceMaxWait', 'snapshotEvery']) {
		if (config[knob] !== undefined && !(typeof config[knob] === 'number' && Number.isFinite(config[knob]) && config[knob] >= 0)) {
			throw new Error('[svelte-realtime] ' + label + ' ' + knob + ' must be a non-negative number');
		}
	}
	for (const [knob, minimum] of [['maxUpdateBytes', 1], ['maxDocumentBytes', 2]]) {
		if (config[knob] !== undefined && (!Number.isSafeInteger(config[knob]) || config[knob] < minimum)) {
			throw new TypeError('[svelte-realtime] ' + label + ' ' + knob + ' must be a safe integer >= ' + minimum);
		}
	}
	const { maxSamePositionInserts } = config;
	if (maxSamePositionInserts !== undefined && maxSamePositionInserts !== Infinity && !(Number.isSafeInteger(maxSamePositionInserts) && maxSamePositionInserts > 0)) {
		throw new TypeError('[svelte-realtime] ' + label + ' maxSamePositionInserts must be a positive safe integer or Infinity');
	}
	if (config.validate !== undefined && (typeof config.validate !== 'function' || config.validate.constructor?.name === 'AsyncFunction')) {
		throw new TypeError(label + ' validate must be a synchronous function');
	}
	if (config.admissionStore !== undefined && (config.persist || typeof config.admissionStore?.load !== 'function' ||
		typeof config.admissionStore?.commit !== 'function')) {
		throw new TypeError(label + ' admissionStore requires load and commit instead of persist');
	}
	const maxDocumentBytes = config.maxDocumentBytes ?? DEFAULT_MAX_DOCUMENT_BYTES;
	const maxUpdateBytes = config.maxUpdateBytes ?? Math.min(DEFAULT_DOC_UPDATE_BYTES, maxDocumentBytes);
	const guard = config.guard;
	const argCount = config.topicArgs !== undefined
		? config.topicArgs
		: (typeof topicFn === 'function' ? Math.max(0, topicFn.length - 1) : 0);
	const declKey = isShared
		? (typeof topicFn === 'string' ? 'topic:@s/' + topicFn : 'fn:@s/' + topicFn.toString())
		: (typeof topicFn === 'string' ? 'topic:' + topicFn : 'fn:' + topicFn.toString());
	if (_crdtCurrentConfigs.has(declKey)) {
		throw new Error(
			'[svelte-realtime] ' + label + ' duplicates a document declaration for ' +
			(typeof topicFn === 'string' ? '"' + topicFn + '"' : '(same topic function source)') +
			'. Declare one document per topic.\n  See: https://svti.me/doc'
		);
	}
	const cfg = {
		// A diagnostic names the declaration without exposing a resolved tenant or room.
		label: label + ' ' + (typeof topicFn === 'string' ? JSON.stringify(topicFn) : topicFn.name || 'topic factory'),
		guard,
		validate: config.validate,
		maxDocumentBytes,
		maxUpdateBytes,
		maxSamePositionInserts,
		admissionStore: config.admissionStore,
		persist: config.persist,
		debounceWait: config.debounceWait,
		debounceMaxWait: config.debounceMaxWait,
		snapshotEvery: config.snapshotEvery,
		persistOnEmpty: config.persistOnEmpty,
		gc: config.gc,
		onError: config.onError
	};
	_crdtCurrentConfigs.set(declKey, cfg);

	// Resolve the document name according to `scope` (`@s/<logical>` for shared
	// docs, `@t/<tenantId>/<logical>` or bare for tenant docs) so the wire topic
	// (rec.prefix + name), persist keys, and cluster relay all agree.
	const resolveName = (ctx, roomArgs) =>
		_resolveSurfaceTopic(scope, ctx.tenantId, typeof topicFn === 'function' ? _callTopicFn(topicFn, ctx, roomArgs) : topicFn);

	let warnedNoGuard = false;

	/** Attach (or re-attach after HMR) the declaration's live record. */
	function _record(rt) {
		if (!rt.documentBudget) {
			throw reportDeploymentFault('crdt-document-budget', new LiveError(
				'INTERNAL_ERROR',
				label + ' byte limits require an adapter CRDT authority with features.documentBudget'
			));
		}
		if (maxSamePositionInserts !== undefined && !rt.samePositionInsertLimit) {
			throw reportDeploymentFault('crdt-same-position-inserts', new LiveError(
				'INTERNAL_ERROR',
				label + ' maxSamePositionInserts requires an adapter CRDT authority with features.samePositionInsertLimit'
			));
		}
		let rec = _crdtDecls.get(declKey);
		if (rec === undefined) {
			const building = maxSamePositionInserts === undefined ? {} : { maxSamePositionInserts };
			rec = {
				key: declKey,
				authority: null,
				codec: _docWireCodec(rt.createCrdtWireCodec()),
				prefix: rt.CRDT_TOPIC_PREFIX,
				platform: null,
				caps: getPlatformCapabilities(null),
				current: cfg,
				maxUpdateBytes,
				accessByWs: new WeakMap(),
				createAuthority: rt.createCrdtAuthority,
				applySyncAnswer: rt.applySyncAnswer,
				limits: { maxUpdateBytes, maxDocumentBytes, gc: cfg.gc, ...building },
				refusal: _docRefusalError,
				AuthorityError: rt.CrdtAuthorityError,
				reportedRefusals: new Set(),
				generations: new Map(),
				// Calls of the app's storage that have not settled.
				writes: new Map(),
				// Documents whose last write met the lease of another worker.
				waiting: new Set(),
				admissions: new Map(),
				syncSnapshots: new Set(),
				broadcast: _publishUpdate,
				sameBytes: _sameBytes,
				merge: _mergeAndFanOut,
				announce: _announceCommit,
				retire: _retireDoc,
				releaseGeneration,
				// Fresh leases still awaiting a successful merge and write.
				mergePending: new Set()
			};
			// The authority reads its hooks and knobs through `rec.current`,
			// so an HMR re-attach updates behavior without rebuilding the
			// replicas (which hold edits that exist nowhere else yet).
			rec.authority = rt.createCrdtAuthority({
				persist: {
					load: async (topic, info) => {
						const p = rec.current.persist;
						if (!p || typeof p.load !== 'function') return null;
						const current = rec.current;
						const data = await p.load(topic, info);
						// The authority builds the document next. Many that open at once
						// are built one after the other, with others served in between.
						const builder = {};
						if (docMustWait(builder)) (await docTurn(builder))();
						expectDocWork(data?.length ?? 0);
						const loading = _crdtLoadingTopics.get(topic);
						if (loading) loading.loadedAt = monotonicNow();
						return current.validate ? validateLoadedDoc(rec, current, topic, data) : data;
					},
					store: async (topic, bytes, options) => {
						const p = rec.current.persist;
						if (!p || typeof p.store !== 'function') return;
						rec.waiting.delete(topic);
						const crdt = rec.platform?.crdt;
						if (crdt && _localAdmissionOnly(rec.current)) return false;
						if (typeof crdt?.persistWithLease === 'function' ||
							typeof crdt?.acquirePersistDetailed === 'function' ||
							typeof crdt?.acquirePersist === 'function') {
							return _storeClusterSnapshot(rec, crdt, topic, p, options?.signal ?? NEVER_ABORTED);
						}
						return _save(rec, topic, () => p.store(topic, bytes));
					}
				},
				debounceWait: cfg.debounceWait,
				debounceMaxWait: cfg.debounceMaxWait,
				snapshotEvery: cfg.snapshotEvery,
				persistOnEmpty: cfg.persistOnEmpty,
				gc: cfg.gc,
				maxDocumentBytes,
				maxUpdateBytes,
				...building,
				onError: (err, info) => {
					if (err === LEASE_BUSY) {
						rec.waiting.add(info.topic);
						return;
					}
					const { current } = rec;
					// Observe the original failure before the application can mutate info.
					// The sync that asked for a refused document reports it with the cure.
					if (info.op !== 'load' || !_isStoredRefusal(rec, err)) emitRuntimeFailure({
						component: 'server.crdt', event: 'doc.persist.failed', severity: 'error',
						message: realtimeErrorMessage(REALTIME_ERROR_IDS.DOC_PERSIST, ' check the persistence hooks.'),
						attributes: { op: info.op === 'load' ? 'load' : 'store' }
					}, { error: err, topic: info.topic });
					_report(current, 'onError', err instanceof RefusedContent ? err.cause : err, info);
				}
			});
			_crdtDecls.set(declKey, rec);
		} else {
			_adoptConfig(rec, cfg);
		}
		return rec;
	}

	/**
	 * Whether a document is about to be loaded, or a page brings content over a new connection.
	 * @param {any} ws @param {string} name @param {number} mountId @param {boolean} blank
	 */
	function _mayHaveMissedErasure(ws, name, mountId, blank) {
		const live = _crdtDecls.get(declKey)?.generations.get(name);
		if (!live) return true;
		const held = ws && _crdtWsDocs.get(ws)?.get(declKey + '\u0000' + name);
		return !blank && !(held?.generation === live && held.mounts.has(mountId));
	}

	/**
	 * Before a document is loaded, learn of an earlier erasure and let one that
	 * is running finish. Whoever loads it sooner reads the copy that is about to go.
	 * @param {string} name @param {boolean} blank
	 */
	async function _afterErasure(name, blank) {
		if (sharesDocErasures()) await _learnErasure(name, blank);
		if (isErasing(name)) await erasureDone(name);
	}

	/** @param {string} name @param {boolean} blank */
	async function _learnErasure(name, blank) {
		try { await learnDocErasure(name); }
		catch (cause) {
			// An empty page brings nothing back. Another one keeps its edits and tries again.
			if (!blank) throw new LiveError('UNAVAILABLE', 'Document erasures could not be read; retry sync');
			emitRuntimeFailure({
				component: 'server.crdt', event: 'doc.erasure.unknown', severity: 'warn',
				message: 'The cluster erasure store did not say whether a document was erased. The document was opened.'
			}, { error: cause });
		}
	}

	/** @param {any} ctx @param {string} [name] */
	function observeSyncRefusal(ctx, name) {
		if (!ctx.ws || _crdtCurrentConfigs.get(declKey) !== cfg) return;
		const access = _crdtDecls.get(declKey)?.accessByWs.get(ctx.ws);
		if (!access) return;
		if (name !== undefined) {
			const permission = access.get(name);
			if (permission) permission.permissionVersion++;
		} else {
			// A denied dynamic factory must not run to discover the document.
			// Pending writes re-check their own policy after this observation.
			access.observationVersion = (access.observationVersion || 0) + 1;
		}
	}

	const docExport = /** @type {any} */ ({});
	docExport.__isDoc = true;
	docExport.__docKind = kind;

	docExport.__docSync = live(async (ctx, ...args) => {
		const roomArgs = args.slice(0, argCount);
		const stateVector = args[argCount];
		// The mount identity: lets the slot count mounts rather than syncs
		// (re-syncs re-send the same id; a second store on the same document
		// sends its own). Absent or malformed collapses to one shared id -
		// the single-mount semantics.
		const rawMount = args[argCount + 1];
		const mountId = _normalizeCrdtMountId(rawMount);
		const rawPart = args[argCount + 2];
		const syncedAt = args[argCount + 3];
		let partReq = null;
		if (rawPart !== undefined && rawPart !== null) {
			if (
				typeof rawPart !== 'object' || Array.isArray(rawPart) ||
				typeof rawPart.token !== 'string' || rawPart.token.length === 0 ||
				!Number.isSafeInteger(rawPart.part) || rawPart.part < 1
			) {
				throw new LiveError('INVALID_REQUEST', 'Invalid document sync part request');
			}
			partReq = { token: rawPart.token, part: rawPart.part };
		}
		const ws = ctx.ws;
		if (partReq !== null && ws && docMustWait(ws)) (await _syncTurn(ws))();
		const admission = { config: cfg, tenantId: ctx.tenantId ?? null, mountId, args: roomArgs, closed: false };
		let admissions;
		if (ws) {
			admissions = _crdtAdmissions.get(ws);
			if (!admissions) { admissions = new Set(); _crdtAdmissions.set(ws, admissions); }
			if (admissions.size >= MAX_CONNECTION_DOC_MOUNTS) {
				throw new LiveError('RATE_LIMITED', 'Too many document syncs awaiting admission');
			}
			admissions.add(admission);
		}
		let rt, access;
		try {
			rt = await _loadCrdtRuntime();
			await loadYjs();
			if (guard) {
				access = rt.normalizeCrdtAccess(await _runDocGuard(guard, ctx, roomArgs));
			} else {
				if (!warnedNoGuard && process.env.NODE_ENV === 'production') {
					warnedNoGuard = true;
					console.warn('[svelte-realtime] ' + label + ' has no guard: every connection can read AND write this document. Add a guard returning {read, write} to scope access.\n  See: https://svti.me/doc');
				}
				access = { read: true, write: true, comment: true };
			}
		} catch (error) {
			if (partReq !== null && ws) _clearDeclMountSyncSnapshot(ws, declKey, mountId);
			observeSyncRefusal(ctx);
			throw error;
		} finally {
			admissions?.delete(admission);
			if (admissions?.size === 0 && _crdtAdmissions.get(ws) === admissions) _crdtAdmissions.delete(ws);
		}
		if (!access.read) {
			if (partReq !== null && ws) _clearDeclMountSyncSnapshot(ws, declKey, mountId);
			observeSyncRefusal(ctx);
			// Same authenticated-identity classification the RPC/stream gates use:
			// an anonymous connection gets UNAUTHENTICATED so a client can tell
			// "log in" from "you may not have this", instead of always FORBIDDEN.
			const authed = _getAuthenticatedId(ctx) !== null;
			throw new LiveError(
				authed ? 'FORBIDDEN' : 'UNAUTHENTICATED',
				authed ? 'document read denied' : 'Authentication required'
			);
		}
		// From here through _claimCrdtSync there must be no await: a close
		// sees either this admission or the resolved document reservation.
		if (admission.closed) {
			if (!access.write) observeSyncRefusal(ctx);
			throw new LiveError('UNAVAILABLE', 'Document mount closed during sync');
		}
		let name;
		try { name = resolveName(ctx, roomArgs); }
		catch (error) {
			if (!access.write) observeSyncRefusal(ctx);
			throw error;
		}
		if (!access.write) observeSyncRefusal(ctx, name);
		if (_crdtCurrentConfigs.get(declKey) !== cfg) throw new LiveError('UNAVAILABLE', 'Document declaration changed; retry sync');
		if (ctx.ws && _crdtClosedWs.has(ctx.ws)) throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during document sync');
		_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
		_assertCrdtTopicOwner(declKey, name);
		_assertClusterMount(cfg, ctx.platform, name);
		if (partReq !== null) {
			const rec = _crdtDecls.get(declKey);
			const wsKey = rec ? rec.key + '\u0000' + name : '';
			const held = ctx.ws && rec ? _crdtWsDocs.get(ctx.ws)?.get(wsKey) : undefined;
			const entry = ctx.ws && rec ? _crdtSyncSnapshots.get(ctx.ws)?.get(wsKey + '\u0000' + mountId) : undefined;
			if (!rec || !held || !held.mounts.has(mountId) || rec.generations.get(name) !== held.generation || !entry || entry.token !== partReq.token || entry.generation !== held.generation || partReq.part >= entry.parts) {
				if (entry && (!held || entry.generation !== held.generation)) _clearSyncSnapshot(entry);
				throw new LiveError('UNAVAILABLE', 'Document sync snapshot expired; retry sync');
			}
			const started = monotonicNow();
			const start = entry.firstPartSize + (partReq.part - 1) * entry.partSize;
			const end = Math.min(entry.bytes.length, start + entry.partSize);
			const slice = entry.bytes.subarray(start, end);
			const parts = entry.parts;
			if (partReq.part === parts - 1) {
				_clearSyncSnapshot(entry);
				held.resyncing?.delete(mountId);
			}
			else if (partReq.part > entry.part) {
				entry.part = partReq.part;
				_renewSyncSnapshot(entry);
			}
			const diff = _base64Bytes(slice);
			noteDocWork(ctx.ws, started);
			return { part: partReq.part, parts, access, diff };
		}
		const blank = !stateVector?.length || (stateVector.length === 1 && stateVector[0] === 0);
		if (isErasing(name) || (sharesDocErasures() && _mayHaveMissedErasure(ws, name, mountId, blank))) {
			// A close during this wait has to find the sync.
			if (ws) {
				admissions = _crdtAdmissions.get(ws);
				if (!admissions) _crdtAdmissions.set(ws, admissions = new Set());
				admissions.add(admission);
			}
			try { await _afterErasure(name, blank); }
			finally {
				admissions?.delete(admission);
				if (admissions?.size === 0 && _crdtAdmissions.get(ws) === admissions) _crdtAdmissions.delete(ws);
			}
			if (isErasing(name)) throw new LiveError('UNAVAILABLE', 'Document is being erased; retry sync');
			if (admission.closed) throw new LiveError('UNAVAILABLE', 'Document mount closed during sync');
			if (ws && _crdtClosedWs.has(ws)) throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during document sync');
			if (_crdtCurrentConfigs.get(declKey) !== cfg) throw new LiveError('UNAVAILABLE', 'Document declaration changed; retry sync');
			_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
			_assertCrdtTopicOwner(declKey, name);
		}
		const rec = _record(rt);
		// The record follows the caller's live platform (dev-server restarts
		// and multi-platform test processes otherwise publish into a dead
		// instance), matching the smooth record discipline.
		if (rec.platform !== ctx.platform) {
			rec.platform = ctx.platform;
			rec.caps = getPlatformCapabilities(_platformSource(ctx));
		}
		const caps = rec.caps;
		const wsKey = rec.key + '\u0000' + name;
		const docs = ctx.ws ? _crdtWsDocs.get(ctx.ws) : undefined;
		if (ctx.ws && !_hasCrdtMountRoom(docs, _crdtPendingSyncs.get(ctx.ws), wsKey, mountId)) {
			throw new LiveError('RATE_LIMITED', 'Document mount limit reached; close unused document stores');
		}
		let heldAtStart = docs?.get(wsKey);
		const dropped = heldAtStart !== undefined && rec.generations.get(name) !== heldAtStart.generation;
		if (isBeforeErasure(name, syncedAt, blank)) {
			if (ctx.ws) _sendErased(rec, ctx.ws, name, mountId);
			throw new LiveError('UNAVAILABLE', ERASED);
		}
		if (dropped) {
			// The store lost the document without an erasure. The page keeps its
			// copy and brings it back with its next connection.
			if (!blank && syncedAt !== null && heldAtStart.mounts.has(mountId)) throw new LiveError('UNAVAILABLE', ERASED);
			docs.delete(wsKey);
			_dropSlot(heldAtStart);
			rec.accessByWs.get(ctx.ws)?.delete(name);
			heldAtStart = undefined;
		}
		let alreadyHeld = !!heldAtStart;
		const wireTopic = rec.prefix + name;
		function assertCurrent() {
			_assertClusterMount(cfg, ctx.platform, name);
			_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
			if (rec.generations.get(name) === generation && _crdtCurrentConfigs.get(declKey) === cfg && _crdtDecls.get(declKey) === rec
				&& (!claim || claim.valid()) && (!alreadyHeld || _crdtWsDocs.get(ctx.ws)?.get(wsKey) === heldAtStart)) return;
			throw new LiveError('UNAVAILABLE', 'Document declaration changed; retry sync');
		}
		let acquired = false;
		/** @type {(() => void) | null} */
		let endTurn = null;
		/** Whether the document was loaded for this sync. Its answer then belongs to that work. */
		let built = false;
		const claim = ctx.ws ? _claimCrdtSync(ctx.ws, wsKey, mountId, cfg) : null;
		const generation = rec.generations.get(name) ?? { refs: 0, erasure: lastErasure(name), slots: new Set() };
		generation.refs++;
		rec.generations.set(name, generation);
		try {
			// A page that closes a view and opens the next one gets what was typed
			// in the first. Its edits are decided before it lets go of the document.
			if (heldAtStart?.closing) {
				await heldAtStart.closing;
				heldAtStart = docs?.get(wsKey);
				alreadyHeld = !!heldAtStart;
				assertCurrent();
			}
			if (!alreadyHeld) {
				if (ctx.ws && docMustWait(ctx.ws)) {
					endTurn = await _syncTurn(ctx.ws);
					assertCurrent();
				}
				// The adapter only exposes loaded replicas through has(). Hold
				// the name across acquire until the load succeeds or fails.
				let loading = _crdtLoadingTopics.get(name);
				if (!loading) {
					loading = { key: declKey, count: 0, loadedAt: Infinity };
					_crdtLoadingTopics.set(name, loading);
				}
				loading.count++;
				try {
					await rec.authority.acquire(name);
					acquired = true;
				} catch (err) {
					if (_isStoredRefusal(rec, err)) throw _storedRefusal(rec, name, err);
					if (cfg.validate && err instanceof LiveError) throw err;
					throw new Error('Document load failed', { cause: err });
				} finally {
					if (ctx.ws && loading.loadedAt !== Infinity) {
						noteDocWork(ctx.ws, loading.loadedAt);
						loading.loadedAt = Infinity;
						built = true;
					}
					if (--loading.count === 0 && _crdtLoadingTopics.get(name) === loading) _crdtLoadingTopics.delete(name);
				}
			}
			assertCurrent();
			// The answer tells the mount which of its edits the document has, so
			// those it has sent before are decided first.
			const deciding = _docEditsDecided(ctx, rec, name, heldAtStart, mountId);
			if (deciding) {
				await deciding;
				assertCurrent();
			}
			if (cfg.admissionStore) {
				if (ctx.platform?.crdt) _ensureCrdtCluster(ctx.platform.crdt);
				try { await refreshDoc(rec, name); }
				catch (err) { throw _isStoredRefusal(rec, err) ? _storedRefusal(rec, name, err) : err; }
				assertCurrent();
			}
			// Walk-visible membership for the reserved wire topic, same as smooth:
			// reserved-prefix topics never ride the client's own subscribe frames.
			if (ctx.ws && ctx.platform && caps.subscribe) {
				// A tenant-scoped (or shared under tenancy) document topic must pass the hooks from realtime().
				const tenantGuard = (ctx.tenantId || (_isTenancyEnabled() && isShared)) ? _beginGuardedSubscribe(ctx.ws, wireTopic) : null;
				let denial;
				try {
					denial = _subscribeAnswer(await ctx.platform.subscribe(ctx.ws, wireTopic));
				} catch (err) {
					if (tenantGuard) _cancelGuardedSubscribe(ctx.ws, wireTopic, tenantGuard);
					throw err;
				}
				if (tenantGuard) {
					const unguarded = _endGuardedSubscribe(ctx.ws, wireTopic, tenantGuard, denial);
					if (unguarded !== null) {
						_undoUnguardedSubscribe(ctx.platform, ctx.ws, wireTopic);
						throw new LiveError('TENANT_GUARD_REQUIRED', 'Subscribe refused: the server does not route subscribes through its tenant hooks');
					}
				}
				if (denial) {
					if (denial === 'FORBIDDEN' || denial === 'UNAUTHENTICATED') observeSyncRefusal(ctx, name);
					throw new LiveError(
						_denialCode(denial),
						'document topic subscribe denied: ' + denial
					);
				}
			} else if (ctx.ws && typeof ctx.ws.subscribe === 'function') {
				// A closed socket falls through to the liveness check below.
				if (_subscribeTracked(ctx.ws, wireTopic) === 'RATE_LIMITED') {
					throw new LiveError('FORBIDDEN', 'document topic subscribe denied: RATE_LIMITED');
				}
			}
			assertCurrent();
			// Loading and asynchronous subscription may outlive a role change.
			// Resolve current read access at the final document admission boundary.
			// So the guard is asked again after the wait for a turn.
			for (;;) {
				if (guard) {
					try {
						access = rt.normalizeCrdtAccess(await _runDocGuard(guard, ctx, roomArgs));
						if (!access.read) {
							const authed = _getAuthenticatedId(ctx) !== null;
							throw new LiveError(authed ? 'FORBIDDEN' : 'UNAUTHENTICATED', authed ? 'document read denied' : 'Authentication required');
						}
					} catch (error) {
						observeSyncRefusal(ctx, name);
						throw error;
					}
					if (!access.write) observeSyncRefusal(ctx, name);
					assertCurrent();
				}
				if (!ctx.ws || built || endTurn !== null || !docMustWait(ctx.ws)) break;
				endTurn = await _syncTurn(ctx.ws);
				assertCurrent();
			}
			// Liveness re-check after the awaits: if the socket closed while the
			// guard / load / subscribe was pending, its close drain already ran
			// and acquiring now would leak a reference no close can release.
			if (ctx.ws && _crdtClosedWs.has(ctx.ws)) {
				throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during document sync');
			}
			const started = monotonicNow();
			const clientVector = Array.isArray(stateVector) || stateVector instanceof Uint8Array ? stateVector : null;
			// `pieces` is there for a document that takes long to build from one
			// update. An adapter without answerSync cannot tell.
			const { diff, pieces } = rec.authority.answerSync
				? rec.authority.answerSync(name, clientVector, false)
				: { diff: rec.authority.diff(name, clientVector) };
			const sv = rec.authority.stateVector(name);
			const diffBytes = diff === null ? _emptyBytes : (diff instanceof Uint8Array ? diff : Uint8Array.from(diff));
			const svB64 = _base64Bytes(sv);
			if (ctx.ws) noteDocWork(ctx.ws, started);
			const frameBytes = caps.maxPayloadLength ? ctx.platform.maxPayloadLength : undefined;
			const maxFrameBytes = Number.isSafeInteger(frameBytes) && frameBytes > 0 ? frameBytes : DEFAULT_DOC_FRAME_BYTES;
			const baseReply = {
				topic: name,
				access,
				maxUpdateBytes: rec.maxUpdateBytes,
				maxFrameBytes,
				maxDocumentBytes: rec.limits.maxDocumentBytes,
				t: wallEpoch(),
				syncedAt: syncTime(name),
				...(pieces && { pieces: _base64Bytes(pieces) }),
				diff: '',
				sv: svB64
			};
			const slotKey = wsKey + '\u0000' + mountId;
			let firstPartSize = diffBytes.length;
			let parts = 1;
			if (ctx.ws) {
				const diffB64 = diffBytes.length === 0 ? 0 : Math.ceil(diffBytes.length / 3) * 4;
				let metaBytes = Buffer.byteLength(JSON.stringify(baseReply)) + 96;
				// Both vectors have an entry for every author. Without room for the
				// second one the page builds the document from one update.
				if (baseReply.pieces && DOC_SYNC_FRAME_LIMIT - metaBytes < DOC_SYNC_MIN_PART_B64) {
					metaBytes -= baseReply.pieces.length;
					delete baseReply.pieces;
				}
				const availFirstB64 = DOC_SYNC_FRAME_LIMIT - metaBytes;
				if (diffBytes.length <= DOC_SYNC_PART_BYTES && metaBytes + diffB64 <= DOC_SYNC_FRAME_LIMIT) {
					firstPartSize = diffBytes.length;
				} else if (availFirstB64 < DOC_SYNC_MIN_PART_B64) {
					throw new LiveError('DOCUMENT_TOO_LARGE', 'Document sync answer exceeds its byte limit', {
						params: { limit: DOC_SYNC_FRAME_LIMIT, actual: metaBytes + diffB64 }
					});
				} else {
					firstPartSize = Math.min(DOC_SYNC_PART_BYTES, Math.floor(availFirstB64 / 4) * 3);
				}
				if (diffBytes.length > firstPartSize) {
					parts = 1 + Math.ceil((diffBytes.length - firstPartSize) / DOC_SYNC_PART_BYTES);
					const maxSyncBytes = firstPartSize + (DOC_SYNC_MAX_PARTS - 1) * DOC_SYNC_PART_BYTES;
					if (parts > DOC_SYNC_MAX_PARTS) {
						throw new LiveError('DOCUMENT_TOO_LARGE', 'Document sync answer exceeds its byte limit', {
							params: { limit: maxSyncBytes, actual: diffBytes.length }
						});
					}
					// The copy this one replaces does not count.
					let connectionBytes = diffBytes.byteLength;
					let totalBytes = _syncSnapshotBytes + diffBytes.byteLength;
					let replaced = null;
					for (const [k, held] of _crdtSyncSnapshots.get(ctx.ws) ?? []) {
						if (k === slotKey) {
							replaced = held;
							totalBytes -= held.bytes.byteLength;
						} else connectionBytes += held.bytes.byteLength;
					}
					if (connectionBytes > MAX_CONNECTION_SYNC_SNAPSHOT_BYTES) {
						throw new LiveError('OVERLOADED', 'Too many document snapshots in flight on this connection');
					}
					if (totalBytes > MAX_SYNC_SNAPSHOT_BYTES &&
						!_makeSyncSnapshotRoom(totalBytes - MAX_SYNC_SNAPSHOT_BYTES, _syncSnapshotHolder(ctx), replaced)) {
						throw new LiveError('OVERLOADED', 'Too many document snapshots in flight on this server');
					}
				}
			}
			if (ctx.ws) {
				let m = _crdtWsDocs.get(ctx.ws);
				if (!m) {
					m = new Map();
					_crdtWsDocs.set(ctx.ws, m);
				}
				const held = m.get(wsKey);
				if (held) {
					// The slot already exists: either a re-sync of a known mount,
					// or a CONCURRENT first-sync registered while this call's
					// awaits were pending - in which case this call's acquire is
					// surplus and is returned so the reference count stays one
					// per slot.
					if (acquired) { acquired = false; rec.authority.release(name); }
					held.mounts.add(mountId);
					// The page uploads what this answer lacks, also what was refused while it
					// waited. A refusal after it needs a notice of its own.
					if (parts === 1) held.resyncing?.delete(mountId);
				} else {
					// One slot per (connection, document), counting MOUNTS:
					// several client stores on one connection can resolve to the
					// same document, and one store's close must not sever the
					// others' subscription or authorization.
					generation.refs++;
					const slot = { ws: ctx.ws, rec, name, generation, mounts: new Set([mountId]) };
					m.set(wsKey, slot);
					generation.slots.add(slot);
					acquired = false;
				}
				// A sync record proves this socket mounted this document. Writes
				// also re-evaluate the current guard before changing the authority.
				// It stays while the views may write: an edit of one view can wait
				// for its guard while another view syncs.
				let acc = rec.accessByWs.get(ctx.ws);
				if (!acc) {
					acc = new Map();
					rec.accessByWs.set(ctx.ws, acc);
				}
				if (!access.write || !acc.get(name)) {
					acc.set(name, { permissionVersion: 0, generation });
				}
			}
			// Clustered: a cold-loaded replica is only as fresh as the last
			// persisted snapshot, so wire the relay loop (once) and, on a cold
			// load, ask peers for anything newer than what we just loaded. A peer
			// holding the topic replies with the structs we lack; the reply
			// applies on top of the snapshot and fans out to this socket as a
			// normal update (idempotent merge, so applying both is safe).
			const _crdtSync = ctx.platform && ctx.platform.crdt;
			if (_crdtSync) {
				_ensureCrdtCluster(_crdtSync);
				if (!cfg.admissionStore && !alreadyHeld && typeof _crdtSync.requestSync === 'function') {
					_crdtSync.requestSync(_relayKey(rec, name), name, _clusterBytes(_crdtSync, sv ?? _emptyBytes));
				}
			}
			if (ctx.ws) {
				_clearMountSyncSnapshot(ctx.ws, wsKey, mountId);
				if (parts > 1) {
					const token = Buffer.from(runtimeRandomBytes(12)).toString('base64url');
					const entry = {
						ws: ctx.ws,
						holder: _syncSnapshotHolder(ctx),
						at: monotonicNow(),
						slotKey,
						mountId,
						rec,
						name,
						generation,
						token,
						bytes: diffBytes,
						firstPartSize,
						partSize: DOC_SYNC_PART_BYTES,
						parts,
						part: 0,
						cleared: false,
						timer: null
					};
					_renewSyncSnapshot(entry);
					let bySlot = _crdtSyncSnapshots.get(ctx.ws);
					if (!bySlot) { bySlot = new Map(); _crdtSyncSnapshots.set(ctx.ws, bySlot); }
					bySlot.set(slotKey, entry);
					_syncSnapshotBytes += diffBytes.byteLength;
					rec.syncSnapshots.add(entry);
					return {
						...baseReply,
						diff: _base64Bytes(diffBytes.subarray(0, firstPartSize)),
						sync: { token, parts, bytes: diffBytes.length }
					};
				}
			}
			// Direct callers return the exchange; finally releases their temporary reference.
			return {
				...baseReply,
				diff: _base64Bytes(diffBytes)
			};
		} finally {
			endTurn?.();
			try {
				if (acquired && rec.generations.get(name) === generation) { acquired = false; rec.authority.release(name); }
			} finally {
				releaseGeneration(rec, name, generation);
				claim?.release();
				if (ctx.ws && !_crdtWsDocs.get(ctx.ws)?.has(wsKey) && !_hasCrdtSyncOwner(ctx.ws, wsKey, _crdtCurrentConfigs.get(declKey))) {
					_unsubscribeCrdtTopic(ctx, rec, name);
				}
			}
		}
	});

	docExport.__docUpdate = live.volatile((ctx, ...args) => {
		/** @type {{ held: { guarding?: Map<number, Set<Promise<void>>> } | null }} */
		const waits = { held: null };
		const done = updateDoc(ctx, args, waits);
		if (waits.held) _holdDocEdit(waits.held, args[argCount + 1], done);
		return done;
	});

	/**
	 * @param {any} ctx @param {any[]} args
	 * @param {{ held: any }} waits gets what the connection holds of the document when the edit waits for its guard
	 */
	async function updateDoc(ctx, args, waits) {
		const roomArgs = args.slice(0, argCount);
		const bytes = args[argCount];
		const mountId = args[argCount + 1];
		if (!(bytes instanceof Uint8Array || Array.isArray(bytes)) || bytes.length === 0) return;
		if (!ctx.ws || _crdtClosedWs.has(ctx.ws)) return;
		const rec = _crdtDecls.get(declKey);
		if (!rec || !rec.authority) return; // no completed sync anywhere yet
		const name = resolveName(ctx, roomArgs);
		// Only a mounted socket can write. The sync record is an identity
		// fence across re-syncs, release/re-acquire and connection teardown.
		const acc = rec.accessByWs.get(ctx.ws);
		const access = acc ? acc.get(name) : undefined;
		if (!acc || !access) return;
		if (rec.generations.get(name) !== access.generation) {
			if (access.generation.erasure.at >= lastErasure(name).at) _notifyDocRefusal(ctx.ws, ctx.platform, rec, name, mountId, new LiveError('UNAVAILABLE', 'Document admission changed'), true);
			else if (typeof mountId === 'number' && _crdtWsDocs.get(ctx.ws)?.get(declKey + '\u0000' + name)?.mounts.has(mountId)) _sendErased(rec, ctx.ws, name, mountId);
			return;
		}
		const held = bytes instanceof Uint8Array || mountId !== undefined ? _crdtWsDocs.get(ctx.ws)?.get(declKey + '\u0000' + name) : null;
		const mounts = held && held.mounts;
		if (bytes instanceof Uint8Array && !mounts?.has(mountId)) return;
		const current = _crdtCurrentConfigs.get(declKey);
		if (!current) return;
		// A mounted editor can write before its first sync after a reload.
		_adoptConfig(rec, current);
		if (ctx.platform?.crdt && _localAdmissionOnly(current)) {
			try { _assertClusterMount(current, ctx.platform, name); }
			catch (error) { _refuseDocUpdate(ctx, rec, name, mountId, /** @type {LiveError} */ (error)); }
		}
		const permissionVersion = access.permissionVersion;
		let edit = null;
		/** Tell the page about an edit that is not taken. With `again` it syncs and sends the edit again. @param {LiveError} error @param {boolean} again */
		const drop = (error, again) => {
			if (edit) return _dropDocEdit(ctx, rec, name, edit, error, again);
			if (!again && mounts?.has(mountId)) (held.refused ??= new Map()).set(mountId, error);
			_notifyDocRefusal(ctx.ws, ctx.platform, rec, name, mountId, error, again);
		};
		if (current.validate || current.admissionStore) {
			if (mountId !== undefined && !mounts?.has(mountId)) return;
			if (bytes.length > rec.maxUpdateBytes) {
				_refuseDocUpdate(ctx, rec, name, mountId, _docRefusalError('UPDATE_TOO_LARGE', rec.maxUpdateBytes, bytes.length));
			}
			// Keep arrival order before a guard can yield. An edit that depends
			// on this one waits behind it.
			edit = _queueDocUpdate(ctx, rec, name, bytes, mountId, access, held);
		}
		/** @type {AbortSignal | undefined} */
		let signal;
		for (;;) {
			const observationVersion = acc.observationVersion || 0;
			let allowed = true;
			try {
				if (current.guard) {
					const result = current.guard(ctx, ...roomArgs);
					let value = result;
					if (result && typeof result.then === 'function') {
						signal = ctx.abortSignal;
						// A queued edit is noted already.
						if (!edit && mounts?.has(mountId)) waits.held = held;
						value = await result;
					}
					if (typeof value === 'boolean') allowed = value;
					else {
						let rt = _crdtRuntime;
						if (!rt) {
							signal = ctx.abortSignal;
							rt = await _loadCrdtRuntime();
						}
						const permission = rt.normalizeCrdtAccess(value);
						allowed = permission.read && permission.write;
					}
				}
			} catch (error) {
				if (_crdtCurrentConfigs.get(declKey) === current && acc.get(name) === access) access.permissionVersion++;
				// Only a LiveError is the guard's answer. After any other failure the edit is still wanted.
				drop(error instanceof LiveError ? error : new LiveError('UNAVAILABLE', 'Document admission changed'), !(error instanceof LiveError));
				throw error;
			}
			// The end of the connection does not stop the edit. Its record goes when
			// the connection lets go of the document.
			if (rec.generations.get(name) !== access.generation || (signal?.aborted && signal.reason?.code !== 'CONNECTION_CLOSED') || _crdtDecls.get(declKey) !== rec || _crdtCurrentConfigs.get(declKey) !== current
				|| acc.get(name) !== access || access.permissionVersion !== permissionVersion || (mounts && !mounts.has(mountId)) || edit?.allowed === false) {
				drop(new LiveError('UNAVAILABLE', 'Document admission changed'), true);
				return;
			}
			if (!allowed) {
				// A newer refusal invalidates older permission checks still waiting.
				access.permissionVersion++;
				const authed = _getAuthenticatedId(ctx) !== null;
				const denied = new LiveError(authed ? 'FORBIDDEN' : 'UNAUTHENTICATED', authed ? 'Document write denied' : 'Authentication required');
				drop(denied, false);
				if (!edit) return;
				throw denied;
			}
			if ((acc.observationVersion || 0) === observationVersion) break;
		}
		if (edit) {
			try { _assertCrdtLiteralTopic(declKey, name, ctx.tenantId); }
			catch (error) {
				_dropDocEdit(ctx, rec, name, edit, /** @type {LiveError} */ (error), false);
				throw error;
			}
			decideDocEdit(rec, name, edit, true);
			return edit.decision;
		}
		_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
		if (bytes.length > rec.maxUpdateBytes) {
			_refuseDocUpdate(ctx, rec, name, mountId, _docRefusalError('UPDATE_TOO_LARGE', rec.maxUpdateBytes, bytes.length));
		}
		if (!docMustWait(ctx.ws)) {
			_applyDocEdit(ctx, rec, name, mountId, held, bytes, true);
			return;
		}
		// Nobody reads the result of a one-way call, so a burst never waits for call permits.
		const waiter = ctx[CALL_ONE_WAY] ? null : Promise.withResolvers();
		if (!queueDocWork(ctx.ws, {
			mount: access, mountId, bytes, limit: rec.maxUpdateBytes,
			// The document can be erased while the edit waits.
			apply: (part, alone) => rec.generations.get(name) !== access.generation || _applyDocEdit(ctx, rec, name, mountId, held, part, alone),
			settle(error) {
				if (waiter) error === null ? waiter.resolve(undefined) : waiter.reject(error);
				// A refusal was sent to the mount.
				else if (error !== null && !(error instanceof LiveError)) reportDocFailure(rec.current, error, name, 'store');
			}
		})) {
			const full = new LiveError('OVERLOADED', 'Document admission queue is full');
			_notifyDocRefusal(ctx.ws, ctx.platform, rec, name, mountId, full, true);
			throw full;
		}
		return waiter?.promise;
	}

	// Admission refused a one-way update before it ran. The mount has to hear
	// of it, or later edits build on one the server never saw. The topic
	// factory has not run either, so the mount is found by its id.
	docExport.__docUpdate[ON_CALL_REFUSED] = (ws, platform, args) => {
		const rec = _crdtDecls.get(declKey);
		const docs = rec && _crdtWsDocs.get(ws);
		if (docs) for (const held of docs.values()) {
			if (held.rec === rec && held.mounts.has(args[argCount + 1])) {
				_notifyDocRefusal(ws, platform, rec, held.name, args[argCount + 1], new LiveError('OVERLOADED', 'Too many concurrent calls'), true);
			}
		}
	};
	_docSyncArity.set(docExport.__docSync, argCount);
	_docUpdateArity.set(docExport.__docUpdate, argCount);
	docExport.__docClose = live.volatile(async (ctx, ...args) => {
		const roomArgs = args.slice(0, argCount);
		const rawMount = args[argCount];
		const mountId = _normalizeCrdtMountId(rawMount);
		if (!ctx.ws) return;
		const admissions = _crdtAdmissions.get(ctx.ws);
		if (admissions) for (const entry of admissions) {
			if (entry.config === cfg && entry.mountId === mountId && entry.tenantId === (ctx.tenantId ?? null)
				&& isDeepStrictEqual(entry.args, roomArgs)) entry.closed = true;
		}
		const rec = _crdtDecls.get(declKey);
		if (!rec) return;
		const name = resolveName(ctx, roomArgs);
		const docs = _crdtWsDocs.get(ctx.ws);
		const key = rec.key + '\u0000' + name;
		_clearMountSyncSnapshot(ctx.ws, key, mountId);
		const pending = _crdtPendingSyncs.get(ctx.ws)?.get(key)?.get(mountId);
		if (pending) { pending.version++; pending.current = 0; }
		const held = docs ? docs.get(key) : undefined;
		if (!held) {
			if (pending && !_hasCrdtSyncOwner(ctx.ws, key, _crdtCurrentConfigs.get(declKey))) _unsubscribeCrdtTopic(ctx, rec, name);
			return;
		}
		// What the page sent before it closed the view is decided first.
		const deciding = _docEditsDecided(ctx, rec, name, held, mountId);
		if (!deciding && !docWorkWaits(ctx.ws)) return letGo();
		const closed = (async () => {
			await deciding;
			const endTurn = docWorkWaits(ctx.ws) ? await docTurn(ctx.ws) : null;
			if (docs.get(key) === held) letGo();
			endTurn?.();
		})();
		held.closing = Promise.allSettled([held.closing, closed]);
		await closed;

		function letGo() {
			held.mounts.delete(mountId);
			held.refused?.delete(mountId);
			held.early?.delete(mountId);
			held.deciding?.delete(mountId);
			held.guarding?.delete(mountId);
			// Other stores on this connection still mount the document: keep the
			// subscription, the authorization, and the reference.
			if (held.mounts.size > 0) return;
			const started = monotonicNow();
			_crdtRelease(rec, ctx.ws, name);
			noteDocWork(ctx.ws, started);
			if (!_hasCrdtSyncOwner(ctx.ws, key, _crdtCurrentConfigs.get(declKey))) _unsubscribeCrdtTopic(ctx, rec, name);
		}
	});

	return docExport;
}
