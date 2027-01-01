// What does one call cost the server, and did it become dearer?
//
// Calls arrive as frames at the message hook, on 64 sockets that each have a
// platform of their own, as the adapter makes them. The adapter itself is
// replaced by functions that do nothing, so only svelte-realtime is measured.
//
// Usage:
//   node bench/calls.mjs                        this checkout twice (the second is noise)
//   node bench/calls.mjs <folder> [<folder>]    other checkouts or installed versions against this one
// Environment: ROUNDS (5), CALLS (60000), ONLY (pattern of the rows), V8 (flags:
// "--no-opt --no-maglev" shows the cost of code that runs too rarely to be compiled)
//
// With `perf` (Linux) the unit is instructions of the main thread, which repeat
// on a busy machine. Without it the unit is nanoseconds of CPU time. Ends with an
// error when this checkout needs 5 percent more for a row than the first folder.

import { existsSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const self = fileURLToPath(import.meta.url);
const here = path.resolve(path.dirname(self), '..');
const SOCKETS = 64;

const text = (value) => new TextEncoder().encode(JSON.stringify(value)).buffer;
const call = (rpc, i, extra) => ({ rpc, id: 'c' + i, args: [{ text: 'hello', n: i }], ...extra });
/** @type {Record<string, { calls?: number, sockets?: number, frame: (i: number) => any }>} */
const ROWS = {
	'call': { frame: (i) => call('bench/echo', i) },
	'call, 10 in one frame': { calls: 10, frame: (i) => ({ batch: Array.from({ length: 10 }, (_, k) => call('bench/echo', i * 10 + k)) }) },
	// So few callers that each replaces its own oldest key and none is refused.
	'call, with a key': { sockets: 8, frame: (i) => call('bench/once', i, { idempotencyKey: 'key-' + i }) },
	'call, with a guard': { frame: (i) => call('guarded/echo', i) },
	'call, validated': { frame: (i) => call('bench/validated', i) },
	'call, locked': { frame: (i) => call('bench/locked', i) },
	'call, rate limited': { frame: (i) => call('bench/limited', i) },
	'publish from a call': { frame: (i) => call('bench/publish', i) }
};

if (process.env.CALLS_ROW) await run();
else compare();

async function run() {
	const row = ROWS[process.env.CALLS_ROW ?? ''];
	const folder = process.argv[2];
	const file = ['src/server.js', 'server.js'].map((name) => path.join(folder, name)).find((name) => existsSync(name));
	const { live, guard, message, __register, __registerGuard } = await import(pathToFileURL(/** @type {string} */ (file)).href);
	const echo = async (/** @type {any} */ _ctx, /** @type {any} */ value) => value;
	__register('bench/echo', live(echo));
	// Version 0.5 has another name for it.
	let once;
	try { once = live.idempotent({ ttlSeconds: 60 }, live(echo)); } catch { once = live.idempotent({ ttl: 60 }, live(echo)); }
	__register('bench/once', once);
	__register('bench/validated', live.validated({ '~standard': { version: 1, vendor: 'bench', validate: (/** @type {any} */ value) =>
		typeof value?.text === 'string' ? { value } : { issues: [{ message: 'text' }] } } }, echo));
	__register('bench/locked', live.lock((/** @type {any} */ ctx) => 'lock:' + ctx.user.id, live(echo)));
	__register('bench/limited', live.rateLimit({ points: 1e9, window: 60_000 }, live(echo)));
	__register('bench/publish', live(async (/** @type {any} */ ctx, /** @type {any} */ value) => { ctx.publish('room', 'set', value); return true; }));
	__register('guarded/echo', live(echo));
	__registerGuard('guarded', guard(() => true));

	let answers = 0;
	/** @type {(() => void) | null} */
	let wake = null;
	const done = () => true;
	const base = /** @type {any} */ ({
		connections: SOCKETS, pressure: { active: false, reason: 'NONE' }, maxPayloadLength: 1 << 20, closedWsAborts: 0, processId: 'bench',
		authorizeWireSubscribe: () => 'strict',
		send(/** @type {any} */ _ws, /** @type {string} */ topic, /** @type {string} */ _id, /** @type {any} */ answer) {
			if (topic !== '__rpc') return 1;
			for (const one of answer.batch ?? [answer]) if (!one.ok) throw new Error(JSON.stringify(one));
			answers++;
			wake?.();
			return 1;
		},
		subscribers: () => 0, sendTo: () => 0, topic: () => ({}), trace: undefined, traceContext: null
	});
	for (const name of ['publish', 'batch', 'publishBatched', 'publishWire', 'publishWireBatch', 'sendCoalesced', 'relayCoalesced', 'sendWire',
		'sendWireBatch', 'registerWireCodec', 'forEachSubscriber', 'request', 'requestTopic', 'subscribe', 'unsubscribe', 'authorizeDelivery', 'diagnostic', 'introspect']) base[name] = done;
	const sockets = Array.from({ length: SOCKETS }, (_, i) => {
		const platform = Object.create(base);
		platform.requestId = 'socket-' + i;
		Object.defineProperty(platform, 'connectionTraceContext', { value: null });
		const user = { id: 'user-' + i };
		return { ws: { getUserData: () => user, subscribe: done, unsubscribe: done, isSubscribed: () => false, getBufferedAmount: () => 0, send: () => 1, cork: (/** @type {() => void} */ fn) => fn() }, platform };
	});
	const send = async (/** @type {{ sockets?: number, frame: (i: number) => any }} */ kind, /** @type {number} */ from, /** @type {number} */ to) => {
		for (let i = from; i < to; i++) {
			const { ws, platform } = sockets[i % (kind.sockets ?? SOCKETS)];
			const before = answers;
			const answered = new Promise((resolve) => { wake = () => { if (answers > before) resolve(undefined); }; });
			message(ws, { data: text(kind.frame(i)), isBinary: false, platform });
			await answered;
		}
	};
	// A server sees all kinds of calls, and the compiler makes other code then
	// than for one kind alone. After this it is done with every function.
	const count = Number(process.argv[3]);
	let sent = 0;
	for (let round = 0; round < 20; round++) {
		for (const kind of Object.values(ROWS)) { await send(kind, sent, sent + 500); sent += 500; }
	}
	answers = 0;
	const fifos = process.env.CALLS_PERF;
	if (fifos) {
		writeSync(openSync(fifos + '/control', 'w'), 'enable\n');
		readSync(openSync(fifos + '/answer', 'r'), Buffer.alloc(8));
	}
	const before = process.cpuUsage();
	await send(row, sent, sent + count);
	const { user, system } = process.cpuUsage(before);
	if (answers !== count) throw new Error(`${answers} answers for ${count} frames`);
	console.log('RESULT ' + (user + system) * 1000);
	process.exit(0);
}

function compare() {
	const folders = process.argv.slice(2).map((folder) => path.resolve(folder));
	const arms = folders.length ? [...folders, here] : [here, here];
	const perf = process.platform === 'linux' && spawnSync('perf', ['stat', '-e', 'instructions:u', 'true']).status === 0;
	const fifos = mkdtempSync(path.join(tmpdir(), 'calls-'));
	if (perf) spawnSync('mkfifo', [fifos + '/control', fifos + '/answer']);
	const rounds = Number(process.env.ROUNDS || 5), calls = Number(process.env.CALLS || 60_000);
	const only = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
	const median = (/** @type {number[]} */ values) => values.slice().sort((a, b) => a - b)[values.length >> 1];
	const start = (/** @type {string} */ folder, /** @type {string} */ name, /** @type {number} */ frames) => {
		const command = [process.execPath, ...(process.env.V8?.split(' ') ?? []), self, folder, String(frames)];
		// Counts nothing until the child has warmed up, and no thread but its main one.
		if (perf) command.unshift('perf', 'stat', '-x', ',', '-e', 'instructions:u', '-i', '-D', '-1', '--control', `fifo:${fifos}/control,${fifos}/answer`);
		const child = spawnSync(command[0], command.slice(1), { env: { ...process.env, NODE_ENV: 'production', CALLS_ROW: name, CALLS_PERF: perf ? fifos : '' }, encoding: 'utf8' });
		const own = /RESULT (\S+)/.exec(child.stdout);
		if (!own) throw new Error(`${name} failed in ${folder}\n${child.stdout}${child.stderr}`);
		const counted = /^(\d+),[^,]*,instructions/m.exec(child.stderr);
		return perf ? Number(/** @type {RegExpExecArray} */ (counted)[1]) : Number(own[1]);
	};
	console.log(`${perf ? 'instructions' : 'ns of CPU time'} for one call, median (lowest to highest) of ${rounds} processes`);
	let worse = false;
	for (const [name, row] of Object.entries(ROWS)) {
		if (only && !only.test(name)) continue;
		const frames = calls / (row.calls ?? 1);
		const values = arms.map(() => /** @type {number[]} */ ([]));
		for (let round = 0; round < rounds; round++) {
			for (let k = 0; k < arms.length; k++) {
				const i = round & 1 ? arms.length - 1 - k : k;
				values[i].push(start(arms[i], name, frames) / calls);
			}
		}
		const first = median(values[0]);
		console.log(name.padEnd(24) + values.map((list, i) => {
			const change = 100 * (median(list) / first - 1);
			if (i === arms.length - 1 && folders.length && change > 5) worse = true;
			return `${median(list).toFixed(0).padStart(7)} (${Math.min(...list).toFixed(0)} to ${Math.max(...list).toFixed(0)})${i ? ` ${change >= 0 ? '+' : ''}${change.toFixed(1)} %` : ''}`;
		}).join('   '));
	}
	rmSync(fifos, { recursive: true });
	if (worse) process.exit(1);
}
