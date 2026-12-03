// Parity test: runs the exact same set of subscribe hooks and scenarios through
// both the real svelte-adapter-uws test server (createTestServer) and
// createTestEnv({ hooks }), comparing every decision and resulting membership.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { trackedSubscribe } from 'svelte-adapter-uws/subscriptions';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createTestEnv } from '../src/testing.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

const tenant = (user) => user.organization;
const wire = '@t/acme/board';
let seq = 0;

/**
 * Run a scenario against BOTH createTestServer (real adapter) and createTestEnv({ hooks })
 * using identical hook factories and return normalized outcomes for direct equality comparison.
 */
async function runOnAdapter(buildHooks, registerModules, drive) {
	const sockets = [];
	const users = [];
	const serverSockets = [];
	const hooks = buildHooks();
	const server = await createTestServer({
		handler: {
			...hooks,
			open(ws, ctx) {
				serverSockets.push(ws);
				hooks.open?.(ws, ctx);
			},
			upgrade() { return users.shift(); }
		}
	});
	const prefix = 'parity-adapter-' + ++seq;
	registerModules((name, fn) => __register(prefix + '/' + name, fn));
	try {
		const connect = async (user) => {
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
			await until(() => serverSockets.length >= sockets.length, 'server socket open');
			const serverWs = serverSockets[sockets.length - 1];
			let next = 0;
			return {
				ws: serverWs,
				startStream(name) {
					const id = 'p' + (++next);
					socket.send(JSON.stringify({ rpc: prefix + '/' + name, id, args: [], stream: true, attach: true }));
					return {
						async result() {
							await until(() => frames.some((f) => f.topic === '__rpc' && f.event === id && typeof f.data?.ok === 'boolean'), 'adapter rpc ' + id);
							const reply = frames.find((f) => f.topic === '__rpc' && f.event === id && typeof f.data?.ok === 'boolean').data;
							return reply.ok ? { ok: true, data: reply.data } : { ok: false, code: reply.code };
						}
					};
				}
			};
		};
		return await drive({ connect, platform: server.platform });
	} finally {
		for (const socket of sockets) socket.close();
		await server.close();
		_resetTenantResolver();
		_prepareHmr();
		_resetLifecycle();
	}
}

async function runOnTestEnv(buildHooks, registerModules, drive) {
	const hooks = buildHooks();
	const env = createTestEnv({ hooks });
	const prefix = 'parity-env-' + ++seq;
	const mod = {};
	registerModules((name, fn) => { mod[name] = fn; });
	env.register(prefix, mod);
	const clients = [];
	try {
		const connect = async (user) => {
			const client = env.connect(user);
			clients.push(client);
			return {
				startStream(name) {
					const handle = client.subscribe(prefix + '/' + name);
					return {
						async result() {
							await until(() => handle.error !== null || handle.value !== undefined, 'testEnv stream ' + name);
							return handle.error
								? { ok: false, code: handle.error.code }
								: { ok: true, data: handle.value };
						}
					};
				}
			};
		};
		return await drive({ connect, platform: env.platform });
	} finally {
		for (const client of clients) client.disconnect();
		env.cleanup();
		_resetTenantResolver();
		_prepareHmr();
		_resetLifecycle();
	}
}

