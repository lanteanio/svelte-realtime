import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import {
	live,
	realtime,
	pushHooks,
	introspect,
	_prepareHmr,
	_resetForget,
	_resetPushRegistry,
	_resetRevocationRegistry,
	_resetLifecycle
} from '../src/server.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('Timed out waiting for ' + what);
		await sleep(10);
	}
}

/**
 * Open an independent real client tab (fresh adapter + realtime client module
 * instance) connected to `wsUrl` with its own `onPush` handlers.
 * @param {string} wsUrl
 * @param {string} label
 */
async function openTab(wsUrl, label) {
	vi.resetModules();
	const adapterClient = await import('svelte-adapter-uws/client');
	const rtClient = await import('../src/client.js');

	let currentStatus = 'connecting';
	const conn = adapterClient.connect({ url: wsUrl, reconnect: false });
	const offStatus = rtClient.status.subscribe((s) => { currentStatus = s; });

	/** @type {Array<{ event: string, data: any }>} */
	const received = [];
	const offPing = rtClient.onPush('ping', (data) => {
		received.push({ event: 'ping', data });
		return { tab: label, echo: data };
	});
	const offNotice = rtClient.onPush('notice', (data) => {
		received.push({ event: 'notice', data });
	});

	await until(() => currentStatus === 'open', `tab ${label} open`);

	return {
		label,
		received,
		async close() {
			conn.close();
			await until(() => currentStatus !== 'open', `tab ${label} closed`);
		},
		cleanup() {
			offPing();
			offNotice();
			offStatus();
			try { conn.close(); } catch {}
		}
	};
}

/**
 * Build a server with realtime hooks whose `upgrade` reads `user` and `session`
 * query params and tracks server-side open/close counts for deterministic waits.
 */
async function startServer(options = {}) {
	let openCount = 0;
	let closeCount = 0;
	/** @type {Map<string, { ws: any, ctx: any }>} */
	const socketsByTag = new Map();
	const base = realtime({
		upgrade(req) {
			const url = new URL(req.url, 'http://localhost');
			return {
				userId: url.searchParams.get('user') || undefined,
				sessionId: url.searchParams.get('session') || undefined,
				tag: url.searchParams.get('tag') || undefined
			};
		}
	});
	const handler = {
		...base,
		open(ws, ctx) {
			base.open(ws, ctx);
			const tag = ws.getUserData()?.tag;
			if (tag) socketsByTag.set(tag, { ws, ctx });
			openCount++;
		},
		close(ws, ctx) {
			if (options.oneArgClose) {
				pushHooks.close(ws);
			} else {
				base.close(ws, ctx);
			}
			closeCount++;
		}
	};
	const server = await createTestServer({ handler });
	return {
		server,
		socketsByTag,
		get openCount() { return openCount; },
		get closeCount() { return closeCount; },
		url(params) {
			const qs = new URLSearchParams(params).toString();
			return `${server.wsUrl}?${qs}`;
		}
	};
}

afterEach(() => {
	_prepareHmr();
	_resetForget();
	_resetRevocationRegistry();
	_resetPushRegistry();
	_resetLifecycle();
});

