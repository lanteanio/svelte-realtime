// When a worker takes a copy of an erased document for an old one: by time,
// after many erasures, from other workers, and when the shared store fails.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { live, configureForget, setOperationalEventSink, _resetCrdt } from '../src/server.js';
import { isBeforeErasure, lastErasure, learnDocErasure, markDocsErased, mayPredateErasure, shareDocErasures, syncTime } from '../src/server/doc-erasure.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const START = 1_800_000_000_000, MINUTE = 60_000;
let now;
beforeEach(() => { now = START; setRuntimeEnv({ clock: { wallEpoch: () => now } }); });
afterEach(() => { resetRuntimeEnv(); configureForget(null); _resetCrdt(); });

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
	expect(lastErasure('a')).toEqual({ at: START + 5, all: START + 5, until: START + 5 + MINUTE });
});

it('forgets no erasure silently when there are too many', async () => {
	const names = Array.from({ length: 50_001 }, (_, i) => 'doc' + i);
	await markDocsErased(names, undefined);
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
	expect([mayPredateErasure(alone, 0), mayPredateErasure(alone, START), mayPredateErasure(alone, START + 1), mayPredateErasure(lastErasure('b'), START)]).toEqual([true, false, false, false]);
	now += MINUTE;
	expect(mayPredateErasure(alone, 0)).toBe(false);

	shareDocErasures(memory());
	await markDocsErased(['c'], now);
	const cluster = lastErasure('c');
	now += 60 * MINUTE;
	expect([mayPredateErasure(cluster, 0), mayPredateErasure(cluster, cluster.at)]).toEqual([true, false]);
	// Each worker erases for itself later on: the peer has another time for it.
	await markDocsErased(['c'], undefined);
	const both = lastErasure('c');
	now += MINUTE;
	expect([mayPredateErasure(both, 0), mayPredateErasure(both, cluster.at)]).toEqual([true, false]);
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
		await board.__docSync(bob, copy, 1, null, START);
		expect(store.erasure).not.toHaveBeenCalled();
		store.erasure.mockResolvedValue({ at: START, until: START + MINUTE });
		const ann = page('ann');
		await expect(board.__docSync(ann, copy, 1, null, START)).rejects.toMatchObject({ message: 'Reopen the document after erasure' });
		expect(platform.sent).toEqual([expect.objectContaining({ ws: ann.ws, event: 'document-refusal' })]);
	} finally { restore(); }
});
