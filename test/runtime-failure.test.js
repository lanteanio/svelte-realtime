import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as smoothRuntime from 'svelte-adapter-uws/plugins/smooth';
import { memoryAlarmStore } from './helpers/alarm-store.js';
import { mockPlatform } from './helpers/mock-platform.js';
import { mockWs } from './helpers/mock-ws.js';

const marker = 'private-tenant-and-error';
const topic = 'room:' + marker;
const fail = () => { throw new Error(marker); };
let server, restore, records, warn, error;

beforeEach(async () => {
	vi.resetModules();
	vi.stubEnv('NODE_ENV', 'production');
	server = await import('../src/server.js');
	expect((await import('../src/server/env.js'))._IS_DEV).toBe(false);
	records = [];
	restore = server.setOperationalEventSink(record => { records.push(record); });
	warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	error = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
	server._resetAlarms();
	server._resetSmooth();
	server._setSmoothRuntime(null);
	restore();
	vi.useRealTimers();
	vi.unstubAllEnvs();
	const consoleCalls = [...warn.mock.calls, ...error.mock.calls];
	vi.restoreAllMocks();
	expect(consoleCalls).toEqual([]);
	expect(JSON.stringify(records)).not.toContain(marker);
	for (const record of records.filter(row => row.severity !== 'info')) {
		expect(record).toMatchObject({ source: 'svelte-realtime', dataClass: 'pseudonymous' });
		expect(JSON.stringify(record.attributes).length).toBeLessThan(512);
	}
});

const events = () => records.map(record => record.event);

it('continues teardown after scheduler and handler failures without inspecting thrown objects', async () => {
	const lifecycle = await import('../src/server/lifecycle.js');
	const getter = vi.fn(fail);
	lifecycle._installLifecycle(fail, () => {});
	server.onShutdown(async () => { throw Object.defineProperty(new Error(), 'message', { get: getter }); });
	const last = vi.fn();
	server.onShutdown(last);
	const drain = await lifecycle._runShutdown();
	expect(drain.drained).toBe(true);
	expect(last).toHaveBeenCalledOnce();
	expect(getter).not.toHaveBeenCalled();
	expect(events()).toEqual(['shutdown.scheduler-stop.failed', 'shutdown.drain.completed', 'shutdown.handler.failed']);
	expect(records[0].attributes.error.ref).toMatch(/^error:[\w-]{16}$/);
	expect(records[2].attributes.error).toEqual({ kind: 'error', valueType: 'error' });
});

it('keeps resolving the lazy queue and reports the final configuration check separately', async () => {
	const lazy = await import('../src/server/lazy.js');
	const later = vi.fn();
	lazy._queueLazy({ type: 'cron', path: marker, loader: fail });
	lazy._queueLazy({ type: 'cron', path: 'later', loader: later });
	lazy._setAfterLazyResolve(fail);
	await Promise.all([lazy._resolveAllLazy(), lazy._resolveAllLazy()]);
	expect(later).toHaveBeenCalledOnce();
	expect(events()).toEqual(['lazy.registration.failed', 'lazy.configuration.failed']);
	expect(records[0].message).toContain('REALTIME-ERR-LAZY-REGISTRATION');
	expect(records[0].attributes.path.ref).toMatch(/^path:[\w-]{16}$/);
	expect(records[0].attributes.error.ref).toBe(records[1].attributes.error.ref);
});

