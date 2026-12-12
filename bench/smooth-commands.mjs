// node bench/smooth-commands.mjs [adapter-source-dir]
// Payload bytes only. The real predictor and channel flush three inputs per
// sample at 20 Hz. A modeled transport admits frames before its 50 ms tick
// and returns binding receipts after a configurable round trip.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compileModule } from 'svelte/compiler';

const source = new URL('../src/client-smooth.svelte.js', import.meta.url);
const { js } = compileModule(readFileSync(source, 'utf8'), { filename: 'client-smooth.svelte.js', generate: 'client' });
const code = js.code.replace(/from (['"])(svelte\/[^'"]+)\1/g, (_, quote, id) => 'from ' + JSON.stringify(import.meta.resolve(id)))
	.replace("'./client-runtime.js'", JSON.stringify(new URL('./client-runtime.js', source).href))
	.replace("'./client/smooth-cell-keys.js'", JSON.stringify(new URL('./client/smooth-cell-keys.js', source).href))
	.replace(/import \{ _setSmoothDegraded [^;]*;/, 'const _setSmoothDegraded = () => {};')
	.replace(/import \{ _devtoolsSmoothRegister [^;]*;/, 'const _devtoolsSmoothRegister = () => () => {};');
const { createSmoothView } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));

globalThis.WebSocket = class {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
	}
	send() {}
	close(code = 1000, reason = '') {
		this.readyState = 3;
		this.onclose?.({ code, reason });
	}
};
globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' } };
const entry = process.argv[2]
	? pathToFileURL(resolve(process.argv[2], 'plugins/smooth/client.js'))
	: new URL(import.meta.resolve('svelte-adapter-uws/plugins/smooth/client'));
const adapter = await import(entry.href);
const codec = await import(new URL('./codec.js', entry));
const { setRuntimeEnv } = await import(new URL('../../client-runtime.js', entry));
const { connect, status } = await import(new URL('../../client.js', entry));
const turn = () => new Promise(resolve => setImmediate(resolve));
let mono = 10000;
setRuntimeEnv({ clock: { now: () => mono, wallEpoch: () => mono, monotonic: () => mono } });
const connection = connect({ url: 'ws://localhost:5173/ws' });

async function measure(rtt, drop = 0, redundantCommands = 0) {
	const pending = [], admitted = [], listeners = new Set();
	let frames = 0, relative = 0, bytes = 0, json = 0, single = 0, batched = 0;
	const events = { subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); } };
	const network = {
		connect: () => connection,
		bindIngress(kind, target) {
			assert.equal(kind, 'smooth.command:2');
			const decoder = codec.createCommandV2DecoderState();
			return {
				live: () => true,
				dispose() {},
				send(version, payload) {
					frames++;
					bytes += payload.byteLength;
					if (!(payload[1] & codec.CMD_FLAG_ABSOLUTE)) relative++;
					if (frames === drop) return true; // shed before decode, with no receipt
					const batch = codec.decodeSmoothCommandV2(payload, decoder, version);
					assert.equal(batch.op, 'batch');
					for (const { id, input } of batch.entries) {
						assert.equal(id, input.index);
						if (id > (admitted.at(-1) ?? 0)) admitted.push(id);
					}
					pending.push({ due: mono + rtt, data: { binding: target.binding, id: batch.entries.at(-1).id } });
					return true;
				}
			};
		}
	};
	const rpc = {
		_sync: async () => ({ topic: 'board', you: 'local', t: mono, commandIngress: 2, states: [] }),
		_command: { fireAndForget() { json++; } }
	};
	const view = createSmoothView(adapter, network, rpc, { path: 'board/items/__smooth/command', room: [] }, status, events, {
		initial: { x: 0, y: 0 }, apply: state => ({ ...state, x: state.x + 1 }), mode: 'pull',
		binaryCommands: { version: 2, redundantCommands }, cmdRate: 20
	});
	try {
		await turn();
		assert.equal(view.self, 'local');
		const start = mono;
		for (let tick = 0; tick < 20; tick++) {
			const batch = [];
			for (let i = 1; i <= 3; i++) {
				const index = tick * 3 + i;
				mono = start + Math.round(index * 1000 / 60);
				while (pending[0]?.due <= mono) {
					const { data } = pending.shift();
					for (const fn of listeners) fn({ topic: '__smoothIngress', event: 'ack', data });
				}
				const cmd = { index };
				const id = view.command(cmd);
				assert.equal(id, index);
				batch.push({ id, cmd });
				single += codec.encodeSmoothCommandBatch([{ id, cmd }]).byteLength;
			}
			batched += codec.encodeSmoothCommandBatch(batch).byteLength;
			assert.equal(view.sample().local.state.x, (tick + 1) * 3);
		}
		if (typeof adapter.CMD_OP_ACTION === 'undefined') {
			assert.equal(json, 20);
			assert.equal(frames, 0);
			return console.log(JSON.stringify({ v1Single: single, v1Batched: batched, json, reason: 'Adapter lacks acknowledged action bindings' }));
		}
		assert.equal(json, 0);
		assert.equal(frames, 20);
		assert.equal(relative, redundantCommands || rtt > 50 ? 0 : drop ? 18 : 19);
		const ids = Array.from({ length: 60 }, (_, i) => i + 1);
		if (drop && !redundantCommands) ids.splice((drop - 1) * 3, 3);
		assert.deepEqual(admitted, ids);
		console.log(JSON.stringify({ rtt, drop, redundantCommands, frames, relative, admitted: admitted.length,
			v1Single: single, v1Batched: batched, v2Batched: bytes }));
	} finally { view.destroy(); }
}

try {
	await turn();
	await measure(60);
	if (typeof adapter.CMD_OP_ACTION !== 'undefined') {
		await measure(20);
		await measure(20, 2);
		await measure(20, 2, 3);
	}
} finally { connection.close(); }
