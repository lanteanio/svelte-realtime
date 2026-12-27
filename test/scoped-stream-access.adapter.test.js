// live.scoped around a stream or a channel is a subscribe-time access check.
// The predicate runs before the socket joins the topic and before every path
// that answers without the loader: the channel answer, a replay-buffer resume,
// a delta version or diff, and a delta.fromSeq bridge. Driven through the
// adapter's real test server, so a denial is checked against the wire: the
// socket must not be subscribed and must not receive later publishes.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';

let api, server;
const clients = [];
const breakers = [];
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
	for (const cb of breakers.splice(0)) cb.destroy();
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

/** The answers in the order of the calls. They can come in several frames. @param {any} client @param {any[]} calls */
async function requestBatch(client, calls) {
	const from = client.rpcFrames.length;
	client.ws.send(JSON.stringify({ batch: calls }));
	const answers = () => client.rpcFrames.slice(from).filter((f) => f.event === '__batch').flatMap((f) => f.data.batch);
	await vi.waitFor(() => expect(answers()).toHaveLength(calls.length));
	return calls.map(({ id }) => answers().find((answer) => answer.id === id));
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
	it('uses the path masking contract for a plain call to a channel', async () => {
		await start({ 'workspace/feed': api.live.scoped(isAdmin, api.live.channel('workspace:feed')) });
		const client = await connect(guest);
		expect(await request(client, 'workspace/feed')).toMatchObject({ ok: false, code: 'FORBIDDEN', error: 'Access denied' });
		expect(subscribed).toEqual([]);
	});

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
			read: async (topic, after, epoch) => {
				reads.push([topic, after, epoch]);
				const events = [{ seq: 1, event: 'created', data: { secret: 'S-replay-1' } }, { seq: 2, event: 'created', data: { secret: 'S-replay-2' } }];
				return { seq: 2, epoch: 1, complete: epoch === 1, events };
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
		expect(await subscribeStream(allowed, 'm/vault', { seq: 0, epoch: 1 })).toMatchObject({ ok: true, replay: true, seq: 2 });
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
				invalidateOn: 'report:source',
				delta: { version: async () => 7, diff: async () => null }
			}))
		});
		const client = await connect(admin);
		// The unchanged answer returns before the loader, so the subscribe's own
		// check is the only one this ctx sees until a reload runs.
		expect(await subscribeStream(client, 'm/report', { version: 7 })).toMatchObject({ ok: true, unchanged: true });
		api.publish('report:source', 'updated', {});
		await vi.waitFor(() => expect(client.frames.some((f) => f.topic === 'report' && f.event === 'refreshed')).toBe(true));
		expect(calls).toEqual([null, 'invalidateOn']);
		expect(loads).toBe(1);

		allow = false;
		api.publish('report:source', 'updated', {});
		await vi.waitFor(() => expect(calls).toEqual([null, 'invalidateOn', 'invalidateOn']));
		expect(loads).toBe(1);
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
		['pipe', (inner) => api.pipe(inner)]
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
		async read(topic, after, epoch) {
			this.reads.push([topic, after, epoch]);
			const events = [{ seq: 1, event: 'created', data: { secret: 'S-inner-replay' } }];
			return { seq: 1, epoch: 1, complete: epoch === 1, events };
		},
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
		expect(await subscribeStream(await connect(admin), 'm/inner-vault', { seq: 0, epoch: 1 })).toMatchObject({ ok: true, replay: true });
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

	it('drops a .load() admission when the load aborts before calling the loader', async () => {
		const seen = [];
		let admittedCtx = null;
		let bumpOnce = true;
		const inner = api.live.scoped((ctx) => {
			seen.push('check');
			admittedCtx = ctx;
			if (bumpOnce) {
				bumpOnce = false;
				// Simulate an HMR registration revision bump while the filter runs
				// so .load() aborts with UNAVAILABLE before invoking the loader.
				api.__register('m/unrelated', api.live(async () => 'ok'));
			}
			return true;
		}, async () => [{ id: 1 }]);
		await start({ 'm/ssr-aborted': api.live.stream('ssr-aborted', inner) });
		await expect(api.__directCall('m/ssr-aborted', [], server.platform, { user: admin })).rejects.toMatchObject({ code: 'UNAVAILABLE' });
		expect(seen).toEqual(['check']);
		// The aborted load never invoked the scoped loader; its admission must not survive it.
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
		const [secret, lobby] = await requestBatch(client, [
			{ rpc: 'm/secret', id: 'b1', stream: true },
			{ rpc: 'open/lobby', id: 'b2', stream: true }
		]);
		expect(secret).toMatchObject({ id: 'b1', ok: false, code: 'FORBIDDEN' });
		expect(secret.topic).toBeUndefined();
		expect(lobby).toMatchObject({ id: 'b2', ok: true, topic: 'lobby' });
		expect(subscribed).toEqual(['lobby']);
	});
});

