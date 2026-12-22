import { describe, it, expect, vi, beforeEach } from 'vitest';

const topicListeners = new Map();
const sendQueuedFn = vi.fn();
const statusCallbacks = new Set();

vi.mock('svelte-adapter-uws/client', () => ({
	connect: () => ({
		send: sendQueuedFn,
		sendQueued: sendQueuedFn,
		bufferedAmount: 0,
		on: (topic) => ({
			subscribe(fn) {
				if (!topicListeners.has(topic)) topicListeners.set(topic, new Set());
				topicListeners.get(topic).add(fn);
				return () => { topicListeners.get(topic)?.delete(fn); };
			}
		}),
		status: {
			subscribe(fn) {
				statusCallbacks.add(fn);
				fn('open');
				return () => statusCallbacks.delete(fn);
			}
		},
		failure: { subscribe(fn) { fn(null); return () => {}; } },
		denials: { subscribe(fn) { fn(null); return () => {}; } },
		onRequest: () => () => {},
		onDerived: () => ({ subscribe: () => () => {} })
	}),
	on: (topic) => ({
		subscribe(fn) {
			if (!topicListeners.has(topic)) topicListeners.set(topic, new Set());
			topicListeners.get(topic).add(fn);
			return () => { topicListeners.get(topic)?.delete(fn); };
		}
	}),
	status: {
		subscribe(fn) {
			statusCallbacks.add(fn);
			fn('open');
			return () => statusCallbacks.delete(fn);
		}
	},
	failure: { subscribe(fn) { fn(null); return () => {}; } },
	denials: { subscribe(fn) { fn(null); return () => {}; } },
	onRequest: () => () => {},
	onDerived: () => ({ subscribe: () => () => {} }),
	setTopicManaged: () => {}
}));

import { __stream } from '../src/client.js';

const flush = () => new Promise((r) => setTimeout(r, 0));

function emit(topic, envelope) {
	const set = topicListeners.get(topic);
	if (!set) return;
	for (const fn of [...set]) fn(envelope);
}

function answerRpc(id, data) {
	emit('__rpc', { event: id, data });
}

