// @ts-check
import { workerData } from 'node:worker_threads';
import { REALTIME_ERROR_IDS, realtimeErrorMessage } from '../error-registry.js';
import { state, aggregateRegistry, _aggregateByTopic } from './state.js';
import { LiveError } from './live-error.js';

const MAX_SEQUENCE = (1n << 128n) - 1n;
/** @type {any} */
let configured = null;
/** @type {any} */
let original = null;

const multiWorker = Number.isInteger(workerData?.totalWorkers) && workerData.totalWorkers > 1;
let clusterCoordinator = false;
let forgetClusterActive = false;
const inspectedPlatforms = new WeakSet();
let localWarningIssued = false;

function clustered() {
	return multiWorker || clusterCoordinator || forgetClusterActive || !!state.bus || !!state.cronLeader || !!state.alarmLeader;
}

/** @param {any} platform */
function hasCoordinator(platform) {
	return typeof platform?.smooth?.acquireOwner === 'function' ||
		typeof platform?.crdt?.relayUpdate === 'function' || typeof platform?.topicBroadcast?.broadcast === 'function';
}

/** Sample topology at admission, including a platform supplied only to configureForget.
 * @param {any} [platform] */
export function _isForgetCluster(platform) {
	return clustered() || hasCoordinator(platform);
}

/** A fixed erasure roster also implies shared aggregate generations.
 * @param {boolean} active */
export function _setForgetClusterActive(active) {
	if (active === forgetClusterActive) return;
	if (active) _requireClusterGenerationStore();
	forgetClusterActive = active;
	_refreshAggregateTopology();
}

export function _missingAggregateGenerationStore() {
	return new Error(realtimeErrorMessage(REALTIME_ERROR_IDS.AGGREGATE_GENERATION_STORE));
}

function warnLocalGeneration() {
	if (localWarningIssued || process.env.NODE_ENV !== 'production') return;
	localWarningIssued = true;
	console.warn('[svelte-realtime] Reset aggregates use worker-local generations. Configure aggregateGenerationStore before deploying multiple workers or replicas. See: docs/aggregate-generations.md');
}

function hasResetAggregate() {
	for (const entry of aggregateRegistry.values()) if (entry.forget === 'reset') return true;
	return false;
}

/** Refuse a running aggregate's transition before installing cluster configuration.
 * During startup, imports and topology may precede the store. Hold these entries closed. */
export function _requireClusterGenerationStore() {
	if (configured) return;
	for (const entry of aggregateRegistry.values()) {
		if (entry.forget === 'reset' && (state.activateDerivedCalled || entry._aggregateUsed)) throw _missingAggregateGenerationStore();
	}
}

/** Update only at deployment boundaries. Pending snapshots are fenced before later loads or folds. */
export function _refreshAggregateTopology() {
	if (configured) return;
	const required = clustered();
	for (const entry of aggregateRegistry.values()) {
		if (entry.forget !== 'reset' || !!entry._requiresGenerationStore === required) continue;
		_invalidateAggregateGeneration(entry);
		entry._hydrationPromise = null;
		entry._requiresGenerationStore = required;
		if (!required && !entry._aggregateBlocked) entry._startHydration?.();
	}
}

/** A request facade can reveal a coordinator. Only a new startup can replace it.
 * @param {any} platform @param {boolean} [startup] */
export function _captureAggregateCoordinator(platform, startup = false) {
	if (!platform || !startup && (clusterCoordinator || inspectedPlatforms.has(platform))) return;
	inspectedPlatforms.add(platform);
	const installed = hasCoordinator(platform);
	if (installed === clusterCoordinator || !installed && !startup) return;
	clusterCoordinator = installed;
	_refreshAggregateTopology();
}

/** HMR can restore a local registration after cluster configuration changed. @param {any} entry */
export function _recheckAggregateGenerationOnRestore(entry) {
	return entry.forget === 'reset' && (configured || clustered() || entry._requiresGenerationStore || entry._persistedGeneration);
}

export function _assertAggregateGenerationConfiguration() {
	if (configured || !hasResetAggregate()) return;
	if (clustered()) throw _missingAggregateGenerationStore();
	warnLocalGeneration();
}

/** Invalidate pending hydrations and wake their loaders. @param {any} entry */
export function _invalidateAggregateGeneration(entry) {
	entry._generation++;
	_invalidateAggregatePublication(entry);
}

/** Invalidate contribution callbacks without discarding retained snapshot hydration. @param {any} entry */
export function _invalidateAggregatePublication(entry) {
	entry._generationChanged?.resolve();
	/** @type {any} */
	let resolve;
	const promise = new Promise(done => { resolve = done; });
	entry._generationChanged = { promise, resolve };
}

