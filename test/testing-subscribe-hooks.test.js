import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { live, realtime } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createTestEnv } from '../src/testing.js';
import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

const tenant = user => user.organization;
const wire = '@t/acme/board';
let env;
let client;
let sequence = 0;
let diagnostics;
let restoreSink;

beforeEach(() => {
	diagnostics = [];
	restoreSink = setOperationalEventSink(record => diagnostics.push(record));
});

afterEach(() => {
	client?.disconnect();
	env?.cleanup();
	_resetTenantResolver();
	restoreSink();
	vi.restoreAllMocks();
});

function open(hooks) {
	env = createTestEnv({ hooks });
	const path = 'test-subscribe-hooks-' + ++sequence;
	const load = vi.fn(() => 'loaded');
	env.register(path, { board: live.stream('board', load, { merge: 'set' }) });
	client = env.connect({ organization: 'acme' });
	return { load, subscribe: () => client.subscribe(path + '/board') };
}

it('runs the single app gate on the logical topic and forwards the exact wire topic to a plugin', async () => {
	const plugin = vi.fn(async (_socket, topic) => topic === wire);
	const gate = vi.fn((socket, topic, ctx) => plugin(socket, ctx.wireTopic));
	const { subscribe } = open(realtime({ tenant, subscribe: gate }));
	await subscribe().waitFor(value => value === 'loaded');
	await subscribe().waitFor(value => value === 'loaded');
	expect(gate).toHaveBeenCalledTimes(1);
	const [socket, logical, ctx] = gate.mock.calls[0];
	expect(logical).toBe('board');
	expect(ctx).toMatchObject({ tenantId: 'acme', wireTopic: wire });
	expect(ctx.platform).toBe(env.platform);
	expect(plugin).toHaveBeenCalledWith(socket, wire);
	expect(env.platform.subscribers(wire)).toBe(1);
	// The separate preflight rechecks policy even on a held topic.
	await expect(env.platform.checkSubscribe(socket, wire)).resolves.toBeNull();
	expect(gate).toHaveBeenCalledTimes(2);
});

it('routes a single subscribe through the exported batch gate and preserves its denial', async () => {
	const single = vi.fn(() => true);
	const batch = vi.fn(async () => ({ board: 'RATE_LIMITED' }));
	const { subscribe, load } = open(realtime({ tenant, subscribe: single, subscribeBatch: batch }));
	const stream = subscribe();
	await vi.waitFor(() => expect(stream.error?.code).toBe('RATE_LIMITED'));
	expect(single).not.toHaveBeenCalled();
	expect(batch).toHaveBeenCalledTimes(1);
	const [, topics, ctx] = batch.mock.calls[0];
	expect(topics).toEqual(['board']);
	expect(ctx).toMatchObject({ tenantId: 'acme', wireTopics: [wire] });
	expect(ctx.platform).toBe(env.platform);
	expect(load).not.toHaveBeenCalled();
	expect(env.platform.subscribers(wire)).toBe(0);
});

it('distinguishes a hooks module missing its subscribe export from omitted harness hooks', async () => {
	realtime({ tenant });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	const first = open({}).subscribe();
	await vi.waitFor(() => expect(first.error?.code).toBe('TENANT_GUARD_REQUIRED'));
	expect(env.platform.subscribers(wire)).toBe(0);
	client.disconnect();
	env.cleanup();
	const second = open(undefined).subscribe();
	await second.waitFor(value => value === 'loaded');
	expect(env.platform.subscribers(wire)).toBe(1);
});

