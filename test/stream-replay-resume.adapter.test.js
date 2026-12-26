// A stream that resumes from its cursor gets a replay only when the buffer
// still holds every frame after that cursor. A buffer trimmed past it, or one
// whose sequence restarted behind it, answers from the loader, and the view is
// replaced rather than built on the rows the client held. Runs the real
// client, the installed adapter client and the adapter's test server with the
// adapter's in-memory replay buffer.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { _getCtxHelpers } from '../src/server/ctx.js';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, realtime, __directCall, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __stream, quiescent, simulateOffline, resumeOnline } from '../src/client.js';
import { adapterNewerThan } from './helpers/adapter-features.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

let server, conn;
let n = 0;

beforeAll(async () => {
	_resetLifecycle();
	server = await createTestServer({ handler: realtime() });
	conn = connect({ url: server.wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
});

afterEach(() => {
	resumeOnline();
});

afterAll(async () => {
	conn?.close();
	await server?.close();
	_prepareHmr();
});

/**
 * A stream over `rows`, published through a replay buffer of `size`.
 * `write` changes the rows and publishes the change the way the app would.
 */
function declare(size, merge = 'crud') {
	const topic = 'resume-items-' + ++n;
	const path = 'resume' + n + '/items';
	const rows = new Map();
	const d = { topic, path, rows, write: null, loads: 0 };
	__register(path, live.public(live.stream(topic, async () => {
		d.loads++;
		return [...rows.values()];
	}, { merge, key: 'id', replay: true })));
	server.platform.replay = createReplay({ size });
	d.write = (event, row) => {
		if (event === 'deleted') rows.delete(row.id);
		else rows.set(row.id, row);
		server.platform.replay.publish(server.platform, topic, event, row);
	};
	return d;
}

describe('hydrate on a stream with rows', () => {
	it.each([[new Date('2024-01-02'), {}], [new Map(), {}], [Array(2), []]])('distinguishes an opaque or sparse page value %j from a live value', async (old, value) => {
		const d = declare(10);
		d.write('created', { id: 1, payload: old });
		const store = __stream(d.path);
		try {
			await store.attach();
			const stale = await __directCall(d.path, [], server.platform);
			d.write('updated', { id: 1, payload: value, live: true });
			await until(() => store.current[0]?.live, 'the live write');
			d.write('updated', { id: 1, payload: value });
			await until(() => !store.current[0]?.live, 'the replacement');
			await store.hydrate(stale).attach();
			expect(d.loads).toBe(3);
			expect(store.current[0].payload).toStrictEqual(value);
		} finally { store.detach(); }
	});

	it('recovers live creates and deletes with one snapshot, and skips it for equal rows', async () => {
		const d = declare(10);
		d.write('created', { id: 1 });
		const store = __stream(d.path);
		try {
			await store.attach();
			const stale = await __directCall(d.path, [], server.platform);
			d.write('created', { id: 2, tags: ['new'] });
			d.write('deleted', { id: 1 });
			await until(() => store.current.length === 1 && store.current[0].id === 2, 'both live writes');

			store.hydrate([{ __proto__: null, tags: ['new'], id: 2 }]);
			expect(quiescent.current).toBe(true);
			await store.attach();
			expect(d.loads).toBe(2);

			store.hydrate([]);
			store.hydrate(stale);
			expect(store.current).toEqual([{ id: 1 }]);
			expect(quiescent.current).toBe(false);
			await store.attach();
			expect(quiescent.current).toBe(true);
			expect(store.current).toEqual([{ id: 2, tags: ['new'] }]);
			expect(d.loads).toBe(3);
		} finally { store.detach(); }
	});

	it('asks for nothing when the page data holds the same rows with dates and undefined fields', async () => {
		const d = declare(10);
		const at = new Date(1700000000000);
		d.write('created', { id: 1, at, meta: { seen: at }, note: undefined });
		const store = __stream(d.path);
		try {
			await store.attach();
			expect(store.current).toEqual([{ id: 1, at: at.toJSON(), meta: { seen: at.toJSON() } }]);
			const page = { id: 1, at, meta: { seen: at }, note: undefined };
			store.hydrate([page]);
			store.hydrate([{ ...page, at: new Date(at) }]);
			expect(quiescent.current).toBe(true);
			expect(d.loads).toBe(1);

			store.hydrate([{ ...page, meta: { seen: new Date(0) } }]);
			expect(quiescent.current).toBe(false);
			await store.attach();
			expect(d.loads).toBe(2);
		} finally { store.detach(); }
	});

	it.each([false, true])('settles page quiescence on release before the request leaves (hydrate on connect: %s)', async onConnect => {
		const d = declare(10);
		const store = __stream(d.path);
		const connected = Promise.withResolvers();
		const stop = store.status.subscribe(status => {
			if (status !== 'connected') return;
			if (onConnect) store.hydrate([{ id: 1 }]);
			connected.resolve();
		});
		const off = store.subscribe(() => {});
		try {
			await connected.promise;
			if (!onConnect) store.hydrate([{ id: 1 }]);
			await Promise.resolve();
			expect(quiescent.current).toBe(false);
			off();
			await until(() => server.platform.subscribers(d.topic) === 0, 'the wire release');
			expect(quiescent.current).toBe(true);
			expect(d.loads).toBe(1);
		} finally { stop(); off(); }
	});

	it.each(['optimistic', 'mutate'])('compares the server rows under a pending %s deletion', async kind => {
		const d = declare(10);
		d.write('created', { id: 1 });
		const store = __stream(d.path);
		const op = Promise.withResolvers();
		try {
			await store.attach();
			const stale = await __directCall(d.path, [], server.platform);
			d.write('created', { id: 2 });
			await until(() => store.current.length === 2, 'the live create');
			const edit = kind === 'optimistic'
				? store.optimistic('deleted', { id: 2 })
				: store.mutate(() => op.promise, { event: 'deleted', data: { id: 2 } });
			expect(store.current).toEqual(stale);
			await store.hydrate(stale).attach();
			if (kind === 'mutate') {
				expect(store.current).toEqual(stale);
				op.reject(new Error('cancelled'));
				await expect(edit).rejects.toThrow('cancelled');
			} else edit();
			expect(store.current).toEqual([{ id: 1 }, { id: 2 }]);
			expect(d.loads).toBe(3);
		} finally { op.resolve(); store.detach(); }
	});

	it.each(['crud', 'latest'])('replaces the retained %s cursor when the page reopens', async merge => {
		const d = declare(10, merge);
		const event = merge === 'crud' ? 'created' : 'push';
		for (const id of [1, 2, 3]) d.write(event, { id });
		let data = await __directCall(d.path, [], server.platform);
		const store = __stream(d.path, { merge }).hydrate(data);
		const off = store.subscribe(() => {});
		try {
			await until(() => store.phase.current === 'attached', 'the original snapshot');
			if (merge === 'crud') {
				d.write(event, { id: 4 });
				await until(() => store.current.length === 4, 'the live create');
			}
			off();
			await until(() => server.platform.subscribers(d.topic) === 0, 'the wire release');
			if (merge === 'latest') {
				for (const id of [4, 5, 6]) d.write(event, { id });
				data = await __directCall(d.path, [], server.platform);
			}
			const before = d.loads;
			await store.hydrate(data).attach();
			expect(store.current).toEqual([...d.rows.values()]);
			expect(d.loads).toBe(before + 1);
		} finally { off(); store.detach(); }
	});

	it('ignores an incremental answer already on its way when the page replaces its baseline', async () => {
		const gate = Promise.withResolvers();
		let versions = 0;
		const path = 'hydration/items';
		__register(path, live.public(live.stream('hydration-items', () => [{ id: 2 }], {
			delta: { version: async () => {
				if (++versions === 2) await gate.promise;
				return 1;
			}, diff: () => [] }
		})));
		const store = __stream(path);
		const off = store.subscribe(() => {});
		try {
			await until(() => store.phase.current === 'attached', 'the versioned snapshot');
			off();
			await until(() => store.phase.current === 'detached', 'the release');
			const resumed = store.attach();
			await until(() => versions === 2, 'the pending version check');
			store.hydrate([{ id: 1 }]);
			gate.resolve();
			await resumed;
			expect(store.current).toEqual([{ id: 2 }]);
		} finally { gate.resolve(); off(); store.detach(); }
	});

	it.each([[false, false], [false, true], [true, false], [true, true]])('loads the second page again (gap: %s, third page pending: %s)', async (gap, pending) => {
		const path = 'hydration/pages' + ++n;
		const topic = 'hydration-pages-' + n;
		const gate = Promise.withResolvers();
		const reload = Promise.withResolvers();
		const cursors = [];
		let socket;
		__register(path, live.public(live.stream(topic, async ({ cursor, ws }) => {
			socket = ws;
			cursors.push(cursor);
			if (pending && cursor === 6) await gate.promise;
			if (gap && cursor === null && cursors.length > 1) await reload.promise;
			const data = [1, 2, 3].map(id => ({ id: id + (cursor ?? 0) }));
			return { data, hasMore: cursor !== 6, cursor: data.at(-1).id };
		})));
		const store = __stream(path);
		try {
			await store.attach();
			const first = store.current;
			await store.loadMore();
			const third = pending && store.loadMore();
			if (pending) await until(() => cursors.includes(6), 'the third page request');
			if (gap) {
				server.platform.send(socket, '__replay:' + topic, 'gap', {});
				await until(() => cursors.at(-1) === null, 'the replacement snapshot');
			}
			store.hydrate(first);
			expect(store.cursor).toBeNull();
			expect(store.hasMore).toBe(false);
			const second = store.loadMore();
			reload.resolve();
			await store.attach();
			const more = await second;
			gate.resolve();
			if (pending) expect(await third).toBe(false);
			expect(store.current.map(row => row.id)).toEqual([1, 2, 3, 4, 5, 6]);
			expect(more).toBe(true);
			expect(cursors).toEqual(pending ? [null, 3, 6, null, 3] : [null, 3, null, 3]);
			expect(store.cursor).toBe(6);
		} finally { gate.resolve(); reload.resolve(); store.detach(); }
	});

	it('keeps listening to a channel without resubscribing for an empty answer', async () => {
		let checks = 0;
		const path = 'hydration/channel';
		const topic = 'hydration-channel';
		__register(path, live.scoped(() => { checks++; return true; }, live.channel(topic, { merge: 'latest' })));
		const store = __stream(path, { merge: 'latest' });
		try {
			await store.attach();
			store.hydrate([1]);
			await store.attach();
			server.platform.publish(topic, 'push', 2);
			await until(() => store.current.length === 2, 'the live event');
			expect(store.current).toEqual([1, 2]);
			expect(checks).toBe(1);
		} finally { store.detach(); }
	});
});

/** Start with a snapshot that confirms the buffer head, then take the client offline. */
async function loadedThenOffline(d, frames = 1) {
	d.write('created', { id: 1 });
	for (let v = 1; v < frames; v++) d.write('updated', { id: 1, v });
	const store = __stream(d.path, { merge: 'crud', key: 'id' });
	const off = store.subscribe(() => {});
	await until(() => Array.isArray(get(store)) && get(store).length === 1 && (get(store)[0].v || 0) === frames - 1, 'the numbered snapshot');
	simulateOffline();
	await sleep(20);
	return { store, off };
}

const ids = (rows) => rows.map((r) => r.id + (r.v ? ':' + r.v : '')).sort();

it('uses an application version with a legacy replay buffer and keeps generation-bound resumes on the loader', async () => {
	const path = 'legacyVersion/items';
	const topic = 'legacy-version-items';
	const loader = vi.fn(async () => [{ id: 'snapshot' }]);
	const diff = vi.fn(async (version) => version === 1 ? [{ id: 'delta' }] : null);
	__register(path, live.public(live.stream(topic, loader, {
		replay: true, merge: 'crud', key: 'id',
		delta: { version: () => 2, diff, fromSeq: async () => [{ event: 'created', data: { id: 'foreign' }, seq: 5 }] }
	})));
	const buffer = createReplay({ size: 2 });
	server.platform.replay = { seq: buffer.seq, since: buffer.since };
	const socket = new WebSocket(server.wsUrl);
	const replies = new Map();
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		if (frame.topic === '__rpc') replies.set(frame.event, frame.data);
	});
	let serial = 0;
	async function resume(version, epoch) {
		const id = 'legacy-version-' + ++serial;
		socket.send(JSON.stringify({ rpc: path, id, stream: true, args: [], seq: 4, version, epoch }));
		await until(() => replies.has(id), 'the versioned resume');
		return replies.get(id);
	}
	try {
		await until(() => socket.readyState === WebSocket.OPEN, 'an open socket');
		expect(await resume(2)).toMatchObject({ ok: true, unchanged: true, version: 2 });
		expect(await resume(1)).toMatchObject({ ok: true, delta: true, data: [{ id: 'delta' }], version: 2 });
		expect(loader).not.toHaveBeenCalled();
		expect(await resume(0)).toMatchObject({ ok: true, replay: false, data: [{ id: 'snapshot' }] });
		expect(await resume(2, 87)).toMatchObject({ ok: true, replay: false, data: [{ id: 'snapshot' }] });
		server.platform.replay = undefined;
		expect(await resume(2, 87)).toMatchObject({ ok: true, replay: false, data: [{ id: 'snapshot' }] });
		expect(await resume(undefined, 87)).toMatchObject({ ok: true, replay: false, data: [{ id: 'snapshot' }] });
		expect(diff.mock.calls.map(([version]) => version)).toEqual([1, 0]);
		expect(loader).toHaveBeenCalledTimes(4);
	} finally { socket.close(); }
});

