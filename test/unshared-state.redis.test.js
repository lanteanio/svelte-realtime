// The options that the warnings of several workers name, on two worker threads
// with the extensions and Redis: the results are right and nothing is reported.

import { expect, it } from 'vitest';
import { startWorkers } from './helpers/unshared-state-server.js';

it.skipIf(!process.env.REDIS_URL)('shares calls, documents, lists and connections between two workers', async () => {
	const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { redis: process.env.REDIS_URL });

	expect(await a.call('ann', 'shop/order', ['order-1'])).toMatchObject({ ok: true, data: 1 });
	expect(await b.call('bob', 'shop/order', ['order-1'])).toMatchObject({ ok: true, data: 1 });
	expect([await a.orders(), await b.orders()]).toEqual([1, 0]);

	expect(await a.type('ann', 'from ann')).toEqual({ ann: 'from ann' });
	await b.type('bob', 'from bob');
	for (const [worker, user] of [[a, 'ann'], [b, 'bob']]) {
		await expect.poll(() => worker.type(user), { timeout: 5000 }).toEqual({ ann: 'from ann', bob: 'from bob' });
	}

	await a.call('ann', 'lobby/__data', [], { stream: true });
	await b.call('bob', 'lobby/__data', [], { stream: true });
	const { data } = await a.call('ann', 'lobby/__presence', [], { stream: true });
	expect(data.map((row) => row.key).sort()).toEqual(['ann', 'bob']);

	expect(await a.call('ann', 'ask/push', [{ userId: 'bob' }])).toMatchObject({ data: 'delivered' });
	expect(await a.call('ann', 'ask/push', [{ sessionId: 's-bob' }])).toMatchObject({ data: 'delivered' });
	await a.call('ann', 'ask/push', [{ topic: 'nowhere' }]);
	expect(await a.call('ann', 'ask/push', [{ userId: 'nobody' }])).toMatchObject({ ok: true });
	for (const [worker, user] of [[a, 'ann'], [b, 'bob']]) {
		expect(await worker.call(user, 'pond/pond/__smooth/sync')).toMatchObject({ ok: true });
		expect(await worker.call(user, 'alarms/list', [], { stream: true })).toMatchObject({ ok: true });
		expect(await worker.call(user, 'open/__data', ['1'], { stream: true })).toMatchObject({ ok: true });
		expect(await worker.reports()).toEqual({ atLoad: [], reports: [] });
	}
});

const nobody = { userId: 'nobody' };
const reasons = async (worker) => (await worker.reports()).reports.map(({ reason }) => reason);

it.skipIf(!process.env.REDIS_URL)('warns ten seconds later when a connection registry is set but its hooks are not called', async () => {
	const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { redis: process.env.REDIS_URL, registryHooks: false });
	await b.call('bob', 'ask/notify', [nobody]);
	for (const target of [{ userId: 'bob' }, { sessionId: 's-bob' }]) {
		expect((await a.call('ann', 'ask/push', [target])).data).not.toBe('delivered');
	}
	expect(await reasons(a)).toEqual([]);
	// One timer for both pushes, and it keeps no process alive.
	expect(await a.later()).toEqual([true]);
	const { reports } = await a.reports();
	expect(reports).toHaveLength(1);
	expect(reports[0]).toMatchObject({ event: 'deployment.workers.unshared', severity: 'warn', reason: 'push-hooks' });
	expect(reports[0].message).toMatch(/hooks\.open and hooks\.close.*Redis answers.*#what-each-worker-keeps-for-itself$/);
	await a.call('ann', 'ask/push', [nobody]);
	expect(await a.later()).toEqual([]);
	await expect.poll(async () => { await b.later(); return reasons(b); }, { timeout: 5000 }).toEqual(['push-hooks']);
});

it.skipIf(!process.env.REDIS_URL)('does not warn about right hooks when the first visitor pushes at once', async () => {
	const workers = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, {
		threads: 4, redis: process.env.REDIS_URL, registryHooks: 'gated'
	});
	// Even workers finish registering after the first push, odd ones before.
	await Promise.all(workers.map(async (worker, i) => {
		const user = 'user' + i;
		if (i % 2) expect(await worker.register(user)).toBe(1);
		expect(await worker.call(user, 'ask/push', [nobody])).toMatchObject({ ok: true, data: 'REGISTRY_TARGET_OFFLINE' });
		if (!(i % 2)) expect(await worker.register(user)).toBe(1);
	}));
	// The registry has everybody once another worker reaches them.
	await expect.poll(async () => (await workers[0].call('user0', 'ask/push', [{ userId: 'user3' }])).data, { timeout: 5000 }).toBe('delivered');
	await expect.poll(async () => (await workers[3].call('user3', 'ask/push', [{ userId: 'user0' }])).data, { timeout: 5000 }).toBe('delivered');
	expect(await Promise.all(workers.map(worker => worker.later()))).toEqual([[true], [], [true], []]);
	for (const worker of workers) expect(await reasons(worker)).toEqual([]);
}, 20_000);

it.skipIf(!process.env.REDIS_URL)('ends the second look with the server and never starts it on a single worker', async () => {
	const [stopped] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { threads: 1, redis: process.env.REDIS_URL, registryHooks: false });
	await stopped.call('ann', 'ask/push', [nobody]);
	expect(await stopped.stop()).toBe(0);
	const [single] = await startWorkers({ ioWorkers: 1, totalWorkers: 1 }, { threads: 1, redis: process.env.REDIS_URL, registryHooks: false });
	await single.call('ann', 'ask/push', [nobody]);
	expect(await single.later()).toEqual([]);
	expect(await reasons(single)).toEqual([]);
});
