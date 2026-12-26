import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestServer } from 'svelte-adapter-uws/testing';
import { __register, _prepareHmr, live, realtime, setBus } from '../src/server.js';

const wait = { timeout: 5000, interval: 10 };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the hooks of a stream while the bus follows its topic', () => {
	let server;
	afterEach(async () => {
		await server?.close();
		setBus(null);
		_prepareHmr();
	});

	it.each(['the page closes', 'the page leaves', 'the bus refuses', 'the bus follows'])('run a leave only for a join: %s', async (how) => {
		const asked = [];
		const log = [];
		const bus = {
			wrap: (platform) => platform, activate() {}, deactivate() {},
			followBatch: () => new Promise((resolve, reject) => asked.push({ resolve, reject })),
			unfollow: async () => {}
		};
		__register('shop/items', live.public(live.stream('items', async () => { log.push('load'); return []; }, {
			onSubscribe: () => { log.push('join'); },
			onUnsubscribe: () => { log.push('leave'); }
		})));
		server = await createTestServer({ handler: realtime({ bus }) });
		const socket = new WebSocket(server.wsUrl);
		await once(socket, 'open');
		socket.send(JSON.stringify({ rpc: 'shop/items', args: [], stream: true, id: randomUUID() }));
		await expect.poll(() => asked.length, wait).toBe(1);
		// The loader waits for the bus, so that no event is lost in between.
		expect(log).not.toContain('load');
		if (how === 'the page closes') socket.close();
		if (how === 'the page leaves') socket.send(JSON.stringify({ type: 'unsubscribe', topic: 'items' }));
		await pause(100);
		if (how === 'the bus refuses') asked[0].reject(new Error('refused'));
		else asked[0].resolve();
		if (how === 'the bus follows') {
			await expect.poll(() => log, wait).toEqual(['join', 'load']);
			socket.close();
		}
		await expect.poll(() => log.filter((entry) => entry !== 'load'), wait).toEqual(['join', 'leave']);
		// Neither of them comes a second time.
		await pause(100);
		expect(log.filter((entry) => entry !== 'load')).toEqual(['join', 'leave']);
		socket.close();
	});
});
