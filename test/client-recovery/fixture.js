import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, symlinkSync, unlinkSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { terminateChild } from '../chaos/process-lifecycle.js';

// Build a private app using the installed Kit fixture and the checkout it
// links. The small replay buffer and injected frame faults stay local here.
export default async function setup() {
	const fixture = resolve(import.meta.dirname, '../fixture');
	const app = mkdtempSync(join(tmpdir(), 'client-recovery-'));
	const deps = join(app, 'node_modules');
	const env = { ...process.env, HOST: '127.0.0.1', NODE_ENV: 'production', CLUSTER_WORKERS: '' };
	let server, linked = false;
	async function cleanup() {
		if (server) await terminateChild(server);
		if (linked) unlinkSync(deps);
		await rm(app, { recursive: true, force: true, maxRetries: 5 });
	}
	try {
		cpSync(join(import.meta.dirname, 'fixture'), app, { recursive: true });
		for (const file of ['package.json', 'src/app.html', 'svelte.config.js']) cpSync(join(fixture, file), join(app, file));
		symlinkSync(join(fixture, 'node_modules'), deps, process.platform === 'win32' ? 'junction' : 'dir');
		linked = true;
		execFileSync(process.execPath, [join(deps, 'vite/bin/vite.js'), 'build'], { cwd: app, env, windowsHide: true });
		const port = await new Promise((resolve, reject) => {
			const socket = createServer().once('error', reject);
			socket.listen(0, env.HOST, () => {
				const { port } = socket.address();
				socket.close(() => resolve(port));
			});
		});
		server = spawn(process.execPath, ['build/index.js'], {
			cwd: app, windowsHide: true, env: { ...env, PORT: String(port) }, stdio: ['ignore', 'ignore', 'inherit']
		});
		const url = 'http://' + env.HOST + ':' + port;
		let failure;
		server.once('error', error => { failure = error; });
		for (let i = 0; i < 300; i++) {
			if (failure) throw failure;
			if (server.exitCode !== null) throw new Error('Fixture exited ' + server.exitCode);
			const response = await fetch(url + '/gaps?room=ready', { signal: AbortSignal.timeout(1000) }).catch(() => null);
			if (response) {
				await response.body?.cancel();
				if (!response.ok) throw new Error('Fixture returned ' + response.status);
				process.env.REALTIME_GAP_BASE_URL = url;
				return cleanup;
			}
			await sleep(100);
		}
		throw new Error('Fixture startup timed out');
	} catch (error) {
		await cleanup();
		throw error;
	}
}
