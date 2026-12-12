import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
	_clearEnumGatesForTests, _enumGateIntercept, _enumGateInterceptBatch, _enumGateStateForTests,
	_filterEnumSnapshot, _registerEnumGate, _releaseEnumVisibility
} from '../src/server/rooms-gate.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

const KiB = 1024;
const card = (id, name = 'Sample') => ({ topic: 'room:' + id, args: [id], count: 1, meta: { name } });
const viewer = id => ({ id });
const viewers = n => Array.from({ length: n }, (_, i) => viewer(i));
const allow = () => true;
const tick = () => vi.advanceTimersByTimeAsync(0);
const busy = promise => expect(promise).rejects.toMatchObject({ code: 'UNAVAILABLE' });

beforeEach(() => {
	vi.useFakeTimers();
	setRuntimeEnv({ clock: { monotonic: () => Date.now() } }, { force: true });
	_clearEnumGatesForTests();
});

afterEach(() => {
	_clearEnumGatesForTests();
	_resetTenantResolver();
	resetRuntimeEnv();
	vi.useRealTimers();
});

function expectReleased() {
	expect(_enumGateStateForTests()).toMatchObject({
		deltas: 0, deltaBytes: 0, predicates: 0, queuedPredicates: 0,
		predicateBytes: 0, snapshots: 0, snapshotBytes: 0
	});
}

// Stall only while filling the quotas. Release every lookup in the same
// virtual turn to exercise normal completion without invoking the deadline.
function lobbies() {
	let resolve, started = 0;
	const permission = new Promise(done => { resolve = done; });
	const subscriptions = new Map(), frames = [];
	const platform = {
		publish: () => true,
		forEachSubscriber(topic, visit) {
			for (const ws of subscriptions.get(topic)) visit(ws, { id: ws.id });
		},
		send(ws, topic, event, data) {
			frames.push({ id: ws.id, topic, event, data });
			return 1;
		}
	};
	function permit() { started++; return permission; }
	function join(topic, sockets, predicate = () => permit()) {
		subscriptions.set(topic, sockets);
		_registerEnumGate(topic, predicate);
	}
	function send(topic, room = card(topic)) {
		expect(_enumGateIntercept(platform, topic, 'created', room)).toBe(true);
	}
	function expectGap(topic, id) {
		expect(frames).toEqual([{ id, topic: '__replay:' + topic, event: 'gap', data: { lost: 1, jitterMs: 1000 } }]);
	}
	async function release(deliveries, allowed = true) {
		resolve(allowed);
		await tick();
		expect(frames.filter(f => f.event === 'created')).toHaveLength(deliveries);
		expect(frames.filter(f => f.event === 'gap')).toHaveLength(1);
		expectReleased();
	}
	return { platform, permit, join, send, frames, expectGap, release, settle: () => resolve(true), started: () => started };
}

// A retained card with a 62 KiB UTF-8 field still fits one 64 KiB reservation.
// Four fit the channel's 256 KiB and sixteen fit the worker's 1 MiB.
const large = '\u00e9'.repeat(31 * KiB);

it('requests recovery for both active and queued decisions at the same deadline', async () => {
	const lobby = lobbies();
	const ws = viewer('same');
	for (const topic of ['active', 'queued']) {
		lobby.join(topic, [ws], lobby.permit);
		lobby.send(topic);
	}
	expect(_enumGateStateForTests()).toMatchObject({ predicates: 1, queuedPredicates: 1 });
	await vi.advanceTimersByTimeAsync(5000);
	expect(lobby.frames.map(f => f.topic)).toEqual(['__replay:active', '__replay:queued']);
	expectReleased();
});

it.each(['sync', 'promise'])('requests recovery if a %s decision finishes before the late timer fires', async mode => {
	const lobby = lobbies();
	const ws = viewer('same');
	lobby.join('slow', [ws], () => {
		vi.setSystemTime(Date.now() + 5100);
		return mode === 'sync' ? true : Promise.resolve(true);
	});
	lobby.send('slow');
	await tick();
	lobby.expectGap('slow', ws.id);
	expectReleased();
});

it.each(['deadline', 'close'])('isolates 64 stalled calls after %s and restores their policy on settlement', async mode => {
	const lobby = lobbies();
	const sockets = viewers(64);
	lobby.join('slow', sockets, lobby.permit);
	lobby.send('slow');
	expect(lobby.started()).toBe(64);
	if (mode === 'close') for (const ws of sockets) _releaseEnumVisibility(ws);
	else await vi.advanceTimersByTimeAsync(5000);
	await tick();
	expectReleased();
	expect(lobby.frames).toHaveLength(mode === 'close' ? 0 : 64);
	const snapshot = (policy, ws) => _filterEnumSnapshot({ ws }, async () => [card('one')], policy, 'other', false);
	const other = viewer('other');
	await busy(snapshot(lobby.permit, other));
	expect(lobby.started()).toBe(64);
	await expect(snapshot(allow, other)).resolves.toEqual([card('one')]);
	lobby.settle();
	await tick();
	await expect(snapshot(lobby.permit, other)).resolves.toEqual([card('one')]);
	expect(lobby.frames.some(f => f.event === 'created')).toBe(false);
	expectReleased();
});