function deferred() {
	let resolve, reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

/** The last frame sent for a stream. Streams that reconnect together share a batch. */
function lastFrame(path) {
	return sendQueuedFn.mock.calls.flatMap(([frame]) => frame.batch ?? [frame]).findLast((frame) => frame.rpc === path);
}

async function openStream(path, topic, initial, options = {}, responseExtra = {}) {
	const store = __stream(path, options);
	const values = [];
	const unsub = store.subscribe((v) => values.push(v));
	await flush();
	const sent = lastFrame(path);
	answerRpc(sent.id, {
		ok: true,
		data: initial,
		topic,
		merge: options.merge || 'crud',
		key: options.key || 'id',
		...responseExtra
	});
	return { store, values, unsub, last: () => values.at(-1) };
}

async function loadPage(store, page, extra = {}) {
	const p = store.loadMore();
	const sent = sendQueuedFn.mock.calls.at(-1)[0];
	answerRpc(sent.id, { ok: true, data: page, hasMore: false, cursor: null, ...extra });
	return p;
}

beforeEach(() => {
	sendQueuedFn.mockClear();
});

describe('optimistic confirmation polarity and FIFO overlapping same-key mutations', () => {
	it('does not resurrect an optimistic crud delete on concurrent server updated or created', async () => {
		const ctx = await openStream('opt/del-resurrect', 't-del-resurrect', [
			{ id: 1, title: 'orig' },
			{ id: 2, title: 'keep' }
		]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'deleted', data: { id: 1 } });
		expect(ctx.last()).toEqual([{ id: 2, title: 'keep' }]);

		// Concurrent server update and create on row 1 must NOT confirm the in-flight delete.
		emit('t-del-resurrect', { event: 'updated', data: { id: 1, title: 'other-edit' } });
		expect(ctx.last()).toEqual([{ id: 2, title: 'keep' }]);
		emit('t-del-resurrect', { event: 'created', data: { id: 1, title: 'other-create' } });
		expect(ctx.last()).toEqual([{ id: 2, title: 'keep' }]);

		// Server delete confirms the delete; settling keeps row 1 deleted.
		emit('t-del-resurrect', { event: 'deleted', data: { id: 1 } });
		expect(ctx.last()).toEqual([{ id: 2, title: 'keep' }]);
		d.resolve('ok');
		await m;
		expect(ctx.last()).toEqual([{ id: 2, title: 'keep' }]);
		ctx.unsub();
	});

	it('does not confirm an optimistic crud created/updated on server deleted', async () => {
		const ctx = await openStream('opt/create-del', 't-create-del', [{ id: 1, title: 'v0' }]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'created', data: { id: 1, title: 'mine' } });
		expect(ctx.last()).toEqual([{ id: 1, title: 'mine' }]);

		// Concurrent delete for the same key must NOT drop the optimistic create while in flight.
		emit('t-create-del', { event: 'deleted', data: { id: 1 } });
		expect(ctx.last()).toEqual([{ id: 1, title: 'mine' }]);

		// Confirming create lands, then RPC resolves.
		emit('t-create-del', { event: 'created', data: { id: 1, title: 'mine' } });
		d.resolve('ok');
		await m;
		expect(ctx.last()).toEqual([{ id: 1, title: 'mine' }]);
		ctx.unsub();
	});

	it('does not snap overlapping same-key mutations backwards on first server confirmation', async () => {
		const ctx = await openStream('opt/overlap', 't-overlap', [{ id: 1, title: 'v0' }]);
		const d1 = deferred();
		const d2 = deferred();
		const m1 = ctx.store.mutate(() => d1.promise, { event: 'updated', data: { id: 1, title: 'v1' } });
		const m2 = ctx.store.mutate(() => d2.promise, { event: 'updated', data: { id: 1, title: 'v2' } });
		expect(ctx.last()).toEqual([{ id: 1, title: 'v2' }]);

		// Server confirms m1 first -> m2 must stay overlaid, NEVER snapping back to v1.
		emit('t-overlap', { event: 'updated', data: { id: 1, title: 'v1' } });
		expect(ctx.last()).toEqual([{ id: 1, title: 'v2' }]);

		d1.resolve('ok');
		await m1;
		expect(ctx.last()).toEqual([{ id: 1, title: 'v2' }]);

		// Server confirms m2 -> stays v2.
		emit('t-overlap', { event: 'updated', data: { id: 1, title: 'v2' } });
		expect(ctx.last()).toEqual([{ id: 1, title: 'v2' }]);

		d2.resolve('ok');
		await m2;
		expect(ctx.last()).toEqual([{ id: 1, title: 'v2' }]);
		ctx.unsub();
	});

	it('keeps presence leave and cursor remove from resurrecting on concurrent join/update', async () => {
		const p = await openStream('opt/pres-leave', 't-pres-leave', [{ key: 'u1', name: 'Alice' }], { merge: 'presence' });
		const dp = deferred();
		const mp = p.store.mutate(() => dp.promise, { event: 'leave', data: { key: 'u1' } });
		expect(p.last()).toEqual([]);

		emit('t-pres-leave', { event: 'join', data: { key: 'u1', name: 'Alice' } });
		expect(p.last()).toEqual([]);
		emit('t-pres-leave', { event: 'update', data: { key: 'u1', typing: true } });
		expect(p.last()).toEqual([]);
		emit('t-pres-leave', { event: 'leave', data: { key: 'u1' } });
		dp.resolve('ok');
		await mp;
		expect(p.last()).toEqual([]);
		p.unsub();

		const c = await openStream('opt/cur-rem', 't-cur-rem', [{ key: 'u1', x: 1 }], { merge: 'cursor' });
		const dc = deferred();
		const mc = c.store.mutate(() => dc.promise, { event: 'remove', data: { key: 'u1' } });
		expect(c.last()).toEqual([]);

		emit('t-cur-rem', { event: 'update', data: { key: 'u1', x: 2 } });
		expect(c.last()).toEqual([]);
		emit('t-cur-rem', { event: 'remove', data: { key: 'u1' } });
		dc.resolve('ok');
		await mc;
		expect(c.last()).toEqual([]);
		c.unsub();
	});
});