describe('stream resume against a replay buffer that cannot fill the gap', () => {
	it('a buffer trimmed past the cursor answers from the loader and the view is replaced', async () => {
		const d = declare(3);
		const { store, off } = await loadedThenOffline(d);
		// Five frames while offline; the buffer keeps the last three, so the
		// creation of row 2 is gone from it.
		d.write('created', { id: 2 });
		d.write('deleted', { id: 1 });
		d.write('created', { id: 3 });
		d.write('updated', { id: 3, v: 1 });
		d.write('created', { id: 4 });
		resumeOnline();
		await until(() => !get(store).some((r) => r.id === 1), 'the resume');
		await sleep(30);
		expect(ids(get(store))).toEqual(['2', '3:1', '4']);

		// Live frames apply on the new base.
		d.write('updated', { id: 2, v: 1 });
		await until(() => get(store).some((r) => r.v === 1 && r.id === 2), 'the next live frame');
		expect(ids(get(store))).toEqual(['2:1', '3:1', '4']);
		off();
	});

	it.each([false, true])('a restarted buffer reloads and adopts the new cursor (caught up: %s)', async caughtUp => {
		const d = declare(10);
		const { store, off } = await loadedThenOffline(d, 3);
		d.write('created', { id: 2 });
		d.write('created', { id: 3 });
		server.platform.replay = createReplay({ size: 10 });
		d.write('deleted', { id: 1 });
		if (caughtUp) {
			// Even when this buffer reaches and passes the held seq of 3,
			// the earlier deletion belongs to the new generation.
			d.write('updated', { id: 2, v: 1 });
			d.write('created', { id: 4 });
			d.write('updated', { id: 4, v: 1 });
		}
		resumeOnline();
		await until(() => !get(store).some((r) => r.id === 1), 'the resume');
		await sleep(30);
		expect(ids(get(store))).toEqual(caughtUp ? ['2:1', '3', '4:1'] : ['2', '3']);

		d.write('created', { id: 5 });
		await until(() => get(store).some((r) => r.id === 5), 'the next live frame');
		expect(ids(get(store))).toEqual(caughtUp ? ['2:1', '3', '4:1', '5'] : ['2', '3', '5']);
		off();
	});

	it('a buffer that holds every frame after the cursor replays them', async () => {
		const d = declare(10);
		const { store, off } = await loadedThenOffline(d);
		let loads = 0;
		__register(d.path, live.public(live.stream(d.topic, async () => { loads++; return [...d.rows.values()]; }, { merge: 'crud', key: 'id', replay: true })));
		d.write('created', { id: 2 });
		d.write('deleted', { id: 1 });
		resumeOnline();
		await until(() => !get(store).some((r) => r.id === 1), 'the resume');
		expect(ids(get(store))).toEqual(['2']);
		expect(loads).toBe(0);
		off();
	});
});

