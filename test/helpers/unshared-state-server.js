// Starts a server process with worker threads and hands out a caller for each.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { onTestFinished } from 'vitest';

/**
 * @param {Record<string, unknown>} counts what the adapter tells each worker about the server
 * @param {{ threads?: number, redis?: string, escape?: boolean, deadLetter?: boolean, registryHooks?: boolean | 'gated', roles?: string[] }} [options]
 */
export async function startWorkers(counts, { threads = 2, roles, ...options } = {}) {
	const directory = mkdtempSync(join(tmpdir(), 'unshared-state-'));
	const shared = { ...counts, ...options, keyPrefix: randomUUID() + ':', saved: join(directory, 'page') };
	const server = fork(fileURLToPath(new URL('./unshared-state-primary.mjs', import.meta.url)), { serialization: 'advanced' });
	const exited = once(server, 'exit');
	onTestFinished(async () => {
		server.kill('SIGKILL');
		await exited;
		rmSync(directory, { recursive: true, force: true });
	});
	const waiting = new Map();
	exited.then(([code, signal]) => { for (const { reject } of waiting.values()) reject(new Error('The server ended: ' + (code ?? signal))); });
	const wait = (id) => new Promise((resolve, reject) => { waiting.set(id, { resolve, reject }); });
	server.on('message', ({ ready, index, id = ready && index, result, error }) => {
		const call = waiting.get(id);
		waiting.delete(id);
		if (error) call.reject(new Error(error)); else call.resolve(result);
	});
	const all = Array.from({ length: threads }, (_, index) => index);
	const ready = Promise.all(all.map(wait));
	server.send(all.map((index) => ({ ...shared, role: roles?.[index] })));
	await ready;
	return all.map((index) => {
		const ask = (command, input) => {
			const id = randomUUID();
			server.send({ index, id, command, input });
			return wait(id);
		};
		return {
			call: (user, rpc, args, extra) => ask('call', { user, rpc, args, ...extra }),
			type: (user, line) => ask('type', { user, line }),
			orders: () => ask('orders'),
			reports: () => ask('reports'),
			register: user => ask('register', user),
			later: () => ask('later'),
			stop: () => ask('stop')
		};
	});
}
