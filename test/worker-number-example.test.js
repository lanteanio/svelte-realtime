import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { findExample, runExample } from './helpers/doc-example.js';

const numberOf = async (main, workerData) => (await runExample(findExample('docs/clustering.md', 'export function workerNumber'), {
	'node:worker_threads': { isMainThread: main }
})).workerNumber(workerData);
const script = fileURLToPath(new URL('./helpers/worker-number-thread.mjs', import.meta.url));
const running = new Set();

afterEach(() => Promise.all([...running].map((worker) => worker.terminate())));

/** A thread that takes a number. `crash()` ends it with an uncaught error. */
async function start(workerData) {
	const worker = new Worker(script, { workerData, stderr: true });
	running.add(worker);
	const gone = new Promise((resolve) => worker.once('exit', () => { running.delete(worker); resolve(); }));
	worker.on('error', () => {});
	const number = await new Promise((resolve) => worker.once('message', resolve));
	const end = (how) => { worker.postMessage(how); return gone; };
	return { number, crash: () => end('crash'), exit: () => end('exit') };
}

it('gives each worker a number of its own and a replacement the free one', async () => {
	const { default: primaryInit } = await import('data:text/javascript,' + encodeURIComponent(findExample('docs/clustering.md', 'function primaryInit').content));
	const data = primaryInit();
	const workers = await Promise.all([start(data), start(data), start(data)]);
	expect(workers.map(({ number }) => number).sort()).toEqual([0, 1, 2]);

	const find = (number) => workers.find((worker) => worker.number === number);
	await find(1).crash();
	expect((await start(data)).number).toBe(1);
	await find(0).exit();
	expect((await start(data)).number).toBe(0);
	expect((await start(data)).number).toBe(3);
});

it('is 0 without worker threads and asks for primaryInit with them', async () => {
	expect(await numberOf(true, null)).toBe(0);
	await expect(numberOf(false, null)).rejects.toThrow('Set websocket.primaryInit');
});