/** @param {any} value */
export function _configureAggregateGeneration(value) {
	if (value === original) return;
	if (value === null && clustered() && hasResetAggregate()) throw _missingAggregateGenerationStore();
	if ([...aggregateRegistry.values()].some(entry => entry._aggregateUsed)) throw new Error('Configure aggregateGenerationStore before using registered aggregates');
	if (value === null) { configured = null; original = null; }
	else {
		if (!value || typeof value.namespace !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(value.namespace) ||
			['issueErasure', 'readGeneration', 'advanceGeneration'].some(name => typeof value[name] !== 'function')) {
			throw new Error('aggregateGenerationStore requires a namespace, issueErasure, readGeneration and advanceGeneration');
		}
		configured = Object.freeze({ namespace: value.namespace,
			issueErasure: value.issueErasure.bind(value),
			readGeneration: value.readGeneration.bind(value), advanceGeneration: value.advanceGeneration.bind(value) });
		original = value;
	}
	for (const entry of aggregateRegistry.values()) {
		_invalidateAggregateGeneration(entry);
		entry._hydrationPromise = null;
		_bootstrapAggregateGeneration(entry);
		entry._startHydration?.();
	}
}

/** @param {any} value @param {string} namespace @param {boolean} [positive] */
function token(value, namespace, positive = false) {
	const sequence = value?.sequence;
	if (!value || value.namespace !== namespace || typeof sequence !== 'string' ||
		!/^(0|[1-9][0-9]{0,38})$/.test(sequence) || BigInt(sequence) > MAX_SEQUENCE ||
		(positive && sequence === '0')) throw new Error('Invalid aggregate generation');
	return Object.freeze({ namespace, sequence });
}

/** Issue once at cluster admission. Every worker and retry uses the recorded token. */
export async function _issueAggregateErasure() {
	const store = configured;
	if (!store) return undefined;
	const issued = await store.issueErasure();
	if (store !== configured) throw new Error('Aggregate generation store changed during erasure issuance');
	return token(issued, store.namespace, true);
}

/** @param {any} value */
export function _readAggregateErasure(value) {
	if (!configured && value === undefined) return undefined;
	try {
		if (!configured) throw new Error();
		return token(value, configured.namespace, true);
	} catch {
		throw new LiveError('INVALID_REQUEST', 'live.forget: aggregateErasure must be a positive token issued by the configured aggregateGenerationStore');
	}
}

/** @param {any} entry */
function current(entry) { return _aggregateByTopic.get(entry.baseTopic || entry.topic) === entry; }
/** @param {any} entry @param {any} generation @param {boolean} [persisted] */
function assign(entry, generation, persisted = true) {
	const suffix = persisted ? '\0store\0' + generation.namespace + '\0' + generation.sequence : '\0local\0' + generation.sequence;
	entry._noiseGeneration = suffix;
	if (entry.windowStates) for (const holder of entry.windowStates.values()) holder._noiseGeneration = suffix;
}

/** Start the durable read before snapshots or publications can run. @param {any} entry */
export function _bootstrapAggregateGeneration(entry) {
	if (!entry._generationChanged) _invalidateAggregateGeneration(entry);
	entry._requiresGenerationStore = !configured && entry.forget === 'reset' && clustered();
	entry._aggregateBlocked = false;
	entry._persistedGeneration = null;
	entry._noiseGeneration = '';
	if (entry.windowStates) for (const holder of entry.windowStates.values()) holder._noiseGeneration = '';
	if (!configured || entry.forget !== 'reset') {
		if (entry.forget === 'reset' && !entry._requiresGenerationStore && state.activateDerivedCalled) warnLocalGeneration();
		return;
	}
	entry._aggregateBlocked = true;
	const store = configured;
	const epoch = entry._generation;
	/** @type {any} */
	const generation = entry._persistedGeneration = { store, value: null, target: null, work: null, inflight: null, bootstrap: null, error: null, discarded: false };
	generation.bootstrap = Promise.resolve().then(() => store.readGeneration(entry.baseTopic || entry.topic)).then(value => {
		const restored = token(value, store.namespace);
		if (!current(entry) || entry._generation !== epoch) return;
		generation.value = restored;
		assign(entry, restored);
		entry._aggregateBlocked = false;
	}).catch(() => {
		const error = new Error('Aggregate generation bootstrap failed');
		if (current(entry) && entry._generation === epoch) generation.error = error;
		throw error;
	});
	// A registration has no awaiting caller; its loader observes this failure.
	generation.bootstrap.catch(() => {});
}

