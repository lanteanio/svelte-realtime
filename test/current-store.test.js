import { it, expect, vi } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import { compileModule } from 'svelte/compiler';
import ts from 'typescript';
import { _generateSsrStubs } from '../src/vite/codegen-ssr.js';
import { _generateClientStubs } from '../src/vite/codegen-client.js';
import { _generateTypeDeclarations } from '../src/vite/codegen-types.js';

const roomSource = `// realtime-allow-public
import { live } from 'svelte-realtime/server';
export const room = live.room({ topic: (ctx, id) => 'room:' + id, init: () => [], presence: ctx => ({ key: ctx.user.id }), cursors: true, owner: true });
export const multi = live.multiplayer({ topic: (ctx, id) => 'multi:' + id, init: () => [], presence: ctx => ({ key: ctx.user.id }), cursors: true, owner: true, reactions: true });
`;

it('reads ordinary Svelte inputs before subscribing and after detaching', async () => {
	const { writable } = await import('svelte/store');
	const { combine } = await import('../src/client.js');
	let starts = 0;
	let stops = 0;
	const a = writable(1, () => {
		starts++;
		return () => { stops++; };
	});
	const b = writable(2);
	const sum = combine(a, b, (x, y) => x + y);
	expect(sum.current).toBe(3);
	expect([starts, stops]).toEqual([1, 1]);
	const seen = [];
	const stop = sum.subscribe(value => seen.push(value));
	a.set(2);
	expect(seen).toEqual([3, 4]);
	stop();
	a.set(3);
	expect(sum.current).toBe(5);
	expect(seen).toEqual([3, 4]);

	const row = { n: 1 };
	const item = writable(row);
	const product = combine(item, sum, (value, total) => value.n * total);
	expect(product.current).toBe(5);
	row.n = 2;
	item.set(row);
	expect(product.current).toBe(10);
});

it('reads an active combination without resubscribing its foreign inputs', async () => {
	const { writable } = await import('svelte/store');
	const { combine } = await import('../src/client.js');
	const source = writable(1);
	const subscribe = vi.fn(run => source.subscribe(run));
	const result = combine({ subscribe }, writable(2), (x, y) => x + y);
	const stop = result.subscribe(() => {});
	expect(result.current).toBe(3);
	source.set(3);
	expect(result.current).toBe(5);
	expect(subscribe).toHaveBeenCalledTimes(1);
	stop();
});

it('releases inputs when starting a combination fails', async () => {
	const { writable } = await import('svelte/store');
	const { combine } = await import('../src/client.js');
	const stopSource = vi.fn();
	const first = writable(1, () => stopSource);
	let failInput = true;
	const second = { subscribe(run) {
		if (failInput) throw new Error('input unavailable');
		run(2);
		return () => {};
	} };
	const result = combine(first, second, (x, y) => {
		if (x < 2) throw new Error('projection unavailable');
		return x + y;
	});
	expect(() => result.subscribe(() => {})).toThrow('input unavailable');
	expect(stopSource).toHaveBeenCalledTimes(1);
	failInput = false;
	expect(() => result.subscribe(() => {})).toThrow('projection unavailable');
	expect(stopSource).toHaveBeenCalledTimes(2);
	first.set(3);
	expect(result.current).toBe(5);
	expect(() => result.subscribe(() => { throw new Error('reader failed'); })).toThrow('reader failed');
	const observed = vi.fn();
	const stop = result.subscribe(observed);
	const secondStop = result.subscribe(observed);
	observed.mockClear();
	first.set(4);
	expect(observed.mock.calls).toEqual([[6], [6]]);
	stop();
	stop();
	first.set(5);
	expect(observed.mock.calls).toEqual([[6], [6], [7]]);
	secondStop();
	const fresh = result.subscribe(observed);
	stop();
	first.set(6);
	expect(observed).toHaveBeenLastCalledWith(8);
	fresh();
});

