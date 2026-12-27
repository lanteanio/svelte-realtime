import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { build } from 'vite';
import realtimePlugin from '../src/vite.js';
import {
	live,
	configureAlarm,
	setCronPlatform,
	setOperationalEventSink,
	__register,
	__registerRoomActions,
	__directCall,
	_resetAlarms,
	_prepareHmr,
	_restoreHmr
} from '../src/server.js';
import { _pollAlarms, _bindAlarmCtx } from '../src/server/alarm.js';
import { registry } from '../src/server/state.js';
import { _runShutdown, _resetLifecycle } from '../src/server/lifecycle.js';

function createDurableStore() {
	let seq = 0;
	const rows = new Map();
	const watermarks = new Map();
	const executions = new Map();
	const claims = [];
	const store = {
		rows,
		claims,
		async nextGeneration(topic) {
			const next = String(++seq);
			return next;
		},
		async get(topic) {
			return rows.get(topic) || null;
		},
		async set(topic, at, meta, generation) {
			const wm = watermarks.get(topic) || 0;
			if (Number(generation) <= wm) return false;
			watermarks.set(topic, Number(generation));
			rows.set(topic, { topic, at, meta, generation });
			return true;
		},
		async delete(topic, generation) {
			const cur = rows.get(topic);
			if (!cur || cur.generation !== generation) return false;
			rows.delete(topic);
			return true;
		},
		async due(nowMs, options) {
			const after = options?.after || null;
			return [...rows.values()]
				.filter(r => r.at <= nowMs)
				.sort((a, b) => a.at - b.at || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0))
				.filter(r => !after || r.at > after.fireAt || (r.at === after.fireAt && r.topic > after.topic));
		},
		async claim(topic, generation) {
			claims.push({ topic, generation });
			const cur = rows.get(topic);
			if (!cur || cur.generation !== generation) return null;
			rows.delete(topic);
			const key = topic + '\0' + generation;
			const prev = executions.get(key);
			const attempt = (prev?.attempt || 0) + 1;
			executions.set(key, { ...cur, attempt, status: 'claimed', claimedAt: Date.now(), failedAt: null, errorClass: null });
			return { attempt };
		},
		async complete(topic, generation, attempt) {
			const key = topic + '\0' + generation;
			const cur = executions.get(key);
			if (!cur || cur.attempt !== attempt) return false;
			executions.delete(key);
			return true;
		},
		async fail(topic, generation, attempt, info) {
			const key = topic + '\0' + generation;
			const cur = executions.get(key);
			if (!cur || cur.attempt !== attempt) return false;
			executions.set(key, { ...cur, status: 'failed', failedAt: info?.failedAt || Date.now(), errorClass: info?.errorClass || 'handler' });
			return true;
		},
		async getExecution(topic, generation) {
			return executions.get(topic + '\0' + generation) || null;
		},
		async executions() {
			return { items: [...executions.values()], next: null };
		},
		async requeue() {
			return false;
		},
		seed(topic, at, meta) {
			const generation = String(++seq);
			watermarks.set(topic, Number(generation));
			rows.set(topic, { topic, at, meta, generation });
			return generation;
		}
	};
	return store;
}

function readFired(file) {
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf8')
		.split('\n')
		.filter(Boolean)
		.map(line => JSON.parse(line));
}

function spawnWorker(scriptPath, args, env) {
	const child = spawn(process.execPath, [scriptPath, ...args], {
		env: { ...process.env, ...env },
		stdio: ['ignore', 'pipe', 'pipe']
	});
	let stdout = '';
	let stderr = '';
	child.stdout.on('data', chunk => { stdout += chunk.toString(); });
	child.stderr.on('data', chunk => { stderr += chunk.toString(); });
	return {
		child,
		getOutput: () => ({ stdout, stderr }),
		waitForLine(prefix, timeoutMs = 15000) {
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${prefix}\nstdout:\n${stdout}\nstderr:\n${stderr}`)), timeoutMs);
				const check = () => {
					for (const line of stdout.split('\n')) {
						if (line.startsWith(prefix)) {
							clearTimeout(timer);
							resolve(line.slice(prefix.length).trim());
							return true;
						}
					}
					return false;
				};
				if (check()) return;
				child.stdout.on('data', check);
				child.once('exit', (code, signal) => {
					clearTimeout(timer);
					reject(new Error(`Worker exited (${code}/${signal}) before ${prefix}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
				});
			});
		}
	};
}

