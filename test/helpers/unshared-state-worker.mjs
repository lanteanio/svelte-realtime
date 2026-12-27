// One worker thread of a server with a real adapter in it. The parent starts
// several, each with the worker counts of the server in workerData, and tells
// each connection of a user what to call. With `redis` every feature has the
// option that shares its state. `registryHooks: false` leaves out the hooks of
// the connection registry. The command `later` runs the timers of the framework
// that have waited for ten seconds in place of waiting for them.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { createTestServer } from 'svelte-adapter-uws/testing';
import * as Y from 'yjs';
import { __register, configureAlarm, live, realtime, setOperationalEventSink, workerIdempotencyStore } from '../../src/server.js';
import { setRuntimeEnv } from '../../src/shared/runtime.js';

const waiting = new Map();
setRuntimeEnv({ timers: {
	set(callback, ms, ...args) {
		if (ms !== 10_000) return setTimeout(callback, ms, ...args);
		const handle = { ref: true, unref() { handle.ref = false; } };
		waiting.set(handle, callback);
		return handle;
	},
	clear(handle) { if (!waiting.delete(handle)) clearTimeout(handle); }
} });

const { redis: url, keyPrefix, saved, escape, deadLetter, registryHooks = true } = workerData;
// One connection per gated worker. Realtime can handle the first RPC
// while the application's registry hook is still waiting.
const registration = registryHooks === 'gated' ? Promise.withResolvers() : null;
const registered = registration && Promise.withResolvers();
const reports = [];
setOperationalEventSink((record) => {
	if (record.event !== 'deployment.capability.missing' && record.event !== 'deployment.workers.unshared') return;
	reports.push({ event: record.event, severity: record.severity, reason: record.attributes.reason, message: record.message });
});

const shared = url && await connectRedis();
async function connectRedis() {
	const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
	const { createAlarmStore } = await import('svelte-adapter-uws-extensions/redis/alarm-store');
	const { createCrdtCluster } = await import('svelte-adapter-uws-extensions/redis/crdt');
	const { createIdempotencyStore } = await import('svelte-adapter-uws-extensions/redis/idempotency');
	const { createConnectionRegistry } = await import('svelte-adapter-uws-extensions/redis/registry');
	const { createSmoothCluster } = await import('svelte-adapter-uws-extensions/redis/smooth');
	const { createTopicBroadcast } = await import('svelte-adapter-uws-extensions/redis/topic-broadcast');
	const redis = createRedisClient({ url, keyPrefix, autoShutdown: false });
	const registry = createConnectionRegistry(redis, { identify: (ws) => ws.getUserData().user_id, sessionIdentify: (ws) => ws.getUserData().session_id });
	live.configurePush({ remoteRegistry: registry });
	configureAlarm({ store: createAlarmStore(redis) });
	return {
		registry, store: createIdempotencyStore(redis),
		platform: { redis, crdt: createCrdtCluster(redis), smooth: createSmoothCluster(redis), topicBroadcast: createTopicBroadcast(redis) }
	};
}

let orders = 0;
const store = shared ? shared.store : escape ? workerIdempotencyStore : undefined;
__register('shop/order', live.idempotent({ keyFrom: (_ctx, id) => id, ...(store ? { store } : {}) }, async () => ++orders), 'shop');
const atLoad = reports.map((report) => report.reason);

const page = live.doc({
	topic: 'page', guard: () => true, debounceWait: 60_000, debounceMaxWait: 60_000,
	persist: {
		load: async () => existsSync(saved) ? new Uint8Array(readFileSync(saved)) : null,
		store: async (_topic, bytes) => writeFileSync(saved, bytes)
	}
});
__register('page/page/__doc/sync', page.__docSync, 'page');
__register('page/page/__doc/update', page.__docUpdate, 'page');
__register('page/page/__doc/close', page.__docClose, 'page');

const lobby = live.room({ topic: () => 'lobby', init: async () => [], presence: (ctx) => ({ name: ctx.user.user_id }) });
__register('lobby/__data', lobby.__dataStream, 'lobby');
__register('lobby/__presence', lobby.__presenceStream, 'lobby');
const open = live.room({ topic: (_ctx, id) => 'open:' + id, topicArgs: 1, init: async () => [], enumerable: true });
open.__setEnumId('open/room');
__register('open/__data', open.__dataStream, 'open');