describe('relative function mutators do not double-apply or flicker', () => {
	it('confirms single-row relative crud toggle without flipping back before RPC settles', async () => {
		const ctx = await openStream('opt/rel-toggle', 't-rel-toggle', [{ id: 1, done: false }]);
		const d = deferred();
		const m = ctx.store.mutate(
			() => d.promise,
			(list) => list.map((t) => (t.id === 1 ? { ...t, done: !t.done } : t))
		);
		expect(ctx.last()).toEqual([{ id: 1, done: true }]);

		// Server publishes the committed toggle before the RPC promise resolves.
		emit('t-rel-toggle', { event: 'updated', data: { id: 1, done: true } });
		// Must NOT double-toggle back to false!
		expect(ctx.last()).toEqual([{ id: 1, done: true }]);

		d.resolve('ok');
		await m;
		expect(ctx.last()).toEqual([{ id: 1, done: true }]);
		ctx.unsub();
	});

	it('handles two overlapping relative toggles on the same row cleanly in FIFO order', async () => {
		const ctx = await openStream('opt/rel-double', 't-rel-double', [{ id: 1, done: false }]);
		const d1 = deferred();
		const d2 = deferred();
		const toggle = (list) => list.map((t) => (t.id === 1 ? { ...t, done: !t.done } : t));
		const m1 = ctx.store.mutate(() => d1.promise, toggle);
		expect(ctx.last()).toEqual([{ id: 1, done: true }]);
		const m2 = ctx.store.mutate(() => d2.promise, toggle);
		expect(ctx.last()).toEqual([{ id: 1, done: false }]);

		// First toggle confirms -> m2 still overlays on top of done: true -> stays false.
		emit('t-rel-double', { event: 'updated', data: { id: 1, done: true } });
		expect(ctx.last()).toEqual([{ id: 1, done: false }]);
		d1.resolve('ok');
		await m1;
		expect(ctx.last()).toEqual([{ id: 1, done: false }]);

		// Second toggle confirms -> stays false.
		emit('t-rel-double', { event: 'updated', data: { id: 1, done: false } });
		expect(ctx.last()).toEqual([{ id: 1, done: false }]);
		d2.resolve('ok');
		await m2;
		expect(ctx.last()).toEqual([{ id: 1, done: false }]);
		ctx.unsub();
	});

	it('preserves multi-row function mutator overlay until every touched key is confirmed', async () => {
		const ctx = await openStream('opt/multi-row', 't-multi-row', [
			{ id: 1, done: false },
			{ id: 2, done: false }
		]);
		const d = deferred();
		const m = ctx.store.mutate(
			() => d.promise,
			(list) => list.map((t) => ({ ...t, done: true }))
		);
		expect(ctx.last()).toEqual([{ id: 1, done: true }, { id: 2, done: true }]);

		// Only row 1 arrives from server -> row 2 must NOT lose its optimistic done: true!
		emit('t-multi-row', { event: 'updated', data: { id: 1, done: true } });
		expect(ctx.last()).toEqual([{ id: 1, done: true }, { id: 2, done: true }]);

		// Row 2 arrives -> both confirmed.
		emit('t-multi-row', { event: 'updated', data: { id: 2, done: true } });
		expect(ctx.last()).toEqual([{ id: 1, done: true }, { id: 2, done: true }]);

		d.resolve('ok');
		await m;
		expect(ctx.last()).toEqual([{ id: 1, done: true }, { id: 2, done: true }]);
		ctx.unsub();
	});

	it('does not confirm a filter-delete function mutator on concurrent server updated', async () => {
		const ctx = await openStream('opt/fn-del', 't-fn-del', [{ id: 1, title: 'a' }, { id: 2, title: 'b' }]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, (list) => list.filter((t) => t.id !== 1));
		expect(ctx.last()).toEqual([{ id: 2, title: 'b' }]);

		emit('t-fn-del', { event: 'updated', data: { id: 1, title: 'edited' } });
		expect(ctx.last()).toEqual([{ id: 2, title: 'b' }]);

		emit('t-fn-del', { event: 'deleted', data: { id: 1 } });
		d.resolve('ok');
		await m;
		expect(ctx.last()).toEqual([{ id: 2, title: 'b' }]);
		ctx.unsub();
	});

	it('allows a second same-key mutation to confirm after a multi-row function mutator already confirmed that key', async () => {
		const ctx = await openStream('opt/multi-then-single', 't-multi-then-single', [
			{ id: 1, done: false },
			{ id: 2, done: false }
		]);
		const d1 = deferred();
		const d2 = deferred();
		const m1 = ctx.store.mutate(() => d1.promise, (list) => list.map((t) => ({ ...t, done: true })));
		const m2 = ctx.store.mutate(() => d2.promise, (list) => list.map((t) => (t.id === 1 ? { ...t, done: !t.done } : t)));
		expect(ctx.last()).toEqual([{ id: 1, done: false }, { id: 2, done: true }]);

		// Server confirms row 1 from m1, then confirms row 1 from m2 while row 2 is still pending.
		emit('t-multi-then-single', { event: 'updated', data: { id: 1, done: true } });
		emit('t-multi-then-single', { event: 'updated', data: { id: 1, done: false } });
		// Row 2 arrives and completes m1 -> m2 must already be confirmed and not double-toggle row 1!
		emit('t-multi-then-single', { event: 'updated', data: { id: 2, done: true } });
		expect(ctx.last()).toEqual([{ id: 1, done: false }, { id: 2, done: true }]);

		d1.resolve('ok');
		d2.resolve('ok');
		await Promise.all([m1, m2]);
		expect(ctx.last()).toEqual([{ id: 1, done: false }, { id: 2, done: true }]);
		ctx.unsub();
	});

	it('does not let a keyless event entry block confirmation of later keyed mutations', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const ctx = await openStream('opt/keyless-noblock', 't-keyless-noblock', [{ id: 1, done: false }]);
			const d1 = deferred();
			const d2 = deferred();
			const m1 = ctx.store.mutate(() => d1.promise, { event: 'created', data: { title: 'missing-id' } });
			const m2 = ctx.store.mutate(() => d2.promise, (list) => list.map((t) => (t.id === 1 ? { ...t, done: !t.done } : t)));
			expect(ctx.last()).toEqual([{ id: 1, done: true }]);

			emit('t-keyless-noblock', { event: 'updated', data: { id: 1, done: true } });
			// m2 must confirm and NOT double-toggle back to false.
			expect(ctx.last()).toEqual([{ id: 1, done: true }]);

			d1.resolve('ok');
			d2.resolve('ok');
			await Promise.all([m1, m2]);
			expect(ctx.last()).toEqual([{ id: 1, done: true }]);
			ctx.unsub();
		} finally {
			warn.mockRestore();
		}
	});

	it('does not confirm a set mutation on a no-op server event', async () => {
		const s = await openStream('opt/set-noop', 't-set-noop', 0, { merge: 'set' });
		const d = deferred();
		const m = s.store.mutate(() => d.promise, (n) => n + 1);
		expect(s.last()).toBe(1);

		// Identical server value (modified: false) must not falsely confirm m.
		emit('t-set-noop', { event: 'set', data: 0 });
		expect(s.last()).toBe(1);

		emit('t-set-noop', { event: 'set', data: 1 });
		expect(s.last()).toBe(1);
		d.resolve('ok');
		await m;
		expect(s.last()).toBe(1);
		s.unsub();
	});

	it('an unchanged set supersedes pending writes but leaves later writes alone', async () => {
		const s = await openStream('opt/unchanged', 't-unchanged', 0, { merge: 'set' });
		try {
			const first = deferred();
			const second = deferred();
			const a = s.store.mutate(() => first.promise, (n) => n + 1);
			const b = s.store.mutate(() => second.promise, (n) => n + 2);
			emit('t-unchanged', { event: 'set', data: 0 });
			expect(s.last()).toBe(3);

			const third = deferred();
			const c = s.store.mutate(() => third.promise, (n) => n + 4);
			expect(s.last()).toBe(7);
			second.resolve();
			await b;
			expect(s.last()).toBe(5);
			first.resolve();
			await a;
			expect(s.last()).toBe(4);
			third.resolve();
			await c;
			expect(s.last()).toBe(4);
		} finally {
			s.unsub();
		}
	});

	it('does not double-apply relative function mutator on set or latest streams', async () => {
		const s = await openStream('opt/set-inc', 't-set-inc', 0, { merge: 'set' });
		const d1 = deferred();
		const d2 = deferred();
		const m1 = s.store.mutate(() => d1.promise, (n) => n + 1);
		const m2 = s.store.mutate(() => d2.promise, (n) => n + 1);
		expect(s.last()).toBe(2);

		emit('t-set-inc', { event: 'set', data: 1 });
		expect(s.last()).toBe(2);
		emit('t-set-inc', { event: 'set', data: 2 });
		expect(s.last()).toBe(2);
		d1.resolve('ok');
		d2.resolve('ok');
		await Promise.all([m1, m2]);
		expect(s.last()).toBe(2);
		s.unsub();

		const l = await openStream('opt/lat-push', 't-lat-push', ['a'], { merge: 'latest', max: 10 });
		const dl = deferred();
		const ml = l.store.mutate(() => dl.promise, (rows) => [...rows, 'b']);
		expect(l.last()).toEqual(['a', 'b']);

		emit('t-lat-push', { event: 'msg', data: 'b' });
		expect(l.last()).toEqual(['a', 'b']);
		dl.resolve('ok');
		await ml;
		expect(l.last()).toEqual(['a', 'b']);
		l.unsub();
	});
});

