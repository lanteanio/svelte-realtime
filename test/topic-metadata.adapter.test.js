import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';

vi.mock('../src/server/topic-reservations.js', async (original) => ({
	...await original(), EXACT_TOPIC_LIMIT: 2
}));

let api, server, nextCall;
const sockets = [];

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	nextCall = 0;
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = null;
});

const topicFor = (ctx, room) => ctx.user.namespace + ':' + room;
const empty = async () => [];
function redact(data) {
	if (data.reject) throw new Error('Rejected projection');
	return { id: data.id };
}

async function start(subscribe) {
	server = await createTestServer({ handler: api.realtime({
		upgrade: () => ({ id: 'reader', namespace: 'archive' }), subscribe
	}) });
	server.platform.replay = createReplay({ size: 5 });
}

async function connect() {
	const ws = new WebSocket(server.wsUrl);
	const frames = [];
	sockets.push(ws);
	ws.addEventListener('message', ({ data }) => frames.push(JSON.parse(data)));
	await vi.waitFor(() => expect(ws.readyState).toBe(WebSocket.OPEN));
	return { ws, frames };
}

function request(client, rpc, args, cursor) {
	const id = String(++nextCall);
	client.ws.send(JSON.stringify({ rpc, id, args, stream: true, ...cursor }));
	return id;
}

async function response(client, id) {
	return await vi.waitFor(() => {
		const frame = client.frames.find((value) => value.topic === '__rpc' && value.event === id);
		expect(frame).toBeDefined();
		return frame.data;
	});
}

const subscribe = (client, rpc, args, cursor) => response(client, request(client, rpc, args, cursor));

async function disconnect({ ws }) {
	const closed = new Promise((resolve) => ws.addEventListener('close', resolve, { once: true }));
	ws.close();
	await closed;
}

it('preserves active delivery and reconnection at the exact-topic limit', async () => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, { replay: true, piiRedact: redact }));
	api.__register('archive/static', api.live.stream('static', empty, { replay: true }));
	api.__register('archive/pattern', api.live.stream((_ctx, name) => 'pattern:' + name, empty, { replay: true, piiRedact: redact }));
	const room = api.live.room({ topic: topicFor, topicArgs: 1, init: empty, owner: true });
	api.__register('archive/room', room.__dataStream);
	api.__register('archive/room/__owner', room.__ownerStream);
	await start();
	const first = await connect();
	const other = await connect();
	const cursor = await subscribe(first, 'archive/opaque', ['planning']);
	expect(cursor).toMatchObject({ ok: true, epoch: expect.any(Number) });
	expect(await subscribe(other, 'archive/opaque', ['meeting'])).toMatchObject({ ok: true });
	expect(await subscribe(other, 'archive/opaque', ['design'])).toMatchObject({ ok: false, code: 'OVERLOADED' });

	api.publish('archive:planning', 'created', { id: 'live', private: 'example' });
	await vi.waitFor(() => expect(first.frames.find((frame) => frame.topic === 'archive:planning'))
		.toMatchObject({ seq: 1, data: { id: 'live' } }));
	await disconnect(first);
	await disconnect(other);
	api.publish('archive:planning', 'created', { id: 'offline', private: 'example' });
	api.publish('archive:planning', 'created', { id: 'dropped', reject: true });
	expect(await server.platform.replay.seq('archive:planning')).toBe(2);

	const reconnect = await connect();
	const resumed = await subscribe(reconnect, 'archive/opaque', ['planning'], { seq: 1, epoch: cursor.epoch });
	expect(resumed).toMatchObject({ ok: true, replay: true, seq: 2 });
	expect(resumed.data).toEqual([{ topic: 'archive:planning', event: 'created', seq: 2, data: { id: 'offline' } }]);
	expect(await subscribe(reconnect, 'archive/opaque', ['design'])).toMatchObject({ ok: false, code: 'OVERLOADED' });
	await expect(subscribe(reconnect, 'archive/static', [])).resolves.toMatchObject({ ok: true });
	for (const name of ['planning', 'meeting', 'design']) {
		await expect(subscribe(reconnect, 'archive/pattern', [name])).resolves.toMatchObject({ ok: true });
	}
	await expect(subscribe(reconnect, 'archive/room', ['social'])).resolves.toMatchObject({ ok: true });
	await expect(subscribe(reconnect, 'archive/room/__owner', ['social'])).resolves.toMatchObject({ ok: true });
	expect(await server.platform.replay.since('archive:social:owner', 0)).toEqual([
		{ topic: 'archive:social:owner', event: 'set', seq: 1, data: { key: 'reader', reason: 'claimed' } }
	]);
	await disconnect(reconnect);
	api.publish('static', 'created', { id: 'static' });
	api.publish('pattern:design', 'created', { id: 'pattern', private: 'example' });
	expect(await server.platform.replay.since('static', 0)).toEqual([{ topic: 'static', event: 'created', seq: 1, data: { id: 'static' } }]);
	expect(await server.platform.replay.since('pattern:design', 0)).toEqual([{ topic: 'pattern:design', event: 'created', seq: 1, data: { id: 'pattern' } }]);
});

it('reclaims a pending slot when the adapter refuses the subscription', async () => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, { replay: true, piiRedact: redact }));
	let attempted = false;
	let finish;
	const pending = new Promise((resolve) => { finish = resolve; });
	await start(async (_ws, topic) => {
		if (topic !== 'archive:meeting') return true;
		attempted = true;
		return pending;
	});
	const first = await connect();
	const other = await connect();
	expect(await subscribe(first, 'archive/opaque', ['planning'])).toMatchObject({ ok: true });
	const waiting = request(first, 'archive/opaque', ['meeting']);
	try {
		await vi.waitFor(() => expect(attempted).toBe(true));
		expect(await subscribe(other, 'archive/opaque', ['design'])).toMatchObject({ ok: false, code: 'OVERLOADED' });
	} finally {
		finish(false);
	}
	expect(await response(first, waiting)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
	expect(await subscribe(other, 'archive/opaque', ['design'])).toMatchObject({ ok: true });
});

it('bounds opaque redaction without a replay declaration and releases a rejected replay reservation', async () => {
	api.__register('archive/private', api.live.stream(topicFor, empty, { piiRedact: redact }));
	api.__register('archive/privateReplay', api.live.stream(topicFor, empty, { piiRedact: redact, replay: true }));
	api.__register('archive/replay', api.live.stream(topicFor, empty, { replay: true }));
	await start();
	const client = await connect();
	expect(await subscribe(client, 'archive/private', ['one'])).toMatchObject({ ok: true });
	expect(await subscribe(client, 'archive/private', ['two'])).toMatchObject({ ok: true });
	expect(await subscribe(client, 'archive/privateReplay', ['three'])).toMatchObject({ ok: false, code: 'OVERLOADED' });
	expect(await subscribe(client, 'archive/replay', ['four'])).toMatchObject({ ok: true });
	expect(await subscribe(client, 'archive/replay', ['five'])).toMatchObject({ ok: true });
});
