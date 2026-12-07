// A fresh stream instance (or dynamic-arg replacement, or signal listener)
// attaching to an adapter topicStore that already holds a prior live frame
// must ignore that synchronous initial emission instead of buffering and
// replaying it over a fresh snapshot, while genuine live frames published
// during snapshot load still buffer and apply. Runs against the real client,
// the installed adapter client, and the adapter test server.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { connect } from 'svelte-adapter-uws/client';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { __rpc, __stream, configure, onSignal } from '../src/client.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}
function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

let seq = 0;

describe('retained topicStore initial emission on fresh attach (real client, real adapter)', () => {
	let server, conn, gate;

	beforeAll(async () => {
		_resetLifecycle();
		server = await createTestServer({ handler: realtime() });
		conn = connect({ url: server.wsUrl });
	});

	afterAll(async () => {
		conn?.close();
		await server?.close();
		_prepareHmr();
	});

	beforeEach(() => {
		gate = deferred();
		configure({ resumeGraceMs: 60000 });
	});

	afterEach(() => {
		gate.resolve();
	});

	it.each(['crud', 'set'])('sibling fresh %s stream ignores retained topicStore frame while buffering genuine in-window live frames', async (merge) => {
		const n = ++seq;
		const wire = 'retained:sibling:' + merge + ':' + n;
		const pathA = 'retained' + n + '/a';
		const pathB = 'retained' + n + '/b';
		let bLoaderStarted = false;

		if (merge === 'crud') {
			__register(pathA, live.public(live.stream(wire, async () => [{ id: 1, text: 'a-init' }], { merge: 'crud', key: 'id' })));
			__register(pathB, live.public(live.stream(wire, async () => {
				bLoaderStarted = true;
				await gate.promise;
				return [{ id: 1, text: 'b-fresh' }];
			}, { merge: 'crud', key: 'id' })));
		} else {
			__register(pathA, live.public(live.stream(wire, async () => ({ phase: 'a-init' }), { merge: 'set' })));
			__register(pathB, live.public(live.stream(wire, async () => {
				bLoaderStarted = true;
				await gate.promise;
				return { phase: 'b-fresh' };
			}, { merge: 'set' })));
		}

		const streamA = __stream(pathA, merge === 'crud' ? { merge: 'crud', key: 'id' } : { merge: 'set' });
		const offA = streamA.subscribe(() => {});
		await until(() => get(streamA) !== undefined, 'streamA initial snapshot');

		// Publish a prior live frame so the real adapter topicStore retains it.
		if (merge === 'crud') {
			server.platform.publish(wire, 'created', { id: 99, text: 'stale-retained' });
			await until(() => get(streamA).some((r) => r.id === 99), 'streamA live frame');
		} else {
			server.platform.publish(wire, 'set', { phase: 'stale-retained' });
			await until(() => get(streamA)?.phase === 'stale-retained', 'streamA live frame');
		}

		// Attach fresh sibling streamB while streamA keeps topicStore holding stale-retained.
		const streamB = __stream(pathB, merge === 'crud' ? { merge: 'crud', key: 'id' } : { merge: 'set' });
		const offB = streamB.subscribe(() => {});
		await until(() => bLoaderStarted, 'streamB parked loader');
		// Give early attach time to settle on client before releasing loader.
		await sleep(25);

		// Release streamB snapshot WITHOUT any new in-window publish first for 'set',
		// and WITH a genuine in-window live publish for 'crud' to verify both halves.
		if (merge === 'crud') {
			server.platform.publish(wire, 'created', { id: 2, text: 'live-in-window' });
			await until(() => get(streamA).some((r) => r.id === 2), 'streamA in-window frame');
		}
		gate.resolve();

		await until(() => get(streamB) !== undefined, 'streamB snapshot');
		await sleep(25);

		if (merge === 'crud') {
			expect(get(streamB)).toEqual([
				{ id: 1, text: 'b-fresh' },
				{ id: 2, text: 'live-in-window' }
			]);
			server.platform.publish(wire, 'created', { id: 3, text: 'post-snapshot' });
			await until(() => get(streamB).some((r) => r.id === 3), 'streamB post-snapshot live frame');
			expect(get(streamB).map((r) => r.id)).toEqual([1, 2, 3]);
		} else {
			expect(get(streamB)).toEqual({ phase: 'b-fresh' });
			server.platform.publish(wire, 'set', { phase: 'post-snapshot' });
			await until(() => get(streamB)?.phase === 'post-snapshot', 'streamB post-snapshot live frame');
			expect(get(streamB)).toEqual({ phase: 'post-snapshot' });
		}

		offB();
		offA();
	});

	it('dynamic-arg replacement ignores pre-restart retained frame with higher seq on shared wire topic', async () => {
		const n = ++seq;
		const path = 'retained' + n + '/notes';
		const wireFor = (boardId) => 'retained:notes:' + n + ':' + boardId;
		let serverRows = [{ id: 'init', text: 'before' }];

		const prevReplay = server.platform.replay;
		server.platform.replay = createReplay({ size: 20 });
		try {
		__register(path, live.public(live.stream(
			(ctx, boardId) => wireFor(boardId),
			async () => serverRows.slice(),
			{ merge: 'crud', key: 'id', replay: true }
		)));

		const notes = __stream(path, { merge: 'crud', key: 'id' }, true);
		const boardId = 'b1';
		const wire = wireFor(boardId);

		// Mount notes(boardId, 0) and advance pre-restart replay seq to 5.
		const stream0 = notes(boardId, 0);
		const off0 = stream0.subscribe(() => {});
		await until(() => Array.isArray(get(stream0)) && get(stream0).length === 1, 'notes(b1, 0) snapshot');

		for (let i = 1; i <= 5; i++) {
			const row = { id: 'pre-' + i, text: 'pre-restart-' + i };
			serverRows.push(row);
			server.platform.replay.publish(server.platform, wire, 'created', row);
		}
		await until(() => get(stream0).some((r) => r.id === 'pre-5'), 'pre-restart seq 5 frame');

		// Simulate server restart: fresh replay buffer and post-restart state at seq 1.
		server.platform.replay = createReplay({ size: 20 });
		serverRows = [{ id: 'fresh-1', text: 'post-restart' }];

		// Replace notes(boardId, 0) with notes(boardId, 1) synchronously, matching a
		// Svelte reactive prop update where the old topicStore is still alive.
		const stream1 = notes(boardId, 1);
		off0();
		const off1 = stream1.subscribe(() => {});

		await until(() => Array.isArray(get(stream1)), 'notes(b1, 1) fresh snapshot');
		await sleep(30);

		expect(get(stream1)).toEqual([{ id: 'fresh-1', text: 'post-restart' }]);

		// Post-restart live updates continue to apply cleanly.
		const nextRow = { id: 'live-2', text: 'after-restart' };
		serverRows.push(nextRow);
		server.platform.replay.publish(server.platform, wire, 'created', nextRow);
		await until(() => get(stream1).some((r) => r.id === 'live-2'), 'post-restart live frame');
		expect(get(stream1)).toEqual([
			{ id: 'fresh-1', text: 'post-restart' },
			{ id: 'live-2', text: 'after-restart' }
		]);

		off1();
		} finally {
			server.platform.replay = prevReplay;
		}
	});

	it('re-subscribing the same stream ignores retained frame while buffering genuine in-window live frames', async () => {
		configure({ resumeGraceMs: 0 });
		const n = ++seq;
		const wire = 'retained:resub:' + n;
		const pathHolder = 'retained' + n + '/holder';
		const pathTarget = 'retained' + n + '/target';
		let loadCount = 0;
		let secondLoadParked = false;

		__register(pathHolder, live.public(live.stream(wire, async () => ({ v: 'holder' }), { merge: 'set' })));
		__register(pathTarget, live.public(live.stream(wire, async () => {
			loadCount++;
			if (loadCount === 1) return { v: 'first' };
			secondLoadParked = true;
			await gate.promise;
			return { v: 'second-fresh' };
		}, { merge: 'set' })));

		// Holder keeps the adapter topicStore alive across target's cold reset.
		const holder = __stream(pathHolder, { merge: 'set' });
		const offHolder = holder.subscribe(() => {});
		const target = __stream(pathTarget, { merge: 'set' });
		const off1 = target.subscribe(() => {});
		await until(() => get(target)?.v === 'first', 'target first snapshot');

		server.platform.publish(wire, 'set', { v: 'stale-live' });
		await until(() => get(target)?.v === 'stale-live', 'target stale live frame');

		off1();
		await sleep(25);

		// Cold re-subscribe on the same stream instance while topicStore retains 'stale-live'.
		const off2 = target.subscribe(() => {});
		await until(() => secondLoadParked, 'target second parked loader');
		await sleep(25);

		// Publish a genuine live frame while second loader is parked.
		server.platform.publish(wire, 'set', { v: 'in-window-live' });
		await sleep(25);
		gate.resolve();

		await until(() => get(target)?.v === 'in-window-live', 'target buffered in-window live frame');
		expect(get(target)).toEqual({ v: 'in-window-live' });

		server.platform.publish(wire, 'set', { v: 'after-second' });
		await until(() => get(target)?.v === 'after-second', 'target post-snapshot live frame');
		expect(get(target)).toEqual({ v: 'after-second' });

		off2();
		offHolder();
	});

	it('onSignal skips retained prior signal when a second listener attaches on the real adapter', async () => {
		const userId = 'sig-user-' + ++seq;
		const first = [];
		const second = [];

		// Subscribe this real socket to __signal:<userId> the way enableSignals does on open.
		const subPath = 'retained' + seq + '/sig-sub';
		__register(subPath, live.public(live((ctx, id) => {
			ctx.ws.subscribe('__signal:' + id);
			return true;
		})));
		await __rpc(subPath)(userId);
		await until(() => server.platform.subscribers('__signal:' + userId) >= 1, 'signal topic subscription');

		const off1 = onSignal(userId, (event, data) => first.push({ event, data }));
		server.platform.publish('__signal:' + userId, 'invite', { room: 1 });
		await until(() => first.length === 1, 'first signal delivery');

		// Second listener attaches while topicStore retains the 'invite' signal.
		const off2 = onSignal(userId, (event, data) => second.push({ event, data }));
		expect(second).toEqual([]);

		server.platform.publish('__signal:' + userId, 'ping', { ok: true });
		await until(() => second.length === 1, 'second signal delivery');
		expect(first).toEqual([
			{ event: 'invite', data: { room: 1 } },
			{ event: 'ping', data: { ok: true } }
		]);
		expect(second).toEqual([{ event: 'ping', data: { ok: true } }]);

		off2();
		off1();
	});
});