async function sendRpc(ws, payload) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error('RPC timeout: ' + payload.rpc)), 10000);
		const onMessage = ({ data }) => {
			const frame = JSON.parse(data);
			if (frame.topic === '__rpc' && frame.event === payload.id) {
				clearTimeout(timer);
				ws.removeEventListener('message', onMessage);
				resolve(frame.data);
			}
		};
		ws.addEventListener('message', onMessage);
		ws.send(JSON.stringify(payload));
	});
}

describe('durable alarm recovery with Vite lazy registries', () => {
	it('recovers stream, room, and moved-id alarms on a cold leader built with Vite', async () => {
		const root = mkdtempSync(join(process.cwd(), '.alarm-build-'));
		const dir = join(root, 'src/live');
		const firedFile = join(root, 'fired.jsonl');
		const keyPrefix = 'alarm-rec-' + randomUUID() + ':';
		let workerA, workerB, socket, redisClient;
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server'; export const { init, open, message, close, unsubscribe, shutdown } = realtime();");
			writeFileSync(join(root, 'entry.js'), "export { realtime, configureAlarm, setCronPlatform, _resetAlarms, _prepareHmr, _restoreHmr } from 'svelte-realtime/server';");
			writeFileSync(join(dir, 'auction.js'), `
				import { appendFileSync } from 'node:fs';
				import { live } from 'svelte-realtime/server';
				export const events = live.public(live.stream('auction:1', async (ctx) => {
					await ctx.setAlarm(Date.now() + 3000);
					return [];
				}, {
					alarm: {
						id: 'auction-close',
						onAlarm: async (ctx) => {
							appendFileSync(process.env.FIRED_FILE, JSON.stringify({ id: 'auction-close', topic: ctx.topic, recovered: ctx.alarm.recovered }) + '\\n');
						}
					}
				}));
			`);
			writeFileSync(join(dir, 'lobby.js'), `
				import { appendFileSync } from 'node:fs';
				import { live } from 'svelte-realtime/server';
				export const room = live.room({
					topic: (ctx, id) => 'lobby:' + id,
					topicArgs: 1,
					init: () => [],
					actions: {
						arm: async (ctx) => {
							await ctx.setAlarm(Date.now() + 3000);
							return 'armed';
						}
					},
					alarm: {
						id: 'lobby-cleanup',
						onAlarm: async (ctx) => {
							appendFileSync(process.env.FIRED_FILE, JSON.stringify({ id: 'lobby-cleanup', topic: ctx.topic, recovered: ctx.alarm.recovered }) + '\\n');
						}
					}
				});
			`);
			writeFileSync(join(dir, 'moved.js'), `
				import { appendFileSync } from 'node:fs';
				import { live } from 'svelte-realtime/server';
				export const stream = live.public(live.stream('moved:1', () => [], {
					alarm: {
						id: 'moved-alarm',
						onAlarm: async (ctx) => {
							appendFileSync(process.env.FIRED_FILE, JSON.stringify({ id: 'moved-alarm', topic: ctx.topic, recovered: ctx.alarm.recovered }) + '\\n');
						}
					}
				}));
			`);

			await build({
				root,
				configFile: false,
				logLevel: 'error',
				plugins: [realtimePlugin({ typedImports: false, devtools: false })],
				build: { ssr: true, rollupOptions: { input: { index: join(root, 'entry.js') } } }
			});

			if (process.env.REDIS_URL) {
				// Two real processes backed by Redis: Worker A arms stream and room alarms,
				// then dies via SIGKILL. Worker B boots cold as leader with zero browser
				// connections and recovers every alarm on schedule.
				const workerScript = join(root, 'worker.mjs');
				writeFileSync(workerScript, `
					import { pathToFileURL } from 'node:url';
					import { createTestServer } from 'svelte-adapter-uws/testing';
					import { createRedisClient } from 'svelte-adapter-uws-extensions/redis';
					import { createAlarmStore } from 'svelte-adapter-uws-extensions/redis/alarm-store';
					const role = process.argv[2];
					const registryUrl = pathToFileURL(process.env.REGISTRY_PATH).href;
					const entryUrl = pathToFileURL(process.env.ENTRY_PATH).href;
					await import(registryUrl);
					const { realtime, configureAlarm, setCronPlatform } = await import(entryUrl);
					const client = createRedisClient({ url: process.env.REDIS_URL, keyPrefix: process.env.KEY_PREFIX, autoShutdown: false });
					const store = createAlarmStore(client);
					configureAlarm({ store, leader: () => role === 'leader', pollMs: 100 });
					const hooks = realtime({ subscribe: () => true });
					const server = await createTestServer({
						handler: {
							...hooks,
							init(ctx) {
								setCronPlatform(ctx.platform);
								return hooks.init(ctx);
							}
						}
					});
					console.log('READY:' + server.wsUrl);
					process.on('SIGTERM', async () => {
						await server.close();
						await client.quit();
						process.exit(0);
					});
				`);

				const env = {
					REDIS_URL: process.env.REDIS_URL,
					KEY_PREFIX: keyPrefix,
					FIRED_FILE: firedFile,
					REGISTRY_PATH: join(root, 'dist/__live-registry.js'),
					ENTRY_PATH: join(root, 'dist/index.js')
				};
				// Connect Redis before arming alarms so Worker A is killed well ahead of the deadline.
				const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
				const { createAlarmStore } = await import('svelte-adapter-uws-extensions/redis/alarm-store');
				redisClient = createRedisClient({ url: process.env.REDIS_URL, keyPrefix, autoShutdown: false });
				const seedStore = createAlarmStore(redisClient);

				workerA = spawnWorker(workerScript, ['owner'], env);
				const wsUrlA = await workerA.waitForLine('READY:');

				// Connect a real browser socket to Worker A and arm both a stream alarm
				// (via its loader) and a room alarm (via a room action).
				socket = new WebSocket(wsUrlA);
				await new Promise((resolve, reject) => {
					socket.addEventListener('open', resolve, { once: true });
					socket.addEventListener('error', reject, { once: true });
				});
				const streamRes = await sendRpc(socket, { rpc: 'auction/events', id: 's1', args: [], stream: true });
				expect(streamRes.ok).toBe(true);
				const actionRes = await sendRpc(socket, { rpc: 'lobby/room/__action/arm', id: 'a1', args: ['alpha'] });
				expect(actionRes).toMatchObject({ ok: true, data: 'armed' });

				// Also seed a moved-path alarm in Redis whose stored path no longer matches
				// the declaration path, so recovery must load every lazy entry to find its id.
				const movedGen = await seedStore.nextGeneration('moved:1');
				await seedStore.set('moved:1', Date.now() + 2500, { path: 'legacy/old-path', alarmId: 'moved-alarm', tenantId: null }, movedGen);

				// Confirm Worker A persisted both alarms (with stable alarmIds) before killing it.
				expect((await seedStore.get('auction:1'))?.meta?.alarmId).toBe('auction-close');
				expect((await seedStore.get('lobby:alpha'))?.meta?.alarmId).toBe('lobby-cleanup');

				socket.close();
				socket = null;
				// Kill Worker A immediately before any of its in-memory timers fire.
				workerA.child.kill('SIGKILL');
				await new Promise(resolve => workerA.child.once('exit', resolve));
				workerA = null;

				// Start Worker B cold as leader. Nobody connects to Worker B.
				workerB = spawnWorker(workerScript, ['leader'], env);
				await workerB.waitForLine('READY:');

				await expect.poll(() => readFired(firedFile).map(r => r.id).sort(), { timeout: 10000 })
					.toEqual(['auction-close', 'lobby-cleanup', 'moved-alarm']);
				const records = readFired(firedFile);
				expect(records.every(r => r.recovered === true)).toBe(true);
			} else {
				// Without REDIS_URL, still exercise the real Vite-built lazy registry on
				// a cold leader with zero opened streams or rooms.
				const prevFired = process.env.FIRED_FILE;
				process.env.FIRED_FILE = firedFile;
				const { configureAlarm: cfg, setCronPlatform: setPlat, _resetAlarms: reset, _prepareHmr: prep, _restoreHmr: rest } =
					await import(pathToFileURL(join(root, 'dist/index.js')).href);
				const snap = prep();
				try {
					await import(pathToFileURL(join(root, 'dist/__live-registry.js')).href);
					const store = createDurableStore();
					setPlat({ publish() {}, send() {}, authorizeWireSubscribe() { return true; } });
					store.seed('auction:1', Date.now() - 50, { path: 'auction/events', alarmId: 'auction-close', tenantId: null });
					store.seed('lobby:alpha', Date.now() - 50, { path: 'lobby/room/__data', alarmId: 'lobby-cleanup', tenantId: null });
					store.seed('moved:1', Date.now() - 50, { path: 'legacy/old-path', alarmId: 'moved-alarm', tenantId: null });
					cfg({ store, leader: () => true, pollMs: 50 });
					await expect.poll(() => readFired(firedFile).map(r => r.id).sort(), { timeout: 5000 })
						.toEqual(['auction-close', 'lobby-cleanup', 'moved-alarm']);
					expect(store.rows.size).toBe(0);
				} finally {
					reset();
					cfg(null);
					rest(snap);
					if (prevFired === undefined) delete process.env.FIRED_FILE;
					else process.env.FIRED_FILE = prevFired;
				}
			}
		} finally {
			socket?.close();
			if (workerA) { workerA.child.kill('SIGKILL'); await new Promise(r => workerA.child.once('exit', r)); }
			if (workerB) { workerB.child.kill('SIGKILL'); await new Promise(r => workerB.child.once('exit', r)); }
			if (redisClient) {
				try {
					let cursor = '0';
					do {
						const [next, keys] = await redisClient.redis.scan(cursor, 'MATCH', keyPrefix + '*');
						cursor = next;
						if (keys.length) await redisClient.redis.del(...keys);
					} while (cursor !== '0');
				} finally { await redisClient.quit(); }
			}
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);

	it('fails closed on duplicate alarm.id when only one declaration was loaded in a built Vite app', async () => {
		const root = mkdtempSync(join(process.cwd(), '.alarm-dup-'));
		const dir = join(root, 'src/live');
		const fired = [];
		const key = '__alarmDupFired_' + randomUUID().replaceAll('-', '');
		globalThis[key] = fired;
		try {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(root, 'src/hooks.ws.js'), "import { realtime } from 'svelte-realtime/server'; export const { init, open, message, close, unsubscribe, shutdown } = realtime();");
			writeFileSync(join(root, 'entry.js'), "export { configureAlarm, setCronPlatform, setOperationalEventSink, __directCall, _resetAlarms, _prepareHmr, _restoreHmr } from 'svelte-realtime/server';");
			for (const name of ['dupA', 'dupB']) {
				writeFileSync(join(dir, name + '.js'), `
					import { live } from 'svelte-realtime/server';
					export const feed = live.public(live.stream(${JSON.stringify(name + ':1')}, () => ${JSON.stringify(name)}, {
						alarm: {
							id: 'shared-dup-id',
							onAlarm: () => { globalThis[${JSON.stringify(key)}].push(${JSON.stringify(name)}); }
						}
					}));
				`);
			}

			await build({
				root,
				configFile: false,
				logLevel: 'error',
				plugins: [realtimePlugin({ typedImports: false, devtools: false })],
				build: { ssr: true, rollupOptions: { input: { index: join(root, 'entry.js') } } }
			});

			const rt = await import(pathToFileURL(join(root, 'dist/index.js')).href);
			const snap = rt._prepareHmr();
			try {
				await import(pathToFileURL(join(root, 'dist/__live-registry.js')).href);
				const events = [];
				rt.setOperationalEventSink(e => events.push(e));
				const platform = { publish() {}, send() {}, authorizeWireSubscribe() { return true; } };
				rt.setCronPlatform(platform);

				// Load ONLY dupA through a normal call; dupB remains a lazy loader.
				expect(await rt.__directCall('dupA/feed', [], platform, { user: { id: 'u1' } })).toBe('dupA');

				const store = createDurableStore();
				store.seed('dupB:1', Date.now() - 50, { path: 'dupB/feed', alarmId: 'shared-dup-id', tenantId: null });
				rt.configureAlarm({ store, leader: () => true, pollMs: 50 });

				await expect.poll(
					() => events.some(e => e.event === 'alarm.recovery.unresolved' && e.attributes?.reason === 'duplicate-id'),
					{ timeout: 5000 }
				).toBe(true);
				expect(fired).toEqual([]);
				expect(store.claims).toEqual([]);
				expect(store.rows.has('dupB:1')).toBe(true);
			} finally {
				rt._resetAlarms();
				rt.configureAlarm(null);
				rt.setOperationalEventSink(null);
				rt._restoreHmr(snap);
			}
		} finally {
			delete globalThis[key];
			rmSync(root, { recursive: true, force: true });
		}
	}, 30000);
});

