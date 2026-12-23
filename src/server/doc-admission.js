import { randomBytes as runtimeRandomBytes, randomFloat, setTimer, clearTimer } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { emitRuntimeFailure } from './runtime-failure.js';

// Admission for documents with a validator or a shared store. Both decide on
// an isolated copy of the document, and a store answers over the network, so
// edits wait in one queue per document and are decided together. A document
// with neither option never reaches this module.
//
// The queue keeps two copies next to the served replica (`rec.authority`):
// `scratch`, a second authority that checks limits and framing, and
// `candidate`, the Yjs document a validator reads. While they are set they
// equal the served replica, so an edit costs its own size and not the size of
// the document. Whenever they may differ they are dropped, and the next edit
// builds them again.

/**
 * @typedef {{ bytes: Uint8Array | number[], ctx: any, owner: object, mountId: unknown, allowed: boolean | null,
 *   settle: (error: unknown, retry: boolean) => void }} DocEdit
 * @typedef {{ owner: object, mountId: unknown, edits: DocEdit[], waiting: boolean }} EditGroup
 * @typedef {{ group: EditGroup, edits: DocEdit[], updates: Uint8Array[] }} AcceptedEdits
 * @typedef {{ edits: DocEdit[], bytes: number, refresh: { promise: Promise<void>, resolve: () => void, reject: (error: unknown) => void } | null,
 *   running: boolean, closed: boolean, stale: boolean, controller: AbortController, store: any, revision: string | null, ahead: boolean,
 *   scratch: any, candidate: any }} DocAdmissions
 */

const DEADLINE_MS = 10000;
const MAX_QUEUE_BYTES = 2097152;
/** Memory a queued edit holds besides its bytes. */
const EDIT_OVERHEAD_BYTES = 256;
/** A document without content encodes to two zero bytes. */
const EMPTY_BYTES = 2;
const MERGE_FAN_IN = 16;

/** @type {typeof import('yjs') | undefined} */
let Y;

/** Errors after which the edit is still wanted: the client syncs and sends it again. */
const retryable = new WeakSet();

/** @param {string} code @param {string} message */
function retry(code, message) {
	const error = new LiveError(code, message);
	retryable.add(error);
	return error;
}

/**
 * A revision names one commit. Its first part is shared by every commit since
 * the document was created, so a document that was deleted and created again
 * is told apart from one that only moved on.
 * @param {string | null} previous
 */
const revisionPart = () => Buffer.from(runtimeRandomBytes(9)).toString('base64url');

export function nextRevision(previous) {
	return (previous === null ? revisionPart() : lineage(previous)) + '.' + revisionPart();
}

/** @param {string} revision */
function lineage(revision) {
	const dot = revision.indexOf('.');
	return dot === -1 ? revision : revision.slice(0, dot);
}

/** @param {any} rec @param {string} name @returns {DocAdmissions} */
function admissions(rec, name) {
	let state = rec.admissions.get(name);
	if (!state) {
		state = {
			edits: [], bytes: 0, refresh: null, running: false, closed: false, stale: false, controller: new AbortController(),
			store: null, revision: null, ahead: false, scratch: null, candidate: null
		};
		rec.admissions.set(name, state);
	}
	return state;
}

/** @param {DocAdmissions} state */
function dropCopies(state) {
	const { scratch, candidate } = state;
	state.scratch = state.candidate = null;
	scratch?.destroy();
	candidate?.destroy();
}

/**
 * Forget a document that was erased or left by its last mount.
 * @param {any} rec @param {string} name
 */
export function closeDocAdmissions(rec, name) {
	const state = rec.admissions?.get(name);
	if (!state) return;
	rec.admissions.delete(name);
	state.closed = true;
	state.controller.abort();
	const released = retry('UNAVAILABLE', 'Document was released');
	for (const edit of state.edits.splice(0)) edit.settle(released, true);
	state.refresh?.reject(released);
	state.refresh = null;
	if (!state.running) dropCopies(state);
}

/**
 * A reload can replace the validator and the store, or let edits past this
 * module for a while. Build the copies again and read the store from scratch.
 * @param {any} rec
 */
