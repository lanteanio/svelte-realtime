// live.forget on two servers that share one live.smooth room: A runs the room, B only has visitors.
// Each server is its own copy of the modules with the real authority. Only the link between them,
// one ordered channel, and the snapshot store stand in for Redis.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockWs } from './helpers/mock-ws.js';

// Transform the server and adapter before the first case's clock starts.
// Each server still loads its own copy after resetModules().
import '../src/server.js';
import 'svelte-adapter-uws/plugins/smooth';

const position = state => ({ x: state.x, y: state.y });
const MODES = {
	plain: {},
	interest: { interest: { radius: 500, position } },
	cells: { interest: { cells: true, radius: 500, cell: 256, position } },
	snapshot: { snapshot: true, snapshotDebounceMs: 20 },
	'tenant world': { tenant: 'a' }
};

let link, servers = [], seq = 0;

/** The part of Redis the servers share: the lease, the snapshot and one ordered channel. */
function createLink() {
	const members = [];
	const queue = [];
	const shared = { holder: null, epoch: 0, snapshots: new Map(), reads: null, queue, held: false, marksErasure: true, refused: 0 };
	const send = (from, method, args) => { queue.push({ from, method, args: structuredClone(args) }); };
	shared.pump = () => {
		while (queue.length && !shared.held) {
			const { from, method, args } = queue.shift();
			for (const member of members) if (member.id !== from) member.handlers?.[method](...args);
		}
	};
	shared.join = id => {
		const member = { id, handlers: null };
		members.push(member);
		const holds = epoch => shared.holder === id && epoch === String(shared.epoch);
		const lease = () => ({ epoch: String(shared.epoch), leaseMs: 10000 });
		return {
			ownershipVersion: 1, instanceId: id, onMessage(handlers) { member.handlers = handlers; },
			async acquireOwner() {
				if (shared.holder === null) { shared.holder = id; shared.epoch++; }
				return shared.holder === id ? lease() : null;
			},
			async renewOwner(_topic, epoch) { return holds(epoch) ? lease() : null; },
			async releaseOwner(_topic, epoch) { if (holds(epoch)) shared.holder = null; return true; },
			async writeSnapshot(topic, payload, epoch) { if (holds(epoch)) shared.snapshots.set(topic, JSON.stringify(payload)); else shared.refused++; },
			async readSnapshot(topic) { await shared.reads; return JSON.parse(shared.snapshots.get(topic) ?? 'null'); },
			requestSync: (...args) => send(id, 'onSync', args),
			sendSyncReply: (topic, corr, _origin, payload, epoch) => send(id, 'onSyncReply', [topic, corr, payload, epoch]),
			relayBroadcast: (topic, event, data, exclude, order, epoch) => send(id, 'onBroadcast', [topic, event, data, exclude, order, id, epoch]),
			relayCommand: (...args) => send(id, 'onCommand', args),
			relayAck: (topic, key, _origin, payload, epoch) => send(id, 'onAck', [topic, key, payload, epoch]),
			relayLeave: (topic, key, origin, erased) => send(id, 'onLeave', [topic, key, origin, ...(shared.marksErasure ? [erased] : [])])
		};
	};
	return shared;
}

