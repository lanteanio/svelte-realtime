import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { _enterInFlight, _exitInFlight } from '../src/server/lifecycle.js';
import {
	live,
	realtime,
	pushHooks,
	close as realtimeClose,
	configureRevocation,
	REVOCATION_CLOSE_CODE,
	REVOCATION_REASONS,
	_resetForget,
	_resetPushRegistry,
	_resetRevocationRegistry,
	_resetLifecycle,
	_setCapsForTest,
	_resetCapsForTest,
	setOperationalEventSink
} from '../src/server.js';
import {
	_revocationByUserId,
	_revocationBySessionId,
	_revocationByTenantId,
	_bindRevocationPlatform,
	_deregisterRevocationConnection
} from '../src/server/revoke.js';
import { _setTenantResolver, _resetTenantResolver } from '../src/server/tenant.js';

const strictPlatform = (processId = 'proc-main-default') => mockContractPlatform({
	processId,
	authorizeWireSubscribe: () => 'strict',
	publish: () => true
});

function socketCount(group) {
	return group instanceof Set ? group.size : group ? 1 : 0;
}

function makeSocket(userData, { onEnd, useCloseOnly = false } = {}) {
	const ended = [];
	const ws = {
		getUserData: () => userData,
		ended
	};
	if (useCloseOnly) {
		ws.close = (code, reason) => {
			ended.push({ code, reason });
			if (onEnd) onEnd(ws, code, reason);
		};
	} else {
		ws.end = (code, reason) => {
			ended.push({ code, reason });
			if (onEnd) onEnd(ws, code, reason);
		};
	}
	return ws;
}

function resetAll() {
	_resetRevocationRegistry();
	_resetPushRegistry();
	_resetForget();
	_resetTenantResolver();
	_resetLifecycle();
	_resetCapsForTest();
}

beforeEach(resetAll);
afterEach(resetAll);

describe('live.revoke - validation and constants', () => {
	it('exports the registered close code and reason tokens', () => {
		expect(REVOCATION_CLOSE_CODE).toBe(4403);
		expect(REVOCATION_REASONS).toEqual([
			'session_revoked',
			'user_banned',
			'tenant_suspended',
			'replaced',
			'policy'
		]);
		expect(Object.isFrozen(REVOCATION_REASONS)).toBe(true);
	});

	it('rejects invalid targets with LiveError(VALIDATION)', async () => {
		const badTargets = [
			null,
			undefined,
			'u1',
			[],
			{},
			{ userId: '' },
			{ userId: 123 },
			{ userId: 'bad\nid' },
			{ sessionId: '' },
			{ sessionId: 'bad\rid' },
			{ tenantId: '' },
			{ tenantId: 'bad tenant' },
			{ tenantId: 'has.dot' },
			{ tenantId: 1n },
			{ userId: 'u1', sessionId: 's1' },
			{ userId: 'u1', extra: true },
			{ topic: 'chat' }
		];
		for (const target of badTargets) {
			await expect(live.revoke(target)).rejects.toMatchObject({ code: 'VALIDATION' });
		}
	});

	it('rejects unregistered reasons, free text, and unknown option keys', async () => {
		const badOptions = [
			'user_banned',
			[],
			{ reason: 'reauthenticate' },
			{ reason: 'User violated terms' },
			{ reason: 'USER_BANNED' },
			{ reason: '' },
			{ reason: 4403 },
			{ detail: 'account disabled' },
			{ code: 4401 },
			{ excludeSessionId: '' },
			{ excludeSessionId: 'bad\nsess' }
		];
		for (const opts of badOptions) {
			await expect(live.revoke({ userId: 'u1' }, opts)).rejects.toMatchObject({ code: 'VALIDATION' });
		}
	});

	it('validates configureRevocation input strictly', () => {
		expect(() => configureRevocation(undefined)).toThrow(/config must be an object or null/);
		expect(() => configureRevocation('bad')).toThrow(/config must be an object or null/);
		expect(() => configureRevocation([])).toThrow(/config must be an object or null/);
		expect(() => configureRevocation({})).toThrow(/must include transport/);
		expect(() => configureRevocation({ transport: null, extra: 1 })).toThrow(/unsupported config keys/);
		expect(() => configureRevocation({ transport: {} })).toThrow(/publish.*subscribe/);
		expect(() => configureRevocation({ transport: { publish() {} } })).toThrow(/publish.*subscribe/);
		expect(() => configureRevocation({ transport: { subscribe() {} } })).toThrow(/publish.*subscribe/);
		expect(() => configureRevocation(null)).not.toThrow();
		expect(() => configureRevocation({ transport: null })).not.toThrow();
	});
});

