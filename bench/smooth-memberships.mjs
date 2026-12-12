// Node 22.15+, from the repo root. Keep the adapter and benchmark identical.
// node bench/smooth-memberships.mjs --revision a9ae4c74
// node bench/smooth-memberships.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { mockWs } from '../test/helpers/mock-ws.js';
import * as smooth from 'svelte-adapter-uws/plugins/smooth';

const { values } = parseArgs({ options: {
	revision: { type: 'string' }, samples: { type: 'string', default: '7' }
} });
const samples = Number(values.samples);
assert(Number.isSafeInteger(samples) && samples > 0);

// Load the whole server from the selected revision, including modules whose
// exports changed. All git reads and imports happen outside measured work.
if (values.revision) {
	const root = new URL('../src/', import.meta.url).href;
	const rev = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', values.revision + '^{commit}'], { encoding: 'utf8' }).trim();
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
			const path = 'src/' + url.slice(root.length);
			const source = execFileSync('git', ['show', '--no-textconv', rev + ':' + path], { encoding: 'utf8' });
			return { format: 'module', source, shortCircuit: true };
		}
	});
}
const { live, _resetSmooth, _setSmoothRuntime } = await import('../src/server.js');
const { _smoothTopics, _drainSmoothOnClose } = await import('../src/server/smooth.js');
const { _presenceRef } = await import('../src/server/state.js');
const { _clusterPresenceList } = await import('../src/server/presence.js');
const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/shared/runtime.js');

async function run(n) {
	const keys = Array.from({ length: n }, (_, i) => 'player-' + i);
	const rooms = keys.map((_, i) => 'room-' + (i % (n / 20)));
	const sockets = keys.map(id => mockWs({ id }));

	// Each local join inserts its member and asks for that room's roster.
	let members = 0;
	let start = performance.now();
	for (let i = 0; i < n; i++) {
		_presenceRef.set(rooms[i] + '\0' + keys[i], { data: i });
		members += (await _clusterPresenceList(null, rooms[i])).length;
	}
	const joins = performance.now() - start;
	assert.equal(members, n * 21 / 2);
	_presenceRef.clear();

	// Distribute joins evenly over rooms of 20, then time only the close
	// storm. Synchronous owner replies avoid measuring network latency.
	let handlers, leaves = 0;
	const platform = {
		subscribe(ws, topic) { ws.subscribe(topic); return null; },
		publishWire() { return true; }, sendWire() { return 1; },
		smooth: {
			ownershipVersion: 1, instanceId: 'edge',
			acquireOwner: async () => null, renewOwner: async () => null, releaseOwner() {},
			onMessage(value) { handlers = value; },
			requestSync(topic, key, origin, corr) { handlers.onSyncReply(topic, corr, { ack: 0, states: [] }, '1'); },
			relayLeave() { leaves++; }
		}
	};
	const room = live.smooth({ topic: (_, name) => name, topicArgs: 1, initial: {}, apply: state => state });
	for (let i = 0; i < n; i++) {
		await room.__smoothSync({ platform, ws: sockets[i], user: sockets[i].getUserData() }, rooms[i]);
	}
	assert.equal(_smoothTopics.size, n / 20);
	start = performance.now();
	for (const ws of sockets) _drainSmoothOnClose(ws);
	const closes = performance.now() - start;
	assert.equal(leaves, n);
	assert.equal(_smoothTopics.size, 0);

	// Time world.report via world.set with one pending update and ack per
	// key produced by the real adapter. The authority drain is setup work.
	delete platform.smooth;
	const scene = live.smooth({
		topic: 'world', initial: {}, apply: () => ({ tick: 0 }),
		onTick(world) { for (const key of keys) world.set(key, { tick: 1 }); }
	});
	await scene.__smoothSync({ platform, ws: sockets[0], user: sockets[0].getUserData() });
	const rec = _smoothTopics.get('world');
	for (let i = 0; i < n; i++) {
		if (i) rec.authority.ensure(keys[i], sockets[i], {});
		rec.authority.enqueue(keys[i], [{ id: 1, cmd: {} }], sockets[i]);
	}
	const { updates, acks } = rec.authority.drain();
	assert.equal(updates.length, n);
	assert.equal(acks.length, n);
	start = performance.now();
	rec.world.run(updates, acks, 1000);
	const tick = performance.now() - start;
	assert.equal(updates.length, n);
	assert(acks.every(ack => ack.state.tick === 1));
	_resetSmooth();
	return { joins, closes, tick };
}

_setSmoothRuntime(smooth);
setRuntimeEnv({ timers: { set: fn => fn, clear() {} } }, { force: true });
try {
	for (let i = 0; i < 4; i++) await run(500);
	const rows = [];
	for (const n of [500, 1000, 2000, 3000]) {
		const runs = [];
		for (let i = 0; i < samples; i++) runs.push(await run(n));
		const median = key => {
			const sorted = runs.map(run => run[key]).sort((a, b) => a - b);
			return +((sorted[(samples - 1) >> 1] + sorted[samples >> 1]) / 2).toFixed(3);
		};
		rows.push({ n, rooms: n / 20, localJoinMs: median('joins'), edgeCloseMs: median('closes'), worldSetMs: median('tick') });
	}
	console.log(process.version, values.revision ?? 'working tree', 'median total ms across', samples, 'samples after 4 warmups at 500');
	console.table(rows);
} finally {
	_resetSmooth();
	_setSmoothRuntime(null);
	resetRuntimeEnv();
}
