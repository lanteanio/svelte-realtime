// Redaction belongs to the topic: every live event of a topic goes through the
// redactor a stream declared for it. A second stream on the same topic that
// declares none must answer its loaded rows through that redactor too, or a
// page load shows a field that the next event of the topic hides. Over the real
// wire and through the server-side load.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, what) {
	const end = Date.now() + 3000;
	while (!check()) {
		if (Date.now() >= end) throw new Error('Timed out waiting for ' + what);
		await sleep(5);
	}
}

const ann = () => ({ id: 1, name: 'Ann', email: 'ann@example.com', userId: 'u-ann' });
const bob = { id: 2, name: 'Bob', email: 'bob@example.com', userId: 'u-bob' };

let api, server, sockets;

beforeEach(async () => {
	vi.resetModules();
	api = await import('../src/server.js');
	sockets = [];
	api.__register('people/add', api.live(async (ctx, topic) => { ctx.publish(topic, 'created', bob); return true; }), 'people');
});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.close();
	await server?.close();
	server = null;
});

async function connect() {
	if (!server) {
		server = await createTestServer({ handler: { ...api.realtime(), upgrade: () => ({ id: 'visitor' }) } });
		api._activateDerived(server.platform);
	}
	const socket = new WebSocket(server.wsUrl);
	const frames = [];
	socket.addEventListener('message', ({ data }) => {
		if (typeof data !== 'string') return;
		const frame = JSON.parse(data);
		frames.push(...(frame.type === 'batch' && Array.isArray(frame.events) ? frame.events : [frame]));
	});
	await new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', reject, { once: true });
	});
	sockets.push(socket);
	let next = 0;
	const reply = (id) => frames.find((f) => f.topic === '__rpc' && f.event === id && typeof f.data?.ok === 'boolean')?.data;
	return {
		async call(path, args = [], stream = false, resume = {}) {
			const id = 'c' + (++next);
			socket.send(JSON.stringify({ rpc: path, id, args, ...(stream ? { stream: true, ...resume } : {}) }));
			await until(() => reply(id), 'the reply to ' + path);
			return reply(id);
		},
		async event(topic, name) {
			await until(() => frames.some((f) => f.topic === topic && f.event === name), 'an event on ' + topic);
			return frames.find((f) => f.topic === topic && f.event === name).data;
		},
		created(topic) { return this.event(topic, 'created'); }
	};
}

describe('a stream without piiRedact on a topic that another stream redacts', () => {
	it('answers its first load, its server-side load and its live events with the same fields', async () => {
		api.__register('people/members', api.live.stream('people', async () => [ann()], { piiRedact: { fields: { email: 'mask' } } }), 'people');
		api.__register('people/directory', api.live.stream('people', async () => [ann()]), 'people');
		const client = await connect();
		const first = (await client.call('people/directory', [], true)).data;
		expect(first).toEqual([{ ...ann(), email: '***' }]);
		expect(await api.__directCall('people/directory', [], server.platform, { user: { id: 'visitor' } })).toEqual(first);
		await client.call('people/add', ['people']);
		expect(await client.created('people')).toEqual({ ...bob, email: '***' });
		expect((await client.call('people/members', [], true)).data).toEqual(first);
	});

	it('redacts a page of a paginated loader and keeps its page controls', async () => {
		api.__register('people/members', api.live.stream('people', async () => [ann()], { piiRedact: { fields: { email: 'mask' } } }), 'people');
		api.__register('people/pages', api.live.stream('people', async () => ({ data: [ann()], hasMore: true, cursor: 'next' })), 'people');
		const client = await connect();
		expect(await client.call('people/pages', [], true)).toMatchObject({ ok: true, data: [{ ...ann(), email: '***' }], hasMore: true, cursor: 'next' });
		expect(await api.__directCall('people/pages', [], server.platform, { user: { id: 'visitor' } })).toEqual({ data: [{ ...ann(), email: '***' }], hasMore: true, cursor: 'next' });
	});

	it('answers a reconnect with redacted changes, from a diff and from an application log', async () => {
		api.__register('people/members', api.live.stream('people', async () => [ann()], { piiRedact: { fields: { email: 'mask' } } }), 'people');
		api.__register('people/versions', api.live.stream('people', async () => [ann()], { delta: { version: async () => 2, diff: async () => [ann()] } }), 'people');
		api.__register('people/log', api.live.stream('people', async () => [ann()], { delta: { fromSeq: async () => [{ event: 'created', data: ann(), seq: 5 }] } }), 'people');
		const client = await connect();
		expect(await client.call('people/versions', [], true, { version: 1 })).toMatchObject({ ok: true, delta: true, data: [{ ...ann(), email: '***' }] });
		expect(await client.call('people/log', [], true, { seq: 4 })).toMatchObject({ ok: true, fromSeq: true, data: [{ event: 'created', data: { ...ann(), email: '***' }, seq: 5 }] });
	});

	it('finds the redactor of a tenant topic and of a topic function', async () => {
		api.__register('people/members', api.live.stream((ctx, team) => 'team/' + team, async () => [ann()], { piiRedact: { fields: { email: 'mask' } } }), 'people');
		api.__register('people/directory', api.live.stream((ctx, team) => 'team/' + team, async () => [ann()]), 'people');
		server = await createTestServer({ handler: { ...api.realtime({ tenant: (user) => user?.org ?? null }), upgrade: () => ({ id: 'visitor', org: 'acme' }) } });
		const client = await connect();
		const masked = [{ ...ann(), email: '***' }];
		expect((await client.call('people/directory', ['a'], true)).data).toEqual(masked);
		expect(await api.__directCall('people/directory', ['a'], server.platform, { user: { id: 'visitor', org: 'acme' } })).toEqual(masked);
	});

	it('clears the loaded rows when the redactor of the topic throws', async () => {
		api.__register('people/members', api.live.stream('people', async () => [ann()], { piiRedact: () => { throw new Error('policy'); } }), 'people');
		api.__register('people/directory', api.live.stream('people', async () => [ann()]), 'people');
		const client = await connect();
		expect(await client.call('people/directory', [], true)).toMatchObject({ ok: true, data: null });
	});
});