describe('live.revoke - local multi-socket registry', () => {
	it('evicts ALL open tabs and devices for a userId with 4403 and default session_revoked', async () => {
		const platform = strictPlatform('proc-local-1');
		const tab1 = makeSocket({ userId: 'alice', sessionId: 's1' });
		const tab2 = makeSocket({ userId: 'alice', sessionId: 's2' });
		const tab3 = makeSocket({ userId: 'alice', sessionId: 's2' });
		const bob = makeSocket({ userId: 'bob', sessionId: 'sb' });

		pushHooks.open(tab1, { platform });
		pushHooks.open(tab2, { platform });
		pushHooks.open(tab3, { platform });
		pushHooks.open(bob, { platform });

		expect(socketCount(_revocationByUserId.get('alice'))).toBe(3);

		const res = await live.revoke({ userId: 'alice' });
		expect(res).toEqual({ closed: 3, relayed: false, reason: 'session_revoked' });
		expect(tab1.ended).toEqual([{ code: 4403, reason: 'session_revoked' }]);
		expect(tab2.ended).toEqual([{ code: 4403, reason: 'session_revoked' }]);
		expect(tab3.ended).toEqual([{ code: 4403, reason: 'session_revoked' }]);
		expect(bob.ended).toEqual([]);
		expect(_revocationByUserId.has('alice')).toBe(false);
		expect(_revocationBySessionId.has('s1')).toBe(false);
		expect(_revocationBySessionId.has('s2')).toBe(false);

		// Calling again is a clean idempotent no-op.
		expect(await live.revoke({ userId: 'alice' })).toEqual({ closed: 0, relayed: false, reason: 'session_revoked' });
	});

	it('evicts all tabs sharing a sessionId without closing other sessions of the same user', async () => {
		const platform = strictPlatform('proc-local-2');
		const s1TabA = makeSocket({ userId: 'alice', sessionId: 'sess-1' });
		const s1TabB = makeSocket({ userId: 'alice', sessionId: 'sess-1' });
		const s2Tab = makeSocket({ userId: 'alice', sessionId: 'sess-2' });

		pushHooks.open(s1TabA, { platform });
		pushHooks.open(s1TabB, { platform });
		pushHooks.open(s2Tab, { platform });

		const res = await live.revoke({ sessionId: 'sess-1' }, { reason: 'policy' });
		expect(res).toEqual({ closed: 2, relayed: false, reason: 'policy' });
		expect(s1TabA.ended).toEqual([{ code: 4403, reason: 'policy' }]);
		expect(s1TabB.ended).toEqual([{ code: 4403, reason: 'policy' }]);
		expect(s2Tab.ended).toEqual([]);
		expect(socketCount(_revocationByUserId.get('alice'))).toBe(1);
	});

	it('honors excludeSessionId for sign-out-other-devices and session replacement', async () => {
		const platform = strictPlatform('proc-local-3');
		const old1 = makeSocket({ userId: 'alice', sessionId: 'old-1' });
		const old2 = makeSocket({ userId: 'alice', sessionId: 'old-2' });
		const current = makeSocket({ userId: 'alice', sessionId: 'curr-1' });

		pushHooks.open(old1, { platform });
		pushHooks.open(old2, { platform });
		pushHooks.open(current, { platform });

		const res = await live.revoke(
			{ userId: 'alice' },
			{ reason: 'replaced', excludeSessionId: 'curr-1' }
		);
		expect(res).toEqual({ closed: 2, relayed: false, reason: 'replaced' });
		expect(old1.ended).toEqual([{ code: 4403, reason: 'replaced' }]);
		expect(old2.ended).toEqual([{ code: 4403, reason: 'replaced' }]);
		expect(current.ended).toEqual([]);
		expect(socketCount(_revocationByUserId.get('alice'))).toBe(1);
	});

	it('scopes revocations by tenantId and revokes entire tenants including anonymous sockets', async () => {
		_setTenantResolver((user) => user?.tenant ?? null);
		const platform = strictPlatform('proc-local-4');
		const acmeAlice = makeSocket({ userId: 'u1', sessionId: 'sa1', tenant: 'acme' });
		const acmeAnon = makeSocket({ tenant: 'acme' });
		const globexAlice = makeSocket({ userId: 'u1', sessionId: 'sg1', tenant: 'globex' });

		pushHooks.open(acmeAlice, { platform });
		pushHooks.open(acmeAnon, { platform });
		pushHooks.open(globexAlice, { platform });

		// Scoped userId + tenantId only kicks acme's u1.
		const r1 = await live.revoke({ userId: 'u1', tenantId: 'acme' }, { reason: 'user_banned' });
		expect(r1).toEqual({ closed: 1, relayed: false, reason: 'user_banned' });
		expect(acmeAlice.ended).toEqual([{ code: 4403, reason: 'user_banned' }]);
		expect(acmeAnon.ended).toEqual([]);
		expect(globexAlice.ended).toEqual([]);

		// Whole-tenant revocation defaults to tenant_suspended and kicks anonymous sockets too.
		const r2 = await live.revoke({ tenantId: 'acme' });
		expect(r2).toEqual({ closed: 1, relayed: false, reason: 'tenant_suspended' });
		expect(acmeAnon.ended).toEqual([{ code: 4403, reason: 'tenant_suspended' }]);
		expect(globexAlice.ended).toEqual([]);
		expect(_revocationByTenantId.has('acme')).toBe(false);
		expect(socketCount(_revocationByTenantId.get('globex'))).toBe(1);
	});

	it('handles synchronous re-entrant close hooks, closed-socket throws, and close-only sockets', async () => {
		const platform = strictPlatform('proc-local-5');
		const wsReentrant = makeSocket(
			{ userId: 'alice', sessionId: 's1' },
			{ onEnd: (ws) => realtimeClose(ws, { platform }) }
		);
		const wsThrowing = {
			getUserData: () => ({ userId: 'alice', sessionId: 's2' }),
			end: () => { throw new Error('Invalid access of closed uWS.WebSocket'); }
		};
		const wsCloseOnly = makeSocket({ userId: 'alice', sessionId: 's3' }, { useCloseOnly: true });

		pushHooks.open(wsReentrant, { platform });
		pushHooks.open(wsThrowing, { platform });
		pushHooks.open(wsCloseOnly, { platform });

		const res = await live.revoke({ userId: 'alice' }, { reason: 'user_banned' });
		// wsThrowing was already dead so only the 2 live sockets count.
		expect(res).toEqual({ closed: 2, relayed: false, reason: 'user_banned' });
		expect(wsReentrant.ended).toEqual([{ code: 4403, reason: 'user_banned' }]);
		expect(wsCloseOnly.ended).toEqual([{ code: 4403, reason: 'user_banned' }]);
		expect(_revocationByUserId.has('alice')).toBe(false);
	});

	it('deregisters on both pushHooks.close(ws) and close(ws, ctx) and respects registry cap', async () => {
		const platform = strictPlatform('proc-local-6');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			_setCapsForTest({ pushRegistry: 2 });
			const w1 = makeSocket({ userId: 'u1' });
			const w2 = makeSocket({ userId: 'u2' });
			const w3 = makeSocket({ userId: 'u3' });
			pushHooks.open(w1, { platform });
			pushHooks.open(w2, { platform });
			pushHooks.open(w3, { platform });
			expect(warn.mock.calls.some((args) => String(args[0]).includes('revocation registry'))).toBe(true);
			expect(_revocationByUserId.has('u3')).toBe(false);

			pushHooks.close(w1);
			realtimeClose(w2, { platform });
			expect(_revocationByUserId.size).toBe(0);

			// Capacity freed -> new registration succeeds.
			pushHooks.open(w3, { platform });
			expect(socketCount(_revocationByUserId.get('u3'))).toBe(1);
		} finally {
			warn.mockRestore();
		}
	});

	it('live.forget scrubs multi-socket revocation entries for the tenant without closing sockets', async () => {
		_setTenantResolver((user) => user?.tenant ?? null);
		const platform = strictPlatform('proc-local-7');
		const a1 = makeSocket({ userId: 'u1', sessionId: 'a1', tenant: 'acme' });
		const a2 = makeSocket({ userId: 'u1', sessionId: 'a2', tenant: 'acme' });
		const b1 = makeSocket({ userId: 'u1', sessionId: 'b1', tenant: 'globex' });

		pushHooks.open(a1, { platform });
		pushHooks.open(a2, { platform });
		pushHooks.open(b1, { platform });

		const forgetRes = await live.forget('u1', { tenantId: 'acme' });

		// One user id and two session ids of acme, also while globex owns the
		// newest connection of the same user id.
		expect(forgetRes.surfaces.push).toBe(3);
		// Sockets were not forcibly closed (forget erases data at rest).
		expect(a1.ended).toEqual([]);
		expect(a2.ended).toEqual([]);
		expect(b1.ended).toEqual([]);
		// Acme entries are gone; globex entry remains intact.
		expect(socketCount(_revocationByUserId.get('u1'))).toBe(1);
		expect(_revocationBySessionId.has('a1')).toBe(false);
		expect(_revocationBySessionId.has('a2')).toBe(false);
		expect(_revocationBySessionId.has('b1')).toBe(true);
		await expect(live.revoke({ userId: 'u1', tenantId: 'acme' }, { excludeSessionId: 'a2' })).resolves.toMatchObject({ closed: 1 });
		expect(a1.ended).toHaveLength(1);
		expect(a2.ended).toHaveLength(0);
		expect(b1.ended).toHaveLength(0);
		await expect(live.revoke({ sessionId: 'a2' })).resolves.toMatchObject({ closed: 1 });
		await expect(live.revoke({ tenantId: 'acme' })).resolves.toMatchObject({ closed: 0 });
		expect(b1.ended).toHaveLength(0);
	});

	it('handles Object.prototype keys and registry resets safely', async () => {
		const platform = strictPlatform('proc-proto-epoch');
		const protoKeys = ['__proto__', 'toString', 'constructor'];
		const sockets = protoKeys.map((k) => makeSocket({ userId: k, sessionId: 's-' + k }));
		for (const s of sockets) pushHooks.open(s, { platform });

		for (let i = 0; i < protoKeys.length; i++) {
			const res = await live.revoke({ userId: protoKeys[i] }, { reason: 'policy' });
			expect(res).toEqual({ closed: 1, relayed: false, reason: 'policy' });
			expect(sockets[i].ended).toEqual([{ code: 4403, reason: 'policy' }]);
		}

		// registry safety: deregistering a pre-reset socket after _resetPushRegistry
		// must not underflow tracked counts or affect a fresh socket.
		const oldWs = makeSocket({ userId: 'u-old' });
		pushHooks.open(oldWs, { platform });
		_resetPushRegistry();
		const freshWs = makeSocket({ userId: 'u-fresh' });
		pushHooks.open(freshWs, { platform });
		_deregisterRevocationConnection(oldWs);
		expect(await live.revoke({ userId: 'u-fresh' })).toEqual({ closed: 1, relayed: false, reason: 'session_revoked' });
	});
});

