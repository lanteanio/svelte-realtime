import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { live, pushHooks, _resetPushRegistry } from '../src/server.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';

function reset() {
	_resetPushRegistry();
	_resetTenantResolver();
}

function makePlatform() {
	const requests = [];
	return {
		requests,
		authorizeWireSubscribe: () => 'strict',
		async request(ws, event, data, options) {
			requests.push({ ws, event, data, options });
			return { deliveredTo: ws.getUserData().tenant + ':' + ws.getUserData().userId, event };
		}
	};
}

function connectSocket(platform, userData) {
	const ws = { getUserData: () => userData };
	pushHooks.open(ws, { platform });
	return ws;
}

describe('live.push and live.notify under multi-tenancy', () => {
	beforeEach(reset);
	afterEach(() => {
		vi.restoreAllMocks();
		reset();
	});

	it('isolates live.push and live.notify across tenants when ids encode the tenant via configurePush', async () => {
		_setTenantResolver(user => user?.tenant ?? null);
		live.configurePush({
			identify: (ws) => {
				const u = ws.getUserData();
				return u?.tenant && u?.userId ? `${u.tenant}:${u.userId}` : null;
			},
			sessionIdentify: (ws) => {
				const u = ws.getUserData();
				return u?.tenant && u?.sessionId ? `${u.tenant}:${u.sessionId}` : null;
			}
		});

		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const platform = makePlatform();
		const wsA = connectSocket(platform, { userId: '1', sessionId: 's1', tenant: 'acme' });
		const wsB = connectSocket(platform, { userId: '1', sessionId: 's1', tenant: 'globex' });

		const replyA = await live.push({ userId: 'acme:1' }, 'confirm', { id: 10 });
		const replyB = await live.push({ userId: 'globex:1' }, 'confirm', { id: 20 });
		expect(replyA).toEqual({ deliveredTo: 'acme:1', event: 'confirm' });
		expect(replyB).toEqual({ deliveredTo: 'globex:1', event: 'confirm' });

		const sessReplyA = await live.push({ sessionId: 'acme:s1' }, 'reauth', {});
		const sessReplyB = await live.push({ sessionId: 'globex:s1' }, 'reauth', {});
		expect(sessReplyA).toEqual({ deliveredTo: 'acme:1', event: 'reauth' });
		expect(sessReplyB).toEqual({ deliveredTo: 'globex:1', event: 'reauth' });

		await live.notify({ userId: 'acme:1' }, 'order:ready', { orderId: 1 });
		await live.notify({ sessionId: 'globex:s1' }, 'order:ready', { orderId: 2 });
		expect(platform.requests.at(-2)).toMatchObject({ ws: wsA, event: 'order:ready', data: { orderId: 1 } });
		expect(platform.requests.at(-1)).toMatchObject({ ws: wsB, event: 'order:ready', data: { orderId: 2 } });
		expect(warn).not.toHaveBeenCalled();
	});

	it('warns once in dev when another tenant overwrites an active bare userId push route', async () => {
		_setTenantResolver(user => user?.tenant ?? null);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const platform = makePlatform();

		connectSocket(platform, { userId: '1', tenant: 'acme' });
		// Reconnect within the same tenant does not warn.
		connectSocket(platform, { userId: '1', tenant: 'acme' });
		expect(warn).not.toHaveBeenCalled();

		// Another tenant reusing the same bare userId triggers the one-shot warning and replaces the bare route.
		const wsB = connectSocket(platform, { userId: '1', tenant: 'globex' });
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain('another tenant replaced an active userId push route');

		// Subsequent cross-tenant collisions stay deduped until reset.
		connectSocket(platform, { userId: '2', tenant: 'acme' });
		connectSocket(platform, { userId: '2', tenant: 'globex' });
		expect(warn).toHaveBeenCalledTimes(1);

		const reply = await live.push({ userId: '1' }, 'ping', {});
		expect(reply).toEqual({ deliveredTo: 'globex:1', event: 'ping' });
		await live.notify({ userId: '1' }, 'notice', { ok: true });
		expect(platform.requests.at(-1)).toMatchObject({ ws: wsB, event: 'notice', data: { ok: true } });
	});

	it('warns once in dev when another tenant overwrites an active bare sessionId push route', () => {
		_setTenantResolver(user => user?.tenant ?? null);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const platform = makePlatform();

		connectSocket(platform, { sessionId: 'shared-sid', tenant: 'acme' });
		connectSocket(platform, { sessionId: 'shared-sid', tenant: 'globex' });
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0][0]).toContain('another tenant replaced an active sessionId push route');
	});

	it('does not warn on the same socket updating its tenant or when tenancy is disabled', () => {
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const platform = makePlatform();

		// Tenancy disabled: no cross-tenant collision warning.
		connectSocket(platform, { userId: '1', tenant: 'acme' });
		connectSocket(platform, { userId: '1', tenant: 'globex' });
		expect(warn).not.toHaveBeenCalled();

		// Same socket re-opening under another tenant does not trigger a collision against itself.
		_resetPushRegistry();
		_setTenantResolver(user => user?.tenant ?? null);
		const userData = { userId: '1', tenant: 'acme' };
		const ws = connectSocket(platform, userData);
		userData.tenant = 'globex';
		pushHooks.open(ws, { platform });
		expect(warn).not.toHaveBeenCalled();
	});

	it('warns on null-vs-string tenant collision, stays quiet on null-to-null, and keeps close bookkeeping clean', async () => {
		_setTenantResolver(user => user?.tenant ?? null);
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const platform = makePlatform();

		// null -> null in the same untenanted scope does not warn.
		const wsNull1 = connectSocket(platform, { userId: 'u-null', tenant: null });
		const wsNull2 = connectSocket(platform, { userId: 'u-null', tenant: null });
		expect(warn).not.toHaveBeenCalled();
		pushHooks.close(wsNull1);
		pushHooks.close(wsNull2);

		// null -> string tenant collides across scopes and warns once; closing old socket preserves replacement route.
		const wsUnscoped = connectSocket(platform, { userId: 'shared', tenant: null });
		const wsScoped = connectSocket(platform, { userId: 'shared', tenant: 'acme' });
		expect(warn).toHaveBeenCalledTimes(1);
		pushHooks.close(wsUnscoped);
		const reply = await live.push({ userId: 'shared' }, 'check', {});
		expect(reply).toEqual({ deliveredTo: 'acme:shared', event: 'check' });
		pushHooks.close(wsScoped);
	});
});
