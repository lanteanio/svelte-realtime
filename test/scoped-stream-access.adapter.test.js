// live.scoped around a stream or a channel is a subscribe-time access check.
// The predicate runs before the socket joins the topic and before every path
// that answers without the loader: the channel answer, a replay-buffer resume,
// a delta version or diff, and a delta.fromSeq bridge. Driven through the
// adapter's real test server, so a denial is checked against the wire: the
// socket must not be subscribed and must not receive later publishes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';

let api, server;
const clients = [];
let pendingUsers = [];
let subscribed = [];
let nextId = 0;

const admin = { id: 'alice', role: 'admin' };
const guest = { id: 'mallory', role: 'guest' };
const anonymous = { role: 'guest' };
const isAdmin = (ctx) => ctx.user?.role === 'admin';

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	pendingUsers = [];
	subscribed = [];
});

afterEach(async () => {
	for (const client of clients.splice(0)) client.ws.close();
	await server?.close();
	server = null;
	vi.restoreAllMocks();
});

/** @param {Record<string, any>} modules @param {{ replay?: any }} [options] */
async function start(modules, options = {}) {
	for (const [path, fn] of Object.entries(modules)) api.__register(path, fn);
	api.__register('open/lobby', api.live.channel('lobby'));
	const hooks = api.realtime();
	server = await createTestServer({ handler: {
		...hooks,
		open(ws, ctx) {
			Object.assign(ws.getUserData(), pendingUsers.shift());
			return hooks.open?.(ws, ctx);
		}
	} });
	if (options.replay) server.platform.replay = options.replay;
	const subscribe = server.platform.subscribe;
	server.platform.subscribe = function (ws, topic) {
		subscribed.push(topic);
		return subscribe.apply(this, arguments);
	};
}

/** @param {any} user */
async function connect(user) {
	pendingUsers.push(user);
	const ws = new WebSocket(server.wsUrl);
	const client = { ws, frames: [], rpcFrames: [], replies: new Map() };
	ws.addEventListener('message', (event) => {
		const frame = JSON.parse(String(event.data));
		if (frame.topic === '__rpc') {
			client.rpcFrames.push(frame);
			// An attach frame precedes the reply under the same id.
			if (frame.data?.attach !== true) client.replies.set(frame.event, frame.data);
		} else client.frames.push(frame);
	});
	clients.push(client);
	await vi.waitFor(() => expect(ws.readyState).toBe(WebSocket.OPEN));
	return client;
}

/** @param {any} client @param {string} rpc @param {Record<string, any>} [extra] */
async function request(client, rpc, extra = {}) {
	const id = 'r' + nextId++;
	client.ws.send(JSON.stringify({ rpc, id, ...extra }));
	await vi.waitFor(() => expect(client.replies.has(id)).toBe(true));
	return client.replies.get(id);
}

/** @param {any} client @param {string} rpc @param {Record<string, any>} [extra] */
const subscribeStream = (client, rpc, extra = {}) => request(client, rpc, { stream: true, ...extra });

/**
 * Publish `secret` on `topic`, then a marker on the lobby the client joined.
 * The adapter delivers in publish order per socket, so once the marker is in,
 * a delivery of the secret would already be in too.
 */
async function deliveredAfterPublish(client, topic, secret) {
	const marker = 'marker-' + nextId++;
	server.platform.publish(topic, 'created', { secret });
	server.platform.publish('lobby', 'created', { marker });
	await vi.waitFor(() => expect(client.frames.some((f) => f.data?.marker === marker)).toBe(true));
	return client.frames.some((f) => JSON.stringify(f).includes(secret));
}