export function renewDocAdmissions(rec) {
	for (const state of rec.admissions.values()) {
		state.stale = true;
		if (!state.running) dropCopies(state);
	}
}

/**
 * Call the storage of the app and remember the call until it settles. It can
 * land after everybody gave up on it, and nothing can recall it then.
 * @template T
 * @param {any} rec @param {string} name @param {() => T | Promise<T>} write
 * @returns {Promise<T>}
 */
export function issueDocWrite(rec, name, write) {
	const issued = new Promise(resolve => resolve(write()));
	const running = rec.writes.get(name) ?? new Set();
	rec.writes.set(name, running.add(issued));
	const done = () => {
		running.delete(issued);
		if (running.size === 0 && rec.writes.get(name) === running) rec.writes.delete(name);
	};
	issued.then(done, done);
	return issued;
}

/** @param {any} config @param {unknown} error @param {string} topic @param {'load' | 'store' | 'validate'} op */
export function reportDocFailure(config, error, topic, op) {
	emitRuntimeFailure({
		component: 'server.crdt', event: 'doc.admission.failed', severity: 'error',
		message: 'A document admission hook failed. Check the document policy and storage hooks.',
		attributes: { op }
	}, { error, topic });
	if (config.onError) {
		try { Promise.resolve(config.onError(error, { topic, op })).catch(() => {}); } catch {}
	}
}

/**
 * Reserve an edit's place in arrival order. `allowed` stays null while its
 * guard runs, which holds back later edits of the same mount and no others.
 * Throws OVERLOADED when the queue is full.
 * @param {any} rec @param {string} name @param {DocEdit} edit
 */
export function queueDocEdit(rec, name, edit) {
	const state = admissions(rec, name);
	const size = edit.bytes.length + EDIT_OVERHEAD_BYTES;
	if (state.bytes !== 0 && state.bytes + size > MAX_QUEUE_BYTES) throw retry('OVERLOADED', 'Document admission queue is full');
	state.bytes += size;
	state.edits.push(edit);
}

/** @param {any} rec @param {string} name @param {DocEdit} edit @param {boolean} allowed */
export function decideDocEdit(rec, name, edit, allowed) {
	edit.allowed = allowed;
	const state = rec.admissions.get(name);
	if (state && !state.running) void run(rec, name, state);
}

/**
 * Bring the replica up to the stored document. The read starts after this
 * call and after every edit queued before it was decided. Callers that arrive
 * together share it.
 * @param {any} rec @param {string} name @returns {Promise<void>}
 */
export function refreshDoc(rec, name) {
	const state = admissions(rec, name);
	if (!state.refresh) {
		const waiter = Promise.withResolvers();
		// A relay hint has nobody waiting. Failures are reported where they happen.
		waiter.promise.catch(() => {});
		state.refresh = /** @type {any} */ (waiter);
	}
	const { promise } = /** @type {NonNullable<DocAdmissions['refresh']>} */ (state.refresh);
	if (!state.running) void run(rec, name, state);
	return promise;
}

/**
 * Take the edits whose guard has answered, grouped by mount. An edit can only
 * build on its own mount's earlier edits or on edits already committed, so
 * mounts can be decided one after the other.
 * @param {DocAdmissions} state @returns {EditGroup[]}
 */
function takeEdits(state) {
	/** @type {EditGroup[]} */
	const groups = [];
	/** @type {DocEdit[]} */
	const waiting = [];
	let last;
	for (const edit of state.edits) {
		if (!last || last.owner !== edit.owner || last.mountId !== edit.mountId) {
			last = groups.find(group => group.owner === edit.owner && group.mountId === edit.mountId);
			if (!last) groups.push(last = { owner: edit.owner, mountId: edit.mountId, edits: [], waiting: false });
		}
		if (edit.allowed === null || last.waiting) {
			last.waiting = true;
			waiting.push(edit);
			continue;
		}
		state.bytes -= edit.bytes.length + EDIT_OVERHEAD_BYTES;
		if (edit.allowed) last.edits.push(edit);
	}
	state.edits = waiting;
	return groups.filter(group => group.edits.length > 0);
}