it('replaces a mounted view when the live replay generation restarts', async () => {
	const d = declare(5);
	d.write('created', { id: 1 });
	const store = __stream(d.path, { merge: 'crud', key: 'id' });
	const seen = [];
	const off = store.subscribe(rows => { if (rows) seen.push(ids(rows)); });
	try {
		await until(() => seen.at(-1)?.[0] === '1', 'the original generation');
		const before = server.platform.replay.currentEpoch(d.topic);
		d.rows.clear();
		server.platform.replay.clearTopic(d.topic);
		d.write('created', { id: 2 });
		expect(server.platform.replay.currentEpoch(d.topic)).not.toBe(before);
		await until(() => seen.at(-1)?.includes('2'), 'the replacement generation');
		expect(seen.at(-1)).toEqual(['2']);
		expect(seen).not.toContainEqual(['1', '2']);
	} finally { off(); }
});

// Through this version a dropped topic started over, and every page loaded again.
it.runIf(adapterNewerThan('0.6.0-next.99'))('keeps the open pages of topics that the buffer has dropped', async () => {
	const boards = Array.from({ length: 6 }, () => declare(10));
	server.platform.replay = createReplay({ size: 10, maxTopics: 3 });
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const views = boards.map((d) => {
		d.write('created', { id: 1 });
		const store = __stream(d.path, { merge: 'crud', key: 'id' });
		return { store, off: store.subscribe(() => {}) };
	});
	const shown = (at) => ids(get(views[at].store) ?? []);
	try {
		for (const at of boards.keys()) await until(() => shown(at).length === 1, 'board ' + at);
		// Every event is for a board that five others have pushed out.
		for (let id = 2; id < 5; id++) for (const d of boards) d.write('created', { id });
		for (const at of boards.keys()) await until(() => shown(at).length === 4, 'the events of board ' + at);
		// Longer than a page waits before it asks about an epoch it does not know.
		await sleep(300);
		expect(boards.map((d) => d.loads)).toEqual([1, 1, 1, 1, 1, 1]);

		// A page that missed an event of a dropped board loads that one only.
		simulateOffline();
		await sleep(20);
		boards[0].write('deleted', { id: 1 });
		for (const d of boards.slice(3)) d.write('created', { id: 5 });
		resumeOnline();
		await until(() => !shown(0).includes('1') && shown(5).length === 5, 'the missed events');
		expect(shown(0)).toEqual(['2', '3', '4']);
		expect(boards.map((d) => d.loads)).toEqual([2, 1, 1, 1, 1, 1]);
	} finally {
		for (const { off } of views) off();
		warn.mockRestore();
	}
});