describe('live.revoke - cross-instance transport', () => {
	it('publishes frozen commands, suppresses self-echo, deduplicates, and rejects malformed inbound frames', async () => {
		const platform = strictPlatform('proc-pod-a');
		/** @type {any[]} */
		const published = [];
		/** @type {((cmd: any) => void) | null} */
		let inbound = null;
		const unsub = vi.fn();

		const hooks = realtime({
			revocation: {
				transport: {
					publish: async (cmd) => { published.push(cmd); },
					subscribe: (onCommand) => { inbound = onCommand; return unsub; }
				}
			}
		});
		hooks.init({ platform });

		const wsA = makeSocket({ userId: 'alice', sessionId: 'sa' });
		const wsB = makeSocket({ userId: 'bob', sessionId: 'sb' });
		hooks.open(wsA, { platform });
		hooks.open(wsB, { platform });

		const res = await live.revoke({ userId: 'alice' }, { reason: 'user_banned', excludeSessionId: 'keep-me' });
		expect(res).toEqual({ closed: 1, relayed: true, reason: 'user_banned' });
		expect(published).toHaveLength(1);
		expect(published[0]).toMatchObject({
			v: 1,
			originProcessId: 'proc-pod-a',
			target: { userId: 'alice' },
			reason: 'user_banned',
			excludeSessionId: 'keep-me'
		});
		expect(Object.isFrozen(published[0])).toBe(true);

		// Echo from our own processId is suppressed even if a new socket opened for alice.
		const wsA2 = makeSocket({ userId: 'alice', sessionId: 'sa2' });
		hooks.open(wsA2, { platform });
		inbound(published[0]);
		expect(wsA2.ended).toEqual([]);

		// Malformed / forged inbound payloads from the bus are ignored safely.
		for (const forged of [
			null,
			'bad',
			{ v: 2, id: 'x1', originProcessId: 'proc-pod-b', target: { userId: 'bob' }, reason: 'policy' },
			{ v: 1, id: '', originProcessId: 'proc-pod-b', target: { userId: 'bob' }, reason: 'policy' },
			{ v: 1, id: 'x2', originProcessId: 'proc-pod-b', target: { userId: 'bob' }, reason: 'free text' },
			{ v: 1, id: 'x3', originProcessId: 'proc-pod-b', target: { userId: 'bob' } },
			{ v: 1, id: 'x4', originProcessId: 'proc-pod-b', target: { bad: 'bob' }, reason: 'policy' }
		]) {
			expect(() => inbound(forged)).not.toThrow();
		}
		expect(wsB.ended).toEqual([]);

		// Valid remote command closes bob.
		const remoteCmd = {
			v: 1,
			id: 'remote-cmd-1',
			originProcessId: 'proc-pod-b',
			target: { userId: 'bob' },
			reason: 'policy'
		};
		inbound(remoteCmd);
		expect(wsB.ended).toEqual([{ code: 4403, reason: 'policy' }]);

		// Duplicate delivery of the same command id is deduplicated even if bob reconnects.
		const wsB2 = makeSocket({ userId: 'bob', sessionId: 'sb2' });
		hooks.open(wsB2, { platform });
		inbound(remoteCmd);
		expect(wsB2.ended).toEqual([]);

		// Graceful shutdown unsubscribes transport.
		await hooks.shutdown({ platform });
		expect(unsub).toHaveBeenCalledTimes(1);
	});

	it('closes local sockets even when transport.publish rejects, and cleans up async subscribe unsubscribers', async () => {
		const platform = strictPlatform('proc-pod-fail');
		const lateUnsub = vi.fn();
		/** @type {(fn: () => void) => void} */
		let resolveSub;

		configureRevocation({
			transport: {
				publish: async () => { throw new Error('redis down'); },
				subscribe: () => new Promise((r) => { resolveSub = r; })
			}
		});
		_bindRevocationPlatform(platform);

		const ws = makeSocket({ userId: 'alice' });
		pushHooks.open(ws, { platform });

		await expect(live.revoke({ userId: 'alice' }, { reason: 'user_banned' })).rejects.toThrow('redis down');
		// Local socket MUST already be closed despite remote publish failure.
		expect(ws.ended).toEqual([{ code: 4403, reason: 'user_banned' }]);

		// Clearing before async subscribe resolves must immediately invoke lateUnsub once it settles.
		configureRevocation(null);
		resolveSub(lateUnsub);
		await new Promise((r) => setTimeout(r, 10));
		expect(lateUnsub).toHaveBeenCalledTimes(1);
	});

	it('guards re-entrant synchronous transport.subscribe() replacement and emits diagnostic on async subscribe rejection', async () => {
		const unsub1 = vi.fn();
		const unsub2 = vi.fn();
		const transport2 = { publish() {}, subscribe: () => unsub2 };

		// Re-entrant synchronous subscribe that replaces itself before returning unsub1.
		configureRevocation({
			transport: {
				publish() {},
				subscribe() {
					configureRevocation({ transport: transport2 });
					return unsub1;
				}
			}
		});
		expect(unsub1).toHaveBeenCalledTimes(1);
		expect(unsub2).toHaveBeenCalledTimes(0);

		// Clearing transport2 must unsubscribe transport2 (not clobbered by unsub1).
		configureRevocation(null);
		expect(unsub2).toHaveBeenCalledTimes(1);

		// Async subscribe rejection emits revocation.transport.subscribe-failed.
		const events = [];
		setOperationalEventSink((ev) => events.push(ev));
		try {
			configureRevocation({
				transport: {
					publish() {},
					subscribe: () => Promise.reject(new Error('sub failed'))
				}
			});
			await new Promise((r) => setTimeout(r, 10));
			expect(events.some((e) => e.event === 'revocation.transport.subscribe-failed' && e.attributes?.error === 'sub failed')).toBe(true);
		} finally {
			setOperationalEventSink(null);
		}
	});

	it('resumes revocation transport after a dev-reload shutdown and replacement init', async () => {
		let subCount = 0;
		let unsubCount = 0;
		/** @type {((cmd: any) => void) | null} */
		let activeHandler = null;
		const transport = {
			publish() {},
			subscribe(onCommand) {
				subCount++;
				activeHandler = onCommand;
				return () => { unsubCount++; activeHandler = null; };
			}
		};

		const p1 = strictPlatform('proc-dev-1');
		const h1 = realtime({ revocation: { transport } });
		h1.init({ platform: p1 });
		expect(subCount).toBe(1);

		await h1.shutdown({ platform: p1 });
		expect(unsubCount).toBe(1);

		const p2 = strictPlatform('proc-dev-2');
		const h2 = realtime();
		h2.init({ platform: p2 });
		expect(subCount).toBe(2);

		const ws = makeSocket({ userId: 'reloaded-user' });
		h2.open(ws, { platform: p2 });
		activeHandler({
			v: 1,
			id: 'cmd-after-reload',
			originProcessId: 'remote-pod',
			target: { userId: 'reloaded-user' },
			reason: 'session_revoked'
		});
		expect(ws.ended).toEqual([{ code: 4403, reason: 'session_revoked' }]);
	});
});