/** @param {any} rec @param {string} name @param {DocAdmissions} state */
async function run(rec, name, state) {
	const generation = rec.generations.get(name);
	// The last mount can leave while its edits wait. Hold the replica until
	// they are decided.
	if (!generation) return closeDocAdmissions(rec, name);
	state.running = true;
	generation.refs++;
	let acquired = false;
	try {
		await rec.authority.acquire(name);
		acquired = true;
		Y ??= await import('yjs');
		for (;;) {
			if (state.closed) return;
			if (state.stale) {
				state.stale = false;
				state.store = null;
				dropCopies(state);
			}
			const groups = takeEdits(state);
			const refresh = state.refresh;
			state.refresh = null;
			if (!groups.length && !refresh) return;
			const limit = timeLimit(state);
			try {
				const committed = groups.length > 0 && await decide(rec, name, state, groups, limit);
				if (state.closed) {
					refresh?.reject(retry('UNAVAILABLE', 'Document was released'));
					return;
				}
				// A commit proves that nothing newer was stored before it.
				if (refresh && !committed && rec.current.admissionStore) await load(rec, name, state, limit);
				refresh?.resolve();
			} catch (error) {
				refresh?.reject(error);
			} finally { limit.end(); }
		}
	} catch (error) {
		const refusal = error instanceof LiveError ? error : retry('UNAVAILABLE', 'Document admission failed');
		if (!(error instanceof LiveError) && !state.closed) reportDocFailure(rec.current, error, name, 'load');
		for (const edit of state.edits.splice(0)) edit.settle(refusal, true);
		state.refresh?.reject(refusal);
		state.refresh = null;
		state.bytes = 0;
	} finally {
		state.running = false;
		if (state.closed) dropCopies(state);
		if (acquired && rec.generations.get(name) === generation) rec.authority.release(name);
		rec.releaseGeneration(rec, name, generation);
	}
}

/**
 * Bounds the storage calls of one batch. The clock starts with the first call,
 * so a document without a store never pays for one.
 * @param {DocAdmissions} state
 */
function timeLimit(state) {
	/** @type {{ signal: AbortSignal, interrupted: Promise<never> } | null} */
	let started = null;
	let timer;
	return {
		start() {
			if (started) return started;
			const deadline = new AbortController();
			const signal = AbortSignal.any([state.controller.signal, deadline.signal]);
			if (signal.aborted) {
				/** @type {Promise<never>} */
				const interrupted = Promise.reject(retry('UNAVAILABLE', 'Document admission interrupted'));
				interrupted.catch(() => {});
				return started = { signal, interrupted };
			}
			timer = setTimer(() => deadline.abort(), DEADLINE_MS);
			/** @type {Promise<never>} */
			const interrupted = new Promise((_, reject) => {
				signal.addEventListener('abort', () => reject(retry('UNAVAILABLE', 'Document admission interrupted')), { once: true });
			});
			interrupted.catch(() => {});
			return started = { signal, interrupted };
		},
		end() { if (started && timer !== undefined) clearTimer(timer); }
	};
}

/**
 * Decide one batch of edits. Never throws.
 * @param {any} rec @param {string} name @param {DocAdmissions} state @param {EditGroup[]} groups
 * @param {ReturnType<typeof timeLimit>} limit
 * @returns {Promise<boolean>} whether the batch was committed to the store
 */