it('applies live frames immediately and resumes from the buffer after them', async () => {
	const topic = 'resume-live-' + ++n;
	const path = 'resumelive' + n + '/items';
	let rows = [{ id: 1 }];
	let loads = 0;
	__register(path, live.public(live.stream(topic, async () => {
		loads++;
		return rows;
	}, { merge: 'crud', key: 'id', replay: true })));
	server.platform.replay = createReplay({ size: 10 });
	const store = __stream(path, { merge: 'crud', key: 'id' });
	const off = store.subscribe(() => {});
	try {
		await until(() => get(store)?.length === 1, 'the snapshot');
		rows = [{ id: 1 }, { id: 2 }];
		server.platform.replay.publish(server.platform, topic, 'created', { id: 2 });
		await until(() => get(store).length === 2, 'the live update');
		expect(loads).toBe(1);

		simulateOffline();
		await sleep(20);
		rows = [{ id: 2 }, { id: 3 }];
		server.platform.replay.publish(server.platform, topic, 'deleted', { id: 1 });
		server.platform.replay.publish(server.platform, topic, 'created', { id: 3 });
		resumeOnline();
		await until(() => get(store).some((row) => row.id === 3), 'the replayed frames');
		expect(ids(get(store))).toEqual(['2', '3']);
		expect(loads).toBe(1);
	} finally {
		off();
	}
});

