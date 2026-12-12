import { describe, it, expect, vi } from 'vitest';
import { sourceGap } from '../src/server/source-gap.js';
import { isValidSourceGapNotice } from '../src/shared/source-gap.js';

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

	it('validates canonical source-gap notices and rejects malformed, sequenced, typed, or mismatched frames', () => {
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, sourceGap: true }, 'items')).toBe(true);
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: { source: 'pg', reason: 'reconnect' }, j: 0, sourceGap: true }, 'items')).toBe(true);
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, j: 60000, sourceGap: true }, 'items')).toBe(true);

		// Null-prototype envelopes and payloads remain valid.
		const nullData = Object.assign(Object.create(null), { source: 'pg', reason: 'reconnect' });
		const nullEnv = Object.assign(Object.create(null), { topic: 'items', event: '__realtime.gap', data: nullData });
		expect(isValidSourceGapNotice(nullEnv, 'items')).toBe(false);
		nullEnv.sourceGap = true;
		expect(isValidSourceGapNotice(nullEnv, 'items')).toBe(true);

		// Missing or non-boolean-true adapter mark on the supplied envelope.
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: { source: 'pg' } }, 'items')).toBe(false);
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, sourceGap: false }, 'items')).toBe(false);
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, sourceGap: 1 }, 'items')).toBe(false);

		// Custom-prototype envelopes and payloads (inherited mark, source, or forbidden keys) are rejected.
		const protoMark = Object.assign(Object.create({ sourceGap: true }), { topic: 'items', event: '__realtime.gap', data: { source: 'pg' } });
		expect(isValidSourceGapNotice(protoMark, 'items')).toBe(false);
		const protoSource = Object.create({ source: 'pg' });
		expect(isValidSourceGapNotice({ topic: 'items', event: '__realtime.gap', data: protoSource, sourceGap: true }, 'items')).toBe(false);
		const protoForbidden = Object.assign(Object.create({ type: 'ctrl', seq: 1, id: 'm1', epoch: 1 }), {
			topic: 'items', event: '__realtime.gap', data: { source: 'pg' }
		});
		expect(isValidSourceGapNotice(protoForbidden, 'items')).toBe(false); // non-plain prototype envelope rejected

		const dateWithSource = Object.assign(new Date(), { source: 'pg' });
		const rejected = [
			[null, 'items'],
			[['__realtime.gap'], 'items'],
			[{ event: '__realtime.gap', data: { source: 'pg' } }, 'items'], // missing topic
			[{ topic: 'items', event: 'created', data: { source: 'pg' } }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, seq: 1 }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, seq: undefined }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, type: 'ctrl' }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, id: 'm1' }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, epoch: 1 }, 'items'],
			[{ topic: 'other', event: '__realtime.gap', data: { source: 'pg' } }, 'items'],
			[{ topic: '__sys', event: '__realtime.gap', data: { source: 'pg' } }, '__sys'],
			[{ topic: '', event: '__realtime.gap', data: { source: 'pg' } }, ''],
			[{ topic: 'items', event: '__realtime.gap', data: null }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: ['pg'] }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: /x/ }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: new RegExp('') }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: dateWithSource }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: '  ' } }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg', reason: 7 } }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, j: -1 }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, j: 60001 }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, j: NaN }, 'items'],
			[{ topic: 'items', event: '__realtime.gap', data: { source: 'pg' }, j: '100' }, 'items']
		];
		for (const [env, topic] of rejected) {
			expect(isValidSourceGapNotice(env, topic), JSON.stringify(env)).toBe(false);
			const marked = env && typeof env === 'object' && !Array.isArray(env) ? { ...env, sourceGap: true } : env;
			expect(isValidSourceGapNotice(marked, topic), JSON.stringify(env)).toBe(false);
		}
	});
});