const pond = live.smooth({ topic: 'pond', tickMs: 16, initial: { x: 1 }, apply: (state) => state });
__register('pond/pond/__smooth/sync', pond.__smoothSync, 'pond');

const answer = (call) => call.then(() => 'delivered', (error) => error.code);
__register('ask/push', live((_ctx, target) => answer(live.push(target, 'question', 1, { timeoutMs: 2000 }))), 'ask');
__register('ask/notify', live((_ctx, target) => { live.notify(target, 'question', 1); }), 'ask');
const alarms = live.stream('alarms', async (ctx) => { await ctx.setAlarm(Date.now() + 60_000); return []; }, { alarm: { onAlarm: () => {} } });
__register('alarms/list', alarms, 'alarms');

const hooks = realtime(deadLetter ? { webhooks: { deadLetter: true } } : undefined);
const server = await createTestServer({
	handler: {
		...hooks,
		upgrade: (request) => ({ user_id: new URL(request.url, 'http://test').searchParams.get('user'), session_id: 's-' + new URL(request.url, 'http://test').searchParams.get('user') }),
		init(ctx) { Object.assign(ctx.platform, shared?.platform); return hooks.init(ctx); },
		async open(ws, ctx) {
			hooks.open(ws, ctx);
			if (registration) await registration.promise;
			if (registryHooks) {
				const opened = shared?.registry.hooks.open(ws, ctx);
				registered?.resolve(opened);
				await opened;
			}
		},
		async close(ws, ctx) { if (registryHooks) await shared?.registry.hooks.close(ws, ctx); return hooks.close(ws, ctx); }
	}
});

const sockets = new Map();
async function socketOf(user) {
	if (sockets.has(user)) return sockets.get(user);
	const ws = new WebSocket(server.wsUrl + '?user=' + user);
	const replies = new Map();
	const entry = { ws, replies };
	sockets.set(user, entry);
	ws.addEventListener('message', ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.type === 'request') ws.send(JSON.stringify({ type: 'reply', ref: frame.ref, data: 'yes' }));
		replies.get(frame.event)?.(frame.data);
	});
	await new Promise((resolve) => ws.addEventListener('open', resolve, { once: true }));
	return entry;
}

const commands = {
	async register(user) {
		await socketOf(user);
		registration.resolve();
		await registered.promise;
		return shared.registry.size();
	},
	async call({ user, rpc, args = [], ...extra }) {
		const { ws, replies } = await socketOf(user);
		const id = randomUUID();
		const reply = new Promise((resolve) => replies.set(id, resolve));
		ws.send(JSON.stringify({ rpc, id, args, ...extra }));
		const { ok, data, code } = /** @type {any} */ (await reply);
		return { ok, data, code };
	},
	/** Open the document, type a line under a key of the user and return what the page has. */
	async type({ user, line }) {
		const doc = new Y.Doc();
		const opened = await commands.call({ user, rpc: 'page/page/__doc/sync', args: [Array.from(Y.encodeStateVector(doc)), 1] });
		if (!opened.ok) return opened.code;
		Y.applyUpdate(doc, new Uint8Array(Buffer.from(opened.data.diff, 'base64')));
		if (line) {
			const before = Y.encodeStateVector(doc);
			doc.getMap('lines').set(user, line);
			await commands.call({ user, rpc: 'page/page/__doc/update', args: [Array.from(Y.encodeStateAsUpdate(doc, before)), 1] });
		}
		return doc.getMap('lines').toJSON();
	},
	async orders() { return orders; },
	async reports() { return { atLoad, reports }; },
	/** Returns whether each timer lets the process end. */
	async later() {
		const due = [...waiting];
		waiting.clear();
		for (const [, callback] of due) callback();
		return due.map(([handle]) => !handle.ref);
	},
	async stop() { await hooks.shutdown({ platform: server.platform }); return waiting.size; }
};
parentPort.on('message', async ({ id, command, input }) => {
	try { parentPort.postMessage({ id, result: await commands[command](input) }); }
	catch (error) { parentPort.postMessage({ id, error: String(error?.stack ?? error) }); }
});
parentPort.postMessage({ ready: true });