describe('live.scoped around a channel', () => {
	it('refuses the subscribe, leaves the socket off the topic and delivers nothing', async () => {
		let calls = 0;
		await start({ 'admin/alerts': api.live.scoped((ctx) => { calls++; return isAdmin(ctx); }, api.live.channel('admin:alerts')) });
		const client = await connect(guest);
		expect((await subscribeStream(client, 'open/lobby')).ok).toBe(true);
		const reply = await subscribeStream(client, 'admin/alerts');
		expect(reply).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(reply.topic).toBeUndefined();
		expect(calls).toBe(1);
		expect(subscribed).not.toContain('admin:alerts');
		expect(await deliveredAfterPublish(client, 'admin:alerts', 'S-channel')).toBe(false);
	});

	it('answers UNAUTHENTICATED for a connection without an identity', async () => {
		await start({ 'admin/alerts': api.live.scoped(isAdmin, api.live.channel('admin:alerts')) });
		const client = await connect(anonymous);
		expect(await subscribeStream(client, 'admin/alerts')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(subscribed).not.toContain('admin:alerts');
	});

	it('admits a connection the predicate allows and delivers to it', async () => {
		await start({ 'admin/alerts': api.live.scoped(isAdmin, api.live.channel('admin:alerts')) });
		const client = await connect(admin);
		expect((await subscribeStream(client, 'open/lobby')).ok).toBe(true);
		expect(await subscribeStream(client, 'admin/alerts')).toMatchObject({ ok: true, channel: true, topic: 'admin:alerts' });
		expect(await deliveredAfterPublish(client, 'admin:alerts', 'S-allowed')).toBe(true);
	});
});

describe('live.scoped around a stream', () => {
	it('refuses a replay-buffer resume before the buffer is read', async () => {
		const reads = [];
		const replay = {
			seq: async (topic) => { reads.push(['seq', topic]); return 2; },
			since: async (topic, after) => {
				reads.push(['since', topic, after]);
				return [{ seq: 1, event: 'created', data: { secret: 'S-replay-1' } }, { seq: 2, event: 'created', data: { secret: 'S-replay-2' } }];
			},
			publish: () => {}
		};
		let loads = 0;
		await start({
			'm/vault': api.live.scoped(isAdmin, api.live.stream('vault', async () => { loads++; return []; }, { replay: { size: 50 } }))
		}, { replay });
		const client = await connect(guest);
		expect((await subscribeStream(client, 'open/lobby')).ok).toBe(true);
		const reply = await subscribeStream(client, 'm/vault', { seq: 0 });
		expect(reply).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(JSON.stringify(reply)).not.toContain('S-replay');
		expect(reads).toEqual([]);
		expect(loads).toBe(0);
		expect(subscribed).not.toContain('vault');
		expect(await deliveredAfterPublish(client, 'vault', 'S-vault-live')).toBe(false);

		// The same resume from an allowed connection is served from the buffer.
		const allowed = await connect(admin);
		expect(await subscribeStream(allowed, 'm/vault', { seq: 0 })).toMatchObject({ ok: true, replay: true, seq: 2 });
	});

	it('refuses a delta resume before version or diff run', async () => {
		const hooks = [];
		await start({
			'm/ledger': api.live.scoped(isAdmin, api.live.stream('ledger', async () => [], {
				delta: {
					version: async () => { hooks.push('version'); return 2; },
					diff: async () => { hooks.push('diff'); return [{ id: 1, secret: 'S-diff' }]; }
				}
			}))
		});
		const client = await connect(guest);
		for (const version of [1, 2]) {
			const reply = await subscribeStream(client, 'm/ledger', { version });
			expect(reply).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(JSON.stringify(reply)).not.toContain('S-diff');
		}
		expect(hooks).toEqual([]);
		expect(subscribed).not.toContain('ledger');
	});

	it('refuses a delta.fromSeq resume before the bridge runs', async () => {
		const bridged = [];
		await start({
			'm/audit': api.live.scoped(isAdmin, api.live.stream('audit', async () => [], {
				delta: { fromSeq: async (seq) => { bridged.push(seq); return [{ seq: 5, secret: 'S-bridge' }]; } }
			}))
		});
		const client = await connect(guest);
		const reply = await subscribeStream(client, 'm/audit', { seq: 0 });
		expect(reply).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(JSON.stringify(reply)).not.toContain('S-bridge');
		expect(bridged).toEqual([]);
		expect(subscribed).not.toContain('audit');
	});

	it('refuses a plain subscribe before the socket joins the topic', async () => {
		let loads = 0;
		await start({
			'm/payroll': api.live.scoped(isAdmin, api.live.stream('payroll', async () => { loads++; return [{ id: 1, secret: 'S-load' }]; }))
		});
		const client = await connect(guest);
		expect(await subscribeStream(client, 'm/payroll')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(loads).toBe(0);
		expect(subscribed).not.toContain('payroll');
	});

	it('runs the predicate once per subscribe, with the stream args', async () => {
		const seen = [];
		await start({
			'm/room': api.live.scoped((ctx, roomId) => { seen.push(roomId); return isAdmin(ctx); }, api.live.stream((_ctx, roomId) => 'room:' + roomId, async (_ctx, roomId) => [{ id: roomId }]))
		});
		const allowed = await connect(admin);
		expect(await subscribeStream(allowed, 'm/room', { args: ['r1'] })).toMatchObject({ ok: true, data: [{ id: 'r1' }] });
		expect(seen).toEqual(['r1']);
		const denied = await connect(guest);
		expect(await subscribeStream(denied, 'm/room', { args: ['r2'] })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(seen).toEqual(['r1', 'r2']);
		expect(subscribed).not.toContain('room:r2');
	});

	it('runs an access option on the wrapped stream as well as the predicate', async () => {
		const order = [];
		await start({
			'm/both': api.live.scoped(
				(ctx) => { order.push('scoped'); return ctx.user.id !== 'blocked'; },
				api.live.stream('both', async () => [], { access: (ctx) => { order.push('access'); return isAdmin(ctx); } })
			)
		});
		expect(await subscribeStream(await connect(guest), 'm/both')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(order).toEqual(['access']);
		order.length = 0;
		expect(await subscribeStream(await connect({ id: 'blocked', role: 'admin' }), 'm/both')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(order).toEqual(['access', 'scoped']);
		expect(subscribed).not.toContain('both');
	});

	it('applies an outer live.scoped around an inner one', async () => {
		await start({
			'm/nested': api.live.scoped((ctx) => ctx.user.id !== 'blocked', api.live.scoped(isAdmin, api.live.channel('nested')))
		});
		expect(await subscribeStream(await connect(guest), 'm/nested')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(await connect({ id: 'blocked', role: 'admin' }), 'm/nested')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(await connect(admin), 'm/nested')).toMatchObject({ ok: true, channel: true });
	});

	it('keeps checking the predicate when a background reload runs the loader', async () => {
		let allow = true;
		let loads = 0;
		const calls = [];
		await start({
			'm/report': api.live.scoped((ctx) => { calls.push(ctx.rerun); return allow && isAdmin(ctx); }, api.live.stream('report', async () => { loads++; return [{ id: 1, n: loads }]; }, {
				staleAfterMs: 40,
				delta: { version: async () => 7, diff: async () => null }
			}))
		});
		const client = await connect(admin);
		// The unchanged answer returns before the loader, so the subscribe's own
		// check is the only one this ctx sees until a reload runs.
		expect(await subscribeStream(client, 'm/report', { version: 7 })).toMatchObject({ ok: true, unchanged: true });
		await vi.waitFor(() => expect(client.frames.some((f) => f.topic === 'report' && f.event === 'refreshed')).toBe(true));
		expect(calls[0]).toBe(null);
		expect(calls.filter((kind) => kind === null)).toHaveLength(1);
		expect(calls.filter((kind) => kind === 'staleAfterMs').length).toBeGreaterThan(0);
		expect(loads).toBeGreaterThan(0);

		allow = false;
		const checksBefore = calls.length;
		const loadsBefore = loads;
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(checksBefore + 1));
		expect(calls.slice(checksBefore).every((kind) => kind === 'staleAfterMs')).toBe(true);
		expect(loads).toBeLessThanOrEqual(loadsBefore + 1);
		const settled = loads;
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(checksBefore + 3));
		expect(loads).toBe(settled);
	});
});

describe('live.scoped admission record', () => {
	it('lets the loader skip only the call the filter admitted, once, for the same args', async () => {
		const seen = [];
		const scoped = api.live.scoped((_ctx, id) => { seen.push(id); return id === 'mine'; }, api.live.stream((_ctx, id) => 't:' + id, async (_ctx, id) => [{ id }]));
		const ctx = { user: { id: 'u1' } };
		expect(await scoped.__streamFilter(ctx, 'mine')).toBe(true);
		// Different args on the admitted ctx: the predicate runs and refuses.
		await expect(scoped(ctx, 'theirs')).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(seen).toEqual(['mine', 'theirs']);
		// The record was consumed by that call, so a repeat checks again.
		expect(await scoped(ctx, 'mine')).toEqual([{ id: 'mine' }]);
		expect(seen).toEqual(['mine', 'theirs', 'mine']);
		// Admitted, then called with the same args: one evaluation in total.
		seen.length = 0;
		expect(await scoped.__streamFilter(ctx, 'mine')).toBe(true);
		expect(await scoped(ctx, 'mine')).toEqual([{ id: 'mine' }]);
		expect(seen).toEqual(['mine']);
		// Another ctx object (a reload runs under a copy) never inherits it: the
		// same args on a copy still run the predicate.
		expect(await scoped.__streamFilter(ctx, 'mine')).toBe(true);
		expect(await scoped({ ...ctx }, 'mine')).toEqual([{ id: 'mine' }]);
		expect(seen).toEqual(['mine', 'mine', 'mine']);
	});

	it('does not outlive a subscribe that answered without the loader', async () => {
		const seen = [];
		let admittedCtx = null;
		const report = api.live.scoped((ctx, id) => { seen.push(id); admittedCtx = ctx; return isAdmin(ctx); }, api.live.stream((_ctx, id) => 'report:' + id, async (_ctx, id) => [{ id }], {
			delta: { version: async () => 7, diff: async () => null }
		}));
		await start({ 'm/report': report });
		const client = await connect(admin);
		expect(await subscribeStream(client, 'm/report', { args: ['r1'], version: 7 })).toMatchObject({ ok: true, unchanged: true });
		expect(seen).toEqual(['r1']);
		// The subscribe's own ctx, called again with the admitted args after it
		// settled, is checked afresh.
		expect(await report(admittedCtx, 'r1')).toEqual([{ id: 'r1' }]);
		expect(seen).toEqual(['r1', 'r1']);
	});
});

describe('live.scoped inside other stream wrappers', () => {
	const leakingLoader = (label) => async () => [{ id: 1, secret: 'S-' + label }];

	for (const [label, wrap] of [
		['live.gate', (inner) => api.live.gate(() => true, inner)],
		['pipe', (inner) => api.pipe(inner)],
		['live.breaker (closed)', (inner) => api.live.breaker({ breaker: { isOpen: () => false } }, inner)],
		['live.breaker (open, with a fallback)', (inner) => api.live.breaker({ breaker: { isOpen: () => true }, fallback: [{ id: 0, secret: 'S-fallback' }] }, inner)]
	]) {
		it(`${label} keeps the subscribe refused`, async () => {
			const topic = 'wrapped-' + nextId++;
			await start({ 'm/wrapped': wrap(api.live.scoped(isAdmin, api.live.stream(topic, leakingLoader(label)))) });
			const reply = await subscribeStream(await connect(guest), 'm/wrapped');
			expect(reply).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(JSON.stringify(reply)).not.toContain('S-');
			expect(subscribed).not.toContain(topic);
			expect(await subscribeStream(await connect(admin), 'm/wrapped')).toMatchObject({ ok: true });
		});
	}
});

describe('live.scoped around a stream loader', () => {
	const replay = () => ({
		reads: [],
		async seq(topic) { this.reads.push(['seq', topic]); return 1; },
		async since(topic) { this.reads.push(['since', topic]); return [{ seq: 1, event: 'created', data: { secret: 'S-inner-replay' } }]; },
		publish() {}
	});

	it('refuses a replay-buffer resume before the buffer is read', async () => {
		const buffer = replay();
		let loads = 0;
		await start({ 'm/inner-vault': api.live.stream('inner-vault', api.live.scoped(isAdmin, async () => { loads++; return []; }), { replay: { size: 50 } }) }, { replay: buffer });
		const reply = await subscribeStream(await connect(guest), 'm/inner-vault', { seq: 0 });
		expect(reply).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(JSON.stringify(reply)).not.toContain('S-inner');
		expect(buffer.reads).toEqual([]);
		expect(loads).toBe(0);
		expect(subscribed).not.toContain('inner-vault');
		expect(await subscribeStream(await connect(admin), 'm/inner-vault', { seq: 0 })).toMatchObject({ ok: true, replay: true });
	});

	it('refuses delta and fromSeq resumes before their hooks run', async () => {
		const hooks = [];
		await start({
			'm/inner-delta': api.live.stream('inner-delta', api.live.scoped(isAdmin, async () => []), {
				delta: { version: async () => { hooks.push('version'); return 2; }, diff: async () => { hooks.push('diff'); return [{ secret: 'S-inner-diff' }]; } }
			}),
			'm/inner-bridge': api.live.stream('inner-bridge', api.live.scoped(isAdmin, async () => []), {
				delta: { fromSeq: async () => { hooks.push('fromSeq'); return [{ seq: 3, secret: 'S-inner-bridge' }]; } }
			})
		});
		const client = await connect(guest);
		expect(await subscribeStream(client, 'm/inner-delta', { version: 1 })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(client, 'm/inner-bridge', { seq: 0 })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(hooks).toEqual([]);
		expect(subscribed).toEqual([]);
	});

	it('checks access, then the predicate, once per subscribe, before the socket joins', async () => {
		const order = [];
		let loads = 0;
		await start({
			'm/inner-loader': api.live.stream('inner-loader', api.live.scoped((ctx) => { order.push('scoped'); return isAdmin(ctx); }, async () => { loads++; return [{ id: 1 }]; }), {
				access: (ctx) => { order.push('access'); return ctx.user?.id !== undefined; }
			})
		});
		expect(await subscribeStream(await connect(guest), 'm/inner-loader')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(order).toEqual(['access', 'scoped']);
		expect(loads).toBe(0);
		expect(subscribed).not.toContain('inner-loader');
		order.length = 0;
		expect(await subscribeStream(await connect(admin), 'm/inner-loader')).toMatchObject({ ok: true, data: [{ id: 1 }] });
		expect(order).toEqual(['access', 'scoped']);
		expect(loads).toBe(1);
	});

	it('leaves the loader exported as a plain RPC untouched', async () => {
		const loader = api.live.scoped(isAdmin, async () => [{ id: 1 }]);
		api.live.stream('shared-loader', loader);
		expect(loader.__isStream).toBeUndefined();
		expect(loader.__streamFilter).toBeUndefined();
	});
});

describe('live.scoped check order and arguments', () => {
	for (const [label, between] of [['directly', (inner) => inner], ['through pipe', (inner) => api.pipe(inner)]]) {
		it(`runs the stream access, then the outer predicate, then the inner one (${label})`, async () => {
			const order = [];
			const requireLogin = (ctx) => { order.push('outer'); return ctx.user?.id !== undefined; };
			// Throws for a connection without an org: it must never see one the outer check refused.
			const sameOrg = (ctx) => { order.push('inner'); return ctx.user.org.id === 'acme'; };
			await start({
				'm/nested-order': api.live.scoped(requireLogin, between(api.live.scoped(sameOrg, api.live.stream('nested-order', async () => [], {
					access: () => { order.push('access'); return true; }
				}))))
			});
			expect(await subscribeStream(await connect(anonymous), 'm/nested-order')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
			expect(order).toEqual(['access', 'outer']);
			order.length = 0;
			expect(await subscribeStream(await connect({ id: 'u1', org: { id: 'acme' } }), 'm/nested-order')).toMatchObject({ ok: true });
			expect(order).toEqual(['access', 'outer', 'inner']);
		});
	}

	it('hands the predicate the args the stream schema produced', async () => {
		const seen = [];
		const toNumber = { '~standard': { version: 1, vendor: 'test', validate: (v) => (Array.isArray(v) && /^\d+$/.test(String(v[0])) ? { value: [Number(v[0])] } : { issues: [{ message: 'digits only' }] }) } };
		await start({
			'm/typed-args': api.live.scoped((ctx, n) => { seen.push(n); return typeof n === 'number'; }, api.live.stream((ctx, n) => 'typed-args:' + n, async (ctx, n) => [{ id: n }], { args: toNumber }))
		});
		expect(await subscribeStream(await connect(admin), 'm/typed-args', { args: ['7'] })).toMatchObject({ ok: true, topic: 'typed-args:7' });
		expect(seen).toEqual([7]);
	});

	it('drops a .load() admission when an outer wrapper skips the loader', async () => {
		const seen = [];
		let admittedCtx = null;
		const inner = api.live.scoped((ctx) => { seen.push('check'); admittedCtx = ctx; return true; }, api.live.stream('ssr-breaker', async () => [{ id: 1 }]));
		await start({ 'm/ssr-breaker': api.live.breaker({ breaker: { isOpen: () => true }, fallback: [{ id: 0 }] }, inner) });
		expect(await api.__directCall('m/ssr-breaker', [], server.platform, { user: admin })).toEqual([{ id: 0 }]);
		expect(seen).toEqual(['check']);
		// The open breaker never called the scoped loader; its admission must not survive the load.
		expect(await inner(admittedCtx)).toEqual([{ id: 1 }]);
		expect(seen).toEqual(['check', 'check']);
	});
});

describe('live.scoped refusals on the wire', () => {
	it('a throwing predicate fails the subscribe with its own error, without a subscription or onError', async () => {
		const reported = [];
		const onError = (err) => { reported.push(err); };
		await start({
			'm/typed': api.live.scoped(() => { throw new api.LiveError('RATE_LIMITED', 'Slow down'); }, api.live.stream('typed', async () => [], { onError })),
			'm/sync': api.live.scoped(() => { throw new Error('directory offline'); }, api.live.stream('sync-throw', async () => [], { onError })),
			'm/async': api.live.scoped(async () => { throw new Error('directory offline'); }, api.live.stream('async-throw', async () => [], { onError }))
		});
		const client = await connect(admin);
		expect(await subscribeStream(client, 'm/typed')).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
		for (const path of ['m/sync', 'm/async']) {
			const reply = await subscribeStream(client, path);
			expect(reply).toMatchObject({ ok: false });
			expect(JSON.stringify(reply)).not.toContain('directory offline');
		}
		expect(subscribed).toEqual([]);
		expect(reported).toEqual([]);
	});

	it('a refusal reaches neither the stream onError nor an attach frame', async () => {
		const reported = [];
		await start({ 'm/attach': api.live.scoped(isAdmin, api.live.stream('attach-topic', async () => [], { onError: (err) => { reported.push(err); } })) });
		const client = await connect(guest);
		const id = 'r' + nextId++;
		client.ws.send(JSON.stringify({ rpc: 'm/attach', id, stream: true, attach: true }));
		await vi.waitFor(() => expect(client.replies.has(id)).toBe(true));
		expect(client.replies.get(id)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(client.rpcFrames.filter((f) => f.event === id)).toHaveLength(1);
		expect(JSON.stringify(client.rpcFrames)).not.toContain('attach-topic');
		expect(reported).toEqual([]);
	});

	it('refuses the scoped item of a batch and answers the others', async () => {
		await start({ 'm/secret': api.live.scoped(isAdmin, api.live.channel('batch-secret')) });
		const client = await connect(guest);
		client.ws.send(JSON.stringify({ batch: [
			{ rpc: 'm/secret', id: 'b1', stream: true },
			{ rpc: 'open/lobby', id: 'b2', stream: true }
		] }));
		await vi.waitFor(() => expect(client.replies.has('__batch')).toBe(true));
		const [secret, lobby] = client.replies.get('__batch').batch;
		expect(secret).toMatchObject({ id: 'b1', ok: false, code: 'FORBIDDEN' });
		expect(secret.topic).toBeUndefined();
		expect(lobby).toMatchObject({ id: 'b2', ok: true, topic: 'lobby' });
		expect(subscribed).toEqual(['lobby']);
	});
});

describe('live.scoped around a stream on the server-side load path', () => {
	it('runs the predicate once and refuses before the loader', async () => {
		let loads = 0;
		let calls = 0;
		await start({
			'm/ssr': api.live.scoped((ctx) => { calls++; return isAdmin(ctx); }, api.live.stream('ssr', async () => { loads++; return [{ id: 1 }]; }))
		});
		await expect(api.__directCall('m/ssr', [], server.platform, { user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(loads).toBe(0);
		expect(calls).toBe(1);
		expect(await api.__directCall('m/ssr', [], server.platform, { user: admin })).toEqual([{ id: 1 }]);
		expect(calls).toBe(2);
		expect(loads).toBe(1);
	});
});
