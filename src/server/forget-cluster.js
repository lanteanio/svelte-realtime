import { workerData } from 'node:worker_threads';
import { randomUuid, setTimer, clearTimer, monotonicNow } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { _setForgetClusterActive, _issueAggregateErasure } from './aggregate-generation.js';
import { _currentEvaluation, _isShuttingDown, _isViteDev, _onRelease } from './lifecycle.js';
import { _endDocWrites } from './crdt.js';
import { newErasureTime, shareDocErasures } from './doc-erasure.js';
import { emitOperationalEvent } from '../shared/diagnostic.js';
import { emitRuntimeFailure } from './runtime-failure.js';

const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const dictionary = value => value !== null && typeof value === 'object' &&
	[Object.prototype, null].includes(Object.getPrototypeOf(value));
const duration = value => count(value) && value > 0 && value <= 2147483647;
// How long a stop or a refused start waits for the slot to be given back. Short
// enough to leave most of the adapter's 30 s for the rest of the shutdown.
const RELEASE_MS = 5000;
// A request that failed waits before its next try: one second, then twice as
// long each time, up to an hour. A request is never dropped, so without the
// pause one that cannot finish would run again on every poll.
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 3600000;
let current;
/** Set while this process has no slot because it gave its one back. */
let left = false;
// Pausing and rejoining with the same store does not destroy this worker's
// memory. Keep the progress of unacknowledged holders with that memory.
const byStore = new WeakMap();

function incomplete(job, workers, message) {
	const error = new LiveError('FORGET_INCOMPLETE', message ?? (job
		? 'live.forget: cluster confirmation incomplete. Check status(job) and restore missing workers before allowing writes.'
		: 'live.forget: await startForgetCluster on every worker before serving requests. Use scope "worker" only for explicitly managed fan-out.'));
	if (job) Object.defineProperties(error, { job: { value: job }, workers: { value: workers } });
	return error;
}
const unanswered = () => incomplete(undefined, undefined, 'Cluster erasure: the store gave no valid answer in time. Check the connection to it.');

// Only transport lossless data. JSON.stringify alone silently changes values
// and can invoke a user-supplied toJSON after document names were validated.
function snapshot(value, depth = 0) {
	if (depth > 64) throw new TypeError();
	if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return value;
	if (Array.isArray(value)) return Array.from(value, item => snapshot(item, depth + 1));
	if (!dictionary(value) ||
		Reflect.ownKeys(value).length !== Object.keys(value).length) throw new TypeError();
	return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshot(item, depth + 1)]));
}

async function bounded(operation, ms) {
	let timer;
	try {
		return await Promise.race([operation, new Promise((_, reject) => {
			timer = setTimer(() => reject(unanswered()), ms);
		})]);
	} finally { clearTimer(timer); }
}

function outcomes(result, id, slots) {
	if (result?.id !== id || !slots.includes(result.origin) || !dictionary(result.workers) ||
		Object.keys(result.workers).length !== slots.length) throw unanswered();
	return Object.fromEntries(slots.map(slot => {
		if (!Object.hasOwn(result.workers, slot)) throw unanswered();
		const receipt = result.workers[slot];
		if (!dictionary(receipt)) throw unanswered();
		if (receipt.status === 'pending') return [slot, { status: 'pending' }];
		const { status, incarnation, rowsAffected, surfaces } = receipt;
		if (!['completed', 'failed'].includes(status) || !uuid(incarnation) || !count(rowsAffected) ||
			!dictionary(surfaces) ||
			!Object.values(surfaces).every(count)) throw unanswered();
		return [slot, { status, incarnation, rowsAffected, surfaces: { ...surfaces } }];
	}));
}

