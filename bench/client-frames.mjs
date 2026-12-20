// @ts-check
//
// The browser stream receive path against a real server: frames published by
// a svelte-realtime server reach a client stream through a real WebSocket and
// the adapter client, and wait for an animation frame (a 16 ms timer pump
// stands in for the browser's; timers run coarser on some platforms, so the
// report gives the events per frame actually seen). The server runs in its
// own process. The client loads as a production build would see it
// (`import.meta.env.PROD` folded to true), so development checks stay out of
// the figures.
//
// Per received event it reports the time spent in the stream's topic callback
// (where events enter the stream), in animation-frame callbacks and in microtasks
// (where deferred updates publish), short stream timers when jitter is enabled,
// their sum, and the client's event-loop active
// time. The hidden scenarios never run the pump until the last event has
// arrived, as in a background tab, and report the heap still held at that
// moment after a full collection: the incremental live model and outstanding work. Every
// run checks the stream ends on the value the published events lead to.
//
//   node bench/client-frames.mjs
//   node bench/client-frames.mjs --baseline <dir> [--rounds 7] [--jitter-ms 8]
//   node bench/client-frames.mjs --scenarios hidden,hiddenLarge --hide-after 1000
//
// With --baseline, each round runs a client loaded from <dir>/src/client.js
// next to one loaded from this checkout, alternating which goes first, and the
// summary compares their medians. <dir> must resolve this checkout's
// dependencies (a copy of another tree's src/ under this checkout's
// node_modules does).

import { fork } from 'node:child_process';
import { createRequire, register } from 'node:module';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const args = process.argv.slice(2);
const flag = (name, fallback) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : fallback;
};

const jitterMs = Number(flag('--jitter-ms', '0'));
const hideAfter = Number(flag('--hide-after', '0'));

const SCENARIOS = {
	// Cursor samples from 50 publishers, 200 per server tick.
	cursor: { path: 'bench/cursor', topic: 'bench-cursor', options: { merge: 'cursor' }, total: 100000, burst: 200, hidden: false },
	// Row updates of about 600 bytes each over 100 rows.
	crud: { path: 'bench/crud', topic: 'bench-crud', options: { merge: 'crud', key: 'id' }, total: 50000, burst: 100, hidden: false },
	// Smaller updates, with the same number of server ticks in both runs.
	crudSingle: { path: 'bench/rows', topic: 'bench-rows', options: { merge: 'crud', key: 'id' }, total: 400, burst: 1, hidden: false },
	crudBurst: { path: 'bench/rows', topic: 'bench-rows', options: { merge: 'crud', key: 'id' }, total: 4000, burst: 10, hidden: false },
	// Keep an unrelated optimistic handle live. Confirm a local write on
	// every row update in the second run, including the cost of the edit.
	pending: { path: 'bench/held', topic: 'bench-held', options: { merge: 'crud', key: 'id', max: 102 }, total: 5000, burst: 25, hidden: false },
	confirmed: { path: 'bench/confirm', topic: 'bench-confirm', options: { merge: 'crud', key: 'id', max: 102 }, total: 5000, burst: 25, hidden: false },
	// Small appended messages.
	latest: { path: 'bench/latest', topic: 'bench-latest', options: { merge: 'latest', max: 100 }, total: 50000, burst: 100, hidden: false },
	// Small appended messages that each carry a field nested 40 levels deep:
	// light, so they wait for the animation frame like the rest.
	deep: { path: 'bench/deep', topic: 'bench-deep', options: { merge: 'latest', max: 100 }, total: 20000, burst: 100, hidden: false },
	// Field updates for 100 present members.
	presence: { path: 'bench/presence', topic: 'bench-presence', options: { merge: 'presence' }, total: 50000, burst: 100, hidden: false },
	// The presence and cursor traffic while an unrelated optimistic join or
	// cursor sample stays live for the whole run.
	presenceHeld: { path: 'bench/presence', topic: 'bench-presence', options: { merge: 'presence' }, total: 50000, burst: 100, hidden: false },
	cursorHeld: { path: 'bench/cursor', topic: 'bench-cursor', options: { merge: 'cursor' }, total: 100000, burst: 200, hidden: false },
	// Cursor samples while rendering is held, exercising the switch to direct merges.
	hiddenCursor: { path: 'bench/cursor', topic: 'bench-cursor', options: { merge: 'cursor' }, total: 50000, burst: 200, hidden: true },
	// The crud traffic while no animation frame runs, as in a hidden tab.
	hidden: { path: 'bench/crud', topic: 'bench-crud', options: { merge: 'crud', key: 'id' }, total: 50000, burst: 100, hidden: true },
	// Repeated replacements of 100 rows, each 64 KiB, while hidden.
	hiddenLarge: { path: 'bench/large', topic: 'bench-large', options: { merge: 'crud', key: 'id' }, total: 3000, burst: 16, hidden: true }
};
/** @type {Record<string, string>} */
const kinds = { crudSingle: 'rows', crudBurst: 'rows', pending: 'crud', confirmed: 'crud', hidden: 'crud', hiddenLarge: 'large', hiddenCursor: 'cursor', presenceHeld: 'presence', cursorHeld: 'cursor' };
const kindOf = (/** @type {string} */ name) => kinds[name] ?? name;
// Scenarios whose stream appends messages: `latest`, and `deep` with its nested field.
const appends = (/** @type {string} */ kind) => kind === 'latest' || kind === 'deep';

