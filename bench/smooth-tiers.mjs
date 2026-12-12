// node bench/smooth-tiers.mjs [--sessions 3000 --visible 300] [--passes 16]
// One entity and one simulated subscriber per session. Exercise the installed
// authority, live.smooth sync, 60 Hz timer callbacks, 20 Hz publication gate,
// interest computation and delivery lists. The platform counts calls and
// logical update recipients. No codec, network, or client time is measured.
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { availableParallelism, loadavg } from 'node:os';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';
import { live, _resetSmooth, _setSmoothRuntime } from '../src/server.js';
import { _smoothTopics } from '../src/server/smooth.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';
import { mockWs } from '../test/helpers/mock-ws.js';

const { values } = parseArgs({ options: {
	sessions: { type: 'string' }, visible: { type: 'string' }, passes: { type: 'string', default: '16' },
	mode: { type: 'string' }
} });
const passes = Number(values.passes);
const modes = ['shared', 'plain', 'rings', 'hotspot'];
const sizes = values.sessions || values.visible
	? [[Number(values.sessions), Number(values.visible)]]
	: [[1000, 200], [3000, 150], [3000, 300]];
const inner = 100, radius = 700, nearest = 50, rate = 4;
const warmup = 8, stride = 3;
assert(Number.isSafeInteger(passes) && passes >= rate && passes % rate === 0 && (passes + warmup + 2) * stride / 8 < 500);
if (values.mode) assert(modes.includes(values.mode));
const round = value => +value.toFixed(3);

// Keep each cluster in one cell, far enough apart for both lanes to see
// exactly the same entities. Every viewer has its own moving center. Translating
// all positions together keeps distances and nearest-neighbour ties exact.
function layout(visible) {
	const ids = Array.from({ length: visible }, (_, i) => i);
	const x = i => 64 + (i % 20) * 24;
	const y = i => 64 + Math.floor(i / 20) * 24;
	const d2 = (i, j) => (x(i) - x(j)) ** 2 + (y(i) - y(j)) ** 2;
	const key = i => 'v' + String(i).padStart(6, '0');
	const initial = name => {
		const i = Number(name.slice(1)), local = i % visible;
		return { x: 4096 * Math.floor(i / visible) + x(local), y: y(local), asleep: false };
	};
	// Compute the expected 20/10 and 20/5 Hz split independently from the
	// library. Ties use fixed-width keys, so numeric and lexical order agree.
	const near = ids.map(i => new Set(ids.filter(j => d2(i, j) <= inner ** 2)));
	const ranked = ids.map(i => new Set(ids.filter(j => j !== i)
		.sort((a, b) => d2(i, a) - d2(i, b) || a - b).slice(0, nearest).concat(i)));
	const fullRate = (mode, i) => mode === 'rings' ? near[i] : ranked[i];
	const expected = (mode, i, j) => mode === 'plain' || mode === 'shared' || fullRate(mode, i).has(j)
		? passes : passes / (mode === 'rings' ? 2 : rate);
	return { key, initial, expected };
}

