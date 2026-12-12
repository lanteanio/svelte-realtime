// @ts-check
import { isDeepStrictEqual } from 'node:util';
import { live } from '../server.js';
import { _acceptsIngressRpcBinding, _executeIngressRpc } from './dispatch.js';
import { registry } from './state.js';
import { _validPathRe } from './validate.js';
import { wallEpoch } from '../shared/runtime.js';
import { cancelDocAdmissions, readCanonical, reportDocFailure, serializeDoc, stageDocWrite, validateLoadedDoc } from './doc-admission.js';
import { LiveError } from './live-error.js';
import { reportDeploymentFault } from './deployment-error.js';
import { _beginGuardedSubscribe, _endGuardedSubscribe, _cancelGuardedSubscribe, _undoUnguardedSubscribe, _forgetGuardedTopic } from './subscribe-gate.js';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _subscribeTracked, trackedUnsubscribe } from './membership.js';
import { _resolveSurfaceTopic, _stripTenantTopic, _validateScope, _isTenancyEnabled, _assertLogicalSharedTopic, _SHARED_TOPIC_NS, _TENANT_TOPIC_NS } from './tenant.js';
import { _getAuthenticatedId } from './identity.js';
import { _IS_DEV } from './env.js';
import { _platformPublish, UNSEQUENCED } from './publish-helpers.js';
import { _platformSource } from './ctx.js';
import { adapterPackage, getPlatformCapabilities, hasPlatformCapability } from './platform-contract.js';
import { DEFAULT_DOC_FRAME_BYTES, DEFAULT_DOC_UPDATE_BYTES, DOC_REFUSAL_EVENT, DOC_REFUSAL_TOPIC, isDocRefusal } from '../shared/doc-refusal.js';

// Seam: the shared topic-fn resolver (_callTopicFn) stays in server.js (used by
// several live.* families); crdt registration reaches it through this, set at init.
let _callTopicFn;
export function installCrdt(seams) {
	_callTopicFn = seams.callTopicFn;
}

/** @type {{ createCrdtAuthority: Function, normalizeCrdtAccess: Function, createCrdtWireCodec: Function, CRDT_TOPIC_PREFIX: string, documentBudget?: boolean, CrdtAuthorityError?: typeof Error } | null} */
let _crdtRuntime = null;
/** @type {Promise<any> | null} */
let _crdtRuntimePromise = null;

// Runtime-assembled specifiers with @vite-ignore, for the same reason as the
// smooth loader: a bundler must not pre-resolve them, and node resolves the
// subpaths natively server-side.
const _CRDT_REPLICA_SPECIFIER = adapterPackage + '/plugins/crdt/replica';
const _CRDT_CODEC_SPECIFIER = adapterPackage + '/plugins/crdt';

