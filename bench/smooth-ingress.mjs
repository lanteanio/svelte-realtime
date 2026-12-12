// Node 22.15+, two checkouts with their dependencies installed:
// node bench/smooth-ingress.mjs --base ../before --rounds 6
// Add --mode hook to isolate the delegated path in its own fresh process.
// Use this checkout's adapter codec and authority in every arm. Include decode,
// routing, application and drain. Socket I/O and client encoding are excluded.
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import * as adapter from 'svelte-adapter-uws/plugins/smooth';
import { mockWs } from '../test/helpers/mock-ws.js';
import { mockPlatform } from '../test/helpers/mock-platform.js';

const { encodeSmoothCommandBatch } = await import(new URL('./codec.js', import.meta.resolve('svelte-adapter-uws/plugins/smooth')));
const { values } = parseArgs({ options: {
	base: { type: 'string' }, mode: { type: 'string' }, rounds: { type: 'string', default: '6' }, worker: { type: 'boolean' }
} });
const modes = ['literal', 'packed', 'dynamic', 'hook'];
if (values.mode) assert(modes.includes(values.mode));
const size = 8, warmup = 2048, frames = 16384;

async function measure() {
	const source = values.base ? pathToFileURL(resolve(values.base, 'src/server.js')) : new URL('../src/server.js', import.meta.url);
	const api = await import(source);
	const { _smoothTopics } = await import(new URL('./server/smooth.js', source));
	const { setRuntimeEnv, resetRuntimeEnv } = await import(new URL('./shared/runtime.js', source));
	let uuids = 0, reads = 0, promises = 0, ingress;
	setRuntimeEnv({
		rng: { uuid() { uuids++; return randomUUID(); } },
		timers: { set: fn => fn, clear() {} }
	}, { force: true });
	const runtime = { ...adapter, registerIngress(kind, spec) {
		if (kind === adapter.SMOOTH_COMMAND_CAPABILITY) ingress = spec;
	} };
	const rows = [];
	// Count Promise allocations in a separate sample so async_hooks does not
	// change the measured throughput. Count only those created on the callback stack.
	const counter = createHook({ init(_, type) { if (type === 'PROMISE') promises++; } });
	try {
		for (const mode of values.mode ? [values.mode] : modes) {
			api._setSmoothRuntime(runtime);
			let applied = 0, hooks = 0;
			const topic = 'board-' + mode;
			const dynamic = mode === 'dynamic', packed = mode === 'packed';
			const shape = api.live.smooth({
				topic: dynamic ? (_ctx, room) => 'board-' + room : topic, topicArgs: dynamic ? 1 : 0,
				initial: 0, apply(state, cmd) { applied++; return state + cmd.step; },
				wire: packed ? { command: { pack: cmd => cmd.step, unpack: step => ({ step }) } } : undefined
			});
			const sync = mode + '/board/__smooth/sync', path = mode + '/board/__smooth/command';
			api.__register(sync, shape.__smoothSync, mode);
			api.__register(path, shape.__smoothCommand, mode);
			const platform = mockPlatform();
			const ws = mockWs({ id: 'player' });
			const get = ws.getUserData;
			ws.getUserData = () => { reads++; return get(); };
			const message = mode === 'hook' ? api.createMessage({ beforeExecute() { hooks++; } }) : api.message;
			api.realtime({ message }).open(ws, { platform, message });
			const room = dynamic ? [mode] : [];
			message(ws, { data: new TextEncoder().encode(JSON.stringify({ rpc: sync, args: room, id: 'sync' })).buffer, platform });
			await setImmediate();
			assert.equal(platform.sent.find(m => m.event === 'sync')?.data?.data?.commandIngress, 1);
			const rec = _smoothTopics.get(topic);
			const target = { path, room };
			const input = Array.from({ length: frames + warmup }, (_, i) =>
				encodeSmoothCommandBatch([{ id: i + 1, cmd: packed ? 1 : { step: 1 } }]));
			async function run(first, end) {
				for (let i = first; i < end; i += size) {
					if (i === 0) counter.enable();
					for (let j = i; j < i + size; j++) ingress.route(ws, target, ingress.decode(input[j], 1), platform);
					if (i === 0) counter.disable();
					// Apply an identical scheduling boundary for delegated work.
					await setImmediate();
					rec.authority.drain();
				}
			}
			promises = 0;
			await run(0, warmup);
			assert.equal(applied, warmup);
			uuids = reads = applied = hooks = 0;
			const cpu = process.cpuUsage();
			const start = performance.now();
			await run(warmup, warmup + frames);
			const elapsed = performance.now() - start;
			const usage = process.cpuUsage(cpu);
			assert.equal(applied, frames);
			assert.equal(rec.authority.get('player').state, warmup + frames);
			assert.equal(hooks, mode === 'hook' ? frames : 0);
			rows.push({ mode, us: elapsed * 1000 / frames, cpu: (usage.user + usage.system) / frames,
				uuids: uuids / frames, reads: reads / frames, syncPromiseInits: promises / size });
			api._resetSmooth();
		}
	} finally {
		counter.disable();
		api._resetSmooth();
		api._setSmoothRuntime(null);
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
	assert(values.base, 'Specify --base <checkout>');
	const rounds = Number(values.rounds);
	assert(Number.isSafeInteger(rounds) && rounds > 0);
	const order = ['ABC', 'BCA', 'CAB', 'CBA', 'ACB', 'BAC'];
	const results = new Map();
	for (let round = 0; round < rounds; round++) {
		for (const arm of order[round % order.length]) {
			const args = [fileURLToPath(import.meta.url), '--worker'];
			if (arm !== 'C') args.push('--base', values.base);
			if (values.mode) args.push('--mode', values.mode);
			const rows = JSON.parse(execFileSync(process.execPath, args, {
				encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' }
			}));
			for (const { mode, ...values } of rows) {
				const key = mode + '-' + arm;
				if (!results.has(key)) results.set(key, []);
				results.get(key).push(values);
			}
		}
	}
	console.log(process.version, rounds, 'rounds,', frames, 'commands/run; median us, CPU us and counts per command. A/B baseline, C candidate.');
	console.table([...results].map(([arm, rows]) => ({
		arm, ...Object.fromEntries(Object.keys(rows[0]).map(key => [key, +median(rows.map(row => row[key])).toFixed(3)]))
	})));
}