describe('loadMore() ordering and max window for prepend and merge: latest', () => {
	it('crud with prepend: true places live creates at front and older loadMore pages at tail', async () => {
		const ctx = await openStream(
			'pag/crud-pre',
			't-crud-pre',
			[{ id: 20 }, { id: 19 }],
			{ merge: 'crud', key: 'id', prepend: true },
			{ hasMore: true, cursor: 'c1', prepend: true }
		);
		emit('t-crud-pre', { event: 'created', data: { id: 21 } });
		expect(ctx.last().map((r) => r.id)).toEqual([21, 20, 19]);

		await loadPage(ctx.store, [{ id: 18 }, { id: 17 }]);
		expect(ctx.last().map((r) => r.id)).toEqual([21, 20, 19, 18, 17]);
		ctx.unsub();
	});

	it('merge: latest with prepend: true prepends older pages without discarding them or evicting newest messages', async () => {
		const ctx = await openStream(
			'pag/latest-pre',
			't-latest-pre',
			['m4', 'm5', 'm6'],
			{ merge: 'latest', max: 3, prepend: true },
			{ hasMore: true, cursor: 'c1', max: 3, prepend: true }
		);
		// Live message appends at tail and trims from front under initial max: 3.
		emit('t-latest-pre', { event: 'msg', data: 'm7' });
		expect(ctx.last()).toEqual(['m5', 'm6', 'm7']);

		// loadMore prepends older chat history at front while keeping newest [m5, m6, m7] at tail!
		await loadPage(ctx.store, ['m2', 'm3', 'm4']);
		expect(ctx.last()).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7']);

		// Subsequent live message stays bounded at the expanded window (6) instead of nuking history.
		emit('t-latest-pre', { event: 'msg', data: 'm8' });
		expect(ctx.last()).toEqual(['m3', 'm4', 'm5', 'm6', 'm7', 'm8']);

		// Server refreshed restores configured max: 3.
		emit('t-latest-pre', { event: 'refreshed', data: ['r1', 'r2', 'r3', 'r4'] });
		expect(ctx.last()).toEqual(['r2', 'r3', 'r4']);
		ctx.unsub();
	});

	it('preserves expanded latest pagination window across incremental reconnect replies', async () => {
		const ctx = await openStream(
			'pag/latest-reconn',
			't-latest-reconn',
			['m4', 'm5', 'm6'],
			{ merge: 'latest', max: 3, prepend: true },
			{ hasMore: true, cursor: 'c1', max: 3, prepend: true, seq: 10, epoch: 1 }
		);
		await loadPage(ctx.store, ['m1', 'm2', 'm3']);
		expect(ctx.last()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);

		// Simulate reconnect resuming with incremental replay carrying server max: 3.
		for (const cb of statusCallbacks) cb('disconnected');
		for (const cb of statusCallbacks) cb('open');
		await vi.waitFor(() => expect(lastFrame('pag/latest-reconn').seq).toBe(10));
		answerRpc(lastFrame('pag/latest-reconn').id, {
			ok: true,
			topic: 't-latest-reconn',
			merge: 'latest',
			max: 3,
			prepend: true,
			replay: true,
			seq: 11,
			epoch: 1,
			data: [{ event: 'msg', data: 'm7', seq: 11, epoch: 1 }]
		});
		// Expanded window (6) stays intact instead of collapsing to 3.
		expect(ctx.last()).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7']);
		ctx.unsub();
	});

	it('merge: latest with prepend: false keeps paginated items instead of discarding page 1 under default max', async () => {
		const ctx = await openStream(
			'pag/latest-app',
			't-latest-app',
			['a1', 'a2', 'a3'],
			{ merge: 'latest', max: 3 },
			{ hasMore: true, cursor: 'c1', max: 3 }
		);
		await loadPage(ctx.store, ['a4', 'a5']);
		expect(ctx.last()).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
		ctx.unsub();
	});
});

