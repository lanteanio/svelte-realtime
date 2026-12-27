import { once } from 'node:events';
import { expect, it, onTestFinished } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { live, realtime, __register, _prepareHmr, _resetIdempotencyStore, _resetLifecycle } from '../src/server.js';

it('keeps an envelope key with its user across connections', async () => {
	_resetLifecycle();
	_resetIdempotencyStore();
	let runs = 0;
	__register('idem/owner-real', live.idempotent({}, async ctx => ({ owner: ctx.user.id, seq: ++runs })));
	const server = await createTestServer({ handler: {
		...realtime(),
		upgrade: ({ url }) => ({ id: new URL(url, 'http://localhost').searchParams.get('user') })
	} });
	const sockets = [];
	onTestFinished(async () => {
		for (const socket of sockets) socket.close();
		await server.close();
		_prepareHmr();
		_resetIdempotencyStore();
		_resetLifecycle();
	});

	async function connect(user) {
		const socket = new WebSocket(server.wsUrl + '?user=' + user);
		sockets.push(socket);
		await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
		return socket;
	}
	let nextId = 0;
	async function call(socket) {
		const id = 'i' + ++nextId;
		return await new Promise((resolve, reject) => {
			const timer = setTimeout(() => { cleanup(); reject(new Error('No idempotent reply')); }, 5000);
			const onMessage = ({ data }) => {
				const frame = JSON.parse(String(data));
				if (frame.topic !== '__rpc' || frame.event !== id) return;
				cleanup();
				resolve(frame.data);
			};
			function cleanup() { clearTimeout(timer); socket.removeEventListener('message', onMessage); }
			socket.addEventListener('message', onMessage);
			socket.send(JSON.stringify({ rpc: 'idem/owner-real', id, args: [], idempotencyKey: 'same-key' }));
		});
	}

	const alice = await connect('alice');
	const bob = await connect('bob');
	expect(await call(alice)).toMatchObject({ ok: true, data: { owner: 'alice', seq: 1 } });
	expect(await call(bob)).toMatchObject({ ok: true, data: { owner: 'bob', seq: 2 } });
	const closed = once(alice, 'close');
	alice.close();
	await closed;
	const aliceAgain = await connect('alice');
	expect(await call(aliceAgain)).toMatchObject({ ok: true, data: { owner: 'alice', seq: 1 } });
	expect(await call(bob)).toMatchObject({ ok: true, data: { owner: 'bob', seq: 2 } });
	expect(runs).toBe(2);
});
