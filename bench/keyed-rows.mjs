// Run with: node bench/keyed-rows.mjs --baseline <commit> [--rounds 21]
//
// Compare the current row helper with the one from a local commit. Pass a
// revision with the shallow helper to measure the cost of recursive scans.
// Both runs use this checkout's production stream logic and Svelte stores.
// Feed already parsed data through an in-memory adapter so the timings cover
// client work from topic delivery to publication, without transport or parsing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { register } from 'node:module';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
	baseline: { type: 'string' },
	rounds: { type: 'string', default: '21' }
} });
const rounds = Number(values.rounds);
if (!values.baseline || !Number.isSafeInteger(rounds) || rounds < 1) {
	throw new Error('Usage: node bench/keyed-rows.mjs --baseline <commit> [--rounds 21]');
}
const git = (...args) => execFileSync('git', args, { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
const commit = git('rev-parse', '--verify', '--end-of-options', values.baseline + '^{commit}').trim();
const helper = git('show', commit + ':src/shared/safe-assign.js');
const moduleURL = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');

// The client subscribes to the requested topic and receives loadMore replies
// via its ordinary RPC listener. Each client owns a separate topic.
const adapter = moduleURL(`
	import { readable, writable } from ${JSON.stringify(import.meta.resolve('svelte/store'))};
	export const status = readable('open'), revoked = readable(null);
	export const pages = new Map();
	const topics = new Map();
	export function on(topic) {
		if (!topics.has(topic)) topics.set(topic, writable(null));
		return topics.get(topic);
	}
	export function setTopicManaged() {}
	export const connect = () => ({
		status, on, denials: revoked,
		sendQueued({ rpc, id, cursor }) {
			const data = { ok: true, topic: rpc, merge: 'crud', key: 'id',
				data: pages.get(rpc) ?? [], hasMore: true, cursor: (cursor ?? 0) + 1 };
			queueMicrotask(() => on('__rpc').set({ event: id, data }));
		}
	});
`);
const reference = new URL('../src/client/stream.js?baseline', import.meta.url).href;
register(moduleURL(`
	export async function resolve(specifier, context, next) {
		if (specifier === 'svelte-adapter-uws/client') return { shortCircuit: true, url: '${adapter}' };
		return next(specifier, context);
	}
	export async function load(url, context, next) {
		const result = await next(url, context);
		if (!url.includes('/src/client/') || result.format !== 'module') return result;
		let source = String(result.source);
		if (url === ${JSON.stringify(reference)}) {
			const path = "from '../shared/safe-assign.js'";
			if (!source.includes(path)) throw new Error('Missing stream row helper import');
			source = source.replace(path, "from '${moduleURL(helper)}'");
		}
		return { ...result, source: 'import.meta.env = { PROD: true, DEV: false };\\n' + source };
	}
`));
process.env.NODE_ENV = 'production';
const { pages, on } = await import(adapter);
const clients = [];
const size = 1000;
for (const [topic, url] of [['baseline', reference], ['current', '../src/client/stream.js']]) {
	const { __stream } = await import(url);
	const stream = __stream(topic, { merge: 'crud', key: 'id', max: size });
	await stream.attach();
	let publications = 0;
	const stop = stream.subscribe(() => publications++);
	clients.push({ stream, topic, channel: on(topic), count: () => publications, stop });
}

const shapes = {
	flat: id => ({ id, name: 'row-' + id, active: id % 2 === 0 }),
	polygon: id => ({ id, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } }),
	wide: id => ({ id, ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => ['k' + i, i])) })
};

function median(samples) {
	samples.sort((a, b) => a - b);
	const middle = samples.length >> 1;
	return (samples[middle] + samples[(samples.length - 1) >> 1]) / 2;
}

console.log(`Node ${process.version}, baseline ${commit}, ${rounds} paired rounds, median ns/row`);
console.log('shape     operation    baseline    current    ratio');
for (const [shape, row] of Object.entries(shapes)) {
	const json = make => JSON.parse(JSON.stringify(Array.from({ length: size }, (_, i) => make(i))));
	const first = json(row);
	const second = json(i => row(i + size));
	const updates = () => json(i => ({ event: 'updated', data: row(i % 100) }));
	const frames = [updates(), updates()];
	for (const operation of ['live', 'snapshot', 'page']) {
		// Live updates replace 100 held rows. Alternating disjoint pages fill a
		// bounded window so each load appends 1000 new rows and evicts 1000.
		for (const { stream } of clients) stream.hydrate(operation === 'live' ? first.slice(0, 100) : second);
		const samples = [[], []];
		for (let round = -16; round < rounds; round++) {
			const data = round & 1 ? second : first;
			const events = frames[round & 1];
			for (const index of round & 1 ? [1, 0] : [0, 1]) {
				const { stream, topic, channel, count } = clients[index];
				const prior = count();
				pages.set(topic, data);
				const start = process.hrtime.bigint();
				if (operation === 'live') {
					for (const event of events) channel.set(event);
				} else if (operation === 'snapshot') {
					stream.hydrate(data);
				} else {
					await stream.loadMore();
				}
				const elapsed = Number(process.hrtime.bigint() - start);
				if (round >= 0) samples[index].push(elapsed / size);
				assert.equal(count() - prior, operation === 'live' ? size : 1);
				const value = stream.current;
				assert.equal(value.length, operation === 'live' ? 100 : size);
				for (let i = 0; i < value.length; i++) {
					const expected = operation === 'live' ? events[size - 100 + i].data : data[i];
					assert.ok(value[i] === expected, 'Unexpected row at ' + i);
				}
			}
		}
		const [before, after] = samples.map(median);
		console.log(shape.padEnd(10) + operation.padEnd(10) + before.toFixed(1).padStart(11)
			+ after.toFixed(1).padStart(11) + (after / before).toFixed(2).padStart(8) + 'x');
	}
}
for (const { stream, stop } of clients) {
	stop();
	stream.detach();
}