it('delivers from a worker with no sockets to siblings sharing its process id', async () => {
	await promisify(execFile)(process.execPath, [resolve(import.meta.dirname, 'helpers/connection-revocation-worker.mjs')], { timeout: 15000 });
}, 20000);

it('drops a fresh self-echo and remembers only the most recent 4096 command ids', () => {
	let receive;
	const platform = strictPlatform();
	configureRevocation({ transport: { subscribe(fn) { receive = fn; }, publish() {} } });
	const send = (id, originProcessId = 'remote') => receive({
		v: 1, id, originProcessId, target: { userId: 'alice' }, reason: 'policy'
	});
	for (let i = 0; i < 4096; i++) send(String(i));
	const ws = makeSocket({ userId: 'alice' });
	pushHooks.open(ws, { platform });
	send('unseen', platform.processId);
	send('0');
	expect(ws.ended).toEqual([]);
	receive({ v: 1, id: 'next', originProcessId: 'remote', target: { userId: 'bob' }, reason: 'policy' });
	send('0');
	expect(ws.ended).toEqual([{ code: 4403, reason: 'policy' }]);
});

it('keeps receiving revocations until in-flight RPCs drain', async () => {
	const platform = strictPlatform();
	let receive;
	const stop = vi.fn();
	const hooks = realtime({ revocation: { transport: { publish() {}, subscribe(fn) { receive = fn; return stop; } } } });
	await hooks.init({ platform });
	const ws = makeSocket({ userId: 'alice' });
	hooks.open(ws, { platform });
	_enterInFlight();
	const drained = hooks.shutdown({ platform });
	try {
		await Promise.resolve();
		expect(stop).not.toHaveBeenCalled();
		receive({ v: 1, id: 'pending', originProcessId: 'remote', target: { userId: 'alice' }, reason: 'replaced' });
		expect(ws.ended).toEqual([{ code: 4403, reason: 'replaced' }]);
	} finally {
		_exitInFlight();
		await drained;
	}
	expect(stop).toHaveBeenCalledTimes(1);
});

