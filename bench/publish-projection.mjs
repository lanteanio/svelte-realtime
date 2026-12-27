// Run node bench/publish-projection.mjs [path-to-before-checkout].
// Both checkouts need installed dependencies. Run ctx.publish on the adapter's
// test server, including projection and serialization, with no socket traffic.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.NODE_ENV = 'production';
const current = new URL('../', import.meta.url);
const roots = process.argv[2] ? [pathToFileURL(resolve(process.argv[2]) + '/'), current] : [current];
const count = 500_000;
const scenarios = [
	'none', 'static-active-hit', 'static-active-miss',
	'static-hit', 'static-miss', 'static-tenant-hit', 'static-tenant-miss',
	'dynamic-hit', 'dynamic-miss', 'dynamic-tenant-hit', 'dynamic-tenant-miss',
	'static-active-hit-list', 'coalesce', 'reduce', 'compute'
];

/** One event through the reducers of an aggregate, and its computed fields. */
async function aggregateRunner(root, scenario) {
	const { _reduceAggregate, _computeAggregateState } = await import(new URL('src/server/reactive.js', root));
	const reducers = scenario === 'reduce'
		? { count: { reduce: n => n + 1 }, last: { reduce: (_last, _event, row) => ({ id: row.id }) } }
		: { avg: { compute: state => state.total / state.count }, top: { compute: state => ({ id: state.count }) } };
	const entry = { _reducerEntries: Object.entries(reducers), _generation: 0, _generationChanged: null };
	const holder = { state: { count: 1, total: 1, last: null }, privacy: null };
	const row = { id: 1 };
	return () => {
		const start = performance.now();
		if (scenario === 'reduce') for (let i = 0; i < count; i++) _reduceAggregate(entry, holder, 'set', row, 0, null);
		else for (let i = 0; i < count; i++) holder.state = _computeAggregateState(holder.state, reducers, entry._reducerEntries);
		const ns = (performance.now() - start) * 1e6 / count;
		assert.equal((scenario === 'reduce' ? holder.state.last : holder.state.top).id, 1);
		return ns;
	};
}

// Replacing platform.publish would measure the path for an application
// wrapper. Observe the serialized frames at the relay instead.
async function open(root) {
	const { realtime } = await import(new URL('src/server.js', root));
	const require = createRequire(new URL('package.json', root));
	const { createTestServer } = await import(pathToFileURL(require.resolve('svelte-adapter-uws/testing')));
	const relay = { sent: 0, last: null };
	const server = await createTestServer({
		host: '127.0.0.1',
		handler: realtime(),
		__onPublish(frame) {
			relay.sent += frame.kind === 'publishBatched' ? frame.events.length : 1;
			relay.last = frame;
		}
	});
	return { root, server, relay };
}

async function runner({ root, server, relay }, scenario) {
	if (scenario === 'reduce' || scenario === 'compute') return aggregateRunner(root, scenario);
	const { live, _resetTransformRegistry, _resetRedactRegistry } = await import(new URL('src/server.js', root));
	const { _getCtxHelpers } = await import(new URL('src/server/ctx.js', root));
	const { _topicTransform, _topicCoalesce } = await import(new URL('src/server/state.js', root));
	_resetTransformRegistry();
	_resetRedactRegistry();
	const active = scenario.includes('active');
	const hit = scenario.includes('hit');
	const transform = row => ({ id: row.id });
	const coalesce = scenario === 'coalesce';
	const list = scenario.endsWith('list');
	if (scenario !== 'none' && !coalesce) live.stream(scenario.startsWith('dynamic') ? (_ctx, id) => 'rows:' + id : 'rows:one', () => [], { transform });
	if (active) _topicTransform.set('rows:one', { transform, refcount: 1 });
	_topicCoalesce.delete('rows:one');
	if (coalesce) _topicCoalesce.set('rows:one', { coalesceBy: row => row.id, onError: null, ws: new Set() });

	const { publish, publishScoped } = _getCtxHelpers(server.platform);
	const one = { id: 1, secret: true };
	const raw = list ? Array(10).fill(one) : one;
	const logical = coalesce || hit ? 'rows:one' : 'other:one';
	const wire = '@t/tenant/' + logical;
	const send = scenario.includes('tenant')
		? () => publishScoped(wire, 'set', raw, undefined, logical)
		: () => publish(logical, 'set', raw);
	return async () => {
		relay.sent = 0;
		const start = performance.now();
		// Give the server its normal microtask to send each group of events.
		for (let i = 0; i < count; i++) {
			send();
			if (i % 20 === 19) await null;
		}
		const ns = (performance.now() - start) * 1e6 / count;
		assert.equal(relay.sent, count);
		assert.equal(relay.last.kind, coalesce ? 'coalesced' : 'publishBatched');
		const frame = coalesce ? relay.last : relay.last.events.at(-1);
		assert.equal(frame.topic, scenario.includes('tenant') ? wire : logical);
		const row = coalesce ? JSON.parse(frame.json) : JSON.parse(frame.env).data;
		if (root === current || active || !hit) assert.deepEqual(row, !hit ? raw : list ? Array(10).fill({ id: 1 }) : { id: 1 });
		return ns;
	};
}

const servers = [];
try {
	for (const root of roots) servers.push(await open(root));
	console.log('Node', process.version, process.platform, 'ns/op, median of 11 x', count, roots.length === 2 ? '(before, current)' : '(current)');
	for (const scenario of scenarios) {
		const jobs = await Promise.all(servers.map(entry => runner(entry, scenario)));
		const samples = jobs.map(() => []);
		const order = jobs.map((_, i) => i);
		for (let i = 0; i < 15; i++) {
			for (const ix of order) {
				const ns = await jobs[ix]();
				if (i >= 4) samples[ix].push(ns);
			}
			order.reverse();
		}
		console.log(scenario, ...samples.map(arr => arr.sort((a, b) => a - b)[5].toFixed(2)));
	}
} finally {
	await Promise.all(servers.map(({ server }) => server.close()));
}