it.each([
	['single false', { subscribe: () => false }, 'FORBIDDEN'],
	['single rejection', { subscribe: async () => { throw new Error('test'); } }, 'INTERNAL_ERROR'],
	['single null', { subscribe: () => null }, null],
	['single number', { subscribe: () => 403 }, 'INTERNAL_ERROR'],
	['batch entry of an unreadable type', { subscribeBatch: () => ({ room: { allowed: false } }) }, 'INTERNAL_ERROR'],
	['batch absent entry', { subscribe: () => false, subscribeBatch: () => ({}) }, null],
	['batch own denial', { subscribeBatch: () => ({ room: false }) }, 'FORBIDDEN'],
	['batch inherited entry', { subscribeBatch: () => Object.create({ room: false }) }, 'INTERNAL_ERROR'],
	['batch unreadable result', { subscribeBatch: () => ({ room: true, get other() { throw new Error('test'); } }) }, 'INTERNAL_ERROR']
])('matches adapter hook results for %s on a preflight', async (_label, hooks, expected) => {
	env = createTestEnv({ hooks });
	expect(await env.platform.checkSubscribe({}, 'room')).toBe(expected);
	expect(env.platform.subscribers('room')).toBe(0);
});

it('discards an allowed decision that completes after a disconnect and reconnect', async () => {
	let gateStarted, grant;
	const started = new Promise(resolve => { gateStarted = resolve; });
	const allowed = new Promise(resolve => { grant = resolve; });
	const { subscribe } = open(realtime({ tenant, subscribe: () => { gateStarted(); return allowed; } }));
	subscribe();
	await started;
	client.disconnect();
	client.reconnect();
	grant(true);
	await new Promise(resolve => setImmediate(resolve));
	expect(env.platform.subscribers(wire)).toBe(0);
	await subscribe().waitFor(value => value === 'loaded');
	expect(env.platform.subscribers(wire)).toBe(1);
});

it.each([true, false])('settles overlapping plugin memberships after the second gate returns %s', async secondAllowed => {
	const resolvers = [];
	const allowed = () => new Promise(resolve => resolvers.push(resolve));
	const error = vi.spyOn(console, 'error').mockImplementation(() => {});
	const release = vi.fn(async () => { throw new Error('plugin-internal payload'); });
	const hooks = realtime({ tenant, subscribe: async (ws, _logical, ctx) => {
		trackedSubscribe(ws, ctx.wireTopic);
		return allowed();
	} });
	const { subscribe } = open({ ...hooks, unsubscribe: release });
	const first = subscribe();
	await vi.waitFor(() => expect(resolvers).toHaveLength(1));
	const second = subscribe();
	await vi.waitFor(() => expect(resolvers).toHaveLength(2));
	resolvers[1](secondAllowed);
	if (secondAllowed) await second.waitFor(value => value === 'loaded');
	else await vi.waitFor(() => expect(second.error?.code).toBe('FORBIDDEN'));
	resolvers[0](false);
	await vi.waitFor(() => expect(first.error?.code).toBe('FORBIDDEN'));
	expect(env.platform.subscribers(wire)).toBe(secondAllowed ? 1 : 0);
	expect(release).toHaveBeenCalledTimes(secondAllowed ? 0 : 1);
	if (!secondAllowed) expect(error.mock.calls).toEqual([
		['[svelte-realtime] The test environment reported an unsubscribe hook failure during subscription cleanup.']
	]);
});

it('rejects non-object hooks and non-function hook members at createTestEnv', () => {
	for (const bad of [null, 'hooks', 42, [], () => {}]) {
		expect(() => createTestEnv({ hooks: bad })).toThrow(/hooks must be an object/);
	}
	expect(() => createTestEnv({ hooks: { subscribe: true } })).toThrow(/hooks\.subscribe must be a function/);
	expect(() => createTestEnv({ hooks: { subscribeBatch: 'nope' } })).toThrow(/hooks\.subscribeBatch must be a function/);
	expect(() => createTestEnv({ hooks: { unsubscribe: 123 } })).toThrow(/hooks\.unsubscribe must be a function/);
	expect(() => createTestEnv({ hooks: {} })).not.toThrow();
});

