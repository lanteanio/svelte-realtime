// Real-adapter end-to-end verification for explicitly shared realtime surfaces
// (`scope: 'shared'`) alongside tenant-isolated surfaces:
// - Cross-replica delivery via real `createShardedBus` across two `createTestServer`
//   instances for an unscoped visitor and two distinct tenants. The sharded
//   bus test models the Redis transport in memory.
// - Snapshot, live updates, and disconnect/reconnect replay agreement on shared
//   streams, static `live.derived`, `live.aggregate`, and `live.flag`.
// - Framework-owned `live.doc`, `live.smooth`, and `live.multiplayer` / `live.room`
//   connect, update, resume, identity isolation, and cleanup over real sockets.
//   REDIS_URL repeats that test on two independent servers with real Redis.

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import * as smoothPlugin from 'svelte-adapter-uws/plugins/smooth';
import { createShardedBus } from 'svelte-adapter-uws-extensions/redis/sharded-pubsub';
import * as primary from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { _resetOwnerForTests } from '../src/server/room-owner.js';
import { _presenceRef, state } from '../src/server/state.js';

const servers = [];
const buses = [];
const sockets = [];
const workers = [];
const clients = [];
let seq = 0;
const { live, realtime, setBus, setCronPlatform, __register, __registerDerived, __registerAggregate } = primary;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what = 'condition', timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(10);
	}
}

function createRedisPubSubHub() {
	const subscribers = new Set();
	return {
		duplicate() {
			const sub = new EventEmitter();
			const channels = new Set();
			sub.channels = channels;
			sub.ssubscribe = async (...names) => names.forEach((n) => channels.add(n));
			sub.sunsubscribe = async (n) => channels.delete(n);
			sub.disconnect = () => subscribers.delete(sub);
			subscribers.add(sub);
			return sub;
		},
		redis: {
			info: async () => 'redis_version:7.2.0\r\n',
			pipeline() {
				const commands = [];
				return {
					spublish: (channel, payload) => commands.push([channel, payload]),
					async exec() {
						return commands.map(([channel, payload]) => {
							const receivers = [...subscribers].filter((sub) => sub.channels.has(channel));
							for (const sub of receivers) sub.emit('smessage', channel, payload);
							return [null, receivers.length];
						});
					}
				};
			}
		}
	};
}

async function connectSocket(server, userQueue, user) {
	userQueue.push(user);
	const ws = new WebSocket(server.wsUrl);
	const frames = [];
	const calls = new Map();
	ws.addEventListener('message', (event) => {
		if (typeof event.data !== 'string') return;
		const frame = JSON.parse(event.data);
		const list = frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame];
		for (const item of list) {
			frames.push(item);
			if (item.topic === '__rpc' && calls.has(item.event)) {
				const pending = calls.get(item.event);
				calls.delete(item.event);
				clearTimeout(pending.timer);
				pending.resolve(item.data);
			}
		}
	});
	sockets.push(ws);
	await until(() => ws.readyState === WebSocket.OPEN, 'socket open');
	return {
		ws,
		frames,
		rpc(path, args = [], extra = {}) {
			const id = 'sh-' + (++seq);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					calls.delete(id);
					reject(new Error('Timed out waiting for RPC ' + path));
				}, 4000);
				calls.set(id, { resolve, timer });
				ws.send(JSON.stringify({ rpc: path, id, args, ...extra }));
			});
		},
		fire(path, args = []) {
			ws.send(JSON.stringify({ rpc: path, args }));
		},
		close() {
			try { ws.close(); } catch {}
		}
	};
}

beforeEach(() => {
	primary._resetLifecycle();
});

afterEach(async () => {
	for (const ws of sockets.splice(0)) { try { ws.close(); } catch {} }
	await Promise.all(servers.splice(0).map(s => s.close()));
	await Promise.all(buses.splice(0).map(b => b.deactivate()));
	for (const { api, crdt, smooth } of workers.splice(0)) {
		api._resetSmooth();
		api._resetCrdt();
		api._prepareHmr();
		crdt.destroy();
		smooth.destroy();
	}
	primary._resetCrdt();
	primary._resetSmooth();
	primary._setSmoothRuntime(null);
	primary._resetAggregates();
	primary._resetReplayRouting();
	_resetOwnerForTests();
	_resetTenantResolver();
	setBus(null);
	setCronPlatform(null);
	state.derivedPlatform = null;
	_presenceRef.clear();
	primary._prepareHmr();
	if (clients.length) {
		const client = clients[0];
		try {
			// Remove only keys under this run's unique prefix, including the
			// Smooth epoch counter, which intentionally has no expiry.
			let cursor = '0';
			do {
				const [next, keys] = await client.redis.scan(cursor, 'MATCH', client.key('*'));
				if (keys.length) await client.redis.del(...keys);
				cursor = next;
			} while (cursor !== '0');
		} finally {
			await Promise.all(clients.splice(0).map(c => c.quit()));
		}
	}
});

