// Parity test: runs the exact same set of subscribe hooks and scenarios through
// both the real svelte-adapter-uws test server (createTestServer) and
// createTestEnv({ hooks }), comparing every decision and resulting membership.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as subscriptions from 'svelte-adapter-uws/subscriptions';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';
import { _resetTenantResolver } from '../src/server/tenant.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import { createTestEnv } from '../src/testing.js';
import { adapterNewerThan } from './helpers/adapter-features.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

const tenant = (user) => user.organization;
const { trackedSubscribe } = subscriptions;
const nativeTenantGate = typeof Reflect.get(subscriptions, 'hasPrefixSubscribeGate') === 'function';
// The hook decided nothing, so a stream may ask again.
const refusedAnswer = { res: { ok: false, code: 'UNAVAILABLE' }, subscribers: 0 };
const missingWrapper = { res: { ok: false, code: 'TENANT_GUARD_REQUIRED' }, subscribers: 0 };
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

	it.each([undefined, null, 0, '', {}])('gives a guest the user data of an upgrade that returned {}: connect(%s)', async (upgradeData) => {
		const register = add => {
			add('identity', live.stream('identity', ctx => ({
				kind: typeof ctx.user,
				hasRemoteAddress: typeof ctx.user?.remoteAddress === 'string',
				userId: ctx.user?.id ?? null
			}), { merge: 'set' }));
			add('members', live.stream('members', () => 'member', { access: ctx => Boolean(ctx.user?.id) }));
		};
		const drive = (user) => async ({ connect }) => {
			const client = await connect(user);
			return [await client.startStream('identity').result(), await client.startStream('members').result()];
		};
		const buildHooks = () => realtime();
		// Whether the adapter opens a connection for null is up to its version.
		const native = await runOnAdapter(buildHooks, register, drive({}));
		expect(await runOnTestEnv(buildHooks, register, drive(upgradeData))).toEqual(native);
		expect(native).toEqual([
			{ ok: true, data: { kind: 'object', hasRemoteAddress: true, userId: null } },
			{ ok: false, code: 'UNAUTHENTICATED' }
		]);
	});

	it.each([
		['single allow', true, () => realtime({ tenant, subscribe: () => true }), { res: { ok: true, data: 'snapshot' }, subscribers: 1 }, false],
		['single deny false', true, () => realtime({ tenant, subscribe: () => false }), { res: { ok: false, code: 'FORBIDDEN' }, subscribers: 0 }, false],
		['single deny string', true, () => realtime({ tenant, subscribe: () => 'RATE_LIMITED' }), { res: { ok: false, code: 'RATE_LIMITED' }, subscribers: 0 }, false],
		['single throw', true, () => realtime({ tenant, subscribe: async () => { throw new Error('boom'); } }), { res: { ok: false, code: 'UNAVAILABLE' }, subscribers: 0 }, true],
		['batch precedence allow', true, () => realtime({ tenant, subscribe: () => false, subscribeBatch: () => ({}) }), { res: { ok: true, data: 'snapshot' }, subscribers: 1 }, false],
		['batch own deny', true, () => realtime({ tenant, subscribeBatch: () => ({ board: false }) }), { res: { ok: false, code: 'FORBIDDEN' }, subscribers: 0 }, false],
		['batch string deny', true, () => realtime({ tenant, subscribeBatch: () => ({ board: 'PLAN_REQUIRED' }) }), { res: { ok: false, code: 'PLAN_REQUIRED' }, subscribers: 0 }, false],
		// The published adapter still admits an answer it cannot read.
		['raw batch inherited entry refused', false, () => {
			const base = realtime();
			return { ...base, subscribe: undefined, subscribeBatch: () => Object.create({ board: false }) };
		}, adapterNewerThan('0.6.0-next.99') ? refusedAnswer : { res: { ok: true, data: 'snapshot' }, subscribers: 1 }, false, refusedAnswer],
		['raw batch unreadable getter throws', false, () => {
			const base = realtime();
			return { ...base, subscribe: undefined, subscribeBatch: () => ({ board: true, get extra() { throw new Error('getter'); } }) };
		}, { res: { ok: false, code: 'UNAVAILABLE' }, subscribers: 0 }, true],
		// The in-memory harness exercises exported hooks only. A real adapter
		// with native prefix gates can verify the same grant without a wrapper.
		['missing tenant subscribe export', true, () => {
			const { subscribe: _s, subscribeBatch: _b, ...withoutSubscribe } = realtime({ tenant });
			return withoutSubscribe;
		}, nativeTenantGate ? { res: { ok: true, data: 'snapshot' }, subscribers: 1 } : missingWrapper, false, missingWrapper]
	])('checks adapter and harness decisions for %s', async (_label, tenanted, buildHooks, expected, expectHookFailed, expectedHarness) => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
		const targetTopic = tenanted ? wire : 'board';
		const register = (add) => {
			add('board', live.stream('board', () => 'snapshot', { merge: 'set' }));
		};
		const drive = async ({ connect, platform }) => {
			const c = await connect(tenanted ? { organization: 'acme' } : { id: 'u1' });
			const res = await c.startStream('board').result();
			return { res, subscribers: platform.subscribers(targetTopic) };
		};
		const adapterOut = await runOnAdapter(buildHooks, register, drive);
		diagnostics.length = 0;
		const testEnvOut = await runOnTestEnv(buildHooks, register, drive);
		expect(adapterOut).toEqual(expected);
		expect(testEnvOut).toEqual(expectedHarness ?? adapterOut);
		const hookFailed = diagnostics.filter((record) => record.event === 'testing.subscribe.hook-failed');
		expect(hookFailed).toHaveLength(expectHookFailed ? 1 : 0);
	});

	it('matches adapter when framework rollback of one stream keeps a sibling stream admitted', async () => {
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

	it('matches adapter on raw ws.subscribe versus trackedSubscribe when a gate denies', async () => {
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

	it('matches adapter on platform.unsubscribe for held and in-flight subscriptions', async () => {
		const run = async (runner) => {
			let capturedWs = null;
			let unsubscribeCalls = 0;
			let pendingResolve = null;
			let mode = 'immediate';
			const buildHooks = () => {
				const base = realtime({
					tenant,
					subscribe: (ws, _logical, ctx) => {
						capturedWs = ws;
						if (mode === 'immediate') return true;
						if (mode === 'tracked-revoked') trackedSubscribe(ws, ctx.wireTopic);
						return new Promise((resolve) => { pendingResolve = resolve; });
					}
				});
				return { ...base, unsubscribe: () => { unsubscribeCalls++; } };
			};
			const register = (add) => {
				add('board', live.stream('board', () => 'snapshot', { merge: 'set' }));
			};
			return runner(buildHooks, register, async ({ connect, platform }) => {
				const c = await connect({ organization: 'acme' });
				// 1. Revoke an admitted subscription, then repeat idempotently.
				const admitted = await c.startStream('board').result();
				const firstRevoke = platform.unsubscribe(capturedWs, wire);
				const repeatRevoke = platform.unsubscribe(capturedWs, wire);
				const afterHeld = {
					admitted,
					firstRevoke,
					repeatRevoke,
					subscribers: platform.subscribers(wire),
					unsubscribeCalls
				};

				// 2. Revoke an in-flight subscribe before it resolves.
				mode = 'pending';
				pendingResolve = null;
				unsubscribeCalls = 0;
				const inFlight = c.startStream('board');
				await until(() => pendingResolve !== null, 'in-flight gate');
				const pendingRevoke = platform.unsubscribe(capturedWs, wire);
				pendingResolve(true);
				const inFlightRes = await inFlight.result();
				const afterPending = {
					pendingRevoke,
					inFlightRes,
					subscribers: platform.subscribers(wire),
					unsubscribeCalls
				};

				// 3. Revoke an in-flight subscribe where a plugin already called trackedSubscribe.
				mode = 'tracked-revoked';
				pendingResolve = null;
				unsubscribeCalls = 0;
				const trackedPending = c.startStream('board');
				await until(() => pendingResolve !== null, 'tracked in-flight gate');
				const trackedRevoke = platform.unsubscribe(capturedWs, wire);
				pendingResolve(true);
				const trackedRes = await trackedPending.result();
				const afterTracked = {
					trackedRevoke,
					trackedRes,
					subscribers: platform.subscribers(wire),
					unsubscribeCalls
				};

				return { afterHeld, afterPending, afterTracked };
			});
		};
		const adapterOut = await run(runOnAdapter);
		const testEnvOut = await run(runOnTestEnv);
		expect(adapterOut.afterHeld).toEqual({
			admitted: { ok: true, data: 'snapshot' },
			firstRevoke: true,
			repeatRevoke: false,
			subscribers: 0,
			unsubscribeCalls: 1
		});
		// A newer adapter also runs the unsubscribe hook once the subscribe hook has
		// answered, because that hook may have joined a plugin meanwhile. The harness
		// does so with every adapter.
		const pendingOutcome = (lateCalls) => ({
			afterPending: {
				pendingRevoke: true,
				inFlightRes: { ok: false, code: 'FORBIDDEN' },
				subscribers: 0,
				unsubscribeCalls: lateCalls
			},
			afterTracked: {
				trackedRevoke: true,
				trackedRes: { ok: false, code: 'FORBIDDEN' },
				subscribers: 0,
				unsubscribeCalls: 1 + lateCalls
			}
		});
		expect(adapterOut).toMatchObject(pendingOutcome(adapterNewerThan('0.6.0-next.99') ? 1 : 0));
		expect(testEnvOut).toEqual({ afterHeld: adapterOut.afterHeld, ...pendingOutcome(1) });
	});
});
