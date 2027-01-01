// What does a connected page cost in memory, and did it grow?
//
// Real sockets on the test server of the adapter: 200 to warm it up, then 750 that
// connect, follow one shared list, and join a room of 50. The rows say what each
// step adds to the heap of the server for one of them, the adapter included. The
// clients run in a process of their own.
//
// Usage:
//   node bench/connection-memory.mjs                        this checkout twice (the second is noise)
//   node bench/connection-memory.mjs <folder> [<folder>]    other checkouts or installed versions against this one
//
// Ends with an error when this checkout needs 3 percent more for a row than the
// first folder. The tables of the server grow in steps, so the number of clients
// is part of the result.

import { existsSync } from 'node:fs';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const here = path.resolve(path.dirname(self), '..');
const WARM = 200, COUNT = 750;

if (process.send) clients();
else if (process.env.MEMORY_OF) await measure(process.env.MEMORY_OF);
else compare(process.argv.slice(2).map((folder) => path.resolve(folder)));

/** @param {string[]} others */
function compare(others) {
	const folders = [...(others.length ? others : [here]), here];
	const results = folders.map((folder) => {
		const { stdout, stderr, status } = spawnSync(process.execPath, ['--expose-gc', self], { env: { ...process.env, MEMORY_OF: folder }, encoding: 'utf8' });
		if (status !== 0) throw new Error(folder + ': ' + stderr);
		return JSON.parse(stdout.slice(stdout.lastIndexOf('\n{') + 1));
	});
	console.log(['bytes for'.padEnd(28), ...folders.map((folder) => path.basename(folder).slice(0, 14).padStart(15))].join(''));
	for (const row of Object.keys(results[0])) {
		const values = results.map((result) => result[row]);
		console.log([row.padEnd(28), ...values.map((value) => String(value).padStart(15))].join(''));
		if (values[values.length - 1] > values[0] * 1.03) process.exitCode = 1;
	}
}

/** @param {string} folder */
async function measure(folder) {
	const file = ['src/server.js', 'server.js'].map((name) => path.join(folder, name)).find(existsSync);
	const from = createRequire(path.join(folder, 'package.json'));
	const { live, realtime, __register } = await import(pathToFileURL(/** @type {string} */ (file)).href);
	const { createTestServer } = await import(pathToFileURL(from.resolve('svelte-adapter-uws/testing')).href);
	__register('bench/list', live.stream('list', async () => [{ id: 1 }], { merge: 'crud', key: 'id' }));
	const room = live.room({
		topic: (/** @type {any} */ _ctx, /** @type {string} */ id) => 'room:' + id,
		init: async () => [],
		presence: (/** @type {any} */ ctx) => ({ name: ctx.user.id })
	});
	__register('bench/room/__data', room.__dataStream);
	__register('bench/room/__presence', room.__presenceStream);
	let users = 0;
	const server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'user-' + users++ }) } });
	const child = fork(self, [server.wsUrl], { execArgv: [] });
	/** @param {any} step */
	const after = async (step) => {
		child.send(step);
		const [answer] = await once(child, 'message');
		if (answer.error) throw new Error(answer.error);
		for (let i = 0; i < 4; i++) { /** @type {any} */ (globalThis).gc(); await new Promise((done) => setImmediate(done)); }
		return process.memoryUsage().heapUsed;
	};
	// A page joins a room with both streams in one frame.
	const list = ['bench/list'], joined = ['bench/room/__data', 'bench/room/__presence'];
	await after({ connect: WARM });
	await after({ follow: list, args: [] });
	const start = await after({ follow: joined, args: ['{room}'] });
	const connected = await after({ connect: COUNT });
	const follows = await after({ follow: list, args: [] });
	const member = await after({ follow: joined, args: ['{room}'] });
	const each = (/** @type {number} */ bytes) => Math.round(bytes / COUNT);
	console.log('\n' + JSON.stringify({ 'a connection': each(connected - start), 'a reader of a shared list': each(follows - connected), 'a member of a room of 50': each(member - follows) }));
	process.exit(0);
}

/** The clients of the last `connect`, and streams that each of them follows. */
function clients() {
	/** @type {{ socket: WebSocket, answers: Map<string, (data: any) => void> }[]} */
	let last = [];
	let serial = 0;
	const connect = () => new Promise((resolve, reject) => {
		const socket = new WebSocket(process.argv[2]), answers = new Map();
		socket.onopen = () => resolve({ socket, answers });
		socket.onerror = () => reject(new Error('no connection'));
		socket.onmessage = ({ data }) => {
			if (typeof data !== 'string' || !data.includes('__rpc')) return;
			const { event, data: answer } = JSON.parse(data);
			if (answer.batch) for (const one of answer.batch) answers.get(one.id)?.(one);
			else answers.get(event)?.(answer);
		};
	});
	process.on('message', async (/** @type {any} */ { connect: count, follow, args }) => {
		try {
			if (count) {
				last = [];
				while (last.length < count) last.push(...await Promise.all(Array.from({ length: Math.min(50, count - last.length) }, connect)));
			} else for (let i = 0; i < last.length; i += 50) await Promise.all(last.slice(i, i + 50).map(({ socket, answers }) => {
				const mine = args.map((/** @type {string} */ arg) => arg.replace('{room}', 'r' + last.length + '-' + i));
				const calls = follow.map((/** @type {string} */ rpc) => ({ rpc, id: 'c' + serial++, stream: true, args: mine }));
				const done = Promise.all(calls.map((/** @type {{ id: string }} */ { id }) => new Promise((resolve, reject) => {
					answers.set(id, (answer) => answer.ok ? resolve(null) : reject(new Error(JSON.stringify(answer))));
				})));
				socket.send(JSON.stringify(calls.length > 1 ? { batch: calls } : calls[0]));
				return done;
			}));
			process.send?.({});
		} catch (error) { process.send?.({ error: String(error) }); }
	});
	process.on('disconnect', () => process.exit(0));
}
