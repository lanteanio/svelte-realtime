// Node 22.15+, from the repo root: node bench/smooth-acks.mjs --rounds 10
// A fresh process per arm, alternating AB / BA. The baseline uses its own
// server sources with the same installed adapter and driver as the candidate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { mockWs } from '../test/helpers/mock-ws.js';

const { values } = parseArgs({ options: {
	base: { type: 'string', default: 'a9ae4c74' },
	repo: { type: 'string', default: '.' },
	rounds: { type: 'string', default: '10' },
	players: { type: 'string', default: '1000' },
	ticks: { type: 'string', default: '360' },
	arm: { type: 'string' }
} });
const n = Number(values.players), ticks = Number(values.ticks), rounds = Number(values.rounds);
for (const value of [n, ticks, rounds]) assert(Number.isSafeInteger(value) && value > 0);
assert(ticks % 3 === 0, 'Choose a multiple of three ticks');
const git = (...args) => execFileSync('git', ['-C', values.repo, ...args], { encoding: 'utf8' });
const cases = [
	{ name: 'default' },
	{ name: 'broadcast20', broadcastHz: 20 },
	{ name: 'ack20', broadcastHz: 20, ackHz: 20 },
	{ name: 'catchup3', broadcastHz: 20, burst: 3 }
];

async function worker() {
	const baseline = values.arm === 'baseline';
	if (baseline) {
		const root = new URL('../src/', import.meta.url).href;
		registerHooks({
			resolve(specifier, context, next) {
				if (specifier.startsWith('.')) {
					const url = new URL(specifier, context.parentURL).href;
					if (url.startsWith(root)) return { url, shortCircuit: true };
				}
				return next(specifier, context);
			},
			load(url, context, next) {
				if (!url.startsWith(root)) return next(url, context);
				const source = git('show', '--no-textconv', values.base + ':src/' + url.slice(root.length));
				return { format: 'module', source, shortCircuit: true };
			}
		});
	}
	const { live, _resetSmooth, _setSmoothRuntime } = await import('../src/server.js');
	const { _smoothTopics } = await import('../src/server/smooth.js');
	const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/shared/runtime.js');
	const { SmoothEncodeDict } = await import(new URL('./codec.js', import.meta.resolve('svelte-adapter-uws/plugins/smooth')).href);
	const results = [];
	for (const { name, broadcastHz, ackHz, burst = 1 } of cases) {
		let mono = 0, installs = 0, clears = 0, sends = 0, bytes = 0, updates = 0;
		const now = () => 1800000000000 + Math.floor(mono);
		setRuntimeEnv({
			clock: { now, monotonic: () => mono, wallEpoch: now },
			timers: {
				set(fn) { installs++; return fn; },
				clear() { clears++; }
			}
		}, { force: true });
		_setSmoothRuntime(smooth);
		const platform = {
			subscribe(ws, topic) { ws.subscribe(topic); return null; },
			publishWire(_topic, event) { if (event === 'update') updates++; return true; },
			sendWire(ws, _topic, event, data, codec) {
				const frame = codec.encode(event, data, ws.dict);
				bytes += frame.byteLength;
				ws.last = data.id;
				sends++;
				return 1;
			}
		};
		const period = 1000 / 60;
		const scene = live.smooth({
			topic: name, tickMs: period, broadcastHz,
			...(!baseline && ackHz && { ackHz }),
			...(burst > 1 && { maxCommandsPerTick: 1 }),
			initial: { x: 0, y: 1 },
			apply: (state, cmd) => ({ x: state.x + cmd, y: 1 })
		});
		const sockets = Array.from({ length: n }, (_, i) => Object.assign(mockWs({ id: String(i) }), { dict: new SmoothEncodeDict(now) }));
		await scene.__smoothSync({ platform, ws: sockets[0], user: sockets[0].getUserData() });
		const rec = _smoothTopics.get(name);
		const keys = sockets.map(ws => ws.getUserData().id);
		for (let i = 1; i < n; i++) rec.authority.ensure(keys[i], sockets[i], { x: 0, y: 1 });
		let id = 0;
		function run(steps) {
			let tickMs = 0;
			for (let tick = 0; tick < steps; tick += burst) {
				const batch = Array.from({ length: burst }, () => ({ id: ++id, cmd: 1 }));
				for (let i = 0; i < n; i++) rec.authority.enqueue(keys[i], batch, sockets[i]);
				mono = rec.tickDue + period * (burst - 1) + 0.001;
				const start = performance.now();
				rec.timer();
				tickMs += performance.now() - start;
			}
			return tickMs;
		}
		run(90);
		installs = clears = sends = bytes = updates = 0;
		const cpuStart = process.cpuUsage();
		const tickMs = run(ticks);
		const cpu = process.cpuUsage(cpuStart);
		const cpuMs = (cpu.user + cpu.system) / 1000;
		assert.equal(sends, n * ticks / (baseline ? 1 : ackHz ? 3 : burst));
		assert.equal(updates, n * ticks / (broadcastHz ? 3 : 1));
		assert.equal(installs, ticks / (baseline ? 1 : burst));
		assert.equal(clears, baseline ? ticks - ticks / burst : 0);
		assert(sockets.every(ws => ws.last === id));
		assert(keys.every(key => rec.authority.get(key).state.x === id));
		results.push({ name, tickMs, cpuMs, sends, bytes, installs, clears });
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
	}
	return results;
}

function median(rows, key) {
	const list = rows.map(r => r[key]).sort((a, b) => a - b);
	return +((list[(list.length - 1) >> 1] + list[list.length >> 1]) / 2).toFixed(2);
}
if (values.arm) {
	console.log(JSON.stringify(await worker()));
} else {
	const revision = git('rev-parse', '--verify', '--end-of-options', values.base + '^{commit}').trim();
	console.log(process.version, { revision, rounds, players: n, ticks, warmup: 90 });
	const runs = {};
	for (let round = 0; round < rounds; round++) {
		for (const arm of round % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate']) {
			const args = [fileURLToPath(import.meta.url), '--arm', arm, '--repo', values.repo, '--base', revision,
				'--players', String(n), '--ticks', String(ticks)];
			const results = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }));
			for (const row of results) (runs[row.name + '/' + arm] ??= []).push(row);
			console.log(round + 1, arm, JSON.stringify(results));
		}
	}
	// tickMs measures callbacks. cpuMs includes enqueuing the identical inputs.
	// sends counts sendWire calls with real per-player encoding. No sockets,
	// kernel writes, network or broadcast serialization are included.
	console.table(Object.entries(runs).map(([name, rows]) => ({
		name, samples: rows.length, ...Object.fromEntries(['tickMs', 'cpuMs', 'sends', 'bytes', 'installs', 'clears'].map(k => [k, median(rows, k)]))
	})));
}