it.each([
	['count', 32, 'Sample'],
	['bytes', 4, large]
])('bounds a single channel by %s including an active delta and a batched overflow', async (_, limit, name) => {
	const lobby = lobbies();
	lobby.join('main', [viewer('a')]);
	lobby.join('side', [viewer('b')]);
	lobby.send('side');
	for (let i = 0; i < limit; i++) lobby.send('main', card(i, name));
	expect(_enumGateStateForTests().deltas).toBe(limit + 1);
	expect(lobby.frames).toEqual([]);
	const other = { topic: 'unrelated', event: 'sample', data: {} };
	const rest = _enumGateInterceptBatch(lobby.platform, [
		{ topic: 'main', event: 'created', data: card(limit, name) }, other
	]);
	expect(rest).toEqual([other]);
	lobby.expectGap('main', 'a');
	await lobby.release(1);
	expect(lobby.frames.at(-1)).toMatchObject({ id: 'b', topic: 'side' });
});

it.each([
	['count', 16, 'Sample'],
	['bytes', 2, large]
])('bounds worker delta %s across eight channels below their individual caps', async (_, perTopic, name) => {
	const lobby = lobbies();
	for (let i = 0; i < 8; i++) {
		const topic = 'lobby:' + i;
		lobby.join(topic, [viewer(i)]);
		for (let j = 0; j < perTopic; j++) lobby.send(topic, card(j, name));
	}
	expect(_enumGateStateForTests().deltas).toBe(8 * perTopic);
	expect(lobby.frames).toEqual([]);
	lobby.join('next', [viewer('extra')]);
	lobby.send('next');
	lobby.expectGap('next', 'extra');
	// At the byte ceiling a grant needs a second reservation for its wire
	// projection. Deny these lookups to isolate admission from delivery.
	if (name === large) await lobby.release(0, false);
	else await lobby.release(8 * perTopic);
	expect(lobby.started()).toBe(8 * perTopic);
});

it.each(['channel', 'worker'])('also reserves %s bytes for the authorized wire projection', async scope => {
	const lobby = lobbies();
	lobby.join('main', [viewer('a')]);
	lobby.send('main', card(0, large));
	if (scope === 'channel') {
		for (let i = 1; i < 4; i++) lobby.send('main', card(i, large));
	} else {
		// Hold fifteen other cards in topics that each have room for a
		// projection. Only the main lobby grants access and needs that copy.
		for (let i = 0; i < 5; i++) {
			const topic = 'side:' + i;
			lobby.join(topic, [viewer(i)], () => lobby.permit().then(() => false));
			for (let j = 0; j < 3; j++) lobby.send(topic, card(j, large));
		}
	}
	expect(lobby.frames).toEqual([]);
	await lobby.release(0);
	lobby.expectGap('main', 'a');
});

it('declines a single over-64 KiB delta before invoking the predicate', async () => {
	const lobby = lobbies();
	lobby.join('main', [viewer('a')]);
	lobby.send('main', card(1, '\u00e9'.repeat(32 * KiB)));
	lobby.expectGap('main', 'a');
	expect(lobby.started()).toBe(0);
	await lobby.release(0);
});

it('requests a fresh snapshot for a small card whose approved wire projection exceeds 64 KiB', async () => {
	const lobby = lobbies();
	lobby.join('main', [viewer('a')]);
	// Line breaks occupy one byte in the source field and two in JSON.
	lobby.send('main', card(1, '\n'.repeat(33 * KiB)));
	expect(lobby.started()).toBe(1);
	expect(lobby.frames).toEqual([]);
	await lobby.release(0);
	lobby.expectGap('main', 'a');
});

it.each([false, true])('limits each socket to 32 active and waiting decisions (shared policy=%s)', async shared => {
	const lobby = lobbies();
	const ws = viewer('same');
	const policy = shared ? lobby.permit : undefined;
	for (let i = 0; i < 32; i++) {
		lobby.join('topic:' + i, [ws], policy);
		lobby.send('topic:' + i);
	}
	expect(lobby.started()).toBe(shared ? 1 : 32);
	expect(_enumGateStateForTests().queuedPredicates).toBe(shared ? 31 : 0);
	lobby.join('extra', [ws], policy);
	lobby.send('extra');
	lobby.expectGap('extra', 'same');
	lobby.join('other', [viewer('another')], policy);
	lobby.send('other');
	expect(lobby.started()).toBe(shared ? 2 : 33);
	await lobby.release(33);
	expect(lobby.started()).toBe(33);
});

it('admits 64 concurrent and 1,024 queued decisions across channels', async () => {
	const lobby = lobbies();
	lobby.join('first', viewers(64));
	lobby.send('first');
	// No single delivery reaches its local wait-list cap. Excess is tested
	// on a fresh topic with an unrelated owner and predicate.
	for (let i = 0; i < 32; i++) {
		lobby.join('waiting:' + i, viewers(32));
		lobby.send('waiting:' + i);
	}
	expect(lobby.started()).toBe(64);
	expect(_enumGateStateForTests()).toMatchObject({ predicates: 64, queuedPredicates: 1024 });
	expect(lobby.frames).toEqual([]);
	lobby.join('extra', [viewer('last')]);
	lobby.send('extra');
	lobby.expectGap('extra', 'last');
	await lobby.release(1088);
	expect(lobby.started()).toBe(1088);
});

