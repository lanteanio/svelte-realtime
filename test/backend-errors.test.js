import { afterEach, expect, it, vi } from 'vitest';
import * as installedSmooth from 'svelte-adapter-uws/plugins/smooth';
import { mockWs } from './helpers/mock-ws.js';
import { mockPlatform } from './helpers/mock-platform.js';

const marker = 'private-backend-context-marker';
let server, restoreSink;
const encoder = new TextEncoder();

afterEach(() => {
	server?._resetCrdt();
	server?._resetSmooth();
	server?._setSmoothRuntime(null);
	restoreSink?.();
	server = null; restoreSink = null;
	vi.restoreAllMocks(); vi.unstubAllEnvs();
});

async function setup(mode = 'production') {
	vi.resetModules(); vi.stubEnv('NODE_ENV', mode);
	server = await import('../src/server.js');
	const { setOperationalEventSink } = await import('../src/shared/diagnostic.js');
	const records = [];
	restoreSink = setOperationalEventSink(record => { records.push(record); });
	return { records, onError: vi.fn() };
}

async function reply(handler, observation, platform = mockPlatform(), args = [[], 1]) {
	server.__register('private/read', server.live.public(handler));
	const ws = mockWs({ id: 'member' });
	server.handleRpc(ws, encoder.encode(JSON.stringify({ rpc: 'private/read', id: 'private-call', args })).buffer, platform, { onError: observation.onError });
	await vi.waitFor(() => expect(platform.sent.find(frame => frame.topic === '__rpc')?.data).toBeDefined());
	return platform.sent.find(frame => frame.topic === '__rpc').data;
}

function assertPrivate(response, observation, cause) {
	expect(response).toMatchObject({ id: 'private-call', ok: false, code: 'INTERNAL_ERROR', error: 'Internal server error' });
	expect(JSON.stringify(response)).not.toContain(marker);
	expect(response).not.toHaveProperty('params');
	expect(response).not.toHaveProperty('details');
	expect(observation.onError).toHaveBeenCalledTimes(1);
	const [path, error, ctx] = observation.onError.mock.calls[0];
	expect(path).toBe('private/read'); expect(ctx.requestId).toBe('private-call');
	expect(error).not.toBeInstanceOf(server.LiveError);
	expect(Object.getOwnPropertyDescriptor(error, 'cause')).toMatchObject({ value: cause, enumerable: false });
	const diagnostic = observation.records.find(record => record.event === 'rpc.execution.non-live-error');
	expect(diagnostic).toMatchObject({ component: 'server.rpc', dataClass: 'application', attributes: { path, requestId: 'private-call' } });
	expect(JSON.stringify(diagnostic)).not.toContain(marker);
	expect(diagnostic.attributes.error.message.length).toBeLessThan(160);
}

it.each(['production', 'development'])('masks actual persistence errors and correlates their server observer in %s', async mode => {
	const observation = await setup(mode), cause = new Error(marker);
	const onError = vi.fn();
	const doc = server.live.doc({ topic: 'private-errors', guard: () => true, persistOnEmpty: false,
		persist: { load: async () => { throw cause; } }, onError });
	assertPrivate(await reply(doc.__docSync, observation), observation, cause);
	expect(onError).toHaveBeenCalledWith(cause, expect.objectContaining({ op: 'load', topic: 'private-errors' }));
	const failures = observation.records.filter(record => record.event === 'doc.persist.failed');
	expect(failures).toHaveLength(1);
	expect(failures[0]).toMatchObject({
		dataClass: 'pseudonymous', component: 'server.crdt',
		attributes: { op: 'load', error: { valueType: 'error' }, topic: { ref: expect.stringMatching(/^topic:/) } }
	});
	expect(JSON.stringify(failures)).not.toMatch(/private-errors|private-backend-context-marker/);
});

it('reports the original persistence failure before onError can rewrite the operation or hide the topic', async () => {
	const observation = await setup();
	const cause = new Error(marker);
	const getter = vi.fn(() => { throw new Error('topic must not be read again'); });
	const onError = vi.fn((_error, info) => {
		info.op = 'store';
		Object.defineProperty(info, 'topic', { get: getter });
	});
	const doc = server.live.doc({ topic: 'private-original', guard: () => true, persistOnEmpty: false,
		persist: { load: async () => { throw cause; } }, onError });
	assertPrivate(await reply(doc.__docSync, observation), observation, cause);
	expect(onError).toHaveBeenCalledOnce();
	expect(getter).not.toHaveBeenCalled();
	expect(observation.records.filter(record => record.event === 'doc.persist.failed')).toMatchObject([
		{ attributes: { op: 'load', topic: { ref: expect.stringMatching(/^topic:/) } } }
	]);
});

it('does not trust a LiveError thrown by document persistence as public policy', async () => {
	const observation = await setup();
	const cause = new server.LiveError('INTERNAL', marker, { params: { private: marker }, details: marker });
	const doc = server.live.doc({ topic: 'private-typed-errors', guard: () => true, persistOnEmpty: false,
		persist: { load: async () => { throw cause; } }, onError: vi.fn() });
	assertPrivate(await reply(doc.__docSync, observation), observation, cause);
});