it.each(['unsubscribe', 'subscribe'])('keeps the newest transport through re-entrant %s', async mode => {
	const stop = vi.fn(async () => { throw new Error('late cleanup failure'); });
	const newest = { publish: vi.fn(), subscribe: () => stop };
	const replace = () => configureRevocation({ transport: newest });
	const stale = { publish: vi.fn(), subscribe: vi.fn() };
	if (mode === 'unsubscribe') {
		configureRevocation({ transport: { publish() {}, subscribe: () => replace } });
		configureRevocation({ transport: stale });
		expect(stale.subscribe).not.toHaveBeenCalled();
	} else {
		expect(() => configureRevocation({ transport: { publish() {}, subscribe() {
			replace();
			throw new Error('old subscriber failed');
		} } })).toThrow('old subscriber failed');
	}
	await live.revoke({ userId: 'absent' });
	expect(newest.publish).toHaveBeenCalledTimes(1);
	configureRevocation(null);
	expect(stop).toHaveBeenCalledTimes(1);
});

it.each([true, false])('waits for transport readiness before completing init (success %s)', async success => {
	let finish;
	const pending = new Promise((resolve, reject) => {
		finish = () => success ? resolve() : reject(new Error('no listener'));
	});
	const hooks = realtime({ revocation: { transport: { publish() {}, subscribe: () => pending } } });
	const platform = strictPlatform();
	const started = vi.fn();
	const init = Promise.resolve(hooks.init({ platform })).then(started);
	await Promise.resolve();
	expect(started).not.toHaveBeenCalled();
	finish();
	if (success) {
		await init;
		expect(started).toHaveBeenCalledOnce();
	} else {
		await expect(init).rejects.toThrow('no listener');
	}
	await hooks.shutdown({ platform });
});

