import * as threads from 'node:worker_threads';

const { workerNumber } = await import(process.argv[2]);
const number = workerNumber(threads.workerData);
if (workerNumber(threads.workerData) !== number) throw new Error('A second call gave another number');
threads.parentPort.on('message', (how) => {
	if (how === 'crash') throw new Error('crash');
	process.exit(0);
});
threads.parentPort.postMessage(number);