it.each(['set', 'latest', 'cursor'])('settles a busy %s stream on the first real loader', async merge => {
	const topic = 'resume-fast-' + ++n;
	const path = 'resumefast' + n + '/items';
	const options = merge === 'latest' ? { merge, max: 700 } : { merge };
	let loads = 0;
	__register(path, live.public(live.stream(topic, ctx => {
		loads++;
		for (let i = 0; i < 1500; i++) {
			if (merge === 'cursor') ctx.publish(topic, 'update', { key: 'p' + (i % 2), x: i });
			else ctx.publish(topic, 'set', i);
		}
		return merge === 'set' ? -1 : [];
	}, options)));
	const store = __stream(path, options);
	try {
		await store.attach();
		expect(loads).toBe(1);
		if (merge === 'set') expect(store.current).toBe(1499);
		if (merge === 'latest') expect(store.current).toEqual(Array.from({ length: 700 }, (_, i) => 800 + i));
		if (merge === 'cursor') expect(store.current).toEqual([{ key: 'p0', x: 1498 }, { key: 'p1', x: 1499 }]);
	} finally { store.detach(); }
});

it('stops resubscribing when every real loader overflows the pre-answer budget', async () => {
	const topic = 'resume-busy-' + ++n;
	const path = 'resumebusy' + n + '/items';
	let busy = false;
	let loads = 0;
	__register(path, live.public(live.stream(topic, ctx => {
		loads++;
		if (busy) {
			for (let i = 0; i < 1025; i++) ctx.publish(topic, 'created', { id: i });
		}
		return [{ id: loads === 1 ? 'original' : 'replacement' }];
	}, { merge: 'crud', key: 'id' })));
	const store = __stream(path, { merge: 'crud', key: 'id' });
	try {
		await store.attach();
		expect(store.current).toEqual([{ id: 'original' }]);

		busy = true;
		simulateOffline();
		await until(() => get(conn.status) !== 'open', 'the disconnected socket');
		resumeOnline();
		await until(() => store.phase.current === 'attaching', 'the reconnecting stream');
		await expect(store.attach()).rejects.toMatchObject({ code: 'OVERLOADED' });
		expect(store.current).toEqual([{ id: 'original' }]);
		expect(loads).toBe(5);
		await until(() => server.platform.subscribers(topic) === 0, 'the overloaded stream to release its wire topic');
		expect(store.phase.current).toBe('failed');

		busy = false;
		simulateOffline();
		await until(() => get(conn.status) !== 'open', 'the next disconnected socket');
		resumeOnline();
		await until(() => store.phase.current === 'attached', 'the next subscribe to establish a valid snapshot');
		expect(store.current).toEqual([{ id: 'replacement' }]);
		expect(loads).toBe(6);
	} finally { store.detach(); }
});

