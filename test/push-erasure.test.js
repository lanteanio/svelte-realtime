import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { live, pushHooks, _resetForget, _resetPushRegistry } from '../src/server.js';
import { _purgePushUser } from '../src/server/push.js';
import { _revocationByUserId, _revocationBySessionId, _latestPushUser, _latestPushSession } from '../src/server/revoke.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';
import { state } from '../src/server/state.js';

function reset() { _resetForget(); _resetPushRegistry(); _resetTenantResolver(); }
beforeEach(reset);
afterEach(reset);

const strictPlatform = { authorizeWireSubscribe: () => 'strict' };

function open(userId, sessionId, tenant) {
	const data = { userId, sessionId, tenant };
	const ws = { getUserData: vi.fn(() => data) };
	pushHooks.open(ws, { platform: strictPlatform });
	return { ws, data };
}

describe('push erasure uses registration identity', () => {
	it.each(['direct', 'composed'])('keeps other tenant routes when identity reads fail (%s)', async mode => {
		let broken = false;
		_setTenantResolver(user => { if (broken) throw new Error('unavailable'); return user.tenant; });
		const olderA = open('same', 'a-old', 'a');
		const currentA = open('same', 'a-new', 'a');
		const currentB = open('same', 'b', 'b');
		const other = open('other', 'other', 'a');
		broken = true;
		for (const { ws } of [olderA, currentA, currentB, other]) ws.getUserData.mockImplementation(() => { throw new Error('closed'); });
		const removed = mode === 'direct' ? _purgePushUser('a', 'same') : (await live.forget('same', { tenantId: 'a' })).surfaces.push;
		expect(removed).toBe(3);
		expect(_latestPushUser('same')?.ws).toBe(currentB.ws);
		expect(_latestPushUser('other')?.ws).toBe(other.ws);
		expect([..._revocationBySessionId.keys()].sort()).toEqual(['b', 'other']);
		expect(_latestPushSession('b')?.ws).toBe(currentB.ws);
		expect(_purgePushUser('b', 'same')).toBe(2);
		expect(_revocationByUserId.has('same')).toBe(false);
		expect(_revocationBySessionId.has('b')).toBe(false);
	});

	it('keeps captured scope when user data and the tenant resolver change', () => {
		_setTenantResolver(user => user.tenant);
		const member = open('same', 'session', 'b');
		member.data.tenant = 'a';
		_setTenantResolver(() => 'a');
		expect(_purgePushUser('a', 'same')).toBe(0);
		expect(_latestPushUser('same')?.ws).toBe(member.ws);
		_resetTenantResolver();
		expect(_purgePushUser(null, 'same')).toBe(0);
		expect(_purgePushUser('b', 'same')).toBe(2);
	});

	it('matches the null tenant exactly even without a resolver', () => {
		const member = open('same', 'session', null);
		expect(_purgePushUser('a', 'same')).toBe(0);
		expect(_latestPushUser('same')?.ws).toBe(member.ws);
		_setTenantResolver(() => 'a');
		expect(_purgePushUser('a', 'same')).toBe(0);
		expect(_latestPushSession('session')?.ws).toBe(member.ws);
		expect(_purgePushUser(null, 'same')).toBe(2);
	});

	it('preserves routes held by another tenant on colliding userId and sessionId', () => {
		_setTenantResolver(user => user.tenant);
		open('same', 'shared-session', 'a');
		const otherTenant = open('same', 'shared-session', 'b');
		open('same', 'own-session', 'a');
		expect(_purgePushUser('a', 'same')).toBe(3);
		expect(_latestPushUser('same')?.ws).toBe(otherTenant.ws);
		expect([..._revocationBySessionId.keys()]).toEqual(['shared-session']);
		expect(_latestPushSession('shared-session')?.ws).toBe(otherTenant.ws);
		expect(_purgePushUser('b', 'same')).toBe(2);
		expect(_revocationByUserId.has('same')).toBe(false);
		expect(_revocationBySessionId.size).toBe(0);
	});

	it('replaces a re-opened socket cleanly at capacity while rejecting an extra socket', () => {
		_setTenantResolver(user => user.tenant);
		const limit = state.maxPushRegistry;
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			state.maxPushRegistry = 1;
			const member = open('retained', null, 'a');
			member.data.userId = 'same';
			member.data.sessionId = 'session';
			pushHooks.open(member.ws, { platform: strictPlatform });
			expect(_revocationByUserId.has('retained')).toBe(false);
			expect(_latestPushUser('same')?.ws).toBe(member.ws);
			expect(_latestPushSession('session')?.ws).toBe(member.ws);

			const extraEnd = vi.fn();
			const extra = { getUserData: () => ({ userId: 'overflow', sessionId: 'overflow-s', tenant: 'a' }), end: extraEnd };
			pushHooks.open(extra, { platform: strictPlatform });
			expect(extraEnd).toHaveBeenCalledWith(1013, 'revocation_registry_full');
			expect(_revocationByUserId.has('overflow')).toBe(false);
			expect(_revocationBySessionId.has('overflow-s')).toBe(false);

			expect(_purgePushUser('a', 'same')).toBe(2);
			expect(_revocationByUserId.has('same')).toBe(false);
			expect(_revocationBySessionId.has('session')).toBe(false);
		} finally {
			state.maxPushRegistry = limit;
			warn.mockRestore();
		}
	});

	it('replaces old tenant and session ownership when a socket re-opens in another tenant', () => {
		_setTenantResolver(user => user.tenant);
		const member = open('same', 'old-session', 'a');
		member.data.tenant = 'b';
		member.data.sessionId = 'new-session';
		pushHooks.open(member.ws, { platform: strictPlatform });
		expect(_revocationBySessionId.has('old-session')).toBe(false);
		expect(_purgePushUser('a', 'same')).toBe(0);
		expect(_latestPushUser('same')?.ws).toBe(member.ws);
		expect(_latestPushSession('new-session')?.ws).toBe(member.ws);
		pushHooks.close(member.ws);
		expect(_revocationByUserId.has('same')).toBe(false);
		expect(_revocationBySessionId.size).toBe(0);
	});

	it.each(['tenant', 'session', 'user-data'])('does not partially replace registrations when %s validation fails', mode => {
		_setTenantResolver(user => user.tenant);
		const original = open('same', 'session', 'a');
		const candidate = { getUserData: () => ({ userId: 'same', sessionId: mode === 'session' ? 'bad\n' : 'session', tenant: 'a' }) };
		if (mode === 'tenant') _setTenantResolver(() => 'bad tenant');
		if (mode === 'user-data') {
			live.configurePush({ identify: () => 'same', sessionIdentify: () => 'session' });
			candidate.getUserData = () => { throw new Error('unavailable'); };
		}
		if (mode === 'session') {
			const report = vi.spyOn(console, 'error').mockImplementation(() => {});
			candidate.end = vi.fn();
			expect(() => pushHooks.open(candidate, { platform: strictPlatform })).toThrow(/sessionId contains invalid character/);
			expect(candidate.end).toHaveBeenCalledExactlyOnceWith(1008, 'invalid_identity');
			report.mockRestore();
		} else {
			expect(() => pushHooks.open(candidate, { platform: strictPlatform })).toThrow();
		}
		expect(_latestPushUser('same')?.ws).toBe(original.ws);
		expect(_latestPushSession('session')?.ws).toBe(original.ws);
	});
});
