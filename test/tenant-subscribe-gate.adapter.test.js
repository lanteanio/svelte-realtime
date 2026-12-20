// A tenant session reading another organization's audit log, end to end on the
// adapter's test server. The application guards the audit topics only with its
// own subscribe gate, written against logical topic names. A stream subscribe
// resolves the tenant-scoped wire topic on the server, and a raw wire subscribe
// names it on the client; in both, the gate must see the logical topic, and a
// topic of another tenant must never reach it.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as subscriptions from 'svelte-adapter-uws/subscriptions';
import { live, realtime, __register, _prepareHmr, _resetCrdt, _resetLifecycle, _resetSmooth } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';

const hasPrefixGate = Reflect.get(subscriptions, 'hasPrefixSubscribeGate');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

const AUDIT = [
	{ id: 'a1', org: 'acme', action: 'login' },
	{ id: 'g1', org: 'globex', action: 'wire transfer' }
];

let server;
let sockets;
let users;

/** The application gate: an audit topic only for members of its organization. */
function auditGate(ws, topic) {
	const match = /^audit:(acme|globex)$/.exec(topic);
	return match ? match[1] === ws.getUserData().org : true;
}

async function start(options = {}, handlerOverrides = {}) {
	__register('auditlog/feed', live.stream(
		(ctx, org) => 'audit:' + org,
		async (ctx, org) => AUDIT.filter((row) => row.org === org),
		{ merge: 'crud', key: 'id' }
	));
	__register('auditlog/count', live.stream(
		(ctx, org) => 'audit:' + org,
		async (ctx, org) => ({ count: AUDIT.filter((row) => row.org === org).length }),
		{ merge: 'set' }
	));
	const hooks = realtime({ tenant: (user) => user.tenant ?? null, subscribe: auditGate, ...options });
	const extra = typeof handlerOverrides === 'function' ? handlerOverrides(hooks) : handlerOverrides;
	server = await createTestServer({ handler: { ...hooks, ...extra, upgrade() { return users.shift(); } } });
}

async function connect(user) {
	users.push(user);
	const socket = new WebSocket(server.wsUrl);
	const frames = [];
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		if (frame.type === 'batch' && Array.isArray(frame.events)) frames.push(...frame.events);
		else frames.push(frame);
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	sockets.push(socket);
	let next = 0;
	const reply = (id) => frames.find((f) => f.topic === '__rpc' && f.event === id && typeof f.data?.ok === 'boolean')?.data;
	const rpc = async (path, args, options) => {
		const id = 's' + (++next);
		socket.send(JSON.stringify({ rpc: path, id, args, ...options }));
		await until(() => reply(id), 'the RPC reply');
		return reply(id);
	};
	return {
		frames,
		rpc,
		stream: (path, ...args) => rpc(path, args, { stream: true, attach: true }),
		async wire(topic) {
			const ref = ++next;
			socket.send(JSON.stringify({ type: 'subscribe', topic, ref }));
			await until(() => frames.some((f) => f.ref === ref && (f.type === 'subscribed' || f.type === 'subscribe-denied')), 'the wire subscribe ack');
			return frames.find((f) => f.ref === ref);
		},
		async wireBatch(topics) {
			const ref = ++next;
			socket.send(JSON.stringify({ type: 'subscribe-batch', topics, ref }));
			const acks = () => frames.filter((f) => f.ref === ref && (f.type === 'subscribed' || f.type === 'subscribe-denied'));
			await until(() => acks().length === topics.length, 'the batch subscribe acks');
			return acks();
		}
	};
}

beforeEach(() => {
	sockets = [];
	users = [];
	_resetLifecycle();
});

afterEach(async () => {
	for (const socket of sockets) socket.close();
	await server?.close();
	server = null;
	_resetCrdt();
	_resetSmooth();
	_resetTenantResolver();
	_prepareHmr();
});

