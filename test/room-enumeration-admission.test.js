
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _clearEnumGatesForTests, _enumGateIntercept, _enumGateStateForTests, _filterEnumSnapshot, _registerEnumGate, _releaseEnumVisibility, _ENUM_GATE_LIMITS } from '../src/server/rooms-gate.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/shared/runtime.js';

const deferred = () => {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
};
const room = (id) => ({ topic: 'room:' + id, args: [id], count: 1, meta: { name: id } });
const open = (id, topic) => ({ id, isSubscribed: (other) => other === topic });
const tick = () => vi.advanceTimersByTimeAsync(0);

function lobby(socketEntries) {
	const frames = [];
	const platform = {
		publish: () => true,
		forEachSubscriber(topic, visit) {
			for (const ws of socketEntries) if (ws.isSubscribed(topic)) visit(ws, { id: ws.id });
		},
		send(ws, topic, event, data) {
			frames.push({ id: ws.id, topic, event, data });
			return 1;
		}
	};
	return { frames, platform };
}

describe('bounded room enumeration authorization', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		setRuntimeEnv({ clock: { monotonic: () => Date.now() } }, { force: true });
		_clearEnumGatesForTests();
	});

	afterEach(() => {
		_clearEnumGatesForTests();
		resetRuntimeEnv();
		vi.useRealTimers();
	});

	it('delivers independently, aborts a slow predicate and frees its worker permit at the deadline', async () => {
		const topic = 'lobby';
		const { frames, platform } = lobby([open('slow', topic), open('ready', topic)]);
		const lookup = deferred();
		let signal;
		_registerEnumGate(topic, (ctx) => {
			if (ctx.user.id === 'ready') return true;
			signal = ctx.abortSignal;
			return lookup.promise;
		});
		expect(_enumGateIntercept(platform, topic, 'created', room('one'))).toBe(true);
		expect(frames.map(({ id }) => id)).toEqual(['ready']);
		expect(_enumGateStateForTests()).toMatchObject({ deltas: 1, predicates: 1 });

		await vi.advanceTimersByTimeAsync(_ENUM_GATE_LIMITS.predicateTimeoutMs);
		expect(signal.aborted).toBe(true);
		expect(_enumGateStateForTests()).toMatchObject({ deltas: 0, deltaBytes: 0, predicates: 0 });
		expect(frames[1]).toEqual({ id: 'slow', topic: '__replay:lobby', event: 'gap', data: { lost: 1, jitterMs: 1000 } });
		lookup.resolve(true);
		await tick();
		expect(frames).toHaveLength(2);
		expect(_enumGateStateForTests()).toMatchObject({ predicates: 0, predicateBytes: 0 });
	});

	it('does not send a live delta after the viewer released the subscription', async () => {
		const topic = 'lobby';
		const ws = open('viewer', topic);
		const { frames, platform } = lobby([ws]);
		const lookup = deferred();
		let signal;
		_registerEnumGate(topic, (ctx) => { signal = ctx.abortSignal; return lookup.promise; });
		_enumGateIntercept(platform, topic, 'created', room('one'));
		_releaseEnumVisibility(ws, topic);
		expect(signal.aborted).toBe(true);
		lookup.resolve(true);
		await tick();
		expect(frames).toEqual([]);
		expect(_enumGateStateForTests()).toMatchObject({ deltas: 0, predicates: 0, predicateBytes: 0 });
	});

	it('requests a fresh snapshot only for the lobby whose policy was replaced', async () => {
		const topic = 'lobby';
		const otherTopic = 'side-lobby';
		const { frames, platform } = lobby([open('first', topic), open('second', otherTopic)]);
		const lookup = deferred();
		_registerEnumGate(topic, () => lookup.promise);
		_registerEnumGate(otherTopic, () => true);
		_enumGateIntercept(platform, topic, 'created', room('one'));
		_registerEnumGate(topic, () => false);
		_enumGateIntercept(platform, otherTopic, 'created', room('two'));
		lookup.resolve(true);
		await tick();
		expect(frames.map(({ id, topic, event }) => [id, topic, event])).toEqual([
			['first', '__replay:lobby', 'gap'],
			['second', otherTopic, 'created']
		]);
		expect(_enumGateStateForTests()).toMatchObject({ deltas: 0, deltaBytes: 0, predicateBytes: 0 });
	});

	it('rejects a snapshot if any authorization misses the deadline', async () => {
		const lookup = deferred();
		const snapshot = _filterEnumSnapshot({}, async () => [room('one'), room('two')], (_ctx, card) => card.topic === 'room:one' || lookup.promise, 'lobby', false);
		const rejection = expect(snapshot).rejects.toMatchObject({ code: 'UNAVAILABLE' });
		await vi.advanceTimersByTimeAsync(_ENUM_GATE_LIMITS.predicateTimeoutMs);
		await rejection;
		expect(_enumGateStateForTests()).toMatchObject({ predicates: 0, snapshotBytes: 0, snapshots: 0 });
		lookup.resolve(true);
		await tick();
		expect(_enumGateStateForTests()).toMatchObject({ predicates: 0, predicateBytes: 0 });
	});
});
