import { randomBytes as runtimeRandomBytes, randomFloat, monotonicNow, setTimer, clearTimer, setImmediateTimer } from '../shared/runtime.js';
import { LiveError } from './live-error.js';
import { emitRuntimeFailure } from './runtime-failure.js';
import { _report } from './reporter.js';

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
 * @typedef {{ bytes: Uint8Array | number[], ctx: any, owner: DocWriter, mountId: unknown, allowed: boolean | null, failing?: number,
 *   settle: (error: unknown, retry: boolean) => void }} DocEdit
 * @typedef {{ queued?: number }} DocWriter one connection's access to one document
 * @typedef {{ owner: DocWriter, mountId: unknown, edits: DocEdit[], waiting: boolean }} EditGroup
 * @typedef {{ group: EditGroup, edits: DocEdit[], updates: Uint8Array[], changed: boolean, merged: Uint8Array[] }} AcceptedEdits `merged` is what is stored and sent, `changed` when the authority changed an edit
 * @typedef {{ edits: DocEdit[], bytes: number, refresh: { promise: Promise<void>, resolve: () => void, reject: (error: unknown) => void } | null,
 *   running: boolean, closed: boolean, stale: boolean, controller: AbortController, store: any, revision: string | null, ahead: boolean,
 *   scratch: any, candidate: any, known: Map<number, number> | null, exact: boolean,
 *   spoiler: object | null }} DocAdmissions
 */

const DEADLINE_MS = 10000;
/** One writer's share of a queue. All writers of a document share twice as much. */
const MAX_QUEUE_BYTES = 2097152;
/** Memory a queued edit holds besides its bytes. */
const EDIT_OVERHEAD_BYTES = 256;
/** A document without content encodes to two zero bytes. */
const EMPTY_BYTES = 2;
const MERGE_FAN_IN = 16;
/** A batch takes no more edits after this long, and other work gets a turn. */
const TURN_MS = 20;
/**
 * What the refused edits of one connection may cost in a row, and the share of
 * the time after that. The debt is bounded, so that nobody waits for long.
 */
const REFUSED_MS = 100;
const REFUSED_SHARE = 0.1;
const MAX_DEBT_MS = 500;

/** @type {WeakMap<object, { left: number, at: number }>} */
const refusals = new WeakMap();
/** Time worked since other work had a turn, and the wait for the next one. */
let worked = 0;
/** @type {Promise<void> | null} */
let resting = null;

/** @type {typeof import('yjs') | undefined} */
let Y;

/** A mount loads Yjs with its first sync, so that no edit has to wait for it. */
export async function loadYjs() {
	Y ??= await import('yjs');
}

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
			store: null, revision: null, ahead: false, scratch: null, candidate: null, known: null, exact: false,
			spoiler: null
		};
		rec.admissions.set(name, state);
	}
	return state;
}

/** @param {DocAdmissions} state */
function dropCopies(state) {
	const { scratch, candidate } = state;
	state.scratch = state.candidate = state.known = null;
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
	for (const edit of state.edits.splice(0)) {
		count(state, edit, -1);
		edit.settle(released, true);
	}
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
	_report(config, 'onError', error, { topic, op });
}

/**
 * Reserve an edit's place in arrival order. `allowed` stays null while its
 * guard runs, which holds back later edits of the same mount and no others.
 * Throws OVERLOADED when the queue is full. A writer with nothing in it always
 * finds a place.
 * @param {any} rec @param {string} name @param {DocEdit} edit
 */
export function queueDocEdit(rec, name, edit) {
	const state = admissions(rec, name);
	const size = edit.bytes.length + EDIT_OVERHEAD_BYTES;
	const queued = edit.owner.queued ?? 0;
	if (queued !== 0 && (queued + size > MAX_QUEUE_BYTES || state.bytes + size > 2 * MAX_QUEUE_BYTES)) throw retry('OVERLOADED', 'Document admission queue is full');
	count(state, edit, 1);
	state.edits.push(edit);
}

