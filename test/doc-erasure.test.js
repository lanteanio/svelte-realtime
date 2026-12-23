// When a worker takes a copy of an erased document for an old one: by time,
// after many erasures, from other workers, and when the shared store fails.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { live, abandonForgetJob, configureForget, configureWebhooks, createDeadLetterStore, createForgetJobStore, listForgetJobs, resumeForgetJobs, setOperationalEventSink, _prepareHmr, _resetCrdt, _resetForget } from '../src/server.js';
import { _crdtDecls, _drainCrdtOnClose, _purgeCrdtDocs } from '../src/server/crdt.js';
import { closeDuringErasure, isBeforeErasure, isErasing, lastErasure, learnDocErasure, markDocsErased, distrustFor, newErasureTime, shareDocErasures, syncTime } from '../src/server/doc-erasure.js';
import { _closedWs } from '../src/server/state.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const START = 1_800_000_000_000, MINUTE = 60_000;
let now;
beforeEach(() => { now = START; setRuntimeEnv({ clock: { wallEpoch: () => now } }); });
afterEach(() => { resetRuntimeEnv(); _resetForget(); configureWebhooks({ deadLetter: false }); _resetCrdt(); });

/** The erasures that all workers share. */
function memory() {
	const known = new Map();
	return {
		known,
		markErased: vi.fn(async (digests, erasure) => { for (const digest of digests) known.set(digest, erasure); return true; }),
		erasure: vi.fn(async digest => known.get(digest) ?? null)
	};
}

it('refuses copies up to a minute after the erasure, and none that was synced here since', async () => {
	await markDocsErased(['a'], undefined);
	const stale = (synced, name = 'a') => isBeforeErasure(name, synced, false);
	expect([START - 1, START, START + MINUTE - 1, START + MINUTE].map(at => stale(at))).toEqual([true, true, true, false]);
	expect([undefined, 'x', NaN, {}].map(at => stale(at))).toEqual([true, true, true, true]);
	expect([stale(null), isBeforeErasure('a', 1, true), stale(1, 'b'), stale(undefined, 'b')]).toEqual([false, false, false, false]);
	expect(stale(syncTime('a'))).toBe(false);
	expect(syncTime('b')).toBe(START);
	now += 2 * MINUTE;
	expect(syncTime('a')).toBe(now);
});

it('never moves an erasure back', async () => {
	await markDocsErased(['a'], START + 5);
	await markDocsErased(['a'], START);
	await markDocsErased(['a'], START + 5);
	expect(lastErasure('a')).toEqual({ at: START + 5, all: START + 5, until: START + 5 + MINUTE });
	// A worker that comes to it late may have synced pages until now.
	await markDocsErased(['b'], START - 5 * MINUTE);
	expect(lastErasure('b').until).toBe(START);
});

it.each([false, true])('refuses pages from between two erasures when the first server was ahead (shared store: %s)', async (shares) => {
	const store = memory();
	if (shares) shareDocErasures(store);
	now += 30_000;
	await markDocsErased(['a'], shares ? await newErasureTime(['a', 'b']) : undefined);
	const between = syncTime('a');
	now -= 29_000;
	expect(isBeforeErasure('a', between, false)).toBe(false);
	if (shares) {
		// Also asked by a worker that has not heard of the first one.
		const { until } = lastErasure('a');
		_resetCrdt();
		shareDocErasures(store);
		const again = await newErasureTime(['b', 'a']);
		expect(again).toBe(START + 30_001);
		expect(await newErasureTime(['b'])).toBe(now);
		// Every worker marks it once.
		for (let worker = 0; worker < 3; worker++) await markDocsErased(['a'], again);
		expect(until).toBe(between);
	} else await markDocsErased(['a'], undefined);
	expect(isBeforeErasure('a', between, false)).toBe(true);
	expect(lastErasure('a')).toMatchObject({ at: START + 30_001, until: START + 30_001 + MINUTE });
});

