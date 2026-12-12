// node bench/replay-routing.mjs [baseline-checkout] [rounds] [iterations]
// Compare the actual context publish paths. The transport counts calls but
// performs no I/O. Run each variant in a fresh process to isolate registries.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scenarios = [
	'tenant miss', 'tenant equal-length miss', 'tenant hit', 'plain miss', 'plain hit',
	'bare miss', 'tenant none', 'bare none', 'bare factory miss', 'bare wire miss', 'bare redact miss',
	'transport plain', 'transport inherited', 'transport error'
];

async function prepare(root, scenario) {
	const from = name => import(pathToFileURL(resolve(root, 'src', name)).href);
	const { live, LiveError } = await from('server.js');
	if (scenario.startsWith('transport')) {
		const { realtimeTransport } = await from('hooks.js');
		const { LiveError: transport } = realtimeTransport();
		const hit = scenario.endsWith('error');
		const value = hit ? new LiveError('VALIDATION', 'invalid')
			: scenario.endsWith('plain') ? { id: 1 } : Object.create({ id: 2 });
		return n => {
			let matches = 0;
			for (let i = 0; i < n; i++) if (transport.encode(value)) matches++;
			assert.equal(matches, hit ? n : 0);
		};
	}
	const { _buildCtx, _getCtxHelpers } = await from('server/ctx.js');
	const { _setTenantResolver } = await from('server/tenant.js');
	const { _registerReplayTopic } = await from('server/replay-routing.js');
	const tenant = scenario.startsWith('tenant');
	const bare = scenario.startsWith('bare');
	const hit = scenario.endsWith('hit');
	const topic = hit ? 'orders' : scenario.includes('equal-length') ? 'prices' : 'notifications';
	if (!bare) _setTenantResolver(() => tenant ? 'north' : null);
	if (scenario.includes('redact')) live.stream((_ctx, id) => 'orders:' + id, () => [], { piiRedact: data => data });
	else if (scenario.includes('wire')) _registerReplayTopic('@t/north/orders');
	else if (!scenario.endsWith('none')) {
		live.stream(scenario.includes('factory') ? (_ctx, id) => 'orders:' + id : 'orders', () => [], { replay: true });
	}
	const committed = { outcome: 'committed', persisted: true, broadcasted: true };
	let buffered, direct;
	const platform = {
		publish() { direct++; return true; },
		replay: { publish() { buffered++; return committed; } }
	};
	const { publish } = _buildCtx({ id: 'alice' }, {}, platform, _getCtxHelpers(platform), null);
	const row = { id: 1 };
	return n => {
		buffered = direct = 0;
		for (let i = 0; i < n; i++) publish(topic, 'created', row);
		assert.equal(buffered, hit ? n : 0);
		assert.equal(direct, hit ? 0 : n);
	};
}

if (process.argv[2] === '--worker') {
	const run = await prepare(process.argv[3], process.argv[4]);
	const n = Number(process.argv[5]);
	run(50000);
	const start = process.hrtime.bigint();
	run(n);
	console.log(Number(process.hrtime.bigint() - start) / n);
} else {
	const current = fileURLToPath(new URL('../', import.meta.url));
	const roots = process.argv[2] ? [resolve(process.argv[2]), current] : [current];
	const rounds = Number(process.argv[3] ?? 7);
	const count = Number(process.argv[4] ?? 400000);
	console.log(process.version, process.platform, 'median [min,max] ns/call', { roots, rounds, count });
	for (const scenario of scenarios) {
		const samples = roots.map(() => []);
		const order = roots.map((_, i) => i);
		for (let i = 0; i < rounds; i++) {
			for (const index of order) {
				const value = Number(execFileSync(process.execPath, [
					fileURLToPath(import.meta.url), '--worker', roots[index], scenario, String(count)
				], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } }));
				assert(Number.isFinite(value));
				samples[index].push(value);
			}
			order.reverse();
		}
		console.log(scenario, ...samples.map(row => {
			row.sort((a, b) => a - b);
			const median = (row[Math.floor((rounds - 1) / 2)] + row[Math.floor(rounds / 2)]) / 2;
			return median.toFixed(1) + ' [' + row[0].toFixed(1) + ',' + row.at(-1).toFixed(1) + ']';
		}));
	}
}