/**
 * Note that an edit entered the queue, or with -1 that it left.
 * @param {DocAdmissions} state @param {DocEdit} edit @param {1 | -1} sign
 */
function count(state, edit, sign) {
	const size = sign * (edit.bytes.length + EDIT_OVERHEAD_BYTES);
	state.bytes += size;
	edit.owner.queued = (edit.owner.queued ?? 0) + size;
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
 * mounts can be decided one after the other. Whoever had an edit refused lately
 * comes last.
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
		count(state, edit, -1);
		if (edit.allowed) last.edits.push(edit);
	}
	state.edits = waiting;
	// Most often one edit waits.
	if (groups.length === 1 && groups[0].edits.length > 0) return groups;
	const taken = groups.filter(group => group.edits.length > 0);
	const behind = new Set(taken.filter(group => owes(group.edits[0].ctx.ws)));
	return behind.size === 0 ? taken : [...taken.filter(group => !behind.has(group)), ...behind];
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
		await loadYjs();
		for (;;) {
			while (resting) await resting;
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
		for (const edit of state.edits.splice(0)) {
			count(state, edit, -1);
			edit.settle(refusal, true);
		}
		state.refresh?.reject(refusal);
		state.refresh = null;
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
			const started = monotonicNow();
			const until = started + TURN_MS;
			for (let i = 0; i < groups.length; i++) {
				const group = groups[i];
				// What is accepted goes out before the copies are put at risk again.
				const now = i === 0 ? started : monotonicNow();
				const turn = i === 0 || (now < until && !(accepted.length > 0 && owes(group.edits[0].ctx.ws)));
				const later = turn ? await stage(rec, name, state, config, group, accepted, refused, now, until) : group.edits;
				if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
				if (later.length === 0) continue;
				postpone(state, groups, i, turn, later);
				break;
			}
			if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
			for (const part of accepted) part.merged = mergeWithin(part.updates, rec.maxUpdateBytes);
			const updates = accepted.flatMap(part => part.merged);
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
		error = new LiveError('INTERNAL_ERROR', 'Document admission failed');
	}
	edit.settle(error, again || retryable.has(/** @type {object} */ (error)));
}

/**
 * Whether a connection may cost another failed attempt. A refused edit spoils
 * the copies, and building them again costs the size of the document however
 * small the edit was. Without a bound one writer could keep the server busy
 * with a few bytes at a time. It follows the connection, not the document, so
 * nobody else is held up and another document or mount brings nothing back.
 * @param {object} ws
 */
function mayFail(ws) {
	return !owes(ws) || refusals.get(ws).left > 0;
}

/** Whether a connection has not made up yet for what its refused edits cost. @param {object} ws */
function owes(ws) {
	const entry = refusals.get(ws);
	if (!entry) return false;
	if (allowance(entry, monotonicNow()) < REFUSED_MS) return true;
	refusals.delete(ws);
	return false;
}

/** @param {{ left: number, at: number }} entry @param {number} now */
function allowance(entry, now) {
	entry.left = Math.min(REFUSED_MS, entry.left + (now - entry.at) * REFUSED_SHARE);
	entry.at = now;
	return entry.left;
}

/** @param {object} ws @param {number} ms */
function charge(ws, ms) {
	const now = monotonicNow();
	let entry = refusals.get(ws);
	if (!entry) refusals.set(ws, entry = { left: REFUSED_MS, at: now });
	entry.left = Math.max(-MAX_DEBT_MS, allowance(entry, now) - ms);
}

/**
 * Count time that nothing else could run, for all documents together. After a
 * turn's worth of it, whoever goes on waits for `resting` until other work ran.
 * @param {number} ms
 */
function work(ms) {
	worked = Math.max(0, worked + ms);
	if (worked < TURN_MS || resting) return;
	resting = new Promise(done => setImmediateTimer(() => {
		resting = null;
		worked = 0;
		done();
	}));
}