describe('undo()/redo() while optimistic mutations are in flight', () => {
	it('disables and ignores undo/redo during in-flight mutate without overwriting server state', async () => {
		const ctx = await openStream('hist/queue', 't-hist-queue', [{ id: 1, v: 0 }]);
		ctx.store.enableHistory();
		emit('t-hist-queue', { event: 'updated', data: { id: 1, v: 1 } });
		expect(ctx.store.canUndo).toBe(true);

		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'updated', data: { id: 1, v: 2 } });
		expect(ctx.last()).toEqual([{ id: 1, v: 2 }]);
		expect(ctx.store.canUndo).toBe(false);
		expect(ctx.store.canRedo).toBe(false);

		// Calling undo/redo directly while queue > 0 is a no-op and never touches _serverValue.
		ctx.store.undo();
		expect(ctx.last()).toEqual([{ id: 1, v: 2 }]);
		ctx.store.redo();
		expect(ctx.last()).toEqual([{ id: 1, v: 2 }]);

		// Track synchronous canUndo observed inside store subscriber during drain.
		const observedCanUndo = [];
		const offObserve = ctx.store.subscribe(() => { observedCanUndo.push(ctx.store.canUndo); });

		// If the mutation rejects, rollback restores server state without polluting history
		// and re-enables canUndo before subscribers run.
		d.reject(new Error('fail'));
		await expect(m).rejects.toThrow('fail');
		expect(ctx.last()).toEqual([{ id: 1, v: 1 }]);
		expect(observedCanUndo.at(-1)).toBe(true);
		expect(ctx.store.canUndo).toBe(true);

		// Rejected optimistic value { id: 1, v: 2 } was never recorded: undo jumps straight to v: 0.
		ctx.store.undo();
		expect(ctx.last()).toEqual([{ id: 1, v: 0 }]);
		expect(ctx.store.canUndo).toBe(false);
		expect(ctx.store.canRedo).toBe(true);
		ctx.store.redo();
		expect(ctx.last()).toEqual([{ id: 1, v: 1 }]);
		offObserve();
		ctx.unsub();
	});
});

