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

it.skipIf(!process.env.REDIS_URL)('still warns when a connection registry is set but its hooks are not called', async () => {
	const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { redis: process.env.REDIS_URL, registryHooks: false });
	await b.call('bob', 'ask/notify', [{ userId: 'nobody' }]);
	for (const target of [{ userId: 'bob' }, { sessionId: 's-bob' }]) {
		expect((await a.call('ann', 'ask/push', [target])).data).not.toBe('delivered');
	}
	const { reports } = await a.reports();
	expect(reports).toHaveLength(1);
	expect(reports[0]).toMatchObject({ event: 'deployment.workers.unshared', severity: 'warn', reason: 'push-hooks' });
	expect(reports[0].message).toMatch(/hooks\.open and hooks\.close.*#what-each-worker-keeps-for-itself$/);
	await expect.poll(async () => (await b.reports()).reports.map(({ reason }) => reason), { timeout: 5000 }).toEqual(['push-hooks']);
});
