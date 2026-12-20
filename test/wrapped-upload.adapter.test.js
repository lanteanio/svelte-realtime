import { afterAll, beforeAll, expect, it } from 'vitest';
import { connect, ready } from 'svelte-adapter-uws/client';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, introspect, live, realtime } from '../src/server.js';
import { __upload } from '../src/client.js';

let server, connection;
beforeAll(async () => {
	server = await createTestServer({ handler: realtime() });
	connection = connect({ url: server.wsUrl });
	await ready();
});
afterAll(async () => {
	connection?.close();
	await server?.close();
});

async function sum(ctx) {
	let count = 0;
	for await (const chunk of ctx.stream) for (const byte of chunk) count += byte;
	return count;
}

it('answers uploads with an inner volatile marker, including one beneath a rate limit', async () => {
	const inner = live.volatile(sum);
	const before = introspect().handlers.modifiers.volatile;
	__register('files/direct', live.upload(inner));
	__register('files/limited', live.upload(live.rateLimit({ points: 1, window: 60000, key: () => 'uploads' }, inner)));
	expect(introspect().handlers.modifiers.volatile).toBe(before);
	expect(inner.__volatileRpc).toBe(true);
	const bytes = new Uint8Array(100000).fill(7);
	await expect(__upload('files/direct')(bytes)).resolves.toBe(700000);
	const limited = __upload('files/limited');
	await expect(limited(bytes)).resolves.toBe(700000);
	await expect(limited(bytes)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
});

it('checks access before replay and retains limits and credit through nested wrappers', async () => {
	let runs = 0, allow = true;
	const upload = live.upload(async ctx => {
		runs++;
		return sum(ctx);
	}, { maxSize: 100000, maxBufferedChunks: 1, maxConcurrentPerSession: 1 });
	const cached = live.idempotent({ keyFrom: (_ctx, key) => key }, upload);
	__register('files/sum', live.public(live.scoped(() => allow, live.lock('files', cached))));
	const send = __upload('files/sum');
	const bytes = new Uint8Array(100000).fill(3);
	await expect(send(bytes, 'first', 'a')).resolves.toBe(300000);
	await expect(send(bytes.fill(4), 'first', 'a')).resolves.toBe(300000);
	expect(runs).toBe(1);
	await expect(send(bytes, 'first', 'b')).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
	allow = false;
	await expect(send(bytes, 'first', 'a')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
	allow = true;
	await expect(send(new Uint8Array(100001), 'second', 'b')).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
	await expect(send(bytes, 'third', 'c')).resolves.toBe(400000);
});