/** @param {number} depth */
function nest(depth) {
	/** @type {object} */
	let v = { leaf: true };
	for (let i = 0; i < depth; i++) v = { n: v };
	return v;
}

function eventFor(kind, i) {
	if (kind === 'rows') return { event: 'updated', data: { id: i % 1000, n: i } };
	if (kind === 'deep') return { event: 'msg', data: { i, text: 'message ' + i, meta: nest(40) } };
	if (kind === 'cursor') {
		const key = 'u' + (i % 50);
		return { event: 'update', data: { key, x: (i * 7) % 1000, y: (i * 13) % 1000, _p: 'p' + (i % 50), _n: Math.floor(i / 50) + 1 } };
	}
	if (kind === 'presence') return { event: 'update', data: { key: 'm' + (i % 100), n: i, x: (i * 7) % 1000 } };
	// created replaces a held row: the stream starts empty, as no answer may exceed one message.
	if (kind === 'large') return { event: 'created', data: { id: 'r' + (i % 100), n: i, body: 'b'.repeat(65536) } };
	if (kind === 'crud') {
		const id = 'r' + (i % 100);
		return {
			event: 'updated',
			data: { id, n: i, title: 'Row title number ' + id + ' updated', body: 'b'.repeat(400), tags: ['alpha', 'beta', 'gamma'], meta: { owner: 'user-' + (i % 7), state: i % 3 } }
		};
	}
	return { event: 'msg', data: { i, text: 'message ' + i } };
}

function endEvent(kind) {
	if (kind === 'cursor') return { event: 'update', data: { key: 'end', x: 0, y: 0 } };
	if (kind === 'presence') return { event: 'join', data: { key: 'end' } };
	if (kind === 'crud' || kind === 'large' || kind === 'rows') return { event: 'created', data: { id: 'end' } };
	return { event: 'msg', data: { end: true } };
}

