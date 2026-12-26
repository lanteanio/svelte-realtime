// The process of a server with several workers. Ending a worker thread that
// holds a listening adapter aborts its whole process, so the test ends this one.
import { Worker } from 'node:worker_threads';

process.once('message', (threads) => {
	const workers = threads.map((workerData, index) => {
		const worker = new Worker(new URL('./unshared-state-worker.mjs', import.meta.url), { workerData });
		worker.on('error', (error) => { throw error; });
		worker.on('message', (message) => { process.send({ ...message, index }); });
		return worker;
	});
	process.on('message', ({ index, ...message }) => { workers[index].postMessage(message); });
});
