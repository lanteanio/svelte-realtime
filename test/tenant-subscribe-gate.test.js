// The subscribe hooks realtime() returns scope every subscribed topic to the
// connection's tenant before the application's own gate sees it: a
// tenant-scoped topic of another tenant, or any tenant-scoped topic of an
// untenanted connection, is refused first; the connection's own prefix is
// stripped, so a gate written against logical topic names keeps matching.
// A tenant-scoped server subscribe that the hooks never saw fails closed.

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { live, realtime, __register, handleRpc, unsubscribe, _resetCrdt, _resetSmooth, _setSmoothRuntime } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { toArrayBuffer } from './helpers/encode.js';

const SIDE_EFFECT_ONLY = Symbol.for('adapter-uws.hook.side-effect-only');
const flush = () => new Promise((r) => setTimeout(r, 10));
const ctx = { platform: { marker: true, authorizeWireSubscribe: () => 'strict' } };
let n = 0;

afterEach(() => {
	_resetCrdt();
	_resetSmooth();
	_setSmoothRuntime(null);
	_resetTenantResolver();
});

/** The anchored gate an application writes against logical topic names. */
function auditGate() {
	return vi.fn((ws, topic) => {
		const match = /^audit:(acme|globex)$/.exec(topic);
		return match ? match[1] === ws.getUserData().org : true;
	});
}