/**
 * Put the edits that a batch did not get to back into the queue, behind the
 * writers who have not had a turn. Edits of one mount stay in order.
 * @param {DocAdmissions} state @param {EditGroup[]} groups @param {number} at the first group with edits left
 * @param {boolean} turn whether that group had a turn @param {DocEdit[]} later its remaining edits
 */
function postpone(state, groups, at, turn, later) {
	const had = new Set(groups.slice(0, turn ? at + 1 : at).map(group => group.owner));
	const [cut, ...rest] = groups.splice(at);
	const left = new Set(later);
	const edits = cut.edits.filter(edit => !left.has(edit));
	if (edits.length > 0) groups.push({ ...cut, edits });
	const back = [...later, ...rest.flatMap(group => group.edits)];
	for (const edit of back) count(state, edit, 1);
	const all = [...back, ...state.edits];
	state.edits = [...all.filter(edit => !had.has(edit.owner)), ...all.filter(edit => had.has(edit.owner))];
}

/**
 * New copies are at the expense of whoever spoiled the last ones, although
 * somebody else can be the first to need them.
 * @param {DocAdmissions} state @param {number} started
 */
function built(state, started) {
	const ms = monotonicNow() - started;
	if (state.spoiler) charge(state.spoiler, ms);
	work(ms);
}

/**
 * All that an authority holds. An adapter that counts what the order of a
 * build costs says in `pieces` when Yjs would take long to build it from one
 * update.
 * @param {any} rec @param {any} authority @param {string} name
 * @returns {{ diff: Uint8Array | null, pieces?: Uint8Array | null }}
 */
function wholeDocument(rec, authority, name) {
	return rec.applySyncAnswer ? authority.answerSync(name, null, false) : { diff: authority.diff(name, null) };
}

/**
 * Bring all that an authority holds into the validator's empty document.
 * Nothing else runs meanwhile.
 * @param {any} rec @param {Y.Doc} doc @param {{ diff: Uint8Array | null, pieces?: Uint8Array | null }} whole
 */
function fill(rec, doc, { diff, pieces }) {
	// Nested binary values alias the decoder input. A validator that keeps
	// or changes one must not reach bytes that are served or stored.
	const bytes = new Uint8Array(/** @type {Uint8Array} */ (diff));
	if (pieces) {
		// It refuses a document of another copy of yjs, before it changes
		// anything. As one update that gives the same document, only later.
		try { return rec.applySyncAnswer(doc, { diff: bytes, pieces }); } catch { /* as one update */ }
	}
	Y.applyUpdate(doc, bytes);
}

/**
 * Rebuild the copies from the served replica and what this batch accepted so
 * far. False when `ws` is given and may not cost another attempt by then.
 */
async function prepareCopies(rec, name, state, config, accepted, ws) {
	/** What the served replica said about its order holds for a fresh copy as well. @type {Uint8Array | null | undefined} */
	let pieces;
	if (!state.scratch) {
		const scratch = rec.createAuthority(rec.limits);
		await scratch.acquire(name);
		while (resting) await resting;
		if (ws && !mayFail(ws)) {
			scratch.destroy();
			return false;
		}
		const started = monotonicNow();
		const served = state.closed ? { diff: null } : wholeDocument(rec, rec.authority, name);
		const base = served.diff;
		if (base === null) {
			scratch.destroy();
			throw retry('UNAVAILABLE', 'Document was released');
		}
		pieces = served.pieces ?? null;
		state.scratch = scratch;
		const admit = (bytes, source) => {
			const result = scratch.admitUpdate(name, bytes, { source });
			if (!result.ok) throw rec.refusal(result.code, result.limit, result.actual);
		};
		if (base.length > EMPTY_BYTES) admit(base, 'cluster');
		for (const { updates } of accepted) for (const bytes of updates) admit(bytes, 'client');
		built(state, started);
	}
	if (config.validate && !state.candidate) {
		const { MergingDoc } = await import('./merging-doc.js');
		while (resting) await resting;
		if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
		const started = monotonicNow();
		state.candidate = new MergingDoc({ gc: rec.limits.gc ?? true });
		fill(rec, state.candidate, pieces === undefined
			? wholeDocument(rec, state.scratch, name)
			: { diff: state.scratch.diff(name, null), pieces });
		built(state, started);
	}
	state.spoiler = null;
	return true;
}