describe('real adapter: shared surfaces across replicas alongside tenant-isolated ones', () => {
	it('delivers shared stream, static derived, aggregate, flag, and replay across two replicas while keeping tenant streams isolated', async () => {
		const sharedItems = [{ id: 'init', title: 'Public Seed' }];
		const tenantItems = { acme: [{ id: 'a0', title: 'Acme Private' }], beta: [{ id: 'b0', title: 'Beta Private' }] };
		const accessTenants = [];

		// Same logical topic 'gallery' declared BOTH shared and tenant-scoped.
		const sharedGallery = live.stream('gallery', async () => [...sharedItems], {
			scope: 'shared',
			merge: 'crud',
			key: 'id',
			replay: true,
			access: (ctx) => {
				accessTenants.push(ctx.tenantId);
				return ctx.tenantId !== 'denied';
			}
		});
		const tenantGallery = live.stream('gallery', async (ctx) => [...(tenantItems[ctx.tenantId] || [])], {
			merge: 'crud',
			key: 'id',
			replay: true
		});
		const sharedSummary = live.derived(['gallery'], async () => ({ count: sharedItems.length }), {
			scope: 'shared',
			replay: true
		});
		const sharedTally = live.aggregate('gallery', {
			events: { init: () => 0, reduce: (n) => n + 1 }
		}, { topic: 'gallery-tally', scope: 'shared', replay: true });
		const sharedBanner = live.flag('gallery-banner', 'welcome', { scope: 'shared' });

		const postShared = live(async (ctx, item) => {
			if (ctx.tenantId === 'denied') throw new Error('blocked');
			sharedItems.push(item);
			ctx.shared.publish('gallery', 'created', item);
			return { postedBy: ctx.tenantId };
		});
		const postTenant = live(async (ctx, item) => {
			(tenantItems[ctx.tenantId] ||= []).push(item);
			ctx.publish('gallery', 'created', item);
			return { tenant: ctx.tenantId };
		});

		__register('gal/shared', live.public(sharedGallery));
		__register('gal/private', live.public(tenantGallery));
		__register('gal/summary', live.public(sharedSummary));
		__registerDerived('gal/summary', sharedSummary);
		__register('gal/tally', live.public(sharedTally));
		__registerAggregate('gal/tally', sharedTally);
		__register('gal/banner', live.public(sharedBanner));
		__register('gal/postShared', live.public(postShared));
		__register('gal/postTenant', live.public(postTenant));

		const tenant = (u) => (u && typeof u.tid === 'string' ? u.tid : null);
		const hub = createRedisPubSubHub();
		const sharedReplay = createReplay({ size: 50 });

		// Spin up two real uWS server replicas linked through two real createShardedBus instances.
		const users1 = [];
		const users2 = [];
		const bus1 = createShardedBus(hub, { channelPrefix: 'rt-sh:', platformContract: TEST_PLATFORM_CONTRACT });
		const bus2 = createShardedBus(hub, { channelPrefix: 'rt-sh:', platformContract: TEST_PLATFORM_CONTRACT });
		buses.push(bus1, bus2);

		const TEST_BUS = Symbol('test-bus');
		const routedBus = {
			wrap(platform) {
				const bus = platform?.[TEST_BUS];
				return bus ? bus.wrap(platform) : platform;
			}
		};
		setBus(routedBus);

		const gateLog = [];
		const makeReplicaHandler = (bus, userQueue, primary) => {
			const replicaHooks = realtime({
				tenant,
				async subscribe(_ws, logical, ctx) {
					gateLog.push({ logical, scope: ctx.scope, tenantId: ctx.tenantId, wireTopic: ctx.wireTopic });
					await bus.follow(ctx.wireTopic);
					return true;
				}
			});
			return {
				...replicaHooks,
				init(ctx) {
					ctx.platform[TEST_BUS] = bus;
					ctx.platform.replay = sharedReplay;
					// Only the primary replica calls `replicaHooks.init(ctx)` in-process so dev-mode
					// lifecycle tracking does not treat the second test server as an HMR replacement.
					if (primary) return replicaHooks.init(ctx);
				},
				upgrade() { return userQueue.shift() ?? {}; }
			};
		};

		const r1 = await createTestServer({ handler: makeReplicaHandler(bus1, users1, true) });
		const r2 = await createTestServer({ handler: makeReplicaHandler(bus2, users2, false) });
		servers.push(r1, r2);
		r1.platform.replay = sharedReplay;
		r2.platform.replay = sharedReplay;
		r1.platform[TEST_BUS] = bus1;
		r2.platform[TEST_BUS] = bus2;

		await bus1.activate(r1.platform);
		// Snapshot R2's local publish and relay receiver before RPC dispatch wraps R2's platform with
		// in-process reactive watchers, so R2 models a distinct replica process: every
		// derived/aggregate/flag update reaching Beta on R2 must arrive over the bus.
		const r2LocalTarget = Object.assign(Object.create(r2.platform), {
			publish: r2.platform.publish.bind(r2.platform),
			deliverReceived: r2.platform.deliverReceived?.bind(r2.platform),
			...(typeof r2.platform.publishBatched === 'function'
				? { publishBatched: r2.platform.publishBatched.bind(r2.platform) }
				: {})
		});
		await bus2.activate(r2LocalTarget);
		primary._activateDerived(r1.platform);
		setCronPlatform(r1.platform);

		const guest = await connectSocket(r1, users1, { id: 'g1' });
		const acme = await connectSocket(r1, users1, { id: '1', tid: 'acme' });
		const beta = await connectSocket(r2, users2, { id: '1', tid: 'beta' });
		const denied = await connectSocket(r2, users2, { id: 'x', tid: 'denied' });

		// Authorization preserves caller's trusted tenantId on shared streams.
		const deniedRes = await denied.rpc('gal/shared', [], { stream: true });
		expect(deniedRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(accessTenants).toContain('denied');

		// Unscoped visitor (R1), Tenant A (R1), and Tenant B (R2) all subscribe to the shared surfaces.
		const [gSub, aSub, bSub] = await Promise.all([
			guest.rpc('gal/shared', [], { stream: true }),
			acme.rpc('gal/shared', [], { stream: true }),
			beta.rpc('gal/shared', [], { stream: true })
		]);
		expect(gSub).toMatchObject({ ok: true, topic: '@s/gallery', data: [{ id: 'init', title: 'Public Seed' }] });
		expect(aSub).toMatchObject({ ok: true, topic: '@s/gallery', data: [{ id: 'init', title: 'Public Seed' }] });
		expect(bSub).toMatchObject({ ok: true, topic: '@s/gallery', data: [{ id: 'init', title: 'Public Seed' }] });

		// Tenant-scoped streams on the same logical name 'gallery' stay strictly isolated.
		const [aPriv, bPriv] = await Promise.all([
			acme.rpc('gal/private', [], { stream: true }),
			beta.rpc('gal/private', [], { stream: true })
		]);
		expect(aPriv).toMatchObject({ ok: true, topic: '@t/acme/gallery', data: [{ id: 'a0', title: 'Acme Private' }] });
		expect(bPriv).toMatchObject({ ok: true, topic: '@t/beta/gallery', data: [{ id: 'b0', title: 'Beta Private' }] });

		// realtime({ subscribe }) receives logical topics + unambiguous scope + preserved tenantId.
		expect(gateLog).toEqual(expect.arrayContaining([
			{ logical: 'gallery', scope: 'shared', tenantId: null, wireTopic: '@s/gallery' },
			{ logical: 'gallery', scope: 'shared', tenantId: 'acme', wireTopic: '@s/gallery' },
			{ logical: 'gallery', scope: 'shared', tenantId: 'beta', wireTopic: '@s/gallery' },
			{ logical: 'gallery', scope: 'tenant', tenantId: 'acme', wireTopic: '@t/acme/gallery' },
			{ logical: 'gallery', scope: 'tenant', tenantId: 'beta', wireTopic: '@t/beta/gallery' }
		]));

		// Subscribe to shared static derived, aggregate, and flag across both replicas.
		const [bSum, bTally, bFlag] = await Promise.all([
			beta.rpc('gal/summary', [], { stream: true }),
			beta.rpc('gal/tally', [], { stream: true }),
			beta.rpc('gal/banner', [], { stream: true })
		]);
		expect(bSum).toMatchObject({ ok: true, topic: '@s/gal/summary', data: { count: 1 } });
		expect(bTally).toMatchObject({ ok: true, topic: '@s/gallery-tally', data: { events: 0 } });
		expect(bFlag).toMatchObject({ ok: true, topic: '@s/gallery-banner', data: 'welcome' });
		await Promise.all([
			guest.rpc('gal/banner', [], { stream: true }),
			acme.rpc('gal/summary', [], { stream: true }),
			acme.rpc('gal/tally', [], { stream: true })
		]);

		// Tenant A on Replica 1 publishes to shared gallery -> guest (R1), Tenant A (R1), and Tenant B (R2) ALL receive it!
		const postRes = await acme.rpc('gal/postShared', [{ id: 'p1', title: 'From Acme' }]);
		expect(postRes).toMatchObject({ ok: true, data: { postedBy: 'acme' } });

		await until(() => guest.frames.some((f) => f.topic === '@s/gallery' && f.data?.id === 'p1'), 'guest shared frame');
		await until(() => acme.frames.some((f) => f.topic === '@s/gallery' && f.data?.id === 'p1'), 'acme shared frame');
		await until(() => beta.frames.some((f) => f.topic === '@s/gallery' && f.data?.id === 'p1'), 'beta replica-2 shared frame');
		await until(() => beta.frames.some((f) => f.topic === '@s/gal/summary' && f.data?.count === 2), 'beta replica-2 derived frame');
		await until(() => beta.frames.some((f) => f.topic === '@s/gallery-tally' && f.data?.events === 1), 'beta replica-2 aggregate frame');

		// Shared flag update on R1 reaches Tenant B on R2.
		sharedBanner.set('open');
		await until(() => beta.frames.some((f) => f.topic === '@s/gallery-banner' && f.data === 'open'), 'beta replica-2 flag frame');

		// Tenant A publishes to its private tenant stream -> ONLY Tenant A receives '@t/acme/gallery', NOT guest or Tenant B.
		await acme.rpc('gal/postTenant', [{ id: 'a1', title: 'Acme Secret' }]);
		await until(() => acme.frames.some((f) => f.topic === '@t/acme/gallery' && f.data?.id === 'a1'), 'acme private frame');
		// Both peers receive this later publication from the same sender.
		// Wait for it before checking that the preceding private one stayed local.
		sharedBanner.set('after-private');
		await until(() => [beta, guest].every(peer => peer.frames.some(f => f.topic === '@s/gallery-banner' && f.data === 'after-private')), 'flag after private edit');
		expect(beta.frames.some((f) => f.data?.id === 'a1')).toBe(false);
		expect(guest.frames.some((f) => f.data?.id === 'a1')).toBe(false);

		// Disconnect Tenant B, publish while offline, then resume with replay cursor -> gap-fill agrees on @s/!
		const lastGalleryFrame = [...beta.frames].reverse().find((f) => f.topic === '@s/gallery');
		const lastSummaryFrame = [...beta.frames].reverse().find((f) => f.topic === '@s/gal/summary');
		const lastTallyFrame = [...beta.frames].reverse().find((f) => f.topic === '@s/gallery-tally');
		expect(lastGalleryFrame?.seq).toBeGreaterThan(0);
		expect(lastSummaryFrame?.seq).toBeGreaterThan(0);
		expect(lastTallyFrame?.seq).toBeGreaterThan(0);

		beta.close();
		await until(() => beta.ws.readyState === WebSocket.CLOSED, 'beta disconnect');

		await guest.rpc('gal/postShared', [{ id: 'p2', title: 'While Beta Offline' }]);
		await until(() => acme.frames.some((f) => f.topic === '@s/gallery' && f.data?.id === 'p2'), 'p2 delivered');
		await until(() => acme.frames.some(f => f.topic === '@s/gal/summary' && f.data?.count === 3), 'summary for offline edit');
		await until(() => acme.frames.some(f => f.topic === '@s/gallery-tally' && f.data?.events === 2), 'aggregate for offline edit');

		const betaReconnected = await connectSocket(r2, users2, { id: '1', tid: 'beta' });
		const [resumedGallery, resumedSummary, resumedTally] = await Promise.all([
			betaReconnected.rpc('gal/shared', [], { stream: true, seq: lastGalleryFrame.seq, epoch: lastGalleryFrame.epoch ?? bSub.epoch }),
			betaReconnected.rpc('gal/summary', [], { stream: true, seq: lastSummaryFrame.seq, epoch: lastSummaryFrame.epoch ?? bSum.epoch }),
			betaReconnected.rpc('gal/tally', [], { stream: true, seq: lastTallyFrame.seq, epoch: lastTallyFrame.epoch ?? bTally.epoch })
		]);
		expect(resumedGallery).toMatchObject({
			ok: true,
			topic: '@s/gallery',
			replay: true,
			data: [expect.objectContaining({ event: 'created', data: { id: 'p2', title: 'While Beta Offline' } })]
		});
		expect(resumedSummary).toMatchObject({
			ok: true,
			topic: '@s/gal/summary',
			replay: true,
			data: [expect.objectContaining({ event: 'set', data: { count: 3 } })]
		});
		expect(resumedTally).toMatchObject({
			ok: true,
			topic: '@s/gallery-tally',
			replay: true,
			data: [expect.objectContaining({ event: 'set', data: { events: 2 } })]
		});
	});

	async function startWorker(api, persisted, client, snapshot = false) {
		const { live, __register } = api;
		const sharedDoc = live.doc({
			scope: 'shared',
			topic: (_ctx, id) => 'canvas:' + id,
			topicArgs: 1,
			guard: () => ({ read: true, write: true }),
			persist: {
				load: (key) => persisted.get(key) ?? null,
				store: (key, bytes) => { persisted.set(key, new Uint8Array(bytes)); }
			},
			persistOnEmpty: true
		});
		const tenantDoc = live.doc({
			topic: (_ctx, id) => 'canvas:' + id,
			topicArgs: 1,
			guard: () => ({ read: true, write: true }),
			persistOnEmpty: false
		});

		const sharedSmooth = live.smooth({
			scope: 'shared',
			snapshot,
			topic: (_ctx, id) => 'arena:' + id,
			topicArgs: 1,
			tickMs: 20,
			initial: { x: 0 },
			guard: () => true,
			apply: (s, cmd) => ({ x: s.x + (cmd.dx || 0) })
		});

		const sharedRoom = live.multiplayer({
			scope: 'shared',
			topic: (_ctx, id) => 'stage:' + id,
			topicArgs: 1,
			guard: ctx => {
				if (ctx.tenantId === 'denied') throw new api.LiveError('FORBIDDEN', 'Not a member');
			},
			presence: (ctx) => ({ tenant: ctx.tenantId ?? 'public', uid: ctx.user?.id }),
			cursors: true,
			typing: true,
			locks: ['tile'],
			reactions: true,
			owner: true,
			ownerOnly: ['seal'],
			actions: {
				seal: async (ctx) => {
					ctx.publish('updated', { id: 'sealed', by: await ctx.owner() });
					return { sealedBy: await ctx.owner() };
				}
			}
		});

		__register('sh/sdoc/__doc/sync', live.public(sharedDoc.__docSync));
		__register('sh/sdoc/__doc/update', live.public(sharedDoc.__docUpdate));
		__register('sh/sdoc/__doc/close', live.public(sharedDoc.__docClose));
		__register('sh/tdoc/__doc/sync', live.public(tenantDoc.__docSync));
		__register('sh/tdoc/__doc/update', live.public(tenantDoc.__docUpdate));
		__register('sh/tdoc/__doc/close', live.public(tenantDoc.__docClose));

		__register('sh/sm/__smooth/sync', live.public(sharedSmooth.__smoothSync));
		__register('sh/sm/__smooth/command', live.public(sharedSmooth.__smoothCommand));

		__register('sh/mp/__data', live.public(sharedRoom.__dataStream));
		__register('sh/mp/__presence', live.public(sharedRoom.__presenceStream));
		__register('sh/mp/__cursors', live.public(sharedRoom.__cursorStream));
		__register('sh/mp/__owner', live.public(sharedRoom.__ownerStream));
		__register('sh/mp/__reactions', live.public(sharedRoom.__reactionStream));
		__register('sh/mp/__cursor/move', live.public(sharedRoom.__cursorMove));
		__register('sh/mp/__presence/update', live.public(sharedRoom.__presenceUpdate));
		__register('sh/mp/__reaction/emit', live.public(sharedRoom.__reactionEmit));
		__register('sh/mp/seal', live.public(sharedRoom.__actions.seal));

		let cluster;
		if (client) {
			const { createCrdtCluster } = await import('svelte-adapter-uws-extensions/redis/crdt');
			const { createSmoothCluster } = await import('svelte-adapter-uws-extensions/redis/smooth');
			const { createPubSubBus } = await import('svelte-adapter-uws-extensions/redis/pubsub');
			cluster = {
				redis: client,
				crdt: createCrdtCluster(client),
				smooth: createSmoothCluster(client),
				bus: createPubSubBus(client, { platformContract: TEST_PLATFORM_CONTRACT })
			};
			workers.push({ api, ...cluster });
		}
		api._setSmoothRuntime(smoothPlugin);
		const hooks = api.realtime({ tenant: u => u?.tid ?? null, bus: cluster?.bus });
		const users = [];
		const srv = await createTestServer({
			handler: {
				...hooks,
				init(ctx) {
					if (cluster) {
						const { redis, crdt, smooth } = cluster;
						Object.assign(ctx.platform, { redis, crdt, smooth });
					}
					return hooks.init(ctx);
				},
				upgrade() { return users.shift() ?? {}; }
			}
		});
		servers.push(srv);
		return user => connectSocket(srv, users, user);
	}

	it.skipIf(!process.env.REDIS_URL).each(['acquireOwner', 'readSnapshot'])(
		'answers an idle visitor while the owner awaits Redis %s', async method => {
			const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
			const keyPrefix = 'rt-join-' + randomUUID() + ':';
			const peers = [];
			for (const id of ['local', 'remote']) {
				const client = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
				clients.push(client);
				vi.resetModules();
				const connect = await startWorker(await import('../src/server.js'), new Map(), client, method === 'readSnapshot');
				peers.push(await connect({ id }));
			}
			// Delay only the return of a real Redis operation. Release it once
			// the owner's handler has processed the other worker's request.
			const owner = workers[0].smooth;
			const blocked = Promise.withResolvers();
			const resume = Promise.withResolvers();
			const operation = owner[method].bind(owner);
			owner[method] = async (...args) => {
				const result = await operation(...args);
				blocked.resolve();
				await resume.promise;
				return result;
			};
			const listen = owner.onMessage.bind(owner);
			let arrivals = 0;
			owner.onMessage = handlers => listen({
				...handlers,
				onSync(...args) {
					arrivals++;
					handlers.onSync(...args);
					resume.resolve();
				}
			});
			const join = peer => peer.rpc('sh/sm/__smooth/sync', ['idle']);
			const local = join(peers[0]);
			try {
				await Promise.race([blocked.promise, local.then(() => { throw new Error('Owner did not wait for Redis'); })]);
				const channel = clients[0].key('smooth:events');
				await expect.poll(() => clients[0].redis.pubsub('NUMSUB', channel)).toEqual([channel, 1]);
				const [home, visitor] = await Promise.all([local, join(peers[1])]);
				expect(home.ok).toBe(true);
				expect(visitor.data.states.map(row => row.key).sort()).toEqual(['local', 'remote']);
				expect(arrivals).toBe(1);
			} finally { resume.resolve(); }
		}, 15000
	);

	async function exerciseSurfaces(clustered) {
		const persisted = new Map();
		if (clustered) {
			const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
			const keyPrefix = 'rt-shared-' + randomUUID() + ':';
			for (let i = 0; i < 2; i++) clients.push(createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false }));
		}
		if (clustered) vi.resetModules();
		const origin = clustered ? await import('../src/server.js') : primary;
		const first = await startWorker(origin, persisted, clients[0]);
		let second = first;
		if (clustered) {
			// A second socket alone shares the first server's in-memory authority,
			// presence, and Smooth records. Import an independent Realtime registry.
			vi.resetModules();
			const peer = await import('../src/server.js');
			expect(peer.__register).not.toBe(origin.__register);
			second = await startWorker(peer, persisted, clients[1]);
		}
		const acme = await first({ id: '1', tid: 'acme' });
		const beta = await second({ id: '1', tid: 'beta' });
		const guest = await second({ id: '1' });

		// --- 1. Shared live.doc alongside tenant live.doc on the same logical name ---
		const [sdA, sdB, sdG] = await Promise.all([
			acme.rpc('sh/sdoc/__doc/sync', ['main', [], 1]),
			beta.rpc('sh/sdoc/__doc/sync', ['main', [], 1]),
			guest.rpc('sh/sdoc/__doc/sync', ['main', [], 1])
		]);
		expect(sdA.data.topic).toBe('@s/canvas:main');
		expect(sdB.data.topic).toBe('@s/canvas:main');
		expect(sdG.data.topic).toBe('@s/canvas:main');
		if (clustered) {
			const client = clients[0];
			await expect.poll(() => client.redis.pubsub('NUMSUB', client.key('crdt:events')), { timeout: 4000 }).toEqual([client.key('crdt:events'), 2]);
		}

		const edit = new Y.Doc();
		edit.getMap('m').set('from', 'acme');
		expect(await acme.rpc('sh/sdoc/__doc/update', ['main', Array.from(Y.encodeStateAsUpdate(edit)), 1])).toMatchObject({ ok: true });
		edit.destroy();
		await until(() => guest.frames.some(f => f.topic === '__crdt:@s/canvas:main' && f.event === 'crdt'), 'guest document update');

		// Re-sync from guest sees acme's shared edit; tenant doc on the exact same logical name 'main' stays empty!
		const sdG2 = await guest.rpc('sh/sdoc/__doc/sync', ['main', [], 2]);
		const checkShared = new Y.Doc();
		Y.applyUpdate(checkShared, Buffer.from(sdG2.data.diff, 'base64'));
		expect(checkShared.getMap('m').toJSON()).toEqual({ from: 'acme' });
		checkShared.destroy();

		const tdA = await acme.rpc('sh/tdoc/__doc/sync', ['main', [], 1]);
		expect(tdA.data.topic).toBe('@t/acme/canvas:main');
		const checkTenant = new Y.Doc();
		Y.applyUpdate(checkTenant, Buffer.from(tdA.data.diff, 'base64'));
		expect(checkTenant.getMap('m').toJSON()).toEqual({});
		checkTenant.destroy();

		// Closing all mounts persists shared doc under '@s/canvas:main'.
		await Promise.all([
			acme.rpc('sh/sdoc/__doc/close', ['main', 1]),
			beta.rpc('sh/sdoc/__doc/close', ['main', 1]),
			guest.rpc('sh/sdoc/__doc/close', ['main', 1]),
			guest.rpc('sh/sdoc/__doc/close', ['main', 2])
		]);
		await until(() => persisted.has('@s/canvas:main'), 'shared doc persisted');
		expect(persisted.has('canvas:main')).toBe(false);

		// --- 2. Shared live.smooth with identical userId === '1' across tenants + unscoped ---
		const smA = await acme.rpc('sh/sm/__smooth/sync', ['a1']);
		if (clustered) {
			const client = clients[0];
			await expect.poll(() => client.redis.pubsub('NUMSUB', client.key('smooth:events')), { timeout: 4000 }).toEqual([client.key('smooth:events'), 1]);
		}
		const smB = await beta.rpc('sh/sm/__smooth/sync', ['a1']);
		const smG = await guest.rpc('sh/sm/__smooth/sync', ['a1']);
		expect(smA.data).toMatchObject({ topic: '@s/arena:a1', you: '@t/acme/1' });
		expect(smB.data).toMatchObject({ topic: '@s/arena:a1', you: '@t/beta/1' });
		expect(smG.data).toMatchObject({ topic: '@s/arena:a1', you: '1' });

		acme.fire('sh/sm/__smooth/command', ['a1', [{ id: 1, cmd: { dx: 10 } }]]);
		beta.fire('sh/sm/__smooth/command', ['a1', [{ id: 1, cmd: { dx: 25 } }]]);
		guest.fire('sh/sm/__smooth/command', ['a1', [{ id: 1, cmd: { dx: 3 } }]]);
		for (const viewer of [acme, guest]) {
			await expect.poll(async () => {
				const snap = await viewer.rpc('sh/sm/__smooth/sync', ['a1']);
				return Object.fromEntries(snap.data.states.map(s => [s.key, s.state.x]));
			}, { timeout: 4000 }).toEqual({ '@t/acme/1': 10, '@t/beta/1': 25, '1': 3 });
		}

		// --- 3. Shared live.multiplayer (self key, presence, cursors, locks, reactions, ownerOnly, cleanup) ---
		const denied = await second({ id: '1', tid: 'denied' });
		expect(await denied.rpc('sh/mp/__data', ['s1'], { stream: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		const mpA = await acme.rpc('sh/mp/__data', ['s1'], { stream: true });
		const mpB = await beta.rpc('sh/mp/__data', ['s1'], { stream: true });
		const mpG = await guest.rpc('sh/mp/__data', ['s1'], { stream: true });
		expect(mpA).toMatchObject({ ok: true, topic: '@s/stage:s1', self: '@t/acme/1' });
		expect(mpB).toMatchObject({ ok: true, topic: '@s/stage:s1', self: '@t/beta/1' });
		expect(mpG).toMatchObject({ ok: true, topic: '@s/stage:s1', self: '1' });

		const [presB, curB, ownB, reactB] = await Promise.all([
			beta.rpc('sh/mp/__presence', ['s1'], { stream: true }),
			beta.rpc('sh/mp/__cursors', ['s1'], { stream: true }),
			beta.rpc('sh/mp/__owner', ['s1'], { stream: true }),
			beta.rpc('sh/mp/__reactions', ['s1'], { stream: true })
		]);
		expect(presB.self).toBe('@t/beta/1');
		expect(presB.data.map((e) => e.key).sort()).toEqual(['1', '@t/acme/1', '@t/beta/1']);
		expect(curB).toMatchObject({ ok: true, topic: '@s/stage:s1:cursors', self: '@t/beta/1' });
		expect(ownB).toMatchObject({ ok: true, topic: '@s/stage:s1:owner', self: '@t/beta/1', data: { key: '@t/acme/1' } });
		expect(reactB).toMatchObject({ ok: true, topic: '@s/stage:s1:reactions', self: '@t/beta/1' });

		// Cursors, sticky lock, and reactions all broadcast on @s/stage:s1:* with distinct participant keys.
		acme.fire('sh/mp/__cursor/move', ['s1', { x: 42, y: 7 }]);
		acme.fire('sh/mp/__presence/update', ['s1', { typing: true, 'lock:tile': true }]);
		acme.fire('sh/mp/__reaction/emit', ['s1', 'sparkle', { x: 1, y: 2 }]);
		await until(() => beta.frames.some((f) => f.topic === '@s/stage:s1:cursors' && f.data?.key === '@t/acme/1' && f.data?.x === 42), 'shared cursor frame');
		await until(() => beta.frames.some((f) => f.topic === '@s/stage:s1:presence' && f.data?.key === '@t/acme/1' && f.data?.['lock:tile'] === true), 'shared lock frame');
		await until(() => beta.frames.some((f) => f.topic === '@s/stage:s1:reactions' && f.data?.key === '@t/acme/1' && f.data?.token === 'sparkle'), 'shared reaction frame');

		// ownerOnly denies Tenant B (same userId '1'!) and allows Tenant A.
		expect(await beta.rpc('sh/mp/seal', ['s1'])).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await acme.rpc('sh/mp/seal', ['s1'])).toMatchObject({ ok: true, data: { sealedBy: '@t/acme/1' } });
		await until(() => guest.frames.some((f) => f.topic === '@s/stage:s1' && f.event === 'updated' && f.data?.id === 'sealed'), 'shared action broadcast');

		// Clean disconnect of Tenant A leaves Tenant B & guest connected and hands ownership to Tenant B.
		acme.ws.close(1000, 'leave');
		await expect.poll(() => beta.frames.filter(f =>
			f.topic === '@s/stage:s1:owner' || (f.topic === '@s/stage:s1:presence' && f.event === 'leave')
		).map(f => [f.topic, f.data?.key]), { timeout: 10000 }).toEqual(expect.arrayContaining([
			['@s/stage:s1:owner', '@t/beta/1'],
			['@s/stage:s1:presence', '@t/acme/1']
		]));

		// Tenant B now holds ownership and can execute ownerOnly actions; Tenant A resuming rejoins @s/stage:s1 cleanly.
		expect(await beta.rpc('sh/mp/seal', ['s1'])).toMatchObject({ ok: true, data: { sealedBy: '@t/beta/1' } });
		const acmeResumed = await first({ id: '1', tid: 'acme' });
		const restored = await acmeResumed.rpc('sh/sdoc/__doc/sync', ['main', [], 3]);
		expect(restored.data.topic).toBe('@s/canvas:main');
		const reloaded = new Y.Doc();
		Y.applyUpdate(reloaded, Buffer.from(restored.data.diff, 'base64'));
		expect(reloaded.getMap('m').toJSON()).toEqual({ from: 'acme' });
		reloaded.destroy();
		const [mpAResumed, ownAResumed] = await Promise.all([
			acmeResumed.rpc('sh/mp/__data', ['s1'], { stream: true }),
			acmeResumed.rpc('sh/mp/__owner', ['s1'], { stream: true })
		]);
		expect(mpAResumed).toMatchObject({ ok: true, topic: '@s/stage:s1', self: '@t/acme/1' });
		expect(ownAResumed).toMatchObject({ ok: true, topic: '@s/stage:s1:owner', self: '@t/acme/1', data: { key: '@t/beta/1' } });
	}

	it('keeps shared doc, Smooth and multiplayer identities distinct on a single server', () => exerciseSurfaces(false), 15000);
	it.skipIf(!process.env.REDIS_URL)('shares doc, Smooth and multiplayer across independent Redis-backed servers', () => exerciseSurfaces(true), 25000);
});
