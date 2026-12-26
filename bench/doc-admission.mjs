// NODE_ENV=production node bench/doc-admission.mjs [--shared] [--rounds 6] [--small 512] [--large 32] [--burst 1] [--clients 0]
// Time the generated live.doc update handler through the real adapter authority
// and binary codec. No socket, network, or client-side edit generation is timed.
// --shared also measures an in-memory admissionStore that keeps each update.
// --burst sends that many edits at once, --clients is how many others wrote to the document before.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { decodeCrdt } from 'svelte-adapter-uws/plugins/crdt';
import * as Y from 'yjs';
import { live, _resetCrdt } from '../src/server.js';

const { values } = parseArgs({ options: {
	shared: { type: 'boolean' },
	rounds: { type: 'string', default: '6' },
	small: { type: 'string', default: '512' },
	large: { type: 'string', default: '32' },
	burst: { type: 'string', default: '1' },
	clients: { type: 'string', default: '0' }
} });
const rounds = Number(values.rounds);
const burst = Number(values.burst);
const clients = Number(values.clients);
const maxDocumentBytes = 2 * 1024 * 1024;
assert(Number.isSafeInteger(rounds) && rounds > 0 && rounds % 2 === 0, 'Use an even number of rounds');
assert(Number.isSafeInteger(burst) && burst > 0 && Number.isSafeInteger(clients) && clients >= 0, 'Use whole numbers for burst and clients');

// Keep the initial encoded size exact and the edit stream identical across arms.
// Each edit overwrites one small map entry amid approximately 1 KiB records.
function fixture(size, count) {
	const doc = new Y.Doc();
	doc.clientID = 123456;
	const map = doc.getMap('root');
	map.set('revision', 0);
	for (let i = 1; i <= clients; i++) {
		const other = new Y.Doc();
		other.clientID = i;
		other.getArray('others').push([i]);
		Y.applyUpdate(doc, Y.encodeStateAsUpdate(other));
		other.destroy();
	}
	const records = Math.max(1, Math.floor((size - Y.encodeStateAsUpdate(doc).length) / 1024) - 1);
	for (let i = 0; i < records; i++) map.set('row' + i, { id: i, text: 'a'.repeat(980) });
	let padding = size - Y.encodeStateAsUpdate(doc).length - 20;
	let initial;
	for (let i = 0; i < 5; i++) {
		map.set('padding', 'b'.repeat(padding));
		initial = Y.encodeStateAsUpdate(doc);
		if (initial.length === size) break;
		padding += size - initial.length;
	}
	assert.equal(initial.length, size);
	const sv = Array.from(Y.encodeStateVector(doc));
	const updates = [];
	doc.on('update', update => updates.push(update));
	for (let i = 1; i <= count; i++) map.set('revision', i);
	assert.equal(updates.length, count);
	doc.destroy();
	return { initial, sv, updates, records };
}

function checkSnapshot(bytes, count, records) {
	const doc = new Y.Doc();
	Y.applyUpdate(doc, bytes);
	const map = doc.getMap('root');
	assert.equal(map.get('revision'), count);
	assert.equal(map.size, records + 2);
	assert.equal(map.get('row' + (records - 1)).id, records - 1);
	assert(!doc.store.pendingStructs && !doc.store.pendingDs);
	doc.destroy();
}