async function startServer(id, { tenant, ...extra } = {}) {
	vi.resetModules();
	const api = await import('../src/server.js');
	const smooth = await import('../src/server/smooth.js');
	const { mockPlatform } = await import('./helpers/mock-platform.js');
	api._setSmoothRuntime(await import('svelte-adapter-uws/plugins/smooth'));
	if (tenant) (await import('../src/server/tenant.js'))._setTenantResolver(user => user.tenant);
	const platform = mockPlatform();
	platform.smooth = link.join(id);
	const shape = api.live.smooth({
		topic: (_ctx, room) => 'board:' + room, topicArgs: 1, tickMs: 10, initial: { x: 0, y: 0 },
		apply: (state, command) => ({ x: state.x + command.dx, y: state.y }), ...extra
	});
	api.__register('board/sync', shape.__smoothSync, 'board');
	api.__register('board/command', shape.__smoothCommand, 'board');
	const call = async (ws, name, args) => {
		const call = 'c' + ++seq;
		api.handleRpc(ws, new TextEncoder().encode(JSON.stringify({ rpc: 'board/' + name, id: call, args: ['r1', ...args] })).buffer, platform);
		return await vi.waitFor(() => {
			link.pump();
			const reply = platform.sent.find(message => message.event === call);
			if (!reply) throw new Error('no answer to ' + name);
			return reply.data;
		}, { timeout: 5000, interval: 2 });
	};
	const server = {
		platform, room: () => [...smooth._smoothTopics.values()][0],
		async join(user) {
			const ws = mockWs({ id: user, ...(tenant && { tenant }) });
			const reply = await call(ws, 'sync', []);
			expect(reply).toMatchObject({ ok: true });
			return { ws, states: reply.data.states };
		},
		move: (ws, id) => call(ws, 'command', [[{ id, cmd: { dx: 1 } }]]),
		close: ws => api.close(ws, { platform }),
		purge: (user, of = tenant ?? null) => smooth._purgeSmoothUser(of, user),
		stop() { api._resetSmooth(); api._setSmoothRuntime(null); }
	};
	servers.push(server);
	return server;
}

const settle = async (ms = 40) => {
	for (let end = Date.now() + ms; Date.now() < end;) { link.pump(); await new Promise(resolve => setTimeout(resolve, 2)); }
	// A tick can enqueue messages during the last sleep.
	link.pump();
};
const keys = states => states.map(entry => entry.key).sort();
const removals = (server, key) => server.platform.published.filter(m => JSON.stringify(m).includes(JSON.stringify(key))
	&& (m.event === 'remove' || (m.event === 'cell-batch' && m.data.entries.some(e => e.remove && e.key === key)))).length;

afterEach(() => { for (const server of servers.splice(0)) server.stop(); });

describe.each(Object.entries(MODES))('erasing a visitor of another server (%s)', (_name, extra) => {
	async function room() {
		link = createLink();
		const a = await startServer('A', extra);
		const b = await startServer('B', extra);
		const ann = await a.join('ann');
		const bob = await b.join('bob');
		const eve = await b.join('eve');
		await b.move(eve.ws, 1);
		// The RPC only forwarded the command. Wait for A's tick and the
		// acknowledgement back on Eve's socket before testing a purge.
		await vi.waitFor(() => {
			link.pump();
			const ack = b.platform.sent.find(m => m.ws === eve.ws && m.event === 'ack');
			expect(ack?.data).toMatchObject({ id: 1, state: { x: 1, y: 0 } });
		}, { interval: 2, timeout: 2000 });
		expect(a.room().authority.get('eve').state).toEqual({ x: 1, y: 0 });
		return { a, b, ann, bob, eve };
	}
	async function gone({ a, b }) {
		await settle();
		expect(a.room().authority.get('eve')).toBeUndefined();
		expect(a.room().surrogates.size).toBe(1);
		expect(b.room().shadow?.has('eve') ?? false).toBe(false);
		expect(keys((await a.join('carl')).states)).toEqual(['ann', 'bob', 'carl']);
		expect(keys((await b.join('dora')).states)).toEqual(['ann', 'bob', 'carl', 'dora']);
		for (const text of link.snapshots.values()) expect(text).not.toContain('eve');
	}

	it.each([['A', 'B'], ['B', 'A']])('is gone for everybody when %s erases before %s', async (first, second) => {
		const here = await room();
		const of = { A: here.a, B: here.b };
		expect(of[first].purge('eve')).toBeGreaterThan(0);
		await settle(20);
		of[second].purge('eve');
		await settle(20);
		expect(removals(here.a, 'eve')).toBe(1);
		expect(removals(here.b, 'eve')).toBe(1);
		here.b.close(here.eve.ws);
		await gone(here);
	});

	it('is gone after a move that reaches the room between the two erasures', async () => {
		const here = await room();
		here.a.purge('eve');
		await here.b.move(here.eve.ws, 2);
		await settle(20);
		expect(here.a.room().authority.get('eve')).toBeDefined();
		here.b.purge('eve');
		await settle(20);
		expect(here.a.room().authority.get('eve')).toBeUndefined();
		here.b.close(here.eve.ws);
		await gone(here);
	});

	it.each([['A', 'B'], ['B', 'A']])('drops the room when nobody else is in it and %s erases before %s', async (first, second) => {
		const { a, b, ann, bob, eve } = await room();
		const of = { A: a, B: b };
		a.close(ann.ws);
		b.close(bob.ws);
		await settle();
		of[first].purge('eve');
		// If A erases first it drops the empty room on its next tick.
		await vi.waitFor(() => {
			link.pump();
			expect(a.room()).toBeUndefined();
		}, { interval: 2, timeout: 2000 });
		of[second].purge('eve');
		b.close(eve.ws);
		await settle();
		expect(b.room()).toBeUndefined();
		expect(link.holder).toBeNull();
		if (!extra.snapshot) expect(link.snapshots.size).toBe(0);
		for (const text of link.snapshots.values()) expect(text).not.toContain('eve');
	});

	it('keeps the figure of somebody connected to the server that runs the room until they leave', async () => {
		const { a, b, ann } = await room();
		a.purge('ann');
		b.purge('ann');
		expect(link.queue).toEqual([]);
		await settle();
		expect(a.room().authority.get('ann')).toBeDefined();
		expect(removals(b, 'ann')).toBe(0);
		a.close(ann.ws);
		await settle();
		expect(a.room().authority.get('ann')).toBeUndefined();
		expect(removals(b, 'ann')).toBe(1);
	});
});