it('can disconnect a tenant after erasure even if the session lookup no longer works', async () => {
	_setTenantResolver(user => user.tenant);
	let deleted = false;
	live.configurePush({ sessionIdentify() {
		if (deleted) throw new Error('gone');
		return 'a1';
	} });
	const ws = makeSocket({ userId: 'alice', tenant: 'acme' });
	pushHooks.open(ws, { platform: strictPlatform() });
	await live.forget('alice', { tenantId: 'acme' });
	deleted = true;
	await expect(live.revoke({ tenantId: 'acme' })).resolves.toMatchObject({ closed: 1 });
});

it('preserves the active listener through failed and unmounted hook evaluations', async () => {
	const stop = vi.fn();
	const publish = vi.fn();
	configureRevocation({ transport: { publish, subscribe: () => stop } });
	const revocation = { transport: { publish() {}, subscribe: vi.fn() } };
	expect(() => realtime({ tenant: 'invalid', revocation })).toThrow();
	realtime({ revocation });
	await live.revoke({ userId: 'alice' });
	expect(stop).not.toHaveBeenCalled();
	expect(revocation.transport.subscribe).not.toHaveBeenCalled();
	expect(publish).toHaveBeenCalledOnce();
});

it('clears _transportReady on async subscribe failure so a later init retries', async () => {
	let attempts = 0;
	let activeHandler = null;
	const transport = {
		publish() {},
		subscribe(fn) {
			attempts++;
			if (attempts === 1) return Promise.reject(new Error('transient redis error'));
			activeHandler = fn;
			return Promise.resolve(() => { activeHandler = null; });
		}
	};
	const hooks = realtime({ revocation: { transport } });
	const p1 = strictPlatform('proc-retry-1');
	await expect(hooks.init({ platform: p1 })).rejects.toThrow('transient redis error');
	expect(attempts).toBe(1);

	const p2 = strictPlatform('proc-retry-2');
	await hooks.init({ platform: p2 });
	expect(attempts).toBe(2);

	const ws = makeSocket({ userId: 'retried-user' });
	hooks.open(ws, { platform: p2 });
	activeHandler({
		v: 1,
		id: 'cmd-after-retry',
		originProcessId: 'remote-pod',
		target: { userId: 'retried-user' },
		reason: 'session_revoked'
	});
	expect(ws.ended).toEqual([{ code: 4403, reason: 'session_revoked' }]);
	await hooks.shutdown({ platform: p2 });
});