/** Why the final value is not the one the published events lead to, or null. */
function wrongFinal(kind, value, total) {
	if (!Array.isArray(value)) return 'not an array';
	if (kind === 'rows') {
		if (value.length !== 1001 || value[1000]?.id !== 'end') return 'missing rows or end marker';
		for (let id = 0; id < 1000; id++) {
			const expected = id >= total ? -1 : id + 1000 * Math.floor((total - 1 - id) / 1000);
			if (value[id]?.id !== id || value[id].n !== expected) return 'wrong row at ' + id;
		}
		return null;
	}
	if (appends(kind)) {
		const last = value[value.length - 2];
		return last && last.i === total - 1 ? null : 'latest ends on ' + JSON.stringify(last);
	}
	if (kind === 'cursor') {
		for (let i = total - 50; i < total; i++) {
			const row = value.find((r) => r.key === 'u' + (i % 50));
			if (!row || row.x !== (i * 7) % 1000 || row.y !== (i * 13) % 1000) return 'cursor u' + (i % 50) + ' is ' + JSON.stringify(row);
		}
		return null;
	}
	if (kind === 'presence') {
		for (let i = total - 100; i < total; i++) {
			const row = value.find((r) => r.key === 'm' + (i % 100));
			if (!row || row.n !== i || row.x !== (i * 7) % 1000 || row.name !== 'Member ' + (i % 100)) return 'member m' + (i % 100) + ' is ' + JSON.stringify(row);
		}
		return null;
	}
	for (let i = total - 100; i < total; i++) {
		const row = value.find((r) => r.id === 'r' + (i % 100));
		if (!row || row.n !== i) return 'row r' + (i % 100) + ' holds n=' + (row && row.n);
	}
	return null;
}

function isEnd(kind, value) {
	// Only the marker changes the length. Scanning 1,000 rows here would
	// charge the benchmark's own verification to every animation frame.
	if (kind === 'rows') return Array.isArray(value) && value.length !== 1000;
	if (!Array.isArray(value) || value.length === 0) return false;
	if (appends(kind)) return value[value.length - 1]?.end === true;
	const field = kind === 'cursor' || kind === 'presence' ? 'key' : 'id';
	return value.some((row) => row && row[field] === 'end');
}

/** @returns {number} */
function heapAfterCollection() {
	/** @type {any} */ (globalThis).gc();
	return process.memoryUsage().heapUsed;
}

async function server() {
	const { createTestServer } = await import('svelte-adapter-uws/testing');
	const { live, realtime, publish, __register } = await import(pathToFileURL(resolve(root, 'src/server.js')).href);
	const registered = new Set();
	for (const [name, s] of Object.entries(SCENARIOS)) {
		if (registered.has(s.path)) continue;
		registered.add(s.path);
		const kind = kindOf(name);
		const rows = kind === 'crud' ? Array.from({ length: 100 }, (_, i) => eventFor(kind, i).data)
			: kind === 'rows' ? Array.from({ length: 1000 }, (_, id) => ({ id, n: -1 }))
			: kind === 'presence' ? Array.from({ length: 100 }, (_, i) => ({ key: 'm' + i, n: -1, x: 0, name: 'Member ' + i }))
				: [];
		__register(s.path, live.public(live.stream(s.topic, async () => rows, s.options)));
	}
	const srv = await createTestServer({ handler: realtime() });
	process.once('disconnect', () => process.exit(1));
	process.send?.({ ready: srv.wsUrl });
	process.on('message', (/** @type {any} */ msg) => {
		if (msg.cmd === 'close') { srv.close().then(() => process.exit(0)); return; }
		if (msg.cmd !== 'run') return;
		const s = SCENARIOS[/** @type {keyof typeof SCENARIOS} */ (msg.scenario)];
		const kind = kindOf(msg.scenario);
		const options = msg.jitterMs ? { jitterMs: msg.jitterMs } : undefined;
		let i = 0;
		const tick = () => {
			const until = Math.min(i + s.burst, s.total);
			for (; i < until; i++) {
				const e = eventFor(kind, i);
				publish(s.topic, e.event, e.data, options);
			}
			if (i < s.total) setTimeout(tick, 16);
			else {
				const e = endEvent(kind);
				publish(s.topic, e.event, e.data, options);
			}
		};
		tick();
	});
}

// Fold import.meta.env the way a production build does, in the client
// sources this process loads (svelte-realtime's and the adapter's).
const PRODUCTION_LOADER = `export async function load(url, context, next) {
	const result = await next(url, context);
	if (result.format === 'module' && result.source != null && /[\\\\/]src[\\\\/]client/.test(url)) {
		return { ...result, source: String(result.source).replaceAll('import.meta.env', '({ PROD: true, DEV: false, MODE: "production" })') };
	}
	return result;
}`;

