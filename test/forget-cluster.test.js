import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { live, configureForget, startForgetCluster, onShutdown, pushHooks, _resetPushRegistry, realtime } from '../src/server.js';
import { _resetLifecycle } from '../src/server/lifecycle.js';
import { mockContractPlatform } from './helpers/mock-platform.js';
import { setOperationalEventSink } from '../src/shared/diagnostic.js';
import 'svelte-adapter-uws/vite';
import { _setForgetClusterActive } from '../src/server/aggregate-generation.js';
import { _revocationByUserId } from '../src/server/revoke.js';
import { state } from '../src/server/state.js';
import { setRuntimeEnv, resetRuntimeEnv } from '../src/shared/runtime.js';

let client;
afterEach(async () => {
	await client?.close();
	client = undefined;
	_setForgetClusterActive(false);
	configureForget(null);
	state.webhookDeadLetter = null;
	realtime({ aggregateGenerationStore: null });
	_resetPushRegistry();
	_resetLifecycle();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	resetRuntimeEnv();
});

function register() {
	pushHooks.open({ getUserData: () => ({ userId: 'target' }) }, { platform: { authorizeWireSubscribe: () => 'strict' } });
}

// Model an already confirmed remote slot and let the local worker consume
// the same durable intent repeatedly, including after a lost reply.
function fixture() {
	const requests = new Map();
	const remote = { status: 'completed', rowsAffected: 3, surfaces: { push: 3 }, incarnation: randomUUID() };
	return {
		workers: ['local', 'remote'],
		join: async () => true,
		leave: async () => true,
		begin: vi.fn(async (_worker, _incarnation, intent) => {
			requests.set(intent.id, { intent: structuredClone(intent), local: { status: 'pending' } });
			return true;
		}),
		pending: vi.fn(async () => [...requests.values()].filter(r => r.local.status !== 'completed').map(r => structuredClone(r.intent))),
		record: vi.fn(async (_worker, incarnation, id, receipt) => {
			requests.get(id).local = { incarnation, ...receipt };
			return true;
		}),
		get: vi.fn(async id => ({ id, origin: 'local', workers: { local: requests.get(id).local, remote } }))
	};
}

async function open(store, options = {}) {
	client = await startForgetCluster({ worker: 'local', store, pollIntervalMs: 60000, timeoutMs: 1000, ...options });
}

