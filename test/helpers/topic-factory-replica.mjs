import { setTimeout as delay } from 'node:timers/promises';
import { connect } from 'svelte-adapter-uws/client';
import { TEST_PLATFORM_CONTRACT } from 'svelte-adapter-uws/platform-contract';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
import { createPubSubBus } from 'svelte-adapter-uws-extensions/redis/pubsub';
import { createReplay } from 'svelte-adapter-uws-extensions/redis/replay';
import { __register, __registerCron, _clearCron, _tickCron, live, publish, realtime, setOperationalEventSink } from '../../src/server.js';
import { __rpc, __stream, resumeOnline, simulateOffline } from '../../src/client.js';

const [name, role] = process.argv.slice(2);
const redis = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: name + ':', autoShutdown: false });
const bus = createPubSubBus(redis, { platformContract: TEST_PLATFORM_CONTRACT });
const replay = createReplay(redis, { size: 32, forgetUserId: () => 'reader' });
const tenant = role === 'writer' ? 'acme' : role === 'viewer' ? 'globex' : null;
const wire = (topic, scope) => scope ? '@t/' + scope + '/' + topic : topic;
const board = 'board-0012';
const topics = { feed: name + ':feed:' + board, settings: name + ':settings:' + board, numeric: name + ':number:12' };
const latest = { merge: 'latest', max: 32 };
const loads = { feed: 0, settings: 0, numeric: 0 };
const diagnostics = [];
setOperationalEventSink(event => {
	if (event.component === 'server.replay' && event.event === 'replay.factory.unresolved') diagnostics.push(event.attributes);
});

function validate(id) {
	if (typeof id !== 'string' || !/^board-[0-9]{4}$/.test(id)) throw new TypeError('Invalid board id');
	return id;
}

__register('boards/feed', live.public(live.stream(
	(_ctx, id) => name + ':feed:' + validate(id),
	() => { loads.feed++; return []; },
	{ ...latest, replay: true }
)));
__register('boards/settings', live.public(live.stream(
	(_ctx, id) => name + ':settings:' + validate(id),
	async ctx => {
		loads.settings++;
		return await redis.redis.get(redis.key('settings:' + ctx.tenantId)) || 'initial';
	},
	{ merge: 'set', replay: true }
)));
__register('boards/numeric', live.public(live.stream(
	(_ctx, id) => live.topic`${name}:number:${Number(id)}`,
	() => { loads.numeric++; return []; },
	{ ...latest, replay: true }
)));
__register('boards/context', live.public(live.stream(
	(ctx, id) => name + ':' + ctx.user.section + ':' + id,
	() => [], { ...latest, replay: true }
)));

// The writer publishes its own tenant through ctx, other tenants through
// the explicit scope, and public updates through the module publisher.
async function write(ctx, label, direct = false) {
	for (const scope of [null, 'globex', 'acme']) {
		const send = scope === null ? publish : scope === ctx.tenantId ? ctx.publish : ctx.tenant(scope).publish;
		const value = (scope || 'public') + '-' + label;
		if (direct) {
			ctx.platform.publish(wire(topics.feed, scope), 'push', value);
			continue;
		}
		await redis.redis.set(redis.key('settings:' + scope), value);
		send(topics.feed, 'push', value);
		send(topics.settings, 'set', value);
		send(topics.numeric, 'push', value);
	}
	return label;
}
__register('boards/write', live.public(live(write)));
__register('boards/local', live.public(live(ctx => {
	ctx.publish(name + ':local:' + board, 'push', 'exact');
	return true;
})));

const hooks = realtime({ bus, tenant: user => user?.tenant, subscribe: () => true });
const server = await createTestServer({ handler: {
	...hooks,
	init(ctx) {
		ctx.platform.replay = replay;
		return hooks.init(ctx);
	},
	upgrade: () => tenant ? { id: role, tenant, section: 'local' } : { section: 'local' }
} });

