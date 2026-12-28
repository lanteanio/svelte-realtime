// Two servers, one room whose onTick asks for a tick in ten minutes. The server that runs the
// room keeps ticking, so it keeps its lease, and the other one can take over.
import { useSmoothWorkers } from './helpers/smooth-redis-processes.js';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';

const url = process.env.REDIS_URL;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe.skipIf(!url)('a live.smooth room that waits, on two servers', () => {
	const servers = [], pages = [];
	const start = useSmoothWorkers(servers);

	afterEach(async () => {
		for (const ws of pages.splice(0)) ws.close();
		await Promise.all(servers.splice(0).map((child) => {
			if (child.exitCode !== null || child.signalCode !== null) return;
			const gone = once(child, 'exit', { signal: AbortSignal.timeout(5000) }).catch(() => child.kill());
			child.send({ type: 'stop' });
			return gone;
		}));
	});

	async function until(check) {
		for (const end = Date.now() + 8000; ; await sleep(10)) {
			const value = await check();
			if (value) return value;
			if (Date.now() > end) throw new Error('Timed out waiting for condition');
		}
	}

	async function launch(worker, options) {
		const { child, ready } = await start({ worker, ...options });
		const inspect = (key) => new Promise((resolve) => {
			const id = randomUUID();
			child.on('message', function reply(message) {
				if (message.id !== id) return;
				child.off('message', reply);
				resolve(message);
			});
			child.send({ id, type: 'inspect', topic: options.topicPrefix + ':r1', key });
		});
		return { child, url: ready.url, inspect };
	}

	async function open(server, user, join = true) {
		const ws = new WebSocket(server.url + '?id=' + user);
		pages.push(ws);
		const frames = [];
		ws.addEventListener('message', ({ data }) => { if (typeof data === 'string') frames.push(JSON.parse(data)); });
		await once(ws, 'open');
		const send = (op, args) => {
			const id = randomUUID();
			const rpc = op === 'wake' ? 'board/wake' : 'board/shape/__smooth/' + op;
			ws.send(JSON.stringify({ rpc, id, args: ['r1', ...args] }));
			return until(() => frames.find((frame) => frame.topic === '__rpc' && frame.event === id)?.data);
		};
		if (join) expect(await send('sync', [])).toMatchObject({ ok: true });
		return { move: (id) => send('command', [[{ id, cmd: { dx: 1 } }]]), wake: () => send('wake', []), close: () => ws.close() };
	}

	it('wakes the owner from a server without a local room or a player there', async () => {
		const name = 'smwake' + randomUUID().replaceAll('-', '');
		const options = { redisUrl: url, keyPrefix: name + ':', topicPrefix: name, leaseMs: 1500, nextTick: 600_000 };
		const owner = await launch('a', options);
		const edge = await launch('b', options);
		await open(owner, 'ann');
		const caller = await open(edge, 'caller', false);
		await until(async () => (await owner.inspect()).ticks === 1);
		expect(await caller.wake()).toMatchObject({ ok: true });
		await until(async () => (await owner.inspect()).ticks === 2);
		expect(await edge.inspect()).toMatchObject({ hasTopic: false, ticks: 0 });
		expect(await owner.inspect('caller')).toMatchObject({ entityState: null, authoritySize: 1 });
		const bob = await open(edge, 'bob');
		await until(async () => (await owner.inspect()).ticks === 3);
		expect(await bob.wake()).toMatchObject({ ok: true });
		await until(async () => (await owner.inspect()).ticks === 4);
		bob.close();
		await until(async () => (await owner.inspect()).ticks === 5);
		expect(await owner.inspect('bob')).toMatchObject({ entityState: null, authoritySize: 1 });
	}, 30_000);

	it('stays with its server past the lease and moves on when that server dies', async () => {
		const name = 'smwait' + randomUUID().replaceAll('-', '');
		// A busy worker can pause for 1.8 s. Leave room to renew after that
		// pause, then wait through two full leases on the same tenure.
		const leaseMs = 4500;
		const options = { redisUrl: url, keyPrefix: name + ':', topicPrefix: name, leaseMs, nextTick: 600_000, snapshot: true, trackLease: true };
		const owner = await launch('a', options);
		const edge = await launch('b', options);
		await open(owner, 'ann');
		const bob = await open(edge, 'bob');
		await until(async () => (await owner.inspect('bob')).entityState);

		await sleep(1000);
		const before = await owner.inspect();
		const initial = `Lease ${leaseMs} ms, longest owner loop interval before idle wait ${before.maxLoopGapMs} ms`;
		expect(before.owned, initial).toBe(true);
		expect(before.leaseUntil, initial).toBeGreaterThan(before.at);
		expect(before.epoch).toBeTruthy();
		await sleep(2 * leaseMs);
		const after = await owner.inspect();
		const timing = `${initial}, ${Math.round(before.leaseUntil - before.at)} ms left, `
			+ `longest interval during ${Math.round(after.at - before.at)} ms idle wait ${after.maxLoopGapMs} ms`;
		expect(after.owned, timing).toBe(true);
		expect(after.epoch, timing).toBe(before.epoch);
		expect(after.leaseUntil, timing).toBeGreaterThan(after.at);
		// The lease must survive without calling the app every 20 ms.
		expect(after.leaseUntil - before.leaseUntil, timing).toBeGreaterThan(leaseMs);
		expect(before.ticks).toBeGreaterThan(0);
		expect(after.ticks).toBe(before.ticks);
		expect(await edge.inspect()).toMatchObject({ owned: false, ticks: 0 });

		await bob.move(1);
		await until(async () => (await owner.inspect('bob')).entityState.x === 1);

		const gone = once(owner.child, 'exit');
		owner.child.kill('SIGKILL');
		await gone;
		await sleep(leaseMs + 200);
		const cat = await open(edge, 'cat');
		const successor = await until(async () => {
			const state = await edge.inspect('cat');
			return state.owned && state.entityState && state.ticks > 0 && state;
		});
		expect(successor.epoch).toBeTruthy();
		expect(successor.epoch).not.toBe(after.epoch);
		await cat.move(1);
		await until(async () => (await edge.inspect('cat')).entityState?.x === 1);
	}, 30_000);
});