describe('a stream whose events each replace the whole value', () => {
	it('a flag resumes to the latest set the buffer holds when it kept only that one', async () => {
		const topic = 'resume-flag-' + ++n;
		const path = 'resumeflag' + n + '/mode';
		__register(path, live.public(live.flag(topic, 'off')));
		server.platform.replay = createReplay({ size: 1 });
		const store = __stream(path, { merge: 'set' });
		const off = store.subscribe(() => {});
		await until(() => get(store) === 'off', 'the snapshot');
		server.platform.replay.publish(server.platform, topic, 'set', 'a');
		await until(() => get(store) === 'a', 'the live set');
		simulateOffline();
		await sleep(20);
		// Two sets this replica never saw, as on a replica that booted after
		// them: they reach the shared buffer but not its flag value, which is
		// what its loader serves.
		const elsewhere = { publish() { return true; } };
		server.platform.replay.publish(elsewhere, topic, 'set', 'b');
		server.platform.replay.publish(elsewhere, topic, 'set', 'c');
		resumeOnline();
		await until(() => get(store) === 'c', 'the resume').catch(() => {});
		expect(get(store)).toBe('c');
		off();
	});

	it('a set stream reloads from its source when the buffer is trimmed', async () => {
		const topic = 'resume-set-' + ++n;
		const path = 'resumeset' + n + '/state';
		let loads = 0;
		let current = { v: 0 };
		__register(path, live.public(live.stream(topic, async () => { loads++; return current; }, { merge: 'set', replay: true })));
		server.platform.replay = createReplay({ size: 1 });
		const set = (value) => {
			current = value;
			server.platform.replay.publish(server.platform, topic, 'set', value);
		};
		const store = __stream(path, { merge: 'set' });
		const off = store.subscribe(() => {});
		await until(() => get(store) !== undefined, 'the snapshot');
		set({ v: 1 });
		await until(() => get(store).v === 1, 'the live set');
		const epoch = server.platform.replay.currentEpoch(topic);
		const read = vi.spyOn(server.platform.replay, 'read');
		simulateOffline();
		await sleep(20);
		set({ v: 2 });
		set({ v: 3 });
		resumeOnline();
		await until(() => get(store).v === 3, 'the resume');
		expect(read).toHaveBeenCalledWith(topic, 1, epoch);
		expect(loads).toBe(2);
		off();
	});
});