// There is no expiry on ownership. A supervisor must establish that an old
// worker is dead before replacing it. An unreachable worker still owes work.
export async function _startCluster({ store, worker, replace, pollIntervalMs = 250, timeoutMs = 10000 }, apply) {
	const evaluation = _currentEvaluation();
	// A dev reload can start the new hooks before the old ones were shut down.
	if (current && current.evaluation !== evaluation) await current.release();
	if (current) throw new Error('Already running a cluster erasure worker');
	const slots = Array.from(store?.workers ?? []);
	const minimum = Math.max(2, Number.isInteger(workerData?.totalWorkers) ? workerData.totalWorkers : 0);
	if (!slots.includes(worker) || slots.length < minimum || slots.length > 128 ||
		!slots.every(slot => typeof slot === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(slot)) ||
		new Set(slots).size !== slots.length || (replace != null && !uuid(replace)) ||
		!['join', 'leave', 'pending', 'begin', 'record', 'get'].every(name => typeof store[name] === 'function') ||
		!duration(timeoutMs) || !duration(pollIntervalMs)) throw new TypeError('Invalid cluster erasure configuration');
	const incarnation = randomUuid();
	if (!byStore.has(store)) byStore.set(store, new Map());
	const byWorker = byStore.get(store);
	if (!byWorker.has(worker)) byWorker.set(worker, new Map());
	const progress = byWorker.get(worker);
	let running, timer, ended, requested, unregister, joined = false, closing = false, forced = false;
	const member = { store, worker, incarnation, slots, pollIntervalMs, timeoutMs, drain, release, evaluation, ready: false };
	_setForgetClusterActive(true);
	current = member;
	left = false;
	shareDocErasures(store);

	/** @param {boolean} force try requests again whose pause has not passed */
	async function consume(force) {
		// Read the whole bounded queue so a failing entry cannot starve later ones.
		const pending = await store.pending(worker, incarnation, 2147483647);
		if (!Array.isArray(pending)) throw unanswered();
		const owed = new Set(pending.map(intent => intent.id));
		// A lost record reply can leave a completed entry in memory.
		for (const id of progress.keys()) if (!owed.has(id)) { progress.get(id).open?.(); progress.delete(id); }
		let failed;
		for (const intent of pending) {
			if (closing) throw incomplete();
			const { id } = intent;
			if (!uuid(id) || !slots.includes(intent.origin)) throw unanswered();
			let state = progress.get(id);
			if (!state) progress.set(id, state = { surfaces: {}, rowsAffected: 0 });
			if (!state.done && !state.applying && (force || !(state.retryAt > monotonicNow()))) {
				state.applying = apply(intent, worker, state).then(
					() => { state.done = true; },
					() => {
						state.done = false;
						state.pause = Math.min(RETRY_MAX_MS, state.pause ? state.pause * 2 : RETRY_MIN_MS);
						state.retryAt = monotonicNow() + state.pause;
						state.unrecorded = true;
						state.failures = (state.failures ?? 0) + 1;
						if (state.failures === 24) emitOperationalEvent({
							source: 'svelte-realtime', component: 'server.forget', event: 'forget-cluster.needs-attention',
							severity: 'error', dataClass: 'operational',
							message: 'A cluster erasure failed 24 times. Check the failing steps and run cluster.drain() after repair.',
							attributes: { job: id, slot: worker }
						});
					}
				).finally(() => { state.applying = undefined; });
				// Stop waiting on a stalled step, but keep its real promise.
				// A later poll can handle other jobs without racing that step.
				try { await bounded(state.applying, timeoutMs); } catch { /* still pending */ }
			}
			if (!state.done) failed ??= id;
			// A failed request that waits for its next try has its receipt already.
			if (state.applying || (!state.done && !state.unrecorded)) continue;
			const status = state.done ? 'completed' : 'failed';
			const receipt = { status, rowsAffected: state.rowsAffected, surfaces: { ...state.surfaces } };
			if (await store.record(worker, incarnation, id, receipt) !== true) throw unanswered();
			if (state.done) progress.delete(id);
			else state.unrecorded = false;
		}
		if (failed) throw unfinished(failed);
	}

	/** @param {string} id */
	function unfinished(id) {
		const { steps } = progress.get(id) ?? {};
		return incomplete(id, undefined, `Cluster erasure: job ${id} is still open on worker slot ${worker}. ` + (steps?.size
			? `Not done: ${[...steps].join(', ')}. Fix the store behind it, the job runs again at the next start or drain.`
			: 'The stores or tenant rules of this worker differ from those of the worker that opened it.'));
	}

	/** @param {boolean} [force] */
	function drain(force = false) {
		if (closing) return Promise.reject(incomplete());
		// An admission may have landed just after pending() took its snapshot.
		// Coalesce simultaneous requests into one extra read.
		if (running) {
			forced ||= force;
			return requested ??= running.catch(() => {}).then(() => {
				requested = undefined;
				const again = forced;
				forced = false;
				return drain(again);
			});
		}
		return running = consume(force).finally(() => { running = undefined; });
	}
	function schedule() {
		if (closing) return;
		timer = setTimer(() => { drain().then(schedule, schedule); }, pollIntervalMs);
		timer?.unref?.();
	}
	async function leave() {
		closing = left = true;
		member.ready = false;
		clearTimer(timer);
		unregister?.();
		try {
			await running?.catch(() => {});
			await Promise.all(Array.from(progress.values(), state => state.applying));
			for (const state of progress.values()) state.open?.();
			await store.leave(worker, incarnation);
		} finally {
			if (current === member) current = undefined;
			// Keep cluster detection active even while offline.
		}
	}
	/** Give the slot back. `limited` waits only so long for a store that does not answer. */
	function close(limited = _isShuttingDown()) {
		return ended ??= (async () => {
			if (_isShuttingDown()) {
				// Without the slot this process hears of no erasure any more, so it
				// must not store a document afterwards. It keeps the slot and goes on
				// erasing when that cannot be ruled out.
				try { await _endDocWrites(); }
				catch (error) {
					ended = undefined;
					throw error;
				}
			}
			await (limited ? bounded(leave(), RELEASE_MS) : leave());
		})();
	}
	async function release() {
		try { await close(true); }
		catch (error) {
			emitRuntimeFailure({
				component: 'server.forget', event: 'forget-cluster.slot-kept', severity: 'warn',
				message: 'An erasure worker slot could not be given back. Its next start needs replace.',
				attributes: { slot: worker }
			}, { error });
		}
		if (closing && current === member) current = undefined;
	}
	/** Vite ends without the shutdown hook, so in development the slot is always taken over. */
	async function join() {
		const previous = replace ?? (_isViteDev() && typeof store.owner === 'function' ? await store.owner(worker) : undefined);
		return store.join(worker, incarnation, previous ?? undefined);
	}
	try {
		running = join().then(ok => {
			if (ok !== true) throw unanswered();
			joined = true;
			return consume(true);
		}).finally(() => { running = undefined; });
		await bounded(running, timeoutMs);
		member.ready = true;
		unregister = _onRelease(release);
		schedule();
		return Object.freeze({ worker, incarnation, close: () => close(),
			drain: () => bounded(drain(true), timeoutMs),
			status: async id => {
				const result = await bounded(store.get(id), timeoutMs);
				if (result === null) return null;
				return { id, origin: result.origin, workers: outcomes(result, id, slots) };
			}
		});
	} catch (error) {
		const stalled = [...progress].find(([, state]) => state.applying)?.[0];
		const reason = stalled ? unfinished(stalled) : error;
		// The process often exits on this error. Give the slot back before that.
		if (joined) await release();
		else void close().catch(() => {});
		throw reason;
	}
}

