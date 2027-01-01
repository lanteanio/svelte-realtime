// Raw RPC calls over a native WebSocket, for tests whose server works with a
// real database. A call is open until its answer arrives, so a test can wait for
// the work it started before it takes the tables away.

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';

/**
 * @param {string} url
 * @param {number} [limitMs] how long an answer may take, with a slow database
 */
export async function openRpcSocket(url, limitMs = 20_000) {
	const socket = new WebSocket(url);
	/** @type {Map<string, (data: any) => void>} */
	const open = new Map();
	/** @type {Set<Promise<any>>} */
	const answers = new Set();
	socket.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.topic === '__rpc') open.get(frame.event)?.(frame.data);
	};
	await once(socket, 'open');
	return {
		/** @param {Record<string, any>} message `rpc`, `args` and what else the frame has */
		async call(message) {
			const id = randomUUID();
			const answer = new Promise((resolve) => open.set(id, resolve));
			answers.add(answer);
			void answer.then(() => { open.delete(id); answers.delete(answer); });
			// The server reads the first key to tell a call from other messages.
			socket.send(JSON.stringify({ rpc: message.rpc, id, ...message }));
			/** @type {any} */
			let timer;
			const late = new Promise((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error('No answer to ' + message.rpc + ' within ' + limitMs + ' ms')), limitMs);
			});
			try { return await Promise.race([answer, late]); } finally { clearTimeout(timer); }
		},
		/** Wait for the calls that still run, but not for ever, and close. */
		async close() {
			/** @type {any} */
			let timer;
			await Promise.race([Promise.all(answers), new Promise((resolve) => { timer = setTimeout(resolve, limitMs); })]);
			clearTimeout(timer);
			socket.close();
		}
	};
}

/**
 * Let an idempotency store create what it needs before a caller waits for it.
 * In PostgreSQL that is a table, and another schema change in the same database
 * can hold it up for longer than the store itself waits.
 * @param {any} store
 */
export async function prepareStore(store) {
	for (;;) {
		try {
			await (await store.acquire('setup', 60)).abort();
			return;
		} catch (error) {
			if (/** @type {any} */ (error)?.code !== '55P03') throw error;
		}
	}
}
