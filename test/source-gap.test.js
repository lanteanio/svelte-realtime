import { describe, it, expect, vi } from 'vitest';
import { sourceGap } from '../src/server/source-gap.js';
import { isSourceGapNotice, isValidSourceGapPayload } from '../src/shared/source-gap.js';

describe('external source gap signal', () => {
	it('publishes an unsequenced reserved event on the subscribed data topic', () => {
		const platform = { publish: vi.fn(() => true) };
		expect(sourceGap(platform, 'items', { source: 'postgres-notify', reason: 'reconnect', jitterMs: 1000 })).toBe(true);
		expect(platform.publish).toHaveBeenCalledWith('items', '__realtime.gap', { source: 'postgres-notify', reason: 'reconnect' }, { seq: false, jitterMs: 1000 });
	});

	it('returns a refused publish and omits optional diagnostics', () => {
		const platform = { publish: vi.fn(() => false) };
		expect(sourceGap(platform, 'items', { source: 'postgres-notify' })).toBe(false);
		expect(platform.publish).toHaveBeenCalledWith('items', '__realtime.gap', { source: 'postgres-notify' }, { seq: false });
	});

	it('rejects invalid targets and diagnostic fields before publishing', () => {
		const platform = { publish: vi.fn() };
		for (const args of [
			[null, 'items', { source: 'bridge' }],
			[platform, '', { source: 'bridge' }],
			[platform, '__realtime', { source: 'bridge' }],
			[platform, 'items', {}],
			[platform, 'items', { source: ' ' }],
			[platform, 'items', { source: 'bridge', reason: 1 }],
			...[null, -1, 60001, Infinity, -Infinity, NaN, '1000'].map((jitterMs) => [platform, 'items', { source: 'bridge', jitterMs }])
		]) {
			expect(() => sourceGap(...args)).toThrow(TypeError);
		}
		expect(platform.publish).not.toHaveBeenCalled();
		for (const jitterMs of [0, 60000]) {
			sourceGap(platform, 'items', { source: 'bridge', jitterMs });
		}
		expect(platform.publish).toHaveBeenCalledTimes(2);
	});

	it('takes an event for a notice only with the mark of the adapter on it', () => {
		const event = { topic: 'items', event: '__realtime.gap', data: { source: 'pg' } };
		expect(isSourceGapNotice({ ...event, sourceGap: true })).toBe(true);
		for (const other of [event, { ...event, sourceGap: false }, { ...event, sourceGap: 1 }, Object.assign(Object.create({ sourceGap: true }), event), null, undefined]) {
			expect(isSourceGapNotice(other), JSON.stringify(other)).toBe(false);
		}
	});

	it('accepts a payload with a source, for a topic of the application', () => {
		for (const data of [{ source: 'pg' }, { source: 'pg', reason: 'reconnect' }, { source: 'pg', reason: undefined }, Object.assign(Object.create(null), { source: 'pg' })]) {
			expect(isValidSourceGapPayload('items', data), JSON.stringify(data)).toBe(true);
		}
		for (const data of [null, ['pg'], /x/, Object.assign(new Date(), { source: 'pg' }), Object.create({ source: 'pg' }), {}, { source: '  ' }, { source: 1 }, { source: 'pg', reason: 7 }]) {
			expect(isValidSourceGapPayload('items', data), JSON.stringify(data)).toBe(false);
		}
		for (const topic of ['', '__sys', null, undefined]) expect(isValidSourceGapPayload(topic, { source: 'pg' }), String(topic)).toBe(false);
	});
});