describe('createTestEnv({ hooks }) parity with svelte-adapter-uws createTestServer', () => {
	let restoreSink;
	let diagnostics;
	beforeEach(() => {
		diagnostics = [];
		restoreSink = setOperationalEventSink((record) => diagnostics.push(record));
	});
	afterEach(() => {
		restoreSink();
		vi.restoreAllMocks();
	});

	it.each([
		['single allow', () => realtime({ tenant, subscribe: () => true })],
		['single deny false', () => realtime({ tenant, subscribe: () => false })],
		['single deny string', () => realtime({ tenant, subscribe: () => 'RATE_LIMITED' })],
		['single throw', () => realtime({ tenant, subscribe: async () => { throw new Error('boom'); } })],
		['batch precedence allow', () => realtime({ tenant, subscribe: () => false, subscribeBatch: () => ({}) })],
		['batch own deny', () => realtime({ tenant, subscribeBatch: () => ({ board: false }) })],
		['batch string deny', () => realtime({ tenant, subscribeBatch: () => ({ board: 'PLAN_REQUIRED' }) })],
		['batch inherited entry ignored', () => realtime({ tenant, subscribeBatch: () => Object.create({ board: false }) })],
		['batch unreadable getter throws', () => realtime({ tenant, subscribeBatch: () => ({ board: true, get extra() { throw new Error('getter'); } }) })],
		['missing tenant subscribe export', () => {
			const { subscribe: _s, subscribeBatch: _b, ...withoutSubscribe } = realtime({ tenant });
			return withoutSubscribe;
		}]
	])('matches adapter decision for %s', async (_label, buildHooks) => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const register = (add) => {
			add('board', live.stream('board', () => 'snapshot', { merge: 'set' }));
		};
		const drive = async ({ connect, platform }) => {
			const c = await connect({ organization: 'acme' });
			const res = await c.startStream('board').result();
			return { res, subscribers: platform.subscribers(wire) };
		};
		const adapterOut = await runOnAdapter(buildHooks, register, drive);
		const testEnvOut = await runOnTestEnv(buildHooks, register, drive);
		expect(testEnvOut).toEqual(adapterOut);
	});

	it('matches adapter on sequence 1: framework rollback of stream A keeps sibling stream B admitted', async () => {
		const run = async (runner) => {
			const resolvers = [];
			const buildHooks = () => realtime({
				tenant,
				subscribe: () => new Promise((resolve) => resolvers.push(resolve))
			});
			const register = (add) => {
				add('failing', live.stream('board', () => { throw new Error('loader boom'); }, { merge: 'set' }));
				add('sibling', live.stream('board', () => 'sibling-data', { merge: 'set' }));
			};
			return runner(buildHooks, register, async ({ connect, platform }) => {
				const c = await connect({ organization: 'acme' });
				const a = c.startStream('failing');
				await until(() => resolvers.length === 1, 'gate A');
				const b = c.startStream('sibling');
				await until(() => resolvers.length === 2, 'gate B');
				resolvers[0](true);
				const resA = await a.result();
				resolvers[1](true);
				const resB = await b.result();
				return { resA, resB, subscribers: platform.subscribers(wire) };
			});
		};
		const adapterOut = await run(runOnAdapter);
		const testEnvOut = await run(runOnTestEnv);
		expect(adapterOut.resA).toEqual({ ok: false, code: 'INTERNAL_ERROR' });
		expect(adapterOut.resB).toEqual({ ok: true, data: 'sibling-data' });
		expect(adapterOut.subscribers).toBe(1);
		expect(testEnvOut).toEqual(adapterOut);
	});

	it('matches adapter on sequence 2: raw ws.subscribe vs trackedSubscribe when a gate denies', async () => {
		const runVariant = async (runner, useTracked) => {
			let capturedWs = null;
			let unsubscribeCalls = 0;
			const buildHooks = () => {
				const base = realtime({
					tenant,
					subscribe: (ws, _logical, ctx) => {
						capturedWs = ws;
						if (useTracked) trackedSubscribe(ws, ctx.wireTopic);
						else ws.subscribe(ctx.wireTopic);
						return false;
					}
				});
				return { ...base, unsubscribe: () => { unsubscribeCalls++; } };
			};
			const register = (add) => {
				add('board', live.stream('board', () => 'snapshot', { merge: 'set' }));
			};
			return runner(buildHooks, register, async ({ connect }) => {
				const c = await connect({ organization: 'acme' });
				const res = await c.startStream('board').result();
				return {
					res,
					nativeSubscribed: capturedWs.isSubscribed(wire),
					unsubscribeCalls
				};
			});
		};

		// Raw ws.subscribe: denied gate leaves native membership standing and does NOT run unsubscribe.
		const adapterRaw = await runVariant(runOnAdapter, false);
		const testEnvRaw = await runVariant(runOnTestEnv, false);
		expect(adapterRaw).toEqual({ res: { ok: false, code: 'FORBIDDEN' }, nativeSubscribed: true, unsubscribeCalls: 0 });
		expect(testEnvRaw).toEqual(adapterRaw);

		// trackedSubscribe: denied gate unwinds tracked membership and DOES run unsubscribe once.
		const adapterTracked = await runVariant(runOnAdapter, true);
		const testEnvTracked = await runVariant(runOnTestEnv, true);
		expect(adapterTracked).toEqual({ res: { ok: false, code: 'FORBIDDEN' }, nativeSubscribed: false, unsubscribeCalls: 1 });
		expect(testEnvTracked).toEqual(adapterTracked);
	});
});