async function decide(rec, name, state, groups, limit) {
	let conflicts = 0;
	for (;;) {
		const config = rec.current;
		const store = config.admissionStore;
		/** @type {AcceptedEdits[]} */
		const accepted = [];
		/** @type {Array<{ edit: DocEdit, error: unknown }>} */
		const refused = [];
		try {
			for (const group of groups) await stage(rec, name, state, config, group, accepted, refused);
			if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
			const updates = accepted.flatMap(part => part.updates);
			if (store && updates.length > 0) {
				let committed = false;
				// A refusal of the last edits may have dropped them.
				await prepareCopies(rec, name, state, config, accepted);
				while (state.scratch && !(committed = state.store === store && await commit(rec, name, state, config, updates, limit))) {
					// Another worker was first. Add what it stored to the copies. They
					// hold this batch already and stay current unless the two together
					// break the limit or the validator's rules.
					if (++conflicts > 2) {
						let waitTimer;
						try {
							await Promise.race([
								limit.start().interrupted,
								new Promise(done => { waitTimer = setTimer(done, randomFloat() * Math.min(50, conflicts * 5)); })
							]);
						} finally { clearTimer(waitTimer); }
					}
					if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
					await load(rec, name, state, limit);
					if (rec.current !== config || (config.validate && !accepted.every(part => stillValid(state, config, name, part)))) dropCopies(state);
				}
				// Decide every edit again on the document as it is now.
				if (!committed) continue;
			} else if (accepted.length > 0 && !state.scratch) {
				await prepareCopies(rec, name, state, config, accepted);
			}
			if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
			for (const part of accepted) serve(rec, name, state, part);
			if (store && updates.length > 0) rec.announce(rec, name);
			for (const part of accepted) for (const edit of part.edits) edit.settle(null, false);
			for (const { edit, error } of refused) refuse(config, name, edit, error);
			return !!store && updates.length > 0;
		} catch (error) {
			dropCopies(state);
			for (const group of groups) for (const edit of group.edits) refuse(config, name, edit, error, true);
			return false;
		}
	}
}

/** @param {any} config @param {string} name @param {DocEdit} edit @param {unknown} error @param {boolean} [again] */
function refuse(config, name, edit, error, again = false) {
	if (!(error instanceof LiveError)) {
		reportDocFailure(config, error, name, 'validate');
		error = new LiveError('INTERNAL', 'Document admission failed');
	}
	edit.settle(error, again || retryable.has(/** @type {object} */ (error)));
}

/** Rebuild the copies from the served replica and what this batch accepted so far. */
async function prepareCopies(rec, name, state, config, accepted) {
	if (!state.scratch) {
		const base = rec.authority.diff(name, null);
		if (base === null) throw retry('UNAVAILABLE', 'Document was released');
		const scratch = rec.createAuthority(rec.limits);
		await scratch.acquire(name);
		state.scratch = scratch;
		const admit = (bytes, source) => {
			const result = scratch.admitUpdate(name, bytes, { source });
			if (!result.ok) throw rec.refusal(result.code, result.limit, result.actual);
		};
		if (base.length > EMPTY_BYTES) admit(base, 'cluster');
		for (const { updates } of accepted) for (const bytes of updates) admit(bytes, 'client');
	}
	if (config.validate && !state.candidate) {
		state.candidate = new Y.Doc({ gc: rec.limits.gc ?? true });
		// Nested binary values alias the decoder input. A validator that keeps
		// or changes one must not reach bytes that are served or stored.
		Y.applyUpdate(state.candidate, new Uint8Array(state.scratch.diff(name, null)));
	}
}

/**
 * Find out which edits of one mount can be accepted on top of `accepted`.
 * Edits that wait together are validated once, as one change. When that fails,
 * a search finds the first edit that made it invalid, so that the edits before
 * it are kept.
 */
async function stage(rec, name, state, config, group, accepted, refused) {
	let edits = group.edits;
	while (edits.length > 0) {
		let good = 0, bad = edits.length + 1, count = edits.length;
		let error = null;
		/** @type {Uint8Array[]} */
		let updates = [];
		while (count > 0) {
			if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
			await prepareCopies(rec, name, state, config, accepted);
			if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
			const result = tryEdits(rec, name, state, config, edits, count);
			if (result.bad !== 0) {
				bad = result.bad;
				error = result.error;
				if (bad <= good) good = bad - 1;
			}
			if (result.kept) {
				updates = result.updates;
				good = result.bad === 0 ? count : result.bad - 1;
				if (bad === good + 1) { count = good; break; }
			}
			// The search continues from the replica, not from this attempt.
			dropCopies(state);
			updates = [];
			count = result.kept ? (good + bad) >> 1 : result.gap ? bad - 1 : Math.max(good, (good + bad) >> 1);
		}
		if (count > 0) accepted.push({ group, edits: edits.slice(0, count), updates });
		if (count === edits.length) return;
		refused.push({ edit: edits[count], error });
		edits = edits.slice(count + 1);
	}
}