async function open(input, shared, validate) {
	const topic = 'bench-' + shared + '-' + validate;
	const stored = [{ revision: 'seed.0', update: input.initial }];
	let loads = 0, commits = 0, sentBytes = 0, checked = 0, checkedLoads = 0;
	const frames = [];
	const context = {
		ws: {},
		platform: {
			subscribe() {},
			publishWire(_topic, event, data, codec) {
				frames.push(codec.encode(event, data));
				return true;
			}
		}
	};
	async function load() {
		loads++;
		return new Uint8Array(input.initial);
	}
	const admissionStore = {
		async load(_topic, { since }) {
			loads++;
			const at = stored.findIndex(entry => entry.revision === since);
			return { revision: stored.at(-1).revision, updates: stored.slice(at + 1).map(entry => entry.update), complete: at === -1 };
		},
		async commit(_topic, { expected, revision, update }) {
			if (stored.at(-1).revision !== expected) return false;
			stored.push({ revision, update });
			sentBytes += update.length;
			commits++;
			return true;
		}
	};
	function check(ctx, doc, info) {
		const revision = doc.getMap('root').get('revision');
		if (info.topic !== topic || !Number.isSafeInteger(revision)) return false;
		if (info.source === 'load') {
			checkedLoads++;
			return revision >= 0;
		}
		// Edits that wait together are checked once, as one change.
		const before = checked;
		checked = revision;
		return info.source === 'client' && ctx.ws === context.ws && revision > before && revision <= before + burst;
	}
	const board = live.doc({
		topic, guard: () => true, maxDocumentBytes,
		...(shared ? { admissionStore } : { persist: { load } }),
		...(validate ? { validate: check } : {})
	});
	const sync = await board.__docSync(context, input.sv, 1);
	assert(sync.access.write && loads > 0, 'Expected a writable document loaded from the selected store');
	// Shared sync can publish the canonical seed before the first local edit.
	frames.length = 0;
	let offset = 0;
	return {
		validate,
		samplesUs: [],
		async measure(n) {
			const end = offset + n;
			const start = performance.now();
			while (offset < end) {
				if (burst === 1) await board.__docUpdate(context, input.updates[offset++], 1);
				else await Promise.all(input.updates.slice(offset, offset += burst).map(bytes => board.__docUpdate(context, bytes, 1)));
			}
			const elapsedUs = (performance.now() - start) * 1000;
			const least = shared || validate ? end / burst : end;
			assert(frames.length >= least && frames.length <= end, 'Expected a binary publication per batch');
			assert.equal(checked, validate ? end : 0, 'Expected every accepted edit in a content check');
			assert(shared ? commits >= least && commits <= end : commits === 0, 'Expected a commit per shared batch');
			return elapsedUs / n;
		},
		async verify() {
			assert.equal(offset, input.updates.length);
			// A shared-store merge may include older delete ranges in its diff.
			// Verify the materialized revision on a receiving replica after every frame.
			const reader = new Y.Doc();
			Y.applyUpdate(reader, input.initial);
			let revision = 0;
			for (const frame of frames) {
				const message = decodeCrdt(frame);
				assert.equal(message.data.op, 'update');
				Y.applyUpdate(reader, message.data.bytes);
				const next = reader.getMap('root').get('revision');
				assert(next > revision && next <= revision + burst);
				revision = next;
			}
			assert.equal(revision, offset);
			reader.destroy();
			// Without a socket the whole document comes in one answer.
			const result = await board.__docSync({ platform: context.platform }, []);
			const bytes = Buffer.from(result.diff, 'base64');
			checkSnapshot(bytes, offset, input.records);
			if (shared) checkSnapshot(Y.mergeUpdates(stored.map(entry => entry.update)), offset, input.records);
			await board.__docClose(context, 1);
			return { finalBytes: bytes.length, loads, commits, sentBytes, checked, checkedLoads, publications: frames.length };
		}
	};
}

async function compare(size, n, shared) {
	assert(Number.isSafeInteger(n) && n > 0 && n % burst === 0, 'Use a positive number of whole bursts per round');
	const input = fixture(size, n * (rounds + 1));
	const arms = [await open(input, shared, false), await open(input, shared, true)];
	for (const arm of arms) await arm.measure(n); // untimed warm-up sample
	for (let round = 0; round < rounds; round++) {
		for (const arm of arms) arm.samplesUs.push(await arm.measure(n));
		arms.reverse();
	}
	for (const arm of arms) {
		const verification = await arm.verify();
		const sorted = [...arm.samplesUs].sort((a, b) => a - b);
		const median = (sorted[rounds / 2 - 1] + sorted[rounds / 2]) / 2;
		console.log(JSON.stringify({
			store: shared ? 'admissionStore' : 'persist.load', validate: arm.validate,
			initialBytes: size, records: input.records, warmupEdits: n, editsPerRound: n, measuredEdits: n * rounds,
			medianUsPerEdit: +median.toFixed(2), editsPerSecond: Math.round(1e6 / median),
			samplesUsPerEdit: arm.samplesUs.map(us => +us.toFixed(2)), includingWarmup: verification
		}));
	}
}

console.log(JSON.stringify({ node: process.version, os: process.platform, arch: process.arch, maxDocumentBytes, rounds, burst, clients }));
for (const shared of values.shared ? [false, true] : [false]) {
	for (const [size, n] of [[4096 + clients * 32, Number(values.small)], [1048576, Number(values.large)]]) {
		try { await compare(size, n, shared); } finally { _resetCrdt(); }
	}
}
