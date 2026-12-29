import { execFileSync } from 'node:child_process';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { findExample } from './helpers/doc-example.js';

const exampleUrl = (text) => 'data:text/javascript,' + encodeURIComponent(findExample('docs/clustering.md', text).content);
const numberModule = exampleUrl('export function workerNumber');
const script = fileURLToPath(new URL('./helpers/worker-number-thread.mjs', import.meta.url));
const running = new Set();

afterEach(() => Promise.all([...running].map((worker) => worker.terminate())));

/** A thread that takes a number. `crash()` ends it with an uncaught error. */
async function start(workerData) {
	const worker = new Worker(script, { workerData, argv: [numberModule], stderr: true });
	running.add(worker);
	const gone = new Promise((resolve) => worker.once('exit', () => { running.delete(worker); resolve(); }));
	const number = await new Promise((resolve, reject) => {
		worker.once('error', reject);
		worker.once('message', resolve);
	});
	const end = (how) => { worker.postMessage(how); return gone; };
	return { number, crash: () => end('crash'), exit: () => end('exit') };
}

it('gives each worker a number of its own and a replacement the free one', async () => {
	const { default: primaryInit } = await import(exampleUrl('function primaryInit'));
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
	// The test runner itself can be in a worker. Start a real main thread.
	const main = 'const { workerNumber } = await import(process.argv[1]); console.log(workerNumber(null));';
	expect(execFileSync(process.execPath, ['--input-type=module', '-e', main, numberModule], { encoding: 'utf8' }).trim()).toBe('0');
	await expect(start(null)).rejects.toThrow('Set websocket.primaryInit');
});