describe('multi-tab push and notify fallback with real adapter connections', () => {
	it.each([
		['composed adapter close', false],
		['one-arg pushHooks.close(ws)', true]
	])('falls back to the first open tab when the second tab closes (%s)', async (_label, oneArgClose) => {
		const env = await startServer({ oneArgClose });
		/** @type {any[]} */
		const tabs = [];
		try {
			const tab1 = await openTab(env.url({ user: 'alice', session: 'sess-a', tag: 't1' }), 'tab1');
			tabs.push(tab1);
			await until(() => env.openCount === 1, 'server open 1');

			const tab2 = await openTab(env.url({ user: 'alice', session: 'sess-b', tag: 't2' }), 'tab2');
			tabs.push(tab2);
			await until(() => env.openCount === 2, 'server open 2');

			// Before closing tab2, introspect counts one unique userId and two sessions.
			expect(introspect().push).toEqual({ users: 1, sessions: 2 });

			// Newest tab (tab2) receives push while both are open.
			await expect(live.push({ userId: 'alice' }, 'ping', { n: 1 })).resolves.toEqual({ tab: 'tab2', echo: { n: 1 } });

			// Close tab2 (the newer tab).
			await tab2.close();
			await until(() => env.closeCount === 1, 'server close 1');

			// introspect still counts alice once, and only sess-a remains.
			expect(introspect().push).toEqual({ users: 1, sessions: 1 });

			// live.push and live.notify now reach tab1.
			await expect(live.push({ userId: 'alice' }, 'ping', { n: 2 })).resolves.toEqual({ tab: 'tab1', echo: { n: 2 } });
			await live.notify({ userId: 'alice' }, 'notice', { msg: 'still-here' });
			await until(() => tab1.received.some((r) => r.event === 'notice' && r.data.msg === 'still-here'), 'tab1 notify');
			expect(tab2.received.some((r) => r.event === 'notice')).toBe(false);

			// Closing tab1 leaves zero push entries and NOT_FOUND.
			await tab1.close();
			await until(() => env.closeCount === 2, 'server close 2');
			expect(introspect().push).toEqual({ users: 0, sessions: 0 });
			await expect(live.push({ userId: 'alice' }, 'ping', { n: 3 })).rejects.toMatchObject({ code: 'NOT_FOUND' });
		} finally {
			for (const t of tabs) t.cleanup();
			await env.server.close();
		}
	}, 15000);

	const permutations = [
		[[0, 1, 2]],
		[[0, 2, 1]],
		[[1, 0, 2]],
		[[1, 2, 0]],
		[[2, 0, 1]],
		[[2, 1, 0]]
	];

	it.each(permutations)('routes three connections sharing a sessionId to the newest open tab in closing order %j', async (order) => {
		const env = await startServer();
		/** @type {any[]} */
		const tabs = [];
		try {
			for (let i = 0; i < 3; i++) {
				const t = await openTab(env.url({ user: 'bob', session: 'shared-sess', tag: `t${i}` }), `tab${i}`);
				tabs.push(t);
				await until(() => env.openCount === i + 1, `server open ${i + 1}`);
			}
			expect(introspect().push).toEqual({ users: 1, sessions: 1 });

			const openIndices = new Set([0, 1, 2]);
			let closedSoFar = 0;

			// Initial check before any close: newest is tab2.
			await expect(live.push({ sessionId: 'shared-sess' }, 'ping', { step: 'init' }))
				.resolves.toEqual({ tab: 'tab2', echo: { step: 'init' } });

			for (const idx of order) {
				await tabs[idx].close();
				closedSoFar++;
				await until(() => env.closeCount === closedSoFar, `server close ${closedSoFar}`);
				openIndices.delete(idx);

				if (openIndices.size > 0) {
					const newestIdx = Math.max(...openIndices);
					expect(introspect().push).toEqual({ users: 1, sessions: 1 });
					await expect(live.push({ sessionId: 'shared-sess' }, 'ping', { step: closedSoFar }))
						.resolves.toEqual({ tab: `tab${newestIdx}`, echo: { step: closedSoFar } });
					await live.notify({ sessionId: 'shared-sess' }, 'notice', { step: closedSoFar });
					await until(
						() => tabs[newestIdx].received.some((r) => r.event === 'notice' && r.data.step === closedSoFar),
						`tab${newestIdx} notify step ${closedSoFar}`
					);
				} else {
					expect(introspect().push).toEqual({ users: 0, sessions: 0 });
					await expect(live.push({ sessionId: 'shared-sess' }, 'ping', { step: 'after' }))
						.rejects.toMatchObject({ code: 'NOT_FOUND' });
				}
			}
		} finally {
			for (const t of tabs) t.cleanup();
			await env.server.close();
		}
	}, 20000);

	it('never delivers to an erased, revoked, or re-identified socket even after a newer socket closes', async () => {
		const env = await startServer();
		/** @type {any[]} */
		const tabs = [];
		try {
			// 1. live.forget: old socket erased, newer socket opens and closes -> NOT_FOUND.
			const forgetOld = await openTab(env.url({ user: 'erased-u', session: 'erased-s', tag: 'f1' }), 'forget-old');
			tabs.push(forgetOld);
			await until(() => env.openCount === 1, 'f1 open');
			const forgetRes = await live.forget('erased-u');
			expect(forgetRes.surfaces.push).toBe(2);

			const forgetNew = await openTab(env.url({ user: 'erased-u', session: 'erased-s', tag: 'f2' }), 'forget-new');
			tabs.push(forgetNew);
			await until(() => env.openCount === 2, 'f2 open');
			await forgetNew.close();
			await until(() => env.closeCount === 1, 'f2 close');

			await expect(live.push({ userId: 'erased-u' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
			await expect(live.push({ sessionId: 'erased-s' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
			await live.notify({ userId: 'erased-u' }, 'notice', { shouldNotArrive: true });
			await sleep(50);
			expect(forgetOld.received).toEqual([]);

			// 2. live.revoke with excludeSessionId: kept tab stays reachable, revoked tab is gone.
			const kept = await openTab(env.url({ user: 'rev-u', session: 'keep-me', tag: 'r1' }), 'rev-kept');
			tabs.push(kept);
			await until(() => env.openCount === 3, 'r1 open');
			const kicked = await openTab(env.url({ user: 'rev-u', session: 'kick-me', tag: 'r2' }), 'rev-kicked');
			tabs.push(kicked);
			await until(() => env.openCount === 4, 'r2 open');

			const partial = await live.revoke({ userId: 'rev-u' }, { reason: 'session_revoked', excludeSessionId: 'keep-me' });
			expect(partial.closed).toBe(1);
			await until(() => env.closeCount === 2, 'r2 close');
			await expect(live.push({ userId: 'rev-u' }, 'ping', { ok: true })).resolves.toEqual({ tab: 'rev-kept', echo: { ok: true } });

			// Full revoke closes remaining tab; subsequent push rejects with NOT_FOUND.
			const full = await live.revoke({ userId: 'rev-u' }, { reason: 'user_banned' });
			expect(full.closed).toBe(1);
			await until(() => env.closeCount === 3, 'r1 close');
			await expect(live.push({ userId: 'rev-u' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });

			// 3. Second open on same socket under a new id drops the old id permanently.
			const reid = await openTab(env.url({ user: 'old-id', session: 'old-sess', tag: 'reid' }), 'reid-tab');
			tabs.push(reid);
			await until(() => env.openCount === 5, 'reid open');
			const record = env.socketsByTag.get('reid');
			// Mutate userData to simulate re-identification on the same socket and re-invoke pushHooks.open.
			const ud = record.ws.getUserData();
			ud.userId = 'new-id';
			ud.sessionId = 'new-sess';
			pushHooks.open(record.ws, record.ctx);

			// Open and close a newer socket under old-id / old-sess.
			const newcomer = await openTab(env.url({ user: 'old-id', session: 'old-sess', tag: 'newcomer' }), 'newcomer');
			tabs.push(newcomer);
			await until(() => env.openCount === 6, 'newcomer open');
			await newcomer.close();
			await until(() => env.closeCount === 4, 'newcomer close');

			// old-id and old-sess must NOT fall back to reid-tab.
			await expect(live.push({ userId: 'old-id' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
			await expect(live.push({ sessionId: 'old-sess' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
			// new-id and new-sess DO reach reid-tab.
			await expect(live.push({ userId: 'new-id' }, 'ping', { k: 1 })).resolves.toEqual({ tab: 'reid-tab', echo: { k: 1 } });
			await expect(live.push({ sessionId: 'new-sess' }, 'ping', { k: 2 })).resolves.toEqual({ tab: 'reid-tab', echo: { k: 2 } });

			// 4. Re-opening the same socket as anonymous clears new-id / new-sess permanently.
			ud.userId = null;
			ud.sessionId = null;
			pushHooks.open(record.ws, record.ctx);
			const anonNewcomer = await openTab(env.url({ user: 'new-id', session: 'new-sess', tag: 'anon-new' }), 'anon-newcomer');
			tabs.push(anonNewcomer);
			await until(() => env.openCount === 7, 'anon-newcomer open');
			await anonNewcomer.close();
			await until(() => env.closeCount === 5, 'anon-newcomer close');
			await expect(live.push({ userId: 'new-id' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
			await expect(live.push({ sessionId: 'new-sess' }, 'ping', {})).rejects.toMatchObject({ code: 'NOT_FOUND' });
		} finally {
			for (const t of tabs) t.cleanup();
			await env.server.close();
		}
	}, 20000);

	it.each(['userId', 'sessionId'])('remote registry offline fallback targets the newest %s connection open at reject time', async (targetKind) => {
		const env = await startServer();
		/** @type {any[]} */
		const tabs = [];
		try {
			const tab1 = await openTab(env.url({ user: 'carol', session: 'carol-s', tag: 'c1' }), 'tab1');
			tabs.push(tab1);
			await until(() => env.openCount === 1, 'c1 open');
			const tab2 = await openTab(env.url({ user: 'carol', session: 'carol-s', tag: 'c2' }), 'tab2');
			tabs.push(tab2);
			await until(() => env.openCount === 2, 'c2 open');
			const tab3 = await openTab(env.url({ user: 'carol', session: 'carol-s', tag: 'c3' }), 'tab3');
			tabs.push(tab3);
			await until(() => env.openCount === 3, 'c3 open');

			const target = targetKind === 'userId' ? { userId: 'carol' } : { sessionId: 'carol-s' };

			// Gate the remote registry rejection so tabs close WHILE remote calls are in flight.
			let rejectRemote;
			const makeRegistry = () => ({
				request: () => new Promise((_, reject) => { rejectRemote = reject; }),
				requestSession: () => new Promise((_, reject) => { rejectRemote = reject; })
			});
			live.configurePush({ remoteRegistry: makeRegistry() });

			// Case A: live.push starts while tab3 is newest; tab3 closes mid-flight; remote rejects offline -> falls back to tab2.
			const pushPromise = live.push(target, 'ping', { mid: 'push' });
			await until(() => typeof rejectRemote === 'function', 'remote request invoked');
			await tab3.close();
			await until(() => env.closeCount === 1, 'tab3 closed mid-flight');
			rejectRemote(new Error('target is offline'));
			await expect(pushPromise).resolves.toEqual({ tab: 'tab2', echo: { mid: 'push' } });

			// Case B: live.notify starts while tab2 is newest; tab2 closes mid-flight; remote rejects offline -> falls back to tab1.
			rejectRemote = null;
			live.configurePush({ remoteRegistry: makeRegistry() });
			await live.notify(target, 'notice', { mid: 'notify-mid-flight' });
			await until(() => typeof rejectRemote === 'function', 'remote notify invoked');
			await tab2.close();
			await until(() => env.closeCount === 2, 'tab2 closed mid-flight');
			rejectRemote(new Error('target is offline'));
			await until(() => tab1.received.some((r) => r.event === 'notice' && r.data.mid === 'notify-mid-flight'), 'tab1 mid-flight notify fallback');
			expect(tab2.received.some((r) => r.data?.mid === 'notify-mid-flight')).toBe(false);

			// Case C: sync throw from remoteRegistry falls back to newest live local tab for notify.
			live.configurePush({
				remoteRegistry: {
					request() { throw new Error('sync transport failure'); },
					requestSession() { throw new Error('sync transport failure'); }
				}
			});
			await live.notify(target, 'notice', { mid: 'notify-sync-throw' });
			await until(() => tab1.received.some((r) => r.event === 'notice' && r.data.mid === 'notify-sync-throw'), 'tab1 sync throw notify fallback');

			// Case D: tab1 closes while both push and notify remote calls are in flight -> push rejects, notify drops silently.
			let rejectPush;
			let rejectNotify;
			let callIdx = 0;
			live.configurePush({
				remoteRegistry: {
					request: () => new Promise((_, reject) => { if (callIdx++ === 0) rejectPush = reject; else rejectNotify = reject; }),
					requestSession: () => new Promise((_, reject) => { if (callIdx++ === 0) rejectPush = reject; else rejectNotify = reject; })
				}
			});
			const pushAfterAllClosed = live.push(target, 'ping', { mid: 'all-closed' });
			await until(() => typeof rejectPush === 'function', 'remote push invoked (all-closed)');
			await live.notify(target, 'notice', { mid: 'all-closed-notify' });
			await until(() => typeof rejectNotify === 'function', 'remote notify invoked (all-closed)');
			await tab1.close();
			await until(() => env.closeCount === 3, 'tab1 closed mid-flight');
			rejectPush(new Error('target is offline'));
			rejectNotify(new Error('target is offline'));
			await expect(pushAfterAllClosed).rejects.toThrow(/offline/);
			await sleep(40);
			expect(tab1.received.some((r) => r.data?.mid === 'all-closed-notify')).toBe(false);
		} finally {
			for (const t of tabs) t.cleanup();
			await env.server.close();
		}
	}, 20000);

	it('preserves remaining tab push route when ws.end triggers re-entrant close during live.revoke', async () => {
		const sent = [];
		const platform = {
			authorizeWireSubscribe: () => 'strict',
			request: async (ws, event, data) => {
				sent.push({ ws, event, data });
				return ws.label;
			}
		};
		const kept = { label: 'kept', getUserData: () => ({ userId: 'reentrant-u', sessionId: 'keep-s' }), end: vi.fn() };
		const kicked = {
			label: 'kicked',
			getUserData: () => ({ userId: 'reentrant-u', sessionId: 'kick-s' }),
			end: vi.fn(() => { pushHooks.close(kicked, { platform }); })
		};
		pushHooks.open(kept, { platform });
		pushHooks.open(kicked, { platform });

		const res = await live.revoke({ userId: 'reentrant-u' }, { reason: 'session_revoked', excludeSessionId: 'keep-s' });
		expect(res.closed).toBe(1);
		expect(kicked.end).toHaveBeenCalledWith(4403, 'session_revoked');
		expect(kept.end).not.toHaveBeenCalled();
		await expect(live.push({ userId: 'reentrant-u' }, 'ping', { ok: 1 })).resolves.toBe('kept');
		expect(sent).toEqual([{ ws: kept, event: 'ping', data: { ok: 1 } }]);
	});
});