describe('keyed-stream snapshot deduplication and non-object guards', () => {
	it('deduplicates repeated keys in initial snapshot and ignores primitive rows without phantom zombies', async () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			const ctx = await openStream(
				'keyed/dedup',
				't-keyed-dedup',
				[{ id: 1, v: 'first' }, 'primitive-row', { id: 1, v: 'second' }, { id: 2, v: 'ok' }]
			);
			expect(ctx.last()).toEqual([{ id: 1, v: 'second' }, { id: 2, v: 'ok' }]);
			// Deleting id: 1 removes it completely (no zombie 'first' row left behind).
			emit('t-keyed-dedup', { event: 'deleted', data: { id: 1 } });
			expect(ctx.last()).toEqual([{ id: 2, v: 'ok' }]);
			ctx.unsub();

			// Exercise typeof !== 'object' guard with key: 'length' where strings have a numeric .length property.
			const lenCtx = await openStream(
				'keyed/length',
				't-keyed-length',
				['abc', { length: 3, label: 'real' }],
				{ merge: 'crud', key: 'length' },
				{ hasMore: true, cursor: 'c1' }
			);
			expect(lenCtx.last()).toEqual([{ length: 3, label: 'real' }]);
			await loadPage(lenCtx.store, ['xyz', { length: 4, label: 'paged' }]);
			expect(lenCtx.last()).toEqual([{ length: 3, label: 'real' }, { length: 4, label: 'paged' }]);
			emit('t-keyed-length', { event: 'created', data: 'not-an-object' });
			expect(lenCtx.last()).toEqual([{ length: 3, label: 'real' }, { length: 4, label: 'paged' }]);
			lenCtx.unsub();
		} finally {
			warn.mockRestore();
		}
	});

	it.each([
		['crud', { merge: 'crud', key: 'id', max: 2 }, 'refreshed', 'updated', 'deleted', (id, v) => ({ id, v })],
		['presence', { merge: 'presence', max: 2 }, 'set', 'update', 'leave', (key, v) => ({ key, v })],
		['cursor', { merge: 'cursor', max: 2 }, 'set', 'update', 'remove', (key, v) => ({ key, v })]
	])('%s: later events reach the right rows after a snapshot longer than max', async (merge, options, replace, update, remove, row) => {
		const ctx = await openStream('keyed/capped-' + merge, 't-keyed-capped-' + merge, [], options, { max: 2 });
		try {
			emit('t-keyed-capped-' + merge, { event: replace, data: [row(1, 'a'), row(2, 'b'), row(3, 'c'), row(4, 'd')] });
			expect(ctx.last()).toEqual([row(3, 'c'), row(4, 'd')]);
			emit('t-keyed-capped-' + merge, { event: update, data: row(4, 'new') });
			expect(ctx.last()).toEqual([row(3, 'c'), row(4, 'new')]);
			emit('t-keyed-capped-' + merge, { event: remove, data: row(3) });
			expect(ctx.last()).toEqual([row(4, 'new')]);
		} finally {
			ctx.unsub();
		}
	});
});