it.each([undefined, START])('forgets no erasure silently when there are too many (asked of all workers: %s)', async (requested) => {
	const names = Array.from({ length: 50_001 }, (_, i) => 'doc' + i);
	await markDocsErased(names, requested);
	expect(names.every(name => isBeforeErasure(name, START, false))).toBe(true);
	expect(isBeforeErasure('doc0', syncTime('doc0'), false)).toBe(false);
	expect(isBeforeErasure('other', START, false)).toBe(true);
	now += 2 * MINUTE;
	expect(isBeforeErasure('other', now, false)).toBe(false);
});

it('asks the shared store for what it forgot or never saw', async () => {
	const store = memory();
	shareDocErasures(store);
	const names = Array.from({ length: 50_001 }, (_, i) => 'doc' + i);
	await markDocsErased(['here'], undefined);
	expect(store.markErased).not.toHaveBeenCalled();
	await markDocsErased(names.slice(0, 49_999), START);
	expect(isBeforeErasure('other', START, false)).toBe(false);
	// The store does not have what this worker erased for itself.
	await markDocsErased(names.slice(49_999), START);
	expect(isBeforeErasure('here', START, false)).toBe(true);
	_resetCrdt();
	shareDocErasures(store);
	await markDocsErased(names, START);
	expect(isBeforeErasure('other', START, false)).toBe(false);
	expect(isBeforeErasure('doc0', START, false)).toBe(false);
	await learnDocErasure('doc0');
	expect(isBeforeErasure('doc0', START, false)).toBe(true);
	expect([...store.known.keys()].every(digest => /^[\w-]{43}$/.test(digest))).toBe(true);
	store.erasure.mockResolvedValueOnce({ at: START });
	await expect(learnDocErasure('doc1')).rejects.toThrow('no valid answer');
	vi.useFakeTimers();
	try {
		store.erasure.mockReturnValueOnce(new Promise(() => {}));
		const asked = expect(learnDocErasure('doc1')).rejects.toThrow('no valid answer');
		await vi.advanceTimersByTimeAsync(5000);
		await asked;
	} finally { vi.useRealTimers(); }
	store.markErased.mockResolvedValueOnce(false);
	await expect(markDocsErased(['x'], START)).rejects.toThrow('not recorded');
});

it('believes a peer that has not dropped the document only when it never will', async () => {
	await markDocsErased(['a'], undefined);
	const alone = lastErasure('a');
	now += 1000;
	expect([0, START, START + 1].map(at => distrustFor(alone, at))).toEqual([MINUTE - 1000, 0, 0]);
	expect(distrustFor(lastErasure('b'), START)).toBe(0);
	now += MINUTE;
	expect(distrustFor(alone, 0)).toBe(0);

	shareDocErasures(memory());
	await markDocsErased(['c'], now);
	const cluster = lastErasure('c');
	now += 60 * MINUTE;
	expect([0, cluster.at].map(at => distrustFor(cluster, at))).toEqual([Infinity, 0]);
	// Each worker erases for itself later on: the peer has another time for it.
	await markDocsErased(['c'], undefined);
	const both = lastErasure('c');
	now += MINUTE;
	expect([0, cluster.at].map(at => distrustFor(both, at))).toEqual([Infinity, 0]);
});

const EMPTY = [0];
const visitor = (platform, id) => ({ platform, ws: mockWs({ id }), user: { id }, abortSignal: new AbortController().signal });
const erase = (...crdt) => live.forget('ann', { tenantId: null, cascade: { crdt } });

