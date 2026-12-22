import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { findExample, runExample } from './helpers/doc-example.js';

const reader = { id: 'reader', namespace: 'archive' };
let api, server, nextCall, nextUser;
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

async function start(subscribe, topicMetadata = { maxTopics: 4, maxTopicsPerTenant: 3, maxTopicsPerPrincipal: 2 }, tenant) {
	server = await createTestServer({ handler: api.realtime({
		upgrade: () => nextUser, subscribe, topicMetadata, tenant
	}) });
	server.platform.replay = createReplay({ size: 5 });
}

async function connect(user = reader) {
	nextUser = user;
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
		expect(() => configure(family)).toThrow(/pending admissions/);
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

it.each([{ replay: true }, { piiRedact: redact }])('partitions new exact names across authenticated users and tenants (%o)', async (options) => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, options));
	await start(undefined, { maxTopics: 4, maxTopicsPerTenant: 2, maxTopicsPerPrincipal: 1 }, (user) => user.tenant);
	const alice = { ...reader, id: 'alice', tenant: 'alpha' };
	const first = await connect(alice);
	expect(await subscribe(first, 'archive/opaque', ['planning'])).toMatchObject({ ok: true });
	await disconnect(first);

	const reconnected = await connect(alice);
	expect(await subscribe(reconnected, 'archive/opaque', ['planning'])).toMatchObject({ ok: true });
	expect(await subscribe(reconnected, 'archive/opaque', ['meeting'])).toMatchObject({ ok: false, code: 'OVERLOADED' });
	const second = await connect({ ...alice, id: 'bob' });
	expect(await subscribe(second, 'archive/opaque', ['meeting'])).toMatchObject({ ok: true });
	const third = await connect({ ...alice, id: 'charlie' });
	expect(await subscribe(third, 'archive/opaque', ['review'])).toMatchObject({ ok: false, code: 'OVERLOADED' });
	const otherTenant = await connect({ ...alice, tenant: 'beta' });
	expect(await subscribe(otherTenant, 'archive/opaque', ['review'])).toMatchObject({ ok: true });
});

it('shares an anonymous allowance across connections within the unscoped group', async () => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, { piiRedact: redact }));
	await start(undefined, { maxTopics: 4, maxTopicsPerTenant: 2, maxTopicsPerPrincipal: 1 }, (user) => user.tenant);
	const guest = { namespace: 'archive', tenant: null };
	const first = await connect(guest);
	expect(await subscribe(first, 'archive/opaque', ['planning'])).toMatchObject({ ok: true });
	await disconnect(first);
	const second = await connect(guest);
	expect(await subscribe(second, 'archive/opaque', ['planning'])).toMatchObject({ ok: true });
	expect(await subscribe(second, 'archive/opaque', ['meeting'])).toMatchObject({ ok: false, code: 'OVERLOADED' });
	const signedIn = await connect({ ...guest, id: 'reader' });
	expect(await subscribe(signedIn, 'archive/opaque', ['meeting'])).toMatchObject({ ok: true });
});

const limits = { maxTopics: 4, maxTopicsPerTenant: 3, maxTopicsPerPrincipal: 2 };
const policy = { replay: true, piiRedact: redact };
const family = { prefix: 'archive:', ...policy };
const configure = (...families) => api.realtime({ topicMetadata: { ...limits, families } });

it('transfers idle coverage without clearing the buffer or losing active redaction', async () => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, policy));
	await start();
	const first = await connect();
	const active = await connect();
	const cursor = await subscribe(first, 'archive/opaque', ['planning']);
	expect(await subscribe(active, 'archive/opaque', ['meeting'])).toMatchObject({ ok: true });
	api.publish('archive:planning', 'created', { id: 'one', private: 'example' });
	await vi.waitFor(() => expect(first.frames.find(f => f.topic === 'archive:planning')?.seq).toBe(1));
	await disconnect(first);
	const other = await connect({ ...reader, namespace: 'other' });
	expect(await subscribe(other, 'archive/opaque', ['one'])).toMatchObject({ code: 'OVERLOADED' });
	expect(() => configure({ ...family, piiRedact: data => data })).toThrow(/redactor/);
	expect(() => configure(family)).toThrow(/subscribers leave/);
	api.publish('archive:meeting', 'created', { id: 'live', private: 'example' });
	await vi.waitFor(() => expect(active.frames.find(f => f.topic === 'archive:meeting')?.data).toEqual({ id: 'live' }));
	await disconnect(active);
	configure(family);
	expect(await subscribe(other, 'archive/opaque', ['one'])).toMatchObject({ ok: true });
	const snap = api._prepareHmr();
	configure(family);
	api.publish('archive:planning', 'created', { id: 'two', private: 'example' });
	api._restoreHmr(snap);
	expect(await subscribe(other, 'archive/opaque', ['two'])).toMatchObject({ ok: true });
	const back = await connect();
	const resumed = await subscribe(back, 'archive/opaque', ['planning'], { seq: 1, epoch: cursor.epoch });
	expect(resumed).toMatchObject({ ok: true, replay: true, seq: 2 });
	expect(resumed.data).toEqual([{ topic: 'archive:planning', event: 'created', seq: 2, data: { id: 'two' } }]);
	for (const id of ['one', 'two', 'three', 'four', 'five']) {
		expect(await subscribe(back, 'archive/opaque', [id])).toMatchObject({ ok: true });
	}
});

