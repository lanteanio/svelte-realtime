import { fork } from 'node:child_process';
import { beforeEach } from 'vitest';

// On a busy Windows host the imports alone can take over 30 seconds.
const workerLoadTimeout = 90_000;

function waitFor(child, type, timeout) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => fail(new Error(`Smooth worker ${child.pid} did not report ${type} in ${timeout} ms`)), timeout);
		function clear() {
			clearTimeout(timer);
			child.off('message', receive);
			child.off('error', fail);
			child.off('exit', exit);
		}
		function fail(error) { clear(); reject(error); }
		function exit(code, signal) { fail(new Error(`Smooth worker exited before ${type}: ${signal ?? code}`)); }
		function receive(message) {
			if (message?.type !== type) return fail(new Error(`Expected ${type} from smooth worker, got ${message?.type}`));
			clear();
			resolve(message);
		}
		child.once('message', receive);
		child.once('error', fail);
		child.once('exit', exit);
	});
}

// Fork and import in parallel before each case. Redis, the socket server and
// the room still start inside the case, in the order it asks for them.
export function useSmoothWorkers(servers) {
	const waiting = [];
	function discard() {
		for (const child of waiting.splice(0)) child.kill();
	}
	beforeEach(async ({ task }) => {
		try {
			await Promise.all(Array.from({ length: task.meta.workers ?? 2 }, () => {
				const child = fork(new URL('./smooth-redis-worker.js', import.meta.url), [], { execArgv: [], stdio: 'inherit' });
				waiting.push(child);
				return waitFor(child, 'loaded', workerLoadTimeout);
			}));
		} catch (error) {
			discard();
			throw error;
		}
		return discard;
	}, workerLoadTimeout + 5_000);

	return async (config) => {
		const child = waiting[0];
		if (!child?.connected) throw new Error('No loaded smooth worker available');
		const started = waitFor(child, 'ready', 10_000);
		child.send(config);
		const ready = await started;
		waiting.shift();
		servers.push(child);
		return { child, ready };
	};
}