it('emits testing.subscribe.hook-failed operational event when a gate throws or batch result read throws', async () => {
	env = createTestEnv({ hooks: { subscribe: async () => { throw new TypeError('gate blew up'); } } });
	expect(await env.platform.checkSubscribe({}, 'room')).toBe('INTERNAL_ERROR');
	expect(diagnostics).toContainEqual(expect.objectContaining({
		event: 'testing.subscribe.hook-failed',
		severity: 'error',
		dataClass: 'operational',
		attributes: { hook: 'subscribe', phase: 'invoke', errorName: 'TypeError' }
	}));
	env.cleanup();

	diagnostics.length = 0;
	env = createTestEnv({ hooks: { subscribeBatch: () => ({ get room() { throw new RangeError('bad getter'); } }) } });
	expect(await env.platform.checkSubscribe({}, 'room')).toBe('INTERNAL_ERROR');
	expect(diagnostics).toContainEqual(expect.objectContaining({
		event: 'testing.subscribe.hook-failed',
		severity: 'error',
		dataClass: 'operational',
		attributes: { hook: 'subscribeBatch', phase: 'read-result', errorName: 'RangeError' }
	}));
});

it('framework rollback of stream A does not cancel a sibling stream B awaiting the same topic', async () => {
	const resolvers = [];
	const hooks = realtime({ tenant, subscribe: () => new Promise(resolve => resolvers.push(resolve)) });
	env = createTestEnv({ hooks });
	const mod = 'test-rollback-' + ++sequence;
	env.register(mod, {
		failing: live.stream('board', () => { throw new Error('loader failed'); }, { merge: 'set' }),
		sibling: live.stream('board', () => 'sibling-ok', { merge: 'set' })
	});
	client = env.connect({ organization: 'acme' });
	const streamA = client.subscribe(mod + '/failing');
	await vi.waitFor(() => expect(resolvers).toHaveLength(1));
	const streamB = client.subscribe(mod + '/sibling');
	await vi.waitFor(() => expect(resolvers).toHaveLength(2));
	// Admit A first; its loader throws and rolls back A's membership without revoking B's epoch.
	resolvers[0](true);
	await vi.waitFor(() => expect(streamA.error?.code).toBe('INTERNAL_ERROR'));
	// Now B's gate allows: B must be granted, NOT rejected with FORBIDDEN.
	resolvers[1](true);
	await streamB.waitFor(value => value === 'sibling-ok');
	expect(streamB.error).toBeNull();
	expect(env.platform.subscribers(wire)).toBe(1);
});

it('leaves raw ws.subscribe membership standing when a gate denies (matches adapter registry semantics)', async () => {
	const release = vi.fn();
	let seenWs = null;
	const hooks = realtime({
		tenant,
		subscribe: (ws, _logical, ctx) => {
			seenWs = ws;
			ws.subscribe(ctx.wireTopic);
			return false;
		}
	});
	const { subscribe } = open({ ...hooks, unsubscribe: release });
	const stream = subscribe();
	await vi.waitFor(() => expect(stream.error?.code).toBe('FORBIDDEN'));
	// Raw ws.subscribe bypassed the logical registry, so the denied gate leaves native membership standing and does not run unsubscribe.
	expect(seenWs.isSubscribed(wire)).toBe(true);
	expect(release).not.toHaveBeenCalled();
});

it('normalizes missing and primitive data on accepted test connections', async () => {
	const anonymous = { remoteAddress: '127.0.0.1' };
	for (const raw of [undefined, null, 'anon']) {
		env = createTestEnv({ hooks: { subscribe: () => true } });
		const mod = 'non-obj-' + ++sequence;
		env.register(mod, {
			feed: live.stream('feed', (ctx) => ({ user: ctx.user }), { merge: 'set' })
		});
		client = env.connect(raw);
		expect(client.userData).toEqual(anonymous);
		const stream = client.subscribe(mod + '/feed');
		await stream.waitFor(value => value !== undefined);
		expect(stream.value).toEqual({ user: anonymous });
		expect(env.platform.subscribers('feed')).toBe(1);
		client.disconnect();
		expect(env.platform.subscribers('feed')).toBe(0);
		client.reconnect();
		const resub = client.subscribe(mod + '/feed');
		await resub.waitFor(value => value !== undefined);
		expect(resub.value).toEqual({ user: anonymous });
		client.disconnect();
		client = null;
		env.cleanup();
		env = null;
	}
});