/**
 * Apply the first `count` edits to the copies and check the result.
 * `bad` is the number of edits that cannot be accepted together, or 0.
 * `kept` tells whether the copies hold exactly the accepted edits before it.
 * @returns {{ kept: boolean, bad: number, gap?: boolean, error: unknown, updates: Uint8Array[] }}
 */
function tryEdits(rec, name, state, config, edits, count) {
	const { scratch } = state;
	/** @type {Uint8Array[]} */
	const updates = [];
	/** @type {number[]} */
	const positions = [];
	let held = count;
	let error = null;
	for (let i = 0; i < count; i++) {
		const result = scratch.admitUpdate(name, edits[i].bytes, { source: 'client' });
		if (!result.ok) {
			if (result.code === 'UNLOADED' || result.code === 'DESTROYED') throw retry('UNAVAILABLE', 'Document was released');
			held = i;
			error = rec.refusal(result.code, result.limit, result.actual);
			break;
		}
		if (result.applied) {
			updates.push(result.bytes);
			positions.push(i);
		}
	}
	if (updates.length > 0) {
		const gap = firstGap(updates, Y.decodeStateVector(scratch.stateVector(name)));
		if (gap !== -1) return { kept: false, bad: positions[gap] + 1, gap: true, error: missingEdits(), updates: [] };
		if (config.validate) {
			try { validate(state, config, name, updates, edits[positions[positions.length - 1]].ctx); }
			catch (refusal) { return { kept: false, bad: held, error: refusal, updates: [] }; }
		}
	}
	return { kept: true, bad: held === count ? 0 : held + 1, error, updates };
}

const missingEdits = () => retry('UNAVAILABLE', 'Document update is missing earlier edits');

function validate(state, config, name, updates, ctx) {
	const doc = state.candidate;
	for (const bytes of updates) Y.applyUpdate(doc, new Uint8Array(bytes));
	let changed = false;
	const mark = () => { changed = true; };
	doc.on('update', mark);
	try {
		checkResult(config.validate(ctx, doc, { topic: name, source: 'client' }));
	} finally {
		doc.off('update', mark);
		if (changed) {
			state.candidate = null;
			doc.destroy();
		}
	}
}

/** @param {DocAdmissions} state @param {any} config @param {string} name @param {AcceptedEdits} part */
function stillValid(state, config, name, { edits, updates }) {
	if (updates.length === 0) return true;
	// A validator that changed its document has none left to look at.
	if (!state.candidate) return false;
	try { validate(state, config, name, [], edits[edits.length - 1].ctx); }
	catch { return false; }
	return true;
}

function checkResult(result) {
	if (typeof result?.then === 'function') {
		Promise.resolve(result).catch(() => {});
		throw new TypeError('Document validation must be synchronous');
	}
	if (result !== true && result !== undefined) throw new LiveError('VALIDATION', 'Document update rejected');
}

/**
 * The first update with an insert or a delete that the document could not
 * integrate, because an earlier edit never arrived. The authority has checked
 * the framing of every update by now.
 * @param {Uint8Array[]} updates @param {Map<number, number>} known
 */
function firstGap(updates, known) {
	for (let i = 0; i < updates.length; i++) {
		const { structs, ds } = Y.decodeUpdate(updates[i]);
		for (const struct of structs) {
			if (!(struct instanceof Y.Skip) && (known.get(struct.id.client) ?? 0) < struct.id.clock + struct.length) return i;
		}
		for (const [client, ranges] of ds.clients) {
			const clock = known.get(client) ?? 0;
			for (const range of ranges) if (clock < range.clock + range.len) return i;
		}
	}
	return -1;
}

/**
 * Merging scans every input for each struct it writes, so many inputs are
 * merged in small groups.
 * @param {Uint8Array[]} updates
 */
