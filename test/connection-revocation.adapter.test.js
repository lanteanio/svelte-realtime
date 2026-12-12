import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live,
	realtime,
	__register,
	_prepareHmr,
	REVOCATION_REASONS,
	_resetPushRegistry,
	_resetRevocationRegistry,
	_resetLifecycle
} from '../src/server.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, timeoutMs = 3000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(10);
	}
}

afterEach(() => {
	_prepareHmr();
	_resetRevocationRegistry();
	_resetPushRegistry();
	_resetLifecycle();
});

describe('connection revocation end-to-end with real adapter sockets and client', () => {
	it('closes the live socket with 4403 + reason, surfaces client revoked store, and stops reconnecting', async () => {
		vi.resetModules();
		const adapterClient = await import('svelte-adapter-uws/client');
		const rtClient = await import('../src/client.js');

		let upgradeCount = 0;
		const hooks = realtime({
			upgrade(req) {
				upgradeCount++;
				const url = new URL(req.url, 'http://localhost');
				return {
					userId: url.searchParams.get('user') || 'alice',
					sessionId: url.searchParams.get('session') || 'sess-1'
				};
			}
		});

		__register('revoke/echo', live((ctx, msg) => ({ user: ctx.user.userId, msg })));
		const server = await createTestServer({ handler: hooks });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		/** @type {any[]} */
		const revokedHistory = [];
		/** @type {string[]} */
		const statusHistory = [];
		/** @type {(() => void) | null} */
		let offRevoked = null;
		/** @type {(() => void) | null} */
		let offStatus = null;

		try {
			const wsUrl = server.wsUrl + '?user=alice&session=sess-1';
			const conn = adapterClient.connect({ url: wsUrl, reconnectInterval: 20, maxReconnectInterval: 50 });
			offRevoked = rtClient.revoked.subscribe((v) => revokedHistory.push(v));
			offStatus = rtClient.status.subscribe((v) => statusHistory.push(v));
			await until(() => statusHistory.at(-1) === 'open', 'client socket open');

			// Verify RPC works before revocation and revoked is null.
			const ping = rtClient.__rpc('revoke/echo');
			expect(await ping('hello')).toEqual({ user: 'alice', msg: 'hello' });
			expect(rtClient.revoked.current).toBeNull();

			// Server kicks alice with user_banned.
			const res = await live.revoke({ userId: 'alice' }, { reason: 'user_banned' });
			expect(res).toEqual({ closed: 1, relayed: false, reason: 'user_banned' });

			await until(
				() => revokedHistory.some((v) => v && v.code === 4403 && v.reason === 'user_banned'),
				'client revoked store update'
			);
			await until(() => statusHistory.at(-1) === 'failed', 'terminal failed status');

			expect(rtClient.revoked.current).toEqual({ code: 4403, reason: 'user_banned' });

			// Terminal close must NOT trigger reconnects.
			await sleep(150);
			expect(upgradeCount).toBe(1);

			// Subsequent RPC rejects cleanly.
			await expect(ping('after')).rejects.toThrow();

			// Adapter must not have warned about an unregistered revocation reason.
			expect(warn).not.toHaveBeenCalled();

			conn.close();
		} finally {
			offRevoked?.();
			offStatus?.();
			warn.mockRestore();
			await server.close();
		}
	});

	it('evicts all matching WebSocket tabs, honors excludeSessionId, and supports every canonical token', async () => {
		const hooks = realtime({
			upgrade(req) {
				const url = new URL(req.url, 'http://localhost');
				return {
					userId: url.searchParams.get('user'),
					sessionId: url.searchParams.get('session')
				};
			}
		});
		const server = await createTestServer({ handler: hooks });
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

		function openRaw(user, session) {
			return new Promise((resolve, reject) => {
				const ws = new WebSocket(`${server.wsUrl}?user=${user}&session=${session}`);
				/** @type {{ code: number, reason: string } | null} */
				let closed = null;
				const closedPromise = new Promise((res) => {
					ws.addEventListener('close', (ev) => {
						closed = { code: ev.code, reason: ev.reason };
						res(closed);
					}, { once: true });
				});
				ws.addEventListener('open', () => resolve({ ws, closedPromise, get closed() { return closed; } }), { once: true });
				ws.addEventListener('error', (err) => reject(err), { once: true });
			});
		}

		try {
			// Multi-tab eviction with excludeSessionId.
			const tab1 = await openRaw('alice', 's1');
			const tab2 = await openRaw('alice', 's2');
			const bob = await openRaw('bob', 'sb');
			await until(() => server.platform.connections === 3, '3 connections registered');

			await live.forget('alice');
			const r1 = await live.revoke({ userId: 'alice' }, { reason: 'replaced', excludeSessionId: 's2' });
			expect(r1).toEqual({ closed: 1, relayed: false, reason: 'replaced' });
			expect(await tab1.closedPromise).toEqual({ code: 4403, reason: 'replaced' });
			expect(tab2.closed).toBeNull();
			expect(bob.closed).toBeNull();

			// Test every registered token on real sockets.
			for (const reason of REVOCATION_REASONS) {
				const before = server.platform.connections;
				const s = await openRaw('tok-' + reason, 'sess-' + reason);
				await until(() => server.platform.connections >= before + 1, 'socket registered for ' + reason);
				const res = await live.revoke({ userId: 'tok-' + reason }, { reason });
				expect(res).toEqual({ closed: 1, relayed: false, reason });
				expect(await s.closedPromise).toEqual({ code: 4403, reason });
			}

			expect(tab2.closed).toBeNull();
			expect(bob.closed).toBeNull();
			expect(warn).not.toHaveBeenCalled();

			tab2.ws.close();
			bob.ws.close();
		} finally {
			warn.mockRestore();
			await server.close();
		}
	});

	it('closes a remote WebSocket over private process IPC without a local match', async () => {
		const { fork } = await import('node:child_process');
		const { once } = await import('node:events');
		const child = fork(new URL('./helpers/connection-revocation-process.mjs', import.meta.url), [], { execArgv: [] });
		const exited = once(child, 'exit');
		const timer = setTimeout(() => child.kill(), 15000);
		let ws;
		try {
			const [{ url }] = await Promise.race([once(child, 'message'), exited.then(([code]) => {
				throw new Error('Remote server exited before ready: ' + code);
			})]);
			live.configureRevocation({ transport: {
				publish(command) { child.send(command); },
				subscribe(fn) {
					child.on('message', fn);
					return () => child.off('message', fn);
				}
			} });
			ws = new WebSocket(url);
			await once(ws, 'open');
			const closed = once(ws, 'close');
			await expect(live.revoke({ sessionId: 'second-process' })).resolves.toMatchObject({ closed: 0, relayed: true });
			const [event] = await closed;
			expect(event.code).toBe(4403);
			expect(event.reason).toBe('session_revoked');
		} finally {
			ws?.close();
			live.configureRevocation(null);
			if (child.connected) child.disconnect();
			const [code] = await exited;
			clearTimeout(timer);
			expect(code).toBe(0);
		}
	}, 20000);

	it('delivers a simulated remote command over a configured transport', async () => {
		/** @type {Set<(cmd: any) => void>} */
		const subscribers = new Set();
		const createTransport = () => ({
			async publish(cmd) {
				// Simulate wire JSON round-trip between pods.
				const wire = JSON.parse(JSON.stringify(cmd));
				for (const fn of subscribers) fn(wire);
			},
			subscribe(fn) {
				subscribers.add(fn);
				return () => subscribers.delete(fn);
			}
		});

		const hooks = realtime({
			revocation: { transport: createTransport() },
			upgrade(req) {
				const url = new URL(req.url, 'http://localhost');
				return { userId: url.searchParams.get('user'), sessionId: url.searchParams.get('session') };
			}
		});
		const server = await createTestServer({ handler: hooks });

		try {
			const ws = new WebSocket(`${server.wsUrl}?user=carol&session=sc1`);
			const closedPromise = new Promise((res) => {
				ws.addEventListener('close', (ev) => res({ code: ev.code, reason: ev.reason }), { once: true });
			});
			await new Promise((res, rej) => {
				ws.addEventListener('open', res, { once: true });
				ws.addEventListener('error', rej, { once: true });
			});
			await until(() => server.platform.connections === 1, 'carol connected');

			// Simulate a remote pod publishing a revocation onto the shared bus.
			const remoteBus = createTransport();
			await remoteBus.publish({
				v: 1,
				id: 'pod-b-kick-1',
				originProcessId: 'remote-pod-b',
				target: { userId: 'carol' },
				reason: 'session_revoked'
			});

			expect(await closedPromise).toEqual({ code: 4403, reason: 'session_revoked' });
		} finally {
			await server.close();
		}
	});
});