it('snapshots hook functions once at createTestEnv construction and keeps emitting testing.subscribe.hook-failed on throwing error.name', async () => {
	let reads = 0;
	const hooks = {
		get subscribe() {
			reads++;
			if (reads > 1) return () => false;
			return () => {
				const err = new Error('boom');
				Object.defineProperty(err, 'name', { get() { throw new Error('unreadable name'); } });
				throw err;
			};
		}
	};
	env = createTestEnv({ hooks });
	expect(reads).toBe(1);
	expect(await env.platform.checkSubscribe({}, 'room')).toBe('INTERNAL_ERROR');
	expect(reads).toBe(1);
	expect(diagnostics).toContainEqual(expect.objectContaining({
		event: 'testing.subscribe.hook-failed',
		severity: 'error',
		dataClass: 'operational',
		attributes: { hook: 'subscribe', phase: 'invoke', errorName: 'Error' }
	}));
});

it('handles platform.unsubscribe on live, in-flight, throwing-getUserData, and settled sockets', async () => {
	const release = vi.fn();
	let seenWs = null;
	let pendingResolve = null;
	let holdGate = false;
	const hooks = realtime({
		tenant,
		subscribe: (ws) => {
			seenWs = ws;
			if (!holdGate) return true;
			return new Promise(resolve => { pendingResolve = resolve; });
		}
	});
	const { subscribe } = open({ ...hooks, unsubscribe: release });

	const first = subscribe();
	await first.waitFor(value => value === 'loaded');
	expect(env.platform.unsubscribe(seenWs, wire)).toBe(true);
	expect(env.platform.unsubscribe(seenWs, wire)).toBe(false);
	expect(release).toHaveBeenCalledTimes(1);

	// Revoking an in-flight subscribe returns true and cancels admission. hooks.unsubscribe runs
	// once the subscribe hook has answered, because that hook may have joined a plugin meanwhile.
	holdGate = true;
	const second = subscribe();
	await vi.waitFor(() => expect(pendingResolve).toBeTypeOf('function'));
	expect(env.platform.unsubscribe(seenWs, wire)).toBe(true);
	expect(release).toHaveBeenCalledTimes(1);
	pendingResolve(true);
	await vi.waitFor(() => expect(second.error?.code).toBe('FORBIDDEN'));
	expect(release).toHaveBeenCalledTimes(2);

	// Live socket whose getUserData throws still unsubscribes via its per-socket carrier.
	holdGate = false;
	const third = subscribe();
	await third.waitFor(value => value === 'loaded');
	const origGetUserData = seenWs.getUserData;
	seenWs.getUserData = () => { throw new Error('session unavailable'); };
	expect(env.platform.unsubscribe(seenWs, wire)).toBe(true);
	expect(seenWs.isSubscribed(wire)).toBe(false);
	seenWs.getUserData = origGetUserData;

	// Disconnected/settled socket returns false on unsubscribe, 0 on send, and CONNECTION_CLOSED on subscribe/checkSubscribe.
	const tapped = vi.fn();
	client.onMessage(tapped);
	client.disconnect();
	expect(env.platform.unsubscribe(seenWs, wire)).toBe(false);
	expect(env.platform.send(seenWs, wire, 'ping', {})).toBe(0);
	expect(tapped).not.toHaveBeenCalled();
	expect(await env.platform.subscribe(seenWs, wire)).toBe('CONNECTION_CLOSED');
	expect(await env.platform.checkSubscribe(seenWs, wire)).toBe('CONNECTION_CLOSED');
	// Taps registered before disconnect stay released after reconnect.
	client.reconnect();
	expect(env.platform.send(seenWs, wire, 'ping', {})).toBe(1);
	expect(tapped).not.toHaveBeenCalled();
});

