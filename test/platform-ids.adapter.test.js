import { once } from 'node:events';
import { expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, live, realtime, _resetLifecycle } from '../src/server.js';

it('keeps the adapter connection id and operation ids distinct on concurrent sockets', async () => {
	const hooks = realtime();
	const ids = new Map();
	const views = [];
	__register('ids/read', live.public(live(ctx => {
		views.push(ctx.platform);
		return [ids.get(ctx.ws), ctx.connectionId, ctx.platform.connectionId, ctx.requestId, ctx.platform.requestId];
	})));
	const server = await createTestServer({ handler: {
		open: hooks.open,
		close: hooks.close,
		message(ws, ctx) {
			ids.set(ws, ctx.platform.connectionId ?? ctx.platform.requestId);
			return hooks.message(ws, ctx);
		}
	} });
	const sockets = [new WebSocket(server.wsUrl), new WebSocket(server.wsUrl)];
	try {
		const signal = AbortSignal.timeout(4000);
		await Promise.all(sockets.map(socket => once(socket, 'open', { signal })));
		async function read(socket, id) {
			socket.send(JSON.stringify({ rpc: 'ids/read', id, args: [] }));
			let frame;
			do {
				const [{ data }] = await once(socket, 'message', { signal });
				frame = typeof data === 'string' ? JSON.parse(data) : null;
			} while (frame?.topic !== '__rpc' || frame.event !== id);
			const result = frame.data;
			expect(result.ok).toBe(true);
			const [raw] = result.data;
			expect(raw).toBeTruthy();
			expect(result.data).toEqual([raw, raw, raw, id, id]);
			return raw;
		}
		const first = await Promise.all(sockets.map(socket => read(socket, 'same')));
		expect(first[0]).not.toBe(first[1]);
		expect(await Promise.all(sockets.map((s, i) => read(s, 'next-' + i)))).toEqual(first);
		expect(new Set(views.map(view => Object.getPrototypeOf(view))).size).toBe(1);
		expect(new Set(views).size).toBe(4);
		// The adapter's empty trace field is inherited, not defined again on every call.
		for (const view of views) expect(Reflect.ownKeys(view)).toEqual(['requestId', 'connectionId']);
		expect(views.filter(view => view.requestId === 'same').map(view => view.connectionId).sort()).toEqual([...first].sort());
	} finally {
		for (const socket of sockets) socket.close();
		await server.close();
		_resetLifecycle();
	}
});
