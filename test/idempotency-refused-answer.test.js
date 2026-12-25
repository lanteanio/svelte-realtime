// A durable idempotency store refuses an answer it cannot keep (too large, or
// without a JSON form) before it writes anything, and its claim on the key
// runs out after the store's claim time. live.idempotent then has to record
// that the work is done, or the next call with the key runs the handler again.

import { afterEach, describe, expect, it } from 'vitest';
import { live, realtime, __register, _unregisterForTest, _resetLifecycle } from '../src/server.js';
import { createTestEnv } from '../src/testing.js';
import { createTestServer } from 'svelte-adapter-uws/testing';

/** A store with the limits of the Redis and PostgreSQL stores. `expire()` is the claim time running out. */
function durableStore({ maxResultBytes = 200 } = {}) {
	const entries = new Map();
	let token = 0;
	return {
		entries,
		expire() { for (const [key, entry] of entries) if (entry.pending) entries.delete(key); },
		async acquire(key) {
			const held = entries.get(key);
			if (held) return held.pending ? { acquired: false, pending: true } : { acquired: false, result: JSON.parse(held.value) };
			const mine = ++token;
			entries.set(key, { pending: mine });
			const owned = () => entries.get(key)?.pending === mine;
			return {
				acquired: true,
				async commit(result) {
					const value = JSON.stringify(result === undefined ? null : result);
					if (Buffer.byteLength(value) > maxResultBytes) throw Object.assign(new Error('too large'), { code: 'IDEMPOTENCY_RESULT_TOO_LARGE' });
					if (!owned()) throw Object.assign(new Error('lease lost'), { code: 'IDEMPOTENCY_LEASE_LOST' });
					entries.set(key, { value });
				},
				async abort() { if (owned()) entries.delete(key); }
			};
		}
	};
}

let env;
afterEach(() => env?.cleanup());

function setup(answer, store = durableStore()) {
	env = createTestEnv();
	let runs = 0;
	env.register('jobs', {
		run: live.idempotent({ keyFrom: () => 'job', store }, async (ctx, input) => { runs++; return answer(input); })
	});
	const client = env.connect({ id: 'alice' });
	return { client, store, runs: () => runs };
}

describe('an answer the store refuses before it writes', () => {
	it.each([
		['larger than the store keeps', () => 'x'.repeat(1000)],
		['a BigInt', () => ({ total: 10n })]
	])('goes to the first call, and the handler runs once (%s)', async (_name, answer) => {
		const { client, store, runs } = setup(answer);
		expect(await client.call('jobs/run', 1)).toEqual(answer());
		store.expire();
		await expect(client.call('jobs/run', 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_RESULT_NOT_KEPT' });
		store.expire();
		await expect(client.call('jobs/run', 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_RESULT_NOT_KEPT' });
		expect(runs()).toBe(1);
	});

	it('still tells a retry with another payload that the key was reused', async () => {
		const { client, runs } = setup(() => 'x'.repeat(1000));
		await client.call('jobs/run', 1);
		await expect(client.call('jobs/run', 2)).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
		expect(runs()).toBe(1);
	});

	it('stores a mark that a version without it reads as a stored value', async () => {
		const { client, store } = setup(() => 'x'.repeat(1000));
		await client.call('jobs/run', 1);
		const [entry] = [...store.entries.values()];
		expect(Object.keys(JSON.parse(entry.value)).sort()).toEqual(['__srk_idem_env', '__srk_idem_fp']);
		expect(entry.pending).toBeUndefined();
	});
});

it('reaches the browser once over a real connection when the answer is too large', async () => {
	const store = durableStore();
	let runs = 0;
	for (const [name, answer] of [['rows', 'x'.repeat(1000)], ['total', 10n]]) {
		__register('refused/' + name, live.idempotent({ keyFrom: () => name, store }, async () => { runs++; return answer; }));
	}
	const server = await createTestServer({ handler: { ...realtime(), upgrade: () => ({ id: 'alice' }) } });
	const socket = new WebSocket(server.wsUrl);
	try {
		await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
		let last = 0;
		const call = (rpc) => new Promise((resolve) => {
			const id = 'c' + ++last;
			socket.addEventListener('message', ({ data }) => {
				const frame = JSON.parse(data);
				if (frame.topic === '__rpc' && frame.event === id) resolve(frame.data);
			});
			socket.send(JSON.stringify({ rpc, id, args: [] }));
		});
		expect(await call('refused/rows')).toMatchObject({ ok: true, data: 'x'.repeat(1000) });
		store.expire();
		expect(await call('refused/rows')).toMatchObject({ ok: false, code: 'IDEMPOTENCY_RESULT_NOT_KEPT' });
		// JSON carries no BigInt, so the reply itself fails. The work is not repeated.
		expect(await call('refused/total')).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
		store.expire();
		expect(await call('refused/total')).toMatchObject({ ok: false, code: 'IDEMPOTENCY_RESULT_NOT_KEPT' });
		expect(runs).toBe(2);
	} finally {
		socket.close();
		await server.close();
		_resetLifecycle();
		for (const name of ['rows', 'total']) _unregisterForTest('refused/' + name);
	}
});

describe('a commit whose outcome is not known', () => {
	it('keeps IDEMPOTENCY_COMMIT_UNKNOWN when the store fails for another reason', async () => {
		const store = durableStore();
		const acquire = store.acquire;
		store.acquire = async (key) => {
			const slot = await acquire(key);
			if (slot.acquired) slot.commit = async () => { throw new Error('connection lost'); };
			return slot;
		};
		const { client, runs } = setup(() => 'small', store);
		await expect(client.call('jobs/run', 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_COMMIT_UNKNOWN' });
		expect(runs()).toBe(1);
	});

	it('keeps IDEMPOTENCY_COMMIT_UNKNOWN when the claim ran out before the refused answer could be marked', async () => {
		const store = durableStore();
		const { client, runs } = setup(() => { store.expire(); return 'x'.repeat(1000); }, store);
		await expect(client.call('jobs/run', 1)).rejects.toMatchObject({ code: 'IDEMPOTENCY_COMMIT_UNKNOWN' });
		expect(runs()).toBe(1);
	});

	it('returns a small answer from the store as before', async () => {
		const { client, runs } = setup(() => ({ id: 7 }));
		expect(await client.call('jobs/run', 1)).toEqual({ id: 7 });
		expect(await client.call('jobs/run', 1)).toEqual({ id: 7 });
		expect(runs()).toBe(1);
	});
});
