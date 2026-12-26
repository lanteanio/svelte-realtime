// The default lock of live.lock holds a key inside one worker thread. With
// several workers a call that needs it is refused, so a handler never runs
// unlocked beside another worker. A lock that the declaration names is taken.

import { describe, expect, it } from 'vitest';
import { Worker } from 'node:worker_threads';

/**
 * Run the calls in a worker thread that was started the way the adapter
 * starts its workers, with the number of workers in `workerData`.
 * @param {{ totalWorkers?: unknown, lock?: boolean }} workerData
 */
function run(workerData) {
	return new Promise((resolve, reject) => {
		const worker = new Worker(new URL('./helpers/lock-worker.mjs', import.meta.url), { workerData });
		worker.once('message', resolve);
		worker.once('error', reject);
	});
}

const serialized = { calls: ['ran', 'ran'], runs: 2, together: 1, withoutKey: 'ran', atLoad: 0, faults: [] };

describe('live.lock on a server with several workers', () => {
	it.each([2, 4])('refuses calls that need the default lock and reports it once, with %i workers', async (totalWorkers) => {
		const result = await run({ totalWorkers });
		expect(result).toMatchObject({ calls: ['UNAVAILABLE', 'UNAVAILABLE'], runs: 0, withoutKey: 'ran', atLoad: 1 });
		expect(result.faults).toHaveLength(1);
		expect(result.faults[0].reason).toBe('lock-workers');
		for (const part of ['createDistributedLock(redis)', 'createLock()', 'REALTIME-ERR-DEPLOYMENT-CAPABILITY']) expect(result.faults[0].message).toContain(part);
	});

	it('takes a lock that the declaration names', async () => {
		expect(await run({ totalWorkers: 2, lock: true })).toEqual(serialized);
	});

	it.each([1, undefined, 'auto'])('keeps its default lock when the number of workers is %s', async (totalWorkers) => {
		expect(await run({ totalWorkers })).toEqual(serialized);
	});
});
