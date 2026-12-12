import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';

// The adapter capability decides which half of this file runs: an adapter
// with platform.authorizeDelivery enforces the policy natively, an adapter
// without it must refuse to start an app that opted in.
const probe = await createTestServer();
const NATIVE = typeof probe.platform.authorizeDelivery === 'function';
await probe.close();

const REFUSED = 1013;
let api, server, publisher;
const clients = [];
/** Authoritative state the policy reads on every delivery. */
let assigned;
let seen;

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	api.__register('scan/log', api.live.stream((_ctx, eventId) => 'scans:' + eventId, async (_ctx, eventId) => [{ id: 'seed-' + eventId }], { merge: 'crud', key: 'id' }));
	assigned = new Map();
	seen = [];
	// Refusals and shutdown log diagnostics by design.
	for (const method of ['warn', 'info', 'log', 'error']) vi.spyOn(console, method).mockImplementation(() => {});
});
afterEach(async () => {
	for (const client of clients.splice(0)) client.close();
	await publisher?.close();
	publisher = null;
	await server?.close();
	server = null;
	vi.restoreAllMocks();
});

/** @param {(ctx: any, delivery: any) => any} [authorize] @param {any} [options] */
async function start(authorize = policy, options, { init = true, open = true } = {}) {
	// The handler delegates to the current hooks, the way the dev server
	// runs a reloaded hooks.ws module for later events.
	let hooks = api.realtime({ authorizeDelivery: authorize, ...(options ? { deliveryAuthorizationOptions: options } : {}) });
	const ids = [];
	const sockets = new Map();
	server = await createTestServer({ handler: {
		...(init ? { init: (ctx) => hooks.init(ctx) } : {}),
		message: (ws, ctx) => hooks.message(ws, ctx),
		close: (ws, ctx) => hooks.close(ws, ctx),
		unsubscribe: (ws, topic, ctx) => hooks.unsubscribe(ws, topic, ctx),
		open(ws, ctx) {
			const id = ids.shift();
			ws.getUserData().id = id;
			sockets.set(id, ws);
			if (open) return hooks.open?.(ws, ctx);
		}
	} });
	return {
		sockets,
		/** @param {any} next */
		reload(next) { hooks = next; },
		/** @param {string} id */
		async connect(id) {
			const prev = sockets.get(id);
			ids.push(id);
			const ws = new WebSocket(server.wsUrl);
			const client = { ws, frames: [], closeCode: null };
			clients.push(ws);
			const opened = new Promise((resolve, reject) => {
				ws.addEventListener('open', resolve, { once: true });
				ws.addEventListener('error', reject, { once: true });
			});
			ws.addEventListener('message', (event) => { if (typeof event.data === 'string') client.frames.push(JSON.parse(event.data)); });
			ws.addEventListener('close', (event) => { client.closeCode = event.code; });
			await opened;
			await vi.waitFor(() => expect(sockets.get(id)).toBeDefined());
			if (prev !== undefined) await vi.waitFor(() => expect(sockets.get(id)).not.toBe(prev));
			return client;
		}
	};
}

/** Stream access is current only while the scanner is assigned to the event. */
function policy(ctx, delivery) {
	seen.push({ user: ctx.user.id, ...delivery });
	if (delivery.kind === 'request') return assigned.has(ctx.user.id);
	if (delivery.rpc === 'scan/log') return assigned.get(ctx.user.id)?.has(delivery.args[0]) === true;
	return false;
}
const grant = (user, eventId) => { if (!assigned.has(user)) assigned.set(user, new Set()); assigned.get(user).add(eventId); };
const revoke = (user) => assigned.delete(user);
const has = (client, nonce) => client.frames.some((frame) => JSON.stringify(frame).includes(nonce));
/** @param {any} client @param {string} eventId */
async function subscribeResponse(client, eventId) {
	const id = 's-' + eventId + '-' + clients.length;
	client.ws.send(JSON.stringify({ rpc: 'scan/log', id, args: [eventId], stream: true }));
	return await vi.waitFor(() => {
		const reply = client.frames.find((frame) => frame.topic === '__rpc' && frame.event === id && frame.data?.attach !== true);
		expect(reply).toBeDefined();
		return reply.data;
	});
}

/** @param {any} client @param {string} eventId */
async function subscribe(client, eventId) {
	const response = await subscribeResponse(client, eventId);
	expect(response, JSON.stringify(response)).toMatchObject({ ok: true });
}

