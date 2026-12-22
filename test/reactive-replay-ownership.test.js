import { afterEach, expect, it } from 'vitest';
import { createReplay } from 'svelte-adapter-uws/plugins/replay';
import {
	live, __register, __registerAggregate, __registerDerived, _activateDerived, close, handleRpc,
	_prepareHmr, _resetAggregates, _resetRedactRegistry, _resetReplayRouting, setCronPlatform
} from '../src/server.js';
import { state } from '../src/server/state.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';
import { toArrayBuffer } from './helpers/encode.js';

afterEach(() => {
	setCronPlatform(null);
	state.derivedPlatform = null;
	_resetAggregates();
	_resetReplayRouting();
	_resetRedactRegistry();
	_prepareHmr();
});

function start() {
	const platform = mockPlatform();
	platform.replay = createReplay({ size: 20 });
	_activateDerived(platform);
	setCronPlatform(platform);
	return platform;
}

const reducers = { count: { init: () => 0, reduce: count => count + 1 } };

it.each(['tenant', 'shared'])('keeps %s reset aggregates out of a different stream replay buffer', async scope => {
	const platform = start();
	const prefix = scope === 'shared' ? '@s/' : '';
	// Both an exact declaration and a broad factory opt into replay.
	live.stream('stats/total', () => [], { scope, replay: true });
	live.stream((_ctx, name) => 'stats/' + name, () => [], {
		scope, replay: true, transform: row => ({ id: row.id })
	});
	__registerAggregate('all', live.aggregate('votes', reducers, {
		scope, topic: 'stats/total', forget: 'reset'
	}));
	__registerAggregate('windows', live.aggregate('votes', reducers, {
		scope, topic: 'stats/windows', forget: 'reset', windows: { all: { type: 'lifetime' } }
	}));
	__registerAggregate('public', live.aggregate('votes', reducers, {
		scope, topic: 'stats/public', forget: 'retain', replay: true, windows: { all: { type: 'lifetime' } }
	}));
	platform.publish(prefix + 'votes', 'add', { id: 1 });
	for (const topic of ['stats/total', 'stats/windows:all', 'stats/public:all']) {
		expect(platform.published.filter(p => p.topic === prefix + topic).map(p => p.data)).toEqual([{ count: 1 }]);
		const retained = await platform.replay.since(prefix + topic, 0);
		expect(retained.map(item => item.data)).toEqual(topic === 'stats/public:all' ? [{ count: 1 }] : []);
	}
});

it.each([false, true])('uses the configured derived replay setting (%s) and ignores unrelated factory policies', async replay => {
	const platform = start();
	const scope = 'shared';
	live.stream((_ctx, name) => 'stats/' + name, () => [], {
		scope, replay: true, transform: row => ({ id: row.id }), piiRedact: () => ({ other: true })
	});
	const summary = live.derived(['votes'], () => ({ count: 1 }), { scope, replay });
	__registerDerived('stats/summary', summary);
	const dynamic = live.derived(() => ['votes'], () => ({ count: 2 }), { scope, replay });
	__register('stats/detail', dynamic);
	__registerDerived('stats/detail', dynamic);
	const ws = mockWs({ id: 'alice' });
	handleRpc(ws, toArrayBuffer({ rpc: 'stats/detail', args: [], stream: true, id: 'join' }), platform);
	const reply = () => platform.sent.find(p => p.event === 'join' && p.data?.ok)?.data;
	await expect.poll(reply, { interval: 5 }).toBeDefined();
	platform.publish('@s/votes', 'add', { id: 1 });
	for (const [topic, count] of [['@s/stats/summary', 1], [reply().topic, 2]]) {
		await expect.poll(() => platform.published.filter(p => p.topic === topic).map(p => p.data), { interval: 5 })
			.toEqual([{ count }]);
		const retained = await platform.replay.since(topic, 0);
		expect(retained.map(item => item.data)).toEqual(replay ? [{ count }] : []);
	}
	close(ws, { platform });
});
