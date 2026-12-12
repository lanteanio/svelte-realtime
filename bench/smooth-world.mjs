// Node 22.15+, from the repo root: node bench/smooth-world.mjs --base <git-revision>
// Swap only smooth.js. Each isolated process runs real adapter drains. Rotate
// the order of baseline, identical control and candidate to expose host noise.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mockWs } from '../test/helpers/mock-ws.js';

const { values } = parseArgs({ options: {
	base: { type: 'string' }, rounds: { type: 'string', default: '6' }, worker: { type: 'boolean' }
} });
const rounds = Number(values.rounds);
assert(Number.isSafeInteger(rounds) && rounds > 0);

async function measure() {
	if (values.base) {
		const url = new URL('../src/server/smooth.js', import.meta.url).href;
		const source = execFileSync('git', ['show', '--no-textconv', values.base + ':src/server/smooth.js'], { encoding: 'utf8' });
		registerHooks({ load: (id, context, next) => id === url ? { format: 'module', source, shortCircuit: true } : next(id, context) });
	}
	const { live, _resetSmooth, _setSmoothRuntime } = await import('../src/server.js');
	const { _smoothTopics } = await import('../src/server/smooth.js');
	const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/shared/runtime.js');
	const runtime = await import('svelte-adapter-uws/plugins/smooth');
	let now = 10000;
	setRuntimeEnv({
		clock: { now: () => now, wallEpoch: () => now, monotonic: () => now },
		timers: { set: callback => callback, clear() {} }
	}, { force: true });
	const rows = [];
	try {
		for (const [mode, n] of [['world', 500], ['world', 2000], ['cells', 1000], ['cells', 3000]]) {
			_setSmoothRuntime(runtime);
			let positions = 0, updates = 0;
			const cells = mode === 'cells';
			const topic = mode + '-' + n;
			const keys = Array.from({ length: n }, (_, i) => String(i));
			const platform = {
				publishWire(_topic, event) { if (event === 'update') updates++; return true; },
				sendWire() { return 1; }, send() { return 1; },
				subscribe(ws, topic) { ws.subscribe(topic); return null; },
				unsubscribe(ws, topic) { return ws.unsubscribe(topic); }
			};
			const shape = live.smooth({
				topic, tickMs: 16, broadcastHz: 20,
				initial: key => ({ x: Number(key) * 512, y: 0 }),
				apply: (state, cmd) => ({ x: state.x + cmd, y: state.y }),
				interest: cells ? { cells: true, radius: 100, cell: 256, position(state) { positions++; return state; } } : undefined,
				onTick: cells ? undefined : world => {
					for (let i = 0; i < n; i++) {
						const key = keys[i];
						world.set(key, { x: i, y: 1 });
						if (i % 10 === 0) {
							world.remove(key);
							world.ensure(key, { x: i, y: 2 });
						}
					}
				}
			});
			const sockets = keys.map(id => mockWs({ id }));
			const start = performance.now();
			for (let i = 0; i < (cells ? n : 1); i++) {
				await shape.__smoothSync({ user: { id: keys[i] }, ws: sockets[i], platform });
			}
			const joinMs = performance.now() - start;
			const rec = _smoothTopics.get(topic);
			if (cells) rows.push({ name: topic + '-joins', us: joinMs * 1000 / n, positions });
			else for (let i = 1; i < n; i++) rec.authority.ensure(keys[i], sockets[i], { x: i, y: 0 });
			// Enqueue outside the timer. Measure only world.run for scripted
			// writes, and the complete server tick for moving cell subscribers.
			const warmup = cells ? 30 : 10;
			const ticks = cells ? 90 : 30;
			let elapsed = 0;
			for (let tick = 0; tick < warmup + ticks; tick++) {
				if (tick === warmup) positions = updates = 0;
				for (let i = 0; i < n; i++) {
					const entity = rec.authority.get(keys[i]);
					rec.authority.enqueue(keys[i], [{ id: tick + 1, cmd: 4 }], entity.ws);
				}
				const drain = cells ? null : rec.authority.drain();
				now = rec.tickDue;
				const start = performance.now();
				if (cells) rec.timer();
				else rec.world.run(drain.updates, drain.acks, now);
				if (tick >= warmup) elapsed += performance.now() - start;
				if (drain) {
					assert.equal(drain.acks.length, n);
					assert.equal(drain.updates.length, n);
					assert.equal(drain.updates.at(-1).state.y, 2);
					assert.equal(drain.acks.find(ack => ack.key === keys[n - 1]).state.y, 1);
				}
			}
			if (cells) assert.equal(updates, n * ticks / 3);
			rows.push({ name: topic + '-tick', us: elapsed * 1000 / ticks, positions });
			_resetSmooth();
		}
	} finally {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
	}
	return rows;
}

function median(samples) {
	const sorted = samples.toSorted((a, b) => a - b);
	return (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;
}

if (values.worker) {
	console.log(JSON.stringify(await measure()));
} else {
	assert(values.base, 'Specify --base <git-revision>');
	const order = ['ABC', 'BCA', 'CAB', 'CBA', 'ACB', 'BAC'];
	const results = new Map();
	for (let round = 0; round < rounds; round++) {
		for (const arm of order[round % order.length]) {
			const args = [fileURLToPath(import.meta.url), '--worker'];
			if (arm !== 'C') args.push('--base', values.base);
			const rows = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
			for (const { name, us, positions } of rows) {
				if (!results.has(name)) results.set(name, { A: [], B: [], C: [], positions: {} });
				const row = results.get(name);
				row[arm].push(us);
				row.positions[arm] = positions;
			}
		}
	}
	console.log(process.version, values.base, rounds, 'rounds, median us per join or tick, position calls per measured run');
	console.table([...results].map(([name, row]) => ({
		name, base: median(row.A).toFixed(2), control: median(row.B).toFixed(2), candidate: median(row.C).toFixed(2),
		basePositions: row.positions.A, candidatePositions: row.positions.C
	})));
}