/**
 * Find out which edits of one mount can be accepted on top of `accepted`.
 * Edits that wait together are validated once, as one change. When that fails,
 * a search finds the first edit that made it invalid, so that the edits before
 * it are kept. A connection whose refused edits cost too much gets the rest
 * back undecided, and its client syncs and sends them again.
 * @returns {Promise<DocEdit[]>} the edits left when the turn is over
 */
async function stage(rec, name, state, config, group, accepted, refused, started, until) {
	let { edits } = group;
	const { ws } = edits[0].ctx;
	/** @type {DocEdit[]} Edits that lack an earlier one. */
	let early = [];
	let again = false, took = false;
	// So many of the edits fail together, the last of them on its own.
	let failing = Math.min(edits[0].failing ?? 0, edits.length);
	let error = null;
	for (;;) {
		if (edits.length === 0) {
			if (again || !took || early.length === 0) break;
			// What they lacked can have come after them.
			again = true;
			edits = early;
			early = [];
			failing = 0;
		}
		const ready = state.scratch && (state.candidate || !config.validate);
		if (!mayFail(ws) || !(ready || await prepareCopies(rec, name, state, config, accepted, ws))) {
			for (const edit of edits) refused.push({ edit, error: busy() });
			edits = [];
			break;
		}
		if (state.closed) throw retry('UNAVAILABLE', 'Document was released');
		if (!ready) started = monotonicNow();
		const result = tryEdits(rec, name, state, config, edits, failing > 1 ? failing >> 1 : failing || edits.length, early, until);
		const { tried, end } = result;
		if (!result.kept) {
			charge(ws, monotonicNow() - started);
			dropCopies(state);
			state.spoiler = ws;
			({ error } = result);
			const rest = edits.slice(end);
			if (tried.length === 1) {
				refused.push({ edit: tried[0], error });
				edits = rest;
				failing = 0;
			} else {
				edits = [...tried, ...rest];
				failing = tried.length;
			}
		} else {
			if (tried.length > 0) {
				accepted.push({ group, edits: tried, updates: result.updates, changed: result.changed, merged: [] });
				took = true;
			}
			edits = edits.slice(end);
			failing = Math.max(0, failing - end);
			const verdict = result.error ?? (failing === 1 ? error : null);
			if (verdict !== null) {
				if (result.error !== null) charge(ws, monotonicNow() - started);
				refused.push({ edit: edits[0], error: verdict });
				edits = edits.slice(1);
				failing = 0;
			}
		}
		const now = monotonicNow();
		work(now - started);
		started = now;
		if (now >= until && edits.length > 0) {
			edits[0].failing = failing;
			break;
		}
	}
	for (const edit of early) refused.push({ edit, error: missingEdits() });
	return edits;
}

/**
 * Apply up to `count` edits to the copies and check the result. The edits
 * before `end` are in `tried`, or in `early` when they lack an earlier one.
 * With `kept` the copies hold the tried edits, and an `error` is the reason
 * to refuse the edit at `end`. Otherwise it is the reason to refuse the tried
 * edits, and the copies are of no more use.
 * @returns {{ kept: boolean, tried: DocEdit[], end: number, error: unknown, updates: Uint8Array[], changed: boolean }}
 */