it('protects a cold publisher and rejects conflicting declarations and reloads', async () => {
	await start(undefined, { ...limits, families: [family] });
	const client = await connect();
	api.publish('archive:cold', 'created', { id: 'cold', private: 'example' });
	expect(await server.platform.replay.since('archive:cold', 0)).toEqual([
		{ topic: 'archive:cold', event: 'created', seq: 1, data: { id: 'cold' } }
	]);
	expect(() => api.live.stream('archive:static', empty)).toThrow(/family/);
	expect(() => api.live.channel('archive:static')).toThrow(/family/);
	expect(() => configure()).toThrow(/Restart/);
	expect(() => configure({ ...family, replay: false })).toThrow(/Restart/);
	api.__register('archive/conflict', api.live.stream(topicFor, empty, { replay: true }));
	expect(await subscribe(client, 'archive/conflict', ['cold'])).toMatchObject({ ok: false, code: 'VALIDATION' });
	api.publish('archive:cold', 'created', { id: 'drop', reject: true });
	expect(await server.platform.replay.seq('archive:cold')).toBe(1);
});

it('applies one family to cold tenant and shared publishers with separate replay buffers', async () => {
	await start(undefined, { ...limits, families: [family] }, user => user.tenant);
	const client = await connect({ ...reader, tenant: 'beta' });
	// No subscription or local stream declaration has installed an exact policy.
	const logical = 'archive:cold:1';
	const tenant = '@t/beta/' + logical;
	const shared = '@s/' + logical;
	api.publish(tenant, 'created', { id: 'tenant', private: 'example' });
	api.live.shared.publish(logical, 'created', { id: 'shared', private: 'example' });
	for (const [topic, id] of [[tenant, 'tenant'], [shared, 'shared']]) {
		expect(await server.platform.replay.since(topic, 0)).toEqual([
			{ topic, event: 'created', seq: 1, data: { id } }
		]);
	}
	for (const scope of ['tenant', 'shared']) {
		const route = 'archive/' + scope;
		api.__register(route, api.live.stream(topicFor, empty, { scope, replay: true }));
		expect(await subscribe(client, route, ['cold:1'])).toMatchObject({ ok: false, code: 'VALIDATION' });
	}
	api.__register('archive/allowed', api.live.stream(topicFor, empty, { ...policy, scope: 'shared' }));
	for (const id of ['cold:1', 'cold:2', 'cold:3']) {
		expect(await subscribe(client, 'archive/allowed', [id])).toMatchObject({ ok: true });
	}
	api.live.shared.publish(logical, 'created', { id: 'new', private: 'example' });
	await vi.waitFor(() => expect(client.frames.find(frame => frame.topic === shared)?.data).toEqual({ id: 'new' }));
	expect(await server.platform.replay.seq(tenant)).toBe(1);
});

it('redacts cold tenant and shared publishes through live.tenant and live.shared without local subscribers', async () => {
	const redact = ({ id, title }) => ({ id, title });
	await start(undefined, { ...limits, families: [{ prefix: 'archive:', replay: true, piiRedact: redact }] }, user => user.tenant);
	for (const scope of ['tenant', 'shared']) {
		api.live.stream((ctx, room) => 'archive:' + (ctx.user ? '' : 'x') + room, empty, { scope, piiRedact: redact, replay: true });
	}
	const row = { id: 1, title: 'ok', email: 'victim@example.com' };
	api.live.tenant('beta').publish('archive:x:1', 'created', row);
	api.live.shared.publish('archive:x:1', 'created', row);
	expect(await server.platform.replay.since('@t/beta/archive:x:1', 0)).toEqual([
		{ topic: '@t/beta/archive:x:1', event: 'created', seq: 1, data: { id: 1, title: 'ok' } }
	]);
	expect(await server.platform.replay.since('@s/archive:x:1', 0)).toEqual([
		{ topic: '@s/archive:x:1', event: 'created', seq: 1, data: { id: 1, title: 'ok' } }
	]);
	expect(() => configure({ prefix: '@s/archive:', replay: true, piiRedact: redact })).toThrow(/topicMetadata/);
});

it('keeps tenant buffers distinct under a shared logical family', async () => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, policy));
	await start(undefined, { ...limits, families: [family] }, user => user.tenant);
	for (const tenant of ['alpha', 'beta']) {
		const client = await connect({ ...reader, tenant });
		for (const name of ['one', 'two', 'three']) {
			expect(await subscribe(client, 'archive/opaque', [name])).toMatchObject({ ok: true });
		}
		await disconnect(client);
		const topic = '@t/' + tenant + '/archive:one';
		api.publish(topic, 'created', { id: tenant, private: 'example' });
		expect(await server.platform.replay.since(topic, 0)).toEqual([{ topic, event: 'created', seq: 1, data: { id: tenant } }]);
	}
});