it('tells each page once, and none that has closed the document or its connection', async () => {
	const board = live.doc({ topic: (_ctx, id) => 'board' + id, topicArgs: 1, guard: () => true });
	const platform = mockPlatform();
	const [ann, bob, eve] = ['ann', 'bob', 'eve'].map(id => visitor(platform, id));
	for (const [who, mount] of [[ann, 1], [ann, 2], [ann, 3], [bob, 1], [eve, 1]]) await board.__docSync(who, '1', EMPTY, mount);
	await board.__docSync(ann, '1', EMPTY, 1);
	await board.__docClose(ann, '1', 3);
	await board.__docClose(eve, '1', 1);
	_drainCrdtOnClose(bob.ws);
	const [{ generations }] = _crdtDecls.values();
	expect([...generations.get('board1').slots].map(({ ws }) => ws)).toEqual([ann.ws]);
	await erase('board1');
	expect(platform.sent.map(({ ws, data }) => [ws === ann.ws, data.mountId])).toEqual([[true, 1], [true, 2]]);
	// Open again, only the new mount is told.
	platform.sent.length = 0;
	await board.__docSync(ann, '1', EMPTY, 4);
	await erase('board1');
	expect(platform.sent.map(({ data }) => data.mountId)).toEqual([4]);
});

it('fails the erasure when the shared store does not take it, and does not repeat it for new content', async () => {
	const store = memory();
	shareDocErasures(store);
	const board = live.doc({ topic: 'board', guard: () => true });
	await board.__docSync(visitor(mockPlatform(), 'ann'), EMPTY, 1);
	store.markErased.mockRejectedValueOnce(new Error('down'));
	await expect(_purgeCrdtDocs(['board'], undefined, undefined, START)).rejects.toThrow('down');
	expect(await _purgeCrdtDocs(['board'], undefined, undefined, START)).toBe(0);

	const holders = { done: new Set(), failed: new Set(), never: new Set(), known: new Set(), scoped: false };
	await _purgeCrdtDocs(['board'], holders, undefined, START + 1);
	store.markErased.mockClear();
	await _purgeCrdtDocs(['board'], { ...holders, scoped: true }, undefined, START + 2);
	expect(store.markErased).not.toHaveBeenCalled();
});

it.each([
	['mount', (board, ann) => board.__docClose(ann, 1), 'Document mount closed during sync'],
	['connection', (_board, ann) => { _closedWs.add(ann.ws); }, 'WebSocket closed during document sync'],
	['declaration', () => { _prepareHmr(); live.doc({ topic: 'board', guard: () => true }); }, 'Document declaration changed; retry sync']
])('opens nothing for a %s that ended while the shared store was asked', async (_what, end, message) => {
	const store = memory(), answer = Promise.withResolvers();
	store.erasure.mockReturnValue(answer.promise);
	shareDocErasures(store);
	const load = vi.fn(() => null);
	const board = live.doc({ topic: 'board', guard: () => true, persist: { load, store() {} } });
	const ann = visitor(mockPlatform(), 'ann');
	const synced = board.__docSync(ann, EMPTY, 1).catch(error => error.message);
	await expect.poll(() => store.erasure.mock.calls.length).toBe(1);
	await end(board, ann);
	answer.resolve(null);
	expect(await synced).toBe(message);
	expect(load).not.toHaveBeenCalled();
});