describe('subscribe hooks from realtime()', () => {
	it('fails startup if the adapter cannot confirm the exact installed guard', async () => {
		const register = vi.fn();
		const verify = vi.fn(() => false);
		vi.doMock('svelte-adapter-uws/subscriptions', async importOriginal => ({
			...await importOriginal(), registerPrefixSubscribeGate: register,
			hasPrefixSubscribeGate: verify, observeSubscriptionRemovals: vi.fn()
		}));
		try {
			realtime({ tenant: user => user.org });
			const fresh = await import('../src/server/subscribe-gate.js?unconfirmed');
			expect(() => fresh._installTenantSubscribeGate()).toThrow(/did not confirm.*@t\//);
			expect(register).toHaveBeenCalledWith('@t/', expect.any(Function));
			expect(verify).toHaveBeenCalledWith('@t/', register.mock.calls[0][1]);
		} finally {
			vi.doUnmock('svelte-adapter-uws/subscriptions');
		}
	});

	it('refuses another tenant\'s topic before the application gate runs', async () => {
		const gate = auditGate();
		const batchGate = vi.fn(() => ({}));
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: gate });
		const batched = realtime({ tenant: (user) => user.org ?? null, subscribeBatch: batchGate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		expect(await hooks.subscribe(acme, '@t/globex/audit:globex', ctx)).toBe('FORBIDDEN');
		expect({ ...await batched.subscribeBatch(acme, ['@t/globex/audit:globex', '@t/globex/notes'], ctx) })
			.toEqual({ '@t/globex/audit:globex': 'FORBIDDEN', '@t/globex/notes': 'FORBIDDEN' });
		expect(gate).not.toHaveBeenCalled();
		expect(batchGate).not.toHaveBeenCalled();
	});

	it('refuses any tenant-scoped topic of an untenanted connection', async () => {
		const gate = auditGate();
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: gate });
		const anonymous = mockWs({ id: 'n' });
		expect(await hooks.subscribe(anonymous, '@t/acme/audit:acme', ctx)).toBe('FORBIDDEN');
		// 'null' is a valid tenant id; an untenanted connection must not reach it.
		expect(await hooks.subscribe(anonymous, '@t/null/notes', ctx)).toBe('FORBIDDEN');
		expect(gate).not.toHaveBeenCalled();
		const untenanted = realtime({ subscribe: gate });
		expect(await untenanted.subscribe(mockWs({ id: 'u' }), '@t/acme/notes', ctx)).toBe('FORBIDDEN');
		expect(await untenanted.subscribe(mockWs({ id: 'u' }), '@t/null/notes', ctx)).toBe('FORBIDDEN');
		expect(gate).not.toHaveBeenCalled();
	});

	it('hands the gate the logical topic, so an anchored pattern matches again', async () => {
		const gate = auditGate();
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: gate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		expect(await hooks.subscribe(acme, '@t/acme/audit:globex', ctx)).toBe(false);
		expect(await hooks.subscribe(acme, '@t/acme/audit:acme', ctx)).toBe(true);
		expect(gate.mock.calls.map((call) => call[1])).toEqual(['audit:globex', 'audit:acme']);
		for (const call of gate.mock.calls) {
			expect(call[0]).toBe(acme);
		}
		expect(gate.mock.calls[0][2]).toEqual({ platform: ctx.platform, tenantId: 'acme', scope: 'tenant', wireTopic: '@t/acme/audit:globex' });
		expect(gate.mock.calls[1][2]).toEqual({ platform: ctx.platform, tenantId: 'acme', scope: 'tenant', wireTopic: '@t/acme/audit:acme' });
	});

	it('keeps document, smooth and cell topics logical for tenant gates', async () => {
		const single = vi.fn(() => true);
		const batch = vi.fn((_ws, topics) => Object.fromEntries(topics.map(topic => [topic, 'PAUSED'])));
		const hooks = realtime({ tenant: user => user.org, subscribe: single, subscribeBatch: batch });
		const ws = mockWs({ org: 'acme' });
		const entries = [
			['__crdt:@t/acme/board', '__crdt:board'],
			['__smooth:@t/acme/arena', '__smooth:arena'],
			['__smoothcell:@t/acme/arena#3,-2', '__smoothcell:arena#3,-2']
		];
		for (const [wireTopic, logical] of entries) {
			expect(await hooks.subscribe(ws, wireTopic, ctx)).toBe(true);
			expect(single).toHaveBeenLastCalledWith(ws, logical, { ...ctx, tenantId: 'acme', scope: 'tenant', wireTopic });
		}
		const wires = entries.map(([wire]) => wire);
		const decisions = await hooks.subscribeBatch(ws, wires, ctx);
		expect(batch).toHaveBeenCalledWith(ws, entries.map(([, logical]) => logical), { ...ctx, tenantId: 'acme', scope: 'tenant', wireTopics: wires });
		expect({ ...decisions }).toEqual(Object.fromEntries(wires.map(wire => [wire, 'PAUSED'])));
		// Unscoped bare and __-prefixed topics on tenanted sockets fail closed by default.
		for (const unscoped of ['notice:@t/acme/board', '__smooth:public', '__crdt:board', '__smoothcell:arena#0,0', '__admin:secrets']) {
			expect(await hooks.subscribe(ws, unscoped, ctx)).toBe('FORBIDDEN');
		}
	});

	it('refuses empty and reserved shared names before either application hook runs', async () => {
		const subscribe = vi.fn(() => true);
		const subscribeBatch = vi.fn(() => ({}));
		const hooks = realtime({ tenant: user => user.org, subscribe, subscribeBatch });
		const acme = mockWs({ id: 'a', org: 'acme' });
		const forbidden = [
			'@t/acme/', '@t/acme/@s/gallery', '__crdt:@t/acme/', '__crdt:@t/acme/@s/gallery',
			'__smoothcell:@t/acme/@s/arena#0,0', '@s/', '@s/__sys', '@s/@s/gallery', '__smooth:@s/@t/demo/arena'
		];
		for (const wire of forbidden) expect(await hooks.subscribe(acme, wire, ctx)).toBe('FORBIDDEN');
		const result = await hooks.subscribeBatch(acme, forbidden, ctx);
		for (const wire of forbidden) expect(result[wire]).toBe('FORBIDDEN');
		expect(subscribe).not.toHaveBeenCalled();
		expect(subscribeBatch).not.toHaveBeenCalled();
	});

	it('fails closed on a bare topic of a tenanted connection by default and passes scope unscoped when opted in', async () => {
		const gate = vi.fn(() => true);
		const closedHooks = realtime({ tenant: (user) => user.org ?? null, subscribe: gate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		expect(await closedHooks.subscribe(acme, 'notices', ctx)).toBe('FORBIDDEN');
		expect(gate).not.toHaveBeenCalled();

		const optedInHooks = realtime({ tenant: (user) => user.org ?? null, allowUnscopedTopics: true, subscribe: gate });
		expect(await optedInHooks.subscribe(acme, 'notices', ctx)).toBe(true);
		expect(gate).toHaveBeenCalledWith(acme, 'notices', { platform: ctx.platform, tenantId: 'acme', scope: 'unscoped', wireTopic: 'notices' });
		expect(await optedInHooks.subscribe(acme, '__smooth:public', ctx)).toBe(true);
		expect(gate).toHaveBeenLastCalledWith(acme, '__smooth:public', { platform: ctx.platform, tenantId: 'acme', scope: 'unscoped', wireTopic: '__smooth:public' });
	});

	it('returns no batch hook without a batch gate, so an application subscribe beside the hooks still decides', () => {
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: auditGate() });
		expect(hooks.subscribeBatch).toBe(undefined);
		expect(realtime({}).subscribeBatch).toBe(undefined);
	});

	it('maps a batch both ways and hands the gate the wire topics aligned with its topics', async () => {
		const gate = auditGate();
		const batchGate = vi.fn((ws, topics, gateCtx) => Object.fromEntries(topics.map((t) => [t, gate(ws, t, gateCtx)])));
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribeBatch: batchGate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		const result = await hooks.subscribeBatch(acme, ['@t/acme/audit:globex', '@t/acme/audit:acme', 'audit:globex', '@t/globex/notes'], ctx);
		expect({ ...result }).toEqual({ '@t/acme/audit:globex': false, 'audit:globex': 'FORBIDDEN', '@t/globex/notes': 'FORBIDDEN' });
		expect(batchGate.mock.calls[0][1]).toEqual(['audit:globex', 'audit:acme']);
		expect(batchGate.mock.calls[0][2]).toEqual({ platform: ctx.platform, tenantId: 'acme', scope: 'tenant', wireTopics: ['@t/acme/audit:globex', '@t/acme/audit:acme'] });
	});

	it('hands a batch gate the logical topics and maps its answer back', async () => {
		const batchGate = vi.fn((ws, topics) => Object.fromEntries(topics.map((t) => [t, t === 'audit:acme' || 'NOT_YOURS'])));
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribeBatch: batchGate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		expect({ ...await hooks.subscribeBatch(acme, ['@t/acme/audit:acme', '@t/acme/audit:globex'], ctx) }).toEqual({ '@t/acme/audit:globex': 'NOT_YOURS' });
		expect(batchGate.mock.calls[0][1]).toEqual(['audit:acme', 'audit:globex']);
		expect(await hooks.subscribe(acme, '@t/acme/audit:globex', ctx)).toBe('NOT_YOURS');
		expect(await hooks.subscribe(acme, '@t/acme/audit:acme', ctx)).toBe(undefined);
	});

	it('leaves the topic decision to the adapter when the application has no gate', () => {
		const bare = realtime({});
		expect(bare.subscribe[SIDE_EFFECT_ONLY]).toBe(true);
		const gated = realtime({ subscribe: () => true, subscribeBatch: () => ({}) });
		expect(gated.subscribe[SIDE_EFFECT_ONLY]).toBe(undefined);
		expect(gated.subscribeBatch[SIDE_EFFECT_ONLY]).toBe(undefined);
	});

	it('rejects a gate that is not a function at startup', () => {
		expect(() => realtime({ subscribe: 'yes' })).toThrow(/realtime\(\{ subscribe \}\)/);
		expect(() => realtime({ subscribeBatch: {} })).toThrow(/realtime\(\{ subscribeBatch \}\)/);
	});

	it('strips own-tenant inner prefix and refuses foreign or untenanted inner prefixes on __crdt:, __smooth:, and __smoothcell: topics', async () => {
		const gate = vi.fn(() => true);
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: gate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		const anon = mockWs({ id: 'n' });

		// Foreign tenant and untenanted inner prefixes are refused before the gate runs.
		for (const topic of ['__crdt:@t/globex/doc:1', '__smooth:@t/globex/world:1', '__smoothcell:@t/globex/world:1#c0']) {
			expect(await hooks.subscribe(acme, topic, ctx)).toBe('FORBIDDEN');
		}
		for (const topic of ['__crdt:@t/acme/doc:1', '__smooth:@t/acme/world:1', '__smoothcell:@t/acme/world:1#c0']) {
			expect(await hooks.subscribe(anon, topic, ctx)).toBe('FORBIDDEN');
		}
		expect(gate).not.toHaveBeenCalled();

		// Own tenant reaches the gate with logical carrier topic and full wireTopic on ctx.
		expect(await hooks.subscribe(acme, '__crdt:@t/acme/doc:1', ctx)).toBe(true);
		expect(await hooks.subscribe(acme, '__smooth:@t/acme/world:1', ctx)).toBe(true);
		expect(await hooks.subscribe(acme, '__smoothcell:@t/acme/world:1#c0', ctx)).toBe(true);
		expect(gate.mock.calls.map((c) => [c[1], c[2].wireTopic])).toEqual([
			['__crdt:doc:1', '__crdt:@t/acme/doc:1'],
			['__smooth:world:1', '__smooth:@t/acme/world:1'],
			['__smoothcell:world:1#c0', '__smoothcell:@t/acme/world:1#c0']
		]);
	});

	it('lets subscribeBatch distinguish tenant-prefixed and unprefixed topics sharing a logical name via ctx.wireTopics', async () => {
		const batchGate = vi.fn((_ws, topics, gateCtx) => {
			const out = {};
			for (let i = 0; i < topics.length; i++) {
				// Allow tenant-scoped wire topics, deny bare unprefixed topics.
				out[gateCtx.wireTopics[i]] = gateCtx.wireTopics[i].startsWith('@t/') ? true : 'UNSCOPED_DENIED';
			}
			return out;
		});
		const hooks = realtime({ tenant: (user) => user.org ?? null, allowUnscopedTopics: true, subscribeBatch: batchGate });
		const acme = mockWs({ id: 'a', org: 'acme' });
		const res = await hooks.subscribeBatch(acme, ['@t/acme/chat:1', 'chat:1'], ctx);
		expect({ ...res }).toEqual({ 'chat:1': 'UNSCOPED_DENIED' });
	});

	it('ignores malformed WS_PENDING_SUBSCRIBES adapter entries safely without throwing or minting provenance', async () => {
		const WS_SUBSCRIPTIONS = Symbol.for('adapter-uws.ws.subscriptions');
		const WS_PENDING_SUBSCRIBES = Symbol.for('adapter-uws.ws.pending-subscribes');
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: () => true });
		const ws = mockWs({ id: 'a', org: 'acme' });
		ws.getUserData()[WS_SUBSCRIPTIONS] = new Set();
		ws.getUserData()[WS_PENDING_SUBSCRIBES] = new Map([['@t/acme/t1', { epoch: 'bad', inflight: null }]]);
		expect(await hooks.subscribe(ws, '@t/acme/t1', ctx)).toBe(true);
	});
});