describe('multi-writer unkeyed confirmation and partial multi-row replay', () => {
	it('latest stream: another writer\'s message does not hide a pending event-shaped optimistic message', async () => {
		const ctx = await openStream('opt/lat-mw', 't-lat-mw', ['a'], { merge: 'latest', max: 10 });
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'msg', data: { text: 'mine', n: 1 } });
		try {
			emit('t-lat-mw', { event: 'msg', data: { text: 'other', n: 2 } });
			expect(ctx.last()).toEqual(['a', { text: 'other', n: 2 }, { text: 'mine', n: 1 }]);
			emit('t-lat-mw', { event: 'msg', data: { text: 'mine', n: 1 } });
			expect(ctx.last()).toEqual(['a', { text: 'other', n: 2 }, { text: 'mine', n: 1 }]);
			d.resolve('ok');
			await m;
			expect(ctx.last()).toEqual(['a', { text: 'other', n: 2 }, { text: 'mine', n: 1 }]);
		} finally {
			d.resolve('ok');
			await Promise.allSettled([m]);
			ctx.unsub();
		}
	});

	it('set stream: another writer\'s set does not hide a pending event-shaped optimistic set', async () => {
		const ctx = await openStream('opt/set-mw', 't-set-mw', 0, { merge: 'set' });
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'set', data: 5 });
		try {
			emit('t-set-mw', { event: 'set', data: 7 });
			expect(ctx.last()).toBe(5);
			emit('t-set-mw', { event: 'set', data: 5 });
			expect(ctx.last()).toBe(5);
			d.resolve('ok');
			await m;
			expect(ctx.last()).toBe(5);
		} finally {
			d.resolve('ok');
			await Promise.allSettled([m]);
			ctx.unsub();
		}
	});

	it('set stream: a superseded pending event-shaped set yields to the server value on silent settle', async () => {
		const ctx = await openStream('opt/set-mw-silent', 't-set-mw-silent', 0, { merge: 'set' });
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, { event: 'set', data: 5 });
		try {
			emit('t-set-mw-silent', { event: 'set', data: 7 });
			expect(ctx.last()).toBe(5);
			d.resolve('ok');
			await m;
			expect(ctx.last()).toBe(7);
		} finally {
			d.resolve('ok');
			await Promise.allSettled([m]);
			ctx.unsub();
		}
	});

	it('multi-row relative increment does not double-apply on partial server echoes', async () => {
		const ctx = await openStream('opt/multi-inc', 't-multi-inc', [{ id: 1, n: 0 }, { id: 2, n: 0 }]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, (rows) => rows.map((r) => ({ ...r, n: r.n + 1 })));
		try {
			expect(ctx.last()).toEqual([{ id: 1, n: 1 }, { id: 2, n: 1 }]);
			emit('t-multi-inc', { event: 'updated', data: { id: 1, n: 1 } });
			expect(ctx.last()).toEqual([{ id: 1, n: 1 }, { id: 2, n: 1 }]);
			emit('t-multi-inc', { event: 'updated', data: { id: 2, n: 1 } });
			expect(ctx.last()).toEqual([{ id: 1, n: 1 }, { id: 2, n: 1 }]);
			d.resolve('ok');
			await m;
			expect(ctx.last()).toEqual([{ id: 1, n: 1 }, { id: 2, n: 1 }]);
		} finally {
			d.resolve('ok');
			await Promise.allSettled([m]);
			ctx.unsub();
		}
	});

	it('multi-row delete preserves a recreated row for a key already confirmed while another key is still pending', async () => {
		const ctx = await openStream('opt/multi-del-recreate', 't-multi-del-recreate', [{ id: 1, v: 0 }, { id: 2, v: 0 }]);
		const d = deferred();
		const m = ctx.store.mutate(() => d.promise, (rows) => rows.filter((r) => r.id !== 1 && r.id !== 2));
		try {
			expect(ctx.last()).toEqual([]);
			emit('t-multi-del-recreate', { event: 'deleted', data: { id: 1 } });
			// Another user recreates row 1 while row 2's delete has not echoed yet.
			emit('t-multi-del-recreate', { event: 'created', data: { id: 1, v: 9 } });
			expect(ctx.last()).toEqual([{ id: 1, v: 9 }]);
			emit('t-multi-del-recreate', { event: 'deleted', data: { id: 2 } });
			d.resolve('ok');
			await m;
			expect(ctx.last()).toEqual([{ id: 1, v: 9 }]);
		} finally {
			d.resolve('ok');
			await Promise.allSettled([m]);
			ctx.unsub();
		}
	});
});