it('keeps the page of an erased person alive until it closes', async () => {
	link = createLink();
	const a = await startServer('A');
	const b = await startServer('B');
	const ann = await a.join('ann');
	const eve = await b.join('eve');
	a.purge('eve');
	b.purge('eve');
	await settle();
	b.platform.published.length = 0;
	await a.move(ann.ws, 1);
	await settle();
	expect(b.platform.published.some(message => message.event === 'update' && message.data.key === 'ann')).toBe(true);
	b.close(eve.ws);
	expect(b.room()).toBeUndefined();
});

it('keeps a tab that joins while the older one is erased', async () => {
	link = createLink();
	const a = await startServer('A');
	const b = await startServer('B');
	await a.join('ann');
	const first = await b.join('eve');
	a.purge('eve');
	link.held = true;
	const joining = b.join('eve');
	await vi.waitFor(() => expect(link.queue.some(message => message.method === 'onSync')).toBe(true), { interval: 1 });
	b.purge('eve');
	link.held = false;
	const second = await joining;
	b.close(first.ws);
	await settle();
	expect(a.room().authority.get('eve')).toBeDefined();
	b.close(second.ws);
	await settle();
	expect(a.room().authority.get('eve')).toBeUndefined();
});

it('erases the last person from inside a tick', async () => {
	link = createLink();
	let empties = 0, erase = false, a;
	a = await startServer('A', {
		snapshot: true, snapshotDebounceMs: 20, onEmpty() { empties++; },
		onTick() { if (erase) a.purge('eve'); return true; }
	});
	const b = await startServer('B');
	const ann = await a.join('ann');
	await b.join('eve');
	a.close(ann.ws);
	await settle();
	erase = true;
	await settle();
	expect(a.room()).toBeUndefined();
	expect(empties).toBe(1);
	expect(link.snapshots.get('__smooth:board:r1')).toBe('[]');
});

it('keeps entities of the app and the same id in another tenant', async () => {
	link = createLink();
	const extra = { tenant: 'a', onTick(world) { world.ensure('guard', { x: 9, y: 0 }); } };
	const a = await startServer('A', extra);
	const b = await startServer('B', extra);
	await a.join('ann');
	await b.join('eve');
	await settle();
	for (const server of [a, b]) {
		expect(server.purge('eve', 'b')).toBe(0);
		server.purge('guard');
	}
	await settle();
	expect(keys(a.room().authority.catalog())).toEqual(['ann', 'eve', 'guard']);
});

