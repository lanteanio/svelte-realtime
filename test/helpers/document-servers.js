// Starts document-worker.mjs processes, each with its own server, client and
// Redis connections, and removes them and their keys after each test.
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, expect } from 'vitest';
import * as Y from 'yjs';

const script = new URL('./document-worker.mjs', import.meta.url);
const workers = [];
const names = [];

function receive(worker) {
	return new Promise((resolve, reject) => {
		const exit = code => reject(new Error('Worker exited before answering with code ' + code));
		worker.once('exit', exit);
		once(worker, 'message', { signal: AbortSignal.timeout(60000) }).then(([message]) => {
			worker.off('exit', exit);
			if (message.error) reject(new Error(message.error));
			else resolve(message.result);
		}, reject);
	});
}

export function call(worker, action, args) {
	const answer = receive(worker);
	worker.send({ action, ...args });
	return answer;
}

export async function start(options, name = 'doc_' + randomBytes(8).toString('hex')) {
	if (!names.includes(name)) names.push(name);
	const worker = fork(script, [name, JSON.stringify(options)], { execArgv: [] });
	workers.push(worker);
	expect(await receive(worker)).toBe('ready');
	return { name, worker };
}

/** Stop a server like a deploy does. Resolves its exit code. */
export async function stop(worker, killAfterMs = 5000) {
	if (worker.exitCode !== null || worker.signalCode) return worker.exitCode;
	const exited = once(worker, 'exit');
	const kill = setTimeout(() => worker.kill('SIGKILL'), killAfterMs);
	if (worker.connected) worker.send({ action: 'stop' });
	const [code] = await exited;
	clearTimeout(kill);
	return code;
}

afterEach(async () => {
	await Promise.all(workers.splice(0).map(worker => stop(worker)));
	if (!names.length) return;
	const { default: Redis } = await import('ioredis');
	const redis = new Redis(process.env.REDIS_URL);
	try {
		for (const name of names.splice(0)) {
			const keys = await redis.keys(name + ':*');
			if (keys.length) await redis.del(keys);
		}
	} finally { redis.disconnect(); }
});

export function decode(...updates) {
	const doc = new Y.Doc();
	for (const bytes of updates) Y.applyUpdate(doc, Uint8Array.from(bytes));
	const value = doc.getMap('root').toJSON();
	doc.destroy();
	return value;
}