it.each([null, undefined, marker])('masks non-Error persistence rejection %s', async cause => {
	const observation = await setup();
	const doc = server.live.doc({ topic: 'private-untyped-errors', guard: () => true, persistOnEmpty: false,
		persist: { load: async () => { throw cause; } }, onError: vi.fn() });
	assertPrivate(await reply(doc.__docSync, observation), observation, cause);
});

it.each(['_crdtLoadError', '_smoothLoadError'])('masks unexpected %s failures without reading their message', async classify => {
	const observation = await setup();
	const cause = Object.defineProperty({}, 'message', { get: vi.fn(() => { throw new Error(marker); }) });
	const error = server[classify](cause);
	assertPrivate(await reply(server.live(() => { throw error; }), observation), observation, cause);
	expect(Object.getOwnPropertyDescriptor(cause, 'message').get).not.toHaveBeenCalled();
});

it.each(['_crdtLoadError', '_smoothLoadError'])('contains a throwing error-code getter in %s', async classify => {
	const observation = await setup();
	const cause = Object.defineProperty({}, 'code', { get() { throw new server.LiveError('INTERNAL', marker); } });
	const error = server[classify](cause);
	assertPrivate(await reply(server.live(() => { throw error; }), observation), observation, cause);
});

function assertExactDeploymentFault(record, reason, detail) {
	expect(record).toEqual({
		schemaVersion: 1,
		occurredAt: expect.any(String),
		source: 'svelte-realtime',
		component: 'server.runtime',
		event: 'deployment.capability.missing',
		severity: 'error',
		level: 'error',
		dataClass: 'operational',
		message: `[svelte-realtime] Required server capability is unavailable. ${detail} [REALTIME-ERR-DEPLOYMENT-CAPABILITY] See: https://github.com/lanteanio/svelte-realtime/blob/main/docs/errors.md#realtime-err-deployment-capability`,
		attributes: { reason, errorId: 'REALTIME-ERR-DEPLOYMENT-CAPABILITY' }
	});
}

it('reports an incompatible smooth coordinator once while every sync receives its typed error', async () => {
	const observation = await setup();
	const smooth = server.live.smooth({
		topic: 'deployment-errors', tickMs: 20, initial: { x: 0, y: 0 }, apply: state => state
	});
	const message = 'Smooth cluster requires ownershipVersion: 1 and fenced lease methods; upgrade the coordinator to the SmoothCluster contract';
	for (let i = 0; i < 2; i++) {
		const platform = mockPlatform();
		platform.smooth = { ownershipVersion: 2 };
		expect(await reply(smooth.__smoothSync, observation, platform, [])).toMatchObject({
			ok: false, code: 'INTERNAL_ERROR', error: message
		});
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'smooth-cluster-ownership', message);
});

