import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { afterEach, expect, it } from 'vitest';
import { live, realtime, publish, __register, setOperationalEventSink } from '../src/server.js';
import { WRAPPED_FOR_REPLAY, _resetReplayRouting } from '../src/server/replay-routing.js';
import { mockPlatform } from './helpers/mock-platform.js';

afterEach(() => { _resetReplayRouting(); });

const uuid = value => {
	if (!/^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)) throw new TypeError('Not an id');
	return value;
};
const TOPICS = { inbox: id => 'inbox:' + id, notes: id => `notes:${id}` };
const named = (kind, value) => (kind === 'vip' ? 'vip:' : 'std:') + value;
const mixed = value => typeof value === 'number' ? 'num:' + value : value;
const strict = value => {
	if (!/^[A-Z]{2}-[0-9]{9}$/.test(value)) throw new TypeError('Not a code');
	return 'strict:' + value;
};
const coded = value => /^[a-z]/i.test(value) ? 'log:' + value : 'other';
const chosen = value => value === 'vip' ? 'vip:1' : 'all:1';
const prefix = 'app';
let region, config;
const id = '5f0c2d0e-5d7c-4f4f-8f2e-aabbccddeeff';

async function start(streams, options, run, platform) {
	for (const [path, topic] of Object.entries(streams)) __register('startup/' + path, live.stream(topic, () => [], { replay: true }));
	const records = [];
	const restore = setOperationalEventSink(record => { if (record.event === 'replay.factory.unresolved') records.push(record); });
	const hooks = realtime({ subscribe: () => true, ...options });
	const replay = createReplay({ size: 10 });
	replay.shared = true;
	const server = await createTestServer({ handler: { ...hooks, init(ctx) { Object.assign(ctx.platform, { replay }, platform); return hooks.init(ctx); } } });
	try {
		await new Promise(resolve => setImmediate(resolve));
		await run(records.map(record => record.attributes.stream), replay, records, server.platform);
	} finally { await server.close(); restore(); }
}

it('names the replay streams it cannot tell apart before anything is published', async () => {
	await start({
		fine: (_ctx, value) => TOPICS.notes(uuid(value)),
		numeric: (_ctx, value) => live.topic`${prefix}:number:${Number(value)}`,
		user: ctx => 'user:' + ctx.user.id,
		inbox: ctx => TOPICS.inbox(ctx.user.id),
		constant: () => TOPICS.inbox('all'),
		box: ctx => ctx.user.box,
		// The variable can be set before the first publish.
		later: (_ctx, value) => region + ':' + value,
		tuned: ctx => config.prefix + ctx.user.id,
		kind: (_ctx, kind, value) => named(kind, value),
		mixed: (_ctx, value) => mixed(value),
		far: (ctx, value) => named(ctx.user.section, value),
		// Recognized by calls with the parts of a published name.
		strict: (_ctx, value) => strict(value),
		coded: (_ctx, value) => coded(value),
		chosen: (_ctx, value) => chosen(value),
		late: (_ctx, value) => Promise.resolve(value).then(uuid)
	}, {}, async (reported, replay, records) => {
		expect(reported).toEqual(['startup/inbox', 'startup/box', 'startup/mixed', 'startup/far', 'startup/coded', 'startup/late']);
		config = { prefix: 'tuned:' };
		publish('notes:' + id, 'set', 1);
		publish('user:u1', 'set', 2);
		publish('other:1', 'set', 3);
		expect(records.slice(6).map(record => record.attributes.stream)).toEqual(['startup/tuned']);
		expect(['notes:' + id, 'user:u1', 'other:1'].map(topic => replay.since(topic, 0).map(event => event.data))).toEqual([[1], [2], []]);
	});
});

it('names them when a shared store takes the place of a local one', async () => {
	await start({ box: ctx => ctx.user.box }, {}, (reported, replay, records, platform) => {
		publish('first:1', 'set', 1);
		expect(reported.concat(records)).toEqual([]);
		platform.replay = replay;
		publish('second:1', 'set', 1);
		expect(records.map(record => record.attributes.stream)).toContain('startup/box');
	}, { replay: createReplay({ size: 10 }) });
});

it('stays quiet when the platform stores every publish itself', async () => {
	await start({ box: ctx => ctx.user.box }, {}, reported => { expect(reported).toEqual([]); }, { [WRAPPED_FOR_REPLAY]: true });
});

it('stays quiet when a topicMetadata family answers for the names', async () => {
	await start({ box: ctx => ctx.user.box }, { topicMetadata: { families: [{ prefix: 'box:', replay: true }] } }, (reported, replay) => {
		expect(reported).toEqual([]);
		publish('box:u1', 'set', 1);
		expect(replay.since('box:u1', 0)).toHaveLength(1);
	});
});

it('says once at startup that a shared buffer does not tell pages about a lost event', async () => {
	const said = async (streams, platform) => {
		const records = [], restore = setOperationalEventSink(record => { if (record.event === 'replay.buffer.silent') records.push(record); });
		try {
			for (const path of streams) __register('silent/' + path, live.stream('silent:' + path, () => [], { replay: true }));
			for (let i = 0; i < 2; i++) await realtime({ subscribe: () => true }).init({ platform: Object.assign(mockPlatform(), platform) });
			await new Promise(resolve => setImmediate(resolve));
			return records.length;
		} finally { restore(); _resetReplayRouting(); }
	};
	const store = extra => ({ replay: { publish: async () => ({ outcome: 'committed', persisted: true, broadcasted: true }), ...extra } });
	expect(await said(['a'], store())).toBe(1);
	expect(await said(['b'], store({ tellsLostEvents: true }))).toBe(0);
	// The buffer of one process refuses nothing.
	expect(await said(['c'], { replay: createReplay({ size: 10 }) })).toBe(0);
	expect(await said(['d'], {})).toBe(0);
	expect(await said([], store())).toBe(0);
});