// Observe the actual wire answers and epochs without replacing the transport.
const answers = [];
const frames = [];
const feed = wire(topics.feed, tenant);
globalThis.WebSocket = class extends WebSocket {
	constructor(...args) {
		super(...args);
		this.addEventListener('message', ({ data }) => {
			if (typeof data !== 'string') return;
			const frame = JSON.parse(data);
			// A provisional attach precedes the final subscribe answer. Answers to
			// subscribes sent in the same tick arrive together in one batch frame.
			const replies = frame.topic !== '__rpc' ? [] : frame.event === '__batch' ? frame.data?.batch ?? [] : [frame.data];
			for (const reply of replies) if (reply?.topic === feed && !reply.attach) answers.push(reply);
			if (frame.topic === feed) frames.push(frame);
		});
	}
};
const socket = role === 'cron' ? null : connect({ url: server.wsUrl });
const stores = {};
const feedFor = __stream('boards/feed', latest, true);
if (role === 'public' || role === 'viewer') {
	stores.feed = feedFor(board);
	stores.settings = __stream('boards/settings', { merge: 'set' }, true)(board);
	stores.numeric = __stream('boards/numeric', latest, true)('12');
	for (const store of Object.values(stores)) await store.attach();
}

async function until(check, description = role) {
	const deadline = Date.now() + 10000;
	while (!await check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + description + ': ' + JSON.stringify(snapshot()));
		await delay(10);
	}
}

function snapshot() {
	return { loads, answers, frames, diagnostics, feed: stores.feed?.current, settings: stores.settings?.current, numeric: stores.numeric?.current };
}

async function command({ action, label, count }) {
	if (action === 'write' || action === 'direct') return __rpc('boards/write')(label, action === 'direct');
	if (action === 'cron') {
		const done = Promise.withResolvers();
		__registerCron('boards/daily', live.cron('* * * * *', 'wake', ctx => {
			write(ctx, label).then(done.resolve, done.reject);
		}));
		try { await _tickCron(); return await done.promise; }
		finally { _clearCron(); }
	}
	if (action === 'offline') simulateOffline();
	if (action === 'resume') resumeOnline();
	if (action === 'logs') {
		const logs = {};
		for (const scope of [null, 'acme', 'globex']) {
			const entries = {};
			for (const [key, logical] of Object.entries(topics)) {
				const topic = wire(logical, scope);
				await until(async () => await replay.seq(topic) >= count, 'replay seq ' + count + ' on ' + topic);
				entries[key] = { epoch: await replay.currentEpoch(topic), events: await replay.since(topic, 0) };
			}
			logs[scope || 'public'] = entries;
		}
		return logs;
	}
	if (action === 'context') {
		const store = __stream('boards/context', latest, true)(board);
		try {
			await store.attach();
			await __rpc('boards/local')();
			await until(() => store.current.includes('exact'));
			return { diagnostics, events: await replay.since(wire(name + ':local:' + board, tenant), 0) };
		} finally { store.detach(); }
	}
	if (action === 'capacity') {
		for (let i = 1; i <= 1001; i += 5) {
			const group = [];
			for (let j = i; j < i + 5 && j <= 1001; j++) group.push(feedFor('board-' + String(j + 1000).padStart(4, '0')));
			try { await Promise.all(group.map(store => store.attach())); }
			finally { for (const store of group) store.detach(); }
		}
		return loads.feed;
	}
	if (action === 'clear') {
		for (const scope of [null, 'globex']) await replay.clearTopic(wire(topics.feed, scope));
		return true;
	}
	if (action === 'reset') await until(() => loads.feed > count && stores.feed.phase.current === 'attached');
	if (action === 'read' || action === 'resume') {
		const value = (tenant || 'public') + '-' + label;
		await until(() => stores.feed.current.includes(value) && stores.numeric.current.includes(value) && stores.settings.current === value);
	}
	if (action === 'raw') await until(() => stores.feed.current.includes((tenant || 'public') + '-' + label));
	return snapshot();
}

process.on('message', async request => {
	try {
		if (request.action === 'stop') {
			for (const store of Object.values(stores)) store.detach();
			socket?.close();
			await server.close();
			await bus.deactivate();
			replay.destroy();
			await redis.quit();
			process.disconnect();
			return;
		}
		process.send(await command(request));
	} catch (error) {
		process.send({ error: error.stack });
	}
});
process.send('ready');