it('reads every client store through current with real Svelte effects and no cold wire subscriptions', () => {
	const dir = mkdtempSync(resolve('test/__current_rune__'));
	try {
		const rooms = resolve(dir, 'rooms.js');
		writeFileSync(rooms, roomSource);
		const basicRoom = resolve(dir, 'basic-room.js');
		writeFileSync(basicRoom, roomSource.replace(/^export const multi = .*;$/m, ''));
		const multiplayer = compileModule(readFileSync(resolve('src/client-multiplayer.svelte.js'), 'utf8'), { filename: 'multiplayer.svelte.js', generate: 'client' }).js.code;
		writeFileSync(resolve(dir, 'multiplayer.js'), multiplayer.replaceAll("from './", "from '../../src/"));
		writeFileSync(resolve(dir, 'rooms-client.js'), _generateClientStubs(basicRoom, 'current-rooms', 'src/live'));
		writeFileSync(resolve(dir, 'multiplayer-client.js'), _generateClientStubs(rooms, 'current-multiplayer', 'src/live').replace("'svelte-realtime/multiplayer'", "'./multiplayer.js'"));
		writeFileSync(resolve(dir, 'watch.js'), compileModule(`
			export class State {
				store;
				value = $derived(this.store.current);
				constructor(store) { this.store = store; }
			}
			export function watch(read, create) {
				const values = [];
				const stop = $effect.root(() => {
					const input = create?.();
					const value = $derived.by(() => read(input));
					$effect.pre(() => { values.push(value); });
				});
				return { values, stop };
			}
		`, { filename: 'watch.svelte.js', generate: 'client' }).js.code);
		writeFileSync(resolve(dir, 'run.js'), `
import assert from 'node:assert/strict';
globalThis.requestAnimationFrame = callback => setTimeout(() => callback(performance.now()), 0);
globalThis.cancelAnimationFrame = handle => clearTimeout(handle);
const { watch, State } = await import('./watch.js');
class Socket {
	static sockets = [];
	static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
	constructor() { this.readyState = 0; this.sent = []; Socket.sockets.push(this); queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }); }
	send(frame) { this.sent.push(JSON.parse(frame)); }
	close(code = 1000) { this.readyState = 3; queueMicrotask(() => this.onclose?.({ code, reason: '' })); }
	receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); }
}
globalThis.WebSocket = Socket;
globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' }, addEventListener() {}, removeEventListener() {} };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const client = await import('../../src/client.js');
const adapter = await import('svelte-adapter-uws/client');
const offline = await import('../../src/client/offline.js');
const stream = client.__stream('current/rows', { merge: 'crud', pendingDelay: 0 });
const ownedStreams = [stream];
stream.hydrate([{ id: 1, value: 2 }]);
let projections = 0;
let combinations = 0;
const mapped = stream.map(row => { projections++; return row.value; });
const combined = client.combine(mapped, client.pendingMutations, (rows, pending) => { combinations++; return { rows, pending }; });
const { writable } = await import('svelte/store');
const factor = writable(2);
const weighted = client.combine(mapped, factor, (rows, n) => rows[0] * n);
assert.equal(weighted.current, 4);
factor.set(3);
assert.equal(weighted.current, 6);
const conditional = stream.when(true);
const events = client.onDerived(value => 'derived:' + value, client.status);
const stores = { stream, mapped, combined, conditional, error: stream.error, streamStatus: stream.status, pending: stream.pending, phase: stream.phase,
	status: client.status, failure: client.failure, health: client.health, degradation: client.degradation,
	quiescent: client.quiescent, pendingMutations: client.pendingMutations, uploading: client.uploading, empty: client.empty, events };
for (const [name, store] of Object.entries(stores)) assert.ok('current' in store, name + ' exposes current');
for (let i = 0; i < 3; i++) for (const store of Object.values(stores)) void store.current;
await tick();
assert.equal(Socket.sockets.length, 0, 'plain reads must not open a socket');
assert.deepEqual(stream.current, [{ id: 1, value: 2 }]);
assert.deepEqual(mapped.current, [2]);
assert.deepEqual(combined.current, { rows: [2], pending: 0 });
assert.equal(mapped.current, mapped.current, 'mapped snapshots retain their identity');
assert.equal(combined.current, combined.current, 'combined snapshots retain their identity');
assert.equal(projections, 1, 'plain reads do not repeat user projections');
assert.equal(combinations, 1, 'plain reads do not repeat user combinations');
assert.equal(stream.rune(), stream, 'rune is the same handle');
assert.equal(mapped.rune(), mapped);
assert.equal(client.createReactiveStream(stream), stream);
assert.equal(client.status.current, 'disconnected');
assert.equal(client.failure.current, null);
assert.equal(client.quiescent.current, true);
assert.equal(client.health.current, 'healthy');
assert.equal(client.degradation.current.active, false);
assert.equal(client.pendingMutations.current, 0);
assert.equal(client.uploading.current, false);
assert.equal(client.empty.current, undefined);
assert.equal(stream.error.current, null);
assert.equal(stream.status.current, 'loading');
assert.equal(stream.pending.current, false);
assert.equal(stream.phase.current, 'initialized');
assert.equal(events.current, null);
const chainedMapped = mapped.map(n => n * 10);
assert.deepEqual(chainedMapped.current, [20]);
const preToggle = writable(true);
const preFalseToggle = writable(false);
let preEnabled = true;
const whenPreStore = stream.when(preToggle);
const whenPreFalseStore = stream.when(preFalseToggle);
const whenPreGetter = stream.when(() => preEnabled);
assert.deepEqual(whenPreStore.current, [{ id: 1, value: 2 }], 'when(writable(true)).current is truthful before subscribe');
assert.equal(whenPreFalseStore.current, undefined, 'when(writable(false)).current is undefined before subscribe');
assert.deepEqual(whenPreGetter.current, [{ id: 1, value: 2 }], 'when(getter).current is truthful before subscribe');
preEnabled = false;
assert.equal(whenPreGetter.current, undefined, 'when(getter).current updates when detached getter flips false');
preEnabled = true;
assert.equal(Socket.sockets.length, 0, 'detached when/map reads must not open a socket');
const reactivity = await import('svelte/reactivity');
const hasCreateSubscriber = typeof reactivity.createSubscriber === 'function';
const moduleState = hasCreateSubscriber ? new State(stream) : null;
const observers = Object.fromEntries(Object.entries(stores).map(([name, store]) => [name, watch(() => store.current)]));
const classObserver = watch(state => state.value, () => new State(stream));
const moduleClassObserver = moduleState ? watch(() => moduleState.value) : null;
const chainedObserver = watch(() => chainedMapped.current);
const whenStoreObserver = watch(() => whenPreStore.current);
const whenGetterObserver = watch(() => whenPreGetter.current);
// Module loading and socket setup may take longer than the pending delay.
// Drive that deadline explicitly while leaving the socket on real timers.
const { getRuntimeEnv, setRuntimeEnv, resetRuntimeEnv } = await import('../../src/client-runtime.js');
const native = getRuntimeEnv();
let now = native.clock.monotonic();
let pendingTimer;
setRuntimeEnv({
	clock: { monotonic: () => now },
	timers: {
		set(fn, ms, ...args) {
			if (ms !== 25) return native.timers.set(fn, ms, ...args);
			assert.equal(pendingTimer, undefined);
			pendingTimer = () => fn(...args);
			return pendingTimer;
		},
		clear(handle) {
			if (handle === pendingTimer) pendingTimer = undefined;
			else native.timers.clear(handle);
		}
	}
});
const delayedStream = client.__stream('current/delayed', { merge: 'set', pendingDelay: 25 });
ownedStreams.push(delayedStream);
const delayedPendingObserver = watch(() => delayedStream.pending.current);
const delayedStreamObserver = watch(() => delayedStream.current);
const { subscribeAt } = await import('../../src/testing-client.js');
const v1Stream = subscribeAt(stream, { schemaVersion: 1 });
ownedStreams.push(v1Stream);
assert.equal(v1Stream.current, undefined, 'subscribeAt plain read returns undefined before attach');
const v1Observer = watch(() => v1Stream.current);
await tick(); await tick();
assert.equal(Socket.sockets.length, 1);
const ws = Socket.sockets[0];
const sentRequests = ws.sent.flatMap(frame => Array.isArray(frame.batch) ? frame.batch : [frame]);
const request = sentRequests.find(frame => frame.rpc === 'current/rows' && frame.schemaVersion === undefined);
assert.ok(request, 'effect attaches the real stream');
const v1Request = sentRequests.find(frame => frame.rpc === 'current/rows' && frame.schemaVersion === 1);
assert.ok(v1Request, 'subscribeAt effect attaches with schemaVersion');
const delayedRequest = sentRequests.find(frame => frame.rpc === 'current/delayed');
assert.ok(delayedRequest, 'delayed stream attaches');
assert.equal(typeof pendingTimer, 'function');
now += 24;
assert.equal(delayedStream.pending.current, false, 'nonzero pendingDelay starts false');
assert.deepEqual(delayedPendingObserver.values, [false]);
now += 1;
pendingTimer();
await tick();
assert.ok(delayedPendingObserver.values.includes(true), 'nonzero pendingDelay reacts true after delay');
assert.equal(delayedStream.pending.current, true);
ws.receive({ topic: '__rpc', event: delayedRequest.id, data: { ok: true, data: 'ready', topic: 'current-delayed', merge: 'set' } });
ws.receive({ topic: '__rpc', event: v1Request.id, data: { ok: true, data: [{ id: 9, value: 99 }], topic: 'current-rows', merge: 'crud' } });
assert.ok(observers.pending.values.includes(true), 'pending reacts before the answer');
assert.ok(observers.quiescent.values.includes(false), 'quiescence reacts while attaching');
ws.receive({ topic: '__rpc', event: request.id, data: { ok: true, data: [{ id: 2, value: 3 }], topic: 'current-rows', merge: 'crud' } });
await tick();
assert.deepEqual(observers.stream.values.at(-1), [{ id: 2, value: 3 }]);
assert.deepEqual(classObserver.values.at(-1), [{ id: 2, value: 3 }]);
if (moduleClassObserver) assert.deepEqual(moduleClassObserver.values.at(-1), [{ id: 2, value: 3 }]);
assert.deepEqual(observers.mapped.values.at(-1), [3]);
assert.deepEqual(chainedObserver.values.at(-1), [30]);
assert.deepEqual(observers.combined.values.at(-1), { rows: [3], pending: 0 });
assert.deepEqual(observers.conditional.values.at(-1), [{ id: 2, value: 3 }]);
assert.deepEqual(whenStoreObserver.values.at(-1), [{ id: 2, value: 3 }]);
assert.deepEqual(whenGetterObserver.values.at(-1), [{ id: 2, value: 3 }]);
assert.deepEqual(v1Observer.values.at(-1), [{ id: 9, value: 99 }]);
assert.equal(delayedPendingObserver.values.at(-1), false);
assert.equal(delayedStream.pending.current, false);
resetRuntimeEnv();
preToggle.set(false);
await tick();
assert.equal(whenStoreObserver.values.at(-1), undefined, 'when(store) clears inside effect when store becomes false');
preToggle.set(true);
await tick();
assert.deepEqual(whenStoreObserver.values.at(-1), [{ id: 2, value: 3 }], 'when(store) re-activates inside effect when store becomes true');
assert.equal(observers.phase.values.at(-1), 'attached');
assert.equal(observers.streamStatus.values.at(-1), 'connected');
assert.equal(observers.quiescent.values.at(-1), true);
assert.equal(observers.status.values.at(-1), 'open');
assert.equal(stream.phase.current, 'attached');
assert.equal(stream.status.current, 'connected');
assert.equal(client.status.current, 'open');
const framesBefore = ws.sent.length;
for (let i = 0; i < 10; i++) for (const store of Object.values(stores)) void store.current;
await tick();
assert.equal(ws.sent.length, framesBefore, 'plain reads leave wire subscriptions alone');
ws.receive({ topic: 'current-rows', event: 'created', data: { id: 3, value: 4 } });
offline._setUploading(true);
client._setSmoothDegraded(true);
ws.receive({ topic: '__realtime', event: 'degraded', data: { mitigation: { retryAfterMs: 2000 } } });
ws.receive({ topic: 'derived:open', event: 'changed', data: { value: 1 } });
await tick();
assert.deepEqual(observers.stream.values.at(-1), [{ id: 2, value: 3 }, { id: 3, value: 4 }]);
if (moduleClassObserver) assert.deepEqual(moduleClassObserver.values.at(-1), [{ id: 2, value: 3 }, { id: 3, value: 4 }]);
assert.deepEqual(observers.mapped.values.at(-1), [3, 4]);
assert.deepEqual(chainedObserver.values.at(-1), [30, 40]);
assert.equal(observers.uploading.values.at(-1), true);
assert.equal(observers.health.values.at(-1), 'degraded');
assert.equal(observers.degradation.values.at(-1).mitigation.retryAfterMs, 2000);
assert.equal(observers.events.values.at(-1).data.value, 1);
assert.equal(client.degradation.current.mitigation.retryAfterMs, 2000);
assert.equal(events.current.data.value, 1);
moduleClassObserver?.stop();
chainedObserver.stop();
whenStoreObserver.stop();
whenGetterObserver.stop();
delayedPendingObserver.stop();
delayedStreamObserver.stop();
v1Observer.stop();
const foreign = writable(1);
foreign.current = 1;
const wrapped = client.createReactiveStream(foreign);
const foreignObserver = watch(() => wrapped.current);
await tick();
foreign.set(2);
await tick();
assert.equal(foreignObserver.values.at(-1), 2, 'foreign current properties do not bypass the reactive bridge');
foreignObserver.stop();
const foreignCombined = client.combine(foreign, client.uploading, value => value);
const explicitForeign = foreignCombined.subscribe(() => {});
const foreignCombination = watch(() => foreignCombined.current);
await tick();
explicitForeign();
foreign.set(3);
await tick();
assert.equal(foreignCombination.values.at(-1), 3, 'foreign snapshots do not suppress subscription updates');
foreignCombination.stop();
const betweenReads = client.__stream('current/between', { merge: 'set' });
ownedStreams.push(betweenReads);
const mutable = { value: 1 };
betweenReads.hydrate(mutable);
const mutableObserver = watch(() => betweenReads.current.value);
assert.equal(mutableObserver.values.at(-1), 1);
mutable.value = 2;
betweenReads.hydrate(mutable);
await tick();
assert.equal(mutableObserver.values.at(-1), 2, 'an in-place update before subscription keeps its new version');
mutableObserver.stop();
const replacement = client.__stream('current/replacement', { merge: 'set' });
ownedStreams.push(replacement);
replacement.hydrate({ value: 1 });
const replacedObserver = watch(() => replacement.current.value);
replacement.hydrate({ value: 3 });
await tick();
assert.equal(replacedObserver.values.at(-1), 3, 'a replacement before subscription is delivered');
replacedObserver.stop();
const peekSource = client.__stream('current/peek', { merge: 'set' });
ownedStreams.push(peekSource);
peekSource.hydrate(1);
const peekCombined = client.combine(peekSource, client.uploading, value => value);
let peek = false;
const stopPeek = peekSource.subscribe(() => { if (peek) void peekCombined.current; });
const deliveries = [];
const stopCombined = peekCombined.subscribe(value => deliveries.push(value));
peek = true;
peekSource.hydrate(2);
assert.equal(deliveries.at(-1), 2, 'a read before delivery cannot consume the notification');
stopCombined(); stopPeek();
const reentrant = client.__stream('current/reentrant', { merge: 'crud' });
ownedStreams.push(reentrant);
reentrant.hydrate([{ id: 1, value: 1 }]);
const stopEarly = reentrant.subscribe(rows => { if (rows?.[0]?.value === 2) reentrant.hydrate([{ id: 1, value: 3 }]); });
const reentrantMapped = reentrant.map(row => row.value);
const reentrantValues = [];
const stopReentrant = reentrantMapped.subscribe(rows => reentrantValues.push([...rows]));
const reentrantChain = reentrantMapped.map(value => value + 10);
const chainedValues = [];
const stopChain = reentrantChain.subscribe(rows => chainedValues.push([...rows]));
reentrant.hydrate([{ id: 1, value: 2 }]);
assert.deepEqual(reentrantValues, [[1], [2], [3]], 'queued map notifications retain their own source values');
assert.deepEqual(reentrantMapped.current, [3], 'an older queued notification cannot poison the latest snapshot');
assert.deepEqual(chainedValues, [[11], [12], [13]], 'chained maps preserve queued source values');
assert.deepEqual(reentrantChain.current, [13]);
stopChain(); stopReentrant(); stopEarly();
const shifted = client.combine(peekSource, client.uploading, value => value + 1);
const diamond = client.combine(peekSource, shifted, (value, next) => [value, next]);
const diamondValues = [];
const stopDiamond = diamond.subscribe(value => diamondValues.push(value));
peekSource.hydrate(3);
assert.deepEqual(diamondValues.at(-1), [3, 4], 'a shared source refreshes every projected input');
stopDiamond();
const always = peekSource.when(true);
const never = peekSource.when(false);
peekSource.hydrate(4);
const beforeConditionalRead = ws.sent.length;
assert.equal(always.current, 4, 'an unconditional view reads the latest cached parent snapshot');
assert.equal(never.current, undefined);
await tick();
assert.equal(ws.sent.length, beforeConditionalRead, 'conditional snapshot reads do not attach');
for (const kind of ['store', 'function']) {
	peekSource.hydrate(4);
	let enabled = true;
	const toggle = writable(true);
	const gated = peekSource.when(kind === 'store' ? toggle : () => enabled);
	assert.equal(gated.current, 4, 'when(' + kind + ').current reflects current value before first subscribe');
	const stop = gated.subscribe(() => {});
	assert.equal(gated.current, 4);
	stop();
	peekSource.hydrate(5);
	assert.equal(gated.current, 5, 'detached when(' + kind + ').current tracks parent snapshot updates');
	enabled = false;
	toggle.set(false);
	assert.equal(gated.current, undefined, 'detached when(' + kind + ').current clears when condition turns false');
	const disabledValues = [];
	const stopDisabled = gated.subscribe(value => disabledValues.push(value));
	assert.equal(disabledValues.at(-1), undefined, 'a later false condition clears the retained snapshot');
	assert.equal(gated.current, undefined);
	stopDisabled();
	enabled = true;
	toggle.set(true);
	assert.equal(gated.current, 5, 'detached when(' + kind + ').current recovers when condition turns true');
}
const namespaces = [(await import('./rooms-client.js')).room];
if (hasCreateSubscriber) namespaces.push((await import('./multiplayer-client.js')).multi);
else console.log('multiplayer store effects require Svelte 5.7');
for (const namespace of namespaces) {
	for (const member of ['data', 'presence', 'cursors', 'owner', 'reactions']) {
		if (!namespace[member]) continue;
		const child = namespace[member]('one');
		ownedStreams.push(child);
		assert.ok('current' in child, member + ' has current');
		const before = ws.sent.length;
		assert.equal(child.current, undefined, member + ' cold read returns undefined');
		await tick();
		assert.equal(ws.sent.length, before, member + ' cold read sends nothing');
		const observer = watch(() => child.current);
		await tick(); await tick();
		const request = ws.sent.findLast(frame => frame.rpc === child.__streamPath);
		assert.ok(request, member + ' reaction attaches');
		const value = member === 'owner' ? { key: 'one', reason: 'join' } : [{ id: 1, key: 'one' }];
		ws.receive({ topic: '__rpc', event: request.id, data: { ok: true, data: value, topic: child.__streamPath, merge: child.__streamOptions.merge || 'crud' } });
		await tick();
		assert.deepEqual(observer.values.at(-1), value);
		assert.deepEqual(child.current, value, member + ' outside-effect read matches latest value');
		const next = member === 'owner' ? { key: 'two', reason: 'join' } : [{ id: 2, key: 'two' }];
		child.hydrate(next);
		await tick();
		assert.deepEqual(observer.values.at(-1), next, member + ' reacts to its next snapshot');
		observer.stop();
		await tick(); await tick();
		const stopped = ws.sent.length;
		assert.deepEqual(child.current, next, member + ' keeps latest value after detach');
		await tick();
		assert.equal(ws.sent.length, stopped, member + ' stays detached');
	}
}
client.configure({ offline: { queue: true } });
ws.readyState = Socket.CLOSED;
ws.onclose({ code: 1006, reason: '' });
await tick();
assert.equal(observers.failure.values.at(-1).code, 1006);
assert.equal(client.failure.current.code, 1006);
const queued = client.__rpc('current/edit')();
queued.catch(() => {});
await tick();
assert.equal(observers.pendingMutations.values.at(-1), 1);
assert.equal(observers.status.values.at(-1), 'disconnected');
assert.equal(client.pendingMutations.current, 1);
adapter.connect().close();
await tick();
assert.equal(observers.error.values.at(-1).code, 'CONNECTION_CLOSED');
assert.equal(stream.error.current.code, 'CONNECTION_CLOSED');
assert.equal(observers.status.values.at(-1), 'failed');
assert.equal(observers.phase.values.at(-1), 'failed');
assert.equal(stream.phase.current, 'failed');
for (const observer of Object.values(observers)) observer.stop();
classObserver.stop();
await tick(); await tick();
const framesStopped = ws.sent.length;
for (const store of Object.values(stores)) void store.current;
await tick();
assert.equal(ws.sent.length, framesStopped, 'reads after teardown must not attach again');
client.configure({ resumeGraceMs: 0 });
for (const owned of ownedStreams) owned.subscribe(() => {})();
await tick();
adapter.connect().close();
console.log('current store effects and lifetime passed');
`);
		const result = spawnSync(process.execPath, ['--conditions=browser', resolve(dir, 'run.js')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
		expect(result.error, result.stdout + result.stderr).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain('current store effects and lifetime passed');
	} finally {
		if (dirname(dir) !== resolve('test') || !basename(dir).startsWith('__current_rune__')) throw new Error('Invalid test directory');
		rmSync(dir, { recursive: true, force: true });
	}
});

it('types current as readonly on every public store result', () => {
	const file = resolve('test/current-consumer.ts').replaceAll('\\', '/');
	const source = `
import { __stream, combine, createReactiveStream, onDerived, status, failure, health, degradation,
 quiescent, pendingMutations, uploading, empty, type CurrentReadable, type StreamStore } from '../src/client.js';
import { subscribeAt } from '../src/testing-client.js';
declare const stream: StreamStore<{ id: number }[]>;
const value: { id: number }[] = stream.current;
const mapped: number[] = stream.map(row => row.id).current;
const count: number = combine(stream, pendingMutations, (rows, pending) => rows.length + pending).current;
const conditional: { id: number }[] | undefined = stream.when(true).current;
const healthValue: 'healthy' | 'degraded' | 'outdated' | 'incompatible' = health.current;
const active: boolean = degradation.current.active;
const pending: boolean = stream.pending.current;
const error: string | undefined = stream.error.current?.message;
const uploadingValue: boolean = uploading.current;
const quiet: boolean = quiescent.current;
const statusValue: string = status.current;
const streamStatus: string = stream.status.current;
const phase: string = stream.phase.current;
const failureValue = failure.current;
const noValue: undefined = empty.current;
const topic = onDerived(value => value, status).current;
const alias: typeof stream = stream.rune();
const readable: CurrentReadable<number[]> = stream.map(row => row.id);
const migrated: CurrentReadable<{ id: number }[]> = subscribeAt(stream, { schemaVersion: 1 });
const migratedValue: { id: number }[] = migrated.current;
const primitive = createReactiveStream(stream).current;
// @ts-expect-error current is readonly
stream.current = [];
// @ts-expect-error subscribeAt current is readonly
migrated.current = [];
// @ts-expect-error indicator current is readonly
uploading.current = false;
// @ts-expect-error mapped values keep their element type
const invalid: string[] = stream.map(row => row.id).current;
void value; void mapped; void count; void conditional; void healthValue; void active; void pending; void error;
void uploadingValue; void quiet; void statusValue; void streamStatus; void phase; void failureValue; void noValue;
void topic; void alias; void readable; void migratedValue; void primitive; void invalid; void __stream;
`;
	const options = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
	const host = ts.createCompilerHost(options);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (name, ...args) => name === file ? ts.createSourceFile(name, source, options.target, true) : getSourceFile(name, ...args);
	const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([file], options, host)).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '));
	expect(diagnostics).toEqual([]);
});

it('types current as readonly on generated room and multiplayer stores', () => {
	const dir = mkdtempSync(resolve('test/__current_rune__'));
	try {
		writeFileSync(resolve(dir, 'rooms.js'), roomSource);
		const declarations = resolve(dir, 'rooms.d.ts');
		writeFileSync(declarations, _generateTypeDeclarations(dir, 'src/live'));
		const consumer = resolve(dir, 'consumer.ts');
		writeFileSync(consumer, `
import { room, multi, empty } from '$live/rooms';
import type { CurrentReadable } from 'svelte-realtime/client';
const data: CurrentReadable<any> = room.data('one');
const presence: CurrentReadable<any> = multi.presence!('one');
const cursors: CurrentReadable<any> = multi.cursors!('one');
const owner: CurrentReadable<any> = multi.owner!('one');
const reactions: CurrentReadable<any> = multi.reactions('one');
const status: string = multi.status.current;
const none: undefined = empty.current;
// @ts-expect-error generated streams expose readonly current
room.data('one').current = [];
// @ts-expect-error the reaction stream retains its readonly store type
multi.reactions('one').current = [];
// @ts-expect-error generated status stores expose readonly current
multi.status.current = 'open';
void data; void presence; void cursors; void owner; void reactions; void status; void none;
`);
		const options = { noEmit: true, strict: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler };
		const diagnostics = ts.getPreEmitDiagnostics(ts.createProgram([consumer, declarations], options)).map(d => ts.flattenDiagnosticMessageText(d.messageText, ' '));
		expect(diagnostics).toEqual([]);
	} finally {
		if (dirname(dir) !== resolve('test') || !basename(dir).startsWith('__current_rune__')) throw new Error('Invalid test directory');
		rmSync(dir, { recursive: true, force: true });
	}
});

it('renders current values, maps and combinations from generated SSR stores', () => {
	const dir = mkdtempSync(resolve('test/__current_rune__'));
	try {
		const source = resolve(dir, 'live.js');
		writeFileSync(source, roomSource + `\nexport const rows = live.stream('rows', () => []);\nexport const page = live.stream((ctx, id) => 'page:' + id, () => []);\nexport const readable = live.stream('readable', () => []);`);
		const code = _generateSsrStubs(source, 'current');
		// The generator writes a Vite-resolved source path. This probe executes
		// only its client-shaped stores under Node, without re-exporting handlers.
		writeFileSync(resolve(dir, 'ssr.js'), code.replace(/^export \* from .*;$/m, ''));
		writeFileSync(resolve(dir, 'run.js'), `
import assert from 'node:assert/strict';
import { rows, page, room, multi, readable } from './ssr.js';
import { combine, empty } from '../../src/client.js';
const hydrated = rows.hydrate([{ id: 1 }]);
assert.deepEqual(hydrated.current, [{ id: 1 }]);
assert.deepEqual(hydrated.map(row => row.id).current, [1]);
assert.equal(hydrated.rune(), hydrated);
assert.equal(hydrated.pending.current, false);
assert.equal(hydrated.error.current, null);
assert.equal(hydrated.status.current, 'loading');
assert.equal(hydrated.phase.current, 'initialized');
assert.equal(Object.getOwnPropertyDescriptor(hydrated, 'current').set, undefined);
assert.deepEqual(page('one').hydrate([2]).current, [2]);
assert.deepEqual(readable.hydrate([3]).current, [3]);
assert.deepEqual(combine(hydrated, empty, rows => rows).current, [{ id: 1 }]);
for (const namespace of [room, multi]) {
	for (const member of ['data', 'presence', 'cursors', 'owner']) {
		assert.ok('current' in namespace[member]('one'));
		assert.equal(namespace[member]('one').current, undefined);
	}
}
assert.equal(multi.status.current, 'connecting');
assert.equal(multi.reactions('one').current, undefined);
console.log('SSR current values passed');
`);
		const result = spawnSync(process.execPath, [resolve(dir, 'run.js')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
		expect(result.error, result.stdout + result.stderr).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain('SSR current values passed');
	} finally {
		if (dirname(dir) !== resolve('test') || !basename(dir).startsWith('__current_rune__')) throw new Error('Invalid test directory');
		rmSync(dir, { recursive: true, force: true });
	}
});

it('keeps pending.current aligned with $pending when the delay timer fires early against monotonicNow', async () => {
	const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/client-runtime.js');
	const { __stream } = await import('../src/client.js');
	const prevWindow = globalThis.window;
	let mono = 0;
	const scheduled = [];
	globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' }, addEventListener() {}, removeEventListener() {} };
	setRuntimeEnv({
		clock: { monotonic: () => mono, now: () => Math.floor(mono), wallEpoch: () => Math.floor(mono) },
		timers: {
			set(fn, ms, ...args) { const handle = { fn: () => fn(...args), ms, cleared: false }; scheduled.push(handle); return handle; },
			clear(handle) { if (handle) handle.cleared = true; }
		}
	});
	try {
		const stream = __stream('pending/early-timer', { merge: 'set', pendingDelay: 100 });
		// Enter attaching at t = 0.0
		const stopStream = stream.subscribe(() => {});
		mono = 0.4;
		const seen = [];
		const stopPending = stream.pending.subscribe(v => seen.push(v));
		expect(seen).toEqual([false]);
		expect(stream.pending.current).toBe(false);
		const delayTimer = scheduled.find(t => !t.cleared && t.ms === 100);
		expect(delayTimer).toBeDefined();
		// Timer fires 0.5 ms early relative to monotonicNow() (99.5 < 100).
		mono = 99.5;
		delayTimer.fn();
		expect(seen).toEqual([false, true]);
		expect(stream.pending.current).toBe(true);
		// Calling the unsubscriber twice must not corrupt _pendingSubCount.
		stopPending();
		stopPending();
		// A throwing subscriber must roll back _pendingSubCount and clean up timers.
		expect(() => stream.pending.subscribe(() => { throw new Error('pending boom'); })).toThrow('pending boom');
		// Re-subscribing after double-unsub and throw still stays consistent on early timer fire.
		mono = 0;
		const stream2 = __stream('pending/recheck', { merge: 'set', pendingDelay: 100 });
		const stop2 = stream2.subscribe(() => {});
		const u1 = stream2.pending.subscribe(() => {});
		u1();
		u1();
		const seen2 = [];
		const u2 = stream2.pending.subscribe(v => seen2.push(v));
		const delayTimer2 = scheduled.findLast(t => !t.cleared && t.ms === 100);
		expect(delayTimer2).toBeDefined();
		mono = 99.5;
		delayTimer2.fn();
		expect(seen2).toEqual([false, true]);
		expect(stream2.pending.current).toBe(true);
		u2();
		stop2();
		stopStream();
	} finally {
		resetRuntimeEnv();
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
	}
});

it('keeps when() version synchronized with combine(), avoids wire churn on package condition stores, and handles throws and duplicate unsubscribes', async () => {
	const { __stream, combine, uploading } = await import('../src/client.js');
	const { writable } = await import('svelte/store');
	const prevWindow = globalThis.window;
	const prevWebSocket = globalThis.WebSocket;
	const sockets = [];
	globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' }, addEventListener() {}, removeEventListener() {} };
	globalThis.WebSocket = class {
		constructor() {
			this.readyState = 0;
			this.sent = [];
			sockets.push(this);
		}
		send(d) { this.sent.push(JSON.parse(d)); }
		close() { this.readyState = 3; }
	};
	try {
		// 1. Detached when(packageOwnedStore).current must not trigger wire subscriptions.
		const condStream = __stream('current/when-cond', { merge: 'set' });
		const dataStream = __stream('current/when-data', { merge: 'set' });
		condStream.hydrate(true);
		dataStream.hydrate('ok');
		const gatedByStream = dataStream.when(condStream);
		expect(gatedByStream.current).toBe('ok');
		condStream.hydrate(false);
		expect(gatedByStream.current).toBeUndefined();
		expect(sockets.length).toBe(0);

		// 2. combine(stream.when(toggle), ...) detached flipping, peek-before-delivery, and reentrant hydrate.
		const src = __stream('current/when-combine', { merge: 'set' });
		src.hydrate(1);
		const toggle = writable(true);
		const gated = src.when(toggle);
		const comb = combine(gated, uploading, v => v);
		expect(comb.current).toBe(1);
		toggle.set(false);
		expect(comb.current).toBeUndefined();
		toggle.set(true);
		expect(comb.current).toBe(1);

		const combSeen = [];
		let peekedDuringUpdate;
		const stopPeek = src.subscribe(v => {
			if (v === 2) peekedDuringUpdate = comb.current;
		});
		const stopComb = comb.subscribe(v => combSeen.push(v));
		src.hydrate(2);
		expect(peekedDuringUpdate).toBe(1);
		expect(comb.current).toBe(2);
		expect(gated.current).toBe(2);
		expect(combSeen).toEqual([1, 2]);
		stopPeek();

		// Reentrant hydrate while delivering an update.
		const reentrantSeen = [];
		const src2 = __stream('current/when-reentrant', { merge: 'set' });
		src2.hydrate(1);
		const gated2 = src2.when(writable(true));
		const comb2 = combine(gated2, uploading, v => v);
		let triggered = false;
		const stopTrigger = src2.subscribe(v => {
			if (v === 2 && !triggered) {
				triggered = true;
				src2.hydrate(3);
			}
		});
		const stopComb2 = comb2.subscribe(v => reentrantSeen.push(v));
		src2.hydrate(2);
		expect(comb2.current).toBe(3);
		expect(gated2.current).toBe(3);
		expect(reentrantSeen.at(-1)).toBe(3);
		stopTrigger();
		stopComb2();
		stopComb();

		// 3. Throw rollback in condition() and fn(), plus duplicate fn & idempotent unsubscribe.
		const src3 = __stream('current/when-resilient', { merge: 'set' });
		src3.hydrate(42);
		let shouldThrow = true;
		const gated3 = src3.when(() => {
			if (shouldThrow) throw new Error('cond boom');
			return true;
		});
		expect(() => gated3.subscribe(() => {})).toThrow('cond boom');
		shouldThrow = false;
		expect(gated3.current).toBe(42);
		const seen3 = [];
		const u3 = gated3.subscribe(v => seen3.push(v));
		expect(seen3).toEqual([42]);
		// Duplicate fn reference and idempotent unsubscribe must preserve remaining subscriber.
		const sharedCalls = [];
		const sharedFn = v => sharedCalls.push(v);
		const dup1 = gated3.subscribe(sharedFn);
		const dup2 = gated3.subscribe(sharedFn);
		dup1();
		dup1(); // idempotent second call
		src3.hydrate(99);
		expect(sharedCalls).toEqual([42, 42, 99]);
		expect(seen3).toEqual([42, 99]);
		dup2();
		u3();
		u3(); // idempotent second call
		// Throwing subscriber rolls back subCount cleanly.
		expect(() => gated3.subscribe(() => { throw new Error('fn boom'); })).toThrow('fn boom');
		src3.hydrate(100);
		expect(gated3.current).toBe(100);
	} finally {
		if (prevWindow === undefined) delete globalThis.window;
		else globalThis.window = prevWindow;
		if (prevWebSocket === undefined) delete globalThis.WebSocket;
		else globalThis.WebSocket = prevWebSocket;
	}
});

it('keeps pending.current synchronized inside a Svelte 5 effect when the delay timer fires early', async () => {
	const dir = mkdtempSync(resolve('test/__current_rune__'));
	try {
		writeFileSync(resolve(dir, 'run.js'), `
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { compileModule } from 'svelte/compiler';
globalThis.window = { location: { protocol: 'http:', host: 'localhost:5173' }, addEventListener() {}, removeEventListener() {} };
globalThis.WebSocket = class {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSING = 2;
	static CLOSED = 3;
	constructor() {
		this.readyState = 0;
		queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } });
	}
	send() {}
	close(code = 1000) { this.readyState = 3; queueMicrotask(() => this.onclose?.({ code, reason: '' })); }
};
const { setRuntimeEnv, resetRuntimeEnv } = await import('../../src/client-runtime.js');
const { __stream } = await import('../../src/client.js');
const adapter = await import('svelte-adapter-uws/client');
let mono = 0;
const scheduled = [];
setRuntimeEnv({
	clock: { monotonic: () => mono, now: () => Math.floor(mono), wallEpoch: () => Math.floor(mono) },
	timers: {
		set(fn, ms, ...args) { const handle = { fn: () => fn(...args), ms, cleared: false }; scheduled.push(handle); return handle; },
		clear(handle) { if (handle) handle.cleared = true; }
	}
});
const compiled = compileModule('export function watchPending(stream, cb) { return $effect.root(() => { $effect.pre(() => { cb(stream.pending.current); }); }); }', { filename: 'pending.svelte.js', generate: 'client' }).js.code;
writeFileSync(${JSON.stringify(resolve(dir, 'pending.js'))}, compiled);
const { watchPending } = await import('./pending.js');
const stream = __stream('current/pending-effect', { merge: 'set', pendingDelay: 100, resumeGraceMs: 0 });
const stopStream = stream.subscribe(() => {});
const seen = [];
const stopEffect = watchPending(stream, v => seen.push(v));
await new Promise(r => setTimeout(r, 10));
assert.deepEqual(seen, [false]);
assert.equal(stream.pending.current, false);
const delayTimer = scheduled.find(t => !t.cleared && t.ms === 100);
assert.ok(delayTimer, 'expected pendingDelay timer');
mono = 99.5;
delayTimer.fn();
await new Promise(r => setTimeout(r, 10));
assert.deepEqual(seen, [false, true]);
assert.equal(stream.pending.current, true);
stopEffect();
stopStream();
stream.detach();
adapter.connect().close();
await new Promise(r => setTimeout(r, 0));
resetRuntimeEnv();
console.log('pending effect verified');
`);
		const result = spawnSync(process.execPath, ['--conditions=browser', resolve(dir, 'run.js')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
		expect(result.error, result.stdout + result.stderr).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain('pending effect verified');
	} finally {
		if (dirname(dir) !== resolve('test') || !basename(dir).startsWith('__current_rune__')) throw new Error('Invalid test directory');
		rmSync(dir, { recursive: true, force: true });
	}
});

it('suppresses redundant initial microtask notification when value and version are unchanged', async () => {
	const dir = mkdtempSync(resolve('test/__current_rune__'));
	try {
		writeFileSync(resolve(dir, 'run.js'), `
import assert from 'node:assert/strict';
const { _withCurrent } = await import('../../src/client/current.js');
let val = { n: 1 };
let ver = 1;
let notify;
const backing = {
	subscribe(fn) {
		notify = fn;
		fn(val);
		return () => { notify = null; };
	}
};
const store = _withCurrent(backing, () => val, () => ver);
let runs = 0;
// Subscribe through fromStore's underlying store via a real Svelte effect root.
const { compileModule } = await import('svelte/compiler');
const compiled = compileModule('export function run(s, cb) { return $effect.root(() => { $effect.pre(() => { cb(s.current); }); }); }', { filename: 'dup.svelte.js', generate: 'client' }).js.code;
const { writeFileSync } = await import('node:fs');
writeFileSync(${JSON.stringify(resolve(dir, 'dup.js'))}, compiled);
const { run } = await import('./dup.js');
const seen = [];
const stop = run(store, v => { runs++; seen.push(v); });
await new Promise(r => setTimeout(r, 10));
assert.equal(runs, 1, 'unchanged deferred initial delivery must not re-run the effect');
assert.deepEqual(seen, [{ n: 1 }]);
val = { n: 2 };
ver = 2;
notify(val);
await new Promise(r => setTimeout(r, 10));
assert.equal(runs, 2);
assert.deepEqual(seen.at(-1), { n: 2 });
stop();
console.log('duplicate initial guard verified');
`);
		const result = spawnSync(process.execPath, ['--conditions=browser', resolve(dir, 'run.js')], { encoding: 'utf8', timeout: 15000, windowsHide: true });
		expect(result.error, result.stdout + result.stderr).toBeUndefined();
		expect(result.status, result.stdout + result.stderr).toBe(0);
		expect(result.stdout).toContain('duplicate initial guard verified');
	} finally {
		if (dirname(dir) !== resolve('test') || !basename(dir).startsWith('__current_rune__')) throw new Error('Invalid test directory');
		rmSync(dir, { recursive: true, force: true });
	}
});

it('scaffolds the Svelte 5 example template using .current without $store prefixes', async () => {
	const { compile } = await import('svelte/compiler');
	const cli = readFileSync(resolve('src/cli.js'), 'utf8');
	const match = cli.match(/join\(dest, 'src', 'routes', '\+page\.svelte'\),\s*(`[\s\S]*?`)/);
	expect(match).not.toBeNull();
	const source = new Function(`return ${match[1]}`)();
	expect(source).toContain('counter.current');
	expect(source).toContain('counter.status.current');
	expect(source).toContain('counter.error.current');
	expect(source).not.toMatch(/\$counter\b|\$counterStatus\b|\$counterError\b|\brune\s*\(|\bfromStore\b/);
	const compiled = compile(source, { filename: 'example/+page.svelte', generate: 'client', dev: true });
	expect(compiled.warnings.filter(w => w.code.startsWith('a11y'))).toEqual([]);
});
