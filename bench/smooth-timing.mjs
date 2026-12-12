// Node 22.15+ from the repository root
// node bench/smooth-timing.mjs --base HEAD [--ticks 1000000] [--rounds 2]
// Pass --current <revision> to compare two historical implementations.
// Compare Smooth schedulers on the same installed runtime. Each process runs
// actual room callbacks with deterministic simulated time. Only performance.now
// and process.cpuUsage use real time. No network, sleeps or timing thresholds.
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

const base = option('--base');
const current = option('--current');
const ticks = Number(option('--ticks', 1000000));
const rounds = Number(option('--rounds', 2));
assert(Number.isSafeInteger(ticks) && ticks > 0);
assert(Number.isSafeInteger(rounds) && rounds > 0);

// Read the historical module graph in one batch. The original timing work
// predates several exports consumed by today's src/server.js.
function readRevision(revision) {
	const names = execFileSync('git', ['ls-tree', '-r', '--name-only', revision, 'src/'], { encoding: 'utf8' })
		.split('\n').filter(name => name.endsWith('.js'));
	const blobs = execFileSync('git', ['cat-file', '--batch'], {
		input: names.map(name => revision + ':' + name + '\n').join(''), maxBuffer: Infinity
	});
	const modules = new Map();
	let offset = 0;
	for (const name of names) {
		const header = blobs.indexOf(10, offset);
		const size = Number(blobs.toString('utf8', offset, header).split(' ')[2]);
		assert(Number.isSafeInteger(size), 'Missing source ' + name);
		modules.set(name, blobs.toString('utf8', header + 1, header + 1 + size));
		offset = header + 2 + size;
	}
	return modules;
}

async function measure() {
	const revision = base && readRevision(base);
	const root = new URL('../src/', import.meta.url);
	// Resolve historical relative imports against the same revision even
	// when the file has since moved. Run both arms through the same loader.
	registerHooks({
		resolve(id, context, next) {
			if (context.parentURL?.startsWith(root.href) && id.startsWith('.')) {
				return { url: new URL(id, context.parentURL).href, shortCircuit: true };
			}
			return next(id, context);
		},
		load(id, context, next) {
			if (!id.startsWith(root.href) || !id.endsWith('.js')) return next(id, context);
			const source = revision
				? revision.get('src/' + id.slice(root.href.length))
				: readFileSync(new URL(id), 'utf8');
			return { format: 'module', source, shortCircuit: true };
		}
	});
	const { live, _resetSmooth, _setSmoothRuntime } = await import('../src/server.js');
	const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/shared/runtime.js');
	const runtime = await import('svelte-adapter-uws/plugins/smooth');
	let now = 0, due, fire;
	setRuntimeEnv({
		clock: { monotonic: () => now, wallEpoch: () => now + 100000 },
		timers: {
			set(fn, delay) { due = now + delay; fire = fn; return fn; },
			clear() { fire = null; }
		}
	}, { force: true });
	const rows = [];
	try {
		for (const mode of ['steady', 'stall', 'overrun']) {
			_setSmoothRuntime(runtime);
			let count = 0, world;
			const room = live.smooth({
				topic: 'clock-' + mode, tickMs: 20, initial: { x: 0 },
				apply: state => state,
				onTick(current) {
					world = current;
					count++;
					if (mode === 'overrun') now += 25;
					return true;
				}
			});
			const user = { id: 'player' };
			const platform = {
				subscribe(ws, topic) { ws.subscribe(topic); return null; },
				publishWire() { return true; }, sendWire() { return 1; }
			};
			await room.__smoothSync({ ws: mockWs(user), user, platform });
			function run(target) {
				let callbacks = 0;
				while (count < target) {
					// Drop one whole tick with a fractional remainder. Finish
					// catching up before the next simulated scheduling pause.
					now = mode === 'stall' && due > now ? due + 2045 : due;
					const callback = fire;
					fire = null;
					callback();
					if (++callbacks > target) throw new Error('Smooth tick loop did not advance');
				}
				return callbacks;
			}
			run(20000);
			const before = count;
			const previous = world.tickHealth?.();
			const cpu = process.cpuUsage();
			const start = performance.now();
			const callbacks = run(before + ticks);
			const elapsed = performance.now() - start;
			const used = process.cpuUsage(cpu);
			const health = world.tickHealth?.();
			const work = count - before;
			const dropped = health ? health.droppedTicks - previous.droppedTicks : null;
			const backoffs = health ? health.overrunBackoffs - previous.overrunBackoffs : null;
			rows.push({ mode, work, callbacks, dropped, backoffs,
				nsPerTick: elapsed * 1e6 / work, cpuNsPerTick: (used.user + used.system) * 1e3 / work });
			_resetSmooth();
		}
	} finally {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
	}
	return rows;
}

if (process.argv.includes('--worker')) {
	console.log(JSON.stringify(await measure()));
} else {
	assert(base, 'Pass --base <git-revision> to compare with the current source');
	console.log({ node: process.version, platform: process.platform, arch: process.arch, base, current: current ?? 'worktree', ticks, rounds });
	const samples = { base: [], current: [] };
	for (let i = 0; i < rounds; i++) {
		for (const variant of ['base', 'current', 'current', 'base']) {
			const args = [fileURLToPath(import.meta.url), '--worker', '--ticks', String(ticks)];
			const revision = variant === 'base' ? base : current;
			if (revision) args.push('--base', revision);
			samples[variant].push(JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' })));
		}
	}
	console.table(samples.current[0].map(({ mode, work, callbacks, dropped, backoffs }, i) => {
		const median = (variant, measure) => {
			const sorted = samples[variant].map(result => result[i][measure]).sort((a, b) => a - b);
			return ((sorted[rounds - 1] + sorted[rounds]) / 2).toFixed(1);
		};
		return { mode, work, callbacks, baseDropped: samples.base[0][i].dropped, dropped, backoffs,
			baseNs: median('base', 'nsPerTick'), currentNs: median('current', 'nsPerTick'),
			baseCpuNs: median('base', 'cpuNsPerTick'), currentCpuNs: median('current', 'cpuNsPerTick') };
	}));
}
