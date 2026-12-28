// Standalone smooth server worker backed by a real Redis smooth cluster.
import { once } from 'node:events';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createSmoothCluster } from 'svelte-adapter-uws-extensions/redis/smooth';
import * as smoothRuntime from 'svelte-adapter-uws/plugins/smooth';
import { live, handleRpc, close, __register, createRedisForgetClusterStore, startForgetCluster, _setSmoothRuntime, _resetSmooth } from '../../src/server.js';
import { _smoothTopics } from '../../src/server/smooth.js';
import { monotonicNow } from '../../src/shared/runtime.js';

process.send({ type: 'loaded' });
const [cfg] = await once(process, 'message');
_setSmoothRuntime(smoothRuntime);

const redis = createRedisClient({ url: cfg.redisUrl, keyPrefix: cfg.keyPrefix, autoShutdown: false });
let subscriber;
const client = cfg.controlSubscriber
	? { ...redis, duplicate: options => (subscriber = redis.duplicate(options)) }
	: redis;
const cluster = createSmoothCluster(client, { leaseMs: cfg.leaseMs ?? 10000 });

// Sample at the inspections too, so a pause immediately after the first
// reply or just before the second one is included in this worker's window.
let lastSample, maxGap = 0;
function sampleLoop() {
	const at = monotonicNow();
	maxGap = Math.max(maxGap, at - lastSample);
	lastSample = at;
}
if (cfg.trackLease) {
	lastSample = monotonicNow();
	setInterval(sampleLoop, 20).unref();
}

const empties = [];
let ticks = 0;
const interest = cfg.mode === 'interest'
	? { radius: 500, position: (s) => ({ x: s.x, y: s.y }) }
	: cfg.mode === 'cells'
		? { cells: true, radius: 500, cell: 256, position: (s) => ({ x: s.x, y: s.y }), ...(cfg.observer && { observer: (id) => id === cfg.observer }) }
		: undefined;

const shape = live.smooth({
	topic: (_ctx, room) => cfg.topicPrefix + ':' + room,
	topicArgs: 1,
	tickMs: cfg.tickMs ?? 20,
	initial: { x: 0, y: 0 },
	apply: (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) }),
	...(cfg.onMissing && { onMissing: (state) => ({ x: state.x + 1, y: state.y }) }),
	...(interest && { interest }),
	...(cfg.nextTick !== undefined && { onTick: () => { ticks++; return cfg.nextTick; } }),
	...(cfg.snapshot && { snapshot: true, snapshotDebounceMs: 100 }),
	onEmpty: (topic) => { empties.push(topic); }
});

__register('board/shape/__smooth/sync', shape.__smoothSync, 'board');
if (cfg.nextTick !== undefined) __register('board/wake', live((ctx, room) => shape.wake(ctx, room)), 'board');
__register('board/shape/__smooth/command', shape.__smoothCommand, 'board');
__register('board/shape/__smooth/center', shape.__smoothCenter, 'board');
__register('board/shape/__smooth/action', shape.__smoothAction, 'board');
__register('board/shape/__smooth/shoot', shape.__smoothShoot, 'board');
if (shape.__smoothLeave) __register('board/shape/__smooth/leave', shape.__smoothLeave, 'board');

let server;
server = await createTestServer({
	handler: {
		upgrade(req) {
			const url = new URL(req.url, 'http://localhost');
			return { id: url.searchParams.get('id') || 'guest' };
		},
		message(ws, ctx) {
			if (!ctx.isBinary && ctx.msg === undefined) handleRpc(ws, ctx.data, server.platform);
		},
		close(ws, ctx) { close(ws, ctx); }
	}
});
server.platform.smooth = cluster;
const erasure = cfg.forget && await startForgetCluster({
	store: createRedisForgetClusterStore(redis.redis, { namespace: cfg.forget, workers: ['a', 'b'] }), worker: cfg.worker, pollIntervalMs: 25
});

process.on('message', async (msg) => {
	if (msg.type === 'hold' || msg.type === 'resume') {
		if (msg.type === 'hold') subscriber.stream.pause();
		else subscriber.stream.resume();
		process.send({ id: msg.id });
		return;
	}
	if (msg.type === 'inspect') {
		const rec = _smoothTopics.get(msg.topic);
		if (cfg.trackLease) sampleLoop();
		const maxLoopGapMs = Math.round(maxGap);
		maxGap = 0;
		process.send({
			type: 'inspected',
			id: msg.id,
			hasTopic: Boolean(rec),
			owned: Boolean(rec?.owned),
			...(cfg.nextTick !== undefined && { leaseUntil: rec?.ownerDeadline }),
			...(cfg.trackLease && { at: lastSample, epoch: rec?.ownerEpoch, maxLoopGapMs }),
			authoritySize: rec?.authority.size ?? 0,
			registrySize: rec?.registry.size ?? 0,
			standbySize: rec?.standby?.size ?? 0,
			handoversSize: rec?.handovers?.size ?? 0,
			entityState: msg.key ? rec?.authority.get(msg.key)?.state ?? null : null,
			empties: empties.slice(),
			ticks
		});
		return;
	}
	if (msg.type === 'shutdown') {
		// A planned stop: the pages are closed first, then the process ends.
		await server.close();
		await new Promise(done => setTimeout(done, 100));
		process.exit(0);
	}
	if (msg.type === 'forget') {
		const result = await live.forget(msg.user).catch(({ code, message }) => ({ code, message }));
		process.send({ type: 'forgotten', id: msg.id, result });
		return;
	}
	if (msg.type === 'stop') {
		await erasure?.close();
		_resetSmooth();
		await server.close();
		await cluster.destroy?.();
		await redis.quit().catch(() => {});
		process.exit(0);
	}
});

process.send({ type: 'ready', url: server.wsUrl, instanceId: cluster.instanceId });