it('reports distinct missing plugins separately and excludes private import context', async () => {
	const observation = await setup();
	const missing = Object.assign(new Error(marker), { code: 'ERR_MODULE_NOT_FOUND' });
	for (const classify of [server._crdtLoadError, server._smoothLoadError, server._crdtLoadError]) {
		const response = await reply(server.live(() => { throw classify(missing); }), observation);
		expect(response.code).toBe('INTERNAL_ERROR');
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(2);
	assertExactDeploymentFault(
		faults[0],
		'crdt-plugin',
		'live.doc() could not load the CRDT replica plugin. Check the svelte-adapter-uws installation.'
	);
	assertExactDeploymentFault(
		faults[1],
		'smooth-plugin',
		'live.smooth() could not load the smooth plugin. Check the svelte-adapter-uws installation.'
	);
});

it('reports live.push({ topic }) without requestTopic once while preserving the VALIDATION reply', async () => {
	const observation = await setup();
	const message = '[svelte-realtime] live.push({ topic }): requires a captured platform with requestTopic. Wire `realtime({ ... }).init` from your hooks.ws.js init({ platform }) hook.';
	const handler = server.live(async () => server.live.push({ topic: 'alerts-' + marker }, 'ping', { secret: marker }));
	for (let i = 0; i < 2; i++) {
		const platform = mockPlatform();
		expect(await reply(handler, observation, platform, [])).toMatchObject({
			ok: false, code: 'VALIDATION', error: message
		});
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'push-topic-platform', message);
});

it('reports live.tenant().publish without an active server platform once', async () => {
	const observation = await setup();
	const message = 'live.tenant(...).publish requires an active server platform; call it after the realtime server is wired (inside a handler use ctx.tenant(id).publish instead).';
	const handler = server.live(() => server.live.tenant('acme').publish('feed-' + marker, 'created', { secret: marker }));
	for (let i = 0; i < 2; i++) {
		const platform = mockPlatform();
		expect(await reply(handler, observation, platform, [])).toMatchObject({
			ok: false, code: 'INTERNAL_ERROR', error: message
		});
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'tenant-platform', message);
});

it('reports live.shared.publish without an active server platform once', async () => {
	const observation = await setup();
	const message = 'live.shared.publish requires an active server platform; call it after the realtime server is wired (inside a handler use ctx.shared.publish instead).';
	const handler = server.live(() => server.live.shared.publish('feed-' + marker, 'created', { secret: marker }));
	for (let i = 0; i < 2; i++) {
		expect(await reply(handler, observation, mockPlatform(), [])).toMatchObject({
			ok: false, code: 'INTERNAL_ERROR', error: message
		});
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'shared-platform', message);
});

it('reports smooth-command-drain once when the smooth authority lacks command drain limits', async () => {
	const observation = await setup();
	server._setSmoothRuntime({
		SMOOTH_TOPIC_PREFIX: '__smooth:',
		createSmoothAuthority({ apply }) {
			const queue = [];
			let value = 0;
			return {
				ensure(_id, _initial, start) { value = start; },
				enqueue(_id, cmds) { queue.push(...cmds); },
				drain() {
					const acks = queue.splice(0).map(c => { value = apply(value, c.cmd); return { id: c.id, state: value }; });
					return { acks };
				}
			};
		}
	});
	const smooth = server.live.smooth({
		topic: 'drain-fault-' + marker, tickMs: 20, initial: { x: 0 }, apply: s => s, maxCommandsPerTick: 1
	});
	const message = 'live.smooth() maxCommandsPerTick requires an adapter with command drain limits; upgrade svelte-adapter-uws before enabling this option';
	for (let i = 0; i < 2; i++) {
		const platform = mockPlatform();
		expect(await reply(smooth.__smoothSync, observation, platform, [])).toMatchObject({
			ok: false, code: 'INTERNAL_ERROR', error: message
		});
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'smooth-command-drain', message);
});

it('runs onTick with the installed smooth authority without a deployment fault', async () => {
	const observation = await setup();
	server._setSmoothRuntime(installedSmooth);
	const smooth = server.live.smooth({
		topic: 'entity-' + marker, tickMs: 20, initial: { x: 0 }, apply: s => s, onTick: () => {}
	});
	expect(await reply(smooth.__smoothSync, observation, mockPlatform(), [])).toMatchObject({ ok: true });
	expect(observation.records.filter(record => record.event === 'deployment.capability.missing')).toHaveLength(0);
});

it('reports a missing clustered document store on the first lazy sync', async () => {
	const observation = await setup();
	const doc = server.live.doc({ topic: 'notes', guard: () => true, validate: () => true });
	const message = 'live.doc() "notes": Clustered document validation requires admissionStore';
	const platform = mockPlatform();
	platform.crdt = {};
	for (let i = 0; i < 2; i++) {
		expect(await reply(doc.__docSync, observation, platform)).toMatchObject({ ok: false, code: 'UNAVAILABLE', error: message });
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'crdt-admission-store', message);
});

it('reports crdt-document-budget once when the CRDT authority lacks documentBudget capability', async () => {
	const observation = await setup();
	server._setCrdtRuntime({
		CRDT_TOPIC_PREFIX: '__crdt:',
		normalizeCrdtAccess: (v) => (v === true ? { read: true, write: true, comment: true } : { read: false, write: false, comment: false }),
		createCrdtWireCodec: () => ({ encode: (b) => b, decode: (b) => b }),
		createCrdtAuthority: () => ({}),
		documentBudget: false
	});
	const doc = server.live.doc({
		topic: 'budget-fault-' + marker,
		guard: () => true,
		persistOnEmpty: false,
		maxDocumentBytes: 1024
	});
	const message = 'live.doc() byte limits require an adapter CRDT authority with features.documentBudget';
	for (let i = 0; i < 2; i++) {
		const platform = mockPlatform();
		expect(await reply(doc.__docSync, observation, platform)).toMatchObject({
			ok: false, code: 'INTERNAL_ERROR', error: message
		});
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'crdt-document-budget', message);
});

it('reports live.notify({ topic }) without requestTopic once in production while staying fire-and-forget', async () => {
	const observation = await setup('production');
	const message = '[svelte-realtime] live.notify({ topic }): requires a captured platform with requestTopic (svelte-adapter-uws >= 0.6.0-next.39) or a cluster topicBroadcast coordinator. Wire `realtime({ ... }).init` from your hooks.ws.js init({ platform }) hook.';
	for (let i = 0; i < 2; i++) {
		await expect(server.live.notify({ topic: 'alerts-' + marker }, 'ping', { secret: marker })).resolves.toBeUndefined();
	}
	const faults = observation.records.filter(record => record.event === 'deployment.capability.missing');
	expect(faults).toHaveLength(1);
	assertExactDeploymentFault(faults[0], 'push-topic-platform', message);
});

it.each(['FORBIDDEN', 'VALIDATION', 'INTERNAL'])('preserves explicitly public application LiveErrors (%s)', async code => {
	const observation = await setup();
	const response = await reply(server.live(() => { throw new server.LiveError(code, 'Public refusal', { params: { action: 'read' } }); }), observation);
	expect(response).toMatchObject({ ok: false, code, error: 'Public refusal', params: { action: 'read' } });
	expect(observation.onError).not.toHaveBeenCalled();
	expect(observation.records.filter(record => record.event === 'deployment.capability.missing')).toEqual([]);
});
