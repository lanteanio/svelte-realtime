import { spawn } from 'node:child_process';
import { vi } from 'vitest';

/**
 * Run a real server in a Node process of its own, for tests that ask whether
 * the process survives. `source` registers handlers with the exports of
 * src/server.js, which it finds as `rt`, and may set `handler`.
 * @param {string} source
 * @param {string} [mode] its NODE_ENV
 */
export async function startChildServer(source, mode = 'production') {
	const child = spawn(process.execPath, ['--input-type=module', '--eval', `
		import { createTestServer } from 'svelte-adapter-uws/testing';
		import * as rt from './src/server.js';
		let handler = { ...rt.realtime(), upgrade: () => ({ id: 'a' }) };
		${source}
		const server = await createTestServer({ handler });
		console.log('URL ' + server.wsUrl);
	`], { env: { ...process.env, NODE_ENV: mode, NODE_OPTIONS: '--unhandled-rejections=strict' }, stdio: ['ignore', 'pipe', 'pipe'] });
	let output = '';
	child.stdout.on('data', chunk => { output += chunk; });
	child.stderr.on('data', chunk => { output += chunk; });
	const exited = new Promise(resolve => child.once('exit', resolve));
	const gone = exited.then(code => { throw new Error('The server ended with ' + code + ':\n' + output); });
	gone.catch(() => {});
	/** @type {Set<WebSocket>} */
	const sockets = new Set();
	const stop = async () => {
		for (const socket of sockets) socket.close();
		child.kill();
		await exited;
	};
	let url;
	try {
		url = await vi.waitFor(() => {
			const match = /URL (\S+)/.exec(output);
			if (match) return match[1];
			if (child.exitCode !== null) return gone;
			throw new Error('No server yet: ' + output);
		}, { timeout: 20_000 });
	} catch (error) {
		await stop();
		throw error;
	}
	return {
		stop,
		output: () => output,
		alive: () => child.exitCode === null && child.signalCode === null,
		/** A socket of its own: sends one request and resolves with its answer. `send` sends a string or bytes as they are. */
		async connect() {
			const socket = new WebSocket(url);
			sockets.add(socket);
			await Promise.race([gone, new Promise((resolve, reject) => {
				socket.addEventListener('open', resolve);
				socket.addEventListener('error', () => reject(new Error('No connection to ' + url)));
			})]);
			const ask = (/** @type {{ rpc: string, id: string, args?: any[], stream?: boolean }} */ request) => Promise.race([gone, new Promise(resolve => {
				socket.addEventListener('message', ({ data }) => {
					const frame = JSON.parse(data);
					if (frame.event === request.id) resolve(frame.data);
				});
				// Dispatch reads the kind of a frame from its first key.
				socket.send(JSON.stringify({ ...request, args: request.args ?? [] }));
			})]);
			return Object.assign(ask, { send: (/** @type {string | Uint8Array} */ frame) => socket.send(frame), close: () => socket.close() });
		}
	};
}