describe('delivery authorization on any adapter', () => {
	it('installs from the first message when the app exports neither init nor open', async () => {
		const { connect } = await start(policy, undefined, { init: false, open: false });
		grant('victim', 'e8');
		const client = await connect('victim');
		client.ws.send(JSON.stringify({ rpc: 'scan/log', id: 'unguarded', args: ['e8'], stream: true }));
		if (!NATIVE) {
			await vi.waitFor(() => expect(client.closeCode).toBe(1011));
			expect(client.frames.some((frame) => frame.event === 'unguarded')).toBe(false);
			return;
		}
		await vi.waitFor(() => expect(client.frames.some((frame) => frame.event === 'unguarded' && frame.data?.ok === true)).toBe(true));
		expect(client.closeCode).toBeNull();
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('delivery-authorization.unguarded'));
		revoke('victim');
		server.platform.publish('scans:e8', 'created', { id: 'unguarded-after' });
		await vi.waitFor(() => expect(client.closeCode).toBe(REFUSED));
	});

	it('keeps the first policy when a later realtime() call configures none', async () => {
		const first = api.realtime({ authorizeDelivery: policy });
		api.realtime({});
		if (!NATIVE) {
			await expect(createTestServer({ handler: first })).rejects.toThrow('has no platform.authorizeDelivery');
			return;
		}
		server = await createTestServer({ handler: first });
		expect(() => server.platform.authorizeDelivery(() => true)).toThrow();
	});
});

describe.skipIf(NATIVE)('delivery authorization with an adapter that lacks platform.authorizeDelivery', () => {
	it('refuses to start an app that configured a delivery policy', async () => {
		const hooks = api.realtime({ authorizeDelivery: () => true });
		await expect(createTestServer({ handler: hooks })).rejects.toThrow('has no platform.authorizeDelivery');
	});
	it('closes every connection with 1011 when the app exports no init hook', async () => {
		const { connect } = await start(policy, undefined, { init: false });
		const client = await connect('victim');
		client.ws.send(JSON.stringify({ rpc: 'scan/log', id: 'never', args: ['e1'], stream: true }));
		await vi.waitFor(() => expect(client.closeCode).toBe(1011));
		expect(client.frames.some((frame) => frame.event === 'never')).toBe(false);
		expect(console.error).toHaveBeenCalledWith(expect.stringContaining('delivery-authorization.unavailable'));
	});
	it('starts an app without a delivery policy unchanged', async () => {
		server = await createTestServer({ handler: api.realtime({}) });
		expect(server.platform.authorizeDelivery).toBeUndefined();
	});
});