function tryEdits(rec, name, state, config, edits, count, early, until) {
	const { scratch } = state;
	/** @type {Uint8Array[]} */
	const updates = [];
	/** @type {DocEdit[]} */
	const tried = [];
	let ctx, error = null, end = 0, changed = false;
	for (; end < count; end++) {
		if (end > 0 && monotonicNow() >= until) break;
		const edit = edits[end];
		// Content that waits in a copy would spoil it and make every further edit cost more.
		let adds = state.known && follows(state.known, edit.bytes);
		if (adds === null && !(state.known && state.exact)) adds = follows(readState(state, name), edit.bytes);
		if (adds === null) {
			early.push(edit);
			continue;
		}
		const result = scratch.admitUpdate(name, edit.bytes, { source: 'client' });
		if (!result.ok) {
			if (result.code === 'UNLOADED' || result.code === 'DESTROYED') throw retry('UNAVAILABLE', 'Document was released');
			error = rec.refusal(result.code, result.limit, result.actual);
			break;
		}
		tried.push(edit);
		if (!result.applied) continue;
		updates.push(result.bytes);
		changed ||= !rec.sameBytes(result.bytes, edit.bytes);
		({ ctx } = edit);
		const { known } = state;
		adds.forEach((clock, client) => { known.set(client, clock); });
		state.exact = false;
		// Inserts of several writers that build on each other in a circle wait forever.
		if (adds.size > 1) {
			const now = readState(state, name);
			for (const [client, clock] of adds) {
				if ((now.get(client) ?? 0) < clock) return { kept: false, tried, end: end + 1, error: missingEdits(), updates: [], changed };
			}
		}
	}
	if (config.validate && updates.length > 0) {
		try { validate(state, config, name, updates, ctx); }
		catch (refusal) { return { kept: false, tried, end, error: refusal, updates: [], changed }; }
	}
	return { kept: true, tried, end, error, updates, changed };
}

/**
 * Read what the checking copy holds. That costs an entry for everybody who ever
 * wrote to the document, so accepted edits only add to what is known.
 * @param {DocAdmissions} state @param {string} name
 */
function readState(state, name) {
	state.exact = true;
	return state.known = Y.decodeStateVector(state.scratch.stateVector(name));
}

const missingEdits = () => retry('UNAVAILABLE', 'Document update is missing earlier edits');
const busy = () => retry('UNAVAILABLE', 'Too many refused document edits; sync and send again');

function validate(state, config, name, updates, ctx) {
	const doc = state.candidate;
	const apply = () => { for (const bytes of updates) Y.applyUpdate(doc, new Uint8Array(bytes)); };
	// Yjs reads the state of the whole document around each transaction.
	if (updates.length > 1) Y.transact(doc, apply); else apply();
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

/** @param {Map<number, number>} known @param {any} id of a struct, or the name of a root type, or null */
const lacks = (known, id) => id instanceof Y.ID && id.clock >= (known.get(id.client) ?? 0);

/** Whether a struct builds on content beyond `known`. */
function mustWait(struct, known) {
	return lacks(known, struct.origin) || lacks(known, struct.rightOrigin) || lacks(known, struct.parent) ||
		struct.id.clock > (known.get(struct.id.client) ?? 0);
}

/**
 * Whether all that a refused update would add builds on earlier edits that the
 * document does not have. The refusal then says nothing about the edit, only
 * that it came too early.
 * @param {Uint8Array | number[]} bytes @param {Uint8Array} stateVector of the document
 */
function onlyWaits(bytes, stateVector) {
	let waits = false;
	try {
		const { structs } = Y.decodeUpdate(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes));
		const known = Y.decodeStateVector(stateVector);
		for (const struct of structs) {
			if (struct instanceof Y.Skip || struct.id.clock + struct.length <= (known.get(struct.id.client) ?? 0)) continue;
			if (!mustWait(struct, known)) return false;
			waits = true;
		}
	} catch { return false; }
	return waits;
}

/**
 * `onlyWaits` for an edit that did not go through a queue.
 * @param {any} rec @param {string} name @param {Uint8Array | number[]} bytes
 */
export function cameTooEarly(rec, name, bytes) {
	const stateVector = rec.authority.stateVector(name);
	return stateVector !== null && onlyWaits(bytes, stateVector);
}