it('requires a distinct, literal namespace and synchronous policy', () => {
	for (const prefix of ['', ':', '__sys:', '@t/x/', 'foo:bar:', 'foo.*:', 'bad']) {
		expect(() => configure({ ...family, prefix })).toThrow(/topicMetadata/);
	}
	expect(() => configure(family, family)).toThrow(/topicMetadata/);
	expect(() => configure({ ...family, piiRedact: async data => data })).toThrow(/topicMetadata/);
	api.live.stream('archive:existing', empty);
	expect(() => configure(family)).toThrow(/overlaps/);
});

it('rejects mismatched direct calls and refuses to publish through a conflicting transform', async () => {
	await start(undefined, { ...limits, families: [family] });
	await connect();
	const factory = (_ctx, name) => 'archive:' + name;
	api.__register('archive/other', api.live.public(api.live.stream(factory, () => ({}), {
		replay: true, transform: data => data, piiRedact: data => data
	})));
	await expect(api.__directCall('archive/other', ['cold'], { user: reader })).rejects.toMatchObject({ code: 'VALIDATION' });
	expect(() => api.publish('archive:cold', 'created', { private: 'example' })).toThrow(/conflicts/);
	expect(await server.platform.replay.seq('archive:cold')).toBe(0);
});

it('prevents a different factory from enabling replay on a redaction-only family', async () => {
	await start(undefined, { ...limits, families: [{ ...family, replay: false }] });
	await connect();
	api.live.stream((_ctx, name) => 'archive:' + name, empty, policy);
	api.live.stream((_ctx, name) => 'archive:' + name, empty, { ...policy, scope: 'shared' });
	api.live.shared.publish('archive:cold', 'created', { id: 'one', private: 'example' });
	expect(await server.platform.replay.seq('@s/archive:cold')).toBe(0);
	for (const topic of ['archive:cold', '@t/red/archive:cold']) {
		api.publish(topic, 'created', { id: 'one', private: 'example' });
		expect(await server.platform.replay.seq(topic)).toBe(0);
	}
});

it('rejects a policy change over buffered unredacted history', async () => {
	api.__register('archive/opaque', api.live.stream(topicFor, empty, { replay: true }));
	await start();
	const client = await connect();
	expect(await subscribe(client, 'archive/opaque', ['one'])).toMatchObject({ ok: true });
	await disconnect(client);
	expect(() => configure(family)).toThrow(/replay coverage/);
	expect(() => configure({ ...family, replay: false })).toThrow(/replay coverage/);
});

it('leaves policies untouched after invalid configuration or a failed module reload', () => {
	expect(() => api.realtime({ privacySecret: '', topicMetadata: { families: [family] } })).toThrow(/privacySecret/);
	api.live.stream('archive:prior', empty);
	const snap = api._prepareHmr();
	expect(() => configure(family)).toThrow(/before module reloads/);
	api._restoreHmr(snap);
	expect(() => api.live.channel('archive:plain')).not.toThrow();
});

it('drops an asynchronous projection and consumes a rejected error hook', async () => {
	const onError = vi.fn(async () => { throw new Error('hook'); });
	await start(undefined, { ...limits, families: [{ ...family, piiRedact: () => Promise.reject(new Error('late')), onError }] });
	await connect();
	api.publish('archive:cold', 'created', { id: 'one', private: 'example' });
	expect(onError).toHaveBeenCalledWith(expect.any(TypeError), null, 'archive:cold');
	expect(await server.platform.replay.seq('archive:cold')).toBe(0);
});

it('loads and publishes rows of the documented family policy without their other columns', async () => {
	let options;
	const { entries } = await runExample(findExample('docs/delta-sync.md', "prefix: 'archive:'"),
		{ 'svelte-realtime/server': { live: api.live, realtime: (value) => { options = value; } } },
		{ loadEntries: async (org, room) => [1, 2].map((id) => ({ id, title: org + ' ' + room, secret: 'private' })) });
	api.__register('archive/entries', entries);
	await start(undefined, options.topicMetadata);
	const loaded = [{ id: 1, title: 'acme r1' }, { id: 2, title: 'acme r1' }];
	const client = await connect({ id: 'reader', org: 'acme' });
	expect(await subscribe(client, 'archive/entries', ['r1'])).toMatchObject({ ok: true, data: loaded });
	api.publish('archive:acme:r1', 'created', { id: 3, title: 'New', secret: 'private' });
	await vi.waitFor(() => expect(client.frames.find(({ event }) => event === 'created')?.data).toEqual({ id: 3, title: 'New' }));
	expect(await subscribe(await connect({ id: 'later', org: 'acme' }), 'archive/entries', ['r1'])).toMatchObject({ ok: true, data: loaded });
	expect(JSON.stringify(client.frames)).not.toContain('private');
});