it('charges each pending decision for its card against the shared 1 MiB', async () => {
	const lobby = lobbies();
	// Each policy is independently below its own byte ceiling.
	lobby.join('first', viewers(8));
	lobby.join('second', viewers(9));
	lobby.send('first', card(1, large));
	lobby.send('second', card(2, large));
	expect(lobby.started()).toBe(16);
	lobby.expectGap('second', 8);
	await lobby.release(16);
});

it.each([
	['socket', 4],
	['tenant', 8],
	['configured null tenant', 8],
	['unscoped worker', 16],
	['multi-tenant worker', 16]
])('rejects excess %s snapshots before calling the roster loader', async (scope, capacity) => {
	let resolve;
	const pending = new Promise(done => { resolve = done; });
	const read = vi.fn(() => pending);
	const ws = viewer('same');
	if (scope === 'configured null tenant') _setTenantResolver(() => null);
	const context = i => {
		const tenantId = scope === 'multi-tenant worker' ? 'team' + Math.floor(i / 8)
			: scope === 'socket' || scope === 'tenant' ? 'garden' : null;
		return { ws: scope === 'socket' ? ws : viewer(i), tenantId };
	};
	const held = Array.from({ length: capacity }, (_, i) =>
		_filterEnumSnapshot(context(i), read, allow, 'topic:' + i, false));
	expect(read).toHaveBeenCalledTimes(capacity);
	expect(_enumGateStateForTests().snapshots).toBe(capacity);
	const otherRead = vi.fn(async () => [card('one')]);
	await busy(_filterEnumSnapshot(context(capacity), otherRead, allow, 'extra', false));
	expect(otherRead).not.toHaveBeenCalled();
	if (capacity < 16) {
		const other = { ws: viewer('other'), tenantId: scope === 'tenant' ? 'studio' : 'garden' };
		expect(await _filterEnumSnapshot(other, otherRead, allow, 'side', false)).toEqual([card('one')]);
	}
	resolve([]);
	await Promise.all(held);
	expect(await _filterEnumSnapshot(context(capacity), otherRead, allow, 'retry', false)).toEqual([card('one')]);
	expectReleased();
});

it('releases the worker after a stalled roster read and bounds remaining reads per policy', async () => {
	let settle;
	const pending = new Promise(done => { settle = done; });
	const read = vi.fn(() => pending);
	const policy = () => true;
	const attempt = () => _filterEnumSnapshot({}, read, policy, 'main', false);
	const stalled = Promise.all(Array.from({ length: 16 }, () => busy(attempt())));
	await vi.advanceTimersByTimeAsync(5000);
	await stalled;
	expectReleased();
	await busy(attempt());
	expect(read).toHaveBeenCalledTimes(16);
	await expect(_filterEnumSnapshot({}, async () => [], allow, 'side', false)).resolves.toEqual([]);
	settle([card('one')]);
	await tick();
	await expect(attempt()).resolves.toEqual([card('one')]);
	expectReleased();
});

it('accepts 1,024 roster entries and refuses 1,025 before any predicate call', async () => {
	const rooms = new Map(Array.from({ length: 1024 }, (_, i) => [i, card(i)]));
	expect(await _filterEnumSnapshot({}, async () => rooms, allow, 'main', false)).toHaveLength(1024);
	rooms.set(1024, card(1024));
	const check = vi.fn(allow);
	await busy(_filterEnumSnapshot({}, async () => rooms, check, 'main', false));
	expect(check).not.toHaveBeenCalled();
	expectReleased();
});

it('releases the reserved snapshot byte budget on overflow and successful retry', async () => {
	const rooms = Array.from({ length: 17 }, (_, i) => card(i, large));
	const check = vi.fn(allow);
	await busy(_filterEnumSnapshot({}, async () => rooms, check, 'main', false));
	expect(check).toHaveBeenCalledTimes(16);
	expectReleased();
	rooms.pop();
	expect(await _filterEnumSnapshot({}, async () => rooms, allow, 'retry', false)).toHaveLength(16);
	expectReleased();
});

it('shares the snapshot byte budget while another viewer awaits the last decision', async () => {
	let resolve;
	const pending = new Promise(done => { resolve = done; });
	const rooms = Array.from({ length: 9 }, (_, i) => card(i, large));
	const first = _filterEnumSnapshot({}, async () => rooms.slice(0, 8),
		(_, room) => room.args[0] === 7 ? pending : true, 'first', false);
	await tick();
	const check = vi.fn(allow);
	await busy(_filterEnumSnapshot({}, async () => rooms, check, 'second', false));
	expect(check).toHaveBeenCalledTimes(8);
	resolve(true);
	expect(await first).toHaveLength(8);
	expectReleased();
});
