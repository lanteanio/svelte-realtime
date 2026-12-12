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
	'dynamic-hit', 'dynamic-miss', 'dynamic-tenant-hit', 'dynamic-tenant-miss'
];

async function runner(root, scenario) {
	const { live, _resetTransformRegistry, _resetRedactRegistry } = await import(new URL('src/server.js', root));
	const { _getCtxHelpers } = await import(new URL('src/server/ctx.js', root));
	const { _topicTransform } = await import(new URL('src/server/state.js', root));
	_resetTransformRegistry();
	_resetRedactRegistry();
	const active = scenario.includes('active');
	const hit = scenario.includes('hit');
	const transform = row => ({ id: row.id });
	if (scenario !== 'none') live.stream(scenario.startsWith('dynamic') ? (_ctx, id) => 'rows:' + id : 'rows:one', () => [], { transform });
	if (active) _topicTransform.set('rows:one', { transform, refcount: 1 });

	let sent, projected;
	const { publish, publishScoped } = _getCtxHelpers({
		publish(_topic, _event, row) {
			sent++;
			if (!row.secret) projected++;
			return true;
		}
	});
	const raw = { id: 1, secret: true };
	const logical = hit ? 'rows:one' : 'other:one';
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