it('keeps sparse application cursors across a covered resume, trim, restart, empty bridge and outage', async () => {
	const topic = 'app-events';
	const path = 'resumeApplication/items';
	const rows = [];
	const loader = vi.fn(() => [...rows]);
	const fromSeq = vi.fn(since => rows.filter(row => row.id > since).map(data => ({ seq: data.id, event: 'created', data })));
	const warn = vi.spyOn(console, 'warn');
	try {
		__register(path, live.public(live.stream(topic, loader, { merge: 'crud', key: 'id', replay: true, delta: { fromSeq } })));
		expect(warn.mock.calls.flat().join(' ')).not.toContain('declares both replay and delta.fromSeq');
	} finally { warn.mockRestore(); }
	const publish = _getCtxHelpers(server.platform).publish;
	const write = id => {
		const row = { id };
		rows.push(row);
		publish(topic, 'created', row, { seq: id, compress: false });
	};
	const offline = async () => { simulateOffline(); await sleep(20); };
	server.platform.replay = createReplay({ size: 2 });
	write(40);
	expect(await server.platform.replay.seq(topic)).toBe(40);
	const store = __stream(path, { merge: 'crud', key: 'id' });
	const off = store.subscribe(() => {});
	const synced = async () => {
		await until(() => get(store)?.length === rows.length, 'all application rows');
		expect(get(store)).toEqual(rows);
	};
	try {
		await synced();
		await offline();
		write(41);
		write(42);
		resumeOnline();
		await synced();
		expect(fromSeq).not.toHaveBeenCalled();
		await offline();
		for (const id of [100, 120, 157]) write(id);
		resumeOnline();
		await synced();
		expect(fromSeq.mock.calls.map(([seq]) => seq)).toEqual([42]);
		await offline();
		server.platform.replay = createReplay({ size: 2 });
		write(202);
		resumeOnline();
		await synced();
		expect(fromSeq.mock.calls.map(([seq]) => seq)).toEqual([42, 157]);
		await offline();
		server.platform.replay.read = async () => { throw new Error('offline'); };
		resumeOnline();
		await until(() => fromSeq.mock.calls.length === 3, 'empty log read');
		await sleep(25);
		await offline();
		write(260);
		resumeOnline();
		await synced();
		expect(fromSeq.mock.calls.map(([seq]) => seq)).toEqual([42, 157, 202, 202]);
		expect(loader).toHaveBeenCalledTimes(1);
	} finally { off(); }
});

it('retires a durable cursor after a replacement snapshot without a trustworthy head', async () => {
	const topic = 'log-events';
	const path = 'log/items';
	const loader = vi.fn(() => [{ id: loader.mock.calls.length * 10 }]);
	const fromSeq = vi.fn(() => null);
	__register(path, live.public(live.stream(topic, loader, { merge: 'crud', key: 'id', delta: { fromSeq } })));
	const store = __stream(path, { merge: 'crud', key: 'id' });
	const off = store.subscribe(() => {});
	try {
		await until(() => get(store)?.[0]?.id === 10, 'first snapshot');
		server.platform.publish(topic, 'created', { id: 11 }, { seq: 11 });
		await until(() => get(store)?.length === 2, 'live cursor');
		for (const next of [20, 30]) {
			simulateOffline();
			await sleep(20);
			resumeOnline();
			await until(() => get(store)?.[0]?.id === next, 'replacement snapshot');
		}
		expect(fromSeq.mock.calls.map(([seq]) => seq)).toEqual([11]);
	} finally { off(); }
});