function mergeUpdates(updates) {
	while (updates.length > 1) {
		const merged = [];
		for (let i = 0; i < updates.length; i += MERGE_FAN_IN) {
			const part = updates.slice(i, i + MERGE_FAN_IN);
			merged.push(part.length === 1 ? part[0] : Y.mergeUpdates(part));
		}
		updates = merged;
	}
	return updates[0];
}

/** Merge neighbours while their total stays within `limit` bytes. */
function mergeWithin(updates, limit) {
	const merged = [];
	let from = 0, size = 0;
	for (let i = 0; i <= updates.length; i++) {
		if (i < updates.length && size + updates[i].length <= limit) { size += updates[i].length; continue; }
		if (i > from) merged.push(mergeUpdates(updates.slice(from, i)));
		if (i === updates.length) break;
		from = i;
		size = updates[i].length;
	}
	return merged;
}

/** Apply a decided change to the replica and send it to the other subscribers. */
function serve(rec, name, state, { group, updates }) {
	for (const bytes of mergeWithin(updates, rec.maxUpdateBytes)) {
		const result = rec.authority.admitUpdate(name, bytes, { source: 'client' });
		if (result.applied) rec.broadcast(rec, name, result.bytes, group.edits[0].ctx.ws);
		else if (!result.ok && state.scratch) {
			// The copy that accepted this edit is the document now.
			rec.merge(rec, name, state.scratch.diff(name, null), true);
		}
	}
}

/**
 * Settle with the work, or reject when the batch is interrupted.
 * @template T
 * @param {() => T | Promise<T>} work @param {Promise<never>} interrupted @returns {Promise<T>}
 */
function within(work, interrupted) {
	return Promise.race([new Promise(resolve => resolve(work())), interrupted]);
}

/**
 * Store the accepted updates. The store is the only commit point.
 * @returns {Promise<boolean>} false when another commit was first
 */
async function commit(rec, name, state, config, updates, limit) {
	if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
	const { scratch } = state;
	const revision = nextRevision(state.revision);
	let update = mergeUpdates(updates);
	// Superseded values can make many small edits larger than the document.
	if (state.ahead || update.length > rec.limits.maxDocumentBytes) update = scratch.diff(name, null);
	let pending = true;
	const change = {
		expected: state.revision, revision, update,
		snapshot() {
			if (!pending) throw new Error('Read the snapshot before the commit settles');
			return scratch.diff(name, null);
		}
	};
	const { signal, interrupted } = limit.start();
	if (signal.aborted) throw retry('UNAVAILABLE', 'Document admission interrupted');
	let committed;
	try {
		committed = await within(() => issueDocWrite(rec, name, () => config.admissionStore.commit(name, change, { signal })), interrupted);
		if (typeof committed !== 'boolean') throw new TypeError('Document commit must return a boolean');
	} catch (error) {
		if (!state.closed) reportDocFailure(config, error, name, 'store');
		throw retry('UNAVAILABLE', 'Document commit could not be confirmed');
	} finally { pending = false; }
	if (!committed) return false;
	state.revision = revision;
	state.ahead = false;
	return true;
}

/**
 * Read what the store has beyond the replica. Only edits a worker already
 * admitted are stored, so they are applied without this worker's validator.
 */