describe('live.scoped around a stream on the server-side load path', () => {
	it('runs the predicate once, refuses before the loader or channel short-circuit, and skips onError', async () => {
		let loads = 0;
		let calls = 0;
		const reported = [];
		await start({
			'm/ssr': api.live.scoped((ctx) => { calls++; return isAdmin(ctx); }, api.live.stream('ssr', async () => { loads++; return [{ id: 1 }]; }, { onError: (err) => { reported.push(err); } })),
			'm/ssr-channel': api.live.scoped(isAdmin, api.live.channel('ssr-channel'))
		});
		await expect(api.__directCall('m/ssr', [], server.platform, { user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		await expect(api.__directCall('m/ssr-channel', [], server.platform, { user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(loads).toBe(0);
		expect(calls).toBe(1);
		expect(reported).toEqual([]);
		expect(await api.__directCall('m/ssr', [], server.platform, { user: admin })).toEqual([{ id: 1 }]);
		expect(await api.__directCall('m/ssr-channel', [], server.platform, { user: admin })).toBeNull();
		expect(calls).toBe(2);
		expect(loads).toBe(1);
	});
});

/** A real circuit breaker from the extensions package, destroyed after the test. */
function circuit(options = {}) {
	const cb = createCircuitBreaker({ failureThreshold: 5, resetTimeout: 60000, ...options });
	breakers.push(cb);
	return cb;
}

const permissive = { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } };

describe('live.scoped below another wrapper in a live.stream loader', () => {
	const loader = async () => [{ id: 1, secret: 'S-load' }];

	for (const [label, wrap] of [
		['live.rateLimit', (inner) => api.live.rateLimit({ points: 1000, window: 60000 }, inner)],
		['live.validated', (inner) => api.live.validated(permissive, inner)],
		['live.idempotent', (inner) => api.live.idempotent({}, inner)],
		['live.lock', (inner) => api.live.lock('scoped-lock', inner)],
		['live.gate', (inner) => api.live.gate(() => true, inner)],
		['pipe', (inner) => api.pipe(inner, { transformInit: (data) => data })],
		['leading live.scoped then live.validated then inner live.scoped', (inner) => api.live.scoped(() => true, api.live.validated(permissive, inner))],
		['a cyclic wrapper chain with non-scoped outer layer', (inner) => {
			const outer = async (...args) => inner(...args);
			outer.__wrappedFn = inner;
			inner.__wrappedFn = outer;
			return outer;
		}]
	]) {
		it(`refuses at declaration when live.scoped sits below ${label}`, () => {
			let error = null;
			try {
				api.live.stream('buried-' + nextId++, wrap(api.live.scoped(isAdmin, loader)));
			} catch (err) {
				error = err;
			}
			expect(error).toBeInstanceOf(api.LiveError);
			expect(error.code).toBe('VALIDATION');
			expect(error.message).toContain('[REALTIME-ERR-SCOPED-BELOW-WRAPPER]');
			expect(error.message).toContain('live.scoped');
			expect(error.message).toContain('args');
		});
	}

	for (const [label, wrap] of [
		['live.rateLimit', (inner) => api.live.rateLimit({ points: 1, window: 60000 }, inner)],
		['live.validated', (inner) => api.live.validated(permissive, inner)],
		['live.idempotent', (inner) => api.live.idempotent({ keyFrom: () => 'k1' }, inner)],
		['live.lock', (inner) => api.live.lock('scoped-lock-ok', inner)]
	]) {
		it(`folds leading live.scoped placed outside ${label} across loader, replay, delta and fromSeq`, async () => {
			const n = nextId++;
			const reads = [];
			const hooks = [];
			let loads = 0;
			const run = async () => { loads++; return [{ id: 1, secret: 'S-load' }]; };
			const replay = {
				async read(topic, after, epoch) {
					reads.push([topic, after, epoch]);
					const events = [{ seq: 1, event: 'created', data: { id: 1, secret: 'S-replay' } }, { seq: 2, event: 'created', data: { id: 2, secret: 'S-replay' } }];
					return { seq: 2, epoch: 1, complete: epoch === 1, events };
				},
				publish() {}
			};
			const buffered = 'leading-replay-' + n;
			const versioned = 'leading-delta-' + n;
			await start({
				'm/buffered': api.live.stream(buffered, api.live.scoped(isAdmin, wrap(run)), { replay: { size: 50 } }),
				'm/versioned': api.live.stream(versioned, api.live.scoped(isAdmin, wrap(run)), {
					delta: {
						version: async () => { hooks.push('version'); return 2; },
						diff: async () => { hooks.push('diff'); return [{ id: 1, secret: 'S-diff' }]; },
						fromSeq: async () => { hooks.push('fromSeq'); return [{ seq: 3, secret: 'S-bridge' }]; }
					}
				})
			}, { replay });
			const client = await connect(guest);
			expect((await subscribeStream(client, 'open/lobby')).ok).toBe(true);
			for (const [rpc, extra] of [
				['m/buffered', {}], ['m/buffered', { seq: 0 }],
				['m/versioned', {}], ['m/versioned', { version: 1 }], ['m/versioned', { version: 2 }], ['m/versioned', { seq: 0 }]
			]) {
				const reply = await subscribeStream(client, rpc, extra);
				expect(reply, rpc + ' ' + JSON.stringify(extra)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
				expect(JSON.stringify(reply)).not.toContain('S-');
			}
			expect(reads).toEqual([]);
			expect(hooks).toEqual([]);
			expect(loads).toBe(0);
			expect(subscribed).toEqual(['lobby']);
			expect(await deliveredAfterPublish(client, buffered, 'S-live-buffered')).toBe(false);
			expect(await deliveredAfterPublish(client, versioned, 'S-live-versioned')).toBe(false);

			const allowed = await connect(admin);
			expect(await subscribeStream(allowed, 'm/buffered', { seq: 0, epoch: 1 })).toMatchObject({ ok: true, replay: true, seq: 2 });
			expect(await subscribeStream(allowed, 'm/versioned')).toMatchObject({ ok: true, data: [{ id: 1, secret: 'S-load' }] });
			expect(loads).toBe(1);
		});
	}

	it('hands parsed args from stream { args } to leading live.scoped once across loader, replay, delta and fromSeq, and rejects invalid input with VALIDATION', async () => {
		let schemaCalls = 0;
		let predCalls = 0;
		const seenByPred = [];
		const onErrorCalls = [];
		const transformingSchema = {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate(value) {
					schemaCalls++;
					if (!Array.isArray(value) || typeof value[0] !== 'string' || !/^\d+$/.test(value[0])) {
						return { issues: [{ message: 'expected digit string' }] };
					}
					return { value: [{ orgId: Number(value[0]) }] };
				}
			}
		};
		const pred = (ctx, parsed) => {
			predCalls++;
			seenByPred.push(parsed);
			return typeof parsed?.orgId === 'number' && parsed.orgId === 42 && isAdmin(ctx);
		};
		const replay = {
			async seq() { return 1; },
			async since() { return [{ seq: 1, event: 'created', data: { id: 1 } }]; },
			publish() {}
		};
		const onError = (err) => onErrorCalls.push(err);
		await start({
			'm/parsed-replay': api.live.stream(
				(_ctx, parsed) => 'parsed-replay:' + parsed.orgId,
				api.live.scoped(pred, async (_ctx, parsed) => [{ id: parsed.orgId }]),
				{ args: transformingSchema, replay: { size: 10 }, onError }
			),
			'm/parsed-delta': api.live.stream(
				(_ctx, parsed) => 'parsed-delta:' + parsed.orgId,
				api.live.scoped(pred, async (_ctx, parsed) => [{ id: parsed.orgId }]),
				{
					args: transformingSchema,
					onError,
					delta: {
						version: async () => 2,
						diff: async () => [{ id: 2 }],
						fromSeq: async () => [{ seq: 3, event: 'created', data: { id: 3 } }]
					}
				}
			),
			// Plain RPC outside streams keeps declared order: live.validated runs before live.scoped.
			'm/plain-rpc': api.live.validated(
				{
					'~standard': {
						version: 1,
						vendor: 'test',
						validate(v) {
							return typeof v === 'string' && /^\d+$/.test(v)
								? { value: { orgId: Number(v) } }
								: { issues: [{ message: 'digits only' }] };
						}
					}
				},
				api.live.scoped((ctx, parsed) => parsed.orgId === 42 && isAdmin(ctx), async (_ctx, parsed) => ({ okOrg: parsed.orgId }))
			)
		}, { replay });

		const client = await connect(admin);
		// Invalid input answers VALIDATION with issues, no subscribe, no predicate call, no onError.
		const bad = await subscribeStream(client, 'm/parsed-replay', { args: ['not-a-number'] });
		expect(bad).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(Array.isArray(bad.issues) && bad.issues.length > 0).toBe(true);
		expect(predCalls).toBe(0);
		expect(onErrorCalls).toEqual([]);
		expect(subscribed).toEqual([]);

		// Loader path: schema and predicate each run exactly once with parsed value.
		schemaCalls = 0;
		predCalls = 0;
		seenByPred.length = 0;
		expect(await subscribeStream(client, 'm/parsed-replay', { args: ['42'] }))
			.toMatchObject({ ok: true, topic: 'parsed-replay:42', data: [{ id: 42 }] });
		expect(schemaCalls).toBe(1);
		expect(predCalls).toBe(1);
		expect(seenByPred).toEqual([{ orgId: 42 }]);

		// Replay seq, delta version/diff, and fromSeq paths all hand parsed value to predicate.
		for (const [rpc, extra] of [
			['m/parsed-replay', { args: ['42'], seq: 0 }],
			['m/parsed-delta', { args: ['42'], version: 1 }],
			['m/parsed-delta', { args: ['42'], version: 2 }],
			['m/parsed-delta', { args: ['42'], seq: 0 }]
		]) {
			seenByPred.length = 0;
			const reply = await subscribeStream(client, rpc, extra);
			expect(reply.ok, rpc + ' ' + JSON.stringify(extra)).toBe(true);
			expect(seenByPred).toEqual([{ orgId: 42 }]);
		}

		// Plain RPC outside streams keeps declared order (validated -> scoped).
		expect(await request(client, 'm/plain-rpc', { args: ['42'] })).toMatchObject({ ok: true, data: { okOrg: 42 } });
		expect(await request(client, 'm/plain-rpc', { args: ['bad'] })).toMatchObject({ ok: false, code: 'VALIDATION' });
		expect(onErrorCalls).toEqual([]);
	});
});

describe('live.breaker around a live.scoped layer', () => {
	const loader = async () => [{ id: 1 }];
	const shapes = [
		['guard', () => ({ guard() {}, success() {}, failure() {} })],
		['isOpen', () => ({ isOpen: () => false })]
	];

	for (const [label, build] of [
		['a scoped function', () => api.live.scoped(isAdmin, loader)],
		['a scoped stream', () => api.live.scoped(isAdmin, api.live.stream('declared-' + nextId++, loader))],
		['a scoped channel', () => api.live.scoped(isAdmin, api.live.channel('declared-' + nextId++))],
		['a stream whose loader is scoped', () => api.live.stream('declared-' + nextId++, api.live.scoped(isAdmin, loader))],
		['live.rateLimit around a scoped function', () => api.live.rateLimit({ points: 5, window: 60000 }, api.live.scoped(isAdmin, loader))],
		['live.validated around a scoped function', () => api.live.validated(permissive, api.live.scoped(isAdmin, loader))],
		['live.idempotent around a scoped function', () => api.live.idempotent({}, api.live.scoped(isAdmin, loader))],
		['live.lock around a scoped function', () => api.live.lock('declared', api.live.scoped(isAdmin, loader))],
		['pipe around a scoped stream', () => api.pipe(api.live.scoped(isAdmin, api.live.stream('declared-' + nextId++, loader)), api.pipe.filter(() => true))],
		['live.gate around a scoped stream', () => api.live.gate(() => true, api.live.scoped(isAdmin, api.live.stream('declared-' + nextId++, loader)))],
		['a cyclic wrapper chain ending in a scoped function', () => {
			const scoped = api.live.scoped(isAdmin, loader);
			const ring = async (...args) => scoped(...args);
			ring.__wrappedFn = scoped;
			scoped.__wrappedFn = ring;
			return ring;
		}]
	]) {
		it(`is refused at declaration around ${label}, for both breaker shapes`, () => {
			for (const [shape, make] of shapes) {
				let error = null;
				try {
					api.live.breaker({ breaker: make(), name: 'db', fallback: [] }, build());
				} catch (err) {
					error = err;
				}
				expect(error, shape).toBeInstanceOf(api.LiveError);
				expect(error.code).toBe('VALIDATION');
				expect(error.message).toContain('[REALTIME-ERR-BREAKER-AROUND-SCOPED]');
				expect(error.message).toContain('breaker "db"');
				expect(error.message).toContain('live.scoped(predicate, live.breaker(options, fn))');
			}
		});
	}

	it('declares around a chain without a scoped layer', () => {
		for (const [, make] of shapes) {
			expect(() => api.live.breaker({ breaker: make() }, loader)).not.toThrow();
			expect(() => api.live.breaker({ breaker: make() }, api.live.stream('declared-' + nextId++, loader, { access: isAdmin }))).not.toThrow();
			expect(() => api.live.breaker({ breaker: make() }, api.live.rateLimit({ points: 5, window: 60000 }, loader))).not.toThrow();
		}
	});
});

// The order the declaration error asks for: the predicate outside the breaker.
describe('live.scoped outside live.breaker', () => {
	for (const state of ['healthy', 'broken', 'probing']) {
		it(`refuses on every stream path before a ${state} breaker is asked, and lets an admitted caller reach it`, async () => {
			const cb = circuit({ failureThreshold: 1, resetTimeout: state === 'probing' ? 20 : 60000 });
			if (state !== 'healthy') cb.failure(new Error('backend down'));
			if (state === 'probing') await vi.waitFor(() => expect(cb.state).toBe('probing'));
			const failures = cb.failures;
			const n = nextId++;
			const reads = [];
			const hooks = [];
			let loads = 0;
			const fallback = [{ id: 0, secret: 'S-fallback' }];
			const guarded = () => api.live.scoped(isAdmin, api.live.breaker({ breaker: cb, fallback }, async () => { loads++; return [{ id: 1, secret: 'S-load' }]; }));
			const replay = {
				async seq() { reads.push('seq'); return 1; },
				async since() { reads.push('since'); return [{ seq: 1, event: 'created', data: { id: 1, secret: 'S-replay' } }]; },
				publish() {}
			};
			const buffered = 'outer-replay-' + n;
			const versioned = 'outer-delta-' + n;
			const stream = api.live.stream(versioned, guarded(), {
				delta: {
					version: async () => { hooks.push('version'); return 2; },
					diff: async () => { hooks.push('diff'); return [{ id: 1, secret: 'S-diff' }]; },
					fromSeq: async () => { hooks.push('fromSeq'); return [{ seq: 3, secret: 'S-bridge' }]; }
				}
			});
			const rpc = api.live.scoped(isAdmin, api.live.breaker({ breaker: cb, fallback }, api.live(async () => { loads++; return { secret: 'S-rpc' }; })));
			await start({ 'm/buffered': api.live.stream(buffered, guarded(), { replay: { size: 50 } }), 'm/versioned': stream, 'm/rpc': rpc }, { replay });
			for (const method of ['guard', 'success', 'failure']) vi.spyOn(cb, method);

			const client = await connect(guest);
			expect((await subscribeStream(client, 'open/lobby')).ok).toBe(true);
			const replies = [];
			for (const [path, extra] of [
				['m/buffered', {}], ['m/buffered', { seq: 0 }],
				['m/versioned', {}], ['m/versioned', { version: 1 }], ['m/versioned', { version: 2 }], ['m/versioned', { seq: 0 }]
			]) {
				const reply = await subscribeStream(client, path, extra);
				expect(reply, path + ' ' + JSON.stringify(extra)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
				replies.push(reply);
			}
			replies.push(await request(client, 'm/rpc'));
			expect(replies.at(-1)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			const stranger = await connect(anonymous);
			replies.push(await subscribeStream(stranger, 'm/versioned'), await request(stranger, 'm/rpc'));
			expect(replies.slice(-2).map((r) => r.code)).toEqual(['UNAUTHENTICATED', 'UNAUTHENTICATED']);
			expect(JSON.stringify(replies)).not.toContain('S-');
			// Server code calling the same functions is refused the same way.
			await expect(stream({ user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(rpc({ user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
			await expect(api.__directCall('m/versioned', [], server.platform, { user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
			expect(reads).toEqual([]);
			expect(hooks).toEqual([]);
			expect(loads).toBe(0);
			expect(subscribed).toEqual(['lobby']);
			expect(await deliveredAfterPublish(client, buffered, 'S-live-buffered')).toBe(false);
			expect(await deliveredAfterPublish(client, versioned, 'S-live-versioned')).toBe(false);
			expect(cb.state).toBe(state);
			expect(cb.failures).toBe(failures);
			expect(cb.guard).not.toHaveBeenCalled();
			expect(cb.success).not.toHaveBeenCalled();
			expect(cb.failure).not.toHaveBeenCalled();

			// An admitted caller is the one the breaker decides about; a probing
			// breaker still has its probe for it.
			const answer = await subscribeStream(await connect(admin), 'm/versioned');
			if (state === 'broken') expect(answer).toMatchObject({ ok: true, data: fallback });
			else expect(answer).toMatchObject({ ok: true, data: [{ id: 1, secret: 'S-load' }] });
			expect(cb.state).toBe(state === 'broken' ? 'broken' : 'healthy');
		});
	}

	it('refuses before a legacy isOpen breaker that is open', async () => {
		const asked = [];
		const breaker = { isOpen: () => { asked.push('isOpen'); return true; }, success: () => asked.push('success'), failure: () => asked.push('failure') };
		const fallback = [{ id: 0, secret: 'S-fallback' }];
		const stream = api.live.stream('legacy-open', api.live.scoped(isAdmin, api.live.breaker({ breaker, fallback }, async () => [{ id: 1 }])));
		const rpc = api.live.scoped(isAdmin, api.live.breaker({ breaker, fallback }, api.live(async () => 'S-rpc')));
		await start({ 'm/legacy': stream, 'm/legacy-rpc': rpc });
		const client = await connect(guest);
		expect(await subscribeStream(client, 'm/legacy')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await request(client, 'm/legacy-rpc')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		await expect(stream({ user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		expect(asked).toEqual([]);
		expect(subscribed).toEqual([]);
		expect(await subscribeStream(await connect(admin), 'm/legacy')).toMatchObject({ ok: true, data: fallback });
		expect(asked).toEqual(['isOpen']);
	});

	it('leaves the breaker healthy after twenty-one refused subscribes and id-less frames, and checks an admitted call once', async () => {
		const cb = circuit({ failureThreshold: 5 });
		let checks = 0;
		const guarded = api.live.stream('guarded', api.live.scoped((ctx) => { checks++; return isAdmin(ctx); }, api.live.breaker({ breaker: cb, fallback: [{ id: 0, secret: 'S-fallback' }] }, async () => [{ id: 1 }])));
		await start({ 'm/guarded': guarded });
		const client = await connect(guest);
		for (let i = 0; i < 20; i++) expect(await subscribeStream(client, 'm/guarded')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		// A subscribe frame without an id is volatile: it is refused before the
		// subscribe starts, so it runs no check and gets no answer.
		for (let i = 0; i < 6; i++) client.ws.send(JSON.stringify({ rpc: 'm/guarded', stream: true }));
		expect(await subscribeStream(client, 'm/guarded')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(checks).toBe(21);
		expect(cb.state).toBe('healthy');
		expect(cb.failures).toBe(0);
		expect(subscribed).toEqual([]);
		expect(JSON.stringify(client.rpcFrames)).not.toContain('S-fallback');
		expect(await subscribeStream(await connect(admin), 'm/guarded')).toMatchObject({ ok: true, data: [{ id: 1 }] });
		expect(checks).toBe(22);
		expect(await guarded({ user: admin })).toEqual([{ id: 1 }]);
		expect(checks).toBe(23);
	});

	it('does not count a reload under a revoked subscriber against the breaker, nor publish its fallback', async () => {
		const cb = circuit({ failureThreshold: 2 });
		let allow = true;
		const reruns = [];
		await start({
			'm/report': api.live.stream('breaker-report', api.live.scoped((ctx) => {
				if (ctx.rerun) reruns.push(ctx.rerun);
				return allow && isAdmin(ctx);
			}, api.live.breaker({ breaker: cb, fallback: [{ id: 0, secret: 'S-fallback' }] }, async () => [{ id: 1 }])), { invalidateOn: 'breaker-report:source' })
		});
		const client = await connect(admin);
		expect(await subscribeStream(client, 'm/report')).toMatchObject({ ok: true, data: [{ id: 1 }] });
		api.publish('breaker-report:source', 'updated', {});
		await vi.waitFor(() => expect(client.frames.some((f) => f.topic === 'breaker-report' && f.event === 'refreshed')).toBe(true));

		allow = false;
		api.publish('breaker-report:source', 'updated', {});
		await vi.waitFor(() => expect(reruns).toEqual(['invalidateOn', 'invalidateOn']));
		// A later RPC reply waits for the refused reload's microtasks to finish.
		expect(await subscribeStream(client, 'open/lobby')).toMatchObject({ ok: true });
		expect(cb.state).toBe('healthy');
		expect(cb.failures).toBe(0);

		cb.failure(new Error('backend down'));
		cb.failure(new Error('backend down'));
		expect(cb.state).toBe('broken');
		api.publish('breaker-report:source', 'updated', {});
		await vi.waitFor(() => expect(reruns).toEqual(['invalidateOn', 'invalidateOn', 'invalidateOn']));
		expect(JSON.stringify(client.frames)).not.toContain('S-fallback');
	});

	it('fires no onSubscribe for a refused subscribe, and a raw wire subscribe after it is denied', async () => {
		const joined = [];
		await start({
			'm/joined': api.live.stream('joined', api.live.scoped(isAdmin, api.live.breaker({ breaker: { isOpen: () => false } }, async () => [])), {
				onSubscribe: (_ctx, topic) => { joined.push(topic); }
			})
		});
		const client = await connect(guest);
		expect((await subscribeStream(client, 'open/lobby')).ok).toBe(true);
		expect(await subscribeStream(client, 'm/joined')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(joined).toEqual([]);
		client.ws.send(JSON.stringify({ type: 'subscribe', topic: 'joined', ref: 1 }));
		await vi.waitFor(() => expect(client.frames.some((f) => f.type === 'subscribe-denied' && f.topic === 'joined')).toBe(true));
		expect(await deliveredAfterPublish(client, 'joined', 'S-joined')).toBe(false);
		expect(await subscribeStream(await connect(admin), 'm/joined')).toMatchObject({ ok: true });
		expect(joined).toEqual(['joined']);
	});
});

describe('nested stream as a live.stream loader', () => {
	const loader = async () => [{ id: 1, secret: 'S-nested' }];
	const a1 = (ctx) => ctx.user?.role === 'admin';
	const a2 = (ctx) => ctx.user?.id !== 'blocked';

	for (const [label, build] of [
		['another live.stream with access', () => api.live.stream('t1', loader, { access: a1 })],
		['a live.channel', () => api.live.channel('c1')],
		['a static live.derived', () => api.live.derived(['src'], loader)],
		['a dynamic live.derived', () => api.live.derived(() => ['src'], loader)],
		['a live.flag', () => api.live.flag('flag-nested-' + nextId++, false)],
		['a single-state live.aggregate', () => api.live.aggregate('src', { n: { init: () => 0, reduce: (v) => v + 1 } }, { topic: 'agg-' + nextId++ })],
		['a windowed live.aggregate', () => api.live.aggregate('src', { n: { init: () => 0, reduce: (v) => v + 1 } }, { topic: 'wagg-' + nextId++, windows: { all: { type: 'lifetime' } } })],
		['a windowed aggregate window stream', () => api.live.aggregate('src', { n: { init: () => 0, reduce: (v) => v + 1 } }, { topic: 'wagg-s-' + nextId++, windows: { all: { type: 'lifetime' } } }).__windowStreams.all],
		['a live.room export object', () => api.live.room({ topic: () => 'r-' + nextId++, init: loader })],
		['a live.room data stream', () => api.live.room({ topic: () => 'rs-' + nextId++, init: loader }).__dataStream],
		['a live.multiplayer export object', () => api.live.multiplayer({ topic: () => 'mp-' + nextId++, init: loader })],
		['a live.doc export object', () => api.live.doc({ topic: 'doc-' + nextId++ })],
		['a live.map export object', () => api.live.map({ topic: 'map-' + nextId++ })],
		['a live.array export object', () => api.live.array({ topic: 'arr-' + nextId++ })],
		['a live.smooth export object', () => api.live.smooth({ topic: 'sm-' + nextId++, initial: () => ({}), apply: (s) => s })],
		['pipe around a live.room object', () => api.pipe(api.live.room({ topic: () => 'rp-' + nextId++, init: loader }))],
		['live.breaker around a room data stream', () => api.live.breaker({ breaker: { isOpen: () => false } }, api.live.room({ topic: () => 'rb-' + nextId++, init: loader }).__dataStream)],
		['a __lazy registry wrapper', () => Object.assign(async () => api.live.stream('lazy-' + nextId++, loader), { __lazy: true })],
		['live.scoped around a stream', () => api.live.scoped(a1, api.live.stream('t1-scoped', loader))],
		['pipe around a stream', () => api.pipe(api.live.stream('t1-pipe', loader, { access: a1 }))],
		['live.gate around a stream', () => api.live.gate(() => true, api.live.stream('t1-gate', loader, { access: a1 }))],
		['live.breaker around a stream', () => api.live.breaker({ breaker: { isOpen: () => false } }, api.live.stream('t1-brk', loader, { access: a1 }))],
		['a cyclic wrapper chain ending in a stream', () => {
			const inner = api.live.stream('t1-cycle', loader, { access: a1 });
			const ring = async (...args) => inner(...args);
			ring.__wrappedFn = inner;
			inner.__wrappedFn = ring;
			return ring;
		}]
	]) {
		it(`is refused at declaration when the loader is ${label}`, () => {
			const nested = build();
			let error = null;
			try {
				api.live.stream('t2', nested, { access: a2 });
			} catch (err) {
				error = err;
			}
			expect(error).toBeInstanceOf(api.LiveError);
			expect(error.code).toBe('VALIDATION');
			expect(error.message).toContain('[REALTIME-ERR-NESTED-STREAM-LOADER]');
		});
	}

	it('rejects a room object when declaring the breaker itself', () => {
		const room = api.live.room({ topic: () => 'rb-' + nextId++, init: loader });
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, room))
			.toThrow('[svelte-realtime] live.breaker({ breaker }, fn) expects a function as the second argument');
	});

	it('enforces composed access checks through live.scoped around a stream on the real adapter', async () => {
		expect(() => api.live.stream('t2-nested', api.live.scoped(a2, api.live.stream('t1-nested', loader, { access: a1 }))))
			.toThrow(/REALTIME-ERR-NESTED-STREAM-LOADER/);
		const order = [];
		await start({
			'm/composed': api.live.scoped(
				(ctx) => { order.push('a2'); return a2(ctx); },
				api.live.stream('t2-composed', loader, { access: (ctx) => { order.push('a1'); return a1(ctx); } })
			)
		});
		expect(await subscribeStream(await connect(guest), 'm/composed')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(order).toEqual(['a1']);
		order.length = 0;
		expect(await subscribeStream(await connect({ id: 'blocked', role: 'admin' }), 'm/composed')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(order).toEqual(['a1', 'a2']);
		expect(subscribed).toEqual([]);
		order.length = 0;
		expect(await subscribeStream(await connect(admin), 'm/composed')).toMatchObject({ ok: true, topic: 't2-composed', data: [{ id: 1, secret: 'S-nested' }] });
		expect(order).toEqual(['a1', 'a2']);
	});
});

describe('live.scoped folded into live.derived, live.room, live.multiplayer, live.flag and live.aggregate', () => {
	it('gates static live.derived(sources, live.scoped(...)) before wire subscribe, attach frame and compute, and still recomputes for admitted clients', async () => {
		let predCalls = 0;
		let computes = 0;
		let counter = 10;
		const sharedCompute = api.live.scoped((ctx) => { predCalls++; return isAdmin(ctx); }, async () => {
			computes++;
			return { total: counter, secret: 'S-static-derived-' + counter };
		});
		const derived = api.live.derived(['orders:static'], sharedCompute);
		// Caller's scoped function is not mutated into a stream.
		expect(sharedCompute.__isStream).toBeUndefined();
		expect(sharedCompute.__isDerived).toBeUndefined();

		api.__registerDerived('m/static-derived', derived);
		await start({ 'm/static-derived': derived });
		api._activateDerived(server.platform);

		const refused = await connect(guest);
		expect((await subscribeStream(refused, 'open/lobby')).ok).toBe(true);
		const id = 'r' + nextId++;
		refused.ws.send(JSON.stringify({ rpc: 'm/static-derived', id, stream: true, attach: true }));
		await vi.waitFor(() => expect(refused.replies.has(id)).toBe(true));
		expect(refused.replies.get(id)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(refused.rpcFrames.filter((f) => f.event === id)).toHaveLength(1);
		expect(JSON.stringify(refused.rpcFrames)).not.toContain('m/static-derived');
		expect(subscribed).toEqual(['lobby']);
		expect(computes).toBe(0);
		expect(predCalls).toBe(1);

		const stranger = await connect(anonymous);
		expect(await subscribeStream(stranger, 'm/static-derived')).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(subscribed).toEqual(['lobby']);
		expect(computes).toBe(0);

		// Admitted admin runs predicate once per subscribe and receives live recomputes.
		const allowed = await connect(admin);
		predCalls = 0;
		expect(await subscribeStream(allowed, 'm/static-derived')).toMatchObject({ ok: true, data: { total: 10, secret: 'S-static-derived-10' } });
		expect(predCalls).toBe(1);
		expect(computes).toBe(1);

		counter = 20;
		server.platform.publish('orders:static', 'created', { id: 2 });
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === 'm/static-derived' && f.data?.total === 20)).toBe(true));
		expect(await deliveredAfterPublish(refused, 'm/static-derived', 'S-static-derived-after')).toBe(false);
	});

	it('gates dynamic live.derived(sourceFactory, live.scoped(...)) before wire subscribe, attach frame and activation', async () => {
		let predCalls = 0;
		let factoryCalls = 0;
		let computes = 0;
		let val = 1;
		const derived = api.live.derived(
			(roomId) => { factoryCalls++; return ['dyn-src:' + roomId]; },
			api.live.scoped((ctx, roomId) => { predCalls++; return isAdmin(ctx) && roomId === 'vip'; }, async (_ctx, roomId) => {
				computes++;
				return { roomId, val, secret: 'S-dyn-' + roomId + '-' + val };
			})
		);
		api.__registerDerived('m/dyn-derived', derived);
		await start({ 'm/dyn-derived': derived });
		api._activateDerived(server.platform);

		const refused = await connect(guest);
		expect((await subscribeStream(refused, 'open/lobby')).ok).toBe(true);
		const id = 'r' + nextId++;
		refused.ws.send(JSON.stringify({ rpc: 'm/dyn-derived', id, stream: true, args: ['vip'], attach: true }));
		await vi.waitFor(() => expect(refused.replies.has(id)).toBe(true));
		expect(refused.replies.get(id)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(refused.rpcFrames.filter((f) => f.event === id)).toHaveLength(1);
		expect(JSON.stringify(refused.rpcFrames)).not.toContain('m/dyn-derived');
		expect(subscribed).toEqual(['lobby']);
		expect(factoryCalls).toBe(0);
		expect(computes).toBe(0);
		expect(predCalls).toBe(1);

		const stranger = await connect(anonymous);
		expect(await subscribeStream(stranger, 'm/dyn-derived', { args: ['vip'] })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(factoryCalls).toBe(0);
		expect(computes).toBe(0);

		// Admitted admin runs predicate once, activates dynamic instance, and gets recomputes.
		const allowed = await connect(admin);
		predCalls = 0;
		const okReply = await subscribeStream(allowed, 'm/dyn-derived', { args: ['vip'] });
		expect(okReply).toMatchObject({ ok: true, data: { roomId: 'vip', val: 1 } });
		expect(predCalls).toBe(1);
		expect(factoryCalls).toBe(1);
		expect(computes).toBe(1);

		val = 2;
		server.platform.publish('dyn-src:vip', 'updated', { id: 1 });
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === okReply.topic && f.data?.val === 2)).toBe(true));
		expect(await deliveredAfterPublish(refused, okReply.topic, 'S-dyn-after')).toBe(false);
	});

	it('gates live.room({ init: live.scoped(...) }) and live.multiplayer({ init: live.scoped(...) }) before wire subscribe and join', async () => {
		let roomPredCalls = 0;
		let roomJoins = 0;
		const order = [];
		const room = api.live.room({
			topic: (_ctx, id) => 'scoped-room:' + id,
			guard: (ctx) => { order.push('guard'); if (!ctx.user?.id) throw new api.LiveError('UNAUTHENTICATED', 'Sign in'); },
			init: api.live.scoped((ctx, id) => { order.push('scoped:' + id); roomPredCalls++; return isAdmin(ctx); }, async (_ctx, id) => [{ id }]),
			onJoin: () => { roomJoins++; }
		});
		let mpPredCalls = 0;
		let mpJoins = 0;
		const mp = api.live.multiplayer({
			topic: (_ctx, id) => 'scoped-mp:' + id,
			init: api.live.scoped((ctx) => { mpPredCalls++; return isAdmin(ctx); }, async (_ctx, id) => [{ id }]),
			onJoin: () => { mpJoins++; }
		});
		await start({
			'r/room/__data': room.__dataStream,
			'r/mp/__data': mp.__dataStream
		});

		const refused = await connect(guest);
		expect((await subscribeStream(refused, 'open/lobby')).ok).toBe(true);
		expect(await subscribeStream(refused, 'r/room/__data', { args: ['a1'], attach: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(refused, 'r/mp/__data', { args: ['m1'], attach: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(order).toEqual(['guard', 'scoped:a1']);
		expect(roomJoins).toBe(0);
		expect(mpJoins).toBe(0);
		expect(subscribed).toEqual(['lobby']);

		// Admitted admin runs each predicate once.
		order.length = 0;
		roomPredCalls = 0;
		mpPredCalls = 0;
		const allowed = await connect(admin);
		expect(await subscribeStream(allowed, 'r/room/__data', { args: ['a1'] })).toMatchObject({ ok: true, data: [{ id: 'a1' }] });
		expect(await subscribeStream(allowed, 'r/mp/__data', { args: ['m1'] })).toMatchObject({ ok: true, data: [{ id: 'm1' }] });
		expect(order).toEqual(['guard', 'scoped:a1']);
		expect(roomPredCalls).toBe(1);
		expect(mpPredCalls).toBe(1);
		expect(roomJoins).toBe(1);
		expect(mpJoins).toBe(1);
	});

	it('gates live.scoped around live.flag and single/windowed live.aggregate before wire subscribe', async () => {
		let flagPredCalls = 0;
		const flag = api.live.scoped((ctx) => { flagPredCalls++; return isAdmin(ctx); }, api.live.flag('flag-scoped-' + nextId++, false, { replay: false }));
		expect(flag.get()).toBe(false);

		const singleAgg = api.live.scoped(isAdmin, api.live.aggregate(
			'agg-src-single',
			{ total: { init: () => 0, reduce: (n) => n + 1 } },
			{ topic: 'agg-out-single' }
		));
		const windowedAgg = api.live.scoped(isAdmin, api.live.aggregate(
			'agg-src-win',
			{ total: { init: () => 0, reduce: (n) => n + 1 } },
			{ topic: 'agg-out-win', windows: { all: { type: 'lifetime' } } }
		));

		api.__registerAggregate('m/agg-single', singleAgg);
		api.__registerAggregate('m/agg-win', windowedAgg);
		await start({
			'm/flag': flag,
			'm/agg-single': singleAgg,
			'm/agg-win/__window/all': windowedAgg.__windowStreams.all
		});
		api._activateDerived(server.platform);

		const refused = await connect(guest);
		expect((await subscribeStream(refused, 'open/lobby')).ok).toBe(true);
		expect(await subscribeStream(refused, 'm/flag')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(refused, 'm/agg-single')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(refused, 'm/agg-win/__window/all')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(subscribed).toEqual(['lobby']);

		const allowed = await connect(admin);
		flagPredCalls = 0;
		expect(await subscribeStream(allowed, 'm/flag')).toMatchObject({ ok: true, data: false });
		expect(flagPredCalls).toBe(1);
		expect(await subscribeStream(allowed, 'm/agg-single')).toMatchObject({ ok: true, data: { total: 0 } });
		expect(await subscribeStream(allowed, 'm/agg-win/__window/all')).toMatchObject({ ok: true, data: { total: 0 } });

		server.platform.publish('agg-src-single', 'created', { id: 1 });
		server.platform.publish('agg-src-win', 'created', { id: 1 });
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === 'agg-out-single' && f.data?.total === 1)).toBe(true));
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === 'agg-out-win:all' && f.data?.total === 1)).toBe(true));
		expect(await deliveredAfterPublish(refused, 'agg-out-single', 'S-agg-single')).toBe(false);
		expect(await deliveredAfterPublish(refused, 'agg-out-win:all', 'S-agg-win')).toBe(false);
	});

	it('refuses buried live.scoped and nested streams at declaration in live.derived and live.room', () => {
		const fn = async () => [];
		expect(() => api.live.derived(['src'], api.live.validated(permissive, api.live.scoped(isAdmin, fn))))
			.toThrow(/REALTIME-ERR-SCOPED-BELOW-WRAPPER/);
		expect(() => api.live.derived(['src'], api.live.stream('inner-d', fn)))
			.toThrow(/A realtime declaration cannot be used as a loader \(live\.derived\(\)\).*REALTIME-ERR-NESTED-STREAM-LOADER/);
		expect(() => api.live.derived(['src'], api.live.room({ topic: () => 'r-in-d', init: fn })))
			.toThrow(/REALTIME-ERR-NESTED-STREAM-LOADER/);
		expect(() => api.live.room({ topic: () => 'r', init: api.live.rateLimit({ points: 5, window: 60000 }, api.live.scoped(isAdmin, fn)) }))
			.toThrow(/REALTIME-ERR-SCOPED-BELOW-WRAPPER/);
		expect(() => api.live.room({ topic: () => 'r', init: api.live.stream('inner-r', fn) }))
			.toThrow(/A realtime declaration cannot be used as a loader \(live\.room\(\)\).*REALTIME-ERR-NESTED-STREAM-LOADER/);
		expect(() => api.live.multiplayer({ topic: () => 'r', init: api.live.stream('inner-mp', fn) }))
			.toThrow(/REALTIME-ERR-NESTED-STREAM-LOADER/);
		expect(() => api.live.room({ topic: () => 'r', init: api.live.room({ topic: () => 'r-in-r', init: fn }) }))
			.toThrow(/REALTIME-ERR-NESTED-STREAM-LOADER/);
		// live.breaker refuses wrapping a derived stream or room data stream with scoped loader.
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, api.live.derived(['src'], api.live.scoped(isAdmin, fn))))
			.toThrow(/REALTIME-ERR-BREAKER-AROUND-SCOPED/);
		expect(() => api.live.breaker({ breaker: { isOpen: () => false } }, api.live.room({ topic: () => 'r-brk', init: api.live.scoped(isAdmin, fn) }).__dataStream))
			.toThrow(/REALTIME-ERR-BREAKER-AROUND-SCOPED/);
	});

	it('supports outer live.scoped around static and dynamic live.derived and re-checks dynamic recompute after revocation', async () => {
		let staticVal = 1;
		let staticPredCalls = 0;
		const outerStatic = api.live.scoped((ctx) => { staticPredCalls++; return isAdmin(ctx); }, api.live.derived(['outer-s'], async () => ({ v: staticVal })));

		let dynVal = 10;
		let allowAdmin = true;
		let dynPredCalls = 0;
		const outerDyn = api.live.scoped(
			(ctx, key) => { dynPredCalls++; return allowAdmin && isAdmin(ctx) && key === 'vip'; },
			api.live.derived((key) => ['outer-d:' + key], async (_ctx, key) => ({ key, v: dynVal }))
		);

		let innerDynVal = 100;
		let allowInner = true;
		const innerDyn = api.live.derived(
			(key) => ['inner-d:' + key],
			api.live.scoped((ctx) => allowInner && isAdmin(ctx), async (_ctx, key) => ({ key, v: innerDynVal }))
		);

		api.__registerDerived('m/outer-static', outerStatic);
		api.__registerDerived('m/outer-dyn', outerDyn);
		api.__registerDerived('m/inner-dyn-rev', innerDyn);
		await start({ 'm/outer-static': outerStatic, 'm/outer-dyn': outerDyn, 'm/inner-dyn-rev': innerDyn });
		api._activateDerived(server.platform);

		const refused = await connect(guest);
		expect(await subscribeStream(refused, 'm/outer-static', { attach: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(refused, 'm/outer-dyn', { args: ['vip'], attach: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(subscribed).toEqual([]);

		const allowed = await connect(admin);
		staticPredCalls = 0;
		expect(await subscribeStream(allowed, 'm/outer-static')).toMatchObject({ ok: true, data: { v: 1 } });
		expect(staticPredCalls).toBe(1);
		staticVal = 2;
		server.platform.publish('outer-s', 'updated', {});
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === 'm/outer-static' && f.data?.v === 2)).toBe(true));

		dynPredCalls = 0;
		const outerReply = await subscribeStream(allowed, 'm/outer-dyn', { args: ['vip'] });
		expect(outerReply).toMatchObject({ ok: true, data: { key: 'vip', v: 10 } });
		expect(dynPredCalls).toBe(1);

		const innerReply = await subscribeStream(allowed, 'm/inner-dyn-rev', { args: ['vip'] });
		expect(innerReply).toMatchObject({ ok: true, data: { key: 'vip', v: 100 } });
		dynVal = 11;
		innerDynVal = 101;
		server.platform.publish('outer-d:vip', 'updated', {});
		server.platform.publish('inner-d:vip', 'updated', {});
		await vi.waitFor(() => {
			expect(allowed.frames).toContainEqual(expect.objectContaining({ topic: outerReply.topic, data: { key: 'vip', v: 11 } }));
			expect(allowed.frames).toContainEqual(expect.objectContaining({ topic: innerReply.topic, data: { key: 'vip', v: 101 } }));
		});

		// Revoke access before source publishes: neither outer nor inner dynamic derived publishes revoked data.
		allowAdmin = false;
		allowInner = false;
		dynVal = 999;
		innerDynVal = 999;
		const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			server.platform.publish('outer-d:vip', 'updated', {});
			server.platform.publish('inner-d:vip', 'updated', {});
			await vi.waitFor(() => {
				const messages = errors.mock.calls.map(([message]) => String(message));
				for (const topic of [outerReply.topic, innerReply.topic]) {
					expect(messages.some((message) => message.includes('reactive.derived.failed') && message.includes(topic))).toBe(true);
				}
			});
		} finally {
			errors.mockRestore();
		}
		expect(allowed.frames.some((f) => f.topic === outerReply.topic && f.data?.v === 999)).toBe(false);
		expect(allowed.frames.some((f) => f.topic === innerReply.topic && f.data?.v === 999)).toBe(false);
	});

	it('uses room guard for supplemental subscriptions, actions and cursor sends', async () => {
		const make = (name, guard) => api.live.multiplayer({
			topic: () => name,
			topicArgs: 0,
			init: api.live.scoped(isAdmin, async () => []),
			guard,
			cursors: true,
			actions: { inspect: async () => 'ok' }
		});
		const open = make('open-board');
		const guarded = make('guarded-board', (ctx) => {
			if (!isAdmin(ctx)) throw new api.LiveError('FORBIDDEN', 'Membership required');
		});
		await start({
			'r/open/__data': open.__dataStream,
			'r/open/__cursors': open.__cursorStream,
			'r/open/inspect': open.__actions.inspect,
			'r/open/__cursor/move': open.__cursorMove,
			'r/private/__cursors': guarded.__cursorStream,
			'r/private/inspect': guarded.__actions.inspect,
			'r/private/__cursor/move': guarded.__cursorMove
		});
		const observer = await connect(admin);
		const viewer = await connect(guest);
		expect(await subscribeStream(viewer, 'r/open/__data')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(viewer, 'r/open/__cursors')).toMatchObject({ ok: true });
		expect(await request(viewer, 'r/open/inspect')).toMatchObject({ ok: true, data: 'ok' });
		expect(await subscribeStream(observer, 'r/open/__cursors')).toMatchObject({ ok: true });
		expect(await request(viewer, 'r/open/__cursor/move', { args: [{ x: 7 }] })).toMatchObject({ ok: true });
		await vi.waitFor(() => expect(observer.frames).toContainEqual(expect.objectContaining({ topic: 'open-board:cursors', event: 'update' })));

		expect(await subscribeStream(viewer, 'r/private/__cursors')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await request(viewer, 'r/private/inspect')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await request(viewer, 'r/private/__cursor/move', { args: [{ x: 8 }] })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(await subscribeStream(observer, 'r/private/__cursors')).toMatchObject({ ok: true });
		expect(await request(observer, 'r/private/__cursor/move', { args: [{ x: 9 }] })).toMatchObject({ ok: true });
		await vi.waitFor(() => expect(observer.frames).toContainEqual(expect.objectContaining({ topic: 'guarded-board:cursors', event: 'update' })));
		expect(observer.frames.filter((frame) => frame.topic === 'guarded-board:cursors' && frame.event === 'update')).toHaveLength(1);
	});

	it('leaves presence, owner, and rooms enumeration untouched when live.room({ init: live.scoped(...) }) refuses, and gates flag replay and nested windowed aggregates', async () => {
		const room = api.live.room({
			topic: (_ctx, id) => 'full-room:' + id,
			init: api.live.scoped(isAdmin, async (_ctx, id) => [{ id }]),
			presence: (ctx) => ({ name: ctx.user?.id }),
			owner: true,
			enumerable: true
		});

		const flagTopic = 'flag-replayed-' + nextId++;
		const replayReads = [];
		const replay = {
			async seq(topic) {
				if (topic === flagTopic) { replayReads.push('seq'); return 1; }
				return 0;
			},
			async since(topic, after) {
				if (topic !== flagTopic) return [];
				replayReads.push(['since', topic, after]);
				return [{ seq: 1, event: 'set', data: 'S-flag-replayed' }];
			},
			publish() {}
		};
		const flag = api.live.scoped(isAdmin, api.live.flag(flagTopic, 'default'));

		const winOrder = [];
		let singlePredCalls = 0;
		let winPredCalls = 0;
		const singleAgg = api.live.scoped((ctx) => { singlePredCalls++; return isAdmin(ctx); }, api.live.aggregate(
			'agg-src-s2',
			{ total: { init: () => 0, reduce: (n) => n + 1 } },
			{ topic: 'agg-out-s2' }
		));
		const nestedWinAgg = api.live.scoped(
			(ctx) => { winOrder.push('outer'); winPredCalls++; return ctx.user?.id !== 'blocked'; },
			api.live.scoped(
				(ctx) => { winOrder.push('inner'); return isAdmin(ctx); },
				api.live.aggregate('agg-src-w2', { total: { init: () => 0, reduce: (n) => n + 1 } }, { topic: 'agg-out-w2', windows: { all: { type: 'lifetime' } } })
			)
		);

		api.__registerAggregate('m/agg-s2', singleAgg);
		api.__registerAggregate('m/agg-w2', nestedWinAgg);
		await start({
			'r/full/__data': room.__dataStream,
			'r/full/__presence': room.__presenceStream,
			'r/full/__owner': room.__ownerStream,
			'r/full/__rooms': room.__roomsStream,
			'm/flag-replay': flag,
			'm/agg-s2': singleAgg,
			'm/agg-w2/__window/all': nestedWinAgg.__windowStreams.all
		}, { replay });
		api._activateDerived(server.platform);

		const observer = await connect(admin);
		expect(await subscribeStream(observer, 'r/full/__rooms')).toMatchObject({ ok: true, data: [] });
		const refused = await connect(guest);
		expect(await subscribeStream(refused, 'r/full/__data', { args: ['r1'], attach: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(subscribed).not.toContain('full-room:r1');
		// Presence, owner, and rooms enumeration remain empty after the refused join.
		expect(await subscribeStream(observer, 'r/full/__presence', { args: ['r1'] })).toMatchObject({ ok: true, data: [] });
		expect(await subscribeStream(observer, 'r/full/__owner', { args: ['r1'] })).toMatchObject({ ok: true, data: { key: null, reason: null } });
		expect(observer.frames.filter((f) => f.topic === room.__roomsStream.__streamTopic)).toEqual([]);

		// Flag with default replay refuses before reading platform.replay.since.
		expect(await subscribeStream(refused, 'm/flag-replay', { attach: true })).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(replayReads).toEqual([]);
		expect(await subscribeStream(observer, 'm/flag-replay')).toMatchObject({ ok: true, replay: true, seq: 1, data: [{ seq: 1, event: 'set', data: 'S-flag-replayed' }] });
		expect(replayReads.length).toBeGreaterThan(0);

		// Single-state and nested windowed aggregates check UNAUTHENTICATED, attach, outer->inner order, and single pred evaluation.
		const stranger = await connect(anonymous);
		expect(await subscribeStream(stranger, 'm/agg-s2', { attach: true })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(await subscribeStream(stranger, 'm/agg-w2/__window/all', { attach: true })).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
		expect(stranger.rpcFrames.some((f) => f.data?.attach === true)).toBe(false);

		winOrder.length = 0;
		expect(await subscribeStream(await connect({ id: 'blocked', role: 'admin' }), 'm/agg-w2/__window/all')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		expect(winOrder).toEqual(['outer']);

		singlePredCalls = 0;
		winPredCalls = 0;
		winOrder.length = 0;
		expect(await subscribeStream(observer, 'm/agg-s2')).toMatchObject({ ok: true, data: { total: 0 } });
		expect(await subscribeStream(observer, 'm/agg-w2/__window/all')).toMatchObject({ ok: true, data: { total: 0 } });
		expect(singlePredCalls).toBe(1);
		expect(winPredCalls).toBe(1);
		expect(winOrder).toEqual(['outer', 'inner']);
		server.platform.publish('agg-src-w2', 'created', { id: 1 });
		await vi.waitFor(() => expect(observer.frames.some((f) => f.topic === 'agg-out-w2:all' && f.data?.total === 1)).toBe(true));
	});
});

describe('pre-filter subscribe ordering: authorization before live.gate and pure dynamic derived topic resolution', () => {
	it('runs authorization before live.gate on both WS subscribe and .load() so refused callers never see gated: true', async () => {
		let gateCalls = 0;
		let predCalls = 0;
		let gateOpen = false;
		const order = [];
		const scopedOuter = api.live.scoped(
			(ctx) => { predCalls++; order.push('scoped'); return isAdmin(ctx); },
			api.live.gate((_ctx) => { gateCalls++; order.push('gate'); return gateOpen; }, api.live.stream('sg-outer', async () => [{ id: 1 }]))
		);
		const gateOuter = api.live.gate(
			(_ctx) => { gateCalls++; order.push('gate'); return gateOpen; },
			api.live.scoped((ctx) => { predCalls++; order.push('scoped'); return isAdmin(ctx); }, api.live.stream('sg-inner', async () => [{ id: 2 }]))
		);
		const accessInner = api.live.gate(
			(_ctx) => { gateCalls++; order.push('gate'); return gateOpen; },
			api.live.stream('sg-access', async () => [{ id: 3 }], { access: (ctx) => { order.push('access'); return isAdmin(ctx); } })
		);
		await start({ 'm/sg-outer': scopedOuter, 'm/sg-inner': gateOuter, 'm/sg-access': accessInner });

		const refused = await connect(guest);
		const stranger = await connect(anonymous);
		for (const rpc of ['m/sg-outer', 'm/sg-inner', 'm/sg-access']) {
			expect(await subscribeStream(refused, rpc)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
			expect(await subscribeStream(stranger, rpc)).toMatchObject({ ok: false, code: 'UNAUTHENTICATED' });
			await expect(api.__directCall(rpc, [], server.platform, { user: guest })).rejects.toMatchObject({ code: 'FORBIDDEN' });
		}
		expect(gateCalls).toBe(0);
		expect(subscribed).toEqual([]);

		// Admitted admin runs authorization then gate; when closed, receives gated: true (WS) / null (.load()),
		// and the unused admission does not leak to a later direct call.
		const allowed = await connect(admin);
		order.length = 0;
		expect(await subscribeStream(allowed, 'm/sg-outer')).toMatchObject({ ok: true, data: null, gated: true });
		expect(order).toEqual(['scoped', 'gate']);
		order.length = 0;
		expect(await api.__directCall('m/sg-outer', [], server.platform, { user: admin })).toBeNull();
		expect(order).toEqual(['scoped', 'gate']);
		expect(subscribed).toEqual([]);

		// When the gate opens, admin subscribes cleanly and predicate runs once.
		gateOpen = true;
		predCalls = 0;
		expect(await subscribeStream(allowed, 'm/sg-outer')).toMatchObject({ ok: true, topic: 'sg-outer', data: [{ id: 1 }] });
		expect(predCalls).toBe(1);
	});

	it('uses admitted stream arguments for dynamic recompute without keeping a separate topic history', async () => {
		let val = 1;
		const derived = api.live.derived(
			(roomId) => ['pure-src:' + roomId],
			api.live.scoped((ctx) => isAdmin(ctx), async (_ctx, roomId) => ({ roomId, val }))
		);
		api.__registerDerived('m/pure-dyn', derived);
		await start({ 'm/pure-dyn': derived });
		api._activateDerived(server.platform);

		const allowed = await connect(admin);
		const okReply = await subscribeStream(allowed, 'm/pure-dyn', { args: ['vip'] });
		expect(okReply).toMatchObject({ ok: true, data: { roomId: 'vip', val: 1 } });
		expect(derived).not.toHaveProperty('__derivedTopicArgs');

		const refused = await connect(guest);
		expect(await subscribeStream(refused, 'm/pure-dyn', { args: ['planning'] })).toMatchObject({ ok: false, code: 'FORBIDDEN' });

		const origSub = server.platform.subscribe;
		server.platform.subscribe = function (ws, topic) {
			if (ws.getUserData()?.blockAdapter) return 'FORBIDDEN';
			return origSub.apply(this, arguments);
		};
		const adapterRefused = await connect({ id: 'alice-2', role: 'admin', blockAdapter: true });
		expect(await subscribeStream(adapterRefused, 'm/pure-dyn', { args: ['meeting'] })).toMatchObject({ ok: false, code: 'FORBIDDEN' });

		val = 2;
		server.platform.publish('pure-src:vip', 'updated', { id: 1 });
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === okReply.topic && f.data?.val === 2)).toBe(true));
	});

	it('preserves first-joiner :owner and :presence self delivery on parallel batched room joins with sync/async scoped init and async guard', async () => {
		let topicCalls = 0;
		const makeRoom = (name, cfg) => api.live.room({
			topic: (_ctx, id) => { topicCalls++; return name + ':' + id; },
			presence: (ctx) => ({ name: ctx.user?.id }),
			owner: true,
			...cfg
		});
		const syncScopedRoom = makeRoom('batch-sync', {
			init: api.live.scoped(isAdmin, async (_ctx, id) => [{ id }])
		});
		const asyncScopedRoom = makeRoom('batch-async', {
			init: api.live.scoped(async (ctx) => { await new Promise((r) => setTimeout(r, 15)); return isAdmin(ctx); }, async (_ctx, id) => [{ id }])
		});
		const asyncGuardRoom = makeRoom('batch-guard', {
			guard: async (ctx) => { await new Promise((r) => setTimeout(r, 15)); if (!isAdmin(ctx)) throw new api.LiveError('FORBIDDEN', 'Denied'); },
			init: async (_ctx, id) => [{ id }]
		});

		await start({
			'b/sync/__data': syncScopedRoom.__dataStream,
			'b/sync/__presence': syncScopedRoom.__presenceStream,
			'b/sync/__owner': syncScopedRoom.__ownerStream,
			'b/async/__data': asyncScopedRoom.__dataStream,
			'b/async/__presence': asyncScopedRoom.__presenceStream,
			'b/async/__owner': asyncScopedRoom.__ownerStream,
			'b/guard/__data': asyncGuardRoom.__dataStream,
			'b/guard/__presence': asyncGuardRoom.__presenceStream,
			'b/guard/__owner': asyncGuardRoom.__ownerStream
		});

		const joinBatch = (client, prefix, roomId) => requestBatch(client, [
			{ rpc: prefix + '/__data', id: 'd', args: [roomId], stream: true },
			{ rpc: prefix + '/__presence', id: 'p', args: [roomId], stream: true },
			{ rpc: prefix + '/__owner', id: 'o', args: [roomId], stream: true }
		]);

		// Denied batch on asyncGuardRoom never hangs and never calls topicFn for refused items.
		const refused = await connect(guest);
		topicCalls = 0;
		const deniedBatch = await joinBatch(refused, 'b/guard', 'r-denied');
		expect(deniedBatch.every((r) => r.ok === false && r.code === 'FORBIDDEN')).toBe(true);
		expect(topicCalls).toBe(0);

		// Denied __data on syncScopedRoom does not hang paired :presence/:owner items.
		const deniedSync = await joinBatch(refused, 'b/sync', 'r-denied-sync');
		expect(deniedSync[0]).toMatchObject({ id: 'd', ok: false, code: 'FORBIDDEN' });
		expect(deniedSync[1]).toMatchObject({ id: 'p', ok: true, data: [] });
		expect(deniedSync[2]).toMatchObject({ id: 'o', ok: true, data: { key: null, reason: null } });

		// Admitted first joiner receives self in :presence AND claimed owner in :owner across all three shapes.
		for (const [prefix, roomId] of [['b/sync', 'r1'], ['b/async', 'r2'], ['b/guard', 'r3']]) {
			const joiner = await connect(admin);
			const [dataReply, presReply, ownerReply] = await joinBatch(joiner, prefix, roomId);
			expect(dataReply, prefix + ' data').toMatchObject({ id: 'd', ok: true, data: [{ id: roomId }] });
			expect(presReply, prefix + ' presence').toMatchObject({ id: 'p', ok: true, data: [{ key: 'alice', data: { name: 'alice' } }] });
			expect(ownerReply, prefix + ' owner').toMatchObject({ id: 'o', ok: true, data: { key: 'alice', reason: 'claimed' } });
		}
	});

	it('recomputes wrapped dynamic streams, supports .load(), and cleans up gated admissions on the same ctx', async () => {
		let val = 1;
		const scopedDyn = api.live.scoped(
			(ctx) => isAdmin(ctx),
			api.live.derived((id) => ['wrap-src:' + id], async (_ctx, id) => ({ id, val }))
		);
		const gatedDyn = api.live.gate(
			() => true,
			api.live.derived((id) => ['gwrap-src:' + id], async (_ctx, id) => ({ id, val }))
		);
		let predCalls = 0;
		let capturedCtx = null;
		const gatedScoped = api.live.scoped(
			(ctx) => { predCalls++; capturedCtx = ctx; return isAdmin(ctx); },
			api.live.gate(() => false, api.live.stream('same-ctx-gate', async () => [{ id: 1 }]))
		);

		api.__registerDerived('m/scoped-dyn-pure', scopedDyn);
		api.__registerDerived('m/gated-dyn-pure', gatedDyn);
		await start({ 'm/scoped-dyn-pure': scopedDyn, 'm/gated-dyn-pure': gatedDyn, 'm/same-ctx-gate': gatedScoped });
		api._activateDerived(server.platform);

		const allowed = await connect(admin);
		const r1 = await subscribeStream(allowed, 'm/scoped-dyn-pure', { args: ['x1'] });
		const r2 = await subscribeStream(allowed, 'm/gated-dyn-pure', { args: ['x2'] });
		expect(r1).toMatchObject({ ok: true, data: { id: 'x1', val: 1 } });
		expect(r2).toMatchObject({ ok: true, data: { id: 'x2', val: 1 } });
		expect(await api.__directCall('m/scoped-dyn-pure', ['x3'], server.platform, { user: admin })).toEqual({ id: 'x3', val: 1 });
		expect(scopedDyn).not.toHaveProperty('__derivedTopicArgs');
		expect(gatedDyn).not.toHaveProperty('__derivedTopicArgs');

		val = 2;
		server.platform.publish('wrap-src:x1', 'updated', {});
		server.platform.publish('gwrap-src:x2', 'updated', {});
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === r1.topic && f.data?.val === 2)).toBe(true));
		await vi.waitFor(() => expect(allowed.frames.some((f) => f.topic === r2.topic && f.data?.val === 2)).toBe(true));

		// Same-ctx admission cleanup after gated exit on WS and .load(): a direct call on capturedCtx re-runs pred.
		predCalls = 0;
		expect(await subscribeStream(allowed, 'm/same-ctx-gate')).toMatchObject({ ok: true, data: null, gated: true });
		expect(predCalls).toBe(1);
		expect(await gatedScoped(capturedCtx)).toEqual([{ id: 1 }]);
		expect(predCalls).toBe(2);

		predCalls = 0;
		expect(await api.__directCall('m/same-ctx-gate', [], server.platform, { user: admin })).toBeNull();
		expect(predCalls).toBe(1);
		expect(await gatedScoped(capturedCtx)).toEqual([{ id: 1 }]);
		expect(predCalls).toBe(2);
	});
});