it('counts local and confirmed remote steps once, issues one token and audits only the final result', async () => {
	const store = fixture();
	const token = { namespace: 'main', sequence: '1' };
	const issueErasure = vi.fn(async () => token);
	realtime({ aggregateGenerationStore: {
		namespace: 'main', issueErasure, readGeneration: async () => ({ ...token, sequence: '0' }),
		advanceGeneration: async (_topic, erasure) => erasure
	} });
	await open(store);
	register();
	const onForget = vi.fn(event => { event.surfaces.push = -1; });
	await expect(live.forget('target', { aggregateErasure: token })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
	const result = await live.forget('target', { onForget });
	expect(issueErasure).toHaveBeenCalledTimes(1);
	expect(store.begin.mock.calls[0][2].run).toEqual({ userId: 'target', tenantId: null, cascade: true, aggregateErasure: token, at: expect.any(Number) });
	expect(result).toMatchObject({ ok: true, rowsAffected: 4, surfaces: { push: 4 }, workers: {
		local: { status: 'completed', incarnation: client.incarnation }, remote: { status: 'completed' }
	} });
	expect(onForget).toHaveBeenCalledTimes(1);
	expect(onForget.mock.calls[0][0]).not.toHaveProperty('userId');
});

it('never sends reserved identities, ambiguous document names or nontransportable data to the log', async () => {
	const store = fixture();
	configureForget({ store: { purgeUser: vi.fn() } });
	await open(store);
	for (const id of ['anon', '__guest_1', '__auth_2']) {
		await expect(live.forget(id, { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
	}
	for (const cascade of [{ crdt: ['@t/team/doc'] }, { toJSON: () => true }, { data: new Map() }]) {
		await expect(live.forget('target', { tenantId: null, cascade })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
	}
	expect(store.begin).not.toHaveBeenCalled();
});

it('retains the first successful steps and their counts when retrying an incomplete durable purge', async () => {
	const store = fixture();
	const purgeUser = vi.fn().mockRejectedValueOnce(new Error('private')).mockResolvedValue(2);
	configureForget({ store: { purgeUser } });
	await open(store);
	register();
	const onForget = vi.fn();
	const error = await live.forget('target', { tenantId: null, onForget }).catch(e => e);
	expect(error).toMatchObject({ code: 'FORGET_INCOMPLETE', workers: { local: { status: 'failed' } } });
	expect(JSON.stringify(error)).not.toContain('private');
	expect(Object.keys(error)).not.toContain('workers');
	register();
	await client.drain();
	expect(_revocationByUserId.has('target')).toBe(true);
	expect((await client.status(error.job)).workers.local).toMatchObject({
		status: 'completed', rowsAffected: 3, surfaces: { durable: 2, push: 1 }
	});
	expect(onForget).not.toHaveBeenCalled();
});

it('cannot report completion after a shared store disappears during another step', async () => {
	const store = fixture();
	const purgeUser = vi.fn(async () => 1);
	configureForget({ store: { purgeUser } });
	state.webhookDeadLetter = { async purgeUser() { configureForget({ store: null }); return 0; } };
	await open(store);
	await expect(live.forget('target', { tenantId: null })).rejects.toMatchObject({
		code: 'FORGET_INCOMPLETE', workers: { local: { status: 'failed' } }
	});
	expect(purgeUser).not.toHaveBeenCalled();
});

it('retries an unacknowledged receipt without repeating a completed purge after a pause', async () => {
	const store = fixture();
	store.record.mockRejectedValueOnce(new Error('unconfirmed'));
	const purgeUser = vi.fn(async () => 1);
	configureForget({ store: { purgeUser } });
	await open(store, { timeoutMs: 100 });
	const error = await live.forget('target', { tenantId: null }).catch(e => e);
	expect(error.code).toBe('FORGET_INCOMPLETE');
	await client.close();
	await expect(live.forget('target', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
	await open(store);
	expect((await client.status(error.job)).workers.local.status).toBe('completed');
	expect(purgeUser).toHaveBeenCalledTimes(1);
});

it('keeps a slow purge in flight after a caller timeout, even across repeated drains', async () => {
	const store = fixture();
	const { promise, resolve } = Promise.withResolvers();
	const purgeUser = vi.fn(() => promise);
	configureForget({ timeoutMs: 5, store: { purgeUser } });
	await open(store, { timeoutMs: 100, pollIntervalMs: 10 });
	try {
		await expect(live.forget('target', { tenantId: null })).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
		for (let i = 0; i < 3; i++) await client.drain().catch(() => {});
		expect(purgeUser).toHaveBeenCalledTimes(1);
	} finally { resolve(1); }
	await expect.poll(async () => (await store.get(store.begin.mock.calls[0][2].id)).workers.local.status).toBe('completed');
	expect(purgeUser).toHaveBeenCalledTimes(1);
});

it('fails closed before any local change if the intent cannot be committed', async () => {
	const store = fixture();
	store.begin.mockRejectedValueOnce(new Error('storage offline'));
	await open(store);
	register();
	await expect(live.forget('target')).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE', job: expect.any(String) });
	expect(_revocationByUserId.has('target')).toBe(true);
});

it('refuses a local-only roster and a response missing a participant', async () => {
	const store = fixture();
	await expect(open({ ...store, workers: ['local'] })).rejects.toThrow();
	await open(store);
	store.get.mockImplementation(async id => ({ id, origin: 'local', workers: { local: { status: 'completed' } } }));
	await expect(live.forget('target')).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
});

/** A store that knows who holds the slot, as the shipped ones do. */
function owned() {
	const store = fixture();
	let holder = null;
	store.owner = vi.fn(async () => holder);
	store.join = vi.fn(async (_worker, incarnation, replace) => {
		if (holder && holder !== replace) throw new Error('still held by ' + holder);
		holder = incarnation;
		return true;
	});
	store.leave = vi.fn(async (_worker, incarnation) => {
		if (holder !== incarnation) return false;
		holder = null;
		return true;
	});
	return store;
}

it.each(['shutdown', 'dispose'])('gives the slot back in %s before the first handler of the app runs', async (step) => {
	const store = owned();
	const seen = [];
	onShutdown(async () => { seen.push(await store.owner()); await client.close(); });
	const hooks = realtime();
	await open(store);
	expect(await store.owner()).toBe(client.incarnation);
	const platform = mockContractPlatform();
	if (step === 'dispose') {
		await hooks.shutdown({ platform, deferDispose: true });
		expect(await store.owner()).toBe(client.incarnation);
	}
	await hooks[step]({ platform });
	expect(seen).toEqual([null]);
	expect(store.leave).toHaveBeenCalledTimes(1);
	await open(store);
});

it('says why an erasure is refused on a server that gave its slot back', async () => {
	const store = owned();
	let refused;
	onShutdown(async () => { refused = await live.forget('target').catch(error => error); });
	const hooks = realtime();
	await open(store);
	await hooks.shutdown({ platform: mockContractPlatform() });
	expect(refused).toMatchObject({ code: 'FORGET_INCOMPLETE' });
	expect(refused.message).toBe('live.forget: nothing was erased. This server gave its cluster erasure slot back, because it is stopping or close() was called. Call live.forget on a running server.');
	expect(store.begin).not.toHaveBeenCalled();
});

it('takes its slot over in development, where Vite ends without the shutdown hook', async () => {
	const store = owned();
	await open(store);
	await client.close();
	await store.join('local', 'previous run');
	await expect(open(store)).rejects.toThrow('still held by previous run');
	vi.stubGlobal('__uws_dev_platform', mockContractPlatform());
	await open(store);
	expect(await store.owner()).toBe(client.incarnation);
});

it('stops within its limit when the store does not answer, and says that the slot is still held', async () => {
	const store = owned();
	store.leave = vi.fn(() => new Promise(() => {}));
	const records = [];
	const restore = setOperationalEventSink(record => records.push(record));
	try {
		const later = vi.fn();
		onShutdown(() => client.close());
		onShutdown(later);
		const hooks = realtime();
		await open(store);
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
		const stopped = hooks.shutdown({ platform: mockContractPlatform() });
		await vi.advanceTimersByTimeAsync(4999);
		expect(later).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await stopped;
		expect(later).toHaveBeenCalledTimes(1);
		expect(records.filter(({ event }) => event === 'forget-cluster.slot-kept')).toMatchObject([
			{ severity: 'warn', attributes: { slot: 'local' } }
		]);
	} finally {
		restore();
		client = undefined;
	}
});

it('names the open job and its step when a start is refused, and gives the slot back first', async () => {
	const store = owned();
	const purgeUser = vi.fn().mockRejectedValue(new Error('private'));
	configureForget({ store: { purgeUser } });
	await open(store);
	const { job } = await live.forget('target', { tenantId: null }).catch(error => error);
	await client.close();
	const refused = await open(store).catch(error => error);
	expect(refused).toMatchObject({ code: 'FORGET_INCOMPLETE', job });
	expect(refused.message).toBe(`Cluster erasure: job ${job} is still open on worker slot local. Not done: durable. Fix the store behind it, the job runs again at the next start or drain.`);
	expect(await store.owner()).toBeNull();

	const { promise, resolve } = Promise.withResolvers();
	purgeUser.mockReturnValue(promise);
	const stalled = open(store, { timeoutMs: 50 }).catch(error => error);
	setTimeout(resolve, 200, 1);
	expect((await stalled).message).toContain(`job ${job} is still open on worker slot local. Not done: durable.`);
	expect(await store.owner()).toBeNull();
	await open(store);
	expect((await client.status(job)).workers.local.status).toBe('completed');
});

it('does not ask for startForgetCluster when the store is what fails', async () => {
	const store = owned();
	store.pending = () => new Promise(() => {});
	vi.useFakeTimers();
	const waiting = open(store).catch(error => error);
	await vi.advanceTimersByTimeAsync(6000);
	expect((await waiting).message).toBe('Cluster erasure: the store gave no valid answer in time. Check the connection to it.');
});

it('takes null as no replacement', async () => {
	const store = owned();
	await open(store, { replace: await store.owner() });
	expect(store.join.mock.calls[0][2]).toBeUndefined();
	const crashed = client.incarnation;
	await expect(startForgetCluster({ worker: 'local', store, replace: 'x' })).rejects.toThrow('Already running');
	await client.close();
	await store.join('local', crashed);
	await expect(open(store)).rejects.toThrow('still held by ' + crashed);
	await open(store, { replace: await store.owner() });
	expect(await store.owner()).toBe(client.incarnation);
});

it('hands the slot over when the hooks run again in development, whichever side comes first', async () => {
	const store = owned();
	const context = globalThis[Symbol.for('svelte-adapter-uws.dev-lifecycle-context')];
	const instance = () => {
		const owner = context.createOwner();
		const platform = mockContractPlatform();
		platform.processId = 'erasure-dev';
		Object.defineProperty(platform, context.ownerSymbol, { get: () => owner });
		vi.stubGlobal('__uws_dev_platform', platform);
		const run = (work) => context.run(owner, work);
		return { platform, run, hooks: run(() => realtime()) };
	};
	const begin = async ({ platform, run, hooks }) => run(async () => {
		await hooks.init({ platform });
		await open(store);
		return client.incarnation;
	});
	const first = instance();
	await begin(first);
	await expect(first.run(() => startForgetCluster({ worker: 'local', store }))).rejects.toThrow('Already running');

	const second = instance();
	const running = await begin(second);
	expect(await store.owner()).toBe(running);
	await first.hooks.shutdown({ platform: first.platform });
	expect(await store.owner()).toBe(running);

	await second.hooks.shutdown({ platform: second.platform });
	expect(await store.owner()).toBeNull();
	const third = instance();
	expect(await begin(third)).toBe(await store.owner());
	await third.hooks.shutdown({ platform: third.platform });
});

// A request is never dropped, so one that cannot finish must not run again on
// every poll. Polls are 5 ms apart here; only the clock decides when a failed
// request is due.
it('tries a failing request again after one second, then after twice as long each time, up to an hour', async () => {
	let now = 0;
	setRuntimeEnv({ clock: { monotonic: () => now } });
	const store = fixture();
	const purgeUser = vi.fn(async () => { throw new Error('private'); });
	configureForget({ store: { purgeUser } });
	await open(store, { pollIntervalMs: 5 });
	const error = await live.forget('target', { tenantId: null }).catch(e => e);
	expect(error).toMatchObject({ code: 'FORGET_INCOMPLETE', workers: { local: { status: 'failed' } } });
	const polled = async () => {
		const reads = store.pending.mock.calls.length;
		await vi.waitFor(() => expect(store.pending.mock.calls.length).toBeGreaterThanOrEqual(reads + 3));
	};
	let tries = 1;
	let pause = 1000;
	for (let round = 0; round < 21; round++) {
		now += pause - 1;
		await polled();
		expect(purgeUser).toHaveBeenCalledTimes(tries);
		expect(store.record).toHaveBeenCalledTimes(tries);
		now += 1;
		await vi.waitFor(() => expect(purgeUser).toHaveBeenCalledTimes(tries + 1));
		tries++;
		pause = Math.min(pause * 2, 3600000);
	}
	// Ten hours of polling a request that cannot finish stay within 24 tries.
	expect(now).toBeGreaterThan(10 * 3600000);
	expect(tries).toBeLessThanOrEqual(24);
	expect((await client.status(error.job)).workers.local.status).toBe('failed');
	const alerts = [];
	const restore = setOperationalEventSink(record => {
		if (record.event === 'forget-cluster.needs-attention') alerts.push(record);
	});
	try {
		for (tries++; tries <= 25; tries++) {
			await expect(client.drain()).rejects.toMatchObject({ job: error.job });
			expect(alerts).toHaveLength(tries < 24 ? 0 : 1);
		}
		expect(alerts[0].attributes).toEqual({ job: error.job, slot: 'local' });
		expect(JSON.stringify(alerts)).not.toMatch(/target|private/);
		now += 3600000;
		await polled();
		expect(purgeUser).toHaveBeenCalledTimes(26);
		expect(alerts).toHaveLength(1);
	} finally { restore(); }
});

it('tries a failing request at once on an explicit drain and completes it once the cause is gone', async () => {
	let now = 0;
	setRuntimeEnv({ clock: { monotonic: () => now } });
	const store = fixture();
	let broken = true;
	const purgeUser = vi.fn(async () => { if (broken) throw new Error('private'); return 1; });
	configureForget({ store: { purgeUser } });
	await open(store, { pollIntervalMs: 5 });
	const error = await live.forget('target', { tenantId: null }).catch(e => e);
	expect(error.code).toBe('FORGET_INCOMPLETE');
	await expect(client.drain()).rejects.toMatchObject({ code: 'FORGET_INCOMPLETE' });
	expect(purgeUser).toHaveBeenCalledTimes(2);

	// A request that arrives meanwhile does not wait for the failing one.
	broken = false;
	const other = await live.forget('other', { tenantId: null });
	expect(other.workers.local.status).toBe('completed');
	expect(purgeUser).toHaveBeenCalledTimes(3);
	expect((await client.status(error.job)).workers.local.status).toBe('failed');

	// The failed request completes by itself when its pause has passed.
	now += 2000;
	await expect.poll(async () => (await client.status(error.job)).workers.local.status).toBe('completed');
	expect(purgeUser).toHaveBeenCalledTimes(4);
});

it('tries a failing request again when a drain is called while a poll still reads the queue', async () => {
	setRuntimeEnv({ clock: { monotonic: () => 0 } });
	const store = fixture();
	const purgeUser = vi.fn(async () => { throw new Error('private'); });
	configureForget({ store: { purgeUser } });
	await open(store, { pollIntervalMs: 5 });
	await live.forget('target', { tenantId: null }).catch(() => {});
	expect(purgeUser).toHaveBeenCalledTimes(1);
	const read = store.pending.getMockImplementation();
	let release, reading;
	const started = new Promise(resolve => { reading = resolve; });
	store.pending.mockImplementationOnce(async () => {
		reading();
		await new Promise(resolve => { release = resolve; });
		return read();
	});
	await started;
	const drained = client.drain().catch(e => e.code);
	release();
	expect(await drained).toBe('FORGET_INCOMPLETE');
	expect(purgeUser).toHaveBeenCalledTimes(2);
});