// Only generated document update handlers can receive this ingress kind.
const _docUpdateArity = new WeakMap();
const _docSyncArity = new WeakMap();
const _ingressCodecs = new WeakSet();
const _emptyBytes = new Uint8Array(0);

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
			import(/* @vite-ignore */ _CRDT_CODEC_SPECIFIER)
		]).then(
			([replica, codec]) => {
				const mod = {
					createCrdtAuthority: replica.createCrdtAuthority,
					normalizeCrdtAccess: replica.normalizeCrdtAccess,
					createCrdtWireCodec: codec.createCrdtWireCodec,
					CRDT_TOPIC_PREFIX: codec.CRDT_TOPIC_PREFIX,
					documentBudget: replica.features?.documentBudget === true,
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
			'INTERNAL',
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
 * @type {Map<string, { key: string, authority: any, codec: any, prefix: string, platform: any, current: any, generations: Map<string, { refs: number }>, admissions: Map<string, any>, committing: Set<string>, refreshQueued: Set<string>, accessByWs: WeakMap<any, CrdtAccessMap> }>}
 */
export const _crdtDecls = new Map();

/**
 * Per-socket acquired documents, for the close drain: ws -> Map of
 * `declKey\u0000topicName` -> { rec, name }. WeakMap so a vanished socket
 * never anchors the bookkeeping.
 * `mounts` is the set of live mount ids (several client stores on one
 * connection can resolve to one document); the slot holds exactly one
 * authority reference and one subscription until the LAST mount closes.
 * @type {WeakMap<any, Map<string, { rec: any, name: string, generation: { refs: number }, mounts: Set<number> }>>}
 */
const _crdtWsDocs = new WeakMap();
/** @typedef {{ count: number, current: number, version: number, config: any }} CrdtSyncReservation */
/** @type {WeakMap<any, Map<string, Map<number, CrdtSyncReservation>>>} */
let _crdtPendingSyncs = new WeakMap();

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

/**
 * Sockets whose close path has already run - the same ghost guard as smooth:
 * the sync handler awaits (guard, runtime load, replica load, subscribe), so
 * a socket can close mid-handler; re-checking here prevents acquiring a
 * reference no close can ever release.
 */
export const _crdtClosedWs = new WeakSet();

/** Current declarations by replica key, snapshotted with HMR registration state. */
export const _crdtCurrentConfigs = new Map();

const CLUSTER_DOCUMENT_LIMIT = 'Clustered maxDocumentBytes requires admissionStore';

/** @param {any} cfg */
function _localAdmissionOnly(cfg) {
	return (cfg.explicitDocumentLimit || cfg.validate) && !cfg.admissionStore;
}

/** @param {any} cfg @param {any} platform */
function _assertClusterMount(cfg, platform) {
	if (platform?.crdt && _localAdmissionOnly(cfg)) {
		throw new LiveError('UNAVAILABLE', cfg.explicitDocumentLimit ? CLUSTER_DOCUMENT_LIMIT : 'Clustered document validation requires admissionStore');
	}
}

/** The relay is shared across declarations. A coordinator registered by a
 * different document must leave local-only replicas alone.
 * @param {string} key @param {string} topic */
function _clusterRecord(key, topic) {
	const rec = _crdtDecls.get(key);
	if (!rec?.authority?.has(topic) || _localAdmissionOnly(rec.current)) return;
	const current = _crdtCurrentConfigs.get(key);
	if (current && _localAdmissionOnly(current)) return;
	return rec;
}

/** Check declarations already loaded at startup. Lazy declarations also check on sync.
 * @param {any} platform */
export function _assertCrdtAdmission(platform) {
	if (!platform.crdt) return;
	for (const cfg of _crdtCurrentConfigs.values()) {
		if (cfg.explicitDocumentLimit && !cfg.admissionStore) throw new TypeError(CLUSTER_DOCUMENT_LIMIT);
	}
}

/** @type {Map<string, { key: string, count: number }>} */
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
		for (const name of rec.admissions?.keys() ?? []) cancelDocAdmissions(rec, name);
		if (rec.authority) {
			try { rec.authority.destroy(); } catch { /* test teardown */ }
		}
	}
	_crdtDecls.clear();
	_crdtLoadingTopics.clear();
	_crdtCurrentConfigs.clear();
	_crdtPendingSyncs = new WeakMap();
	_crdtAdmissions = new WeakMap();
}

function releaseGeneration(rec, name, generation) {
	if (--generation.refs === 0 && rec.generations.get(name) === generation) rec.generations.delete(name);
}

/** Release one socket's reference on one document and forget its access record. */
function _crdtRelease(rec, ws, name) {
	const docs = _crdtWsDocs.get(ws);
	const held = docs?.get(rec.key + '\u0000' + name);
	if (docs) docs.delete(rec.key + '\u0000' + name);
	const acc = rec.accessByWs.get(ws);
	if (acc) acc.delete(name);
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
 * `persist` store. Connected editors observe the document as unloaded; their
 * local replicas die with their sessions.
 *
 * Returns the number of replicas dropped. Missing or failed drop methods
 * reject after all named replicas are attempted, so an incomplete cascade
 * cannot be reported as a completed erasure.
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
 * @returns {number}
 */
export function _purgeCrdtDocs(names, holders) {
	let count = 0;
	let failed = false;
	/** @type {Set<string>} */
	const present = new Set();
	for (const [declKey, rec] of _crdtDecls) {
		if (!rec.authority) continue;
		for (const name of names) {
			const key = declKey + '\0' + name;
			present.add(key);
			if (holders && !holders.scoped) holders.known.add(key);
			if (holders && holders.scoped && !holders.known.has(key)) continue;
			if (holders && (holders.done.has(key) || holders.never.has(key))) continue;
			if (typeof rec.authority.drop !== 'function') {
				failed = true;
				holders?.never.add(key);
				continue;
			}
			// A document joined again after erasure starts from what the
			// durable store holds then, with no merge left over from before.
			if (rec.mergePending) rec.mergePending.delete(name);
			try {
				cancelDocAdmissions(rec, name);
				// An issued storage operation cannot be recalled. Do not claim
				// erasure until the caller can retry after it has settled.
				if (rec.committing?.has(name)) throw new Error('Document commit in progress');
				rec.generations?.delete(name);
				if (rec.authority.drop(name)) count++;
				holders?.done.add(key);
				holders?.failed.delete(key);
			} catch {
				failed = true;
				holders?.failed.add(key);
			}
		}
	}
	if (holders) {
		for (const key of holders.failed) {
			if (present.has(key)) continue;
			holders.failed.delete(key);
			holders.never.add(key);
		}
		holders.scoped = true;
	}
	if (failed || (holders && (holders.never.size > 0 || holders.failed.size > 0))) throw new Error('Some loaded document replicas could not be erased');
	return count;
}

/**
 * Close-path drain: release every document reference a closing socket holds.
 * The adapter clears the socket's topic subscriptions itself; this returns
 * the replica references so empty documents persist-on-empty and unload.
 * @param {any} ws
 */
export function _drainCrdtOnClose(ws) {
	_crdtAdmissions.delete(ws);
	_crdtPendingSyncs.delete(ws);
	const docs = _crdtWsDocs.get(ws);
	if (!docs || docs.size === 0) return;
	const entries = [...docs.values()];
	docs.clear();
	for (const { rec, name, generation } of entries) {
		const acc = rec.accessByWs.get(ws);
		if (acc) acc.delete(name);
		if (rec.generations.get(name) === generation) {
			releaseGeneration(rec, name, generation);
			rec.authority.release(name);
		}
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

/** @param {Uint8Array} a @param {Uint8Array} b */
function _sameBytes(a, b) {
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
		hasTopic: (declKey, topic) => !!_clusterRecord(declKey, topic),
		onUpdate: (declKey, topic, bytes) => {
			const rec = _clusterRecord(declKey, topic);
			if (!rec) return;
			if (rec.current.admissionStore) return _requestCanonical(rec, topic);
			const out = rec.authority.applyUpdate(topic, bytes, { source: 'cluster' });
			if (out) _publishUpdate(rec, topic, out, undefined);
		},
		onSyncRequest: (declKey, topic, sv, fromInstance) => {
			const rec = _clusterRecord(declKey, topic);
			if (!rec) return;
			const typed = sv instanceof Uint8Array;
			const diff = rec.authority.diff(topic, typed || Array.isArray(sv) ? sv : null);
			if (diff && diff.length > 0 && typeof crdt.sendSyncReply === 'function') {
				crdt.sendSyncReply(declKey, topic, _clusterBytes(crdt, diff, typed), fromInstance);
			}
		},
		onSyncReply: (declKey, topic, bytes) => {
			const rec = _clusterRecord(declKey, topic);
			if (!rec) return;
			// A reply answers the state vector sent at cold load, so it often
			// repeats what relayed updates or an earlier reply already brought.
			if (rec.current.admissionStore) return _requestCanonical(rec, topic);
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
	if (rec.documentBudget) {
		const admitted = rec.authority.admitUpdate(topic, bytes, { source: 'cluster' });
		if (!admitted.ok && persisting) {
			throw _docRefusalError(admitted.code, admitted.limit, admitted.actual);
		}
		if (!admitted.applied) return null;
	} else if (!rec.authority.applyUpdate(topic, bytes, { source: 'cluster' })) return null;
	const after = rec.authority.diff(topic, sv);
	if (after === null || (before !== null && _sameBytes(before, after))) return null;
	_publishUpdate(rec, topic, after, undefined);
	return after;
}

async function _refreshCanonical(rec, name, signal) {
	const cfg = rec.current;
	const snapshot = await readCanonical(rec, cfg, name, signal);
	if (signal.aborted || rec.current !== cfg || !rec.authority.has(name)) throw new LiveError('UNAVAILABLE', 'Document was released');
	if (snapshot) _mergeAndFanOut(rec, name, snapshot, true);
}

function _requestCanonical(rec, name) {
	// Coalesce a burst while still allowing a second read if a relay
	// arrives after the first read has already started.
	if (rec.refreshQueued.has(name)) return;
	rec.refreshQueued.add(name);
	return serializeDoc(rec, name, signal => {
		rec.refreshQueued.delete(name);
		return _refreshCanonical(rec, name, signal);
	}).catch(error => {
		rec.refreshQueued.delete(name);
		reportDocFailure(rec.current, error, name, 'load');
	});
}

const NEVER_ABORTED = new AbortController().signal;
const DEFAULT_MAX_DOCUMENT_BYTES = 1048576;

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
	if (code === 'MALFORMED_UPDATE') return new LiveError('MALFORMED_UPDATE', 'Document update is malformed');
	return new LiveError('UNAVAILABLE', 'Document is unavailable');
}

/**
 * Reliable one-way updates have no RPC reply. Notify the originating mount
 * out of band so it can discard the refused replica. RPC callers still
 * receive the same typed error through normal dispatch.
 * @param {any} ctx @param {any} rec @param {string} name
 * @param {unknown} mountId @param {LiveError} error
 */
function _refuseDocUpdate(ctx, rec, name, mountId, error) {
	if (typeof mountId === 'number' && (mountId >>> 0) === mountId &&
		_crdtWsDocs.get(ctx.ws)?.get(rec.key + '\u0000' + name)?.mounts.has(mountId)) {
		try {
			ctx.platform.send(ctx.ws, DOC_REFUSAL_TOPIC, DOC_REFUSAL_EVENT, {
				topic: name, mountId, code: error.code, message: error.message, params: /** @type {any} */ (error).params
			});
		} catch { /* an unavailable connection still gets the typed RPC refusal */ }
	}
	throw error;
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

export function _crdtRegister(kind, config) {
	const label = 'live.' + kind + '()';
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
	if (config.validate !== undefined && (typeof config.validate !== 'function' || config.validate.constructor?.name === 'AsyncFunction')) {
		throw new TypeError(label + ' validate must be a synchronous function');
	}
	if (config.admissionStore !== undefined && (config.persist || typeof config.admissionStore?.load !== 'function' ||
		typeof config.admissionStore?.compareAndSet !== 'function')) {
		throw new TypeError(label + ' admissionStore requires load and compareAndSet instead of persist');
	}
	const requiresDocumentBudget = !!config.validate || !!config.admissionStore || config.maxUpdateBytes !== undefined || config.maxDocumentBytes !== undefined;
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
		guard,
		validate: config.validate,
		explicitDocumentLimit: config.maxDocumentBytes !== undefined,
		maxDocumentBytes,
		maxUpdateBytes,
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
		if (requiresDocumentBudget && !rt.documentBudget) {
			throw reportDeploymentFault('crdt-document-budget', new LiveError(
				'INTERNAL',
				label + ' byte limits require an adapter CRDT authority with features.documentBudget'
			));
		}
		let rec = _crdtDecls.get(declKey);
		if (rec === undefined) {
			rec = {
				key: declKey,
				authority: null,
				codec: _docWireCodec(rt.createCrdtWireCodec()),
				prefix: rt.CRDT_TOPIC_PREFIX,
				platform: null,
				caps: getPlatformCapabilities(null),
				current: cfg,
				maxUpdateBytes,
				documentBudget: rt.documentBudget === true,
				accessByWs: new WeakMap(),
				// Topics whose persist lease this instance newly took and whose
				// stored snapshot it has not merged into a successful write yet.
				createAuthority: rt.createCrdtAuthority,
				limits: { maxUpdateBytes, maxDocumentBytes, gc: cfg.gc },
				refusal: _docRefusalError,
				generations: new Map(),
				committing: new Set(),
				admissions: new Map(),
				refreshQueued: new Set(),
				mergePending: new Set()
			};
			// The authority reads its hooks and knobs through `rec.current`,
			// so an HMR re-attach updates behavior without rebuilding the
			// replicas (which hold edits that exist nowhere else yet).
			rec.authority = rt.createCrdtAuthority({
				persist: {
					load: (topic, info) => {
						const p = rec.current.persist;
						if (!p || typeof p.load !== 'function') return null;
						const current = rec.current;
						const data = p.load(topic, info);
						return current.validate ? Promise.resolve(data).then(bytes => validateLoadedDoc(rec, current, topic, bytes)) : data;
					},
					store: async (topic, bytes, options) => {
						const p = rec.current.persist;
						if (!p || typeof p.store !== 'function') return;
						// Clustered: gate the write behind a per-topic persist
						// lease so exactly one instance writes a topic's
						// snapshot - no divergent-snapshot clobber. Acquiring
						// throws on a Redis error (the authority then retries) and
						// declines when another instance is the writer (skip;
						// that instance persists the converged state). Single
						// instance (no platform.crdt): always write.
						const crdt = rec.platform && rec.platform.crdt;
						if (crdt && _localAdmissionOnly(rec.current)) return false;
						const detailed = crdt && typeof crdt.acquirePersistDetailed === 'function';
						if (crdt && (detailed || typeof crdt.acquirePersist === 'function')) {
							let mayWrite;
							if (detailed) {
								const lease = await crdt.acquirePersistDetailed(topic);
								mayWrite = !!(lease && lease.acquired);
								// The coordinator reports a new lease as fresh
								// once; the flag stays here until a write lands.
								if (mayWrite && lease.fresh) rec.mergePending.add(topic);
							} else {
								mayWrite = await crdt.acquirePersist(topic);
							}
							// Decline (not fail): the lease holder writes the
							// converged state. Returning false keeps the topic
							// dirty so this instance re-probes the lease and
							// takes over if the holder dies, without pinning the
							// replica or surfacing a spurious error.
							if (!mayWrite) return false;
							const signal = options && options.signal ? options.signal : NEVER_ABORTED;
							// The bytes were captured before the lease round
							// trip. An erasure or teardown in the meantime
							// aborted this write: never persist what it erased.
							if (signal.aborted) return false;
							if (rec.mergePending.has(topic) && typeof p.load === 'function') {
								// The previous writer may have stored an edit this
								// replica never received (its relay was lost).
								// Merge the stored snapshot before replacing it,
								// and pass what it adds to local subscribers and
								// peers so every replica converges on it.
								// A failed read blocks the write rather than skipping
								// the merge: writing unmerged would replace the very
								// edit the merge exists to keep. The authority retries
								// the store; the error names the read that failed.
								let stored;
								try {
									stored = await p.load(topic, { signal });
								} catch (err) {
									throw new Error('Could not load the stored snapshot of "' + topic + '" to merge it before the first write of a new persist lease', { cause: err });
								}
								if (signal.aborted) return false;
								if (stored && stored.length > 0 && rec.authority.has(topic)) {
									const added = _mergeAndFanOut(rec, topic, stored, true);
									if (added && typeof crdt.relayUpdate === 'function') crdt.relayUpdate(rec.key, topic, _clusterBytes(crdt, added));
								}
							}
							// Edits and peer state merged while waiting are part
							// of the replica now, so the write takes its current
							// full state rather than the older capture.
							const current = rec.authority.diff(topic, null);
							if (current === null) return false;
							const result = await p.store(topic, current);
							if (result !== false) rec.mergePending.delete(topic);
							return result;
						}
						return p.store(topic, bytes);
					}
				},
				debounceWait: cfg.debounceWait,
				debounceMaxWait: cfg.debounceMaxWait,
				snapshotEvery: cfg.snapshotEvery,
				persistOnEmpty: cfg.persistOnEmpty,
				gc: cfg.gc,
				...(rec.documentBudget ? { maxDocumentBytes, maxUpdateBytes } : {}),
				onError: (err, info) => {
					const handler = rec.current.onError;
					// Observe the original failure before the application can mutate info.
					emitRuntimeFailure({
						component: 'server.crdt', event: 'doc.persist.failed', severity: 'error',
						message: realtimeErrorMessage(REALTIME_ERROR_IDS.DOC_PERSIST, ' check the persistence hooks.'),
						attributes: { op: info.op === 'load' ? 'load' : 'store' }
					}, { error: err, topic: info.topic });
					if (typeof handler === 'function') {
						try { handler(err, info); } catch { /* the host's handler must not break the schedule */ }
					}
				}
			});
			_crdtDecls.set(declKey, rec);
		} else {
			// Re-attach (HMR or duplicate declaration): adopt the edited
			// hooks/knobs that route through `current`. Schedule-shape knobs
			// were captured at authority creation and keep their old values
			// until restart - documented, and far cheaper than migrating
			// live replicas.
			if ((rec.current.validate || cfg.validate || rec.current.admissionStore || cfg.admissionStore || rec.current.explicitDocumentLimit || cfg.explicitDocumentLimit) &&
				(rec.current.validate !== cfg.validate || rec.current.admissionStore !== cfg.admissionStore ||
				 rec.limits.maxDocumentBytes !== maxDocumentBytes || rec.maxUpdateBytes !== maxUpdateBytes || rec.limits.gc !== cfg.gc)) {
				throw new LiveError('UNAVAILABLE', 'Restart workers to change document admission policy');
			}
			rec.current = cfg;
		}
		return rec;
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
		const ws = ctx.ws;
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
			if (guard) {
				access = rt.normalizeCrdtAccess(await guard(ctx, ...roomArgs));
			} else {
				if (!warnedNoGuard && process.env.NODE_ENV === 'production') {
					warnedNoGuard = true;
					console.warn('[svelte-realtime] ' + label + ' has no guard: every connection can read AND write this document. Add a guard returning {read, write} to scope access.\n  See: https://svti.me/doc');
				}
				access = { read: true, write: true, comment: true };
			}
		} catch (error) {
			observeSyncRefusal(ctx);
			throw error;
		} finally {
			admissions?.delete(admission);
			if (admissions?.size === 0 && _crdtAdmissions.get(ws) === admissions) _crdtAdmissions.delete(ws);
		}
		if (!access.read) {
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
		_assertClusterMount(cfg, ctx.platform);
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
		const heldAtStart = docs?.get(wsKey);
		if (heldAtStart && rec.generations.get(name) !== heldAtStart.generation) {
			throw new LiveError('UNAVAILABLE', 'Reopen the document after erasure');
		}
		const alreadyHeld = !!heldAtStart;
		const wireTopic = rec.prefix + name;
		function assertCurrent() {
			_assertClusterMount(cfg, ctx.platform);
			_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
			if (rec.generations.get(name) === generation && _crdtCurrentConfigs.get(declKey) === cfg && _crdtDecls.get(declKey) === rec
				&& (!claim || claim.valid()) && (!alreadyHeld || _crdtWsDocs.get(ctx.ws)?.get(wsKey) === heldAtStart)) return;
			throw new LiveError('UNAVAILABLE', 'Document declaration changed; retry sync');
		}
		let acquired = false;
		const claim = ctx.ws ? _claimCrdtSync(ctx.ws, wsKey, mountId, cfg) : null;
		const generation = rec.generations.get(name) ?? { refs: 0 };
		generation.refs++;
		rec.generations.set(name, generation);
		try {
			if (!alreadyHeld) {
				// The adapter only exposes loaded replicas through has(). Hold
				// the name across acquire until the load succeeds or fails.
				let loading = _crdtLoadingTopics.get(name);
				if (!loading) {
					loading = { key: declKey, count: 0 };
					_crdtLoadingTopics.set(name, loading);
				}
				loading.count++;
				try {
					await rec.authority.acquire(name);
					acquired = true;
				} catch (err) {
					if (cfg.validate && err instanceof LiveError) throw err;
					if (rt.CrdtAuthorityError && err instanceof rt.CrdtAuthorityError) {
						const refusal = /** @type {any} */ (err);
						if (isDocRefusal(refusal.code)) throw _docRefusalError(refusal.code, refusal.limit, refusal.actual);
					}
					throw new Error('Document load failed', { cause: err });
				} finally {
					if (--loading.count === 0 && _crdtLoadingTopics.get(name) === loading) _crdtLoadingTopics.delete(name);
				}
			}
			assertCurrent();
			if (cfg.admissionStore) {
				if (ctx.platform?.crdt) _ensureCrdtCluster(ctx.platform.crdt);
				await serializeDoc(rec, name, signal => _refreshCanonical(rec, name, signal));
				assertCurrent();
			}
			// Walk-visible membership for the reserved wire topic, same as smooth:
			// reserved-prefix topics never ride the client's own subscribe frames.
			if (ctx.ws && ctx.platform && caps.subscribe) {
				// A tenant-scoped (or shared under tenancy) document topic must pass the hooks from realtime().
				const tenantGuard = (ctx.tenantId || (_isTenancyEnabled() && isShared)) ? _beginGuardedSubscribe(ctx.ws, wireTopic) : null;
				let denial;
				try {
					denial = await ctx.platform.subscribe(ctx.ws, wireTopic);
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
						denial === 'UNAUTHENTICATED' ? 'UNAUTHENTICATED' : 'FORBIDDEN',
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
			if (guard) {
				try {
					access = rt.normalizeCrdtAccess(await guard(ctx, ...roomArgs));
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
			// Liveness re-check after the awaits: if the socket closed while the
			// guard / load / subscribe was pending, its close drain already ran
			// and acquiring now would leak a reference no close can release.
			if (ctx.ws && _crdtClosedWs.has(ctx.ws)) {
				throw new LiveError('CONNECTION_CLOSED', 'WebSocket closed during document sync');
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
				} else {
					// One slot per (connection, document), counting MOUNTS:
					// several client stores on one connection can resolve to the
					// same document, and one store's close must not sever the
					// others' subscription or authorization.
					generation.refs++;
					m.set(wsKey, { rec, name, generation, mounts: new Set([mountId]) });
					acquired = false;
				}
				// A sync record proves this socket mounted this document. Writes
				// also re-evaluate the current guard before changing the authority.
				let acc = rec.accessByWs.get(ctx.ws);
				if (!acc) {
					acc = new Map();
					rec.accessByWs.set(ctx.ws, acc);
				}
				if (!(cfg.validate || cfg.admissionStore) || !access.write || !acc.get(name)) {
					acc.set(name, { permissionVersion: 0, generation });
				}
			}
			const diff = rec.authority.diff(name, Array.isArray(stateVector) ? stateVector : null);
			const sv = rec.authority.stateVector(name);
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
					_crdtSync.requestSync(rec.key, name, _clusterBytes(_crdtSync, sv ?? _emptyBytes));
				}
			}
			const frameBytes = caps.maxPayloadLength ? ctx.platform.maxPayloadLength : undefined;
			// Direct callers return the exchange; finally releases their temporary reference.
			return {
				topic: name,
				access,
				maxUpdateBytes: rec.maxUpdateBytes,
				maxFrameBytes: Number.isSafeInteger(frameBytes) && frameBytes > 0 ? frameBytes : DEFAULT_DOC_FRAME_BYTES,
				t: wallEpoch(),
				diff: diff === null ? [] : _jsonBytes(diff),
				sv: sv === null ? [] : _jsonBytes(sv)
			};
		} finally {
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

	docExport.__docUpdate = live.volatile(async (ctx, ...args) => {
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
		if (!acc || !access || rec.generations.get(name) !== access.generation) return;
		const mounts = bytes instanceof Uint8Array || mountId !== undefined ? _crdtWsDocs.get(ctx.ws)?.get(declKey + '\u0000' + name)?.mounts : null;
		if (bytes instanceof Uint8Array && !mounts?.has(mountId)) return;
		const current = _crdtCurrentConfigs.get(declKey);
		if (!current) return;
		if (rec.current !== current && (current.validate || current.admissionStore || rec.current.validate || rec.current.admissionStore ||
			((current.explicitDocumentLimit || rec.current.explicitDocumentLimit) &&
			 (current.maxDocumentBytes !== rec.limits.maxDocumentBytes || current.maxUpdateBytes !== rec.maxUpdateBytes)))) {
			_refuseDocUpdate(ctx, rec, name, mountId, new LiveError('UNAVAILABLE', 'Resync after document policy changes'));
		}
		const permissionVersion = access.permissionVersion;
		if (current.validate || current.admissionStore) {
			if (mountId !== undefined && !mounts?.has(mountId)) return;
			const active = () => rec.generations.get(name) === access.generation && rec.authority.has(name) && !ctx.abortSignal?.aborted && !_crdtClosedWs.has(ctx.ws) &&
				_crdtDecls.get(declKey) === rec && _crdtCurrentConfigs.get(declKey) === current && rec.current === current &&
				acc.get(name) === access && permissionVersion === access.permissionVersion && (!mounts || mounts.has(mountId));
			if (!active()) return;
			if (bytes.length > rec.maxUpdateBytes) {
				_refuseDocUpdate(ctx, rec, name, mountId, _docRefusalError('UPDATE_TOO_LARGE', rec.maxUpdateBytes, bytes.length));
			}
			const input = bytes instanceof Uint8Array ? new Uint8Array(bytes) : bytes.slice();
			try {
				await serializeDoc(rec, name, async signal => {
					if (!active()) return;
					const observation = acc.observationVersion || 0;
					const assertCurrent = () => {
						if (signal.aborted || !active() || observation !== (acc.observationVersion || 0)) {
							throw new LiveError('UNAVAILABLE', 'Document admission changed');
						}
						_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
					};
					if (current.guard) {
						const permission = _crdtRuntime.normalizeCrdtAccess(await current.guard(ctx, ...roomArgs));
						assertCurrent();
						if (!permission.read || !permission.write) {
							throw new LiveError('FORBIDDEN', 'Document write denied');
						}
					}
					assertCurrent();
					const coordinator = ctx.platform?.crdt;
					if (coordinator && !current.admissionStore) throw new LiveError('UNAVAILABLE', 'Clustered document validation requires admissionStore');
					const changed = await stageDocWrite(rec, current, name, input, ctx, signal, assertCurrent,
						snapshot => _mergeAndFanOut(rec, name, snapshot, true));
					if (!changed || signal.aborted) return;
					if (current.admissionStore) {
						// Only announce a confirmed commit. Readers consult the shared
						// store, including on their next sync after a missed relay.
						if (coordinator?.relayUpdate) {
							try { coordinator.relayUpdate(rec.key, name, _clusterBytes(coordinator, Uint8Array.from(input))); }
							catch (error) { reportDocFailure(current, error, name, 'store'); }
						}
						return;
					}
					assertCurrent();
					const admitted = rec.authority.admitUpdate(name, input, { source: 'client' });
					if (!admitted.ok) throw _docRefusalError(admitted.code, admitted.limit, admitted.actual);
					if (admitted.applied) _publishUpdate(rec, name, admitted.bytes, ctx.ws);
				});
			} catch (error) {
				if (!(error instanceof LiveError)) reportDocFailure(current, error, name, 'validate');
				if (active()) _refuseDocUpdate(ctx, rec, name, mountId, error instanceof LiveError ? error :
					new LiveError('INTERNAL', 'Document admission failed'));
			}
			return;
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
				throw error;
			}
			if (rec.generations.get(name) !== access.generation || signal?.aborted || _crdtClosedWs.has(ctx.ws) || _crdtDecls.get(declKey) !== rec || _crdtCurrentConfigs.get(declKey) !== current
				|| acc.get(name) !== access || access.permissionVersion !== permissionVersion || (mounts && !mounts.has(mountId))) return;
			if (!allowed) {
				// A newer refusal invalidates older permission checks still waiting.
				access.permissionVersion++;
				return;
			}
			if ((acc.observationVersion || 0) === observationVersion) break;
		}
		// A coordinator may have appeared since sync or during an async guard.
		if (current.explicitDocumentLimit && ctx.platform?.crdt) {
			_refuseDocUpdate(ctx, rec, name, mountId, new LiveError('UNAVAILABLE', CLUSTER_DOCUMENT_LIMIT));
		}
		// Apply + fan-out is one synchronous unit from here (no awaits): an
		// update arriving in the next task sees this one's applied state.
		_assertCrdtLiteralTopic(declKey, name, ctx.tenantId);
		if (bytes.length > rec.maxUpdateBytes) {
			_refuseDocUpdate(ctx, rec, name, mountId, _docRefusalError('UPDATE_TOO_LARGE', rec.maxUpdateBytes, bytes.length));
		}
		let out;
		if (rec.documentBudget) {
			const admitted = rec.authority.admitUpdate(name, bytes, { source: 'client' });
			if (!admitted.ok && isDocRefusal(admitted.code)) {
				_refuseDocUpdate(ctx, rec, name, mountId, _docRefusalError(admitted.code, admitted.limit, admitted.actual));
			}
			if (!admitted.applied) return;
			out = admitted.bytes;
		} else {
			out = rec.authority.applyUpdate(name, bytes);
			if (out === null) return; // A legacy authority cannot classify its refusal.
		}
		if (rec.platform !== ctx.platform) {
			rec.platform = ctx.platform;
			rec.caps = getPlatformCapabilities(_platformSource(ctx));
		}
		_publishUpdate(rec, name, out, ctx.ws);
		// Clustered: relay the applied bytes so every other instance's replica
		// converges and its local subscribers see the edit. Only client-
		// originated updates relay (the inbound relay handler never re-relays),
		// so there is no loop; peers echo-suppress our own instance id.
		const crdt = ctx.platform && ctx.platform.crdt;
		if (crdt && typeof crdt.relayUpdate === 'function') {
			crdt.relayUpdate(rec.key, name, _clusterBytes(crdt, out));
		}
	});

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
		const pending = _crdtPendingSyncs.get(ctx.ws)?.get(key)?.get(mountId);
		if (pending) { pending.version++; pending.current = 0; }
		const held = docs ? docs.get(key) : undefined;
		if (!held) {
			if (pending && !_hasCrdtSyncOwner(ctx.ws, key, _crdtCurrentConfigs.get(declKey))) _unsubscribeCrdtTopic(ctx, rec, name);
			return;
		}
		held.mounts.delete(mountId);
		// Other stores on this connection still mount the document: keep the
		// subscription, the authorization, and the reference.
		if (held.mounts.size > 0) return;
		_crdtRelease(rec, ctx.ws, name);
		if (!_hasCrdtSyncOwner(ctx.ws, key, _crdtCurrentConfigs.get(declKey))) _unsubscribeCrdtTopic(ctx, rec, name);
	});

	return docExport;
}