async function measure(n, visible, mode, { key, initial, expected }) {
	const shared = mode === 'shared', tiered = mode === 'rings' || mode === 'hotspot';
	const elision = shared || mode === 'hotspot';
	const subscriptions = new Map();
	const perSocket = new Uint32Array(n);
	const perCell = new Map();
	const calls = { sends: 0, publishes: 0, deliveries: 0, peak: 0 };
	const sample = new Map([0, visible >> 1, visible - 1].map(i => [i, new Uint32Array(visible)]));
	let tracking = false, asleep = false, changing = false, mono = 0, advances = 0;
	const platform = {
		subscribe(ws, topic) {
			if (!subscriptions.has(topic)) subscriptions.set(topic, new Set());
			subscriptions.get(topic).add(ws);
			ws.subscribe(topic);
			return null;
		},
		unsubscribe(ws, topic) {
			subscriptions.get(topic)?.delete(ws);
			return ws.unsubscribe(topic);
		},
		publishWire(topic, event, data) {
			if (event === 'entity-keys') return true;
			assert(shared && (event === 'update' || event === 'cell-batch'));
			const recipients = subscriptions.get(topic).size;
			assert.equal(recipients, visible);
			const count = event === 'update' ? 1 : data.entries.length;
			const total = (perCell.get(topic) ?? 0) + count;
			perCell.set(topic, total);
			calls.peak = Math.max(calls.peak, total);
			calls.publishes++;
			calls.deliveries += count * recipients;
			return true;
		},
		sendWire(ws, topic, event, data) {
			if (event !== 'ack') platform.sendWireBatch(ws, topic, event, [{ data }]);
			return 1;
		},
		sendWireBatch(ws, _topic, event, entries) {
			assert(!shared && event === 'update');
			calls.sends++;
			calls.peak = Math.max(calls.peak, perSocket[ws.index] += entries.length);
			calls.deliveries += entries.length;
			const hits = tracking && sample.get(ws.index);
			if (hits) for (const { data } of entries) hits[Number(data.key.slice(1))]++;
			return 1;
		}
	};
	const now = () => 1800000000000 + Math.floor(mono);
	setRuntimeEnv({ clock: { now, wallEpoch: now, monotonic: () => mono },
		timers: { set: fn => fn, clear() {} } }, { force: true });
	_setSmoothRuntime(smooth);
	try {
		const shape = live.smooth({
			topic: mode, tickMs: 1000 / 60, broadcastHz: 20, initial,
			apply: state => state,
			onMissing(state) {
				advances++;
				if (changing) {
					// Move rows past each other at different speeds, retaining
					// the same visibility while changing the nearest set.
					const start = Math.floor(state.x / 4096) * 4096 + 64;
					const dx = (Math.floor(state.y / 24) % 5 - 2) * 3 + 0.125;
					return { x: start + (state.x - start + dx + 480) % 480, y: state.y, asleep: false };
				}
				// Allocate a fresh object even in sleep. Reference equality alone
				// cannot explain a reduction in delivery while the token is stable.
				return { x: state.x + (asleep ? 0 : 0.125), y: state.y, asleep };
			},
			interest: {
				cell: 1024, radius, position: state => state,
				...(shared || tiered ? { cells: true } : {}),
				...(tiered && { perViewer: true }),
				...(mode === 'rings' && { lod: [{ within: inner, rate: 1 }, { within: radius, rate: 2 }] }),
				...(mode === 'hotspot' && { hotspot: { nearest, rate } }),
				...(elision && { sleepKey: state => state.asleep ? 1 : null })
			}
		});
		const sockets = [];
		for (let i = 0; i < n; i++) {
			const user = { id: key(i) };
			const ws = Object.assign(mockWs(user), { index: i });
			const reply = await shape.__smoothSync({ platform, user, ws });
			assert.equal(reply.cells === 1, shared);
			sockets.push(ws);
		}
		const room = _smoothTopics.get(mode);
		// Activate once. All subsequent changes come from onMissing, including
		// the owner's copy. Exclude join, initial commands and acks from timing.
		for (let i = 0; i < n; i++) room.authority.enqueue(key(i), [{ id: 1, cmd: 1 }], sockets[i]);
		function pass() {
			calls.sends = calls.publishes = calls.deliveries = calls.peak = 0;
			perSocket.fill(0);
			perCell.clear();
			const before = performance.now();
			for (let k = 0; k < stride; k++) {
				mono = room.tickDue;
				room.timer();
			}
			const ms = performance.now() - before;
			return ms;
		}
		pass();
		assert.equal(calls.deliveries, n * visible, 'first sight');
		const first = calls.peak;
		for (let i = 0; i < warmup; i++) pass();
		function series(phase) {
			const times = [];
			let updates = 0, peak = 0, sends = 0, publishes = 0;
			advances = 0;
			const cpu = process.cpuUsage();
			for (let i = 0; i < passes; i++) {
				times.push(pass());
				updates += calls.deliveries;
				peak = Math.max(peak, calls.peak);
				sends += calls.sends;
				publishes += calls.publishes;
			}
			const usage = process.cpuUsage(cpu);
			assert.equal(advances, passes * stride * n);
			times.sort((a, b) => a - b);
			return {
				phase, updates, averagePerViewer: round(updates / n / passes), peakPerViewer: peak,
				publishes, sends, meanMs: round(times.reduce((a, b) => a + b) / passes),
				medianMs: round((times[passes / 2 - 1] + times[passes / 2]) / 2),
				maxMs: round(times.at(-1)), over50ms: times.filter(t => t > 50).length,
				cpuMsPerPass: round((usage.user + usage.system) / 1000 / passes)
			};
		}
		tracking = true;
		const moving = series('moving');
		tracking = false;
		let total = 0;
		for (let i = 0; i < visible; i++) {
			for (let j = 0; j < visible; j++) {
				total += expected(mode, i, j);
				if (!shared && sample.has(i)) assert.equal(sample.get(i)[j], expected(mode, i, j), mode + ' cadence');
			}
		}
		assert.equal(moving.updates, total * (n / visible));
		if (mode === 'hotspot') assert.equal(moving.peakPerViewer, nearest + 1 + Math.ceil((visible - nearest - 1) / rate));
		const result = { n, visible, mode, first, moving };
		if (elision) {
			asleep = true;
			result.sleepMs = round(pass());
			assert.equal(calls.deliveries, n * visible, 'sleep transition');
			result.sleepPerViewer = calls.peak;
			result.sleeping = series('sleeping');
			assert.equal(result.sleeping.updates, 0);
			asleep = false;
			result.wakeMs = round(pass());
			assert.equal(calls.deliveries, n * visible, 'wake transition');
			result.wakePerViewer = calls.peak;
		}
		if (mode === 'hotspot') {
			// A nearest-set change can alter the slot distribution. Report its
			// observed peak separately from the fixed-geometry calculation.
			changing = true;
			result.changing = series('changing');
			assert(result.changing.updates >= n * passes * (nearest + 1));
			assert(result.changing.peakPerViewer <= visible);
		}
		console.log(JSON.stringify(result));
	} finally {
		_resetSmooth();
		_setSmoothRuntime(null);
		resetRuntimeEnv();
	}
}

console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch,
	parallelism: availableParallelism(), load1m: loadavg()[0], sessions: sizes, passes, warmup,
	tickHz: 60, broadcastHz: 20, inner, radius, nearest, rate, transport: 'counting sink' }));
for (const [n, visible] of sizes) {
	assert(Number.isSafeInteger(n) && n > 0 && n % visible === 0 && Number.isInteger(visible) && visible > nearest && visible <= 300);
	const plan = layout(visible);
	for (const mode of values.mode ? [values.mode] : modes) await measure(n, visible, mode, plan);
}