describe.skipIf(!NATIVE)('delivery authorization on the adapter policy (requires platform.authorizeDelivery)', () => {
	it('stops live frames to a revoked scanner and keeps an assigned scanner', async () => {
		const { connect } = await start();
		grant('victim', 'e1'); grant('control', 'e1');
		const victim = await connect('victim');
		const control = await connect('control');
		await subscribe(victim, 'e1');
		await subscribe(control, 'e1');
		server.platform.publish('scans:e1', 'created', { id: 'before' });
		await vi.waitFor(() => { expect(has(victim, 'before')).toBe(true); expect(has(control, 'before')).toBe(true); });
		expect(seen.find((d) => d.user === 'victim' && d.kind === 'message' && d.topic === 'scans:e1'))
			.toMatchObject({ rpc: 'scan/log', args: ['e1'], event: 'created', binary: false });
		revoke('victim');
		server.platform.publish('scans:e1', 'created', { id: 'after' });
		await vi.waitFor(() => expect(has(control, 'after')).toBe(true));
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'after')).toBe(false);
	});

	it.each([
		{ change: 'assignment removal', committed: { eventId: null } },
		{ change: 'role demotion', committed: { role: 'viewer' } },
		{ change: 'session revocation', committed: { revoked: true } }
	])('checks relayed delivery and reconnect after $change', async ({ committed }) => {
		const eventId = 'event';
		const topic = 'scans:' + eventId;
		const revokedSession = 'scanner-session';
		const controlSession = 'control-session';
		const sessions = new Map([
			[revokedSession, { id: 'scanner', role: 'scanner', eventId, revoked: false }],
			[controlSession, { id: 'control', role: 'scanner', eventId, revoked: false }]
		]);
		const findSession = async (sessionId) => sessions.get(sessionId);
		const mayReadScans = async (ctx, event) => {
			const session = await findSession(ctx.user.sessionId);
			return session?.revoked === false && session.role === 'scanner' && session.eventId === event;
		};
		api.__register('scan/log', api.live.stream(
			(_ctx, event) => 'scans:' + event,
			async (_ctx, event) => [{ id: 'seed-' + event }],
			{ access: mayReadScans }
		));
		const hooks = api.realtime({
			async authorizeDelivery(ctx, delivery) {
				return delivery.rpc === 'scan/log' && await mayReadScans(ctx, delivery.args[0]);
			}
		});
		server = await createTestServer({ handler: {
			...hooks,
			async upgrade(req) {
				const sessionId = new URL(req.url, 'http://localhost').searchParams.get('session');
				const session = await findSession(sessionId);
				return session && !session.revoked ? { id: session.id, sessionId } : false;
			}
		} });
		const receiver = server.platform;
		// Forward ordinary adapter publishes to a separate native listener.
		publisher = await createTestServer({ __onPublish: (frame) => queueMicrotask(() => receiver.__relayReceive(frame)) });
		function connect(sessionId) {
			const url = new URL(server.wsUrl);
			url.searchParams.set('session', sessionId);
			const ws = new WebSocket(url);
			clients.push(ws);
			const client = { ws, frames: [], opened: false, failed: false, closeCode: null };
			ws.addEventListener('open', () => { client.opened = true; });
			ws.addEventListener('message', ({ data }) => client.frames.push(JSON.parse(data)));
			ws.addEventListener('error', () => { if (!client.opened) client.failed = true; });
			ws.addEventListener('close', ({ code }) => { client.closeCode = code; });
			return client;
		}
		function publish(id) { publisher.platform.publish(topic, 'created', { id }); }
		function received(client, id) {
			return client.frames.some((frame) => frame.topic === topic && frame.event === 'created' && frame.data?.id === id);
		}

		const scanner = connect(revokedSession);
		const control = connect(controlSession);
		await vi.waitFor(() => expect(scanner.opened && control.opened).toBe(true));
		await subscribe(scanner, eventId);
		await subscribe(control, eventId);
		publish('before-commit');
		await vi.waitFor(() => {
			expect(received(scanner, 'before-commit')).toBe(true);
			expect(received(control, 'before-commit')).toBe(true);
		});

		sessions.set(revokedSession, { ...sessions.get(revokedSession), ...committed });
		publish('after-commit');
		await vi.waitFor(() => {
			expect(scanner.closeCode).toBe(REFUSED);
			expect(received(control, 'after-commit')).toBe(true);
		});
		expect(received(scanner, 'after-commit')).toBe(false);

		const reconnect = connect(revokedSession);
		if (committed.revoked) {
			// A refused handshake fires error, then close with 1006. Node 22.23.2's
			// WebSocket fires only the error, so the refusal is the failed connect.
			await vi.waitFor(() => expect(reconnect.failed).toBe(true));
			expect(reconnect.opened).toBe(false);
			if (reconnect.closeCode !== null) expect(reconnect.closeCode).toBe(1006);
		} else {
			await vi.waitFor(() => expect(reconnect.opened).toBe(true));
			expect(await subscribeResponse(reconnect, eventId)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
		}
		publish('after-reconnect');
		await vi.waitFor(() => expect(received(control, 'after-reconnect')).toBe(true));
		expect(has(reconnect, 'seed-' + eventId)).toBe(false);
		expect(received(reconnect, 'after-reconnect')).toBe(false);
		expect(control.closeCode).toBeNull();
	});

	it('checks the initial stream snapshot against current access', async () => {
		const { connect } = await start();
		const victim = await connect('victim');
		victim.ws.send(JSON.stringify({ rpc: 'scan/log', id: 'snap', args: ['e2'], stream: true }));
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'seed-e2')).toBe(false);
		expect(seen.find((d) => d.kind === 'snapshot')).toMatchObject({ topic: 'scans:e2', rpc: 'scan/log', args: ['e2'], event: null });
	});

	it('refuses replayed frames after revocation and attributes them to the admitting stream', async () => {
		const { connect, sockets } = await start();
		grant('victim', 'e3');
		const victim = await connect('victim');
		await subscribe(victim, 'e3');
		server.platform.send(sockets.get('victim'), '__replay:scans:e3', 'msg', { seq: 1, event: 'created', data: { id: 'replayed-before' } });
		await vi.waitFor(() => expect(has(victim, 'replayed-before')).toBe(true));
		expect(seen.find((d) => d.kind === 'replay')).toMatchObject({ topic: 'scans:e3', rpc: 'scan/log', args: ['e3'] });
		revoke('victim');
		server.platform.send(sockets.get('victim'), '__replay:scans:e3', 'msg', { seq: 2, event: 'created', data: { id: 'replayed-after' } });
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'replayed-after')).toBe(false);
	});

	it.each(['push', 'notify'])('decides live.%s by target topic even after a pending decision', async (method) => {
		const gate = Promise.withResolvers();
		const { connect } = await start((ctx, delivery) => {
			if (delivery.kind === 'message' && delivery.data?.id === 'held') return gate.promise;
			const allowed = policy(ctx, delivery);
			return allowed && (delivery.kind !== 'request' || delivery.topic === 'scans:open');
		});
		grant('scanner', 'open');
		grant('scanner', 'closed');
		const client = await connect('scanner');
		await subscribe(client, 'open');
		await subscribe(client, 'closed');
		client.ws.addEventListener('message', ({ data }) => {
			const frame = JSON.parse(data);
			if (frame.type === 'request') client.ws.send(JSON.stringify({ type: 'reply', ref: frame.ref, data: 'ok' }));
		});
		const send = (topic) => api.live[method]({ topic }, 'confirm', { step: topic });
		const requests = () => seen.filter((d) => d.kind === 'request');
		server.platform.publish('scans:open', 'created', { id: 'held' });
		const pending = send('scans:open');
		expect(requests()).toHaveLength(0);
		gate.resolve(true);
		await vi.waitFor(() => expect(client.frames.some((f) => f.type === 'request' && f.data.step === 'scans:open')).toBe(true));
		if (method === 'push') expect(await pending).toMatchObject({ replies: ['ok'], delivered: 1 });
		const refused = send('scans:closed');
		await vi.waitFor(() => expect(client.closeCode).toBe(REFUSED));
		if (method === 'push') expect(await refused).toMatchObject({ count: 1, delivered: 0 });
		expect(client.frames.filter((f) => f.type === 'request')).toHaveLength(1);
		expect(requests().map(({ topic, event }) => [topic, event])).toEqual([['scans:open', 'confirm'], ['scans:closed', 'confirm']]);
	});

	it('decides server requests without a topic and refuses them after revocation', async () => {
		const { connect, sockets } = await start();
		grant('victim', 'e4');
		const victim = await connect('victim');
		const first = server.platform.request(sockets.get('victim'), 'confirm', { step: 'request-before' }, { timeoutMs: 200 });
		await vi.waitFor(() => expect(victim.frames.some((frame) => frame.type === 'request' && frame.data?.step === 'request-before')).toBe(true));
		await expect(first).rejects.toThrow();
		expect(victim.closeCode).toBeNull();
		expect(seen.find((d) => d.kind === 'request')).toMatchObject({ topic: null, event: 'confirm', rpc: null, args: null });
		revoke('victim');
		const second = server.platform.request(sockets.get('victim'), 'confirm', { step: 'request-after' }, { timeoutMs: 2000 });
		await expect(second).rejects.toThrow(/never sent/);
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(victim.frames.some((frame) => frame.data?.step === 'request-after')).toBe(false);
	});

	it('re-decides frames queued behind a pending decision with the state current when they are decided', async () => {
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		let held = false;
		const { connect } = await start((ctx, delivery) => {
			if (ctx.user.id === 'victim' && delivery.kind === 'message' && delivery.data?.id === 'held' && !held) {
				held = true;
				const decision = policy(ctx, delivery);
				return gate.then(() => decision);
			}
			return policy(ctx, delivery);
		});
		grant('victim', 'e5'); grant('control', 'e5');
		const victim = await connect('victim');
		const control = await connect('control');
		await subscribe(victim, 'e5');
		await subscribe(control, 'e5');
		server.platform.publish('scans:e5', 'created', { id: 'held' });
		server.platform.publish('scans:e5', 'created', { id: 'queued' });
		await vi.waitFor(() => expect(has(control, 'queued')).toBe(true));
		expect(has(victim, 'held')).toBe(false);
		revoke('victim');
		release();
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'held')).toBe(true);
		expect(has(victim, 'queued')).toBe(false);
	});

	it('installs the policy on the first connection when the app exports no init hook', async () => {
		const { connect } = await start(policy, undefined, { init: false });
		grant('victim', 'e7'); grant('control', 'e7');
		const victim = await connect('victim');
		const control = await connect('control');
		await subscribe(victim, 'e7');
		await subscribe(control, 'e7');
		revoke('victim');
		server.platform.publish('scans:e7', 'created', { id: 'no-init-after' });
		await vi.waitFor(() => expect(has(control, 'no-init-after')).toBe(true));
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'no-init-after')).toBe(false);
	});

	it('keeps a frame held across an unsubscribe attributed to its stream', async () => {
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		let held = false;
		const { connect, sockets } = await start((ctx, delivery) => {
			if (ctx.user.id === 'victim' && delivery.kind === 'message' && delivery.data?.id === 'unsub-held' && !held) {
				held = true;
				const decision = policy(ctx, delivery);
				return gate.then(() => decision);
			}
			return policy(ctx, delivery);
		});
		grant('victim', 'e6');
		const victim = await connect('victim');
		await subscribe(victim, 'e6');
		server.platform.publish('scans:e6', 'created', { id: 'unsub-held' });
		server.platform.publish('scans:e6', 'created', { id: 'unsub-queued' });
		victim.ws.send(JSON.stringify({ type: 'unsubscribe', topic: 'scans:e6' }));
		await vi.waitFor(() => expect(sockets.get('victim').isSubscribed('scans:e6')).toBe(false));
		release();
		await vi.waitFor(() => expect(has(victim, 'unsub-queued')).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(victim.closeCode).toBeNull();
		expect(seen.find((d) => d.data?.id === 'unsub-queued')).toMatchObject({ rpc: 'scan/log', args: ['e6'] });
	});

	it('lets a later realtime() call replace the running policy, as a dev reload does', async () => {
		const { connect, reload } = await start(() => true);
		reload(api.realtime({ authorizeDelivery: policy }));
		grant('victim', 'e9');
		const victim = await connect('victim');
		await subscribe(victim, 'e9');
		revoke('victim');
		server.platform.publish('scans:e9', 'created', { id: 'reloaded-after' });
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'reloaded-after')).toBe(false);
		expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('delivery-authorization.replaced'));
	});

	it('keeps deciding with the running policy when another realtime() call is never mounted', async () => {
		const { connect } = await start();
		api.realtime({ authorizeDelivery: () => true });
		grant('victim', 'e10');
		const victim = await connect('victim');
		await subscribe(victim, 'e10');
		revoke('victim');
		server.platform.publish('scans:e10', 'created', { id: 'unmounted-after' });
		await vi.waitFor(() => expect(victim.closeCode).toBe(REFUSED));
		expect(has(victim, 'unmounted-after')).toBe(false);
	});

	it('passes the adapter its own option validation', async () => {
		const hooks = api.realtime({ authorizeDelivery: () => true, deliveryAuthorizationOptions: { unknownBound: 1 } });
		await expect(createTestServer({ handler: hooks })).rejects.toThrow(/unknownBound/);
	});

	it('refuses a real replay: true resume after revocation when the subscribe guard still permits', async () => {
		api.__register('scan/replay-log', api.live.stream(
			(_ctx, eventId) => 'scans-r:' + eventId,
			async (_ctx, eventId) => [{ id: 'seed-' + eventId }],
			{ merge: 'crud', key: 'id', replay: true, access: () => true }
		));
		const { connect } = await start((ctx, delivery) => {
			seen.push({ user: ctx.user.id, ...delivery });
			if (delivery.rpc === 'scan/replay-log') return assigned.get(ctx.user.id)?.has(delivery.args[0]) === true;
			return false;
		});
		server.platform.replay = createReplay({ size: 20 });
		grant('victim', 'er1');
		grant('control', 'er1');
		const victim = await connect('victim');
		const control = await connect('control');

		const openReplay = async (client, id, extra = {}) => {
			client.ws.send(JSON.stringify({ rpc: 'scan/replay-log', id, args: ['er1'], stream: true, ...extra }));
			return vi.waitFor(() => {
				const reply = client.frames.find((frame) => frame.topic === '__rpc' && frame.event === id && frame.data?.attach !== true);
				expect(reply).toBeDefined();
				return reply.data;
			});
		};
		const firstVictim = await openReplay(victim, 'r-v1');
		expect(firstVictim).toMatchObject({ ok: true });
		const firstControl = await openReplay(control, 'r-c1');
		expect(firstControl).toMatchObject({ ok: true });

		api.publish('scans-r:er1', 'created', { id: 'before-gap' }, server.platform);
		await vi.waitFor(() => {
			expect(has(victim, 'before-gap')).toBe(true);
			expect(has(control, 'before-gap')).toBe(true);
		});
		const beforeFrame = victim.frames.find((f) => f.topic === 'scans-r:er1' && f.data?.id === 'before-gap');
		const lastSeq = beforeFrame?.seq ?? firstVictim.seq;
		const replayEpoch = firstVictim.epoch;

		victim.ws.close();
		control.ws.close();
		await vi.waitFor(() => {
			expect(victim.closeCode).not.toBeNull();
			expect(control.closeCode).not.toBeNull();
		});

		api.publish('scans-r:er1', 'created', { id: 'missed-secret' }, server.platform);
		revoke('victim');

		// Control reconnects with cursor and receives the missed replayed event.
		const controlResume = await connect('control');
		const controlRes = await openReplay(controlResume, 'r-c2', { seq: lastSeq, epoch: replayEpoch });
		expect(controlRes).toMatchObject({ ok: true, replay: true });
		expect(JSON.stringify(controlRes.data)).toContain('missed-secret');

		// Revoked victim reconnects while the subscribe guard still permits: authorizeDelivery
		// must refuse the replay delivery with 1013 and leak neither replay nor snapshot.
		const victimResume = await connect('victim');
		victimResume.ws.send(JSON.stringify({
			rpc: 'scan/replay-log', id: 'r-v2', args: ['er1'], stream: true,
			seq: lastSeq, epoch: replayEpoch
		}));
		await vi.waitFor(() => expect(victimResume.closeCode).toBe(REFUSED));
		expect(has(victimResume, 'missed-secret')).toBe(false);
		expect(has(victimResume, 'seed-er1')).toBe(false);
		expect(seen.some((d) => d.user === 'victim' && d.kind === 'replay' && d.rpc === 'scan/replay-log' && d.topic === 'scans-r:er1')).toBe(true);
	});

	it('refuses reconnect delivery when the subscribe guard still permits after revocation', async () => {
		api.__register('scan/stale-guard', api.live.stream(
			(_ctx, eventId) => 'scans-g:' + eventId,
			async (_ctx, eventId) => [{ id: 'seed-' + eventId }],
			{ merge: 'crud', key: 'id', access: () => true }
		));
		const { connect } = await start((ctx, delivery) => {
			seen.push({ user: ctx.user.id, ...delivery });
			if (delivery.rpc === 'scan/stale-guard') return assigned.get(ctx.user.id)?.has(delivery.args[0]) === true;
			return false;
		});
		grant('victim', 'eg1');
		grant('control', 'eg1');
		const victim = await connect('victim');
		const control = await connect('control');

		const openStale = (client, id) => {
			client.ws.send(JSON.stringify({ rpc: 'scan/stale-guard', id, args: ['eg1'], stream: true }));
		};
		openStale(victim, 'sg-v1');
		openStale(control, 'sg-c1');
		await vi.waitFor(() => {
			expect(has(victim, 'seed-eg1')).toBe(true);
			expect(has(control, 'seed-eg1')).toBe(true);
		});

		revoke('victim');
		server.platform.publish('scans-g:eg1', 'created', { id: 'live-after-revoke' });
		await vi.waitFor(() => {
			expect(victim.closeCode).toBe(REFUSED);
			expect(has(control, 'live-after-revoke')).toBe(true);
		});
		expect(has(victim, 'live-after-revoke')).toBe(false);

		// Reconnect succeeds at upgrade and passes access: () => true, but authorizeDelivery
		// revokes the initial snapshot with 1013 and leaks neither snapshot nor subsequent live events.
		const reconnect = await connect('victim');
		openStale(reconnect, 'sg-v2');
		await vi.waitFor(() => expect(reconnect.closeCode).toBe(REFUSED));
		server.platform.publish('scans-g:eg1', 'created', { id: 'live-after-reconnect' });
		await vi.waitFor(() => expect(has(control, 'live-after-reconnect')).toBe(true));
		expect(has(reconnect, 'seed-eg1')).toBe(false);
		expect(has(reconnect, 'live-after-reconnect')).toBe(false);
		expect(seen.some((d) => d.user === 'victim' && d.kind === 'snapshot' && d.rpc === 'scan/stale-guard' && d.topic === 'scans-g:eg1')).toBe(true);
	});
});
