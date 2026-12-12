// node bench/crdt-wire.mjs --base <git-revision> [--rounds 9] (Node 22.15+)
// Upstream includes the update envelope, encode, decode and owning copy.
// Fanout measures one publish's shared codec work, with and without a text
// subscriber. Socket I/O, network latency and the replica merge are excluded.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { parseArgs } from 'node:util';
import { createCrdtWireCodec, decodeCrdtIngressUpdate, encodeCrdtIngressUpdate } from 'svelte-adapter-uws/plugins/crdt';

const { values } = parseArgs({ options: { base: { type: 'string' }, rounds: { type: 'string', default: '9' } } });
const rounds = Number(values.rounds);
assert(values.base && Number.isSafeInteger(rounds) && rounds > 0, 'Specify --base <git-revision> and positive --rounds');
const codecUrl = import.meta.resolve('svelte-adapter-uws/plugins/crdt');
const { buildBinaryFrame, parseBinaryFrame } = await import(new URL('../../runtime/wire.js', codecUrl));

// Expose the private publish path in memory only. Use the same installed
// codec in both revisions so the measured change belongs to this package.
async function publisher(revision) {
	const url = new URL('../src/server/crdt.js', import.meta.url);
	const source = revision
		? execFileSync('git', ['show', '--no-textconv', revision + ':src/server/crdt.js'], { encoding: 'utf8' })
		: readFileSync(url, 'utf8');
	url.searchParams.set('bench', revision || 'working-tree');
	const hooks = registerHooks({
		load(id, context, next) {
			return id === url.href ? {
				format: 'module', shortCircuit: true,
				source: source + '\nexport { _publishUpdate }; export const wrap = typeof _docWireCodec === "function" ? _docWireCodec : c => c;'
			} : next(id, context);
		}
	});
	try { return await import(url); } finally { hooks.deregister(); }
}
const baseline = await publisher(values.base);
const current = await publisher();

function fanout(module, bytes, mixed) {
	let binary, text = '';
	const platform = {
		publishWire(topic, event, data, codec) {
			binary = codec.encode(event, data);
			if (mixed) text = JSON.stringify({ topic, event, data });
		}
	};
	const rec = { prefix: '__crdt:', platform, caps: { publishWire: true }, codec: module.wrap(createCrdtWireCodec()) };
	return () => {
		module._publishUpdate(rec, 'board', bytes, {});
		return binary.length + text.length;
	};
}

function measure(label, old, updated, iterations) {
	const runs = [old, old, updated];
	const samples = runs.map(() => []);
	const sizes = runs.map(run => run());
	for (let round = -2; round < rounds; round++) {
		for (let i = 0; i < runs.length; i++) {
			const index = (i + round + runs.length) % runs.length;
			const run = runs[index];
			let total = 0;
			const start = performance.now();
			for (let j = 0; j < iterations; j++) total += run();
			const us = (performance.now() - start) * 1000 / iterations;
			assert.equal(total, iterations * sizes[index]);
			if (round >= 0) samples[index].push(us);
		}
	}
	const median = samples.map(s => Number(s.sort((a, b) => a - b)[Math.floor(rounds / 2)].toFixed(2)));
	console.log(label, { medianUs: { base: median[0], control: median[1], current: median[2] } });
}

console.log({ node: process.version, platform: process.platform, arch: process.arch, base: values.base, rounds });
for (const size of [256, 4096]) {
	const bytes = Uint8Array.from({ length: size }, (_, i) => i % 256);
	const iterations = Math.ceil(262144 / size);
	const json = () => JSON.stringify({ rpc: 'docs/board/__doc/update', args: ['room', Array.from(bytes), 1] });
	const binary = () => buildBinaryFrame(1, 1, 0, encodeCrdtIngressUpdate(bytes, 1));
	const jsonRoundtrip = () => Uint8Array.from(JSON.parse(json()).args[1]);
	const binaryRoundtrip = () => {
		const frame = parseBinaryFrame(binary());
		return new Uint8Array(decodeCrdtIngressUpdate(frame.payload, frame.schemaVersion).bytes);
	};
	assert.deepEqual(jsonRoundtrip(), bytes);
	assert.deepEqual(binaryRoundtrip(), bytes);
	console.log({ updateBytes: size, jsonBytes: Buffer.byteLength(json()), binaryBytes: binary().length });
	measure('upstream', () => jsonRoundtrip().length, () => binaryRoundtrip().length, iterations);
	for (const mixed of [false, true]) {
		measure(mixed ? 'mixed fanout' : 'binary fanout', fanout(baseline, bytes, mixed), fanout(current, bytes, mixed), iterations);
	}
}
