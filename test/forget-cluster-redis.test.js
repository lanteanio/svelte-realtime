import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { createRedisForgetClusterStore as createStore } from '../src/server/forget-cluster-redis.js';

const url = process.env.REDIS_URL;
const workers = ['bravo', 'alpha'];
const namespace = randomUUID();
const options = { namespace, workers };
const a = randomUUID(), b = randomUUID();
const completed = { status: 'completed', rowsAffected: 3, surfaces: { presence: 2, durable: 1 } };
const failed = { status: 'failed', rowsAffected: 0, surfaces: {} };
function intent(origin = 'alpha') {
	return {
		id: randomUUID(), origin, shared: ['durable'],
		run: { userId: 'private-user', tenantId: 'private-tenant', cascade: { crdt: ['private-doc'] },
			aggregateErasure: { namespace: 'one', sequence: '9007199254740993' } }
	};
}

it('rejects invalid cluster configuration and freezes its own canonical roster', () => {
	const redis = { eval() { throw new Error('unexpected Redis operation'); } };
	for (const workers of [[], ['x', 'x'], ['a.b'], [''], ['a'.repeat(65)], Array.from({ length: 129 }, (_, i) => String(i))]) {
		expect(() => createStore(redis, { ...options, workers })).toThrow(/roster/);
	}
	for (const namespace of ['', 'a:b', '{}', 'a'.repeat(65)]) {
		expect(() => createStore(redis, { ...options, namespace })).toThrow(/namespace/);
	}
	for (const option of [{ maxPending: 0 }, { receiptTtlSeconds: 1.5 }]) {
		expect(() => createStore(redis, { ...options, ...option })).toThrow();
	}
	const source = [...workers];
	const store = createStore(redis, { namespace, workers: source });
	source.length = 0;
	expect(store.workers).toEqual(['alpha', 'bravo']);
	expect(() => store.workers.push('extra')).toThrow();
});

it('refuses malformed replies instead of reporting success, no work or no owner', async () => {
	for (const response of [null, 1, 'OK', [], ['ok', 0], ['pending', 'truncated']]) {
		const store = createStore({ eval: async () => response }, options);
		const request = intent();
		for (const call of [
			() => store.join('alpha', a), () => store.owner('alpha'), () => store.leave('alpha', a),
			() => store.begin('alpha', a, request), () => store.pending('alpha', a, 1),
			() => store.get(request.id), () => store.record('alpha', a, request.id, completed)
		]) await expect(call()).rejects.toThrow();
	}
});

it('rejects forged identities, origins and receipts before invoking Redis', async () => {
	let calls = 0;
	const store = createStore({ eval: async () => { calls++; } }, options);
	const request = intent();
	await expect(store.join('charlie', a)).rejects.toThrow();
	await expect(store.join('alpha', '')).rejects.toThrow();
	await expect(store.join('alpha', a, true)).rejects.toThrow();
	await expect(store.begin('bravo', b, request)).rejects.toThrow();
	await expect(store.begin('alpha', a, { ...request, id: 'private-user' })).rejects.toThrow();
	await expect(store.pending('alpha', a, -1)).rejects.toThrow();
	for (const receipt of [{ ...completed, rowsAffected: -1 }, { ...completed, status: 'pending' },
		{ ...completed, surfaces: { presence: 'private-user' } }]) {
		await expect(store.record('alpha', a, request.id, receipt)).rejects.toThrow();
	}
	expect(calls).toBe(0);
});

