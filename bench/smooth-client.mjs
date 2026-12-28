// node --expose-gc --max-semi-space-size=32 bench/smooth-client.mjs [adapter-source-dir]
// Interleaved measurements through the compiled Svelte facade. The frame
// scheduler, socket and clock are deterministic. No browser or drawing costs.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PerformanceObserver } from 'node:perf_hooks';
import { compileModule } from 'svelte/compiler';
import { MockWebSocket } from '../test/helpers/mock-websocket.js';

if (!global.gc) throw new Error('Run with node --expose-gc');
const source = new URL('../src/client-smooth.svelte.js', import.meta.url);
const { js } = compileModule(readFileSync(source, 'utf8'), { filename: 'client-smooth.svelte.js', generate: 'client' });
// Isolate the same external health and devtools integrations as the facade tests.
const code = js.code.replace(/from (['"])(svelte\/[^'"]+)\1/g, (_, quote, id) => 'from ' + JSON.stringify(import.meta.resolve(id)))
	.replace("'./client-runtime.js'", JSON.stringify(new URL('./client-runtime.js', source).href))
	.replace("'./client/smooth-cell-keys.js'", JSON.stringify(new URL('./client/smooth-cell-keys.js', source).href))
	.replace(/import \{ _setSmoothDegraded [^;]*;/, 'const _setSmoothDegraded = () => {};')
	.replace(/import \{ _devtoolsSmoothRegister [^;]*;/, 'const _devtoolsSmoothRegister = () => () => {};');
const { SmoothEntity } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

let nextFrame, mono;
globalThis.WebSocket = MockWebSocket;
globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' } };
globalThis.requestAnimationFrame = cb => { nextFrame = cb; return 1; };
globalThis.cancelAnimationFrame = id => { if (id === 1) nextFrame = undefined; };

const entry = process.argv[2]
	? pathToFileURL(resolve(process.argv[2], 'plugins/smooth/client.js'))
	: new URL(import.meta.resolve('svelte-adapter-uws/plugins/smooth/client'));
const { createSmoothChannel } = await import(entry.href);
const { setRuntimeEnv } = await import(new URL('../../client-runtime.js', entry));
const { connect, status } = await import(new URL('../../client.js', entry));
const turn = () => new Promise(resolve => setImmediate(resolve));
mono = 10000;
setRuntimeEnv({ clock: { now: () => mono + 40000, wallEpoch: () => mono + 40000, monotonic: () => mono } });
const connection = connect({ url: 'ws://localhost:5173/ws' });
let collections = 0;
const observer = new PerformanceObserver(list => { collections += list.getEntries().length; });
observer.observe({ entryTypes: ['gc'] });

const frames = 32;
function median(values) {
	values.sort((a, b) => a - b);
	return (values[11] + values[12]) / 2;
}

async function measure(peers) {
	mono = 10000;
	const states = Array.from({ length: peers }, (_, i) => ({
		key: 'u' + i,
		state: { x: i, y: i + 5, hp: 75, vx: 0.5, vy: 1, name: 'peer' + i, score: 23, team: i % 2, active: true }
	}));
	function channel(mode) {
		return createSmoothChannel({
			mode, initial: { x: 0, y: 0 }, apply: state => state, interpolationMs: 75,
			transport: {
				sendCommand() {},
				sync: async () => ({ topic: 'arena', you: 'me', t: mono + 40000, states })
			}
		});
	}
	const pull = SmoothEntity.pull(channel('pull'), status);
	await turn();
	assert.equal(pull.self, 'me', 'pull catalog was not delivered');
	assert.equal(nextFrame, undefined);
	const push = new SmoothEntity(channel('push'), status);
	await turn();
	try {
		assert.equal(push.self, 'me', 'push catalog was not delivered');
		const [socket] = MockWebSocket.sockets;
		// Hold both channels midway between real samples so every frame
		// interpolates the same moving entities, with no ingress in the timing.
		for (const step of [50, 100]) {
			mono = 10000 + step;
			for (const { key, state } of states) {
				socket.receive({
					topic: '__smooth:arena', event: 'update', t: 50000 + step,
					data: { key, data: { ...state, x: state.x + step, y: state.y + step } }
				});
			}
		}
		let checksum = 0;
		function draw(key, x, y, state) { checksum += x + y + state.hp; }
		function drawSnapshot(state, key) { draw(key, state.x, state.y, state); }
		function pushFrame() { nextFrame(); push.remote.forEach(drawSnapshot); }
		function pullFrame() { pull.sample(draw); }
		function empty() {}
		function run(fn) {
			checksum = 0;
			for (let i = 0; i < frames; i++) fn();
			return checksum;
		}
		const expected = run(pushFrame);
		assert.equal(push.remote.size, peers);
		for (const { key, state } of states) {
			const peer = push.remote.get(key);
			assert.equal(peer.x, state.x + 25);
			assert.equal(peer.y, state.y + 25);
			assert.equal(peer.hp, state.hp);
		}
		assert.equal(run(pullFrame), expected);
		const previous = push.remote;
		pushFrame();
		assert.notEqual(previous, push.remote);
		const rows = { empty: [], push: [], pull: [], pushControl: [] };
		const order = [['empty', empty], ['push', pushFrame], ['pull', pullFrame], ['pushControl', pushFrame]];
		for (let i = 0; i < 120; i++) for (const [, fn] of order) run(fn);

		let accepted = 0;
		for (let attempt = 0; accepted < 24 && attempt < 96; attempt++) {
			global.gc();
			await turn();
			await turn();
			const before = collections;
			const group = [];
			for (const [label, fn] of order) {
				const start = process.memoryUsage().heapUsed;
				const t = performance.now();
				const sum = run(fn);
				const us = (performance.now() - t) * 1000 / frames;
				const bytes = (process.memoryUsage().heapUsed - start) / frames;
				assert.equal(sum, label === 'empty' ? 0 : expected);
				group.push({ label, us, bytes });
			}
			order.reverse();
			await turn();
			await turn();
			if (collections !== before || group.some(row => row.bytes < 0)) continue;
			for (const row of group) rows[row.label].push(row);
			accepted++;
		}
		assert.equal(accepted, 24, 'Expected 24 matched groups without garbage collection');
		for (const [driver, samples] of Object.entries(rows)) {
			console.log(JSON.stringify({
				peers, driver, frames, groups: accepted, checksum: driver === 'empty' ? 0 : expected,
				medianBytesPerFrame: median(samples.map(s => s.bytes)),
				medianUsPerFrame: Number(median(samples.map(s => s.us)).toFixed(2))
			}));
		}
	} finally {
		pull.destroy();
		push.destroy();
		// The shared scheduler may have requested one last frame before teardown.
		const pending = nextFrame;
		nextFrame = undefined;
		pending?.();
		assert.equal(nextFrame, undefined, 'destroyed channel scheduled another frame');
	}
}

try {
	await turn();
	for (const n of [100, 150]) await measure(n);
} finally {
	observer.disconnect();
	connection.close();
}
