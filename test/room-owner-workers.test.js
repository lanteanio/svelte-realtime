// A room host needs one place that knows every member of the room. Without
// platform.redis that place is the memory of one thread, so a server with
// several I/O workers would name one host per worker, and an owner-only
// action would run for the first member on each of them. Such a server names
// no host and says why, once.

import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';

/** @param {Record<string, unknown> | null} workerData */
function run(workerData) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL('./helpers/room-owner-worker.mjs', import.meta.url), { workerData });
		worker.once('message', (result) => { worker.terminate(); resolve(result); });
		worker.once('error', reject);
	});
}

const hosted = {
	owner: 'alice',
	kick: { alice: 'kicked', bob: 'FORBIDDEN' },
	whoami: { owner: 'alice', isOwner: true },
	handoff: true,
	faults: []
};

describe('a room host on a server with several I/O workers', () => {
	it.each([
		['ioWorkers', { ioWorkers: 2, totalWorkers: 2 }],
		['only totalWorkers', { totalWorkers: 3 }]
	])('names nobody without a shared store and reports it once (%s)', async (_name, workerData) => {
		const result = await run(workerData);
		expect(result).toMatchObject({
			owner: null,
			kick: { alice: 'FORBIDDEN', bob: 'FORBIDDEN' },
			whoami: { owner: null, isOwner: false },
			handoff: false,
			changes: []
		});
		expect(result.faults).toHaveLength(1);
		expect(result.faults[0].reason).toBe('room-owner-workers');
		expect(result.faults[0].message).toContain('needs platform.redis when the server runs several I/O workers');
		expect(result.faults[0].message).toContain('REALTIME-ERR-DEPLOYMENT-CAPABILITY');
	});

	it.skipIf(!process.env.REDIS_URL)('keeps the host with a shared store and reports nothing', async () => {
		expect(await run({ ioWorkers: 2, totalWorkers: 2, store: process.env.REDIS_URL })).toMatchObject(hosted);
	});

	it.each([
		['one worker', { ioWorkers: 1, totalWorkers: 1 }],
		['one I/O worker next to compute workers', { ioWorkers: 1, totalWorkers: 3 }],
		['no worker data', null]
	])('keeps the host with %s and reports nothing', async (_name, workerData) => {
		expect(await run(workerData)).toMatchObject(hosted);
	});
});