it('does not send a live buffer counter to an unrelated application log', async () => {
	const topic = 'counter-events';
	const path = 'counterEvents/items';
	const rows = [{ id: 8 }];
	const loader = vi.fn(() => [...rows]);
	const fromSeq = vi.fn(() => [{ seq: 100, event: 'created', data: { id: 'foreign' } }]);
	__register(path, live.public(live.stream(topic, loader, { merge: 'crud', key: 'id', replay: true, delta: { fromSeq } })));
	const replay = server.platform.replay = createReplay({ size: 1 });
	replay.publish(server.platform, topic, 'created', rows[0]);
	const store = __stream(path, { merge: 'crud', key: 'id' });
	const off = store.subscribe(() => {});
	try {
		await until(() => get(store)?.length === 1, 'counter snapshot');
		rows.push({ id: 10 });
		replay.publish(server.platform, topic, 'created', rows[1]);
		await until(() => get(store)?.length === 2, 'counter frame');
		simulateOffline();
		await sleep(20);
		rows.push({ id: 20 });
		resumeOnline();
		await until(() => get(store)?.length === 3, 'counter refresh');
		expect(fromSeq).not.toHaveBeenCalled();
		expect(get(store)).toEqual(rows);
	} finally { off(); }
});

it('delivers refused application sequences in the buffer generation and forwards explicit batch options', () => {
	const topic = 'refused-events';
	__register('refused/items', live.public(live.stream(topic, () => [], {
		replay: true, delta: { fromSeq: () => [] }
	})));
	const replay = server.platform.replay = createReplay({ size: 2 });
	const delivered = vi.fn();
	const platform = { publish: delivered, replay, publishBatched: vi.fn() };
	const { publish, publishBatched } = _getCtxHelpers(platform);
	publish(topic, 'created', { id: 8 }, { seq: 10 });
	publish(topic, 'created', { id: 9 }, { seq: 5 });
	expect(delivered.mock.calls[1][3]).toEqual({ seq: 5, epoch: replay.currentEpoch(topic) });
	// An event without a usable number has no place in this buffer, but the
	// open pages still get it.
	for (const seq of [undefined, true, null, -1, 1.5]) publish(topic, 'created', { id: 9 }, { seq });
	publishBatched([{ topic, event: 'created', data: { id: 10 }, options: { seq: 50 } }]);
	expect(delivered.mock.calls.map(args => args[3].seq)).toEqual([10, 5, false, false, false, false, false, 50]);
	expect(replay.seq(topic)).toBe(50);
});

it('reloads without a cursor when the replay buffer cannot cover a client', async () => {
	const topic = 'replay-end-truncated-' + ++n;
	const path = 'replayEnd' + n + '/items';
	let generation = 1;
	let socket;
	const loader = vi.fn(async (ctx) => { socket = ctx.ws; return [{ id: 1, gen: generation }]; });
	__register(path, live.public(live.stream(topic, loader, { merge: 'crud', key: 'id', replay: true })));
	const replay = server.platform.replay = createReplay({ size: 2 });
	replay.publish(server.platform, topic, 'created', { id: 1, gen: 1 });

	const store = __stream(path, { merge: 'crud', key: 'id' });
	const off = store.subscribe(() => {});
	try {
		await until(() => Array.isArray(get(store)) && get(store)[0]?.gen === 1, 'initial snapshot');
		expect(loader).toHaveBeenCalledTimes(1);

		// A complete replay leaves the view alone.
		replay.replay(socket, topic, replay.seq(topic), server.platform, 'ok-1', replay.currentEpoch(topic));
		await sleep(40);
		expect(loader).toHaveBeenCalledTimes(1);

		// The adapter answers a cursor from another generation with a truncated end
		// marker (0.6.0-next.99) or a rehydrate notice (later versions).
		generation = 2;
		replay.replay(socket, topic, 0, server.platform, 'req-1', 'another-generation');
		await until(() => Array.isArray(get(store)) && get(store)[0]?.gen === 2, 'cursor-free reload after truncated __replay end');
		expect(loader).toHaveBeenCalledTimes(2);

		// Every version answers a cursor below the trimmed buffer with a truncated end.
		for (let id = 2; id < 6; id++) replay.publish(server.platform, topic, 'created', { id, gen: 2 });
		await until(() => get(store).some(row => row.id === 5), 'live rows');
		generation = 3;
		replay.replay(socket, topic, 1, server.platform, 'req-2', replay.currentEpoch(topic));
		await until(() => get(store)[0]?.gen === 3, 'reload after a trimmed buffer');
		expect(loader).toHaveBeenCalledTimes(3);
	} finally { off(); }
});