describe('a tenant-scoped stream subscribe the hooks never saw', () => {
	function declare() {
		const path = 'tgate/audit' + ++n;
		const loads = [];
		__register(path, live.stream((ctx, org) => 'audit:' + org, async (ctx, org) => { loads.push(org); return [{ id: org }]; }, { merge: 'crud', key: 'id' }));
		return { path, loads };
	}

	it('fails closed, holds no membership and runs no loader', async () => {
		realtime({ tenant: (user) => user.org ?? null });
		const { path, loads } = declare();
		const platform = mockPlatform();
		platform.subscribeHook = null;
		const ws = mockWs({ id: 'a', org: 'acme' });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['globex'], stream: true }), platform);
			await flush();
			expect(platform.sent[0].data).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			expect(ws.getTopics()).toEqual([]);
			expect(loads).toEqual([]);
			expect(warn.mock.calls.some((c) => String(c[0]).includes('Export subscribe and subscribeBatch from the realtime() result'))).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	it('admits a second stream on a topic the socket already holds and keeps the first', async () => {
		realtime({ tenant: (user) => user.org ?? null });
		const id = ++n;
		const left = [];
		__register('tgate/list' + id, live.stream((ctx, org) => 'audit:' + org, async () => [{ id: 1 }], { merge: 'crud', key: 'id', onUnsubscribe: () => { left.push('list'); } }));
		__register('tgate/count' + id, live.stream((ctx, org) => 'audit:' + org, async () => ({ n: 1 }), { merge: 'set' }));
		const platform = mockPlatform();
		const ws = mockWs({ id: 'a', org: 'acme' });
		handleRpc(ws, toArrayBuffer({ rpc: 'tgate/list' + id, id: 's1', args: ['acme'], stream: true }), platform);
		await flush();
		handleRpc(ws, toArrayBuffer({ rpc: 'tgate/count' + id, id: 's2', args: ['acme'], stream: true }), platform);
		await flush();
		expect(platform.sent.map((frame) => frame.data.ok)).toEqual([true, true]);
		expect(ws.isSubscribed('@t/acme/audit:acme')).toBe(true);
		expect(left).toEqual([]);
	});

	it('keeps the adapter\'s own refusal and does not judge a subscribe it refused', async () => {
		realtime({ tenant: (user) => user.org ?? null });
		const { path } = declare();
		const platform = mockPlatform();
		platform.subscribeHook = null;
		platform.checkSubscribe = async () => 'RATE_LIMITED';
		const ws = mockWs({ id: 'a', org: 'acme' });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['acme'], stream: true }), platform);
			await flush();
			expect(platform.sent[0].data).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		} finally {
			warn.mockRestore();
		}
	});

	it('is admitted when the hooks are in the path, and an untenanted connection needs none', async () => {
		realtime({ tenant: (user) => user.org ?? null });
		const { path, loads } = declare();
		const platform = mockPlatform();
		const ws = mockWs({ id: 'a', org: 'acme' });
		handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['acme'], stream: true }), platform);
		await flush();
		expect(platform.sent[0].data).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });
		expect(loads).toEqual(['acme']);

		const bare = mockPlatform();
		bare.subscribeHook = null;
		const anonymous = mockWs({ id: 'n' });
		handleRpc(anonymous, toArrayBuffer({ rpc: path, id: 's2', args: ['public'], stream: true }), bare);
		await flush();
		expect(bare.sent[0].data).toMatchObject({ ok: true, topic: 'audit:public' });
	});

	it('refuses pre-existing membership admitted outside the realtime() hooks, evicts it, and runs no loader', async () => {
		realtime({ tenant: (user) => user.org ?? null });
		const { path, loads } = declare();
		const platform = mockPlatform();
		platform.subscribeHook = null;
		const ws = mockWs({ id: 'a', org: 'acme' });
		ws.subscribe('@t/acme/audit:globex');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['globex'], stream: true }), platform);
			await flush();
			expect(platform.sent[0].data).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			expect(ws.getTopics()).toEqual([]);
			expect(loads).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});

	it('does not record guard provenance when the application subscribe gate denies', async () => {
		const gate = auditGate();
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: gate });
		const { path, loads } = declare();
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		const ws = mockWs({ id: 'a', org: 'acme' });

		expect(await hooks.subscribe(ws, '@t/acme/audit:globex', { platform })).toBe(false);
		// Simulate an unguarded membership sneaking in after the gate denied.
		ws.subscribe('@t/acme/audit:globex');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['globex'], stream: true }), platform);
			await flush();
			expect(platform.sent[0].data).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			expect(ws.getTopics()).toEqual([]);
			expect(loads).toEqual([]);
		} finally {
			warn.mockRestore();
		}
	});

	it('forgets guard provenance on unsubscribe so a later unguarded membership is refused', async () => {
		const hooks = realtime({ tenant: (user) => user.org ?? null, subscribe: auditGate() });
		const { path, loads } = declare();
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		const ws = mockWs({ id: 'a', org: 'acme' });

		handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['acme'], stream: true }), platform);
		await flush();
		expect(platform.sent[0].data).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });

		ws.unsubscribe('@t/acme/audit:acme');
		unsubscribe(ws, '@t/acme/audit:acme', { platform });

		// Re-add membership directly without passing the realtime() hooks.
		platform.subscribeHook = null;
		ws.subscribe('@t/acme/audit:acme');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, toArrayBuffer({ rpc: path, id: 's2', args: ['acme'], stream: true }), platform);
			await flush();
			expect(platform.sent[1].data).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			expect(ws.getTopics()).toEqual([]);
			expect(loads).toEqual(['acme']);
		} finally {
			warn.mockRestore();
		}
	});

	it('keeps a concurrent guarded subscribe alive when a sibling subscribe on the same topic fails first', async () => {
		let releaseFirst;
		let calls = 0;
		const hooks = realtime({
			tenant: (user) => user.org ?? null,
			subscribe: async () => {
				if (++calls === 1) {
					await new Promise((resolve) => { releaseFirst = resolve; });
					return true;
				}
				return 'RATE_LIMITED';
			}
		});
		const { path, loads } = declare();
		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		const ws = mockWs({ id: 'a', org: 'acme' });

		handleRpc(ws, toArrayBuffer({ rpc: path, id: 's1', args: ['acme'], stream: true }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: path, id: 's2', args: ['acme'], stream: true }), platform);
		await flush();
		// Second subscribe settled with RATE_LIMITED before first finished.
		const s2 = platform.sent.find((f) => f.event === 's2')?.data;
		expect(s2).toMatchObject({ ok: false, code: 'RATE_LIMITED' });

		releaseFirst();
		await flush();
		const s1 = platform.sent.find((f) => f.event === 's1')?.data;
		expect(s1).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });
		expect(ws.isSubscribed('@t/acme/audit:acme')).toBe(true);
		expect(loads).toEqual(['acme']);
	});

	it('refuses pre-existing unguarded membership on live.doc and live.smooth', async () => {
		realtime({ tenant: (user) => user.org ?? null });
		_setSmoothRuntime(smooth);
		const doc = live.doc({ topic: (_c, id) => 'doc:' + id, topicArgs: 1, guard: () => ({ read: true, write: true }), persistOnEmpty: false });
		const sm = live.smooth({ topic: (_c, id) => 'sm:' + id, topicArgs: 1, tickMs: 20, initial: { x: 0 }, guard: () => true, apply: (s) => s });
		const docPath = 'tgate/doc' + ++n + '/__doc/sync';
		const smPath = 'tgate/sm' + ++n + '/__smooth/sync';
		__register(docPath, live.public(doc.__docSync));
		__register(smPath, live.public(sm.__smoothSync));

		const platform = mockPlatform();
		platform.subscribeHook = null;
		const ws = mockWs({ id: 'a', org: 'acme' });
		ws.subscribe('__crdt:@t/acme/doc:1');
		ws.subscribe('__smooth:@t/acme/sm:1');

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			handleRpc(ws, toArrayBuffer({ rpc: docPath, id: 'd1', args: ['1', [], 1] }), platform);
			handleRpc(ws, toArrayBuffer({ rpc: smPath, id: 'm1', args: ['1'] }), platform);
			// The first document sync also waits for the replica plugin to load.
			await vi.waitFor(() => {
				expect(platform.sent.find((f) => f.event === 'd1')?.data).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
				expect(platform.sent.find((f) => f.event === 'm1')?.data).toMatchObject({ ok: false, code: 'TENANT_GUARD_REQUIRED' });
			}, { timeout: 3000, interval: 10 });
			expect(ws.isSubscribed('__crdt:@t/acme/doc:1')).toBe(false);
			expect(ws.isSubscribed('__smooth:@t/acme/sm:1')).toBe(false);
		} finally {
			warn.mockRestore();
		}
	});

	it('commits provenance across a retry triggered by an unrelated sibling stream rollback on the same socket', async () => {
		let releaseA;
		const hooks = realtime({
			tenant: (user) => user.org ?? null,
			subscribe: async (_ws, logical) => {
				if (logical === 'audit:acme') {
					await new Promise((resolve) => { releaseA = resolve; });
				}
				return true;
			}
		});
		const id = ++n;
		__register('tgate/streamA' + id, live.stream(() => 'audit:acme', async () => [{ id: 'a1' }], { merge: 'crud', key: 'id' }));
		__register('tgate/streamB' + id, live.stream(() => 'other:acme', async () => { throw new Error('loader failed'); }, { merge: 'crud', key: 'id' }));

		const platform = mockPlatform();
		platform.subscribeHook = hooks.subscribe;
		const ws = mockWs({ id: 'a', org: 'acme' });

		// Start Stream A (pauses in async subscribe hook), then Stream B fails its loader
		// and rolls back its unrelated topic (bumping ws's release generation).
		handleRpc(ws, toArrayBuffer({ rpc: 'tgate/streamA' + id, id: 'sa', args: [], stream: true }), platform);
		handleRpc(ws, toArrayBuffer({ rpc: 'tgate/streamB' + id, id: 'sb', args: [], stream: true }), platform);
		await flush();
		expect(platform.sent.find((f) => f.event === 'sb')?.data).toMatchObject({ ok: false });

		// Now Stream A's subscribe resolves and retries due to the release generation bump.
		releaseA();
		await flush();
		await flush();
		expect(platform.sent.find((f) => f.event === 'sa')?.data).toMatchObject({ ok: true, topic: '@t/acme/audit:acme' });
		expect(ws.isSubscribed('@t/acme/audit:acme')).toBe(true);
	});

	it('hooks.subscribe delegating to subscribeBatch honors wire-topic denials and refuses an answer with inherited keys', async () => {
		const acme = mockWs({ id: 'a', org: 'acme' });
		const wireDenyHooks = realtime({
			tenant: (user) => user.org ?? null,
			subscribeBatch: (_ws, _topics, gateCtx) => ({ [gateCtx.wireTopics[0]]: 'WIRE_DENIED' })
		});
		expect(await wireDenyHooks.subscribe(acme, '@t/acme/audit:acme', ctx)).toBe('WIRE_DENIED');

		const wireFalseHooks = realtime({
			tenant: (user) => user.org ?? null,
			subscribeBatch: (_ws, _topics, gateCtx) => ({ [gateCtx.wireTopics[0]]: false })
		});
		expect(await wireFalseHooks.subscribe(acme, '@t/acme/audit:acme', ctx)).toBe(false);

		const wireOverrideLogicalHooks = realtime({
			tenant: (user) => user.org ?? null,
			subscribeBatch: (_ws, topics, gateCtx) => ({ [topics[0]]: false, [gateCtx.wireTopics[0]]: true })
		});
		expect(await wireOverrideLogicalHooks.subscribe(acme, '@t/acme/audit:acme', ctx)).toBe(undefined);

		// Inherited entries are no verdicts, so such an answer cannot be read.
		const protoAnswer = Object.create({ 'audit:acme': 'PROTO_DENY', '@t/acme/audit:acme': 'PROTO_WIRE' });
		const protoHooks = realtime({
			tenant: (user) => user.org ?? null,
			subscribeBatch: () => protoAnswer
		});
		expect(await protoHooks.subscribe(acme, '@t/acme/audit:acme', ctx)).toBe('INTERNAL_ERROR');
		expect({ ...await protoHooks.subscribeBatch(acme, ['@t/acme/audit:acme'], ctx) }).toEqual({ '@t/acme/audit:acme': 'INTERNAL_ERROR' });
	});
});
