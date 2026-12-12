// Node 22.15+ and the native adapter. Run from the checkout under test:
//   node bench/smooth-ingest.mjs --repo . --base a9ae4c74 > ingest.jsonl
//   node bench/smooth-ingest.mjs --base c88925d9 --rounds 1 --frames 2000
// A is the named git revision, B the working sources alongside this script.
// Each leg starts a fresh production server on loopback. The parent prepares
// frames outside the timer. Wall time includes client sends, scheduling,
// application and the final acknowledgement. CPU covers the server only.
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { arch, availableParallelism, loadavg, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';

const { values } = parseArgs({ options: {
	repo: { type: 'string', default: '.' }, base: { type: 'string', default: 'a9ae4c74' },
	rounds: { type: 'string', default: '3' }, frames: { type: 'string', default: '20000' },
	warmup: { type: 'string', default: '10000' }, arm: { type: 'string' }
} });
const frames = Number(values.frames), warmup = Number(values.warmup), rounds = Number(values.rounds);
for (const n of [frames, warmup, rounds]) assert(Number.isSafeInteger(n) && n > 0);
const total = frames + warmup;
assert(total < 2 ** 32);
const codecUrl = import.meta.resolve('svelte-adapter-uws/plugins/smooth');
const git = (...args) => execFileSync('git', ['-C', values.repo, ...args], { encoding: 'utf8' }).trimEnd();
const sync = 'board/items/__smooth/sync', path = 'board/items/__smooth/command';
const room = ['main'];

// Load the whole baseline module graph, including files moved since then.
// The benchmark, runtime and installed adapter are identical in both arms.
function baseline() {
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

async function serve() {
	if (values.arm === 'A') baseline();
	const { createTestServer } = await import('svelte-adapter-uws/testing');
	const { live, realtime, __register, _setSmoothRuntime, _resetSmooth } = await import('../src/server.js');
	_setSmoothRuntime(smooth);
	let applied = 0, mismatches = 0;
	const scene = live.smooth({
		topic: (_ctx, name) => 'items:' + name, topicArgs: 1,
		tickMs: 5, queueCap: total, initial: 0,
		apply(state, cmd) {
			if (cmd.step !== ++applied) mismatches++;
			return state + cmd.step;
		}
	});
	__register(sync, scene.__smoothSync, 'board');
	__register(path, scene.__smoothCommand, 'board');
	const server = await createTestServer({ host: '127.0.0.1', handler: realtime() });
	try {
		process.send({ url: server.wsUrl });
		await once(process, 'message');
		assert.equal(applied, warmup);
		const cpu = process.cpuUsage();
		process.send({ ready: true });
		await once(process, 'message');
		const { user, system } = process.cpuUsage(cpu);
		assert.equal(applied, total);
		assert.equal(mismatches, 0, 'Command skipped, duplicated or out of order');
		process.send({ applied: applied - warmup, user, system });
	} finally {
		_resetSmooth();
		await server.close();
	}
}

async function inputs() {
	const { buildBinaryFrame } = await import(new URL('../../runtime/wire.js', codecUrl));
	const { encodeSmoothCommandBatch } = await import(new URL('./codec.js', codecUrl));
	const json = [], binary = [];
	for (let id = 1; id <= total; id++) {
		const batch = [{ id, cmd: { step: id } }];
		json.push(JSON.stringify({ rpc: path, args: [...room, batch] }));
		binary.push(buildBinaryFrame(1, 1, id, encodeSmoothCommandBatch(batch)));
	}
	return { json, binary };
}

async function measure(arm, revision, input) {
	const args = ['--arm', arm, '--repo', values.repo, '--base', revision,
		'--frames', String(frames), '--warmup', String(warmup)];
	const child = fork(fileURLToPath(import.meta.url), args, {
		env: { ...process.env, NODE_ENV: 'production' }, windowsHide: true,
		stdio: ['ignore', 2, 2, 'ipc'] // Keep adapter diagnostics out of JSONL.
	});
	let ws, start, elapsed;
	try {
		return await new Promise((resolve, reject) => {
			let result, lastAck = 0;
			const timeout = setTimeout(() => child.kill(), 90000);
			child.on('error', reject);
			child.on('exit', code => {
				clearTimeout(timeout);
				if (code !== 0 || !result) reject(new Error('Server exited (' + code + '), last ack ' + lastAck + '/' + total));
				else resolve(result);
			});
			function send(first, end) {
				for (let i = first; i < end; i++) ws.send(input[i]);
			}
			child.on('message', data => {
				if (data.ready) {
					start = performance.now();
					send(warmup, total);
					return;
				}
				if (!data.url) {
					result = { ...data, wallNs: elapsed * 1e6 / frames, cpuNs: (data.user + data.system) * 1000 / frames };
					ws.close();
					return;
				}
				ws = new WebSocket(data.url);
				ws.onerror = () => reject(new Error('WebSocket failure'));
				ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', caps: ['wire.ingress:1'] }));
				ws.onmessage = ({ data }) => {
					const msg = JSON.parse(data);
					if (msg.type === 'ingress-ok') {
						ws.send(JSON.stringify({ rpc: sync, args: room, id: 'join' }));
					} else if (msg.topic === '__rpc' && msg.event === 'join') {
						assert.equal(msg.data.ok, true, JSON.stringify(msg.data));
						ws.send(JSON.stringify({ type: 'ingress-bind', id: 1, kind: 'smooth.command:1', target: { path, room } }));
					} else if (msg.type === 'ingress-bound' && msg.id === 1) {
						send(0, warmup);
					} else if (msg.topic === '__smooth:items:main' && msg.event === 'ack') {
						lastAck = msg.data.id;
						if (lastAck === warmup) child.send('warm');
						if (lastAck === total) {
							elapsed = performance.now() - start;
							child.send('done');
						}
					}
				};
			});
		});
	} finally {
		ws?.close();
		if (child.exitCode === null) child.kill();
	}
}

if (values.arm) {
	assert(values.arm === 'A' || values.arm === 'B');
	process.on('disconnect', () => process.exit());
	await serve();
	process.disconnect();
} else {
	const revision = git('rev-parse', '--verify', '--end-of-options', values.base + '^{commit}');
	const adapter = JSON.parse(readFileSync(new URL('../../../package.json', codecUrl), 'utf8')).version;
	console.log(JSON.stringify({ revision, adapter, node: process.version, os: platform(), arch: arch(),
		parallelism: availableParallelism(), frames, warmup, rounds, order: 'ABBA' }));
	const data = await inputs();
	const rows = [];
	for (let block = 1; block <= rounds; block++) {
		for (const [leg, arm] of [...'ABBA'].entries()) {
			const lanes = leg % 2 ? ['binary', 'json'] : ['json', 'binary'];
			for (const lane of lanes) {
				const load = loadavg()[0];
				const result = await measure(arm, revision, data[lane]);
				const row = { block, leg: leg + 1, arm, lane, load, ...result };
				rows.push(row);
				console.log(JSON.stringify(row));
			}
		}
	}
	for (const lane of ['json', 'binary']) for (const key of ['wallNs', 'cpuNs']) {
		const summary = { lane, key };
		for (const arm of ['A', 'B']) {
			const v = rows.filter(r => r.arm === arm && r.lane === lane).map(r => r[key]).sort((a, b) => a - b);
			summary[arm] = { median: (v[v.length / 2 - 1] + v[v.length / 2]) / 2,
				mean: v.reduce((sum, n) => sum + n, 0) / v.length, min: v[0], max: v.at(-1) };
		}
		summary.deltaPct = summary.A.median > 0 ? (summary.B.median / summary.A.median - 1) * 100 : null;
		console.log(JSON.stringify(summary));
	}
}
