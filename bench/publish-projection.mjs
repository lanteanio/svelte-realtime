// Run node bench/publish-projection.mjs [path-to-before-checkout].
// Both checkouts need installed dependencies. Measure the actual publish
// helpers with a synchronous sink, keeping transport costs out of the samples.
import assert from 'node:assert/strict';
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

async function runner(root, scenario) {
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
	if (coalesce) _topicCoalesce.set('rows:one', { coalesceBy: row => row.id, onError: null, ws: new Set([{}]) });

	let sent, projected;
	const { publish, publishScoped } = _getCtxHelpers({
		publish(_topic, _event, row) {
			sent++;
			if (!(list ? row[0] : row).secret) projected++;
			return true;
		}
	});
	const one = { id: 1, secret: true };
	const raw = list ? Array(10).fill(one) : one;
	const logical = coalesce || hit ? 'rows:one' : 'other:one';
	const wire = '@t/tenant/' + logical;
	const loop = scenario.includes('tenant')
		? () => { for (let i = 0; i < count; i++) publishScoped(wire, 'set', raw, undefined, logical); }
		: () => { for (let i = 0; i < count; i++) publish(logical, 'set', raw); };
	return () => {
		sent = projected = 0;
		const start = performance.now();
		loop();
		const ns = (performance.now() - start) * 1e6 / count;
		assert.equal(sent, count);
		if (root === current || active || !hit) assert.equal(projected, hit ? count : 0);
		return ns;
	};
}

console.log('Node', process.version, process.platform, 'ns/op, median of 11 x', count, roots.length === 2 ? '(before, current)' : '(current)');
for (const scenario of scenarios) {
	const jobs = await Promise.all(roots.map(root => runner(root, scenario)));
	const samples = jobs.map(() => []);
	const order = jobs.map((_, i) => i);
	for (let i = 0; i < 15; i++) {
		for (const ix of order) {
			const ns = jobs[ix]();
			if (i >= 4) samples[ix].push(ns);
		}
		order.reverse();
	}
	console.log(scenario, ...samples.map(arr => arr.sort((a, b) => a - b)[5].toFixed(2)));
}
