// Each worker thread of a server has its own memory. A feature that would lose
// data or run something twice there is refused until its state is shared, and
// every other one tells the operator once which option shares it.

import { describe, expect, it } from 'vitest';
import { startWorkers } from './helpers/unshared-state-server.js';

/** Use every feature that keeps something in the memory of its worker. */
async function useAll(worker, user) {
	await worker.call(user, 'lobby/__data', [], { stream: true });
	await worker.call(user, 'open/__data', ['1'], { stream: true });
	await worker.call(user, 'alarms/list', [], { stream: true });
	await worker.call(user, 'pond/pond/__smooth/sync');
	await worker.call(user, 'ask/push', [{ userId: 'nobody' }]);
	await worker.call(user, 'ask/push', [{ sessionId: 's-nobody' }]);
	await worker.call(user, 'ask/push', [{ topic: 'nowhere' }]);
	await worker.call(user, 'ask/notify', [{ userId: 'nobody' }]);
}

const OPTIONS = {
	'room-lists': 'platform.redis = createRedisClient(',
	alarms: 'configureAlarm({ store })',
	smooth: 'platform.smooth = createSmoothCluster(redis)',
	'push-user': 'live.configurePush({ remoteRegistry })',
	'push-session': 'live.configurePush({ remoteRegistry })',
	'push-topic': 'platform.topicBroadcast = createTopicBroadcast(redis)'
};

describe('a server with several I/O workers and nothing shared', () => {
	it('refuses a repeated call on either worker instead of running it once in each', async () => {
		const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 });
		for (const worker of [a, b]) {
			expect(await worker.call('ann', 'shop/order', ['order-1'])).toMatchObject({ ok: false, code: 'UNAVAILABLE' });
			expect(await worker.orders()).toBe(0);
			// A call without a key asks for nothing that a worker lacks.
			expect(await worker.call('ann', 'shop/order', [null])).toMatchObject({ ok: true, data: 1 });
			const { atLoad, reports } = await worker.reports();
			expect(atLoad).toEqual(['idempotency-workers']);
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatchObject({ event: 'deployment.capability.missing', severity: 'error' });
			for (const part of ['createIdempotencyStore(redis)', 'workerIdempotencyStore']) expect(reports[0].message).toContain(part);
			// The sink gets the line as the log prints it, cut at 512 characters.
			expect(reports[0].message).toMatch(/#realtime-err-deployment-capability$/);
		}
	});

	it('keeps the results in each worker when the declaration says so', async () => {
		const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { escape: true });
		for (const worker of [a, b]) {
			for (let i = 0; i < 2; i++) expect(await worker.call('ann', 'shop/order', ['order-1'])).toMatchObject({ ok: true, data: 1 });
			expect(await worker.orders()).toBe(1);
			expect(await worker.reports()).toEqual({ atLoad: [], reports: [] });
		}
	});

	it('opens no document, so no worker saves over the copy of another', async () => {
		const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { escape: true });
		expect(await a.type('ann', 'from ann')).toBe('UNAVAILABLE');
		expect(await b.type('bob', 'from bob')).toBe('UNAVAILABLE');
		for (const worker of [a, b]) {
			const { reports } = await worker.reports();
			expect(reports).toHaveLength(1);
			expect(reports[0]).toMatchObject({ event: 'deployment.capability.missing', severity: 'error', reason: 'crdt-workers' });
			expect(reports[0].message).toContain('platform.crdt = createCrdtCluster(redis)');
			expect(reports[0].message).toMatch(/#realtime-err-deployment-capability$/);
		}
	});

	it('goes on with everything else and names the option once for each', async () => {
		const [a, b] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { escape: true });
		expect(await b.call('bob', 'lobby/__data', [], { stream: true })).toMatchObject({ ok: true });
		expect(await a.call('ann', 'ask/push', [{ userId: 'bob' }])).toMatchObject({ ok: true, data: 'NOT_FOUND' });
		expect(await a.call('ann', 'ask/push', [{ userId: 'ann' }])).toMatchObject({ ok: true, data: 'delivered' });
		for (let i = 0; i < 2; i++) await useAll(a, 'ann');
		const { reports } = await a.reports();
		expect(reports.map(({ reason }) => reason).sort()).toEqual(Object.keys(OPTIONS).sort());
		for (const { event, severity, reason, message } of reports) {
			expect({ event, severity }).toEqual({ event: 'deployment.workers.unshared', severity: 'warn' });
			expect(message).toContain(OPTIONS[reason]);
			expect(message).toMatch(/docs\/clustering\.md#what-each-worker-keeps-for-itself$/);
		}
		const said = Object.fromEntries(reports.map(({ reason, message }) => [reason, message]));
		for (const reason of ['push-user', 'push-session']) expect(said[reason]).toContain('with its hooks.open and hooks.close in yours');
		expect(said['room-lists']).toContain('disappear from the lists of all pages while still in the room');
		expect(said.alarms).toContain('runs onAlarm twice');
	});

	it('says at the start that undelivered webhooks stay on the worker that sent them', async () => {
		const [a] = await startWorkers({ ioWorkers: 2, totalWorkers: 2 }, { threads: 1, escape: true, deadLetter: true });
		const { reports } = await a.reports();
		expect(reports).toHaveLength(1);
		expect(reports[0]).toMatchObject({ event: 'deployment.workers.unshared', severity: 'warn', reason: 'dead-letters' });
		expect(reports[0].message).toContain('deadLetter: createDeadLetter(redis)');
	});

	it('counts all workers of an adapter that does not tell the I/O workers apart', async () => {
		const [a] = await startWorkers({ totalWorkers: 3 }, { threads: 1 });
		expect(await a.call('ann', 'shop/order', ['order-1'])).toMatchObject({ code: 'UNAVAILABLE' });
		expect(await a.type('ann', 'line')).toBe('UNAVAILABLE');
	});
});

describe('a server whose visitors all share one worker', () => {
	it.each([
		['one worker', { ioWorkers: 1, totalWorkers: 1 }],
		['one I/O worker next to compute workers', { ioWorkers: 1, totalWorkers: 3 }],
		['no counts from the adapter', {}]
	])('runs everything and reports nothing with %s', async (_name, counts) => {
		const [only] = await startWorkers(counts, { threads: 1, roles: ['io'], deadLetter: true });
		for (let i = 0; i < 2; i++) expect(await only.call('ann', 'shop/order', ['order-1'])).toMatchObject({ ok: true, data: 1 });
		expect(await only.type('ann', 'from ann')).toEqual({ ann: 'from ann' });
		expect(await only.type('bob', 'from bob')).toEqual({ ann: 'from ann', bob: 'from bob' });
		await useAll(only, 'ann');
		expect(await only.reports()).toEqual({ atLoad: [], reports: [] });
	});

	it('warns on a compute worker, which has no connection to push to', async () => {
		const [io, compute] = await startWorkers({ ioWorkers: 1, totalWorkers: 2 }, { roles: ['io', 'compute'] });
		expect(await io.call('ann', 'ask/push', [{ userId: 'ann' }])).toMatchObject({ data: 'delivered' });
		await compute.call('job', 'ask/push', [{ userId: 'ann' }]);
		expect((await io.reports()).reports).toEqual([]);
		expect((await compute.reports()).reports.map(({ reason }) => reason)).toEqual(['push-user']);
	});
});
