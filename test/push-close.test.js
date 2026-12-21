import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushHooks, _resetPushRegistry } from '../src/server.js';
import { _revocationByUserId, _revocationBySessionId, _latestPushUser, _latestPushSession } from '../src/server/revoke.js';
import { getAssertionCounters, _resetAssertCounters } from '../src/shared/assert.js';

function reset() {
	_resetPushRegistry();
	_resetAssertCounters();
	vi.restoreAllMocks();
}
beforeEach(reset);
afterEach(reset);

function open(data) {
	const ws = { getUserData: () => data };
	pushHooks.open(ws, { platform: { authorizeWireSubscribe: () => 'strict' } });
	return ws;
}

function close(ws, mode) {
	pushHooks.close(ws, mode === 'composed' ? { platform: {} } : undefined);
}

describe.each(['direct', 'composed'])('overlapping push sockets (%s close)', mode => {
	it.each([
		['user', { userId: 'same' }],
		['session', { sessionId: 'same-session' }],
		['both', { userId: 'same', sessionId: 'same-session' }]
	].flatMap(([identity, data]) => [
		[identity, 'newest first', data, [2, 1, 0]],
		[identity, 'oldest first', data, [0, 1, 2]],
		[identity, 'middle then newest', data, [1, 2, 0]],
		[identity, 'older first', data, [1, 0, 2]]
	]))('closes three overlapping %s registrations %s and falls back to the newest remaining socket', (_identity, _order, data, order) => {
		const sockets = Array.from({ length: 3 }, () => open(data));
		const openSet = new Set([0, 1, 2]);
		for (const index of order) {
			expect(() => close(sockets[index], mode)).not.toThrow();
			expect(() => close(sockets[index], mode)).not.toThrow();
			openSet.delete(index);
			const remaining = [...openSet].sort((a, b) => a - b);
			const expected = remaining.length ? sockets[remaining[remaining.length - 1]] : undefined;
			if (data.userId) expect(_latestPushUser(data.userId)?.ws).toBe(expected);
			if (data.sessionId) expect(_latestPushSession(data.sessionId)?.ws).toBe(expected);
		}
		expect(_revocationByUserId.size).toBe(0);
		expect(_revocationBySessionId.size).toBe(0);
		expect(getAssertionCounters().size).toBe(0);
	});

	it('preserves a replacement registered after the newest socket closed', () => {
		const data = { userId: 'same', sessionId: 'same-session' };
		const oldest = open(data), middle = open(data), newest = open(data);
		close(newest, mode);
		expect(_latestPushUser('same')?.ws).toBe(middle);
		expect(_latestPushSession('same-session')?.ws).toBe(middle);
		const replacement = open(data);
		close(oldest, mode);
		close(middle, mode);
		expect(_latestPushUser('same')?.ws).toBe(replacement);
		expect(_latestPushSession('same-session')?.ws).toBe(replacement);
		close(replacement, mode);
		expect(_revocationByUserId.size).toBe(0);
		expect(_revocationBySessionId.size).toBe(0);
		expect(getAssertionCounters().size).toBe(0);
	});
});
