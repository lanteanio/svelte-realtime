import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, it } from 'vitest';

async function launch(backend, name, role, workers) {
	const child = fork(new URL('./helpers/idempotency-worker.mjs', import.meta.url), [backend, name, role], {
		execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc']
	});
	const worker = { child, starts: 0 };
	workers.push(worker);
	const [url] = await once(child, 'message', { signal: AbortSignal.timeout(10000) });
	child.on('message', event => {
		if (event === 'started') worker.starts++;
		if (event === 'aborting') worker.aborting = true;
	});
	worker.remaining = async () => {
		const reply = once(child, 'message', { signal: AbortSignal.timeout(3000) });
		child.send('remaining');
		return (await reply)[0];
	};
	const socket = worker.socket = new WebSocket(url);
	const replies = new Map();
	socket.onmessage = ({ data }) => {
		const frame = JSON.parse(data);
		if (frame.topic === '__rpc') replies.set(frame.event, frame.data);
	};
	await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
	worker.send = () => {
		const id = randomUUID();
		socket.send(JSON.stringify({ rpc: 'jobs/import', id, args: [1], idempotencyKey: name }));
		return () => replies.get(id);
	};
	return worker;
}

// The published 0.6.0-next.66 slots expire at a fixed time. Exercise
// replay within that time too when running the locked dependencies.
const contract = new URL('./idempotency.d.ts', import.meta.resolve('svelte-adapter-uws-extensions/redis/idempotency'));
const modes = readFileSync(contract, 'utf8').includes('renewAfterMs') ? ['active', 'delayed', 'killed', 'aborting'] : ['legacy'];

for (const backend of ['redis', 'postgres']) {
	const url = backend === 'redis' ? process.env.REDIS_URL : process.env.INTEGRATION_POSTGRES_URL || process.env.POSTGRES_URL;
	it.skipIf(!url).each(modes)(`renews a long ${backend} claim only while its worker runs (%s)`, async mode => {
		const kill = mode === 'killed', role = kill ? 'active' : mode;
		const name = 'idem_' + randomUUID().replaceAll('-', '').slice(0, 16);
		const workers = [];
		try {
			const first = await launch(backend, name, role, workers);
			const second = await launch(backend, name, 'second', workers);
			const answer = first.send();
			await expect.poll(() => first.starts).toBe(1);
			if (mode === 'aborting') {
				await expect.poll(() => first.aborting).toBe(true);
				await wait(1100);
				expect(await second.remaining()).toBeLessThanOrEqual(0);
			} else if (mode !== 'legacy') await wait(1300);
			if (kill) {
				expect(await second.remaining()).toBeGreaterThan(0);
				const exit = once(first.child, 'exit');
				first.child.kill('SIGKILL');
				await exit;
				// One full claim interval after the process is gone, a new owner can start.
				await wait(1000);
				expect(await second.remaining()).toBeLessThanOrEqual(0);
			}
			const retry = second.send();
			const restarted = kill || mode === 'aborting';
			const expected = { ok: true, data: restarted ? 'second' : role };
			await expect.poll(retry, { timeout: 5000 }).toMatchObject(expected);
			if (!kill) await expect.poll(answer, { timeout: 5000 }).toMatchObject(restarted ? { ok: false } : expected);
			expect(first.starts).toBe(1);
			expect(second.starts).toBe(restarted ? 1 : 0);
		} finally {
			for (const { child, socket } of workers) {
				socket?.close();
				if (!child.connected) continue;
				const exit = once(child, 'exit', { signal: AbortSignal.timeout(8000) });
				child.send('close');
				try { expect((await exit)[0]).toBe(0); } finally { if (child.connected) child.kill(); }
			}
		}
	}, 30000);
}