it('skips a cron tick, an in-memory alarm and recovery polls on leader or store failure', async () => {
	vi.useFakeTimers();
	const { _tickCron } = await import('../src/server/cron-engine.js');
	const { _bindAlarmCtx, _pollAlarms } = await import('../src/server/alarm.js');
	server.configureCron({ leader: fail });
	await _tickCron();
	server.configureAlarm({ leader: fail });
	const ctx = {}, onAlarm = vi.fn();
	_bindAlarmCtx(ctx, { wireTopic: topic, onAlarm });
	await ctx.setAlarm(Date.now() - 10);
	await vi.advanceTimersByTimeAsync(10);
	const store = memoryAlarmStore();
	store.due = vi.fn().mockRejectedValue(new Error(marker));
	server.configureAlarm({ store, leader: fail });
	await _pollAlarms();
	expect(store.due).not.toHaveBeenCalled();
	server.configureAlarm({ store, leader: () => true });
	await _pollAlarms();
	expect(store.due).toHaveBeenCalledOnce();
	expect(onAlarm).not.toHaveBeenCalled();
	expect(events()).toEqual(['cron.leader.failed', 'alarm.leader.failed', 'alarm.leader.failed', 'alarm.due.failed']);
	expect(records.slice(1, 3).map(row => row.attributes.recovered)).toEqual([false, true]);
});

it('correlates precise and recovered misfires with the same private topic reference', async () => {
	vi.useFakeTimers();
	const { registry } = await import('../src/server/state.js');
	const { _bindAlarmCtx, _pollAlarms } = await import('../src/server/alarm.js');
	const ctx = {}, onAlarm = vi.fn(), misfireMs = 100;
	_bindAlarmCtx(ctx, { wireTopic: topic, onAlarm, misfireMs });
	await ctx.setAlarm(Date.now() - 5000);
	await vi.advanceTimersByTimeAsync(10);
	const store = memoryAlarmStore();
	registry.set('rooms/late', server.live.stream('late', () => ({}), { alarm: { onAlarm, misfireMs } }));
	server.configureAlarm({ store });
	store.seed(topic, Date.now() - 5000, { path: 'rooms/late', tenantId: null });
	await _pollAlarms();
	expect(store.rows.has(topic)).toBe(false);
	expect(onAlarm).not.toHaveBeenCalled();
	expect(events()).toEqual(['alarm.misfire.skipped', 'alarm.misfire.skipped']);
	expect(records[0].message).toBe(records[1].message);
	expect(records[0].attributes).toMatchObject({ recovered: false, misfireMs, topic: { ref: expect.stringMatching(/^topic:[\w-]{16}$/) } });
	expect(records[1].attributes).toMatchObject({ recovered: true, misfireMs, topic: records[0].attributes.topic });
	expect(records[1].attributes.lateMs).toBeGreaterThan(misfireMs);
});

it('reports empty derived sources without disclosing subscription identities', async () => {
	const { _activateDynamicDerived } = await import('../src/server/reactive.js');
	const derived = server.live.derived(() => [], () => 1);
	server.__registerDerived('stats/empty', derived);
	for (const name of [topic, topic + '-other']) _activateDynamicDerived(derived, name, {}, []);
	expect(events()).toEqual(['reactive.derived.empty-sources', 'reactive.derived.empty-sources']);
	expect(records[0].attributes.topic.ref).not.toBe(records[1].attributes.topic.ref);
});

it('reports a throwing smooth tick once per room and still completes cleanup', async () => {
	server._setSmoothRuntime(smoothRuntime);
	const shape = server.live.smooth({
		topic, initial: { x: 0 }, apply: state => state, onTick: fail, onEmpty: fail, tickMs: 1000
	});
	server.__register('rooms/sync', server.live.public(shape.__smoothSync));
	const ws = mockWs({ id: 'one' }), platform = mockPlatform();
	const frame = new TextEncoder().encode(JSON.stringify({ rpc: 'rooms/sync', id: 'sync', args: [] }));
	server.handleRpc(ws, frame.buffer, platform, {});
	const { _smoothTopics } = await import('../src/server/smooth.js');
	await vi.waitFor(() => expect(platform.sent.find(row => row.topic === '__rpc')?.data).toMatchObject({ ok: true }));
	const rec = _smoothTopics.get(topic);
	rec.world.run([], [], 1);
	rec.world.run([], [], 2);
	server.close(ws, { platform });
	expect(_smoothTopics.has(topic)).toBe(false);
	expect(events()).toEqual(['smooth.tick.failed', 'smooth.empty.failed']);
	expect(records[0].attributes.topic).toEqual(records[1].attributes.topic);
});