describe('an application subscribe gate under tenancy, on the real adapter', () => {
	it('refuses another organization\'s audit log through a stream subscribe', async () => {
		await start();
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		const denied = await alice.stream('auditlog/feed', 'globex');
		expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(JSON.stringify(alice.frames)).not.toContain('wire transfer');
		const own = await alice.stream('auditlog/feed', 'acme');
		expect(own).toMatchObject({ ok: true, topic: '@t/acme/audit:acme', data: [{ id: 'a1', org: 'acme', action: 'login' }] });
	});

	it('admits a second stream on the topic a connection already holds and keeps delivering to both', async () => {
		await start();
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.stream('auditlog/feed', 'acme')).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });
		expect(await alice.stream('auditlog/count', 'acme')).toMatchObject({ ok: true, topic: '@t/acme/audit:acme', data: { count: 1 } });
		server.platform.publish('@t/acme/audit:acme', 'created', { id: 'a2', org: 'acme', action: 'export' });
		await until(() => alice.frames.some((f) => f.topic === '@t/acme/audit:acme' && f.event === 'created'), 'the live audit row');
	});

	it('refuses a raw wire subscribe to another tenant and gates the own one by its logical topic', async () => {
		await start({ authorizeWireSubscribe: false });
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.wire('@t/globex/audit:globex')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect(await alice.wire('@t/acme/audit:globex')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect(await alice.wire('@t/acme/audit:acme')).toMatchObject({ type: 'subscribed' });
		const anonymous = await connect({ id: 'anon' });
		expect(await anonymous.wire('@t/acme/audit:acme')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
	});

	it('refuses wire membership requested under an overriding direct subscribe hook', async () => {
		await start({ subscribe: undefined, authorizeWireSubscribe: false }, { subscribe: auditGate });
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.wire('@t/acme/audit:globex')).toMatchObject({ type: 'subscribe-denied' });
		const denied = await alice.stream('auditlog/feed', 'globex');
		expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(JSON.stringify(alice.frames)).not.toContain('wire transfer');
		server.platform.publish('@t/acme/audit:globex', 'created', { id: 'g2', org: 'globex', action: 'secret payout' });
		await sleep(40);
		expect(JSON.stringify(alice.frames)).not.toContain('secret payout');
	});

	it('refuses server membership requested in open() under an overriding direct subscribe hook', async () => {
		await start({ subscribe: undefined }, (hooks) => ({
			subscribe: auditGate,
			async open(ws, ctx) {
				hooks.open?.(ws, ctx);
				await ctx.platform.subscribe(ws, '@t/acme/audit:globex');
			}
		}));
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		await sleep(20);
		const denied = await alice.stream('auditlog/feed', 'globex');
		expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(JSON.stringify(alice.frames)).not.toContain('wire transfer');
		server.platform.publish('@t/acme/audit:globex', 'created', { id: 'g3', org: 'globex', action: 'secret payout' });
		await sleep(40);
		expect(JSON.stringify(alice.frames)).not.toContain('secret payout');
	});

	it('admits a pre-existing membership granted through the realtime() subscribe hooks', async () => {
		await start({}, (hooks) => ({
			async open(ws, ctx) {
				hooks.open?.(ws, ctx);
				await ctx.platform.subscribe(ws, '@t/acme/audit:acme');
			}
		}));
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		await sleep(20);
		const own = await alice.stream('auditlog/feed', 'acme');
		expect(own).toMatchObject({ ok: true, topic: '@t/acme/audit:acme', data: [{ id: 'a1', org: 'acme', action: 'login' }] });
	});

	it('still requires a configured application policy to run on native adapters', async () => {
		await start({ subscribe: () => false }, { subscribe: undefined });
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.stream('auditlog/feed', 'acme')).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
	});

	it('installs the native gate at init and reuses a grant made by a direct subscribe hook', async () => {
		const seen = [];
		await start({ subscribe: undefined, authorizeWireSubscribe: false }, {
			subscribe(ws, topic, ctx) {
				seen.push([topic, ctx.wireTopic]);
				return auditGate(ws, topic);
			}
		});
		expect(hasPrefixGate('@t/')).toBe(true);
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.wire('@t/acme/audit:acme')).toMatchObject({ type: 'subscribed' });
		expect(await alice.stream('auditlog/feed', 'acme')).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });
		expect(seen).toEqual([['audit:acme', '@t/acme/audit:acme']]);
	});

	it('checks tenant ownership before a direct application hook on every surface', async () => {
		const seen = [];
		const opened = [];
		await start({ subscribe: undefined, authorizeWireSubscribe: false }, hooks => ({
			open(ws, ctx) { opened.push(ws); return hooks.open?.(ws, ctx); },
			subscribe(_ws, topic, ctx) { seen.push([topic, ctx.wireTopic]); return true; }
		}));
		const alice = await connect({ id: 'alice', tenant: 'acme' });
		const guest = await connect({ id: 'guest' });
		await until(() => opened.length === 2, 'two open sockets');
		const prefixes = ['', '__crdt:', '__smooth:', '__smoothcell:'];
		for (const prefix of prefixes) {
			const foreign = prefix + '@t/globex/notes';
			expect(await server.platform.checkSubscribe(opened[0], foreign)).toBe('FORBIDDEN');
			expect(await server.platform.subscribe(opened[0], foreign)).toBe('FORBIDDEN');
			expect(await server.platform.subscribe(opened[1], prefix + '@t/acme/notes')).toBe('FORBIDDEN');
			expect(server.platform.subscribers(foreign)).toBe(0);
		}
		expect(await alice.wire('@t/globex/notes')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect(await guest.wire('@t/acme/notes')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		expect(seen).toEqual([]);
		for (const prefix of prefixes) {
			const wire = prefix + '@t/acme/notes';
			expect(await server.platform.subscribe(opened[0], wire)).toBeFalsy();
			expect(server.platform.subscribers(wire)).toBe(1);
		}
		// The adapter reserves '__' names, so these must pass through unchanged.
		expect(seen).toEqual(prefixes.map(prefix => {
			const wire = prefix + '@t/acme/notes';
			return [prefix ? wire : 'notes', wire];
		}));
	});

	it('only passes the own logical topics to a direct batch hook', async () => {
		const seen = [];
		await start({ subscribe: undefined, authorizeWireSubscribe: false }, {
			subscribeBatch(_ws, topics, ctx) { seen.push([topics, ctx.wireTopics]); return { closed: false }; }
		});
		const alice = await connect({ id: 'alice', tenant: 'acme' });
		const topics = ['@t/globex/notes', '@t/acme/notes', '@t/acme/closed'];
		expect(await alice.wireBatch(topics)).toMatchObject([
			{ topic: topics[0], type: 'subscribe-denied', reason: 'FORBIDDEN' },
			{ topic: topics[1], type: 'subscribed' },
			{ topic: topics[2], type: 'subscribe-denied', reason: 'FORBIDDEN' }
		]);
		expect(seen).toEqual([[['notes', 'closed'], topics.slice(1)]]);
	});

	it('keeps shared names distinct on direct hooks and admits both tenant and guest readers', async () => {
		const seen = [];
		await start({ subscribe: undefined, authorizeWireSubscribe: false }, {
			subscribeBatch(_ws, topics, ctx) { seen.push([topics, ctx.wireTopics]); return { gallery: false }; }
		});
		expect(hasPrefixGate('@s/')).toBe(true);
		__register('gallery/read', live.public(live.stream('gallery', () => 'ready', { scope: 'shared' })));
		const alice = await connect({ id: 'alice', tenant: 'acme' });
		const guest = await connect({ id: 'guest' });
		const topics = ['@t/acme/gallery', '@s/gallery', '@s/@t/acme/gallery'];
		expect(await alice.wireBatch(topics)).toMatchObject([
			{ topic: topics[0], type: 'subscribe-denied', reason: 'FORBIDDEN' },
			{ topic: topics[1], type: 'subscribed' },
			{ topic: topics[2], type: 'subscribe-denied', reason: 'FORBIDDEN' }
		]);
		expect(seen).toEqual([[['gallery', '@s/gallery'], topics.slice(0, 2)]]);
		for (const reader of [alice, guest]) {
			expect(await reader.stream('gallery/read')).toMatchObject({ ok: true, topic: '@s/gallery', data: 'ready' });
		}
	});

	it('keeps logical and wire names aligned in an explicit batch wrapper', async () => {
		const seen = [];
		await start({
			subscribe: undefined,
			authorizeWireSubscribe: false,
			allowUnscopedTopics: true,
			subscribeBatch(_ws, topics, ctx) {
				seen.push([topics, ctx.wireTopics, ctx.tenantId, ctx.scope]);
				return { 'audit:restricted': false };
			}
		});
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		const topics = ['audit:acme', '@t/acme/audit:acme', '@t/acme/audit:restricted'];
		expect(await alice.wireBatch(topics)).toMatchObject([
			{ type: 'subscribed', topic: topics[0] },
			{ type: 'subscribed', topic: topics[1] },
			{ type: 'subscribe-denied', topic: topics[2], reason: 'FORBIDDEN' }
		]);
		expect(seen).toEqual([
			[['audit:acme'], ['audit:acme'], 'acme', 'unscoped'],
			[['audit:acme', 'audit:restricted'], ['@t/acme/audit:acme', '@t/acme/audit:restricted'], 'acme', 'tenant']
		]);
		expect(await alice.stream('auditlog/count', 'acme')).toMatchObject({ ok: true, topic: topics[1] });
	});

	it('denies bare wire topics on tenanted sockets under authorizeWireSubscribe:false unless allowUnscopedTopics is set', async () => {
		const seen = [];
		await start({
			authorizeWireSubscribe: false,
			subscribe(_ws, topic, ctx) {
				seen.push([topic, ctx.wireTopic, ctx.scope]);
				return true;
			}
		});
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		const events = [];
		const restore = setOperationalEventSink(record => events.push(record));
		try {
			for (const topic of ['audit:acme', 'audit:private']) {
				expect(await alice.wire(topic)).toMatchObject({ type: 'subscribe-denied', topic, reason: 'FORBIDDEN' });
			}
		} finally { restore(); }
		const warnings = events.filter(e => e.event === 'subscribe.tenant.unscoped');
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain('@s/');
		expect(warnings[0].message).toContain('allowUnscopedTopics: true');
		expect(JSON.stringify(warnings)).not.toMatch(/acme|audit:|private/);
		expect(seen).toEqual([]);
		expect(await alice.wire('@t/acme/audit:acme')).toMatchObject({ type: 'subscribed', topic: '@t/acme/audit:acme' });
		expect(seen).toEqual([['audit:acme', '@t/acme/audit:acme', 'tenant']]);
	});

	it('keeps supported wire names that the adapter cannot rewrite', async () => {
		const seen = [];
		await start({
			authorizeWireSubscribe: false,
			subscribe(_ws, topic, ctx) { seen.push([topic, ctx.wireTopic]); }
		});
		const logical = '@t/archive/board';
		const wire = '@t/acme/' + logical;
		__register('archive/board', live.stream(() => logical, () => 'ready'));
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.stream('archive/board')).toMatchObject({ ok: true, topic: wire, data: 'ready' });
		expect(await alice.wire('@t/acme/__archive')).toMatchObject({ type: 'subscribed' });
		expect(seen).toEqual([[logical, wire], ['__archive', '@t/acme/__archive']]);
	});

	it('keeps one prefix registration across a replacement module', async () => {
		await start();
		const replacement = await import('../src/server/subscribe-gate.js?replacement');
		expect(() => replacement._installTenantSubscribeGate()).not.toThrow();
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.stream('auditlog/feed', 'acme')).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });
	});

	it('admits document and smooth syncs without exported subscribe wrappers', async () => {
		const seen = [];
		await start({ subscribe: undefined }, {
			subscribe(_ws, topic, ctx) { seen.push([topic, ctx.wireTopic]); }
		});
		const board = live.doc({ topic: 'board', guard: () => ({ read: true, write: true }) });
		const motion = live.smooth({ topic: 'motion', tickMs: 20, initial: { x: 0 }, guard: () => true, apply: (state) => state });
		__register('internal/board/__doc/sync', board.__docSync, 'internal');
		__register('internal/motion/__smooth/sync', motion.__smoothSync, 'internal');

		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		expect(await alice.rpc('internal/board/__doc/sync', [[], 1])).toMatchObject({ ok: true });
		expect(await alice.rpc('internal/motion/__smooth/sync', [])).toMatchObject({ ok: true });
		expect(seen).toEqual([
			['__crdt:@t/acme/board', '__crdt:@t/acme/board'],
			['__smooth:@t/acme/motion', '__smooth:@t/acme/motion']
		]);
	});

	it('keeps an independent native admission pending when a sibling loader fails', async () => {
		const decisions = [];
		await start({ subscribe: undefined }, {
			subscribe: () => new Promise(resolve => decisions.push(resolve))
		});
		__register('shared/failing', live.stream('shared', () => { throw new Error('loader failed'); }));
		__register('shared/sibling', live.stream('shared', () => 'ready'));

		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		const first = alice.stream('shared/failing');
		await until(() => decisions.length === 1, 'first admission');
		const sibling = alice.stream('shared/sibling');
		await until(() => decisions.length === 2, 'sibling admission');
		decisions[0](true);
		expect(await first).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		decisions[1](true);
		expect(await sibling).toMatchObject({ ok: true, topic: '@t/acme/shared', data: 'ready' });
	});

	it('does not mint provenance from checkSubscribe preflight or a denying wrapper hook', async () => {
		let openedWs;
		await start({ authorizeWireSubscribe: false }, (hooks) => ({
			open(ws, ctx) {
				openedWs = ws;
				hooks.open?.(ws, ctx);
			},
			async subscribe(ws, topic, ctx) {
				// Calls realtime()'s hook (which allows audit:acme), then wrapper denies.
				await hooks.subscribe(ws, topic, ctx);
				return false;
			}
		}));
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		await until(() => openedWs, 'opened socket');

		// 1. Pure preflight checkSubscribe runs hooks.subscribe without subscribing.
		expect(await server.platform.checkSubscribe(openedWs, '@t/acme/audit:acme')).toBe('FORBIDDEN');
		// 2. Wire subscribe runs hooks.subscribe then is denied by the outer wrapper.
		expect(await alice.wire('@t/acme/audit:acme')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		// 3. Inject an unguarded membership directly (bypassing hooks). Neither the
		// preflight nor the denied wire subscribe may have minted provenance.
		const WS_SUBS = Symbol.for('adapter-uws.ws.subscriptions');
		openedWs.subscribe('@t/acme/audit:acme');
		openedWs.getUserData()[WS_SUBS].add('@t/acme/audit:acme');

		// 4. Even another denied wire subscribe while held must not promote standing unguarded membership.
		expect(await alice.wire('@t/acme/audit:acme')).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		const denied = await alice.stream('auditlog/feed', 'acme');
		expect(denied).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
		expect(openedWs.getUserData()[WS_SUBS].has('@t/acme/audit:acme')).toBe(false);
	});

	it('does not mint provenance when an async open() subscribe is revoked mid-await', async () => {
		let openedWs;
		let releaseGate;
		await start({
			subscribe: async (ws, topic) => {
				if (topic === 'audit:acme') {
					await new Promise((resolve) => { releaseGate = resolve; });
					return true;
				}
				return false;
			}
		}, (hooks) => ({
			open(ws, ctx) {
				openedWs = ws;
				hooks.open?.(ws, ctx);
				// Fire async subscribe that will be tombstoned before gate resolves.
				void ctx.platform.subscribe(ws, '@t/acme/audit:acme');
			}
		}));
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		await until(() => releaseGate && openedWs, 'async gate paused');

		// Revoke while gate is paused, then let the stale gate resolve true.
		server.platform.unsubscribe(openedWs, '@t/acme/audit:acme');
		releaseGate();
		await sleep(25);

		const WS_SUBS = Symbol.for('adapter-uws.ws.subscriptions');
		expect(openedWs.getUserData()[WS_SUBS].has('@t/acme/audit:acme')).toBe(false);

		// Inject unguarded membership after the revoked attempt settled; must NOT be trusted.
		openedWs.subscribe('@t/acme/audit:acme');
		openedWs.getUserData()[WS_SUBS].add('@t/acme/audit:acme');

		const denied = await alice.stream('auditlog/feed', 'acme');
		expect(denied).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
		expect(openedWs.getUserData()[WS_SUBS].has('@t/acme/audit:acme')).toBe(false);
	});

	it('preserves open() subscribe provenance when a concurrent guarded stream subscribe denies first', async () => {
		let releaseOpen;
		let calls = 0;
		await start({
			subscribe: async (_ws, logical) => {
				if (logical === 'audit:acme') {
					if (++calls === 1) {
						await new Promise((resolve) => { releaseOpen = resolve; });
						return true;
					}
					return 'RATE_LIMITED';
				}
				return false;
			}
		}, (hooks) => ({
			open(ws, ctx) {
				hooks.open?.(ws, ctx);
				void ctx.platform.subscribe(ws, '@t/acme/audit:acme');
			}
		}));
		const alice = await connect({ id: 'alice', org: 'acme', tenant: 'acme' });
		await until(() => releaseOpen, 'open subscribe paused in async gate');

		// Start a concurrent guarded stream subscribe while open()'s subscribe is still awaiting;
		// the stream subscribe gets RATE_LIMITED while open() resolves true and lands membership.
		const firstStreamPromise = alice.stream('auditlog/feed', 'acme');
		await sleep(15);
		releaseOpen();
		const firstStream = await firstStreamPromise;
		expect(firstStream).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		await sleep(15);

		// A subsequent stream subscribe must recognize open()'s settled provenance instead of evicting it.
		const secondStream = await alice.stream('auditlog/count', 'acme');
		expect(secondStream).toMatchObject({ ok: true, topic: '@t/acme/audit:acme', data: { count: 1 } });
	});
});