it('gives up on a sync whose erasure takes too long', async () => {
	const load = vi.fn(() => null);
	const board = live.doc({ topic: 'board', guard: () => true, persist: { load, store() {} } });
	const open = closeDuringErasure(['board']);
	vi.useFakeTimers();
	try {
		const synced = expect(board.__docSync(visitor(mockPlatform(), 'ann'), EMPTY, 1)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Document is being erased; retry sync' });
		await vi.advanceTimersByTimeAsync(5000);
		await synced;
		expect(load).not.toHaveBeenCalled();
	} finally { vi.useRealTimers(); }
	open();
	await board.__docSync(visitor(mockPlatform(), 'ann'), EMPTY, 1);
});

it('keeps nothing of a document that the store lost when its pages are gone', async () => {
	const data = new Map();
	const board = live.doc({ topic: 'board', guard: () => true, admissionStore: {
		load: name => data.get(name) ?? null,
		commit(name, { revision, snapshot }) { data.set(name, { revision, updates: [snapshot()], complete: true }); return true; }
	} });
	const doc = new Y.Doc(), platform = mockPlatform();
	doc.getMap('root').set('from', 'ann');
	const [ann, bob] = ['ann', 'bob'].map(id => visitor(platform, id));
	for (const who of [ann, bob]) await board.__docSync(who, EMPTY, 1);
	await board.__docUpdate(ann, Array.from(Y.encodeStateAsUpdate(doc)), 1);
	data.clear();
	await expect(board.__docSync(visitor(platform, 'eve'), EMPTY, 1)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
	const [rec] = _crdtDecls.values();
	expect(rec.lost.get('board').size).toBe(2);
	await board.__docClose(ann, 1);
	_drainCrdtOnClose(bob.ws);
	expect(rec.lost.size).toBe(0);
});

describe('a stored copy that could not be deleted', () => {
	/** An erasure whose `purgeUser` failed, and a page that wants to open the document. */
	async function failed() {
		let copy = null, away = true;
		const store = { async purgeUser() { if (away) throw new Error('away'); copy = null; return 1; } };
		const jobs = createForgetJobStore();
		configureForget({ store, jobs });
		const load = vi.fn(() => copy);
		const board = live.doc({ topic: 'board', guard: () => true, persist: { load, store() {} } });
		const doc = new Y.Doc();
		doc.getMap('root').set('from', 'ann');
		copy = Y.encodeStateAsUpdate(doc);
		const { job } = await erase('board').catch(error => error);
		const opens = async () => {
			const seen = new Y.Doc();
			Y.applyUpdate(seen, Buffer.from((await board.__docSync(visitor(mockPlatform(), 'bob'), EMPTY, 1)).diff, 'base64'));
			return seen.getMap('root').toJSON();
		};
		/** Resolves with 'closed' while the sync only waits. */
		const tried = async () => {
			const opened = opens().catch(error => error.message);
			const state = await Promise.race([opened, new Promise(done => setTimeout(done, 50, 'closed'))]);
			return { state, opened };
		};
		return { job, jobs, store, load, tried, back: () => { away = false; } };
	}
	const later = () => { now += 24 * 60 * MINUTE; };

	it('is not opened before a later run has deleted it', async () => {
		const { job, load, tried, back } = await failed();
		const { state, opened } = await tried();
		expect(state).toBe('closed');
		later();
		expect(await resumeForgetJobs({ id: job })).toMatchObject({ failed: 1 });
		expect((await tried()).state).toBe('closed');
		expect(load).not.toHaveBeenCalled();
		back();
		later();
		expect(await resumeForgetJobs({ id: job })).toMatchObject({ completed: 1 });
		expect(await opened).toEqual({});
	});

	it.each([
		['its job is abandoned', ({ job }) => abandonForgetJob(job)],
		['the settings are cleared', () => { configureForget(null); }]
	])('is opened again when %s', async (_when, end) => {
		const erasure = await failed();
		expect((await erasure.tried()).state).toBe('closed');
		await end(erasure);
		expect((await erasure.tried()).state).toEqual({ from: 'ann' });
	});

	it('stays closed while the job goes on because it could not be abandoned', async () => {
		const { job, jobs, tried } = await failed();
		vi.spyOn(jobs, 'abandon').mockRejectedValueOnce(new Error('down'));
		await expect(abandonForgetJob(job)).rejects.toMatchObject({ code: 'FORGET_JOB_FAILED' });
		expect((await tried()).state).toBe('closed');
	});

	it('is opened when a new erasure has deleted it, although nobody resumed the first one', async () => {
		const { job, tried, back } = await failed();
		const other = closeDuringErasure(['other']);
		back();
		await erase('other');
		expect((await tried()).state).toBe('closed');
		// Another step of it may fail.
		configureWebhooks({ deadLetter: Object.assign(createDeadLetterStore(), { purgeUser() { throw new Error('away'); } }) });
		await expect(erase('board', 'other', 'board')).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		expect((await tried()).state).toEqual({});
		expect(await listForgetJobs({ status: 'failed' })).toMatchObject([{ id: job }]);
		other();
	});

	it('is opened after an erasure that names the document twice', async () => {
		const { tried, back } = await failed();
		back();
		await erase('board', 'board');
		expect((await tried()).state).toEqual({});
	});

	it('is not opened while a save that brings it back is still running', async () => {
		let copy = null, land, away = true;
		configureForget({ jobs: true, timeoutMs: 40, store: { async purgeUser() { if (away) throw new Error('away'); copy = null; return 1; } } });
		const saving = Promise.withResolvers();
		const board = live.doc({ topic: 'board', guard: () => true, debounceWait: 1, debounceMaxWait: 2, persist: {
			load: () => copy,
			store: (_name, bytes) => { saving.resolve(); return new Promise((done) => { land = () => { copy = Uint8Array.from(bytes); done(); }; }); }
		} });
		const ann = visitor(mockPlatform(), 'ann'), doc = new Y.Doc();
		doc.getMap('root').set('from', 'ann');
		await board.__docSync(ann, EMPTY, 1);
		await board.__docUpdate(ann, Array.from(Y.encodeStateAsUpdate(doc)), 1);
		await saving.promise;
		const { job } = await erase('board').catch(error => error);
		away = false;
		const [{ local }] = await listForgetJobs();
		expect(local.open).toEqual(['crdtDocs', 'durable']);
		now += 1000;
		// The stored copy is deleted, but the save goes on.
		expect(await resumeForgetJobs({ id: job })).toMatchObject({ results: [{ steps: 'local', status: 'failed' }, { steps: 'shared', status: 'completed' }] });
		expect(isErasing('board')).toBe(true);
		land();
		later();
		expect(await resumeForgetJobs({ id: job })).toMatchObject({ results: [{ steps: 'local', status: 'completed' }, { status: 'skipped' }] });
		expect(copy).toBeNull();
		await expect.poll(() => isErasing('board')).toBe(false);
	});

	it('is opened when another process has finished the job', async () => {
		vi.useFakeTimers();
		try {
			const { job, jobs } = await failed();
			await vi.advanceTimersByTimeAsync(30_000);
			expect(isErasing('board')).toBe(true);
			later();
			await jobs.claim({ id: job, runId: 'other', leaseMs: 1000 });
			await jobs.complete({ id: job, runId: 'other', rowsAffected: 1 });
			await vi.advanceTimersByTimeAsync(30_000);
			expect(isErasing('board')).toBe(false);
			expect(vi.getTimerCount()).toBe(0);
		} finally { vi.useRealTimers(); }
	});
});

it('forgets to ask again for a document that is dropped meanwhile', async () => {
	vi.useFakeTimers();
	try {
		const relay = { onMessage: vi.fn(), relayUpdate: vi.fn(), requestSync: vi.fn(), sendSyncReply: vi.fn() };
		const platform = Object.assign(mockPlatform(), { crdt: relay });
		const board = live.doc({ topic: 'board', guard: () => true });
		const ann = visitor(platform, 'ann');
		await board.__docSync(ann, EMPTY, 1);
		const [key] = relay.requestSync.mock.calls[0];
		await erase('board');
		await board.__docSync(ann, EMPTY, 1);
		relay.onMessage.mock.calls[0][0].onUpdate(key, 'board', EMPTY);
		await erase('board');
		await board.__docSync(ann, EMPTY, 1);
		relay.requestSync.mockClear();
		now += MINUTE;
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(relay.requestSync).not.toHaveBeenCalled();
	} finally { vi.useRealTimers(); }
});

it('asks the other workers again for what it did not believe after an erasure of each worker for itself', async () => {
	vi.useFakeTimers();
	try {
		const relay = { onMessage: vi.fn(), relayUpdate: vi.fn(), requestSync: vi.fn(), sendSyncReply: vi.fn() };
		const platform = Object.assign(mockPlatform(), { crdt: relay });
		const board = live.doc({ topic: 'board', guard: () => true, persist: { load: () => null, store() {} } });
		const ann = visitor(platform, 'ann');
		await board.__docSync(ann, EMPTY, 1);
		const [key] = relay.requestSync.mock.calls[0];
		await erase('board');
		await board.__docSync(ann, EMPTY, 1);
		const [tagged] = relay.requestSync.mock.calls[1];
		expect(tagged).toBe('\0' + START + '\0' + key);
		const [{ hasTopic, onUpdate, onSyncRequest, onSyncReply }] = relay.onMessage.mock.calls[0];
		const doc = new Y.Doc();
		doc.getMap('root').set('from', 'peer');
		const content = Array.from(Y.encodeStateAsUpdate(doc));
		const read = async () => {
			const seen = new Y.Doc();
			Y.applyUpdate(seen, Buffer.from((await board.__docSync(ann, EMPTY, 1)).diff, 'base64'));
			return seen.getMap('root').toJSON();
		};
		onUpdate(key, 'board', content);
		onSyncReply(key, 'board', content);
		expect(await read()).toEqual({});
		expect([key, tagged, '\0' + (START + 1) + '\0' + key].map(asked => hasTopic(asked, 'board'))).toEqual([false, true, false]);
		now += MINUTE;
		await vi.advanceTimersByTimeAsync(MINUTE);
		expect(relay.requestSync.mock.calls.slice(2)).toEqual([[tagged, 'board', expect.anything()]]);
		onSyncReply(key, 'board', content);
		expect(await read()).toEqual({ from: 'peer' });
		// A worker that has dropped it later gets the content under the name it has here, and will not take it.
		onSyncRequest('\0' + (START + 1) + '\0' + key, 'board', EMPTY, 'other');
		expect(relay.sendSyncReply.mock.calls.map(([name]) => name)).toEqual([tagged]);
	} finally { vi.useRealTimers(); }
});

it('opens an empty page but keeps a copy waiting while the shared store fails', async () => {
	const events = [];
	const restore = setOperationalEventSink(({ event, severity }) => events.push([event, severity]));
	try {
		const store = memory();
		store.erasure.mockRejectedValue(new Error('down'));
		shareDocErasures(store);
		const board = live.doc({ topic: 'board', guard: () => true });
		const platform = mockPlatform();
		const page = id => ({ platform, ws: mockWs({ id }), user: { id }, abortSignal: new AbortController().signal });
		const doc = new Y.Doc();
		doc.getMap('root').set('mine', 1);
		const copy = Array.from(Y.encodeStateVector(doc));
		await expect(board.__docSync(page('ann'), copy, 1, null, START)).rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'Document erasures could not be read; retry sync' });
		expect(platform.sent).toEqual([]);
		const bob = page('bob');
		expect(await board.__docSync(bob, [0], 1)).toMatchObject({ syncedAt: START });
		expect(events).toEqual([['doc.erasure.unknown', 'warn']]);
		// A page that has it open here needs no answer.
		store.erasure.mockClear();
		await board.__docSync(page('eve'), EMPTY, 1);
		await board.__docSync(bob, copy, 1, null, START);
		expect(store.erasure).not.toHaveBeenCalled();
		store.erasure.mockResolvedValue({ at: START, until: START + MINUTE });
		const ann = page('ann');
		await expect(board.__docSync(ann, copy, 1, null, START)).rejects.toMatchObject({ message: 'Reopen the document after erasure' });
		expect(platform.sent).toEqual([expect.objectContaining({ ws: ann.ws, event: 'document-refusal' })]);
	} finally { restore(); }
});