// REDIS_URL points to a real Redis. Every test owns a unique hash tag.
describe.skipIf(!url)('durable Redis cluster erasure', () => {
	const clients = [];
	const spaces = [];
	async function fixture(extra = {}) {
		const { createRedisClient } = await import('svelte-adapter-uws-extensions/redis');
		const namespace = randomUUID();
		const opts = { ...options, namespace, ...extra };
		const prefix = 'svelte-realtime:{forget:' + namespace + '}:';
		spaces.push(prefix);
		const pair = [0, 1].map(() => createRedisClient({ url, keyPrefix: prefix, autoShutdown: false }));
		clients.push(...pair);
		await Promise.all(pair.map(client => client.redis.ping()));
		const [redis, other] = pair.map(client => client.redis);
		return {
			first: createStore(redis, opts), second: createStore(other, { ...opts, workers: [...opts.workers].reverse() }),
			redis, other, opts, prefix, client: pair[0]
		};
	}
	afterEach(async () => {
		try {
			const redis = clients[0]?.redis;
			for (const prefix of spaces) {
				let cursor = '0';
				do {
					const [next, keys] = await redis.scan(cursor, 'MATCH', prefix + '*');
					if (keys.length) await redis.del(...keys);
					cursor = next;
				} while (cursor !== '0');
			}
		} finally {
			spaces.length = 0;
			await Promise.all(clients.splice(0).map(client => client.quit()));
		}
	});

	it('rejects concurrent ownership, fences a retired process and verifies the roster on every operation', async () => {
		const { first, second, other, opts } = await fixture();
		expect(await first.owner('alpha')).toBeNull();
		const race = await Promise.allSettled([first.join('alpha', a), second.join('alpha', b)]);
		expect(race.filter(row => row.status === 'fulfilled')).toHaveLength(1);
		const holder = await second.owner('alpha');
		expect([a, b]).toContain(holder);
		await second.join('alpha', holder);
		const replacement = randomUUID();
		await expect(first.join('alpha', replacement, randomUUID())).rejects.toThrow(
			`worker slot alpha is still held by ${holder}. If that process has stopped for certain, start with replace: await store.owner('alpha'). Every running process needs a slot of its own.`);
		await first.join('alpha', replacement, holder);
		expect(await second.leave('alpha', holder)).toBe(false);
		expect(await first.owner('alpha')).toBe(replacement);
		const request = intent();
		await expect(second.begin('alpha', holder, request)).rejects.toThrow(/ownership/);
		await first.begin('alpha', replacement, request);
		await expect(second.pending('alpha', holder, 1)).rejects.toThrow(/ownership/);
		await expect(second.record('alpha', holder, request.id, completed)).rejects.toThrow(/ownership/);
		const wrong = createStore(other, { ...opts, workers: ['alpha'] });
		for (const call of [
			() => wrong.owner('alpha'), () => wrong.join('alpha', replacement), () => wrong.leave('alpha', replacement),
			() => wrong.pending('alpha', replacement, 1), () => wrong.begin('alpha', replacement, intent()),
			() => wrong.record('alpha', replacement, request.id, completed), () => wrong.get(request.id)
		]) await expect(call()).rejects.toThrow(/roster/);
		expect(await first.leave('alpha', replacement)).toBe(true);
		expect(await second.owner('alpha')).toBeNull();
		expect(await second.join('alpha', b, await second.owner('alpha'))).toBe(true);
	});

	it('keeps three calls to live.forget on one failed job without retrying its purge', async () => {
		const { createAggregateGenerationStore } = await import('svelte-adapter-uws-extensions/redis/aggregate-generations');
		const { configureForget, live, realtime, startForgetCluster } = await import('../src/server.js');
		const { setRuntimeEnv, resetRuntimeEnv } = await import('../src/shared/runtime.js');
		const { setOperationalEventSink } = await import('../src/shared/diagnostic.js');
		const { _setForgetClusterActive } = await import('../src/server/aggregate-generation.js');
		const { first, redis, prefix, client } = await fixture({ maxPending: 2 });
		const generations = createAggregateGenerationStore(client, { namespace: 'main' });
		realtime({ aggregateGenerationStore: generations });
		const profiles = prefix + 'profiles', reports = [];
		// Redis rejects HDEL until the backing store has its expected type.
		await redis.set(profiles, 'unavailable');
		const restore = setOperationalEventSink(event => reports.push(event));
		configureForget({ store: { purgeUser: (_, user) => redis.hdel(profiles, user) } });
		let cluster;
		setRuntimeEnv({ clock: { monotonic: () => 0 } });
		try {
			cluster = await startForgetCluster({ worker: 'alpha', store: first });
			const call = user => live.forget(user, { tenantId: null, cascade: { crdt: ['profile'] } }).catch(error => error);
			const initial = await call('target');
			expect(initial).toMatchObject({ code: 'FORGET_INCOMPLETE', workers: { alpha: { status: 'failed' } } });
			const pending = () => first.pending('alpha', cluster.incarnation, 2);
			const [original] = await pending();
			expect(original.run.aggregateErasure).toEqual({ namespace: 'main', sequence: '1' });
			const marks = await redis.hgetall(prefix + 'documents');
			expect(Object.keys(marks)).toHaveLength(1);
			for (let i = 0; i < 2; i++) expect(await call('target')).toMatchObject({ job: initial.job, code: initial.code });
			expect(await pending()).toEqual([original]);
			expect(await redis.hgetall(prefix + 'documents')).toEqual(marks);
			expect((await generations.readGeneration('output')).sequence).toBe('0');
			expect(await redis.hlen(prefix + 'intents')).toBe(1);
			expect(reports.filter(e => e.event === 'forget.incomplete')).toHaveLength(1);
			expect((await call('other')).job).not.toBe(initial.job);
			expect(await redis.hlen(prefix + 'intents')).toBe(2);
			await redis.del(profiles);
			await redis.hset(profiles, 'target', '1', 'other', '1');
			await cluster.drain();
			expect(await redis.hlen(profiles)).toBe(0);
			expect((await cluster.status(initial.job)).workers.alpha.status).toBe('completed');
		} finally {
			await cluster?.close();
			resetRuntimeEnv();
			_setForgetClusterActive(false);
			configureForget(null);
			realtime({ aggregateGenerationStore: null });
			restore();
		}
	});

	it('joins the same open erasure across workers before checking capacity', async () => {
		const { first: left, second: right } = await fixture({ maxPending: 1 });
		await left.join('alpha', a);
		await right.join('bravo', b);
		const firstRequest = intent(), other = intent('bravo');
		firstRequest.run.cascade.sharedCrdt = ['shared'];
		other.run.cascade = { sharedCrdt: ['shared'], crdt: firstRequest.run.cascade.crdt };
		other.run.at = 42;
		other.run.aggregateErasure.sequence = '9007199254740994';
		const [id, joined] = await Promise.all([
			left.beginOrJoin('alpha', a, firstRequest), right.beginOrJoin('bravo', b, other)
		]);
		expect(joined).toBe(id);
		const original = id === firstRequest.id ? firstRequest : other;
		expect(await left.pending('alpha', a, 2)).toStrictEqual([original]);
		await left.record('alpha', a, id, completed);
		await right.record('bravo', b, id, failed);
		expect(await left.pending('alpha', a, 2)).toEqual([]);
		const repeat = () => ({ ...firstRequest, id: randomUUID() });
		expect(await left.beginOrJoin('alpha', a, repeat())).toBe(id);
		expect(await right.pending('bravo', b, 2)).toStrictEqual([original]);
		await expect(left.beginOrJoin('alpha', b, repeat())).rejects.toThrow(/ownership/);
		for (const change of [{ userId: 'other' }, { tenantId: null }, { cascade: true },
			{ cascade: { ...firstRequest.run.cascade, sharedCrdt: ['other'] } }]) {
			await expect(left.beginOrJoin('alpha', a, { ...repeat(), run: { ...firstRequest.run, ...change } })).rejects.toThrow(/capacity/);
		}
		await right.record('bravo', b, id, completed);
		const next = repeat();
		expect(await left.beginOrJoin('alpha', a, next)).toBe(next.id);
	});

	it('retires only an open job with every worker stopped and never confirms it', async () => {
		const { first: left, second: right, redis, prefix } = await fixture({ maxPending: 1 });
		await left.join('alpha', a);
		await right.join('bravo', b);
		const request = intent(), { id } = request;
		await left.beginOrJoin('alpha', a, request);
		await left.record('alpha', a, id, completed);
		await right.record('bravo', b, id, failed);
		await left.leave('alpha', a);
		await expect(left.abandon(id)).rejects.toThrow(/held/);
		expect(await right.pending('bravo', b, 1)).toEqual([request]);
		await right.leave('bravo', b);
		expect(await left.abandon(id)).toBe(true);
		expect(await right.abandon(id)).toBe(false);
		expect(await right.get(id)).toBeNull();
		expect(await redis.hexists(prefix + 'intents', id)).toBe(0);
		expect(await redis.hlen(prefix + 'workers')).toBe(1);
		await right.join('bravo', b);
		expect(await right.pending('bravo', b, 1)).toEqual([]);
		await expect(right.record('bravo', b, id, completed)).rejects.toThrow(/unknown/);
		await left.join('alpha', a);
		await expect(left.beginOrJoin('alpha', a, request)).rejects.toThrow(/duplicate/);
		const fresh = intent();
		expect(await left.beginOrJoin('alpha', a, fresh)).toBe(fresh.id);
		await left.record('alpha', a, fresh.id, completed);
		await right.record('bravo', b, fresh.id, completed);
		await left.leave('alpha', a);
		await right.leave('bravo', b);
		expect(await left.abandon(fresh.id)).toBe(false);
		expect(await right.get(fresh.id)).toMatchObject({ id: fresh.id });
	});

	it('keeps the latest erasure of each document, also from two workers at once', async () => {
		const { first: store, second: other } = await fixture();
		const [one, two, never] = [...'abc'].map(letter => letter.repeat(43));
		expect(await store.markErased([one, two], { at: 5, until: 1_800_000_060_000 })).toBe(true);
		await Promise.all([store.markErased([one], { at: 9, until: 10 }), other.markErased([one], { at: 7, until: 1_800_000_060_001 })]);
		expect(await other.erasure(one)).toEqual({ at: 9, until: 1_800_000_060_001 });
		expect(await other.erasure(two)).toEqual({ at: 5, until: 1_800_000_060_000 });
		expect(await other.erasure(never)).toBeNull();
		const many = Array.from({ length: 1201 }, (_, i) => String(i).padStart(43, '0'));
		await store.markErased(many, { at: 1, until: 2 });
		expect(await other.erasure(many[1200])).toEqual({ at: 1, until: 2 });
		await expect(store.markErased(['private-doc'], { at: 1, until: 2 })).rejects.toThrow('invalid document erasure');
		await expect(store.markErased([one], { at: 1.5, until: 2 })).rejects.toThrow('invalid document erasure');
		await expect(store.erasure('private-doc')).rejects.toThrow('invalid document digest');
	});

	it('keeps failed and offline work until the final acknowledgment, then expires only the receipt', async () => {
		const { first, second, redis, other, opts, prefix } = await fixture({ receiptTtlSeconds: 1 });
		const request = intent();
		await first.join('alpha', a);
		await first.begin('alpha', a, request);
		await first.record('alpha', a, request.id, { ...completed, error: 'private-message' });
		await first.record('alpha', a, request.id, failed);
		expect(await first.pending('alpha', a, 1)).toEqual([]);
		const receipt = prefix + 'receipt:' + request.id;
		expect(await redis.ttl(receipt)).toBe(-1);
		expect(await redis.ttl(prefix + 'intents')).toBe(-1);
		expect(await first.get(request.id)).toEqual({
			id: request.id, origin: 'alpha',
			workers: { alpha: { ...completed, incarnation: a }, bravo: { status: 'pending' } }
		});
		await second.join('bravo', b);
		expect(await second.pending('bravo', b, 5)).toEqual([request]);
		await second.record('bravo', b, request.id, failed);
		expect((await first.get(request.id)).workers.bravo).toEqual({ ...failed, incarnation: b });
		expect(await redis.ttl(receipt)).toBe(-1);
		const replacement = randomUUID();
		const fresh = createStore(other, opts);
		await fresh.join('bravo', replacement, b);
		expect(await fresh.pending('bravo', replacement, 1)).toEqual([request]);
		await fresh.record('bravo', replacement, request.id, completed);
		expect((await first.get(request.id)).workers.bravo).toEqual({ ...completed, incarnation: replacement });
		expect(await redis.hlen(prefix + 'intents')).toBe(0);
		expect(await redis.ttl(receipt)).toBeGreaterThanOrEqual(0);
		expect(await redis.hkeys(receipt)).toHaveLength(3);
		await expect.poll(() => first.get(request.id), { interval: 50, timeout: 5000 }).toBeNull();
		await expect(first.begin('alpha', a, request)).rejects.toThrow(/duplicate/);
		await expect(first.record('alpha', a, request.id, completed)).rejects.toThrow(/unknown/);
		expect(await first.pending('alpha', a, 1)).toEqual([]);
	}, 15000);

	it('orders pending intents per worker and enforces capacity across concurrent initiators', async () => {
		const { first, second } = await fixture({ maxPending: 2 });
		await first.join('alpha', a);
		await second.join('bravo', b);
		const one = intent();
		await first.begin('alpha', a, one);
		await expect(second.begin('alpha', a, one)).rejects.toThrow(/duplicate/);
		const two = intent(), three = intent('bravo');
		const race = await Promise.allSettled([first.begin('alpha', a, two), second.begin('bravo', b, three)]);
		expect(race.filter(row => row.status === 'fulfilled')).toHaveLength(1);
		const [winner, loser] = race[0].status === 'fulfilled' ? [two, three] : [three, two];
		expect(await first.get(loser.id)).toBeNull();
		expect(await second.pending('bravo', b, 1)).toEqual([one]);
		expect(await first.pending('alpha', a, 3)).toEqual([one, winner]);
		await first.record('alpha', a, one.id, completed);
		expect(await first.pending('alpha', a, 3)).toEqual([winner]);
		await second.record('bravo', b, one.id, failed);
		await expect(first.begin('alpha', a, intent())).rejects.toThrow(/capacity/);
		await second.record('bravo', b, one.id, completed);
		const four = intent();
		await first.begin('alpha', a, four);
		expect(await second.pending('bravo', b, 2)).toEqual([winner, four]);
	});

	it('round-trips numeric and object-prototype slot names, empty containers and large sequence tokens', async () => {
		const workers = ['constructor', '__proto__', '10', '2', 'prototype', 'toString'];
		const { first, second } = await fixture({ workers });
		const holders = new Map(workers.map(slot => [slot, randomUUID()]));
		for (const [slot, incarnation] of holders) await first.join(slot, incarnation);
		const request = intent('__proto__');
		request.shared = [];
		request.run.cascade = { crdt: [], empty: {}, custom: [[], {}] };
		await first.begin('__proto__', holders.get('__proto__'), request);
		const initial = await second.get(request.id);
		const surfaces = Object.fromEntries([['__proto__', 2], ['constructor', 1], ['0', 0]]);
		for (const [slot, incarnation] of holders) {
			expect(Object.hasOwn(initial.workers, slot)).toBe(true);
			expect(initial.workers[slot]).toEqual({ status: 'pending' });
			expect(await second.owner(slot)).toBe(incarnation);
			expect(await second.pending(slot, incarnation, 1)).toStrictEqual([request]);
			await second.record(slot, incarnation, request.id, { ...completed, surfaces });
		}
		const final = await first.get(request.id);
		expect(final.origin).toBe('__proto__');
		for (const [slot, incarnation] of holders) {
			expect(final.workers[slot]).toStrictEqual({ ...completed, surfaces, incarnation });
			expect(Object.hasOwn(final.workers[slot].surfaces, '__proto__')).toBe(true);
		}
	});

	it('rejects invalid receipts without discharging pending work', async () => {
		const { first, second, redis, prefix } = await fixture();
		const request = intent();
		await first.join('alpha', a);
		await second.join('bravo', b);
		await first.begin('alpha', a, request);
		for (const invalid of [null, {}, [], { ...completed, surfaces: [] }, { ...completed, surfaces: null },
			{ ...completed, surfaces: { n: NaN } }, { ...completed, rowsAffected: 1.5 },
			{ ...completed, rowsAffected: Number.MAX_SAFE_INTEGER + 1 }]) {
			await expect(first.record('alpha', a, request.id, invalid)).rejects.toThrow();
		}
		expect(await first.pending('alpha', a, 1)).toEqual([request]);
		await first.record('alpha', a, request.id, completed);
		// If a stored receipt is broken, the final worker must not be able to
		// release the payload and turn a partial result into a success.
		for (const invalid of [{ status: 'completed' }, { ...completed, incarnation: 'stale' },
			{ ...completed, incarnation: 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA' },
			{ ...completed, incarnation: a, rowsAffected: -1 }, { ...completed, incarnation: a, surfaces: [] },
			{ ...completed, incarnation: a, surfaces: { n: '1' } }]) {
			await redis.hset(prefix + 'receipt:' + request.id, 'slot:alpha', JSON.stringify(invalid));
			await expect(second.get(request.id)).rejects.toThrow();
			await expect(second.record('bravo', b, request.id, completed)).rejects.toThrow();
			expect(await second.pending('bravo', b, 1)).toEqual([request]);
		}
	});

	it('treats a missing payload or acknowledgment as a protocol error', async () => {
		const { first, second, redis, prefix } = await fixture();
		await first.join('alpha', a);
		await second.join('bravo', b);
		const request = intent();
		await first.begin('alpha', a, request);
		await first.record('alpha', a, request.id, completed);
		await redis.hdel(prefix + 'receipt:' + request.id, 'slot:alpha');
		await expect(second.get(request.id)).rejects.toThrow(/inconsistent/);
		await expect(second.record('bravo', b, request.id, completed)).rejects.toThrow(/inconsistent/);
		expect(await second.pending('bravo', b, 1)).toEqual([request]);
		await redis.hdel(prefix + 'intents', request.id);
		await expect(second.pending('bravo', b, 1)).rejects.toThrow(/missing/);
	});
});