export async function _coordinateForget(run, shared, documents) {
	const member = current;
	if (!member?.ready) {
		throw incomplete(undefined, undefined, left
			? 'live.forget: nothing was erased. This server gave its cluster erasure slot back, because it is stopping or close() was called. Call live.forget on a running server.'
			: undefined);
	}
	const { worker, store, slots, incarnation, timeoutMs, pollIntervalMs } = member;
	const proposed = randomUuid();
	let id = proposed;
	let workers = Object.fromEntries(slots.map(slot => [slot, { status: 'pending' }]));
	try { run.cascade = snapshot(run.cascade); }
	catch { throw new LiveError('INVALID_REQUEST', 'live.forget: cluster cascade must contain only JSON data'); }
	const deadline = monotonicNow() + timeoutMs;
	const remaining = () => Math.max(0, deadline - monotonicNow());
	try {
		const token = await bounded(_issueAggregateErasure(), remaining());
		if (token) run.aggregateErasure = token;
		run.at = await bounded(newErasureTime(documents), remaining());
		if (!member.ready || !remaining()) throw incomplete();
		const intent = { id, origin: worker, run, shared };
		if (store.beginOrJoin) {
			const admitted = await bounded(store.beginOrJoin(worker, incarnation, intent), remaining());
			if (!uuid(admitted)) throw unanswered();
			id = admitted;
		} else if (await bounded(store.begin(worker, incarnation, intent), remaining()) !== true) throw incomplete();
		let local = member.drain().catch(() => {});
		while (remaining()) {
			const result = await bounded(store.get(id), remaining());
			if (id === proposed && result?.origin !== worker) throw incomplete();
			workers = outcomes(result, id, slots);
			const receipts = Object.values(workers);
			if (receipts.every(r => r.status === 'completed')) {
				const surfaces = Object.create(null);
				let rowsAffected = 0;
				for (const receipt of receipts) {
					rowsAffected += receipt.rowsAffected;
					for (const [name, n] of Object.entries(receipt.surfaces)) surfaces[name] = (surfaces[name] ?? 0) + n;
				}
				if (!count(rowsAffected) || !Object.values(surfaces).every(count)) throw incomplete();
				return { job: id, workers, rowsAffected, surfaces: { ...surfaces } };
			}
			if (!member.ready || receipts.some(r => r.status === 'failed')) break;
			const wait = Math.min(remaining(), pollIntervalMs, Math.max(1, Math.floor(timeoutMs / 8)));
			if (local) {
				await bounded(local, wait).catch(() => {});
				local = undefined;
			} else await new Promise(resolve => setTimer(resolve, wait));
		}
	} catch { /* The write may have committed even if its reply was lost. */ }
	throw incomplete(id, workers);
}