it('validates wire topics and enforces pending and landed per-socket subscription caps', async () => {
	let seenWs = null;
	const resolvers = [];
	const release = vi.fn();
	env = createTestEnv({
		hooks: {
			unsubscribe: (_ws, topic) => release(topic),
			subscribe: (ws, topic) => {
				seenWs = ws;
				if (topic.startsWith('pending:')) return new Promise((resolve) => resolvers.push(resolve));
				return true;
			}
		}
	});
	env.register('caps', { seed: live.stream('seed', () => 'ok', { merge: 'set' }) });
	client = env.connect({ id: 'u1' });
	await client.subscribe('caps/seed').waitFor((v) => v === 'ok');
	expect(seenWs).not.toBeNull();

	// Invalid wire topics are refused before hooks run.
	for (const bad of ['', 'a'.repeat(257), 'bad\nline', 'bad"quote', 'bad\\slash', 'bad\uD800pair', 123]) {
		expect(await env.platform.subscribe(seenWs, bad)).toBe('INVALID_TOPIC');
		expect(await env.platform.checkSubscribe(seenWs, bad)).toBe('INVALID_TOPIC');
		expect(env.platform.unsubscribe(seenWs, bad)).toBe(false);
	}

	// Pending subscribe cap (4096) returns RATE_LIMITED on the 4097th in-flight attempt.
	const inflight = [];
	for (let i = 0; i < 4096; i++) inflight.push(env.platform.subscribe(seenWs, 'pending:' + i));
	expect(await env.platform.subscribe(seenWs, 'pending:overflow')).toBe('RATE_LIMITED');
	for (const resolve of resolvers) resolve(false);
	expect((await Promise.all(inflight)).every(result => result === 'FORBIDDEN')).toBe(true);

	// Landed subscription cap (65536) returns RATE_LIMITED when at capacity.
	const subs = seenWs.getUserData()[Symbol.for('adapter-uws.ws.subscriptions')];
	const waiting = env.platform.subscribe(seenWs, 'pending:landing');
	for (let i = subs.size; i < 65_536; i++) subs.add('fill:' + i);
	resolvers.at(-1)(true);
	expect(await waiting).toBe('RATE_LIMITED');
	expect(seenWs.isSubscribed('pending:landing')).toBe(false);
	// Only the topic the hook allowed can have left something behind, not the refused ones.
	expect(release.mock.calls).toEqual([['pending:landing']]);
	expect(await env.platform.subscribe(seenWs, 'over-landed-cap')).toBe('RATE_LIMITED');
	expect(await env.platform.subscribe(seenWs, 'seed')).toBeNull();
	subs.delete('fill:65535');
	expect(await env.platform.subscribe(seenWs, 'new-room')).toBeNull();
});

it('keeps a topic that was subscribed again while an earlier subscribe hook still decided', async () => {
	const gates = [], release = vi.fn();
	let ws;
	env = createTestEnv({ hooks: { subscribe: () => new Promise(resolve => gates.push(resolve)), unsubscribe: release } });
	env.register('grab', { socket: live(ctx => { ws = ctx.ws; }) });
	await env.connect({ id: 'ada' }).call('grab/socket');
	const first = env.platform.subscribe(ws, 'room');
	env.platform.unsubscribe(ws, 'room');
	const second = env.platform.subscribe(ws, 'room');
	gates[1](true);
	expect(await second).toBeNull();
	gates[0](true);
	expect(await first).toBeNull();
	expect(ws.isSubscribed('room')).toBe(true);
	expect(release).not.toHaveBeenCalled();
});
