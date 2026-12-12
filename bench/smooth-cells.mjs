// Run from the repository root with Node 22.15+:
//   node bench/smooth-cells.mjs --base <git-revision> [--players 128] [--rounds 2]
// For a V8 profile of a single run: node --cpu-prof bench/smooth-cells.mjs --worker --mode mixed
//
// Compare the actual smooth module against the same checkout with just that
// file loaded from git. Separate processes isolate the V8 heap and module
// caches. ABBA order alternates which implementation runs first. No network,
// rendering, or game-specific logic: elapsed and CPU times are for the server
// handlers, authority, real cell placements and in-memory socket memberships.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mockWs } from '../test/helpers/mock-ws.js';

function option(key, fallback) {
	const index = process.argv.indexOf(key);
	if (index === -1) return fallback;
	assert(process.argv[index + 1], 'Missing value for ' + key);
	return process.argv[index + 1];
}

const players = Number(option('--players', 128));
const rounds = Number(option('--rounds', 2));
const base = option('--base', undefined);
const modes = ['steady', 'crossing', 'center', 'mixed', 'pan', 'dense'];
const only = option('--mode', undefined);
if (only) assert(modes.includes(only));
assert(Number.isSafeInteger(players) && players > 0);
assert(Number.isSafeInteger(rounds) && rounds > 0);

async function measure() {
	if (base || process.argv.includes('--worktree')) {
		const url = new URL('../src/server/smooth.js', import.meta.url).href;
		// Both arms must use the same loader. V8 can optimize an identical
		// source differently when it is loaded directly from disk.
		const source = base
			? execFileSync('git', ['show', '--no-textconv', base + ':src/server/smooth.js'], { encoding: 'utf8' })
			: readFileSync(new URL(url), 'utf8');
		registerHooks({
			load(id, context, next) {
				return id === url ? { format: 'module', source, shortCircuit: true } : next(id, context);
			}
		});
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
	_setSmoothRuntime(runtime);
	const rows = [];
	try {
		for (const mode of only ? [only] : modes) {
			const n = mode === 'pan' ? 1 : players;
			const topic = 'bench-' + mode;
			let adds = 0, drops = 0, updates = 0, frames = 0;
			const platform = {
				publishWire(_topic, event, data, codec) {
					if (event === 'update') updates++;
					if (event === 'cell-batch') {
						for (const entry of data.entries) if (!entry.remove) updates++;
					}
					if (mode === 'dense') assert(codec.encode(event, data));
					frames++;
					return true;
				},
				publish() { frames++; return true; },
				sendWire() { return 1; },
				send() { return 1; },
				subscribe(ws, topic) { adds++; ws.subscribe(topic); return null; },
				unsubscribe(ws, topic) { drops++; return ws.unsubscribe(topic); }
			};
			const shape = live.smooth({
				topic, tickMs: 50,
				initial: key => mode === 'dense' ? { x: 0, y: 0 } : { x: Number(key) % 32 * 256, y: (Number(key) >> 5) * 256 },
				apply: (_, cmd) => cmd,
				interest: { cells: true, radius: 768, cell: 256, position: state => state }
			});
			const clients = [];
			for (let i = 0; i < n; i++) {
				const id = String(i);
				const ctx = { user: { id }, ws: mockWs({ id }), platform };
				await shape.__smoothSync(ctx);
				clients.push(ctx);
			}
			const rec = _smoothTopics.get(topic);
			function tick() {
				now = rec.tickDue;
				rec.timer();
			}
			tick();
			const spectator = { user: { id: 'viewer' }, ws: mockWs({ id: 'viewer' }), platform };
			async function run(from, count) {
				for (let i = from; i < from + count; i++) {
					if (mode === 'pan') {
						// Snake through 200 x 200 distinct centers, exactly seven cells
						// apart. All 1,960,000 desired cells are inside the cache domain.
						const row = Math.floor(i / 200);
						const col = row % 2 ? 199 - i % 200 : i % 200;
						await shape.__smoothCenter(spectator, { x: col * 7 * 256, y: row * 7 * 256 });
						continue;
					}
					const move = mode === 'crossing' ? i * 256 : i % 160;
					for (let j = 0; j < n; j++) {
						const x = mode === 'dense' ? move : (j % 32) * 256 + move, y = mode === 'dense' ? 0 : (j >> 5) * 256;
						if (mode !== 'center') await shape.__smoothCommand(clients[j], [{ id: i + 1, cmd: { x, y } }]);
						// Three center reports per authoritative tick simulate 60 Hz
						// center reports alongside the 20 Hz command stream.
						const reports = mode === 'center' ? 1 : mode === 'mixed' ? 3 : 0;
						for (let k = 0; k < reports; k++) await shape.__smoothCenter(clients[j], { x: x + k, y });
					}
					if (mode !== 'center') tick();
				}
			}
			const warmup = mode === 'pan' ? 20000 : 64;
			const count = mode === 'pan' ? 20000 : 256;
			await run(0, warmup);
			adds = drops = updates = frames = 0;
			const cpu = process.cpuUsage();
			const start = performance.now();
			await run(warmup, count);
			const elapsed = performance.now() - start;
			const usage = process.cpuUsage(cpu);
			const expected = count * n;
			assert.equal(updates, mode === 'pan' || mode === 'center' ? 0 : expected);
			if (mode === 'pan' || mode === 'crossing') assert(adds && drops);
			else assert.equal(adds + drops, 0);
			if (mode === 'center' || mode === 'mixed') assert.equal(rec.cells.centers.size, n);
			if (mode === 'pan') assert(spectator.ws.isSubscribed('__smoothcell:' + topic + '#0,1393'));
			rows.push({ mode, operations: expected, adds, drops, updates, frames, elapsed, cpu: (usage.user + usage.system) / 1000 });
			_resetSmooth();
			_setSmoothRuntime(runtime);
		}
	} finally {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
	}
	return rows;
}

function median(samples) {
	const sorted = samples.slice().sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

if (process.argv.includes('--worker')) {
	console.log(JSON.stringify(await measure()));
} else {
	assert(base, 'Pass --base <git-revision> to compare with the current source');
	console.log({ node: process.version, platform: process.platform, arch: process.arch, players, rounds, base });
	const runs = { base: [], current: [] };
	for (let round = 0; round < rounds; round++) {
		for (const variant of ['base', 'current', 'current', 'base']) {
			const args = [fileURLToPath(import.meta.url), '--worker', '--players', String(players)];
			if (variant === 'base') args.push('--base', base);
			else args.push('--worktree');
			if (only) args.push('--mode', only);
			const rows = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
			runs[variant].push(rows);
			console.log(variant, JSON.stringify(rows));
		}
	}
	console.table(runs.base[0].map((row, i) => {
		const { mode, operations, adds, drops, updates } = row;
		for (const run of [...runs.base, ...runs.current]) {
			const sample = run[i];
			assert.deepEqual([sample.mode, sample.operations, sample.adds, sample.drops, sample.updates],
				[mode, operations, adds, drops, updates]);
		}
		const wall = variant => median(runs[variant].map(run => run[i].elapsed));
		const cpu = variant => median(runs[variant].map(run => run[i].cpu));
		return {
			mode, operations,
			baseMs: wall('base').toFixed(2), currentMs: wall('current').toFixed(2),
			speedup: (wall('base') / wall('current')).toFixed(2),
			baseCpuMs: cpu('base').toFixed(2), currentCpuMs: cpu('current').toFixed(2)
		};
	}));
}