describe('a saved room', () => {
	async function takeover() {
		link = createLink();
		const saved = [{ key: 'eve', state: { x: 5, y: 0 } }, { key: 'bob', state: { x: 7, y: 0 } }];
		link.snapshots.set('__smooth:board:r1', JSON.stringify(saved));
		return await startServer('A', { snapshot: true, snapshotDebounceMs: 20 });
	}

	it('is there for the players of a server that stops', async () => {
		link = createLink();
		const extra = { snapshot: true, snapshotDebounceMs: 20 };
		const a = await startServer('A', extra);
		const b = await startServer('B', extra);
		const ann = await a.join('ann');
		const players = [await b.join('bob'), await b.join('eve')];
		for (const { ws } of players) await b.move(ws, 1);
		await settle();
		a.close(ann.ws);
		await settle();
		for (const { ws } of players) b.close(ws);
		await settle();
		expect(a.room()).toBeUndefined();
		for (const user of ['bob', 'eve']) expect((await a.join(user)).states.find(entry => entry.key === user).state.x).toBe(1);
	});

	it.each([['A', 'B'], ['B', 'A']])('loses a person whose tab on the first server just closed (%s erases before %s)', async (first, second) => {
		link = createLink();
		const extra = { snapshot: true, snapshotDebounceMs: 20 };
		const of = { A: await startServer('A', extra), B: await startServer('B', extra) };
		const ann = await of.A.join('ann');
		await of.B.join('eve');
		const newer = await of.A.join('eve');
		of.A.close(ann.ws);
		await settle();
		of.A.close(newer.ws);
		expect(of.A.room().handovers.has('eve')).toBe(true);
		of[first].purge('eve');
		await settle(20);
		expect(of.A.room()).toBeUndefined();
		of[second].purge('eve');
		await settle(20);
		expect(link.snapshots.get('__smooth:board:r1')).toBe('[]');
	});

	it('is left to the new server by one that no longer runs the room', async () => {
		link = createLink();
		const extra = { snapshot: true, snapshotDebounceMs: 20 };
		const a = await startServer('A', extra);
		const b = await startServer('B', extra);
		await a.join('ann');
		await b.join('eve');
		await settle();
		link.holder = null;
		await b.join('bob');
		await settle();
		expect(a.room().owned).toBe(false);
		expect(a.room().authority.get('eve')).toBeDefined();
		link.refused = 0;
		a.purge('eve');
		expect(a.room().authority.get('eve')).toBeUndefined();
		expect(link.refused).toBe(0);
	});

	it('expires by itself when the coordinator does not say that a leave is an erasure', async () => {
		link = createLink();
		link.marksErasure = false;
		const extra = { snapshot: true, snapshotDebounceMs: 20 };
		const a = await startServer('A', extra);
		const b = await startServer('B', extra);
		const ann = await a.join('ann');
		await b.join('eve');
		a.close(ann.ws);
		await settle();
		b.purge('eve');
		await settle();
		a.purge('eve');
		expect(a.room()).toBeUndefined();
		expect(link.snapshots.get('__smooth:board:r1')).toContain('eve');
	});

	it('loses the erased person right after another server took the room over', async () => {
		const a = await takeover();
		await a.join('ann');
		expect(a.purge('eve')).toBeGreaterThan(0);
		await settle();
		expect(keys(JSON.parse(link.snapshots.get('__smooth:board:r1')))).toEqual(['ann', 'bob']);
		await a.join('bob');
		expect(a.room().authority.get('bob').state.x).toBe(7);
		await a.join('eve');
		expect(a.room().authority.get('eve').state.x).toBe(0);
	});

	it('loses the erased person while the server that takes over still reads it', async () => {
		const a = await takeover();
		let read;
		link.reads = new Promise(resolve => { read = resolve; });
		const joining = a.join('ann');
		await vi.waitFor(() => expect(a.room()?.ownerLoading).toBe(true));
		a.purge('eve');
		read();
		await joining;
		expect([...a.room().pendingSnapshot.keys()]).toEqual(['bob']);
		await settle();
		expect(link.snapshots.get('__smooth:board:r1')).not.toContain('eve');
	});
});
