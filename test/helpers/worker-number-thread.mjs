import * as threads from 'node:worker_threads';
import { findExample, runExample } from './doc-example.js';

const { workerNumber } = await runExample(findExample('docs/clustering.md', 'export function workerNumber'), { 'node:worker_threads': threads });
const number = workerNumber(threads.workerData);
if (workerNumber(threads.workerData) !== number) throw new Error('A second call gave another number');
threads.parentPort.on('message', (how) => {
	if (how === 'crash') throw new Error('crash');
	process.exit(0);
});
threads.parentPort.postMessage(number);
