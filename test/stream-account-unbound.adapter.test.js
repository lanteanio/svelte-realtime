// A page that signs out before any stream or call has used the connection: the
// rows it hydrated belong to the first account.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { createCircuitBreaker } from 'svelte-adapter-uws-extensions/breaker';
import { live, realtime, __register, _prepareHmr, _resetLifecycle } from '../src/server.js';

// Stands in for the count of an adapter that does not have it yet.
vi.mock('svelte-adapter-uws/client', async (original) => {
	const real = /** @type {any} */ (await original());
	if ('sessionGeneration' in real) return real;
	let closed = 0;
	const counted = new WeakSet();
	return {
		...real,
		sessionGeneration: () => closed,
		connect(options) {
			const connection = real.connect(options);
			if (!counted.has(connection)) {
				counted.add(connection);
				const close = connection.close;
				let open = true;
				connection.close = (...args) => {
					if (open) closed++;
					open = false;
					return close(...args);
				};
			}
			return connection;
		}
	};
});

let server, connection, account, off, gate;

beforeEach(async () => {
	vi.resetModules();
	_resetLifecycle();
	server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: account }) } });
	gate = Promise.withResolvers();
	__register('unbound/feed', live.stream((ctx) => 'unbound:' + ctx.user.id, async ({ user }) => {
		await gate.promise;
		return [{ id: user.id }];
	}, { merge: 'crud', key: 'id' }));
});

afterEach(async () => {
	gate.resolve();
	off?.();
	connection?.close();
	await server?.close();
	_prepareHmr();
});

async function page() {
	const { connect } = await import('svelte-adapter-uws/client');
	const { __stream } = await import('../src/client.js');
	const store = __stream('unbound/feed', { merge: 'crud', key: 'id' });
	const seen = [];
	return {
		store, seen,
		signIn(id) { account = id; connection = connect({ url: server.wsUrl }); },
		hydrate: (id) => store.hydrate([{ id }]),
		watch: () => { off = store.subscribe((rows) => seen.push(...(rows ?? []).map((row) => row.id))); }
	};
}

it('does not show rows from before the sign-out to the next account', async () => {
	const { store, seen, signIn, hydrate, watch } = await page();
	signIn('ann');
	hydrate('ann');
	connection.close();
	signIn('bob');
	watch();
	expect(store.current).toBeUndefined();
	gate.resolve();
	await expect.poll(() => store.current?.[0]?.id).toBe('bob');
	expect(seen).not.toContain('ann');
});

it('keeps the rows a page hydrated after the sign-out', async () => {
	const { store, signIn, hydrate, watch } = await page();
	signIn('ann');
	hydrate('ann');
	connection.close();
	hydrate('bob');
	signIn('bob');
	watch();
	expect(store.current).toEqual([{ id: 'bob' }]);
});

it('keeps them too when the stream is read before the next sign-in', async () => {
	const { store, seen, signIn, hydrate, watch } = await page();
	signIn('ann');
	connection.close();
	hydrate('bob');
	watch();
	signIn('bob');
	await expect.poll(() => store.phase.current).toBe('attaching');
	expect(store.current).toEqual([{ id: 'bob' }]);
	gate.resolve();
	await expect.poll(() => store.phase.current).toBe('attached');
	expect(new Set(seen)).toEqual(new Set(['bob']));
});

it('shows a fallback instead of the rows of another account after a reconnect without a sign-out', async () => {
	gate.resolve();
	const { store, signIn, watch } = await page();
	let down = false;
	__register('unbound/feed', live.stream((ctx) => 'unbound:' + ctx.user.id, live.breaker({ breaker: createCircuitBreaker({ failureThreshold: 1 }), fallback: [] }, async ({ user }) => {
		if (down) throw new Error('database away');
		return [{ id: user.id }];
	}), { merge: 'crud', key: 'id' }));
	signIn('ann');
	watch();
	await expect.poll(() => store.current?.[0]?.id).toBe('ann');
	down = true;
	account = 'bob';
	const { simulateOffline, resumeOnline } = await import('../src/client.js');
	simulateOffline();
	resumeOnline();
	await expect.poll(() => store.current).toEqual([]);
});