describe('streams the topic redactor does not touch', () => {
	it('leaves a dynamic derived stream out of a pattern that its live values are left out of', async () => {
		// The output topic of a dynamic derived stream starts with its path, people/latest.
		api.__register('people/members', api.live.stream((ctx, team) => 'people/' + team, async () => [ann()], { piiRedact: { fields: { email: 'mask' } } }), 'people');
		const latest = api.live.derived((team) => ['source/' + team], async () => ({ email: 'office@example.com' }));
		api.__register('people/latest', latest, 'people');
		api.__registerDerived('people/latest', latest);
		const client = await connect();
		const first = await client.call('people/latest', ['a'], true);
		expect(first).toMatchObject({ ok: true, data: { email: 'office@example.com' } });
		await client.call('people/add', ['source/a']);
		expect(await client.event(first.topic, 'set')).toEqual({ email: 'office@example.com' });
	});

	it('leaves a stream alone on its topic as its loader answers', async () => {
		api.__register('people/members', api.live.stream('people', async () => [ann()], { piiRedact: { fields: { email: 'mask' } } }), 'people');
		api.__register('people/staff', api.live.stream('staff', async () => [ann()]), 'people');
		const client = await connect();
		expect((await client.call('people/staff', [], true)).data).toEqual([ann()]);
		expect(await api.__directCall('people/staff', [], server.platform, { user: { id: 'visitor' } })).toEqual([ann()]);
		await client.call('people/add', ['staff']);
		expect(await client.created('staff')).toEqual(bob);
	});

	it('runs the policy of a stream that declares one exactly once', async () => {
		const policy = { fields: { userId: 'hash' }, hashSalt: 'salt-for-this-test-only' };
		api.__register('people/members', api.live.stream('people', async () => [ann()], { piiRedact: policy }), 'people');
		api.__register('people/again', api.live.stream('people', async () => [{ ...ann(), ...bob }]), 'people');
		const client = await connect();
		const [own] = (await client.call('people/members', [], true)).data;
		expect(own.userId).not.toBe('u-ann');
		// The same value hashed once by the topic gives the pseudonym of the live event.
		const [sibling] = (await client.call('people/again', [], true)).data;
		await client.call('people/add', ['people']);
		expect((await client.created('people')).userId).toBe(sibling.userId);
		expect((await client.call('people/members', [], true)).data[0].userId).toBe(own.userId);
	});
});
