// Run in a fresh process for each checkout, e.g.
// node bench/ctx-batch.mjs [path-to-checkout]
// No outbound webhooks or other async context users are configured.
import { performance } from 'node:perf_hooks';
import { executionAsyncId } from 'node:async_hooks';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';

const checkout = process.argv[2];
const root = checkout ? pathToFileURL(resolve(checkout, 'src/server.js')) : new URL('../src/server.js', import.meta.url);
const { live, __register, handleRpc } = await import(root.href);
const iterations = 25_000;
const rounds = 7;
const encoder = new TextEncoder();
const frames = rpc => Array.from({ length: iterations }, (_, i) =>
	encoder.encode(JSON.stringify({ rpc, id: String(i), args: [i] })).buffer);
const requests = frames('bench/echo');
const withBatch = frames('bench/collect');
const objects = frames('bench/object');
const user = { id: 'alice' };
const ws = { getUserData: () => user };
let ctx;
let issued = 0;
let delivered = 0;
let expected = 0;
let reply;
const platform = {
	connections: 1,
	authorizeWireSubscribe: () => 'strict',
	publish(topic, event, data) {
		if (topic !== 'items' || event !== 'changed' || data !== delivered) throw new Error('Publication out of order');
		delivered++;
		return true;
	},
	send(socket, topic, id, payload) {
		const value = payload.data !== null && typeof payload.data === 'object' ? payload.data.i : payload.data;
		if (socket !== ws || topic !== '__rpc' || id !== String(expected) || !payload.ok || value !== expected) {
			throw new Error('Unexpected echo reply');
		}
		expected++;
		reply();
		return 1;
	}
};
__register('bench/echo', live((context, i) => { ctx ??= context; return i; }));
__register('bench/collect', live((context, i) => {
	context.batch(() => context.publish('items', 'changed', issued++));
	return i;
}));
__register('bench/object', live((_context, i) => ({ i })));

async function dispatch(inputs = requests) {
	expected = 0;
	for (const request of inputs) {
		await new Promise((resolve) => {
			reply = resolve;
			if (handleRpc(ws, request, platform) !== true) throw new Error('RPC was not handled');
		});
	}
	if (expected !== iterations) throw new Error('Missing reply');
}

function publish() {
	ctx.publish('items', 'changed', issued++);
}
function publishMany() {
	for (let i = 0; i < 16; i++) publish();
}
async function deferred() {
	await Promise.resolve();
	publish();
}

async function measure(label, run, messages = 0) {
	const times = [];
	for (let i = 0; i <= rounds; i++) {
		issued = delivered = 0;
		const start = performance.now();
		await run();
		// Include deferred work, notably the async hook cleanup on Node 22.
		await nextTurn();
		const elapsed = performance.now() - start;
		if (issued !== messages || delivered !== messages) throw new Error(label + ' delivered ' + delivered + ' of ' + messages);
		if (i) times.push(Math.round(elapsed * 1e6 / (messages || iterations)));
	}
	const medianNs = [...times].sort((a, b) => a - b)[Math.floor(rounds / 2)];
	// On Node 22 a nonzero id here indicates active promise tracking.
	const promiseAsyncId = await Promise.resolve().then(executionAsyncId);
	console.log(JSON.stringify({ label, medianNs, promiseAsyncId, samplesNs: times }));
}

console.log(JSON.stringify({ node: process.version, server: root.href, iterations, rounds }));
await measure('RPC before first collector', dispatch);
await measure('direct publish', () => {
	for (let i = 0; i < iterations; i++) publish();
}, iterations);
let release;
const pending = ctx.batch(() => new Promise(resolve => { release = resolve; }));
await measure('RPC during pending collector', dispatch);
release();
await pending;
await nextTurn();
await measure('RPC after first collector', dispatch);
await measure('one publish per sync collector', () => {
	for (let i = 0; i < iterations; i++) ctx.batch(publish);
}, iterations);
await measure('one publish per async collector', async () => {
	for (let i = 0; i < iterations; i++) await ctx.batch(deferred);
}, iterations);
await measure('16 publishes per sync collector (per publish)', () => {
	for (let i = 0; i < iterations; i++) ctx.batch(publishMany);
}, 16 * iterations);
await measure('RPC after repeated collectors', dispatch);
await measure('RPC with one publish in a fresh sync collector', () => dispatch(withBatch), iterations);
await measure('RPC returning an object', () => dispatch(objects));
let releaseLast;
const last = ctx.batch(() => new Promise(resolve => { releaseLast = resolve; }));
await measure('RPC returning an object during pending collector', () => dispatch(objects));
releaseLast();
await last;
