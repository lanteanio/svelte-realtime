// Declares a live.lock handler in this worker thread with the lock option the
// test names, calls it twice at once on one key and once without a key, and
// reports what ran and what the server said.
import { parentPort, workerData } from 'node:worker_threads';
import { createLock } from 'svelte-adapter-uws/plugins/lock';
import { live } from '../../src/server.js';
import { setOperationalEventSink } from '../../src/shared/diagnostic.js';

const faults = [];
setOperationalEventSink((record) => {
	if (record.event === 'deployment.capability.missing') faults.push({ reason: record.attributes.reason, message: record.message });
});

let inside = 0;
let together = 0;
let runs = 0;
const handler = live.lock({ key: (_ctx, key) => key, ...(workerData.lock ? { lock: createLock() } : {}) }, async () => {
	runs++;
	together = Math.max(together, ++inside);
	await new Promise((resolve) => setTimeout(resolve, 5));
	inside--;
	return 'ran';
});
const atLoad = faults.length;
const ctx = { tenantId: null };
const answer = (call) => call.catch((error) => error.code);
const calls = await Promise.all([answer(handler(ctx, 'one-key')), answer(handler(ctx, 'one-key'))]);
const locked = { runs, together };
parentPort.postMessage({ calls, ...locked, withoutKey: await answer(handler(ctx, null)), atLoad, faults });