async function client() {
	register('data:text/javascript,' + encodeURIComponent(PRODUCTION_LOADER));
	const source = flag('--client', resolve(root, 'src/client.js'));
	const scenario = /** @type {keyof typeof SCENARIOS} */ (flag('--scenario', 'cursor'));
	const kind = kindOf(scenario);
	const s = SCENARIOS[scenario];
	if (kind === 'rows') {
		setTimeout(() => { throw new Error('Timed out waiting for ' + scenario); }, 30000 + jitterMs).unref();
	}
	const wsUrl = flag('--url', '');
	let measuring = false;
	let frameMs = 0;
	let frames = 0;
	let microMs = 0;
	let microtasks = 0;
	let timerMs = 0;
	let timerCalls = 0;
	let dispatchMs = 0;
	// Values the stream published to its subscriber while measuring.
	let publishes = 0;
	// Events each subscriber of the stream's topic received while measuring (the
	// stream's listener and the reference that keeps its subscription).
	/** @type {number[]} */
	const received = [];
	const delivered = () => Math.max(0, ...received);
	// A window with requestAnimationFrame selects the browser path at load.
	/** @type {Map<number, Function>} */
	let frameCallbacks = new Map();
	let nextFrameId = 0;
	/** @type {any} */ (globalThis).window = {};
	/** @type {any} */ (globalThis).requestAnimationFrame = (/** @type {Function} */ cb) => { frameCallbacks.set(++nextFrameId, cb); return nextFrameId; };
	/** @type {any} */ (globalThis).cancelAnimationFrame = (/** @type {number} */ id) => { frameCallbacks.delete(id); };
	const runFrame = () => {
		const run = frameCallbacks;
		frameCallbacks = new Map();
		if (run.size === 0) return;
		const t = performance.now();
		for (const cb of run.values()) cb(t);
		if (measuring) { frameMs += performance.now() - t; frames++; }
	};
	let pumping = !s.hidden || hideAfter > 0;
	const pump = setInterval(() => { if (pumping) runFrame(); }, 16);
	const nativeMicrotask = globalThis.queueMicrotask;
	globalThis.queueMicrotask = (cb) => nativeMicrotask(() => {
		if (!measuring) return cb();
		const t = performance.now();
		microtasks++;
		try { cb(); } finally { microMs += performance.now() - t; }
	});
	if (jitterMs > 0) {
		// Jitter expires on a stream runtime timer. Charge this work on
		// both revisions, including merges that happen before publication.
		const runtime = await import(pathToFileURL(resolve(dirname(source), 'client-runtime.js')).href);
		runtime.setRuntimeEnv({ timers: {
			set: (cb, ms, ...args) => setTimeout(() => {
				if (!measuring || ms > jitterMs) return cb(...args);
				const t = performance.now();
				timerCalls++;
				try { cb(...args); } finally { timerMs += performance.now() - t; }
			}, ms)
		} }, { force: true });
	}
	const adapter = await import('svelte-adapter-uws/client');
	const conn = adapter.connect({ url: wsUrl });
	const on = conn.on.bind(conn);
	let beforeDelivery;
	// Time all synchronous work in each live topic callback.
	conn.on = (/** @type {string} */ topic) => {
		const store = on(topic);
		if (topic !== s.topic) return store;
		return {
			...store,
			subscribe: (/** @type {Function} */ fn) => {
				const slot = received.push(0) - 1;
				return store.subscribe((/** @type {unknown} */ v) => {
					if (!measuring) return fn(v);
					const t = performance.now();
					try {
						beforeDelivery?.(v);
						fn(v);
					} finally {
						dispatchMs += performance.now() - t;
						received[slot]++;
						if (s.hidden && hideAfter > 0 && received[slot] >= hideAfter && frames > 0) pumping = false;
					}
				});
			}
		};
	};
	const mod = await import(pathToFileURL(source).href);
	if (mod.__devtools) throw new Error('the client loaded as a development build');
	const store = mod.__stream(s.path, s.options);
	/** @type {unknown} */
	let latest;
	let loaded = false;
	/** @type {(v?: unknown) => void} */
	let done = () => {};
	const finished = new Promise((r) => { done = r; });
	const unsub = store.subscribe((/** @type {unknown} */ v) => {
		latest = v;
		if (Array.isArray(v)) loaded = true;
		if (!measuring) return;
		publishes++;
		if (isEnd(kind, v)) done();
	});
	while (!loaded) await new Promise((r) => setTimeout(r, 5));
	// Hold the handle: a dropped one is finalized at the next collection.
	/** @type {unknown} */
	let handle;
	if (scenario === 'presenceHeld') handle = store.optimistic('join', { key: 'local', name: 'Me' });
	if (scenario === 'cursorHeld') handle = store.optimistic('update', { key: 'local', x: 0, y: 0 });
	if (scenario === 'confirmed' || scenario === 'pending') {
		handle = store.optimistic('created', { id: 'local' });
		if (scenario === 'confirmed') {
			beforeDelivery = envelope => {
				if (envelope.event === 'updated') store.optimistic('updated', { ...envelope.data, n: -1 });
			};
		}
	}
	await new Promise((r) => setTimeout(r, 100));
	const heap0 = heapAfterCollection();
	let held = 0;
	const elu0 = performance.eventLoopUtilization();
	const t0 = performance.now();
	measuring = true;
	process.send?.({ go: true });
	if (s.hidden) {
		// The tab is shown once the last event has been received.
		const expected = s.total + 1;
		await new Promise((r) => { const check = setInterval(() => { if (delivered() >= expected) { clearInterval(check); r(undefined); } }, 5); });
		if (pumping) throw new Error('the tab never suspended rendering during the measured stream');
		held = heapAfterCollection() - heap0;
		pumping = true;
	}
	await finished;
	const elu = performance.eventLoopUtilization(elu0);
	const wall = performance.now() - t0;
	measuring = false;
	unsub();
	clearInterval(pump);
	conn.close?.();
	const events = s.total + 1;
	const dispatches = delivered();
	if (dispatches !== events) throw new Error(`expected ${events} events on ${s.topic}, the stream received ${dispatches}`);
	if (frames === 0 && microMs === 0) throw new Error('no queued frame was applied while measuring');
	if (jitterMs > 0 && timerCalls === 0) throw new Error('no jitter timer ran while measuring');
	const wrong = wrongFinal(kind, latest, s.total);
	if (wrong) throw new Error('wrong final value: ' + wrong);
	// Reading the handle here keeps it reachable until the run has ended.
	const shown = typeof handle === 'function' && (/** @type {any[]} */ (latest)).some((row) => row && (row.key ?? row.id) === 'local');
	if ((scenario === 'presenceHeld' || scenario === 'cursorHeld') && !shown) throw new Error('the optimistic change is no longer shown');
	process.send?.({ result: { scenario, events, dispatches, frames, microtasks, timerCalls, timerMs, publishes, activeMs: elu.active, wallMs: wall, frameMs, microMs, dispatchMs, held } });
	setTimeout(() => process.exit(0), 50);
}