/** @param {any} entry */
export async function _awaitAggregateGeneration(entry) {
	if (entry._requiresGenerationStore) throw _missingAggregateGenerationStore();
	if (!configured && entry.forget === 'reset') warnLocalGeneration();
	entry._aggregateUsed = true;
	for (;;) {
		if (entry._requiresGenerationStore) throw _missingAggregateGenerationStore();
		const epoch = entry._generation;
		const boundary = entry._generationChanged;
		const changed = boundary.promise;
		const generation = entry._persistedGeneration;
		if (generation?.work) await Promise.race([generation.work, changed]);
		else if (entry._aggregateBlocked) {
			if (generation?.error) throw generation.error;
			if (generation?.bootstrap) await Promise.race([generation.bootstrap, changed]);
			else throw new Error('Aggregate reset is incomplete');
			if (epoch === entry._generation && entry._aggregateBlocked && !generation?.work) throw new Error('Aggregate reset is incomplete');
		}
		if (epoch !== entry._generation || boundary !== entry._generationChanged) continue;
		if (entry._hydrationPromise) await Promise.race([entry._hydrationPromise, changed]);
		if (!current(entry)) throw new Error('Aggregate registration changed');
		if (epoch === entry._generation && boundary === entry._generationChanged && !entry._aggregateBlocked && !entry._requiresGenerationStore) return;
	}
}

/**
 * At most one store call and one highest requested token per aggregate. Older
 * tokens join the same operation; completed older tokens cannot reset new input.
 * @param {any} entry @param {any} next
 * @param {() => void} discard @param {() => number} reset
 * @param {(value: any) => any} wait
 * @returns {Promise<number>}
 */
export function _advanceAggregateGeneration(entry, next, discard, reset, wait) {
	entry._aggregateUsed = true;
	const generation = entry._persistedGeneration;
	if (!generation) throw new Error('Aggregate generation store is unavailable');
	const requested = token(next, generation.store.namespace, true);
	if (!entry._aggregateBlocked && generation.value && BigInt(requested.sequence) <= BigInt(generation.value.sequence)) return Promise.resolve(0);
	if (!generation.target || BigInt(requested.sequence) > BigInt(generation.target.sequence)) {
		generation.target = requested;
		_invalidateAggregateGeneration(entry);
	}
	if (generation.work) return generation.work;
	// A timed-out call still owns its raw promise until it settles. Refuse
	// retries now rather than retaining one more waiter for every timeout.
	if (generation.inflight) return Promise.reject(generation.error || new Error('Aggregate generation reset failed'));
	entry._aggregateBlocked = true;
	_invalidateAggregateGeneration(entry);
	entry._hydrationPromise = null;
	generation.error = null;
	// No new inputs can land while blocked. A partial reset may already have
	// initialized some windows, which a holder-scoped retry will skip.
	if (!generation.discarded) {
		discard();
		generation.discarded = true;
	}
	const work = Promise.resolve().then(async () => {
		for (;;) {
			let inflight = generation.inflight;
			if (!inflight) {
				const target = generation.target;
				inflight = { target, promise: Promise.resolve().then(() => generation.store.advanceGeneration(entry.baseTopic || entry.topic, target)) };
				generation.inflight = inflight;
				const retained = inflight;
				inflight.promise.finally(() => { if (generation.inflight === retained) generation.inflight = null; }).catch(() => {});
			}
			const value = token(await wait(inflight.promise), generation.store.namespace);
			if (!current(entry)) throw new Error('Aggregate registration changed');
			if (BigInt(value.sequence) < BigInt(inflight.target.sequence) || (generation.value && BigInt(value.sequence) < BigInt(generation.value.sequence))) {
				throw new Error('Aggregate generation moved backwards');
			}
			generation.value = value;
			assign(entry, value);
			if (BigInt(value.sequence) < BigInt(generation.target.sequence)) continue;
			const before = generation.target;
			let count;
			try { count = reset(); }
			catch (error) { if (before !== generation.target) continue; throw error; }
			if (before !== generation.target) continue;
			generation.discarded = false;
			entry._aggregateBlocked = false;
			return count;
		}
	}).catch(() => {
		generation.error = new Error('Aggregate generation reset failed');
		throw generation.error;
	}).finally(() => { if (generation.work === work) generation.work = null; });
	generation.work = work;
	return work;
}

/** @param {any} entry */
export function _advanceLocalAggregateGeneration(entry) {
	if (entry._persistedGeneration) return;
	const value = BigInt(entry._localNoiseGeneration || '0') + 1n;
	if (value > MAX_SEQUENCE) throw new Error('Aggregate generation exhausted');
	entry._localNoiseGeneration = String(value);
	assign(entry, { sequence: String(value) }, false);
}