describe('alarm recovery lazy registry invariants', () => {
	let hmrSnap = null;
	afterEach(() => {
		_resetAlarms();
		configureAlarm(null);
		setOperationalEventSink(null);
		_resetLifecycle();
		if (hmrSnap) {
			_restoreHmr(hmrSnap);
			hmrSnap = null;
		}
	});

	it('does not load lazy registry modules on non-leader polls, empty polls, or locally-timed rows', async () => {
		hmrSnap = _prepareHmr();
		let loads = 0;
		const lazyStream = Object.assign(async () => {
			loads++;
			return live.stream('lazy:idle', () => [], { alarm: { id: 'lazy-idle', onAlarm: () => {} } });
		}, { __lazy: true });
		__register('lazy/idle', lazyStream);

		const store = createDurableStore();
		setCronPlatform({ publish() {}, send() {}, authorizeWireSubscribe() { return true; } });

		// 1. Non-leader poll with a due row must not load anything.
		store.seed('lazy:idle', Date.now() - 100, { path: 'lazy/idle', alarmId: 'lazy-idle', tenantId: null });
		configureAlarm({ store, leader: () => false, pollMs: 60000 });
		await _pollAlarms();
		expect(loads).toBe(0);

		// 2. Leader poll with no due rows must not load anything.
		store.rows.clear();
		configureAlarm({ store, leader: () => true, pollMs: 60000 });
		await _pollAlarms();
		expect(loads).toBe(0);

		// 3. Leader poll where the only due row is already owned by a local timer must not load.
		const localCtx = { tenantId: null };
		_bindAlarmCtx(localCtx, { wireTopic: 'local:owned', onAlarm: () => {}, path: 'local/owned', alarmId: 'local-owned' });
		await localCtx.setAlarm(Date.now() + 60000);
		const ownedRow = store.rows.get('local:owned');
		ownedRow.at = Date.now() - 100;
		await _pollAlarms();
		expect(loads).toBe(0);

		// 4. Leader poll where the only row is still in the future must not load.
		store.rows.clear();
		store.seed('lazy:idle', Date.now() + 60000, { path: 'lazy/idle', alarmId: 'lazy-idle', tenantId: null });
		await _pollAlarms();
		expect(loads).toBe(0);
	});

	it('reports a throwing lazy module once without blocking other alarms and recovers after a reload replaces it', async () => {
		hmrSnap = _prepareHmr();
		const events = [];
		setOperationalEventSink(e => events.push(e));
		const fired = [];

		let brokenAttempts = 0;
		const makeBroken = () => Object.assign(async () => {
			brokenAttempts++;
			throw new Error('module syntax boom');
		}, { __lazy: true });
		const healthyLoader = Object.assign(async () => live.stream('healthy:1', () => [], {
			alarm: { id: 'healthy-id', onAlarm: () => { fired.push('healthy-id'); } }
		}), { __lazy: true });

		// Simulate a broken live.room module with multiple sibling lazy sub-streams.
		for (const sub of ['__data', '__presence', '__owner', '__cursors', '__rooms', '__roomsSync']) {
			__register('broken/room/' + sub, makeBroken(), 'broken');
		}
		__register('healthy/stream', healthyLoader);

		const store = createDurableStore();
		setCronPlatform({ publish() {}, send() {}, authorizeWireSubscribe() { return true; } });
		configureAlarm({ store, leader: () => true, pollMs: 60000 });

		store.seed('broken:1', Date.now() - 100, { path: 'broken/room/__data', alarmId: 'broken-id', tenantId: null });
		store.seed('healthy:1', Date.now() - 100, { path: 'healthy/stream', alarmId: 'healthy-id', tenantId: null });

		// Poll 1: broken module throws -> attempted and reported ONCE across all 6 sibling entries,
		// healthy still loads and fires, broken row is retained in the store.
		await _pollAlarms();
		expect(brokenAttempts).toBe(1);
		expect(fired).toEqual(['healthy-id']);
		expect(store.rows.has('healthy:1')).toBe(false);
		expect(store.rows.has('broken:1')).toBe(true);
		const lazyFailuresAfterPoll1 = events.filter(e => e.event === 'alarm.lazy.failed');
		expect(lazyFailuresAfterPoll1).toHaveLength(1);
		expect(events.filter(e => e.event === 'alarm.recovery.unresolved')).toHaveLength(1);

		// Poll 2: same unchanged broken module must NOT emit alarm.lazy.failed again and attempts once.
		await _pollAlarms();
		expect(brokenAttempts).toBe(2);
		expect(events.filter(e => e.event === 'alarm.lazy.failed')).toHaveLength(1);
		expect(store.rows.has('broken:1')).toBe(true);

		// Simulate dev reload replacing the broken entry with a fixed lazy loader.
		const fixedLoader = Object.assign(async () => live.stream('broken:1', () => [], {
			alarm: { id: 'broken-id', onAlarm: () => { fired.push('broken-id'); } }
		}), { __lazy: true });
		__register('broken/room/__data', fixedLoader, 'broken');

		// Poll 3: new lazy loader loads and fires the previously retained alarm.
		await _pollAlarms();
		expect(fired).toEqual(['healthy-id', 'broken-id']);
		expect(store.rows.has('broken:1')).toBe(false);
	});

	it('keeps failure groups separate when two modules reuse one lazy loader', async () => {
		hmrSnap = _prepareHmr();
		const fired = [];
		let attempts = 0;
		const loader = Object.assign(async () => {
			if (++attempts === 1) throw new Error('first module unavailable');
			return live.stream('shared:recovery', () => [], {
				alarm: { id: 'shared-id', onAlarm: () => { fired.push('shared-id'); } }
			});
		}, { __lazy: true });
		__register('first/stream', loader, 'first');
		__register('second/stream', loader, 'second');

		const store = createDurableStore();
		setCronPlatform({ publish() {}, send() {}, authorizeWireSubscribe() { return true; } });
		configureAlarm({ store, leader: () => true, pollMs: 60000 });
		store.seed('shared:recovery', Date.now() - 100, { path: 'second/stream', alarmId: 'shared-id', tenantId: null });

		await _pollAlarms();
		expect(attempts).toBe(2);
		expect(fired).toEqual(['shared-id']);
		expect(store.rows.has('shared:recovery')).toBe(false);
	});

	it('fires the other alarms when a module never finishes loading', async () => {
		hmrSnap = _prepareHmr();
		const events = [], fired = [];
		setOperationalEventSink(e => events.push(e.event));
		const stream = id => live.stream(id + ':1', () => [], { alarm: { id, onAlarm: () => { fired.push(id); } } });
		let finish, loads = 0;
		__register('hung/stream', Object.assign(() => { loads++; return new Promise(resolve => { finish = resolve; }); }, { __lazy: true }));
		__register('healthy/stream', Object.assign(async () => stream('healthy'), { __lazy: true }));
		const store = createDurableStore();
		setCronPlatform({ publish() {}, send() {}, authorizeWireSubscribe() { return true; } });
		configureAlarm({ store, leader: () => true, pollMs: 60000 });
		const seed = id => store.seed(id + ':1', Date.now() - 100, { path: id + '/stream', alarmId: id, tenantId: null });
		seed('hung');
		seed('healthy');

		vi.useFakeTimers();
		onTestFinished(() => { vi.useRealTimers(); });
		const poll = _pollAlarms();
		await vi.advanceTimersByTimeAsync(9999);
		expect(fired).toEqual([]);
		await vi.advanceTimersByTimeAsync(1);
		await poll;
		expect(fired).toEqual(['healthy']);
		expect(events).toEqual(['alarm.lazy.failed', 'alarm.recovery.unresolved']);

		// The next poll does not wait for that import again.
		seed('healthy');
		await _pollAlarms();
		expect(fired).toEqual(['healthy', 'healthy']);
		expect(loads).toBe(1);

		finish(stream('hung'));
		await vi.advanceTimersByTimeAsync(0);
		await _pollAlarms();
		expect(fired).toEqual(['healthy', 'healthy', 'hung']);
		expect(events).toHaveLength(2);
	});

	it('persists stable alarmId when a live.room action arms an alarm', async () => {
		hmrSnap = _prepareHmr();
		const store = createDurableStore();
		const platform = { publish() {}, send() {}, authorizeWireSubscribe() { return true; } };
		setCronPlatform(platform);
		configureAlarm({ store, leader: () => true, pollMs: 60000 });

		const room = live.room({
			topic: (_ctx, id) => 'room-id-test:' + id,
			topicArgs: 1,
			init: () => [],
			actions: {
				arm: async (ctx) => {
					await ctx.setAlarm(Date.now() + 60000);
					return 'ok';
				}
			},
			alarm: { id: 'room-action-stable-id', onAlarm: () => {} }
		});
		__registerRoomActions('rooms/testRoom', Object.assign(async () => room, { __lazy: true }));
		expect(await __directCall('rooms/testRoom/__action/arm', ['r1'], platform, { user: { id: 'u1' } })).toBe('ok');
		const saved = await store.get('room-id-test:r1');
		expect(saved?.meta?.alarmId).toBe('room-action-stable-id');
		expect(saved?.meta?.path).toBe('rooms/testRoom/__data');
	});

	it('re-checks leadership and shutdown after loading lazy modules before claiming any alarm', async () => {
		hmrSnap = _prepareHmr();
		const events = [];
		setOperationalEventSink(e => events.push(e));
		const fired = [];
		let isLeader = true;

		// Case 1: leadership lost while lazy module is loading.
		const slowLoader1 = Object.assign(async () => {
			await Promise.resolve();
			isLeader = false;
			return live.stream('slow:1', () => [], {
				alarm: { id: 'slow-leader', onAlarm: () => { fired.push('slow-leader'); } }
			});
		}, { __lazy: true });
		__register('slow/leader', slowLoader1);

		const store = createDurableStore();
		const platform = { publish() {}, send() {}, authorizeWireSubscribe() { return true; } };
		setCronPlatform(platform);
		configureAlarm({ store, leader: () => isLeader, pollMs: 60000 });
		store.seed('slow:1', Date.now() - 100, { path: 'slow/leader', alarmId: 'slow-leader', tenantId: null });

		await _pollAlarms();
		expect(store.claims).toEqual([]);
		expect(fired).toEqual([]);
		expect(store.rows.has('slow:1')).toBe(true);

		// Case 2: shutdown begins while lazy module is loading.
		isLeader = true;
		let shutdownPromise = null;
		const slowLoader2 = Object.assign(async () => {
			await Promise.resolve();
			shutdownPromise = _runShutdown({ platform });
			return live.stream('slow:2', () => [], {
				alarm: { id: 'slow-shutdown', onAlarm: () => { fired.push('slow-shutdown'); } }
			});
		}, { __lazy: true });
		__register('slow/shutdown', slowLoader2);
		store.rows.clear();
		store.seed('slow:2', Date.now() - 100, { path: 'slow/shutdown', alarmId: 'slow-shutdown', tenantId: null });

		await _pollAlarms();
		await shutdownPromise;
		expect(events.filter(e => e.event === 'alarm.lazy.failed')).toEqual([]);
		expect(store.claims).toEqual([]);
		expect(fired).toEqual([]);
		expect(store.rows.has('slow:2')).toBe(true);
	});
});