/**
 * How far an edit takes the state of its clients, or null when the document
 * lacks something that it builds on. An edit that cannot be read is left to the
 * authority.
 * @param {Map<number, number>} known the document's state @param {Uint8Array | number[]} bytes
 * @returns {Map<number, number> | null}
 */
function follows(known, bytes) {
	/** @type {Map<number, number>} */
	const own = new Map();
	let update;
	try { update = Y.decodeUpdate(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)); }
	catch { return own; }
	const { structs, ds } = update;
	// Structs come client by client, in the order they were made.
	let writer = -1, end = 0;
	for (let i = 0; i < structs.length; i++) {
		const struct = structs[i];
		if (struct instanceof Y.Skip) continue;
		const { client, clock } = struct.id;
		if (client !== writer) {
			if (writer !== -1) own.set(writer, end);
			writer = client;
			end = own.get(client) ?? known.get(client) ?? 0;
		}
		if (clock > end) return null;
		if (clock + struct.length > end) end = clock + struct.length;
	}
	if (writer !== -1) own.set(writer, end);
	const lacks = id => id instanceof Y.ID && id.clock >= (own.get(id.client) ?? known.get(id.client) ?? 0);
	// The order of the clients says nothing about who builds on whom.
	for (let i = 0; i < structs.length; i++) {
		const struct = structs[i];
		if (lacks(struct.origin) || lacks(struct.rightOrigin) || lacks(struct.parent)) return null;
	}
	if (ds.clients.size > 0) {
		for (const [client, ranges] of ds.clients) {
			const state = own.get(client) ?? known.get(client) ?? 0;
			for (const { clock, len } of ranges) if (clock + len > state) return null;
		}
	}
	return own;
}

/**
 * Merging scans every input for each struct it writes, so many inputs are
 * merged in small groups.
 * @param {Uint8Array[]} updates
 */
export function mergeUpdates(updates) {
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

/** Apply a decided change to the replica and send it to the subscribers. Its writer has it already unless the authority changed it. */
function serve(rec, name, state, { group, changed, merged }) {
	for (const bytes of merged) {
		const result = rec.authority.admitUpdate(name, bytes, { source: 'client' });
		if (result.applied) rec.broadcast(rec, name, result.bytes, changed || !rec.sameBytes(result.bytes, bytes) ? undefined : group.edits[0].ctx.ws);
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
			state.known = null;
		}
	}
	state.revision = stored.revision;
}

/** Combine the stored updates of a whole document. Superseded values in them count toward no limit. */
async function combine(rec, name, updates) {
	const whole = rec.createAuthority({ ...rec.limits, maxDocumentBytes: Number.MAX_SAFE_INTEGER, maxUpdateBytes: Number.MAX_SAFE_INTEGER });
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
 * What `validate` said about a stored document, under one code, so that the
 * page and the log know that the content was refused. The error of the
 * application is its cause.
 */
export class RefusedContent extends LiveError {
	/** @param {LiveError & { params?: any }} error */
	constructor(error) {
		super('VALIDATION', error.message, error.params && { params: error.params });
		this.cause = error;
	}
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
	await loadYjs();
	const scratch = rec.createAuthority(rec.limits);
	const doc = new Y.Doc({ gc: gc ?? true });
	try {
		await scratch.acquire(name);
		const result = scratch.admitUpdate(name, bytes, { source: 'cluster' });
		if (!result.ok) throw rec.refusal(result.code, result.limit, result.actual);
		fill(rec, doc, wholeDocument(rec, scratch, name));
		if (doc.store.pendingStructs || doc.store.pendingDs) throw missingEdits();
		try { checkResult(config.validate(null, doc, { topic: name, source: 'load' })); }
		catch (error) {
			// With these two the application asks for another try.
			if (!(error instanceof LiveError) || error.code === 'UNAVAILABLE' || error.code === 'OVERLOADED') throw error;
			throw new RefusedContent(error);
		}
		return bytes;
	} finally {
		doc.destroy();
		scratch.destroy();
	}
}