function once(child, key) {
	return new Promise((resolveMsg, reject) => {
		const onMessage = (msg) => { if (msg && key in msg) { child.off('message', onMessage); resolveMsg(msg[key]); } };
		child.on('message', onMessage);
		child.once('exit', (code) => reject(new Error('child exited ' + code + ' before ' + key)));
	});
}

async function runClient(srv, url, scenario, source) {
	const child = fork(fileURLToPath(import.meta.url), ['--role', 'client', '--client', source, '--scenario', scenario, '--url', url, '--hide-after', String(hideAfter), '--jitter-ms', String(jitterMs)], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv: ['--expose-gc'] });
	await once(child, 'go');
	srv.send({ cmd: 'run', scenario, jitterMs });
	return /** @type {any} */ (await once(child, 'result'));
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const round3 = (x) => Number(x.toFixed(3));

async function orchestrate() {
	const rounds = Number(flag('--rounds', '7'));
	const baselineDir = flag('--baseline', null);
	const only = flag('--scenarios', null);
	const variants = [['current', resolve(root, 'src/client.js')]];
	if (baselineDir) {
		const baseline = resolve(baselineDir, 'src/client.js');
		const adapter = 'svelte-adapter-uws/client';
		if (createRequire(baseline).resolve(adapter) !== createRequire(import.meta.url).resolve(adapter)) {
			throw new Error('Both clients need the same adapter instance. Copy the baseline src/ into a subdirectory of this checkout.');
		}
		variants.unshift(['baseline', baseline]);
	}
	const srv = fork(fileURLToPath(import.meta.url), ['--role', 'server'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
	const url = /** @type {string} */ (await once(srv, 'ready'));
	/** @type {Record<string, Record<string, any[]>>} */
	const results = {};
	const scenarios = only ? only.split(',') : Object.keys(SCENARIOS);
	for (const scenario of scenarios) {
		results[scenario] = {};
		for (const [name] of variants) results[scenario][name] = [];
		// One unmeasured run per variant warms the server's paths.
		for (const [, source] of variants) await runClient(srv, url, scenario, source);
		for (let round = 0; round < rounds; round++) {
			const order = round % 2 ? [...variants].reverse() : variants;
			for (const [name, source] of order) results[scenario][name].push(await runClient(srv, url, scenario, source));
		}
	}
	srv.send({ cmd: 'close' });
	/** @type {Record<string, any>} */
	const summary = {};
	const per = (r, key) => (r[key] * 1000) / r.events;
	for (const [scenario, byVariant] of Object.entries(results)) {
		summary[scenario] = {};
		for (const [name, runs] of Object.entries(byVariant)) {
			summary[scenario][name] = {
				pathUsPerEvent: round3(median(runs.map((r) => per(r, 'dispatchMs') + per(r, 'frameMs') + per(r, 'microMs') + per(r, 'timerMs')))),
				dispatchUsPerEvent: round3(median(runs.map((r) => per(r, 'dispatchMs')))),
				applyUsPerEvent: round3(median(runs.map((r) => per(r, 'frameMs') + per(r, 'microMs') + per(r, 'timerMs')))),
				activeUsPerEvent: round3(median(runs.map((r) => per(r, 'activeMs')))),
				eventsPerFrame: round3(median(runs.map((r) => (r.frames ? r.dispatches / r.frames : r.dispatches)))),
				eventsPerPublish: round3(median(runs.map((r) => (r.publishes ? r.dispatches / r.publishes : r.dispatches)))),
				heldMiBWhenShown: SCENARIOS[/** @type {keyof typeof SCENARIOS} */ (scenario)].hidden ? round3(median(runs.map((r) => r.held / 1048576))) : null,
				microtasks: median(runs.map((r) => r.microtasks)),
				timerCalls: median(runs.map((r) => r.timerCalls)),
				timerUsPerEvent: round3(median(runs.map((r) => per(r, 'timerMs')))),
				pathUsPerEventRuns: runs.map((r) => round3(per(r, 'dispatchMs') + per(r, 'frameMs') + per(r, 'microMs') + per(r, 'timerMs')))
			};
		}
		if (byVariant.baseline) {
			const b = summary[scenario].baseline;
			const c = summary[scenario].current;
			const pct = (key) => round3(((c[key] - b[key]) / b[key]) * 100);
			summary[scenario].deltaPct = { path: pct('pathUsPerEvent'), dispatch: pct('dispatchUsPerEvent'), apply: pct('applyUsPerEvent'), active: pct('activeUsPerEvent') };
		}
	}
	console.log(JSON.stringify({ node: process.version, rounds, jitterMs, hideAfter, summary }, null, 2));
}

const role = flag('--role', 'orchestrate');
if (role === 'server') await server();
else if (role === 'client') await client();
else await orchestrate();