async function load(rec, name, state, limit) {
	if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
	const config = rec.current;
	const store = config.admissionStore;
	if (!store) return;
	if (state.store !== store) {
		state.store = store;
		state.revision = null;
	}
	const { maxDocumentBytes } = rec.limits;
	const { signal, interrupted } = limit.start();
	if (signal.aborted) throw retry('UNAVAILABLE', 'Document admission interrupted');
	let stored;
	let updates = [];
	try {
		stored = await within(() => store.load(name, { since: state.revision, signal }), interrupted);
		if (stored !== null) {
			if (typeof stored?.revision !== 'string' || !stored.revision || !Array.isArray(stored.updates) ||
				!stored.updates.every(bytes => bytes instanceof Uint8Array) ||
				(stored.complete && stored.updates.length === 0)) {
				throw new TypeError('Expected a stored document with a revision and its updates, or null');
			}
			if (stored.revision === state.revision) return;
			updates = stored.updates;
		}
	} catch (error) {
		if (!state.closed) reportDocFailure(config, error, name, 'load');
		throw retry('UNAVAILABLE', 'Document admission store could not be read');
	}
	if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
	if (state.revision !== null && (stored === null || (stored.complete && lineage(stored.revision) !== lineage(state.revision)))) {
		// Deleted, and possibly created again. Keeping the replica would bring
		// the deleted content back.
		reportDocFailure(config, new Error('The stored document was removed or replaced'), name, 'load');
		rec.retire(rec, name);
		throw new LiveError('UNAVAILABLE', 'Reopen the document after erasure');
	}
	if (stored === null || stored.complete) {
		if (stored === null) {
			// Anything the replica already held may be missing from the store: it
			// was edited before a reload added one, or the store lost its last
			// commits. The next commit then carries the whole document.
			state.ahead = state.revision !== null || rec.authority.diff(name, null)?.length > EMPTY_BYTES;
			return;
		}
		const snapshot = updates.length > 1 ? await combine(rec, name, updates) : updates[0];
		if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
		// Anything the replica already held may be missing from the store: it
		// was edited before a reload added one, or the store lost its last
		// commits. The next commit then carries the whole document.
		state.ahead = state.revision !== null || rec.authority.diff(name, null)?.length > EMPTY_BYTES;
		dropCopies(state);
		if (snapshot.length > maxDocumentBytes) throw rec.refusal('DOCUMENT_TOO_LARGE', maxDocumentBytes, snapshot.length);
		rec.merge(rec, name, snapshot, true);
	} else {
		for (const bytes of mergeWithin(updates, maxDocumentBytes)) {
			const result = rec.authority.admitUpdate(name, bytes, { source: 'cluster' });
			if (!result.ok) throw rec.refusal(result.code, result.limit, result.actual);
			if (result.applied) rec.broadcast(rec, name, result.bytes, undefined);
			if (state.scratch && !state.scratch.admitUpdate(name, bytes, { source: 'cluster' }).ok) dropCopies(state);
			else if (state.candidate) Y.applyUpdate(state.candidate, new Uint8Array(bytes));
		}
	}
	state.revision = stored.revision;
}

/** Combine the stored updates of a whole document. Superseded values in them count toward no limit. */
async function combine(rec, name, updates) {
	const whole = rec.createAuthority({ gc: rec.limits.gc, maxDocumentBytes: Number.MAX_SAFE_INTEGER, maxUpdateBytes: Number.MAX_SAFE_INTEGER });
	try {
		await whole.acquire(name);
		for (const bytes of updates) {
			const result = whole.admitUpdate(name, bytes, { source: 'cluster' });
			if (!result.ok) throw rec.refusal(result.code, result.limit, result.actual);
		}
		return whole.diff(name, null);
	} finally { whole.destroy(); }
}

/**
 * Check a snapshot from `persist.load` before any mount is served from it.
 * The authority's bounded decoder runs before Yjs sees the bytes.
 * @param {any} rec @param {any} config @param {string} name @param {Uint8Array | number[] | null | undefined} bytes
 */
export async function validateLoadedDoc(rec, config, name, bytes) {
	if (bytes == null || !bytes.length) return bytes;
	const { maxDocumentBytes, gc } = rec.limits;
	if (bytes.length > maxDocumentBytes) throw rec.refusal('DOCUMENT_TOO_LARGE', maxDocumentBytes, bytes.length);
	Y ??= await import('yjs');
	const scratch = rec.createAuthority(rec.limits);
	const doc = new Y.Doc({ gc: gc ?? true });
	try {
		await scratch.acquire(name);
		const result = scratch.admitUpdate(name, bytes, { source: 'cluster' });
		if (!result.ok) throw rec.refusal(result.code, result.limit, result.actual);
		Y.applyUpdate(doc, new Uint8Array(scratch.diff(name, null)));
		if (doc.store.pendingStructs || doc.store.pendingDs) throw missingEdits();
		checkResult(config.validate(null, doc, { topic: name, source: 'load' }));
		return bytes;
	} finally {
		doc.destroy();
		scratch.destroy();
	}
}
