import { afterEach, expect, it, vi } from 'vitest';
import { live, realtime } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { createTestEnv } from '../src/testing.js';
import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';

const tenant = user => user.organization;
const wire = '@t/acme/board';
let env;
let client;
let sequence = 0;

afterEach(() => {
	client?.disconnect();
	env?.cleanup();
	_resetTenantResolver();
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
	['batch absent entry', { subscribe: () => false, subscribeBatch: () => ({}) }, null],
	['batch own denial', { subscribeBatch: () => ({ room: false }) }, 'FORBIDDEN'],
	['batch inherited entry', { subscribeBatch: () => Object.create({ room: false }) }, null],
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