describe('live.revoke - sockets that closed without the close hook', () => {
	it('counts the socket it closed and not the one that had left', async () => {
		const { createTestServer } = await import('svelte-adapter-uws/testing');
		const hooks = realtime();
		const sockets = [];
		const left = Promise.withResolvers();
		// An app that does not pass its close hook on to Realtime.
		const server = await createTestServer({ handler: {
			upgrade: () => ({ userId: 'u-left' }),
			open(ws, ctx) {
				sockets.push(ws);
				hooks.open(ws, ctx);
			},
			message: hooks.message,
			close: () => left.resolve()
		} });
		const connect = async () => {
			const client = new WebSocket(server.wsUrl);
			await new Promise((resolve, reject) => { client.onopen = resolve; client.onerror = reject; });
			return client;
		};
		try {
			const gone = await connect();
			gone.close();
			await left.promise;
			// Newer adapters return from end() here instead of throwing.
			let ends = 0;
			sockets[0].end = () => { ends++; };
			const staying = await connect();
			const closed = new Promise(resolve => { staying.onclose = resolve; });
			expect(socketCount(_revocationByUserId.get('u-left'))).toBe(2);
			expect(await live.revoke({ userId: 'u-left' })).toMatchObject({ closed: 1 });
			expect(ends).toBe(1);
			expect(await closed).toMatchObject({ code: 4403, reason: 'session_revoked' });
			expect(await live.revoke({ userId: 'u-left' })).toMatchObject({ closed: 0 });
		} finally {
			await server.close();
		}
	});
});
